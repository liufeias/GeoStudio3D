/**
 * @file hydrology_analysis.cpp
 * @brief 企业级场地水文排水分析、落水径流追踪与三维贴地表面积精密量测引擎实现 (v2.8.0)
 *
 * 核心算法严谨性说明：
 *   1. 【Barnes (2014) Priority-Flood 精确洼地蓄水检测】：
 *      - 以矩阵所有边界有效格点及临空边缘格点作为天然排水出口，推入小顶堆；
 *      - 按高程由低到高依次弹出并向 8 邻域漫水扩张：对未访问邻居 $v$，其精确溢流水面高程为
 *        $Z_{\text{fill}}(v) = \max(Z(v), Z_{\text{fill}}(u))$，积水深度 $d(v) = Z_{\text{fill}}(v) - Z(v)$；
 *      - 同时维护带微小梯度引导的 `guided_z` 序列（当 $Z(v) \le \text{guided\_z}(u)$ 时赋予
 *        $\text{guided\_z}(u) + 10^{-5}$），确保在绝对平地与洼地内部计算 D8 流向时严格无环、拓扑可排。
 *   2. 【D8 坡面流向与拓扑汇水面积累积】：
 *      - 将所有有效格点按 `guided_z` 降序排列，自高向低单遍累加每个格点的上游汇水格数 `accum`；
 *      - 抽取流向箭头时按网格步距均匀布点并优先保留主汇水通道箭头，兼顾视觉整洁与工程可读性。
 *   3. 【二阶龙格-库塔 (RK2) 连续地表梯度落水径流追踪】：
 *      - 在任意坐标点直接对高精度 `TiledTinSurface` 执行中心差分计算光滑地表梯度，若遇微小平地
 *        自动切换 8 方向局部探测寻低，内置防回环振荡检测，精准判定“落入局部积水坑”或“排出场界”。
 *   4. 【任意凹凸多边形 3D 贴地斜表面积精确积分】：
 *      - 全在多边形内部的三角面片直接采用三维叉积 $\frac{1}{2}\|(P_1-P_0)\times(P_2-P_0)\|$ 解析累加；
 *      - 跨越任意凹凸多边形边界的三角面片采用 $4\times 4 = 16$ 重心子三角细分判定，消除边缘锯齿误差。
 */

#include "geo_kernel/hydrology_analysis.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <limits>
#include <numeric>
#include <queue>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel {
namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr double kRadToDeg = 180.0 / kPi;

// 8 邻域方向偏移表（dx, dy）与归一化步长系数
constexpr int kDirDx[8] = {1, 1, 0, -1, -1, -1, 0, 1};
constexpr int kDirDy[8] = {0, 1, 1, 1, 0, -1, -1, -1};
constexpr double kDirDistScale[8] = {
    1.0, 1.4142135623730951, 1.0, 1.4142135623730951,
    1.0, 1.4142135623730951, 1.0, 1.4142135623730951
};

/**
 * @brief 射线奇偶法判定二维点是否位于任意简单多边形（含凹多边形）内部
 */
bool PointInSimplePolygon2D(double px, double py, const std::vector<Vec3d>& poly) noexcept {
    const size_t n = poly.size();
    if (n < 3) return true;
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
 * @brief Priority-Flood 最小堆节点
 */
struct FloodQueueNode {
    double guided_z = 0.0;
    uint32_t cell_idx = 0;

    bool operator>(const FloodQueueNode& other) const noexcept {
        return guided_z > other.guided_z;
    }
};

/**
 * @brief 在三角网表面通过中心差分估算连续二维梯度 (dz/dx, dz/dy)
 */
bool EvalSurfaceGradientAt(
    const TiledTinSurface& surface,
    double x,
    double y,
    double z_center,
    double probe_delta,
    double& out_gx,
    double& out_gy) noexcept {
    double z_px = 0.0, z_mx = 0.0, z_py = 0.0, z_my = 0.0;
    const bool ok_px = surface.QueryElevationAt(x + probe_delta, y, z_px, nullptr);
    const bool ok_mx = surface.QueryElevationAt(x - probe_delta, y, z_mx, nullptr);
    const bool ok_py = surface.QueryElevationAt(x, y + probe_delta, z_py, nullptr);
    const bool ok_my = surface.QueryElevationAt(x, y - probe_delta, z_my, nullptr);

    if (ok_px && ok_mx) {
        out_gx = (z_px - z_mx) / (2.0 * probe_delta);
    } else if (ok_px) {
        out_gx = (z_px - z_center) / probe_delta;
    } else if (ok_mx) {
        out_gx = (z_center - z_mx) / probe_delta;
    } else {
        return false;
    }

    if (ok_py && ok_my) {
        out_gy = (z_py - z_my) / (2.0 * probe_delta);
    } else if (ok_py) {
        out_gy = (z_py - z_center) / probe_delta;
    } else if (ok_my) {
        out_gy = (z_center - z_my) / probe_delta;
    } else {
        return false;
    }
    return true;
}

}  // namespace

// ==============================================================================
// 一、HydrologyAnalyzer::AnalyzeSurface — Priority-Flood 积水检测 + D8 坡面流向分析
// ==============================================================================

