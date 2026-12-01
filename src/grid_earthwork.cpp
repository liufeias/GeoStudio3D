/**
 * @file grid_earthwork.cpp
 * @brief 企业级测绘土方“方格网法”高精度并行算量与零填挖线追踪引擎实现
 *
 * 数值精度与工程容错要点：
 *   1. 全程 64 位双精度 + Kahan 补偿累加器消除大规模方格汇总舍入漂移；
 *   2. 严格内存上限防御（单次最多允许 250,000 个候选方格），防止用户误输 0.1m 边长对数公里测区
 *      网格化导致内存溢出，而是即时返回清晰的中文建议；
 *   3. 共享角点矩阵并行预采样（相比逐格重复采样加速约 4 倍）；
 *   4. 对称四三棱柱精确零线剖分 + 4×4 边缘残缺格自适应微元积分 + Marching Squares 零线鞍点消歧。
 */

#include "geo_kernel/grid_earthwork.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <limits>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel {
namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr uint64_t kMaxAllowedGridCells = 250000ull;

/**
 * @brief Kahan 补偿高精度浮点数累加器
 */
struct KahanSum {
    double sum = 0.0;
    double comp = 0.0;

    void Add(double value) noexcept {
        const double y = value - comp;
        const double t = sum + y;
        comp = (t - sum) - y;
        sum = t;
    }
};

/**
 * @brief 共享角点缓存节点（同时存储原地面高程、设计高程与 ROI 内外标记）
 */
struct GridCornerSample {
    double x = 0.0;
    double y = 0.0;
    double orig_z = 0.0;
    double design_z = 0.0;
    double delta_z = 0.0;
    uint8_t surface_valid = 0;  ///< 原地面与设计面高程均有效
    uint8_t inside_roi = 1;     ///< 位于 ROI 范围线内（无 ROI 时恒为 1）
};

/**
 * @brief 射线奇偶法判定二维点 (px, py) 是否位于任意简单多边形（含凹多边形）内部
 */
bool PointInSimplePoly2D(double px, double py, const std::vector<Vec3d>& poly) noexcept {
    const size_t n = poly.size();
    if (n < 3) {
        return true;
    }
    bool inside = false;
    for (size_t i = 0, j = n - 1; i < n; j = i++) {
        const double xi = poly[i].x;
        const double yi = poly[i].y;
        const double xj = poly[j].x;
        const double yj = poly[j].y;
        const bool cross =
            ((yi > py) != (yj > py)) &&
            (px < (xj - xi) * (py - yi) / ((yj - yi) + 1e-30) + xi);
        if (cross) {
            inside = !inside;
        }
    }
    return inside;
}

/**
 * @brief 检测线段 AB 与线段 CD 在二维平面是否相交（用于精准识别被 ROI 边切割的方格）
 */
bool SegmentsIntersect2D(
    double ax, double ay, double bx, double by,
    double cx, double cy, double dx, double dy) noexcept {
    const double min_ab_x = (std::min)(ax, bx);
    const double max_ab_x = (std::max)(ax, bx);
    const double min_ab_y = (std::min)(ay, by);
    const double max_ab_y = (std::max)(ay, by);
    const double min_cd_x = (std::min)(cx, dx);
    const double max_cd_x = (std::max)(cx, dx);
    const double min_cd_y = (std::min)(cy, dy);
    const double max_cd_y = (std::max)(cy, dy);
    if (max_ab_x < min_cd_x - 1e-9 || max_cd_x < min_ab_x - 1e-9 ||
        max_ab_y < min_cd_y - 1e-9 || max_cd_y < min_ab_y - 1e-9) {
        return false;
    }

    auto orient = [](double ux, double uy, double vx, double vy, double wx, double wy) noexcept {
        return (vx - ux) * (wy - uy) - (vy - uy) * (wx - ux);
    };
    const double o1 = orient(ax, ay, bx, by, cx, cy);
    const double o2 = orient(ax, ay, bx, by, dx, dy);
    const double o3 = orient(cx, cy, dx, dy, ax, ay);
    const double o4 = orient(cx, cy, dx, dy, bx, by);
    return (o1 * o2 <= 0.0) && (o3 * o4 <= 0.0);
}

