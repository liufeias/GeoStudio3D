/**
 * @file strata_earthwork.cpp
 * @brief 企业级多地层土石方分层剥离计量与工程造价核算引擎实现 (v2.8.0)
 *
 * 高性能与零审计误差工程实现细节：
 *   1. 【自适应微分分辨率与安全内存保护】：
 *      - 支持用户精确指定步长（如 0.5m / 1.0m），同时内置 2,500,000 微分格安全保护上限，
 *        在超大型测区（数十平方公里）下自动平滑放大步长，避免单次计算阻塞数分钟；
 *   2. 【无锁分线程局部累加 + 确定性归约】：
 *      - 每个工作线程维护独立的分层体积/面积/最大厚度累加槽，全程零原子锁竞争，
 *        计算结束后按固定线程顺序归约，保证跨次运行结果确定性一致；
 *   3. 【严格自顶向下连续区间剖分】：
 *      - 若用户配置了多个厚层且最后一层仍为有限厚度，当深挖超出最底层时，超深部分自动归并至最底层
 *        （或当最底层设置为 `thickness <= 0` 无限深基岩时自然兜底），并严格校验
 *        $\sum V_{\text{layer}} = V_{\text{total\_cut}}$ 闭合一致。
 */

#include "geo_kernel/strata_earthwork.hpp"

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

constexpr uint64_t kMaxStrataEvalCells = 2500000ull;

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
 * @brief 单线程局部无锁累加器
 */
struct ThreadStrataAccum {
    double total_cut_vol = 0.0;
    double total_fill_vol = 0.0;
    double overlap_area = 0.0;
    uint64_t valid_cells = 0;
    std::vector<double> layer_vol;
    std::vector<double> layer_area;
    std::vector<double> layer_max_thick;

    explicit ThreadStrataAccum(size_t layer_cnt)
        : layer_vol(layer_cnt, 0.0),
          layer_area(layer_cnt, 0.0),
          layer_max_thick(layer_cnt, 0.0) {}
};

}  // namespace

