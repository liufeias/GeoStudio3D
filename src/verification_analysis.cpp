/**
 * @file verification_analysis.cpp
 * @brief 企业级土方成果三维核验引擎实现（多期实时剖面采样 + 填挖高差 3D 红蓝热力网格）
 *
 * 工程健壮性与高性能实现细节：
 *   1. 【多期剖面采样】：
 *      - 先对输入折线执行非有限值与重合点清洗，自动计算累计里程表并合并等距整点与转折角点；
 *      - 若测线过长导致点数超过 `max_samples`，自动按严格上界等比例放宽采样步长，确保任意长度路线
 *        均可在毫秒内返回且永不撑爆前端 Canvas 内存；
 *      - 首两期剖面面积积分采用精确零点求交拆分法，杜绝挖填相互抵消。
 *   2. 【3D 填挖高差热力网格】：
 *      - 自适应分辨率计算：当用户未指定步长或步长过细导致格数超出 `max_grid_cells` 时，自动通过
 *        $\sqrt{W \cdot H / N_{\max}}$ 平滑推算安全分辨率；
 *      - 并行预采样共享格点高程矩阵（减少 75% 定位开销），支持任意凹凸 ROI 多边形精确裁剪；
 *      - 紧凑顶点索引压缩：仅向显存数组输出至少被 1 个有效热力三角形引用的顶点，减少带宽浪费；
 *      - 边缘三有效点方格自动补全单个三角形，消除斜向 ROI 边界锯齿空洞；
 *      - 基于 `std::nth_element` 以 $O(N)$ 线性复杂度计算 5% / 95% 分位数色标区间，兼顾精准与极速。
 */

#include "geo_kernel/verification_analysis.hpp"

#include <algorithm>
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

/**
 * @brief 射线奇偶法判定二维点 (px, py) 是否位于任意简单多边形（含凹多边形）内部
 */