/**
 * @brief 判断 4 角点方格是否与 ROI 边界存在切割（包含 ROI 顶点落入方格内或 ROI 边穿过方格边）
 */
bool DoesRoiBoundaryCutCell(
    const double cx[4],
    const double cy[4],
    const std::vector<Vec3d>& roi) noexcept {
    if (roi.size() < 3) {
        return false;
    }
    const double cell_min_x = (std::min)({cx[0], cx[1], cx[2], cx[3]});
    const double cell_max_x = (std::max)({cx[0], cx[1], cx[2], cx[3]});
    const double cell_min_y = (std::min)({cy[0], cy[1], cy[2], cy[3]});
    const double cell_max_y = (std::max)({cy[0], cy[1], cy[2], cy[3]});

    const size_t n = roi.size();
    for (size_t i = 0; i < n; ++i) {
        const Vec3d& a = roi[i];
        const Vec3d& b = roi[(i + 1) % n];
        if ((std::max)(a.x, b.x) < cell_min_x - 1e-7 ||
            (std::min)(a.x, b.x) > cell_max_x + 1e-7 ||
            (std::max)(a.y, b.y) < cell_min_y - 1e-7 ||
            (std::min)(a.y, b.y) > cell_max_y + 1e-7) {
            continue;
        }
        // ROI 顶点落入方格内
        if (a.x >= cell_min_x && a.x <= cell_max_x && a.y >= cell_min_y && a.y <= cell_max_y) {
            return true;
        }
        // ROI 边与方格 4 条边之一相交
        for (int e = 0; e < 4; ++e) {
            const int ne = (e + 1) & 3;
            if (SegmentsIntersect2D(cx[e], cy[e], cx[ne], cy[ne], a.x, a.y, b.x, b.y)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * @brief 单个微元三棱柱（面积为 tri_area，三角点施工高差为 dh0/dh1/dh2）的精确挖填积分
 *        当三棱柱横跨零填挖线时，严格按比例切分为纯填方与纯挖方子棱柱，零体积抵消误差。
 */
void IntegrateTrianglePrismExact(
    double tri_area,
    double dh0,
    double dh1,
    double dh2,
    double& cut_vol,
    double& fill_vol,
    double& cut_area,
    double& fill_area,
    double& zero_area) noexcept {
    if (tri_area <= 1e-14) {
        return;
    }
    constexpr double kEps = 1e-9;
    const double dhs[3] = {dh0, dh1, dh2};

    int pos_cnt = 0;
    int neg_cnt = 0;
    for (int i = 0; i < 3; ++i) {
        if (dhs[i] > kEps) ++pos_cnt;
        else if (dhs[i] < -kEps) ++neg_cnt;
    }

    if (pos_cnt == 0 && neg_cnt == 0) {
        zero_area += tri_area;
        return;
    }
    if (neg_cnt == 0) {
        fill_vol += tri_area * ((std::max)(0.0, dh0) + (std::max)(0.0, dh1) + (std::max)(0.0, dh2)) / 3.0;
        fill_area += tri_area;
        return;
    }
    if (pos_cnt == 0) {
        cut_vol += tri_area * ((std::max)(0.0, -dh0) + (std::max)(0.0, -dh1) + (std::max)(0.0, -dh2)) / 3.0;
        cut_area += tri_area;
        return;
    }

    // 混合符号三棱柱：定位独立异号顶点 lone_idx，由相似三角形面积比直接得出亚精确解析解
    int lone = 0;
    if ((dhs[0] > 0.0 && dhs[1] <= 0.0 && dhs[2] <= 0.0) ||
        (dhs[0] < 0.0 && dhs[1] >= 0.0 && dhs[2] >= 0.0)) {
        lone = 0;
    } else if ((dhs[1] > 0.0 && dhs[0] <= 0.0 && dhs[2] <= 0.0) ||
               (dhs[1] < 0.0 && dhs[0] >= 0.0 && dhs[2] >= 0.0)) {
        lone = 1;
    } else {
        lone = 2;
    }

    const int i1 = (lone + 1) % 3;
    const int i2 = (lone + 2) % 3;
    const double h0 = dhs[lone];
    const double h1 = dhs[i1];
    const double h2 = dhs[i2];

    const double t1 = h0 / (h0 - h1);
    const double t2 = h0 / (h0 - h2);
    const double tip_ratio = t1 * t2;
    const double area_tip = tri_area * tip_ratio;
    const double area_quad = tri_area * (1.0 - tip_ratio);

    // 独立锥角子棱柱：顶点高差为 h0，零线上两点高差均为 0，平均高为 h0 / 3
    // 剩余四边形子棱柱可精确分解为两子三角形：面积占比分别为 (1 - t1) 与 t1*(1 - t2)
    const double area_q1 = tri_area * (1.0 - t1);
    const double area_q2 = (std::max)(0.0, area_quad - area_q1);

    if (h0 > 0.0) {
        fill_vol += area_tip * (h0 / 3.0);
        fill_area += area_tip;
        cut_vol += area_q1 * ((-h1 - h2) / 3.0) + area_q2 * (-h2 / 3.0);
        cut_area += area_quad;
    } else {
        cut_vol += area_tip * (-h0 / 3.0);
        cut_area += area_tip;
        fill_vol += area_q1 * ((h1 + h2) / 3.0) + area_q2 * (h2 / 3.0);
        fill_area += area_quad;
    }
}

/**
 * @brief 在单个完整方格内运行 Marching Squares 精确追踪零填挖分界线段（含鞍点消歧）
 */
void ExtractZeroContoursForCell(
    const GridCornerSample* corners[4],
    std::vector<ZeroContourSegment>& out_segments) {
    constexpr double kEps = 1e-9;

    // 判定 4 个角点是否处于正侧 (delta_z >= 0)
    int mask = 0;
    for (int i = 0; i < 4; ++i) {
        if (corners[i]->delta_z >= 0.0) {
            mask |= (1 << i);
        }
    }
    if (mask == 0 || mask == 15) {
        return;  // 全挖或全填，无零填挖交线
    }

    // 计算某条边 (a -> b) 上的精确零填挖交点三维坐标
    auto interp_edge = [&](int a, int b) noexcept -> Vec3d {
        const GridCornerSample* ca = corners[a];
        const GridCornerSample* cb = corners[b];
        const double denom = ca->delta_z - cb->delta_z;
        const double t = (std::abs(denom) > kEps)
                             ? std::clamp(ca->delta_z / denom, 0.0, 1.0)
                             : 0.5;
        return {
            ca->x + t * (cb->x - ca->x),
            ca->y + t * (cb->y - ca->y),
            ca->orig_z + t * (cb->orig_z - ca->orig_z)
        };
    };

    // 边编号约定：0=(0->1 下), 1=(1->2 右), 2=(2->3 上), 3=(3->0 左)
    Vec3d edge_pts[4]{};
    bool edge_hit[4]{false, false, false, false};
    int hit_edges[4]{};
    int hit_count = 0;

    for (int e = 0; e < 4; ++e) {
        const int a = e;
        const int b = (e + 1) & 3;
        const bool sign_a = (mask & (1 << a)) != 0;
        const bool sign_b = (mask & (1 << b)) != 0;
        if (sign_a != sign_b) {
            edge_pts[e] = interp_edge(a, b);
            edge_hit[e] = true;
            hit_edges[hit_count++] = e;
        }
    }

    if (hit_count == 2) {
        const Vec3d& p0 = edge_pts[hit_edges[0]];
        const Vec3d& p1 = edge_pts[hit_edges[1]];
        if (p0.DistanceSquared2D(p1) > 1e-10) {
            out_segments.push_back({p0, p1});
        }
    } else if (hit_count == 4) {
        // 鞍点情形 (mask == 5 或 10)：利用中心平均高差符号消除连接二义性
        const double center_dh =
            0.25 * (corners[0]->delta_z + corners[1]->delta_z + corners[2]->delta_z + corners[3]->delta_z);
        const bool connect_03_12 =
            ((mask == 5) && (center_dh >= 0.0)) || ((mask == 10) && (center_dh < 0.0));
        if (connect_03_12) {
            out_segments.push_back({edge_pts[0], edge_pts[3]});
            out_segments.push_back({edge_pts[1], edge_pts[2]});
        } else {
            out_segments.push_back({edge_pts[0], edge_pts[1]});
            out_segments.push_back({edge_pts[2], edge_pts[3]});
        }
    }
}

/**
 * @brief 查询某平面坐标 (x, y) 的原地面高程与设计高程
 */
bool SamplePairElevations(
    const TiledTinSurface& period1,
    const TiledTinSurface* period2,
    bool use_uniform_z,
    double uniform_z,
    double x,
    double y,
    double& out_orig_z,
    double& out_design_z) noexcept {
    if (!period1.QueryElevationAt(x, y, out_orig_z, nullptr)) {
        return false;
    }
    if (use_uniform_z) {
        out_design_z = uniform_z;
        return true;
    }
    if (period2 == nullptr) {
        return false;
    }
    return period2->QueryElevationAt(x, y, out_design_z, nullptr);
}

}  // namespace

OperationResult GridEarthworkCalculator::Compute(
    const TiledTinSurface& period1_original,
    const TiledTinSurface* period2_target,
    const GridEarthworkOptions& options,
    GridEarthworkReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = GridEarthworkReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "cell_size=" << options.cell_size
            << ", rot_deg=" << options.rotation_deg
            << ", uniform_design=" << (options.use_uniform_design_elevation ? 1 : 0)
            << ", roi_pts=" << options.roi_polygon.size();
    ScopedDiagContext diag_ctx("GRID_EW", __func__, ctx_oss.str());

    // 1. 严格入参合法性检查
    if (!period1_original.IsValid()) {
        const std::string err = "基准期原地面三角网无效，无法执行方格网法土方算量";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (!options.use_uniform_design_elevation &&
        (period2_target == nullptr || !period2_target->IsValid())) {
        const std::string err = "对比期目标面三角网无效（若需按单一平场标高算量请启用统一设计标高模式）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (!std::isfinite(options.cell_size) || options.cell_size < 0.5 || options.cell_size > 500.0) {
        const std::string err =
            "方格网边长非法（允许范围 0.5m ~ 500.0m，收到 " + std::to_string(options.cell_size) + " m）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (!std::isfinite(options.rotation_deg)) {
        const std::string err = "方格网旋转方位角为非法数值";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (options.use_uniform_design_elevation && !std::isfinite(options.design_elevation_local_z)) {
        const std::string err = "统一平场设计标高为非法非有限数值";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    const bool has_roi = (options.roi_polygon.size() >= 3);

    // 2. 计算有效平面算量包围盒（两期交集或与 ROI 交集）
    BoundingBox3d active_box = period1_original.Bounds();
    if (!options.use_uniform_design_elevation && period2_target != nullptr) {
        const BoundingBox3d& b2 = period2_target->Bounds();
        active_box.min_pt.x = (std::max)(active_box.min_pt.x, b2.min_pt.x);
        active_box.min_pt.y = (std::max)(active_box.min_pt.y, b2.min_pt.y);
        active_box.max_pt.x = (std::min)(active_box.max_pt.x, b2.max_pt.x);
        active_box.max_pt.y = (std::min)(active_box.max_pt.y, b2.max_pt.y);
    }
    if (has_roi) {
        BoundingBox3d roi_box;
        for (const Vec3d& p : options.roi_polygon) {
            roi_box.Expand(p);
        }
        active_box.min_pt.x = (std::max)(active_box.min_pt.x, roi_box.min_pt.x);
        active_box.min_pt.y = (std::max)(active_box.min_pt.y, roi_box.min_pt.y);
        active_box.max_pt.x = (std::min)(active_box.max_pt.x, roi_box.max_pt.x);
        active_box.max_pt.y = (std::min)(active_box.max_pt.y, roi_box.max_pt.y);
    }

    if (active_box.min_pt.x >= active_box.max_pt.x || active_box.min_pt.y >= active_box.max_pt.y) {
        const std::string err = "算量区域无有效平面重叠范围（请检查两期三角网或 ROI 范围线位置）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 3. 建立任意旋转角方格网坐标系 (O, u, v) 并求取覆盖活跃区的精确行列范围
    const double rad = options.rotation_deg * kPi / 180.0;
    const double cos_a = std::cos(rad);
    const double sin_a = std::sin(rad);
    const double cell_sz = options.cell_size;

    const double base_ox = options.use_custom_origin ? options.origin_local_x : active_box.min_pt.x;
    const double base_oy = options.use_custom_origin ? options.origin_local_y : active_box.min_pt.y;

    // 投影活跃矩形的 4 个角点（或 ROI 全部顶点）至旋转后的方格网坐标轴
    double min_u = (std::numeric_limits<double>::max)();
    double max_u = std::numeric_limits<double>::lowest();
    double min_v = (std::numeric_limits<double>::max)();
    double max_v = std::numeric_limits<double>::lowest();

    auto expand_uv = [&](double wx, double wy) noexcept {
        const double dx = wx - base_ox;
        const double dy = wy - base_oy;
        const double u = dx * cos_a + dy * sin_a;
        const double v = -dx * sin_a + dy * cos_a;
        if (u < min_u) min_u = u;
        if (u > max_u) max_u = u;
        if (v < min_v) min_v = v;
        if (v > max_v) max_v = v;
    };

    expand_uv(active_box.min_pt.x, active_box.min_pt.y);
    expand_uv(active_box.max_pt.x, active_box.min_pt.y);
    expand_uv(active_box.max_pt.x, active_box.max_pt.y);
    expand_uv(active_box.min_pt.x, active_box.max_pt.y);

    const int64_t col_start = static_cast<int64_t>(std::floor(min_u / cell_sz));
    const int64_t col_end = static_cast<int64_t>(std::ceil(max_u / cell_sz));
    const int64_t row_start = static_cast<int64_t>(std::floor(min_v / cell_sz));
    const int64_t row_end = static_cast<int64_t>(std::ceil(max_v / cell_sz));

    const uint64_t cols = static_cast<uint64_t>((std::max<int64_t>)(1, col_end - col_start));
    const uint64_t rows = static_cast<uint64_t>((std::max<int64_t>)(1, row_end - row_start));
    const uint64_t total_cells = cols * rows;

    if (total_cells > kMaxAllowedGridCells) {
        const std::string err =
            "方格网单元总数过大 (" + std::to_string(cols) + "×" + std::to_string(rows) + " = " +
            std::to_string(total_cells) + " 格，超过安全上限 " + std::to_string(kMaxAllowedGridCells) +
            " 格)。请增大方格边长或指定较小的闭合范围线 (ROI)";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    // 规范化起算左下角原点（对齐至第 (col_start, row_start) 角点）
    const double u0 = static_cast<double>(col_start) * cell_sz;
    const double v0 = static_cast<double>(row_start) * cell_sz;
    const double origin_x = base_ox + u0 * cos_a - v0 * sin_a;
    const double origin_y = base_oy + u0 * sin_a + v0 * cos_a;

    // 确定并行工作线程数
    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }
    if (total_cells < 512) {
        num_threads = 1;
    }
    num_threads = (std::min)(num_threads, static_cast<size_t>(rows));

    // 4. 多线程并行预采样 (cols + 1) x (rows + 1) 共享角点高程矩阵（减少 75% 定位开销）
    const size_t corner_cols = static_cast<size_t>(cols + 1);
    const size_t corner_rows = static_cast<size_t>(rows + 1);
    std::vector<GridCornerSample> corner_grid(corner_cols * corner_rows);

    auto sample_corners_worker = [&](size_t r_begin, size_t r_end) {
        for (size_t r = r_begin; r < r_end; ++r) {
            const double gv = static_cast<double>(r) * cell_sz;
            for (size_t c = 0; c < corner_cols; ++c) {
                const double gu = static_cast<double>(c) * cell_sz;
                const double wx = origin_x + gu * cos_a - gv * sin_a;
                const double wy = origin_y + gu * sin_a + gv * cos_a;

                GridCornerSample& node = corner_grid[r * corner_cols + c];
                node.x = wx;
                node.y = wy;
                node.inside_roi = has_roi ? (PointInSimplePoly2D(wx, wy, options.roi_polygon) ? 1 : 0) : 1;

                double oz = 0.0;
                double dz = 0.0;
                if (SamplePairElevations(
                        period1_original,
                        period2_target,
                        options.use_uniform_design_elevation,
                        options.design_elevation_local_z,
                        wx,
                        wy,
                        oz,
                        dz)) {
                    node.orig_z = oz;
                    node.design_z = dz;
                    node.delta_z = dz - oz;
                    node.surface_valid = 1;
                }
            }
        }
    };

    if (num_threads <= 1) {
        sample_corners_worker(0, corner_rows);
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const size_t chunk = (corner_rows + num_threads - 1) / num_threads;
        for (size_t t = 0; t < num_threads; ++t) {
            const size_t rb = t * chunk;
            if (rb >= corner_rows) break;
            const size_t re = (std::min)(corner_rows, rb + chunk);
            workers.emplace_back(sample_corners_worker, rb, re);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    // 5. 多线程并行计算全部方格体积、面积、逐格明细与零填挖分界线
    struct ThreadCellAccumulator {
        KahanSum cut_vol;
        KahanSum fill_vol;
        KahanSum cut_area;
        KahanSum fill_area;
        KahanSum zero_area;
        double max_cut = 0.0;
        double max_fill = 0.0;
        uint32_t full_cells = 0;
        uint32_t partial_cells = 0;
        std::vector<GridCellDetail> cells;
        std::vector<ZeroContourSegment> zero_segs;
    };

    std::vector<ThreadCellAccumulator> thread_acc(num_threads);
    const double full_cell_area = cell_sz * cell_sz;
    const double quarter_tri_area = 0.25 * full_cell_area;

    auto eval_cells_worker = [&](size_t t_idx, size_t r_begin, size_t r_end) {
        ThreadCellAccumulator& acc = thread_acc[t_idx];
        if (options.export_cell_details) {
            acc.cells.reserve((r_end - r_begin) * static_cast<size_t>(cols) / 2 + 16);
        }

        for (size_t r = r_begin; r < r_end; ++r) {
            for (size_t c = 0; c < static_cast<size_t>(cols); ++c) {
                const GridCornerSample* corners[4] = {
                    &corner_grid[r * corner_cols + c],
                    &corner_grid[r * corner_cols + (c + 1)],
                    &corner_grid[(r + 1) * corner_cols + (c + 1)],
                    &corner_grid[(r + 1) * corner_cols + c]
                };

                uint8_t surf_mask = 0;
                uint8_t roi_mask = 0;
                double cx[4]{};
                double cy[4]{};
                for (int k = 0; k < 4; ++k) {
                    cx[k] = corners[k]->x;
                    cy[k] = corners[k]->y;
                    if (corners[k]->surface_valid) surf_mask |= static_cast<uint8_t>(1u << k);
                    if (corners[k]->inside_roi) roi_mask |= static_cast<uint8_t>(1u << k);
                }

                // 四个角点均不在有效表面内且也不被 ROI 穿过时快速跳过
                const bool roi_cuts = has_roi && DoesRoiBoundaryCutCell(cx, cy, options.roi_polygon);
                if (surf_mask == 0 && !roi_cuts) {
                    continue;
                }
                if (has_roi && roi_mask == 0 && !roi_cuts) {
                    continue;
                }

                double cell_cut_v = 0.0;
                double cell_fill_v = 0.0;
                double cell_cut_a = 0.0;
                double cell_fill_a = 0.0;
                double cell_zero_a = 0.0;
                bool is_partial = false;

                const bool is_standard_full_cell =
                    (surf_mask == 0x0F) && (!has_roi || (roi_mask == 0x0F && !roi_cuts));

                if (is_standard_full_cell) {
                    // 完整标准方格：采用对称四三棱柱法（对角线无关，同号严格等于四方棱柱公式）
                    const double dh0 = corners[0]->delta_z;
                    const double dh1 = corners[1]->delta_z;
                    const double dh2 = corners[2]->delta_z;
                    const double dh3 = corners[3]->delta_z;
                    const double dh_mid = 0.25 * (dh0 + dh1 + dh2 + dh3);

                    for (int k = 0; k < 4; ++k) {
                        const double dk = corners[k]->delta_z;
                        if (dk > acc.max_fill) acc.max_fill = dk;
                        if (-dk > acc.max_cut) acc.max_cut = -dk;
                    }

                    IntegrateTrianglePrismExact(
                        quarter_tri_area, dh0, dh1, dh_mid,
                        cell_cut_v, cell_fill_v, cell_cut_a, cell_fill_a, cell_zero_a);
                    IntegrateTrianglePrismExact(
                        quarter_tri_area, dh1, dh2, dh_mid,
                        cell_cut_v, cell_fill_v, cell_cut_a, cell_fill_a, cell_zero_a);
                    IntegrateTrianglePrismExact(
                        quarter_tri_area, dh2, dh3, dh_mid,
                        cell_cut_v, cell_fill_v, cell_cut_a, cell_fill_a, cell_zero_a);
                    IntegrateTrianglePrismExact(
                        quarter_tri_area, dh3, dh0, dh_mid,
                        cell_cut_v, cell_fill_v, cell_cut_a, cell_fill_a, cell_zero_a);

                    if (options.export_zero_contours) {
                        ExtractZeroContoursForCell(corners, acc.zero_segs);
                    }
                    ++acc.full_cells;
                } else {
                    // 残缺边缘方格（被任意凹凸 ROI 边界或地形外边缘切割）：采用 4×4 子网格高精度微分积分
                    is_partial = true;
                    constexpr int kSubDiv = 4;
                    const double sub_step = cell_sz / static_cast<double>(kSubDiv);
                    const double sub_area = sub_step * sub_step;
                    const double base_u = static_cast<double>(c) * cell_sz;
                    const double base_v = static_cast<double>(r) * cell_sz;
                    int valid_sub_cnt = 0;

                    for (int sr = 0; sr < kSubDiv; ++sr) {
                        const double sv = base_v + (static_cast<double>(sr) + 0.5) * sub_step;
                        for (int sc = 0; sc < kSubDiv; ++sc) {
                            const double su = base_u + (static_cast<double>(sc) + 0.5) * sub_step;
                            const double wx = origin_x + su * cos_a - sv * sin_a;
                            const double wy = origin_y + su * sin_a + sv * cos_a;
                            if (has_roi && !PointInSimplePoly2D(wx, wy, options.roi_polygon)) {
                                continue;
                            }
                            double oz = 0.0;
                            double dz = 0.0;
                            if (!SamplePairElevations(
                                    period1_original,
                                    period2_target,
                                    options.use_uniform_design_elevation,
                                    options.design_elevation_local_z,
                                    wx,
                                    wy,
                                    oz,
                                    dz)) {
                                continue;
                            }
                            ++valid_sub_cnt;
                            const double dh = dz - oz;
                            if (dh > 1e-9) {
                                cell_fill_v += sub_area * dh;
                                cell_fill_a += sub_area;
                                if (dh > acc.max_fill) acc.max_fill = dh;
                            } else if (dh < -1e-9) {
                                cell_cut_v += sub_area * (-dh);
                                cell_cut_a += sub_area;
                                if (-dh > acc.max_cut) acc.max_cut = -dh;
                            } else {
                                cell_zero_a += sub_area;
                            }
                        }
                    }

                    if (valid_sub_cnt == 0) {
                        continue;
                    }
                    if (options.export_zero_contours && surf_mask == 0x0F) {
                        ExtractZeroContoursForCell(corners, acc.zero_segs);
                    }
                    ++acc.partial_cells;
                }

                acc.cut_vol.Add(cell_cut_v);
                acc.fill_vol.Add(cell_fill_v);
                acc.cut_area.Add(cell_cut_a);
                acc.fill_area.Add(cell_fill_a);
                acc.zero_area.Add(cell_zero_a);

                if (options.export_cell_details) {
                    GridCellDetail det{};
                    det.col = static_cast<int32_t>(c);
                    det.row = static_cast<int32_t>(r);
                    det.center_local_x = 0.25 * (cx[0] + cx[1] + cx[2] + cx[3]);
                    det.center_local_y = 0.25 * (cy[0] + cy[1] + cy[2] + cy[3]);
                    for (int k = 0; k < 4; ++k) {
                        det.corner_x[k] = cx[k];
                        det.corner_y[k] = cy[k];
                        det.orig_z[k] = corners[k]->orig_z;
                        det.design_z[k] = corners[k]->design_z;
                        det.delta_z[k] = corners[k]->delta_z;
                    }
                    det.valid_corner_mask = static_cast<uint8_t>(surf_mask & roi_mask);
                    det.is_partial_cell = is_partial;
                    det.cut_volume_m3 = cell_cut_v;
                    det.fill_volume_m3 = cell_fill_v;
                    det.cut_area_m2 = cell_cut_a;
                    det.fill_area_m2 = cell_fill_a;
                    acc.cells.push_back(det);
                }
            }
        }
    };

    if (num_threads <= 1) {
        eval_cells_worker(0, 0, static_cast<size_t>(rows));
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const size_t chunk = (static_cast<size_t>(rows) + num_threads - 1) / num_threads;
        for (size_t t = 0; t < num_threads; ++t) {
            const size_t rb = t * chunk;
            if (rb >= static_cast<size_t>(rows)) break;
            const size_t re = (std::min)(static_cast<size_t>(rows), rb + chunk);
            workers.emplace_back(eval_cells_worker, t, rb, re);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    // 6. 确定性按行序归并全部线程累加结果
    KahanSum total_cut_v, total_fill_v, total_cut_a, total_fill_a, total_zero_a;
    size_t total_detail_cells = 0;
    size_t total_zero_segs = 0;

    for (const auto& acc : thread_acc) {
        total_cut_v.Add(acc.cut_vol.sum);
        total_fill_v.Add(acc.fill_vol.sum);
        total_cut_a.Add(acc.cut_area.sum);
        total_fill_a.Add(acc.fill_area.sum);
        total_zero_a.Add(acc.zero_area.sum);
        out_report.max_cut_depth_m = (std::max)(out_report.max_cut_depth_m, acc.max_cut);
        out_report.max_fill_height_m = (std::max)(out_report.max_fill_height_m, acc.max_fill);
        out_report.full_cell_count += acc.full_cells;
        out_report.partial_cell_count += acc.partial_cells;
        total_detail_cells += acc.cells.size();
        total_zero_segs += acc.zero_segs.size();
    }

    out_report.valid_cell_count = out_report.full_cell_count + out_report.partial_cell_count;
    if (out_report.valid_cell_count == 0) {
        const std::string err = "方格网覆盖范围内未采样到任何有效重叠地形数据";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    if (options.export_cell_details) {
        out_report.cells.reserve(total_detail_cells);
        for (auto& acc : thread_acc) {
            out_report.cells.insert(
                out_report.cells.end(), acc.cells.begin(), acc.cells.end());
        }
    }
    if (options.export_zero_contours) {
        out_report.zero_contours.reserve(total_zero_segs);
        for (auto& acc : thread_acc) {
            out_report.zero_contours.insert(
                out_report.zero_contours.end(), acc.zero_segs.begin(), acc.zero_segs.end());
        }
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.cut_volume_m3 = total_cut_v.sum;
    out_report.fill_volume_m3 = total_fill_v.sum;
    out_report.net_volume_m3 = total_fill_v.sum - total_cut_v.sum;
    out_report.cut_area_m2 = total_cut_a.sum;
    out_report.fill_area_m2 = total_fill_a.sum;
    out_report.zero_area_m2 = total_zero_a.sum;
    out_report.total_area_m2 = total_cut_a.sum + total_fill_a.sum + total_zero_a.sum;
    out_report.cell_size = cell_sz;
    out_report.rotation_deg = options.rotation_deg;
    out_report.origin_local_x = origin_x;
    out_report.origin_local_y = origin_y;
    out_report.grid_cols = static_cast<uint32_t>(cols);
    out_report.grid_rows = static_cast<uint32_t>(rows);
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[GRID_EW] 方格网算量完成: %ux%u (有效 %u 格, 零线 %zu 段) | 挖=%.2f m³, 填=%.2f m³, 耗时 %.2f ms",
        out_report.grid_cols,
        out_report.grid_rows,
        out_report.valid_cell_count,
        out_report.zero_contours.size(),
        out_report.cut_volume_m3,
        out_report.fill_volume_m3,
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

