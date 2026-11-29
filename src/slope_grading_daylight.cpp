/**
 * @file slope_grading_daylight.cpp
 * @brief 多级放坡逐断面推进、最后一级自动延长至原地面精确求交（Daylighting）与规范化等长环表生成器
 *
 * 核心算法与零越界设计亮点：
 *   1. 【支持最后一级边坡自动延长至与原地面相交 (`extend_last_stage_to_terrain`)】：
 *      - 前 `N - 1` 级严格按各自设定的级高 `stage_height`、坡比 `1:m` 与马道 `berm_width` 放坡；
 *      - 进入最后一级（第 `N - 1` 级）时，若开启 `auto_daylight_to_terrain` 且
 *        `extend_last_stage_to_terrain == true`，则本级最大允许垂直延伸高差自动提升至
 *        `max(stage.stage_height, options.max_extension_height)`（并受原地面包围盒跨度合理约束），
 *        使边坡沿最后一级坡比自动一直延伸直至精准穿透原地面三角网！
 *   2. 【自适应步进 + 16 次二分高精度求交】：
 *      - 沿每个断面的单级斜坡段（或马道段）按自适应小步长采样原地面高程 `Z_terrain`，
 *        监测高差 `Z_design - Z_terrain` 的符号变号区间；
 *      - 一旦发现穿越原地面，立即在变号区间内执行 16 次二分迭代，将坡脚线/开挖边线交点误差
 *        收敛至亚毫米级（< 0.1 mm）。
 *   3. 【规范化等长环表（Canonical Ring Grid）】：
 *      - 预先严格分配 `rings[1 + 2 * stages.size()][stations.size()]` 固定矩形结构；
 *      - 当某断面在第 `s` 级提前落地时，其后续所有外层环节点均被安全钳位至该落地坡脚点并打上
 *        `is_clamped_after_daylight = true` 标志，彻底根除不同断面级数不同导致的数组下标越界！
 */

#include "slope_grading_internal.hpp"

#include <algorithm>
#include <cmath>
#include <string>

#include "geo_kernel/diagnostics.hpp"