bool PointInSimplePolygon2D(double px, double py, const std::vector<Vec3d>& poly) noexcept {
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
 * @brief 按累计平面距离 dist_m 在折线折点序列上线性插值求取二维平面坐标
 */
Vec3d EvalPolylineAtDistance(
    const std::vector<Vec3d>& clean_pts,
    const std::vector<double>& cum_dist,
    double dist_m) noexcept {
    const size_t n = clean_pts.size();
    const double clamped = std::clamp(dist_m, 0.0, cum_dist.back());

    auto it = std::upper_bound(cum_dist.begin(), cum_dist.end(), clamped);
    size_t seg = (it == cum_dist.begin()) ? 0 : static_cast<size_t>((it - cum_dist.begin()) - 1);
    if (seg >= n - 1) {
        seg = n - 2;
    }

    const double d0 = cum_dist[seg];
    const double len = (std::max)(1e-9, cum_dist[seg + 1] - d0);
    const double t = std::clamp((clamped - d0) / len, 0.0, 1.0);
    const Vec3d& a = clean_pts[seg];
    const Vec3d& b = clean_pts[seg + 1];
    return {
        a.x + (b.x - a.x) * t,
        a.y + (b.y - a.y) * t,
        a.z + (b.z - a.z) * t
    };
}

/**
 * @brief 单点查询原地面与目标面高程（支持两期 TIN 或统一平场标高）
 */
bool QueryHeatmapPairZ(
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

/**
 * @brief 热力网格共享角点采样缓存节点
 */
struct HeatmapCornerNode {
    double x = 0.0;
    double y = 0.0;
    double render_z = 0.0;
    double delta_z = 0.0;
    uint8_t valid = 0;
};

}  // namespace

// ==============================================================================
// 一、ProfileComparisonSampler 实现：多期实时高程剖面对比采样
// ==============================================================================

OperationResult ProfileComparisonSampler::Sample(
    const std::vector<ProfileSurfaceInput>& surfaces,
    const ProfileSampleOptions& options,
    MultiPeriodProfileReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = MultiPeriodProfileReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "surfaces=" << surfaces.size()
            << ", poly_pts=" << options.polyline.size()
            << ", step=" << options.sample_step_m;
    ScopedDiagContext diag_ctx("PROFILE", __func__, ctx_oss.str());

    // 1. 严格校验输入曲面与切线折点
    if (surfaces.empty()) {
        const std::string err = "未指定任何参与剖面对比的地形曲面期数";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    std::vector<ProfileSurfaceInput> valid_surfaces;
    valid_surfaces.reserve(surfaces.size());
    for (const ProfileSurfaceInput& s : surfaces) {
        if (s.surface != nullptr && s.surface->IsValid()) {
            valid_surfaces.push_back(s);
        }
    }
    if (valid_surfaces.empty()) {
        const std::string err = "所选期数均尚未构建有效三角网，无法采样高程剖面";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    if (options.polyline.size() < 2) {
        const std::string err = "剖面切线至少需要 2 个坐标顶点";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    // 2. 清洗折线重合顶点并构建累计平面里程表
    std::vector<Vec3d> clean_pts;
    clean_pts.reserve(options.polyline.size());
    for (const Vec3d& p : options.polyline) {
        if (!std::isfinite(p.x) || !std::isfinite(p.y)) {
            continue;
        }
        const double safe_z = std::isfinite(p.z) ? p.z : 0.0;
        if (clean_pts.empty() || clean_pts.back().DistanceSquared2D(p) > 1e-8) {
            clean_pts.emplace_back(p.x, p.y, safe_z);
        }
    }
    if (clean_pts.size() < 2) {
        const std::string err = "剖面切线去重后有效顶点数不足 2 个";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    std::vector<double> cum_dist(clean_pts.size(), 0.0);
    for (size_t i = 1; i < clean_pts.size(); ++i) {
        const double seg = std::hypot(
            clean_pts[i].x - clean_pts[i - 1].x,
            clean_pts[i].y - clean_pts[i - 1].y);
        cum_dist[i] = cum_dist[i - 1] + seg;
    }
    const double total_len = cum_dist.back();
    if (total_len < 1e-4) {
        const std::string err = "剖面切线平面总长度过短 (< 0.1 mm)";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    // 3. 确定受安全上限保护的实际采样步长并生成有序里程采样序列
    const uint32_t max_cap = std::clamp(options.max_samples, 16u, 32768u);
    double req_step =
        (std::isfinite(options.sample_step_m) && options.sample_step_m >= 0.05)
            ? options.sample_step_m
            : 0.5;
    const uint32_t reserved_corners =
        options.include_polyline_vertices ? static_cast<uint32_t>(clean_pts.size()) : 2u;
    const uint32_t uniform_budget =
        (max_cap > reserved_corners + 2u) ? (max_cap - reserved_corners) : 16u;
    const double min_safe_step = total_len / static_cast<double>(uniform_budget);
    const double eff_step = (std::max)(req_step, min_safe_step);

    std::vector<double> raw_dists;
    raw_dists.reserve(static_cast<size_t>(std::ceil(total_len / eff_step)) + clean_pts.size() + 4);
    raw_dists.push_back(0.0);
    for (double d = eff_step; d < total_len - 1e-5; d += eff_step) {
        raw_dists.push_back(d);
    }
    if (options.include_polyline_vertices) {
        for (size_t i = 1; i + 1 < cum_dist.size(); ++i) {
            raw_dists.push_back(cum_dist[i]);
        }
    }
    raw_dists.push_back(total_len);
    std::sort(raw_dists.begin(), raw_dists.end());

    out_report.distances_m.reserve(raw_dists.size());
    out_report.plan_points.reserve(raw_dists.size());
    for (double d : raw_dists) {
        if (!out_report.distances_m.empty() &&
            std::abs(d - out_report.distances_m.back()) < 1e-4) {
            continue;
        }
        out_report.distances_m.push_back(d);
        out_report.plan_points.push_back(EvalPolylineAtDistance(clean_pts, cum_dist, d));
    }

    const size_t sample_cnt = out_report.distances_m.size();
    out_report.total_length_m = total_len;
    out_report.effective_sample_step_m = eff_step;
    out_report.sample_count = static_cast<uint32_t>(sample_cnt);

    // 4. 为每一期曲面分配结果数组并执行多线程高程采样
    const size_t surf_cnt = valid_surfaces.size();
    out_report.series.resize(surf_cnt);
    const double kNan = std::numeric_limits<double>::quiet_NaN();

    for (size_t s = 0; s < surf_cnt; ++s) {
        ProfileSeriesData& sd = out_report.series[s];
        sd.slot_id = valid_surfaces[s].slot_id;
        sd.local_z.assign(sample_cnt, kNan);
        sd.global_z.assign(sample_cnt, kNan);
        sd.valid_mask.assign(sample_cnt, 0u);
    }

    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }
    if (sample_cnt * surf_cnt < 512) {
        num_threads = 1;
    }
    num_threads = (std::min)(num_threads, sample_cnt);

    auto sample_worker = [&](size_t i_begin, size_t i_end) {
        for (size_t i = i_begin; i < i_end; ++i) {
            const Vec3d& pt = out_report.plan_points[i];
            for (size_t s = 0; s < surf_cnt; ++s) {
                double lz = 0.0;
                if (valid_surfaces[s].surface->QueryElevationAt(pt.x, pt.y, lz, nullptr)) {
                    ProfileSeriesData& sd = out_report.series[s];
                    sd.local_z[i] = lz;
                    sd.global_z[i] = valid_surfaces[s].rtc_origin_z + lz;
                    sd.valid_mask[i] = 1u;
                }
            }
        }
    };

    if (num_threads <= 1) {
        sample_worker(0, sample_cnt);
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const size_t chunk = (sample_cnt + num_threads - 1) / num_threads;
        for (size_t t = 0; t < num_threads; ++t) {
            const size_t ib = t * chunk;
            if (ib >= sample_cnt) break;
            const size_t ie = (std::min)(sample_cnt, ib + chunk);
            workers.emplace_back(sample_worker, ib, ie);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    // 5. 汇总各期剖面极值并回填参考平面 Z（用于 3D 视口贴地显示剖面线）
    bool any_surface_hit = false;
    for (size_t s = 0; s < surf_cnt; ++s) {
        ProfileSeriesData& sd = out_report.series[s];
        double min_gz = (std::numeric_limits<double>::max)();
        double max_gz = std::numeric_limits<double>::lowest();
        uint32_t v_cnt = 0;

        for (size_t i = 0; i < sample_cnt; ++i) {
            if (sd.valid_mask[i] != 0u) {
                const double gz = sd.global_z[i];
                if (gz < min_gz) min_gz = gz;
                if (gz > max_gz) max_gz = gz;
                ++v_cnt;
                if (s == 0) {
                    out_report.plan_points[i].z = sd.local_z[i];
                }
            }
        }
        sd.valid_count = v_cnt;
        if (v_cnt > 0) {
            sd.min_global_z = min_gz;
            sd.max_global_z = max_gz;
            any_surface_hit = true;
        }
    }

    if (!any_surface_hit) {
        const std::string err = "剖面切线完全位于所选三角网覆盖范围之外，未采集到有效高程";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 6. 若包含 2 期及以上有效数据，对首两期执行精确零点切分剖面挖填截面积统计
    if (surf_cnt >= 2) {
        const ProfileSeriesData& base_s = out_report.series[0];
        const ProfileSeriesData& tgt_s = out_report.series[1];
        double cut_area = 0.0;
        double fill_area = 0.0;
        double max_cut = 0.0;
        double max_fill = 0.0;
        bool has_overlap = false;

        bool prev_ok = false;
        double prev_d = 0.0;
        double prev_dh = 0.0;

        for (size_t i = 0; i < sample_cnt; ++i) {
            if (base_s.valid_mask[i] == 0u || tgt_s.valid_mask[i] == 0u) {
                prev_ok = false;
                continue;
            }
            has_overlap = true;
            const double d = out_report.distances_m[i];
            const double dh = tgt_s.global_z[i] - base_s.global_z[i];
            if (dh > max_fill) max_fill = dh;
            if (-dh > max_cut) max_cut = -dh;

            if (prev_ok) {
                const double w = d - prev_d;
                if (prev_dh >= 0.0 && dh >= 0.0) {
                    fill_area += 0.5 * (prev_dh + dh) * w;
                } else if (prev_dh <= 0.0 && dh <= 0.0) {
                    cut_area += 0.5 * (-prev_dh - dh) * w;
                } else {
                    const double t = prev_dh / (prev_dh - dh);
                    const double w1 = w * t;
                    const double w2 = w * (1.0 - t);
                    if (prev_dh > 0.0) {
                        fill_area += 0.5 * prev_dh * w1;
                        cut_area += 0.5 * (-dh) * w2;
                    } else {
                        cut_area += 0.5 * (-prev_dh) * w1;
                        fill_area += 0.5 * dh * w2;
                    }
                }
            }
            prev_ok = true;
            prev_d = d;
            prev_dh = dh;
        }

        out_report.has_pair_comparison = has_overlap;
        out_report.pair_cut_area_m2 = cut_area;
        out_report.pair_fill_area_m2 = fill_area;
        out_report.pair_max_cut_depth_m = max_cut;
        out_report.pair_max_fill_height_m = max_fill;
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[PROFILE] 多期剖面采样完成: %zu 期, %u 点 (全长 %.2f m, 步长 %.2f m) | 耗时 %.2f ms",
        surf_cnt,
        out_report.sample_count,
        out_report.total_length_m,
        out_report.effective_sample_step_m,
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

// ==============================================================================
// 二、CutFillHeatmapGenerator 实现：填挖高差 3D 红蓝热力网格生成
// ==============================================================================

OperationResult CutFillHeatmapGenerator::Generate(
    const TiledTinSurface& period1_original,
    const TiledTinSurface* period2_target,
    const CutFillHeatmapOptions& options,
    CutFillHeatmapMesh& out_mesh) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_mesh = CutFillHeatmapMesh{};

    std::ostringstream ctx_oss;
    ctx_oss << "grid_step=" << options.grid_step_m
            << ", max_cells=" << options.max_grid_cells
            << ", uniform=" << (options.use_uniform_design_elevation ? 1 : 0)
            << ", roi_pts=" << options.roi_polygon.size();
    ScopedDiagContext diag_ctx("HEATMAP", __func__, ctx_oss.str());

    // 1. 入参合法性校验
    if (!period1_original.IsValid()) {
        const std::string err = "基准期原地面三角网无效，无法生成填挖高差热力图";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (!options.use_uniform_design_elevation &&
        (period2_target == nullptr || !period2_target->IsValid())) {
        const std::string err = "对比期目标面三角网无效，无法生成两期填挖高差热力图";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (options.use_uniform_design_elevation && !std::isfinite(options.design_elevation_local_z)) {
        const std::string err = "统一平场设计标高为非法数值";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    const bool has_roi = (options.roi_polygon.size() >= 3);

    // 2. 求取有效平面重叠包围盒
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

    const double span_x = active_box.max_pt.x - active_box.min_pt.x;
    const double span_y = active_box.max_pt.y - active_box.min_pt.y;
    if (span_x <= 1e-4 || span_y <= 1e-4) {
        const std::string err = "热力图生成区域无有效平面重叠范围";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 3. 自适应步长与显存安全上限保护
    const uint32_t max_cells = std::clamp(options.max_grid_cells, 400u, 250000u);
    double eff_step =
        (std::isfinite(options.grid_step_m) && options.grid_step_m > 0.05)
            ? options.grid_step_m
            : std::sqrt((span_x * span_y) / 40000.0);
    eff_step = (std::max)(0.25, eff_step);

    const double min_step_by_cap = std::sqrt((span_x * span_y) / static_cast<double>(max_cells));
    if (eff_step < min_step_by_cap) {
        eff_step = min_step_by_cap;
    }

    uint32_t cols = static_cast<uint32_t>((std::max)(1.0, std::ceil(span_x / eff_step)));
    uint32_t rows = static_cast<uint32_t>((std::max)(1.0, std::ceil(span_y / eff_step)));
    while (static_cast<uint64_t>(cols) * static_cast<uint64_t>(rows) > max_cells) {
        eff_step *= 1.1;
        cols = static_cast<uint32_t>((std::max)(1.0, std::ceil(span_x / eff_step)));
        rows = static_cast<uint32_t>((std::max)(1.0, std::ceil(span_y / eff_step)));
    }

    const double step_x = span_x / static_cast<double>(cols);
    const double step_y = span_y / static_cast<double>(rows);
    const double z_lift =
        (std::isfinite(options.z_lift_m) && options.z_lift_m >= 0.0) ? options.z_lift_m : 0.08;

    const size_t corner_cols = static_cast<size_t>(cols) + 1u;
    const size_t corner_rows = static_cast<size_t>(rows) + 1u;
    std::vector<HeatmapCornerNode> grid(corner_cols * corner_rows);

    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }
    if (corner_cols * corner_rows < 2048) {
        num_threads = 1;
    }
    num_threads = (std::min)(num_threads, corner_rows);

    // 4. 多线程并行采样全部共享格点高程与高差
    auto sample_grid_worker = [&](size_t r_begin, size_t r_end) {
        for (size_t r = r_begin; r < r_end; ++r) {
            const double wy = active_box.min_pt.y + static_cast<double>(r) * step_y;
            for (size_t c = 0; c < corner_cols; ++c) {
                const double wx = active_box.min_pt.x + static_cast<double>(c) * step_x;
                HeatmapCornerNode& node = grid[r * corner_cols + c];
                node.x = wx;
                node.y = wy;

                if (has_roi && !PointInSimplePolygon2D(wx, wy, options.roi_polygon)) {
                    continue;
                }
                double oz = 0.0;
                double dz = 0.0;
                if (!QueryHeatmapPairZ(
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
                // 贴合两期中较高一侧的表面并微抬升，避免在三维透视中穿模闪烁 (Z-Fighting)
                node.render_z = (std::max)(oz, dz) + z_lift;
                node.delta_z = dz - oz;
                node.valid = 1u;
            }
        }
    };

    if (num_threads <= 1) {
        sample_grid_worker(0, corner_rows);
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const size_t chunk = (corner_rows + num_threads - 1) / num_threads;
        for (size_t t = 0; t < num_threads; ++t) {
            const size_t rb = t * chunk;
            if (rb >= corner_rows) break;
            const size_t re = (std::min)(corner_rows, rb + chunk);
            workers.emplace_back(sample_grid_worker, rb, re);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    // 5. 构建紧凑索引网格（自动剔除孤立无用角点，3 有效角点边缘格自动补三角消除边界锯齿）
    constexpr uint32_t kInvalidIdx = 0xFFFFFFFFu;
    std::vector<uint32_t> remap(grid.size(), kInvalidIdx);
    out_mesh.positions_xyz.reserve(grid.size() * 3u);
    out_mesh.delta_z.reserve(grid.size());
    out_mesh.indices.reserve(static_cast<size_t>(cols) * static_cast<size_t>(rows) * 6u);

    auto get_or_emit_vertex = [&](size_t grid_idx) -> uint32_t {
        uint32_t mapped = remap[grid_idx];
        if (mapped == kInvalidIdx) {
            mapped = static_cast<uint32_t>(out_mesh.delta_z.size());
            remap[grid_idx] = mapped;
            const HeatmapCornerNode& nd = grid[grid_idx];
            out_mesh.positions_xyz.push_back(static_cast<float>(nd.x));
            out_mesh.positions_xyz.push_back(static_cast<float>(nd.y));
            out_mesh.positions_xyz.push_back(static_cast<float>(nd.render_z));
            out_mesh.delta_z.push_back(static_cast<float>(nd.delta_z));
        }
        return mapped;
    };

    const double half_cell_area = 0.5 * step_x * step_y;
    const double zero_eps =
        (std::isfinite(options.zero_band_threshold_m) && options.zero_band_threshold_m >= 0.0)
            ? options.zero_band_threshold_m
            : 0.05;

    auto emit_triangle = [&](size_t g0, size_t g1, size_t g2) {
        const uint32_t i0 = get_or_emit_vertex(g0);
        const uint32_t i1 = get_or_emit_vertex(g1);
        const uint32_t i2 = get_or_emit_vertex(g2);
        out_mesh.indices.push_back(i0);
        out_mesh.indices.push_back(i1);
        out_mesh.indices.push_back(i2);

        const double avg_dh =
            (grid[g0].delta_z + grid[g1].delta_z + grid[g2].delta_z) / 3.0;
        if (avg_dh > zero_eps) {
            out_mesh.fill_area_m2 += half_cell_area;
        } else if (avg_dh < -zero_eps) {
            out_mesh.cut_area_m2 += half_cell_area;
        } else {
            out_mesh.zero_area_m2 += half_cell_area;
        }
    };

    for (size_t r = 0; r < static_cast<size_t>(rows); ++r) {
        for (size_t c = 0; c < static_cast<size_t>(cols); ++c) {
            const size_t g00 = r * corner_cols + c;
            const size_t g10 = r * corner_cols + (c + 1);
            const size_t g11 = (r + 1) * corner_cols + (c + 1);
            const size_t g01 = (r + 1) * corner_cols + c;

            const uint8_t mask = static_cast<uint8_t>(
                (grid[g00].valid ? 1u : 0u) |
                (grid[g10].valid ? 2u : 0u) |
                (grid[g11].valid ? 4u : 0u) |
                (grid[g01].valid ? 8u : 0u));

            if (mask == 0x0Fu) {
                // 完整 4 角点方格：按两个 CCW 三角形切分
                emit_triangle(g00, g10, g11);
                emit_triangle(g00, g11, g01);
            } else if (mask == 0x07u) {
                emit_triangle(g00, g10, g11);
            } else if (mask == 0x0Bu) {
                emit_triangle(g00, g10, g01);
            } else if (mask == 0x0Du) {
                emit_triangle(g00, g11, g01);
            } else if (mask == 0x0Eu) {
                emit_triangle(g10, g11, g01);
            }
        }
    }

    if (out_mesh.indices.empty() || out_mesh.delta_z.empty()) {
        const std::string err = "热力图采样区域内未生成任何有效高差面片（请检查重叠范围或 ROI）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 6. 线性 $O(N)$ 计算高差极值、均值与抗飞点 5% / 95% 分位数色标范围
    std::vector<double> dz_copy;
    dz_copy.reserve(out_mesh.delta_z.size());
    double min_dz = (std::numeric_limits<double>::max)();
    double max_dz = std::numeric_limits<double>::lowest();
    double sum_dz = 0.0;

    for (float fz : out_mesh.delta_z) {
        const double d = static_cast<double>(fz);
        dz_copy.push_back(d);
        if (d < min_dz) min_dz = d;
        if (d > max_dz) max_dz = d;
        sum_dz += d;
    }

    const size_t n_verts = dz_copy.size();
    const size_t idx_p05 = (std::min)(n_verts - 1u, static_cast<size_t>(n_verts * 0.05));
    const size_t idx_p95 = (std::min)(n_verts - 1u, static_cast<size_t>(n_verts * 0.95));
    std::nth_element(dz_copy.begin(), dz_copy.begin() + static_cast<std::ptrdiff_t>(idx_p05), dz_copy.end());
    const double p05 = dz_copy[idx_p05];
    std::nth_element(dz_copy.begin(), dz_copy.begin() + static_cast<std::ptrdiff_t>(idx_p95), dz_copy.end());
    const double p95 = dz_copy[idx_p95];

    const auto end_tp = std::chrono::steady_clock::now();
    out_mesh.vertex_count = static_cast<uint32_t>(n_verts);
    out_mesh.triangle_count = static_cast<uint32_t>(out_mesh.indices.size() / 3u);
    out_mesh.grid_cols = cols;
    out_mesh.grid_rows = rows;
    out_mesh.effective_grid_step_m = 0.5 * (step_x + step_y);
    out_mesh.min_delta_z_m = min_dz;
    out_mesh.max_delta_z_m = max_dz;
    out_mesh.p05_delta_z_m = p05;
    out_mesh.p95_delta_z_m = p95;
    out_mesh.mean_delta_z_m = sum_dz / static_cast<double>(n_verts);
    out_mesh.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[HEATMAP] 填挖高差 3D 热力网格生成完成: %u 顶点, %u 三角形 (步长 %.2f m) | ΔZ=[%.2f, %.2f] m (P05=%.2f, P95=%.2f), 耗时 %.2f ms",
        out_mesh.vertex_count,
        out_mesh.triangle_count,
        out_mesh.effective_grid_step_m,
        out_mesh.min_delta_z_m,
        out_mesh.max_delta_z_m,
        out_mesh.p05_delta_z_m,
        out_mesh.p95_delta_z_m,
        out_mesh.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