OperationResult HydrologyAnalyzer::AnalyzeSurface(
    const TiledTinSurface& surface,
    const HydrologyAnalysisOptions& options,
    HydrologyAnalysisReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = HydrologyAnalysisReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "step=" << options.grid_step_m
            << ", max_cells=" << options.max_grid_cells
            << ", min_depth=" << options.min_pond_depth_m
            << ", roi_pts=" << options.roi_polygon.size();
    ScopedDiagContext diag_ctx("HYDROLOGY", __func__, ctx_oss.str());

    if (!surface.IsValid()) {
        const std::string err = "目标地形三角网尚未构建或为空，无法执行水文排水分析";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    const bool has_roi = (options.roi_polygon.size() >= 3);
    BoundingBox3d box = surface.Bounds();
    if (has_roi) {
        BoundingBox3d roi_box;
        for (const Vec3d& p : options.roi_polygon) {
            roi_box.Expand(p);
        }
        box.min_pt.x = (std::max)(box.min_pt.x, roi_box.min_pt.x);
        box.min_pt.y = (std::max)(box.min_pt.y, roi_box.min_pt.y);
        box.max_pt.x = (std::min)(box.max_pt.x, roi_box.max_pt.x);
        box.max_pt.y = (std::min)(box.max_pt.y, roi_box.max_pt.y);
    }

    const double span_x = box.max_pt.x - box.min_pt.x;
    const double span_y = box.max_pt.y - box.min_pt.y;
    if (span_x <= 1e-3 || span_y <= 1e-3) {
        const std::string err = "水文分析范围过小或与地形无有效重叠";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 1. 自适应确定受安全上限保护的水文网格分辨率
    const uint32_t max_cells = std::clamp(options.max_grid_cells, 400u, 250000u);
    double eff_step =
        (std::isfinite(options.grid_step_m) && options.grid_step_m >= 0.1)
            ? options.grid_step_m
            : std::sqrt((span_x * span_y) / 50000.0);
    eff_step = (std::max)(0.25, eff_step);

    const double min_step_by_cap = std::sqrt((span_x * span_y) / static_cast<double>(max_cells));
    if (eff_step < min_step_by_cap) {
        eff_step = min_step_by_cap;
    }

    uint32_t cols = static_cast<uint32_t>((std::max)(2.0, std::ceil(span_x / eff_step)));
    uint32_t rows = static_cast<uint32_t>((std::max)(2.0, std::ceil(span_y / eff_step)));
    while (static_cast<uint64_t>(cols) * static_cast<uint64_t>(rows) > max_cells) {
        eff_step *= 1.1;
        cols = static_cast<uint32_t>((std::max)(2.0, std::ceil(span_x / eff_step)));
        rows = static_cast<uint32_t>((std::max)(2.0, std::ceil(span_y / eff_step)));
    }

    const double dx = span_x / static_cast<double>(cols);
    const double dy = span_y / static_cast<double>(rows);
    const double cell_area = dx * dy;
    const size_t total_cells = static_cast<size_t>(cols) * static_cast<size_t>(rows);

    // 2. 多线程并行采样 DEM 规则高程矩阵
    std::vector<double> elev(total_cells, 0.0);
    std::vector<uint8_t> valid(total_cells, 0u);

    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }
    if (total_cells < 2048) num_threads = 1;
    num_threads = (std::min)(num_threads, static_cast<size_t>(rows));

    auto sample_worker = [&](uint32_t r_begin, uint32_t r_end) {
        for (uint32_t r = r_begin; r < r_end; ++r) {
            const double wy = box.min_pt.y + (static_cast<double>(r) + 0.5) * dy;
            for (uint32_t c = 0; c < cols; ++c) {
                const double wx = box.min_pt.x + (static_cast<double>(c) + 0.5) * dx;
                if (has_roi && !PointInSimplePolygon2D(wx, wy, options.roi_polygon)) {
                    continue;
                }
                double z = 0.0;
                if (surface.QueryElevationAt(wx, wy, z, nullptr) && std::isfinite(z)) {
                    const size_t idx = static_cast<size_t>(r) * cols + c;
                    elev[idx] = z;
                    valid[idx] = 1u;
                }
            }
        }
    };

    if (num_threads <= 1) {
        sample_worker(0, rows);
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const uint32_t chunk = (rows + static_cast<uint32_t>(num_threads) - 1u) /
                               static_cast<uint32_t>(num_threads);
        for (size_t t = 0; t < num_threads; ++t) {
            const uint32_t rb = static_cast<uint32_t>(t) * chunk;
            if (rb >= rows) break;
            const uint32_t re = (std::min)(rows, rb + chunk);
            workers.emplace_back(sample_worker, rb, re);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    uint32_t valid_cnt = 0;
    for (uint8_t v : valid) {
        if (v != 0u) ++valid_cnt;
    }
    if (valid_cnt < 4) {
        const std::string err = "有效水文采样网格点数量不足，无法执行坡面流向与积水分析";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 3. Barnes Priority-Flood 精确洼地蓄水填充：确定所有格点的溢流水面高程 filled_z 与无环引导高程 guided_z
    std::vector<double> filled_z = elev;
    std::vector<double> guided_z = elev;
    std::vector<uint8_t> visited(total_cells, 0u);
    std::priority_queue<
        FloodQueueNode,
        std::vector<FloodQueueNode>,
        std::greater<FloodQueueNode>> pq;

    auto is_boundary_outlet = [&](uint32_t r, uint32_t c) -> bool {
        if (r == 0 || c == 0 || r + 1 == rows || c + 1 == cols) return true;
        for (int d = 0; d < 8; ++d) {
            const uint32_t nr = static_cast<uint32_t>(static_cast<int>(r) + kDirDy[d]);
            const uint32_t nc = static_cast<uint32_t>(static_cast<int>(c) + kDirDx[d]);
            if (valid[static_cast<size_t>(nr) * cols + nc] == 0u) {
                return true;
            }
        }
        return false;
    };

    for (uint32_t r = 0; r < rows; ++r) {
        for (uint32_t c = 0; c < cols; ++c) {
            const size_t idx = static_cast<size_t>(r) * cols + c;
            if (valid[idx] != 0u && is_boundary_outlet(r, c)) {
                visited[idx] = 1u;
                pq.push({guided_z[idx], static_cast<uint32_t>(idx)});
            }
        }
    }

    constexpr double kFlatEpsilon = 1e-5;
    while (!pq.empty()) {
        const FloodQueueNode cur = pq.top();
        pq.pop();
        const uint32_t u = cur.cell_idx;
        const uint32_t ur = u / cols;
        const uint32_t uc = u % cols;

        for (int d = 0; d < 8; ++d) {
            const int nr_i = static_cast<int>(ur) + kDirDy[d];
            const int nc_i = static_cast<int>(uc) + kDirDx[d];
            if (nr_i < 0 || nc_i < 0 || nr_i >= static_cast<int>(rows) || nc_i >= static_cast<int>(cols)) {
                continue;
            }
            const size_t v = static_cast<size_t>(nr_i) * cols + static_cast<size_t>(nc_i);
            if (valid[v] == 0u || visited[v] != 0u) {
                continue;
            }
            visited[v] = 1u;
            if (elev[v] < filled_z[u]) {
                filled_z[v] = filled_z[u];
            }
            if (elev[v] <= guided_z[u] + kFlatEpsilon) {
                guided_z[v] = guided_z[u] + kFlatEpsilon;
            } else {
                guided_z[v] = elev[v];
            }
            pq.push({guided_z[v], static_cast<uint32_t>(v)});
        }
    }

    // 4. 识别低洼积水盆地（连通分量 BFS 聚类）并提取精确水岸轮廓线段
    const double min_pond_depth =
        (std::isfinite(options.min_pond_depth_m) && options.min_pond_depth_m >= 0.005)
            ? options.min_pond_depth_m
            : 0.05;
    const double min_pond_area =
        (std::isfinite(options.min_pond_area_m2) && options.min_pond_area_m2 >= 0.0)
            ? options.min_pond_area_m2
            : 2.0;

    std::vector<double> pond_depth(total_cells, 0.0);
    std::vector<uint8_t> is_pond_cell(total_cells, 0u);
    for (size_t i = 0; i < total_cells; ++i) {
        if (valid[i] != 0u) {
            const double d = filled_z[i] - elev[i];
            if (d >= min_pond_depth) {
                pond_depth[i] = d;
                is_pond_cell[i] = 1u;
            }
        }
    }

    std::vector<int32_t> basin_label(total_cells, -1);
    std::vector<uint32_t> bfs_queue;
    bfs_queue.reserve(1024);
    std::vector<PondingBasinInfo> raw_ponds;

    for (uint32_t r = 0; r < rows; ++r) {
        for (uint32_t c = 0; c < cols; ++c) {
            const size_t seed = static_cast<size_t>(r) * cols + c;
            if (is_pond_cell[seed] == 0u || basin_label[seed] >= 0) {
                continue;
            }

            const int32_t cur_label = static_cast<int32_t>(raw_ponds.size());
            bfs_queue.clear();
            bfs_queue.push_back(static_cast<uint32_t>(seed));
            basin_label[seed] = cur_label;

            double sum_x = 0.0, sum_y = 0.0, sum_vol = 0.0;
            double max_d = 0.0;
            double min_z = (std::numeric_limits<double>::max)();
            Vec3d lowest_pt{};
            double spill_z = filled_z[seed];

            for (size_t qh = 0; qh < bfs_queue.size(); ++qh) {
                const uint32_t u = bfs_queue[qh];
                const uint32_t ur = u / cols;
                const uint32_t uc = u % cols;
                const double wx = box.min_pt.x + (static_cast<double>(uc) + 0.5) * dx;
                const double wy = box.min_pt.y + (static_cast<double>(ur) + 0.5) * dy;
                const double dep = pond_depth[u];

                sum_x += wx;
                sum_y += wy;
                sum_vol += dep * cell_area;
                if (dep > max_d) max_d = dep;
                if (elev[u] < min_z) {
                    min_z = elev[u];
                    lowest_pt = {wx, wy, elev[u]};
                }
                if (filled_z[u] > spill_z) spill_z = filled_z[u];

                for (int d = 0; d < 8; ++d) {
                    const int nr_i = static_cast<int>(ur) + kDirDy[d];
                    const int nc_i = static_cast<int>(uc) + kDirDx[d];
                    if (nr_i < 0 || nc_i < 0 || nr_i >= static_cast<int>(rows) || nc_i >= static_cast<int>(cols)) {
                        continue;
                    }
                    const size_t v = static_cast<size_t>(nr_i) * cols + static_cast<size_t>(nc_i);
                    if (is_pond_cell[v] != 0u && basin_label[v] < 0) {
                        basin_label[v] = cur_label;
                        bfs_queue.push_back(static_cast<uint32_t>(v));
                    }
                }
            }

            const double area_m2 = static_cast<double>(bfs_queue.size()) * cell_area;
            if (area_m2 < min_pond_area) {
                // 滤除面积小于阈值的微小噪点，并重置标记以免误绘制水岸线
                for (uint32_t u : bfs_queue) {
                    is_pond_cell[u] = 0u;
                    basin_label[u] = -2;
                }
                continue;
            }

            PondingBasinInfo info;
            info.lowest_local_pt = lowest_pt;
            info.centroid_local_pt = {
                sum_x / static_cast<double>(bfs_queue.size()),
                sum_y / static_cast<double>(bfs_queue.size()),
                spill_z
            };
            info.spill_elevation_local_z = spill_z;
            info.max_depth_m = max_d;
            info.avg_depth_m = (area_m2 > 1e-9) ? (sum_vol / area_m2) : 0.0;
            info.area_m2 = area_m2;
            info.storage_volume_m3 = sum_vol;
            info.cell_count = static_cast<uint32_t>(bfs_queue.size());
            raw_ponds.push_back(info);
        }
    }

    // 按蓄水容积降序排列并重新分配 1-based 编号
    std::sort(
        raw_ponds.begin(),
        raw_ponds.end(),
        [](const PondingBasinInfo& a, const PondingBasinInfo& b) {
            return a.storage_volume_m3 > b.storage_volume_m3;
        });

    for (size_t i = 0; i < raw_ponds.size(); ++i) {
        raw_ponds[i].basin_id = static_cast<uint32_t>(i + 1u);
        out_report.total_ponding_area_m2 += raw_ponds[i].area_m2;
        out_report.total_ponding_volume_m3 += raw_ponds[i].storage_volume_m3;
        if (raw_ponds[i].max_depth_m > out_report.max_ponding_depth_m) {
            out_report.max_ponding_depth_m = raw_ponds[i].max_depth_m;
        }
    }

    // 提取所有有效积水坑的精确水岸线网格边（供 3D 视口以亮青色高亮围合）
    out_report.pond_outlines.reserve(raw_ponds.size() * 32u);
    for (uint32_t r = 0; r < rows; ++r) {
        const double y0 = box.min_pt.y + static_cast<double>(r) * dy;
        const double y1 = y0 + dy;
        for (uint32_t c = 0; c < cols; ++c) {
            const size_t idx = static_cast<size_t>(r) * cols + c;
            if (is_pond_cell[idx] == 0u) continue;
            const double x0 = box.min_pt.x + static_cast<double>(c) * dx;
            const double x1 = x0 + dx;
            const double wz = filled_z[idx] + 0.12;

            // 下边
            if (r == 0 || is_pond_cell[static_cast<size_t>(r - 1) * cols + c] == 0u) {
                out_report.pond_outlines.push_back({{x0, y0, wz}, {x1, y0, wz}});
            }
            // 上边
            if (r + 1 == rows || is_pond_cell[static_cast<size_t>(r + 1) * cols + c] == 0u) {
                out_report.pond_outlines.push_back({{x0, y1, wz}, {x1, y1, wz}});
            }
            // 左边
            if (c == 0 || is_pond_cell[idx - 1] == 0u) {
                out_report.pond_outlines.push_back({{x0, y0, wz}, {x0, y1, wz}});
            }
            // 右边
            if (c + 1 == cols || is_pond_cell[idx + 1] == 0u) {
                out_report.pond_outlines.push_back({{x1, y0, wz}, {x1, y1, wz}});
            }
        }
    }

    // 5. D8 坡面流向计算 + 高程降序拓扑汇水面积累积
    std::vector<int8_t> flow_dir(total_cells, -1);
    std::vector<double> slope_pct(total_cells, 0.0);
    std::vector<uint32_t> sorted_valid;
    sorted_valid.reserve(valid_cnt);

    double sum_slope_pct = 0.0;
    uint32_t flat_cells = 0;
    const double avg_cell_step = 0.5 * (dx + dy);

    for (uint32_t r = 0; r < rows; ++r) {
        for (uint32_t c = 0; c < cols; ++c) {
            const size_t u = static_cast<size_t>(r) * cols + c;
            if (valid[u] == 0u) continue;
            sorted_valid.push_back(static_cast<uint32_t>(u));

            int8_t best_d = -1;
            double best_guided_drop_rate = 0.0;
            double best_true_slope = 0.0;

            for (int d = 0; d < 8; ++d) {
                const int nr_i = static_cast<int>(r) + kDirDy[d];
                const int nc_i = static_cast<int>(c) + kDirDx[d];
                if (nr_i < 0 || nc_i < 0 || nr_i >= static_cast<int>(rows) || nc_i >= static_cast<int>(cols)) {
                    continue;
                }
                const size_t v = static_cast<size_t>(nr_i) * cols + static_cast<size_t>(nc_i);
                if (valid[v] == 0u) continue;

                const double dist = avg_cell_step * kDirDistScale[d];
                const double g_rate = (guided_z[u] - guided_z[v]) / dist;
                if (g_rate > best_guided_drop_rate) {
                    best_guided_drop_rate = g_rate;
                    best_d = static_cast<int8_t>(d);
                    best_true_slope = (std::max)(0.0, (elev[u] - elev[v]) / dist);
                }
            }

            flow_dir[u] = best_d;
            const double sp = best_true_slope * 100.0;
            slope_pct[u] = sp;
            sum_slope_pct += sp;
            if (sp < 0.3) {
                ++flat_cells;
            }
        }
    }

    // 按 guided_z 严格降序排列以单遍无递归计算全部上游汇水格数
    std::sort(
        sorted_valid.begin(),
        sorted_valid.end(),
        [&](uint32_t a, uint32_t b) { return guided_z[a] > guided_z[b]; });

    std::vector<uint32_t> flow_accum(total_cells, 1u);
    for (uint32_t u : sorted_valid) {
        const int8_t d = flow_dir[u];
        if (d < 0) continue;
        const uint32_t ur = u / cols;
        const uint32_t uc = u % cols;
        const size_t v = static_cast<size_t>(static_cast<int>(ur) + kDirDy[d]) * cols +
                         static_cast<size_t>(static_cast<int>(uc) + kDirDx[d]);
        if (v < total_cells && valid[v] != 0u) {
            flow_accum[v] += flow_accum[u];
        }
    }

    // 6. 均匀抽稀生成 3D 坡面流向箭头场（控制总数 <= max_flow_arrows，主汇水线优先增强展示）
    const uint32_t max_arrows = std::clamp(options.max_flow_arrows, 100u, 12000u);
    const uint32_t stride = static_cast<uint32_t>(
        (std::max)(1.0, std::ceil(std::sqrt(static_cast<double>(valid_cnt) / static_cast<double>(max_arrows)))));
    const double arrow_len = avg_cell_step * static_cast<double>(stride) * 0.68;

    out_report.flow_arrows.reserve((std::min)(max_arrows, valid_cnt));
    for (uint32_t r = 0; r < rows; r += stride) {
        for (uint32_t c = 0; c < cols; c += stride) {
            if (out_report.flow_arrows.size() >= max_arrows) break;
            // 在当前 stride×stride 区块内择优选择汇水量最大的格点作为代表，清晰勾勒排水主通道
            uint32_t best_u = UINT32_MAX;
            uint32_t best_acc = 0;
            for (uint32_t dr = 0; dr < stride && r + dr < rows; ++dr) {
                for (uint32_t dc = 0; dc < stride && c + dc < cols; ++dc) {
                    const uint32_t cand = (r + dr) * cols + (c + dc);
                    if (valid[cand] != 0u && flow_dir[cand] >= 0 && flow_accum[cand] >= best_acc) {
                        best_acc = flow_accum[cand];
                        best_u = cand;
                    }
                }
            }
            if (best_u == UINT32_MAX) continue;

            const int8_t d = flow_dir[best_u];
            const uint32_t ur = best_u / cols;
            const uint32_t uc = best_u % cols;
            const double sx = box.min_pt.x + (static_cast<double>(uc) + 0.5) * dx;
            const double sy = box.min_pt.y + (static_cast<double>(ur) + 0.5) * dy;
            const double sz = elev[best_u] + 0.16;

            const double dir_len = kDirDistScale[d];
            const double ux = static_cast<double>(kDirDx[d]) / dir_len;
            const double uy = static_cast<double>(kDirDy[d]) / dir_len;
            const double ex = sx + ux * arrow_len;
            const double ey = sy + uy * arrow_len;
            double ez = sz;
            if (surface.QueryElevationAt(ex, ey, ez, nullptr)) {
                ez += 0.16;
            } else {
                ez = sz;
            }

            out_report.flow_arrows.push_back({
                {sx, sy, sz},
                {ex, ey, ez},
                slope_pct[best_u],
                flow_accum[best_u]
            });
        }
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.grid_cols = cols;
    out_report.grid_rows = rows;
    out_report.effective_grid_step_m = avg_cell_step;
    out_report.valid_cell_count = valid_cnt;
    out_report.ponding_basin_count = static_cast<uint32_t>(raw_ponds.size());
    out_report.mean_slope_pct = sum_slope_pct / static_cast<double>(valid_cnt);
    out_report.flat_area_ratio_pct =
        (static_cast<double>(flat_cells) / static_cast<double>(valid_cnt)) * 100.0;
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();
    out_report.ponds = std::move(raw_ponds);

    GEO_LOG_INFO(
        "[HYDROLOGY] 场地水文分析完成: %ux%u (步长 %.2fm) | 积水坑 %u 个 (总积水面积 %.1f m², 蓄水 %.1f m³), 箭头 %zu 支, 耗时 %.2f ms",
        cols,
        rows,
        out_report.effective_grid_step_m,
        out_report.ponding_basin_count,
        out_report.total_ponding_area_m2,
        out_report.total_ponding_volume_m3,
        out_report.flow_arrows.size(),
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

// ==============================================================================
// 二、HydrologyAnalyzer::TraceWaterDrop — RK2 连续地表梯度三维径流追踪
// ==============================================================================

OperationResult HydrologyAnalyzer::TraceWaterDrop(
    const TiledTinSurface& surface,
    const WaterDropOptions& options,
    WaterDropTraceResult& out_result) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_result = WaterDropTraceResult{};

    if (!surface.IsValid()) {
        return OperationResult::Fail(StatusCode::kEmptyDataset, "目标三角网无效，无法追踪落水径流");
    }

    double cur_x = options.start_local_pt.x;
    double cur_y = options.start_local_pt.y;
    double cur_z = 0.0;
    if (!std::isfinite(cur_x) || !std::isfinite(cur_y) ||
        !surface.QueryElevationAt(cur_x, cur_y, cur_z, nullptr)) {
        return OperationResult::Fail(
            StatusCode::kTileNotFound, "落水起始点位于目标地形三角网覆盖范围之外");
    }

    const double step_len =
        (std::isfinite(options.step_length_m) && options.step_length_m >= 0.1)
            ? std::clamp(options.step_length_m, 0.1, 10.0)
            : 0.5;
    const uint32_t max_steps = std::clamp(options.max_steps, 10u, 10000u);
    const double min_slope = (std::max)(1e-5, options.min_slope_ratio);
    const double probe_delta = (std::max)(0.15, step_len * 0.45);

    out_result.path_points.reserve(256);
    out_result.path_points.emplace_back(cur_x, cur_y, cur_z);

    const double start_z = cur_z;
    double len_2d = 0.0;
    double len_3d = 0.0;
    double max_slope = 0.0;

    for (uint32_t step = 0; step < max_steps; ++step) {
        double gx = 0.0, gy = 0.0;
        const bool grad_ok = EvalSurfaceGradientAt(surface, cur_x, cur_y, cur_z, probe_delta, gx, gy);

        double next_x = cur_x;
        double next_y = cur_y;
        double next_z = cur_z;
        bool moved = false;

        if (grad_ok) {
            const double g_norm = std::hypot(gx, gy);
            if (g_norm >= min_slope) {
                // RK2 中点法：先沿最陡下坡半步试探，再用中点梯度走全步，显著减小山谷折线锯齿
                const double dir1_x = -gx / g_norm;
                const double dir1_y = -gy / g_norm;
                const double mid_x = cur_x + dir1_x * (step_len * 0.5);
                const double mid_y = cur_y + dir1_y * (step_len * 0.5);
                double mid_z = 0.0;

                double use_dx = dir1_x;
                double use_dy = dir1_y;
                if (surface.QueryElevationAt(mid_x, mid_y, mid_z, nullptr)) {
                    double mgx = 0.0, mgy = 0.0;
                    if (EvalSurfaceGradientAt(surface, mid_x, mid_y, mid_z, probe_delta, mgx, mgy)) {
                        const double mg_norm = std::hypot(mgx, mgy);
                        if (mg_norm >= min_slope) {
                            use_dx = -mgx / mg_norm;
                            use_dy = -mgy / mg_norm;
                        }
                    }
                }

                const double cand_x = cur_x + use_dx * step_len;
                const double cand_y = cur_y + use_dy * step_len;
                double cand_z = 0.0;
                if (!surface.QueryElevationAt(cand_x, cand_y, cand_z, nullptr)) {
                    // 尝试半步贴近场界边缘后正常报告“排出测区边界”
                    if (surface.QueryElevationAt(mid_x, mid_y, mid_z, nullptr) && mid_z <= cur_z + 1e-4) {
                        const double d2 = std::hypot(mid_x - cur_x, mid_y - cur_y);
                        const double dz = cur_z - mid_z;
                        len_2d += d2;
                        len_3d += std::hypot(d2, dz);
                        out_result.path_points.emplace_back(mid_x, mid_y, mid_z);
                        cur_z = mid_z;
                    }
                    out_result.terminated_at_boundary = true;
                    break;
                }
                if (cand_z < cur_z - 1e-6) {
                    next_x = cand_x;
                    next_y = cand_y;
                    next_z = cand_z;
                    moved = true;
                }
            }
        }

        // 若中心差分遇到尖锐谷底或微小反坡，执行 8 方向局部寻低兜底，防止误判为洼地
        if (!moved) {
            double best_z = cur_z - 1e-6;
            bool hit_out = false;
            for (int d = 0; d < 8; ++d) {
                const double ux = static_cast<double>(kDirDx[d]) / kDirDistScale[d];
                const double uy = static_cast<double>(kDirDy[d]) / kDirDistScale[d];
                const double tx = cur_x + ux * step_len;
                const double ty = cur_y + uy * step_len;
                double tz = 0.0;
                if (!surface.QueryElevationAt(tx, ty, tz, nullptr)) {
                    hit_out = true;
                    continue;
                }
                if (tz < best_z) {
                    best_z = tz;
                    next_x = tx;
                    next_y = ty;
                    next_z = tz;
                    moved = true;
                }
            }
            if (!moved) {
                if (hit_out) {
                    out_result.terminated_at_boundary = true;
                } else {
                    out_result.terminated_at_sink = true;
                }
                break;
            }
        }

        // 防微小来回振荡保护：检测是否折返回前 2 步位置附近
        if (out_result.path_points.size() >= 2) {
            const Vec3d& prev2 = out_result.path_points[out_result.path_points.size() - 2];
            if (std::hypot(next_x - prev2.x, next_y - prev2.y) < step_len * 0.25) {
                out_result.terminated_at_sink = true;
                break;
            }
        }

        const double seg_2d = std::hypot(next_x - cur_x, next_y - cur_y);
        const double seg_drop = (std::max)(0.0, cur_z - next_z);
        const double seg_3d = std::hypot(seg_2d, seg_drop);
        const double local_slope_pct = (seg_2d > 1e-6) ? ((seg_drop / seg_2d) * 100.0) : 0.0;

        len_2d += seg_2d;
        len_3d += seg_3d;
        if (local_slope_pct > max_slope) max_slope = local_slope_pct;

        cur_x = next_x;
        cur_y = next_y;
        cur_z = next_z;
        out_result.path_points.emplace_back(cur_x, cur_y, cur_z);
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_result.total_length_2d_m = len_2d;
    out_result.total_length_3d_m = len_3d;
    out_result.total_drop_m = (std::max)(0.0, start_z - cur_z);
    out_result.avg_slope_pct =
        (len_2d > 1e-6) ? ((out_result.total_drop_m / len_2d) * 100.0) : 0.0;
    out_result.max_slope_pct = max_slope;
    out_result.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    return OperationResult::Ok();
}

// ==============================================================================
// 三、TerrainSpatialMeasurer::MeasurePolygonSurface — 任意凹凸多边形 3D 贴地面积精密量测
// ==============================================================================

OperationResult TerrainSpatialMeasurer::MeasurePolygonSurface(
    const TiledTinSurface& surface,
    double rtc_origin_z,
    const std::vector<Vec3d>& polygon,
    SurfaceMeasurementReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = SurfaceMeasurementReport{};

    if (!surface.IsValid()) {
        return OperationResult::Fail(StatusCode::kEmptyDataset, "目标三角网无效，无法量测贴地表面积");
    }
    if (polygon.size() < 3) {
        return OperationResult::Fail(StatusCode::kInvalidArgument, "面积量测闭合多边形至少需要 3 个顶点");
    }

    // 1. 计算多边形水平投影面积、2D/3D 贴地周长与 2D 包围盒
    BoundingBox3d poly_box;
    double shoelace = 0.0;
    double perim_2d = 0.0;
    double perim_3d = 0.0;

    const size_t n_poly = polygon.size();
    for (size_t i = 0; i < n_poly; ++i) {
        const Vec3d& a = polygon[i];
        const Vec3d& b = polygon[(i + 1) % n_poly];
        poly_box.Expand(a);
        shoelace += (a.x * b.y - b.x * a.y);

        const double seg_2d = std::hypot(b.x - a.x, b.y - a.y);
        perim_2d += seg_2d;

        // 沿多边形每条边按 1.0m 加密采样真实贴地三维长度
        const int seg_divs = std::clamp(static_cast<int>(std::ceil(seg_2d / 1.0)), 1, 500);
        double prev_x = a.x, prev_y = a.y, prev_z = a.z;
        surface.QueryElevationAt(prev_x, prev_y, prev_z, nullptr);

        for (int k = 1; k <= seg_divs; ++k) {
            const double t = static_cast<double>(k) / static_cast<double>(seg_divs);
            const double cx = a.x + (b.x - a.x) * t;
            const double cy = a.y + (b.y - a.y) * t;
            double cz = a.z + (b.z - a.z) * t;
            surface.QueryElevationAt(cx, cy, cz, nullptr);
            perim_3d += std::sqrt(
                (cx - prev_x) * (cx - prev_x) +
                (cy - prev_y) * (cy - prev_y) +
                (cz - prev_z) * (cz - prev_z));
            prev_x = cx;
            prev_y = cy;
            prev_z = cz;
        }
    }

    // 2. 遍历活跃三角面片执行精确 3D 表面积、面积加权高程与坡度积分
    const auto& verts = surface.Vertices();
    const auto& tris = surface.Triangles();

    double sum_area_2d = 0.0;
    double sum_area_3d = 0.0;
    double sum_weighted_z = 0.0;
    double sum_weighted_slope = 0.0;
    double min_z = (std::numeric_limits<double>::max)();
    double max_z = std::numeric_limits<double>::lowest();
    double max_slope_deg = 0.0;
    uint64_t covered_tris = 0;

    constexpr int kSubDiv = 4;  // 边界相交三角形采用 4x4=16 子重心微元精确裁切

    for (const TinTriangle& t : tris) {
        if (!t.is_active) continue;
        if (t.v[0] >= verts.size() || t.v[1] >= verts.size() || t.v[2] >= verts.size()) continue;

        const Vec3d p0 = verts[t.v[0]].Position();
        const Vec3d p1 = verts[t.v[1]].Position();
        const Vec3d p2 = verts[t.v[2]].Position();

        // 快速包围盒排斥
        const double t_min_x = (std::min)({p0.x, p1.x, p2.x});
        const double t_max_x = (std::max)({p0.x, p1.x, p2.x});
        const double t_min_y = (std::min)({p0.y, p1.y, p2.y});
        const double t_max_y = (std::max)({p0.y, p1.y, p2.y});
        if (t_max_x < poly_box.min_pt.x || t_min_x > poly_box.max_pt.x ||
            t_max_y < poly_box.min_pt.y || t_min_y > poly_box.max_pt.y) {
            continue;
        }

        const bool in0 = PointInSimplePolygon2D(p0.x, p0.y, polygon);
        const bool in1 = PointInSimplePolygon2D(p1.x, p1.y, polygon);
        const bool in2 = PointInSimplePolygon2D(p2.x, p2.y, polygon);

        const Vec3d e1 = p1 - p0;
        const Vec3d e2 = p2 - p0;
        const Vec3d cross = e1.Cross(e2);
        const double tri_area_3d = 0.5 * cross.Length();
        const double tri_area_2d = 0.5 * std::abs(cross.z);
        if (tri_area_2d <= 1e-10) continue;

        const double horiz_n = std::hypot(cross.x, cross.y);
        const double slope_deg = std::atan2(horiz_n, std::abs(cross.z)) * kRadToDeg;

        double fraction = 0.0;
        if (in0 && in1 && in2) {
            fraction = 1.0;
        } else {
            // 对跨越任意凹凸多边形边界的三角形执行 16 子三角形重心精确比例评估
            int hit_sub = 0;
            constexpr int kTotalSub = kSubDiv * kSubDiv;
            for (int r = 0; r < kSubDiv; ++r) {
                for (int c = 0; c < kSubDiv - r; ++c) {
                    // 上正立子三角形重心
                    const double u_up = (static_cast<double>(c) + 1.0 / 3.0) / kSubDiv;
                    const double v_up = (static_cast<double>(r) + 1.0 / 3.0) / kSubDiv;
                    const double w_up = 1.0 - u_up - v_up;
                    const double cx1 = p0.x * w_up + p1.x * u_up + p2.x * v_up;
                    const double cy1 = p0.y * w_up + p1.y * u_up + p2.y * v_up;
                    if (PointInSimplePolygon2D(cx1, cy1, polygon)) ++hit_sub;

                    // 下倒立子三角形重心
                    if (c + r + 1 < kSubDiv) {
                        const double u_dn = (static_cast<double>(c) + 2.0 / 3.0) / kSubDiv;
                        const double v_dn = (static_cast<double>(r) + 2.0 / 3.0) / kSubDiv;
                        const double w_dn = 1.0 - u_dn - v_dn;
                        const double cx2 = p0.x * w_dn + p1.x * u_dn + p2.x * v_dn;
                        const double cy2 = p0.y * w_dn + p1.y * u_dn + p2.y * v_dn;
                        if (PointInSimplePolygon2D(cx2, cy2, polygon)) ++hit_sub;
                    }
                }
            }
            fraction = static_cast<double>(hit_sub) / static_cast<double>(kTotalSub);
        }

        if (fraction <= 1e-6) continue;

        const double sub_a2d = tri_area_2d * fraction;
        const double sub_a3d = tri_area_3d * fraction;
        const double avg_z = (p0.z + p1.z + p2.z) / 3.0;

        sum_area_2d += sub_a2d;
        sum_area_3d += sub_a3d;
        sum_weighted_z += avg_z * sub_a2d;
        sum_weighted_slope += slope_deg * sub_a2d;
        if (slope_deg > max_slope_deg) max_slope_deg = slope_deg;

        if (in0) { min_z = (std::min)(min_z, p0.z); max_z = (std::max)(max_z, p0.z); }
        if (in1) { min_z = (std::min)(min_z, p1.z); max_z = (std::max)(max_z, p1.z); }
        if (in2) { min_z = (std::min)(min_z, p2.z); max_z = (std::max)(max_z, p2.z); }
        if (!in0 && !in1 && !in2) {
            min_z = (std::min)(min_z, avg_z);
            max_z = (std::max)(max_z, avg_z);
        }
        ++covered_tris;
    }

    if (covered_tris == 0 || sum_area_2d <= 1e-6) {
        return OperationResult::Fail(
            StatusCode::kEmptyDataset, "量测多边形内未覆盖任何有效地形三角面片");
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.area_2d_m2 = (sum_area_2d > 0.0) ? sum_area_2d : (0.5 * std::abs(shoelace));
    out_report.surface_area_3d_m2 = sum_area_3d;
    out_report.perimeter_2d_m = perim_2d;
    out_report.perimeter_3d_m = perim_3d;
    out_report.min_global_z_m = rtc_origin_z + min_z;
    out_report.max_global_z_m = rtc_origin_z + max_z;
    out_report.mean_global_z_m = rtc_origin_z + (sum_weighted_z / sum_area_2d);
    out_report.mean_slope_deg = sum_weighted_slope / sum_area_2d;
    out_report.max_slope_deg = max_slope_deg;
    out_report.covered_triangles = covered_tris;
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    return OperationResult::Ok();
}

}  // namespace geo_kernel