namespace geo_kernel::grading_detail {
namespace {

/**
 * @brief 沿三维线性段 A -> B 检测是否穿越原地面三角网，若穿越则执行 16 次二分迭代精确锁定交点
 *
 * @param terrain 原地面三角网
 * @param pt_a 线段起点
 * @param pt_b 线段终点
 * @param initial_diff_sign 放坡起点的高差符号 (+1 表示设计面高于原地面向下找地；-1 表示低于原地面向上找地)
 * @param out_hit_pos 若相交，输出亚毫米级交点三维坐标
 * @return 是否成功相交于原地面
 */
bool IntersectSegmentWithTerrain(
    const TiledTinSurface& terrain,
    const Vec3d& pt_a,
    const Vec3d& pt_b,
    double initial_diff_sign,
    Vec3d& out_hit_pos) noexcept {
    const double seg_len_2d = std::hypot(pt_b.x - pt_a.x, pt_b.y - pt_a.y);
    const double seg_len_z = std::abs(pt_b.z - pt_a.z);
    const double span = (std::max)(seg_len_2d, seg_len_z);

    // 针对大跨度自动延长段采用更细密的步进（每 ~1.0m 采样一次，最多 600 步），防止跨过山脊漏交
    const size_t steps = static_cast<size_t>(
        std::clamp(std::ceil(span / 1.0), 4.0, 600.0));

    bool prev_valid = false;
    double prev_t = 0.0;
    double prev_diff = 0.0;

    for (size_t k = 0; k <= steps; ++k) {
        const double t = static_cast<double>(k) / static_cast<double>(steps);
        const double px = pt_a.x + (pt_b.x - pt_a.x) * t;
        const double py = pt_a.y + (pt_b.y - pt_a.y) * t;
        const double pz = pt_a.z + (pt_b.z - pt_a.z) * t;

        double terr_z = 0.0;
        if (!terrain.QueryElevationAt(px, py, terr_z, nullptr)) {
            // 走出原地面边界时重置上一点记录，允许跨越微小局部空洞后重新求交
            prev_valid = false;
            continue;
        }

        const double diff = pz - terr_z;

        // 起点或当前采样点已几乎贴合原地面
        if (std::abs(diff) <= 1e-4) {
            out_hit_pos = {px, py, terr_z};
            return true;
        }

        // 检测是否已位于原地面另一侧（相对于放坡方向已穿透地面）
        const bool crossed_relative_to_dir = (diff * initial_diff_sign < 0.0);
        if (prev_valid && (prev_diff * diff <= 0.0)) {
            // 在 [prev_t, t] 内执行 16 次二分迭代，锁定亚毫米级精确坡脚点
            double lo = prev_t;
            double hi = t;
            double lo_diff = prev_diff;
            Vec3d best_pt{px, py, terr_z};

            for (int iter = 0; iter < 16; ++iter) {
                const double mid = 0.5 * (lo + hi);
                const double mx = pt_a.x + (pt_b.x - pt_a.x) * mid;
                const double my = pt_a.y + (pt_b.y - pt_a.y) * mid;
                const double mz = pt_a.z + (pt_b.z - pt_a.z) * mid;
                double mid_terr_z = 0.0;
                if (!terrain.QueryElevationAt(mx, my, mid_terr_z, nullptr)) {
                    break;
                }
                const double mid_diff = mz - mid_terr_z;
                best_pt = {mx, my, mid_terr_z};
                if (std::abs(mid_diff) <= 1e-4) {
                    break;
                }
                if (lo_diff * mid_diff <= 0.0) {
                    hi = mid;
                } else {
                    lo = mid;
                    lo_diff = mid_diff;
                }
            }

            out_hit_pos = best_pt;
            return true;
        }

        // 若线段起点原本就在原地面外，刚进入原地面时已处于穿透侧，直接取当前贴地交点
        if (!prev_valid && k > 0 && crossed_relative_to_dir) {
            out_hit_pos = {px, py, terr_z};
            return true;
        }

        prev_valid = true;
        prev_t = t;
        prev_diff = diff;
    }

    return false;
}

}  // namespace

OperationResult SolveCanonicalGradingGrid(
    const TiledTinSurface& original_terrain,
    const std::vector<PerimeterStation>& stations,
    const MultiStageGradingOptions& options,
    CanonicalGradingGrid& out_grid) {
    out_grid = CanonicalGradingGrid{};

    const size_t m = stations.size();
    const size_t stage_cnt = options.stages.size();
    if (m < 3) {
        return OperationResult::Fail(
            StatusCode::kInvalidArgument,
            "放坡基准断面数量不足 3 个");
    }
    if (stage_cnt == 0) {
        return OperationResult::Fail(
            StatusCode::kInvalidArgument,
            "请至少配置 1 级边坡参数");
    }

    // 校验每一级放坡参数的合法性
    for (size_t s = 0; s < stage_cnt; ++s) {
        const SlopeStageSpec& st = options.stages[s];
        const bool is_last_stage = (s + 1 == stage_cnt);
        const bool allow_zero_height =
            is_last_stage && options.auto_daylight_to_terrain && options.extend_last_stage_to_terrain;

        if (!std::isfinite(st.stage_height) ||
            (!allow_zero_height && st.stage_height <= 1e-4) ||
            (allow_zero_height && st.stage_height < 0.0)) {
            return OperationResult::Fail(
                StatusCode::kInvalidArgument,
                "第 " + std::to_string(s + 1) + " 级边坡坡高参数非法（必须为正数）");
        }
        if (!std::isfinite(st.slope_ratio) || st.slope_ratio < 0.0 || st.slope_ratio > 100.0) {
            return OperationResult::Fail(
                StatusCode::kInvalidArgument,
                "第 " + std::to_string(s + 1) + " 级边坡坡比 1:m 非法（允许范围 [0, 100]）");
        }
        if (!std::isfinite(st.berm_width) || st.berm_width < 0.0 || st.berm_width > 500.0) {
            return OperationResult::Fail(
                StatusCode::kInvalidArgument,
                "第 " + std::to_string(s + 1) + " 级马道宽度非法（允许范围 [0, 500] 米）");
        }
        if (!std::isfinite(st.berm_slope_ratio) || std::abs(st.berm_slope_ratio) > 1.0) {
            return OperationResult::Fail(
                StatusCode::kInvalidArgument,
                "第 " + std::to_string(s + 1) + " 级马道排水横坡非法");
        }
    }

    const size_t total_rings = 1 + 2 * stage_cnt;
    out_grid.station_count = m;
    out_grid.ring_count = total_rings;
    out_grid.rings.assign(total_rings, std::vector<RingNode>(m));
    out_grid.strip_region_tags.assign(total_rings - 1, kRegionFillSlope);
    out_grid.daylight_polyline.resize(m);
    out_grid.station_daylight_hit.assign(m, false);

    // 预填充各条环带的默认区域标签（偶数环带=边坡斜面，奇数环带=马道平台）
    for (size_t s = 0; s < stage_cnt; ++s) {
        out_grid.strip_region_tags[2 * s] = kRegionFillSlope;
        out_grid.strip_region_tags[2 * s + 1] = kRegionBerm;
    }

    const bool terrain_valid = original_terrain.IsValid();
    const bool enable_daylight = options.auto_daylight_to_terrain && terrain_valid;
    const double safe_max_ext_h =
        (std::isfinite(options.max_extension_height) && options.max_extension_height > 1.0)
            ? (std::min)(options.max_extension_height, 5000.0)
            : 500.0;

    // 计算原地面整体平面跨度作为向外自动延长时的水平安全上限，防止完全脱离测区
    double terrain_diag_2d = 2000.0;
    if (terrain_valid && original_terrain.Bounds().IsValid()) {
        const Vec3d ext = original_terrain.Bounds().Extent();
        terrain_diag_2d = (std::max)(100.0, std::hypot(ext.x, ext.y) * 1.5);
    }

    size_t hit_station_count = 0;
    size_t collapsed_station_count = 0;
    uint32_t max_stage_used = 1;

    // 逐断面独立求解多级放坡路径并填入规范化等长环表
    for (size_t i = 0; i < m; ++i) {
        const PerimeterStation& st = stations[i];
        Vec3d curr_pos = st.base_pos;

        // 确定本断面的垂直放坡方向 (-1.0 向下放填方坡；+1.0 向上放挖方坡)
        double z_dir = -1.0;
        double start_diff_sign = 1.0;
        bool already_on_terrain = false;

        if (options.vertical_mode == GradingVerticalMode::kSlopeDown) {
            z_dir = -1.0;
            start_diff_sign = 1.0;
        } else if (options.vertical_mode == GradingVerticalMode::kSlopeUp) {
            z_dir = 1.0;
            start_diff_sign = -1.0;
        } else {
            // 自动挖填模式：按基准点与原地面的即时高差判定
            double terr_z = 0.0;
            if (terrain_valid && original_terrain.QueryElevationAt(curr_pos.x, curr_pos.y, terr_z, nullptr)) {
                const double diff = curr_pos.z - terr_z;
                if (std::abs(diff) <= 1e-3 && enable_daylight) {
                    already_on_terrain = true;
                    curr_pos.z = terr_z;
                } else if (diff >= 0.0) {
                    z_dir = -1.0;
                    start_diff_sign = 1.0;
                } else {
                    z_dir = 1.0;
                    start_diff_sign = -1.0;
                }
            } else {
                // 基准点位于原地面外时，默认向下放填方坡
                z_dir = -1.0;
                start_diff_sign = 1.0;
            }
        }

        const bool is_cut = (z_dir > 0.0);
        const uint16_t slope_code = is_cut ? kCodeCutSlope : kCodeFillSlope;

        // 写入第 0 环（基准轮廓环）
        out_grid.rings[0][i] = RingNode{curr_pos, false, is_cut, kCodeBasePad};

        bool stopped = already_on_terrain;
        bool hit_terrain = already_on_terrain;
        double accumulated_horiz = 0.0;

        for (size_t s = 0; s < stage_cnt; ++s) {
            const size_t slope_ring_idx = 2 * s + 1;
            const size_t berm_ring_idx = 2 * s + 2;
            const SlopeStageSpec& spec = options.stages[s];
            const bool is_last_stage = (s + 1 == stage_cnt);

            if (stopped) {
                out_grid.rings[slope_ring_idx][i] =
                    RingNode{curr_pos, true, is_cut, hit_terrain ? kCodeDaylight : slope_code};
                out_grid.rings[berm_ring_idx][i] =
                    RingNode{curr_pos, true, is_cut, hit_terrain ? kCodeDaylight : kCodeBerm};
                continue;
            }

            if (static_cast<uint32_t>(s + 1) > max_stage_used) {
                max_stage_used = static_cast<uint32_t>(s + 1);
            }

            // ------------------------------------------------------------------
            // 阶段 A：本级边坡斜面推进（支持最后一级自动延长至与原地面相交）
            // ------------------------------------------------------------------
            double target_height = spec.stage_height;
            if (is_last_stage && enable_daylight && options.extend_last_stage_to_terrain) {
                target_height = (std::max)(spec.stage_height, safe_max_ext_h);
            }

            double target_horiz = target_height * spec.slope_ratio;

            // 向外放坡自动延长时，同步限制水平外扩不超过测区对角线跨度
            if (options.direction == GradingDirection::kOutward &&
                is_last_stage && enable_daylight && options.extend_last_stage_to_terrain &&
                spec.slope_ratio > 1e-6 && target_horiz > terrain_diag_2d) {
                target_horiz = terrain_diag_2d;
                target_height = target_horiz / spec.slope_ratio;
            }

            // 向内放坡严格遵守防自相交最大收缩距离
            bool hit_inward_limit = false;
            if (options.direction == GradingDirection::kInward) {
                const double remain_h = (std::max)(0.0, st.max_inward_dist - accumulated_horiz);
                if (target_horiz > remain_h) {
                    if (spec.slope_ratio > 1e-6) {
                        target_horiz = remain_h;
                        target_height = target_horiz / spec.slope_ratio;
                    } else {
                        target_horiz = 0.0;
                    }
                    hit_inward_limit = true;
                }
            }

            const Vec3d slope_end{
                curr_pos.x + st.dir_x * target_horiz,
                curr_pos.y + st.dir_y * target_horiz,
                curr_pos.z + z_dir * target_height
            };

            Vec3d hit_pt{};
            if (enable_daylight &&
                IntersectSegmentWithTerrain(original_terrain, curr_pos, slope_end, start_diff_sign, hit_pt)) {
                curr_pos = hit_pt;
                stopped = true;
                hit_terrain = true;
                out_grid.rings[slope_ring_idx][i] =
                    RingNode{curr_pos, false, is_cut, kCodeDaylight};
                out_grid.rings[berm_ring_idx][i] =
                    RingNode{curr_pos, true, is_cut, kCodeDaylight};
                continue;
            }

            // 未在本级边坡段内相交：
            // 若是开启了“最后一级自动延长”但极端情况下仍未命中原地面，则回退至名义坡高（避免拖出百米悬空长坡）
            if (is_last_stage && enable_daylight && options.extend_last_stage_to_terrain &&
                spec.stage_height > 1e-4) {
                double nominal_h = spec.stage_height;
                double nominal_w = nominal_h * spec.slope_ratio;
                if (options.direction == GradingDirection::kInward) {
                    const double remain_h = (std::max)(0.0, st.max_inward_dist - accumulated_horiz);
                    if (nominal_w > remain_h && spec.slope_ratio > 1e-6) {
                        nominal_w = remain_h;
                        nominal_h = nominal_w / spec.slope_ratio;
                        hit_inward_limit = true;
                    }
                }
                curr_pos = {
                    curr_pos.x + st.dir_x * nominal_w,
                    curr_pos.y + st.dir_y * nominal_w,
                    curr_pos.z + z_dir * nominal_h
                };
                accumulated_horiz += nominal_w;
            } else {
                curr_pos = slope_end;
                accumulated_horiz += target_horiz;
            }

            out_grid.rings[slope_ring_idx][i] = RingNode{curr_pos, false, is_cut, slope_code};

            if (hit_inward_limit) {
                stopped = true;
                ++collapsed_station_count;
                out_grid.rings[berm_ring_idx][i] = RingNode{curr_pos, true, is_cut, slope_code};
                continue;
            }

            // ------------------------------------------------------------------
            // 阶段 B：本级马道平台推进（若马道宽度 <= 1e-4 或最后一级已自动延长，则零宽复用）
            // ------------------------------------------------------------------
            double berm_w = spec.berm_width;
            if (berm_w <= 1e-4 || (is_last_stage && enable_daylight && options.extend_last_stage_to_terrain)) {
                out_grid.rings[berm_ring_idx][i] = RingNode{curr_pos, true, is_cut, slope_code};
                continue;
            }

            if (options.direction == GradingDirection::kInward) {
                const double remain_h = (std::max)(0.0, st.max_inward_dist - accumulated_horiz);
                if (berm_w > remain_h) {
                    berm_w = remain_h;
                    hit_inward_limit = true;
                }
            }

            const Vec3d berm_end{
                curr_pos.x + st.dir_x * berm_w,
                curr_pos.y + st.dir_y * berm_w,
                curr_pos.z + berm_w * spec.berm_slope_ratio
            };

            if (enable_daylight &&
                IntersectSegmentWithTerrain(original_terrain, curr_pos, berm_end, start_diff_sign, hit_pt)) {
                curr_pos = hit_pt;
                stopped = true;
                hit_terrain = true;
                out_grid.rings[berm_ring_idx][i] = RingNode{curr_pos, false, is_cut, kCodeDaylight};
                continue;
            }

            curr_pos = berm_end;
            accumulated_horiz += berm_w;
            out_grid.rings[berm_ring_idx][i] = RingNode{curr_pos, false, is_cut, kCodeBerm};

            if (hit_inward_limit) {
                stopped = true;
                ++collapsed_station_count;
            }
        }

        out_grid.daylight_polyline[i] = curr_pos;
        out_grid.station_daylight_hit[i] = hit_terrain;
        if (hit_terrain) {
            ++hit_station_count;
        }
    }

    // 闭合坡脚线首尾点供前端三维折线直接渲染闭环
    if (!out_grid.daylight_polyline.empty()) {
        out_grid.daylight_polyline.push_back(out_grid.daylight_polyline.front());
    }

    out_grid.max_stage_reached = max_stage_used;
    out_grid.all_stations_daylighted = (enable_daylight && hit_station_count == m);
    out_grid.inward_bottom_collapsed =
        (options.direction == GradingDirection::kInward && collapsed_station_count > m / 2);

    GEO_LOG_INFO(
        "[SLOPE] 多级放坡断面求解完毕: stations=%zu, stages=%zu, max_stage=%u, hit=%zu/%zu, auto_extend_last=%d",
        m,
        stage_cnt,
        max_stage_used,
        hit_station_count,
        m,
        options.extend_last_stage_to_terrain ? 1 : 0);

    return OperationResult::Ok();
}

}  // namespace geo_kernel::grading_detail

