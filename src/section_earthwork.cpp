/**
 * @file section_earthwork.cpp
 * @brief 道路/河道/管沟线性工程“横断面法”高精度并行算量引擎实现
 */

#include "geo_kernel/section_earthwork.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel {
namespace {

constexpr uint32_t kMaxAllowedStations = 50000u;

struct AlignmentStationSpec {
    double mileage = 0.0;
    double cx = 0.0;
    double cy = 0.0;
    double right_x = 1.0;
    double right_y = 0.0;
};

/**
 * @brief 根据里程相对起点距离 dist_m 在中心线折点表上内插中桩坐标与平滑右侧法向量
 */
AlignmentStationSpec EvaluateAlignmentAtDistance(
    const std::vector<Vec3d>& clean_pts,
    const std::vector<double>& cum_dist,
    double start_mileage,
    double dist_m) noexcept {
    const size_t n = clean_pts.size();
    const double clamped_d = std::clamp(dist_m, 0.0, cum_dist.back());

    // 二分查找所属线段 [seg, seg + 1]
    auto it = std::upper_bound(cum_dist.begin(), cum_dist.end(), clamped_d);
    size_t seg = (it == cum_dist.begin()) ? 0 : static_cast<size_t>((it - cum_dist.begin()) - 1);
    if (seg >= n - 1) {
        seg = n - 2;
    }

    const double seg_start = cum_dist[seg];
    const double seg_len = (std::max)(1e-9, cum_dist[seg + 1] - seg_start);
    const double local_t = std::clamp((clamped_d - seg_start) / seg_len, 0.0, 1.0);

    const Vec3d& a = clean_pts[seg];
    const Vec3d& b = clean_pts[seg + 1];
    const double cx = a.x + (b.x - a.x) * local_t;
    const double cy = a.y + (b.y - a.y) * local_t;

    auto unit_tangent = [&](size_t s_idx) noexcept -> std::pair<double, double> {
        const double dx = clean_pts[s_idx + 1].x - clean_pts[s_idx].x;
        const double dy = clean_pts[s_idx + 1].y - clean_pts[s_idx].y;
        const double len = std::hypot(dx, dy);
        return (len > 1e-12) ? std::make_pair(dx / len, dy / len) : std::make_pair(1.0, 0.0);
    };

    auto [tx, ty] = unit_tangent(seg);

    // 若桩点恰好落在中间转折顶点附近，采用前后切线单位向量的角平分切方向平滑过渡
    if (local_t < 1e-5 && seg > 0) {
        const auto [px, py] = unit_tangent(seg - 1);
        const double bx = px + tx;
        const double by = py + ty;
        const double blen = std::hypot(bx, by);
        if (blen > 1e-9) {
            tx = bx / blen;
            ty = by / blen;
        }
    } else if (local_t > 1.0 - 1e-5 && seg + 1 < n - 1) {
        const auto [nx, ny] = unit_tangent(seg + 1);
        const double bx = tx + nx;
        const double by = ty + ny;
        const double blen = std::hypot(bx, by);
        if (blen > 1e-9) {
            tx = bx / blen;
            ty = by / blen;
        }
    }

    // 顺时针旋转 90° 得到标准右侧法向单位向量 R = (ty, -tx)
    return {start_mileage + clamped_d, cx, cy, ty, -tx};
}

/**
 * @brief 查询单点原地面与设计面高程
 */
bool QuerySectionPairZ(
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
 * @brief 按指定体积积分方法计算两相邻断面之间的单向（挖或填）分段体积
 */
inline double IntegrateSectionSegmentVolume(
    double area1,
    double area2,
    double length,
    SectionVolumeMethod method) noexcept {
    if (length <= 0.0 || (area1 <= 0.0 && area2 <= 0.0)) {
        return 0.0;
    }
    if (method == SectionVolumeMethod::kPrismoidal) {
        return ((area1 + area2 + std::sqrt((std::max)(0.0, area1 * area2))) / 3.0) * length;
    }
    return 0.5 * (area1 + area2) * length;
}

}  // namespace

OperationResult SectionEarthworkCalculator::Compute(
    const TiledTinSurface& period1_original,
    const TiledTinSurface* period2_target,
    const SectionEarthworkOptions& options,
    SectionEarthworkReport& out_report) const {
    const auto start_tp = std::chrono::steady_clock::now();
    out_report = SectionEarthworkReport{};

    std::ostringstream ctx_oss;
    ctx_oss << "align_pts=" << options.alignment_polyline.size()
            << ", interval=" << options.station_interval
            << ", L/R=" << options.left_width << "/" << options.right_width
            << ", step=" << options.sample_step
            << ", method=" << static_cast<int32_t>(options.volume_method);
    ScopedDiagContext diag_ctx("SECTION_EW", __func__, ctx_oss.str());

    // 1. 严格入参校验
    if (!period1_original.IsValid()) {
        const std::string err = "基准期原地面三角网无效，无法执行横断面法土方算量";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (!options.use_uniform_design_elevation &&
        (period2_target == nullptr || !period2_target->IsValid())) {
        const std::string err = "对比期目标面三角网无效，无法执行两期横断面对比";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }
    if (options.alignment_polyline.size() < 2) {
        const std::string err = "横断面中心线至少需要 2 个顶点（请先绘制并指定中心线）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (!std::isfinite(options.station_interval) || options.station_interval < 0.5) {
        const std::string err = "桩号断面间距必须大于等于 0.5 米";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (!std::isfinite(options.left_width) || options.left_width < 0.0 ||
        !std::isfinite(options.right_width) || options.right_width < 0.0 ||
        (options.left_width + options.right_width) < 0.5) {
        const std::string err = "横断面左右总宽度必须大于等于 0.5 米且不可为负";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }
    if (!std::isfinite(options.sample_step) || options.sample_step < 0.1) {
        const std::string err = "横断面横向采样步长必须大于等于 0.1 米";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInvalidArgument, err);
    }

    // 2. 清洗中心线重复顶点并计算累计里程表
    std::vector<Vec3d> clean_pts;
    clean_pts.reserve(options.alignment_polyline.size());
    for (const Vec3d& p : options.alignment_polyline) {
        if (!std::isfinite(p.x) || !std::isfinite(p.y)) {
            continue;
        }
        if (clean_pts.empty() || clean_pts.back().DistanceSquared2D(p) > 1e-8) {
            clean_pts.push_back(p);
        }
    }
    if (clean_pts.size() < 2) {
        const std::string err = "中心线去重后有效顶点数不足 2 个，无法生成横断面";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    std::vector<double> cum_dist(clean_pts.size(), 0.0);
    for (size_t i = 1; i < clean_pts.size(); ++i) {
        const double seg_len = std::hypot(
            clean_pts[i].x - clean_pts[i - 1].x,
            clean_pts[i].y - clean_pts[i - 1].y);
        cum_dist[i] = cum_dist[i - 1] + seg_len;
    }
    const double total_len = cum_dist.back();
    if (total_len < 1e-4) {
        const std::string err = "中心线总长度接近 0，无法布置断面桩号";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    // 3. 收集全部待切断面里程（起点 + 等间距整桩 + 可选折线转折点 + 终点）并去重升序排列
    std::vector<double> raw_dists;
    raw_dists.reserve(
        static_cast<size_t>(std::ceil(total_len / options.station_interval)) + clean_pts.size() + 4);
    raw_dists.push_back(0.0);
    for (double d = options.station_interval; d < total_len - 1e-4; d += options.station_interval) {
        raw_dists.push_back(d);
        if (raw_dists.size() > kMaxAllowedStations) {
            const std::string err =
                "生成的断面桩号数超过安全上限 (" + std::to_string(kMaxAllowedStations) +
                ")，请增大桩号间距";
            diag_ctx.MarkFailed(err);
            return OperationResult::Fail(StatusCode::kInvalidArgument, err);
        }
    }
    if (options.include_alignment_vertices) {
        for (size_t i = 1; i + 1 < cum_dist.size(); ++i) {
            raw_dists.push_back(cum_dist[i]);
        }
    }
    raw_dists.push_back(total_len);
    std::sort(raw_dists.begin(), raw_dists.end());

    std::vector<AlignmentStationSpec> station_specs;
    station_specs.reserve(raw_dists.size());
    for (double d : raw_dists) {
        if (!station_specs.empty() &&
            std::abs((options.start_mileage + d) - station_specs.back().mileage) < 1e-3) {
            continue;
        }
        station_specs.push_back(
            EvaluateAlignmentAtDistance(clean_pts, cum_dist, options.start_mileage, d));
    }

    const size_t station_cnt = station_specs.size();
    if (station_cnt < 2) {
        const std::string err = "有效断面桩号数量不足 2 个";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    // 4. 预先构造单个横断面的横向偏距采样序列（严格包含 -left_width、0.0 中桩与 +right_width）
    std::vector<double> offsets;
    const double total_w = options.left_width + options.right_width;
    offsets.reserve(static_cast<size_t>(std::ceil(total_w / options.sample_step)) + 4);
    offsets.push_back(-options.left_width);
    for (double off = -options.left_width + options.sample_step;
         off < options.right_width - 1e-5;
         off += options.sample_step) {
        offsets.push_back(off);
    }
    offsets.push_back(0.0);
    offsets.push_back(options.right_width);
    std::sort(offsets.begin(), offsets.end());

    std::vector<double> clean_offsets;
    clean_offsets.reserve(offsets.size());
    for (double off : offsets) {
        if (clean_offsets.empty() || std::abs(off - clean_offsets.back()) > 1e-5) {
            clean_offsets.push_back(off);
        }
    }

    // 5. 多线程并行采样并精确积分每一个桩号的横断面挖填面积与三维断面折线
    out_report.stations.resize(station_cnt);
    size_t num_threads = options.thread_count;
    if (num_threads == 0) {
        const unsigned int hw = std::thread::hardware_concurrency();
        num_threads = (hw > 0) ? static_cast<size_t>(hw) : 4;
    }
    if (station_cnt < 16) {
        num_threads = 1;
    }
    num_threads = (std::min)(num_threads, station_cnt);

    auto eval_stations_worker = [&](size_t s_begin, size_t s_end) {
        for (size_t idx = s_begin; idx < s_end; ++idx) {
            const AlignmentStationSpec& sp = station_specs[idx];
            SectionStationDetail& det = out_report.stations[idx];
            det.station_index = static_cast<uint32_t>(idx);
            det.mileage_m = sp.mileage;
            det.dir_right_x = sp.right_x;
            det.dir_right_y = sp.right_y;

            double center_oz = 0.0;
            double center_dz = 0.0;
            if (QuerySectionPairZ(
                    period1_original,
                    period2_target,
                    options.use_uniform_design_elevation,
                    options.design_elevation_local_z,
                    sp.cx,
                    sp.cy,
                    center_oz,
                    center_dz)) {
                det.center_orig_z = center_oz;
                det.center_design_z = center_dz;
                det.center_valid = true;
                det.center_pos = {sp.cx, sp.cy, center_oz};
            } else {
                det.center_pos = {sp.cx, sp.cy, options.design_elevation_local_z};
            }

            if (options.export_profile_lines) {
                det.orig_profile_3d.reserve(clean_offsets.size());
                det.design_profile_3d.reserve(clean_offsets.size());
            }

            bool prev_valid = false;
            double prev_off = 0.0;
            double prev_dh = 0.0;

            for (double off : clean_offsets) {
                const double wx = sp.cx + off * sp.right_x;
                const double wy = sp.cy + off * sp.right_y;
                double oz = 0.0;
                double dz = 0.0;
                if (!QuerySectionPairZ(
                        period1_original,
                        period2_target,
                        options.use_uniform_design_elevation,
                        options.design_elevation_local_z,
                        wx,
                        wy,
                        oz,
                        dz)) {
                    prev_valid = false;
                    continue;
                }

                if (options.export_profile_lines) {
                    det.orig_profile_3d.emplace_back(wx, wy, oz);
                    det.design_profile_3d.emplace_back(wx, wy, dz);
                }

                const double dh = dz - oz;  // 正值 = 填方高度，负值 = 挖方深度
                if (prev_valid) {
                    const double w = off - prev_off;
                    det.valid_width_m += w;
                    if (prev_dh >= 0.0 && dh >= 0.0) {
                        det.fill_area_m2 += 0.5 * (prev_dh + dh) * w;
                    } else if (prev_dh <= 0.0 && dh <= 0.0) {
                        det.cut_area_m2 += 0.5 * (-prev_dh - dh) * w;
                    } else {
                        // 精确求解断面零填挖交点并分别积分左右两侧挖/填子三角形
                        const double t = prev_dh / (prev_dh - dh);
                        const double w1 = w * t;
                        const double w2 = w * (1.0 - t);
                        if (prev_dh > 0.0) {
                            det.fill_area_m2 += 0.5 * prev_dh * w1;
                            det.cut_area_m2 += 0.5 * (-dh) * w2;
                        } else {
                            det.cut_area_m2 += 0.5 * (-prev_dh) * w1;
                            det.fill_area_m2 += 0.5 * dh * w2;
                        }
                    }
                }

                prev_valid = true;
                prev_off = off;
                prev_dh = dh;
            }
        }
    };

    if (num_threads <= 1) {
        eval_stations_worker(0, station_cnt);
    } else {
        std::vector<std::thread> workers;
        workers.reserve(num_threads);
        const size_t chunk = (station_cnt + num_threads - 1) / num_threads;
        for (size_t t = 0; t < num_threads; ++t) {
            const size_t sb = t * chunk;
            if (sb >= station_cnt) break;
            const size_t se = (std::min)(station_cnt, sb + chunk);
            workers.emplace_back(eval_stations_worker, sb, se);
        }
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }

    // 6. 沿桩号里程顺序累计相邻断面间的分段挖方与填方体积
    double total_cut_vol = 0.0;
    double total_fill_vol = 0.0;
    bool any_valid_width = false;

    for (size_t i = 0; i < station_cnt; ++i) {
        if (out_report.stations[i].valid_width_m > 1e-4) {
            any_valid_width = true;
        }
        if (i == 0) continue;

        const SectionStationDetail& prev = out_report.stations[i - 1];
        SectionStationDetail& curr = out_report.stations[i];
        const double seg_len = curr.mileage_m - prev.mileage_m;

        curr.segment_cut_volume_m3 = IntegrateSectionSegmentVolume(
            prev.cut_area_m2, curr.cut_area_m2, seg_len, options.volume_method);
        curr.segment_fill_volume_m3 = IntegrateSectionSegmentVolume(
            prev.fill_area_m2, curr.fill_area_m2, seg_len, options.volume_method);

        total_cut_vol += curr.segment_cut_volume_m3;
        total_fill_vol += curr.segment_fill_volume_m3;
    }

    if (!any_valid_width) {
        const std::string err = "沿中心线布置的所有横断面均未与有效三角网产生重叠采样";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kEmptyDataset, err);
    }

    const auto end_tp = std::chrono::steady_clock::now();
    out_report.cut_volume_m3 = total_cut_vol;
    out_report.fill_volume_m3 = total_fill_vol;
    out_report.net_volume_m3 = total_fill_vol - total_cut_vol;
    out_report.total_alignment_length_m = total_len;
    out_report.station_count = static_cast<uint32_t>(station_cnt);
    out_report.volume_method = options.volume_method;
    out_report.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    GEO_LOG_INFO(
        "[SECTION_EW] 横断面法算量完成: %u 个桩号 (总长 %.2f m) | 挖=%.2f m³, 填=%.2f m³, 耗时 %.2f ms",
        out_report.station_count,
        out_report.total_alignment_length_m,
        out_report.cut_volume_m3,
        out_report.fill_volume_m3,
        out_report.elapsed_seconds * 1000.0);

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