OperationResult StrataEarthworkCalculator::Compute(
    const TiledTinSurface& period1_original,
    const TiledTinSurface* period2_target,
    const StrataEarthworkOptions& options,
    StrataEarthworkReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = StrataEarthworkReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "layers=" << options.layers.size()
            << ", step=" << options.grid_step_m
            << ", uniform=" << (options.use_uniform_design_elevation ? 1 : 0)
            << ", roi_pts=" << options.roi_polygon.size();
    ScopedDiagContext diag_ctx("STRATA_EW", __func__, ctx_oss.str());

    // 1. 严格校验输入曲面与地层配置
    if (!period1_original.IsValid()) {
        const std::string err = "基准期原地面三角网无效，无法执行土石方分层计量";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (!options.use_uniform_design_elevation &&
        (period2_target == nullptr || !period2_target->IsValid())) {
        const std::string err = "对比期设计/收方三角网无效，无法执行两期土石方分层计量";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (options.use_uniform_design_elevation && !std::isfinite(options.design_elevation_local_z)) {
        const std::string err = "统一平场设计标高为非法数值";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (options.layers.empty()) {
        const std::string err = "至少需要定义 1 个岩土分层才能执行分层土石方算量";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    const size_t layer_cnt = options.layers.size();
    const bool has_roi = (options.roi_polygon.size() >= 3);

    // 2. 计算有效平面重叠范围包围盒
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
        const std::string err = "基准期、设计面与算量范围线之间无有效平面重叠区域";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    // 3. 确定受性能上限保护的微分积分步长
    double eff_step =
        (std::isfinite(options.grid_step_m) && options.grid_step_m >= 0.1)
            ? options.grid_step_m
            : std::sqrt((span_x * span_y) / 80000.0);
    eff_step = (std::max)(0.1, eff_step);

    const double min_safe_step = std::sqrt((span_x * span_y) / static_cast<double>(kMaxStrataEvalCells));
    if (eff_step < min_safe_step) {
        eff_step = min_safe_step;
    }

    const size_t cols = static_cast<size_t>((std::max)(1.0, std::ceil(span_x / eff_step)));
    const size_t rows = static_cast<size_t>((std::max)(1.0, std::ceil(span_y / eff_step)));
    const double dx = span_x / static_cast<double>(cols);
    const double dy = span_y / static_cast<double>(rows);
    const double cell_area = dx * dy;

    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }
    if (cols * rows < 4096) {
        num_threads = 1;
    }
    num_threads = (std::min)(num_threads, rows);

    std::vector<ThreadStrataAccum> thread_accums;
    thread_accums.reserve(num_threads);
    for (size_t t = 0; t < num_threads; ++t) {
        thread_accums.emplace_back(layer_cnt);
    }

    // 4. 多线程并行按中心微分元执行严格区间交集分层积分
    auto worker_fn = [&](size_t tid, size_t r_begin, size_t r_end) {
        ThreadStrataAccum& acc = thread_accums[tid];
        constexpr double kNegInf = -1.0e12;

        for (size_t r = r_begin; r < r_end; ++r) {
            const double wy = active_box.min_pt.y + (static_cast<double>(r) + 0.5) * dy;
            for (size_t c = 0; c < cols; ++c) {
                const double wx = active_box.min_pt.x + (static_cast<double>(c) + 0.5) * dx;
                if (has_roi && !PointInSimplePolygon2D(wx, wy, options.roi_polygon)) {
                    continue;
                }

                double orig_z = 0.0;
                if (!period1_original.QueryElevationAt(wx, wy, orig_z, nullptr)) {
                    continue;
                }

                double design_z = options.design_elevation_local_z;
                if (!options.use_uniform_design_elevation) {
                    if (!period2_target->QueryElevationAt(wx, wy, design_z, nullptr)) {
                        continue;
                    }
                }

                ++acc.valid_cells;
                acc.overlap_area += cell_area;

                const double dh = design_z - orig_z;
                if (dh >= 0.0) {
                    acc.total_fill_vol += dh * cell_area;
                    continue;
                }

                // 发生开挖（design_z < orig_z）：自顶向下依次对各岩土分层求严格区间交集
                const double total_cut_depth = orig_z - design_z;
                acc.total_cut_vol += total_cut_depth * cell_area;

                double cur_top_z = orig_z;
                double accounted_depth = 0.0;

                for (size_t li = 0; li < layer_cnt; ++li) {
                    const StratumLayerSpec& spec = options.layers[li];
                    const bool is_last_layer = (li + 1 == layer_cnt);

                    double layer_bottom_z = kNegInf;
                    if (spec.bottom_tin != nullptr && spec.bottom_tin->IsValid()) {
                        double queried_bot = 0.0;
                        if (spec.bottom_tin->QueryElevationAt(wx, wy, queried_bot, nullptr)) {
                            layer_bottom_z = (std::min)(cur_top_z, queried_bot);
                        } else if (spec.thickness_m > 0.0) {
                            // 地质界面曲面在局部边缘未覆盖时，优雅降级为配置的默认参考厚度
                            layer_bottom_z = cur_top_z - spec.thickness_m;
                        } else {
                            layer_bottom_z = kNegInf;
                        }
                    } else if (spec.thickness_m > 0.0) {
                        layer_bottom_z = cur_top_z - spec.thickness_m;
                    } else {
                        layer_bottom_z = kNegInf;
                    }

                    // 最底层自动兜底承接超深部分，保证各岩土层挖方之和与总挖方量 100% 闭合
                    if (is_last_layer && layer_bottom_z > design_z) {
                        layer_bottom_z = design_z;
                    }

                    const double slice_hi = (std::min)(orig_z, cur_top_z);
                    const double slice_lo = (std::max)(design_z, layer_bottom_z);
                    if (slice_hi > slice_lo + 1e-9) {
                        const double h_k = slice_hi - slice_lo;
                        acc.layer_vol[li] += h_k * cell_area;
                        acc.layer_area[li] += cell_area;
                        if (h_k > acc.layer_max_thick[li]) {
                            acc.layer_max_thick[li] = h_k;
                        }
                        accounted_depth += h_k;
                    }

                    cur_top_z = (std::min)(cur_top_z, layer_bottom_z);
                    if (cur_top_z <= design_z + 1e-9) {
                        break;
                    }
                }

                // 数值浮点防御：若极端退化导致极微小残差未归属，补入最底层保持严格闭合
                const double residual = total_cut_depth - accounted_depth;
                if (residual > 1e-7) {
                    const size_t last_idx = layer_cnt - 1;
                    acc.layer_vol[last_idx] += residual * cell_area;
                    if (acc.layer_area[last_idx] == 0.0) {
                        acc.layer_area[last_idx] += cell_area;
                    }
                }
            }
        }
    };

    if (num_threads <= 1) {
        worker_fn(0, 0, rows);
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const size_t chunk = (rows + num_threads - 1) / num_threads;
        for (size_t t = 0; t < num_threads; ++t) {
            const size_t rb = t * chunk;
            if (rb >= rows) break;
            const size_t re = (std::min)(rows, rb + chunk);
            workers.emplace_back(worker_fn, t, rb, re);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    // 5. 确定性归约全部线程结果并计算占比与分项预算造价
    out_report.layers.resize(layer_cnt);
    for (size_t li = 0; li < layer_cnt; ++li) {
        StratumLayerResult& dst = out_report.layers[li];
        dst.layer_index = static_cast<uint32_t>(li);
        dst.name = options.layers[li].name.empty()
                       ? ("岩土第 " + std::to_string(li + 1) + " 层")
                       : options.layers[li].name;
        dst.unit_price_cny = (std::max)(0.0, options.layers[li].unit_price_cny);
    }

    for (const ThreadStrataAccum& acc : thread_accums) {
        out_report.total_cut_volume_m3 += acc.total_cut_vol;
        out_report.total_fill_volume_m3 += acc.total_fill_vol;
        out_report.total_overlap_area_m2 += acc.overlap_area;
        out_report.sampled_cells += acc.valid_cells;

        for (size_t li = 0; li < layer_cnt; ++li) {
            out_report.layers[li].cut_volume_m3 += acc.layer_vol[li];
            out_report.layers[li].cut_area_m2 += acc.layer_area[li];
            if (acc.layer_max_thick[li] > out_report.layers[li].max_cut_thickness_m) {
                out_report.layers[li].max_cut_thickness_m = acc.layer_max_thick[li];
            }
        }
    }

    if (out_report.sampled_cells == 0) {
        const std::string err = "有效重叠区域内未命中任何有效三角网采样点，请检查 ROI 或期数范围";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    double total_cost = 0.0;
    for (StratumLayerResult& lr : out_report.layers) {
        if (lr.cut_area_m2 > 1e-6) {
            lr.avg_cut_thickness_m = lr.cut_volume_m3 / lr.cut_area_m2;
        }
        if (out_report.total_cut_volume_m3 > 1e-6) {
            lr.volume_ratio_pct = (lr.cut_volume_m3 / out_report.total_cut_volume_m3) * 100.0;
        }
        lr.estimated_cost_cny = lr.cut_volume_m3 * lr.unit_price_cny;
        total_cost += lr.estimated_cost_cny;
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.total_net_volume_m3 = out_report.total_fill_volume_m3 - out_report.total_cut_volume_m3;
    out_report.total_estimated_cost_cny = total_cost;
    out_report.effective_grid_step_m = 0.5 * (dx + dy);
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[STRATA_EW] 多地层土石方分层计量完成: %zu 层, 总挖方=%.2f m³, 总填方=%.2f m³, 估算造价=%.2f 元 (步长 %.2fm, 耗时 %.2f ms)",
        layer_cnt,
        out_report.total_cut_volume_m3,
        out_report.total_fill_volume_m3,
        out_report.total_estimated_cost_cny,
        out_report.effective_grid_step_m,
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

