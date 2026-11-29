/**
 * @file slope_grading.cpp
 * @brief 多级放坡三维水密坡体网格构建、原地面安全缝合与放坡土方算量总控引擎
 *
 * 企业级零崩溃与高性能设计要点：
 *   1. 【彻底根治 MSVC Debug `vector subscript out of range` 崩溃】：
 *      - 基于 `CanonicalGradingGrid` 规范化等长环表构建顶点索引矩阵 `ring_vids[R][M]`，
 *        所有循环边界均显式检查并与 `GEO_CHECK_INDEX` 防护宏配合，彻底消除跨级变长数组越界；
 *      - 所有三角形添加统一通过 `EmitSafeTriangle` 入口：严格过滤非法顶点下标、重复顶点、
 *        零面积退化面片，并利用 `ExactPredicates::Orient2D` 强制统一为逆时针 CCW 拓扑序。
 *   2. 【高内聚模块化职责分工】：
 *      - 基础多边形清洗、加密与耳切三角化 -> `src/slope_grading_geometry.cpp`
 *      - 逐断面放坡推进与最后一级自动延长求交 -> `src/slope_grading_daylight.cpp`
 *      - 本文件专注水密网格拼装、三维斜面/马道/基底面积统计、原地面裁剪缝合与精准土方算量。
 *   3. 【详尽控制台诊断追踪】：
 *      - 使用 `ScopedDiagContext` 自动记录本次放坡全量输入参数、阶段耗时与任何失败细节，
 *        所有异常均向控制台与日志输出清晰定位线索并返回受控 `OperationResult`。
 */

#include "geo_kernel/slope_grading.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#include "geo_kernel/diagnostics.hpp"
#include "geo_kernel/earthwork_calculator.hpp"
#include "geo_kernel/exact_predicates.hpp"
#include "slope_grading_internal.hpp"

namespace geo_kernel {
namespace {

using namespace grading_detail;

/**
 * @brief 计算三维空间三角形的实际展开表面积（平方米）
 */
inline double ComputeTriangleArea3D(const Vec3d& a, const Vec3d& b, const Vec3d& c) noexcept {
    const Vec3d ab = b - a;
    const Vec3d ac = c - a;
    return 0.5 * ab.Cross(ac).Length();
}

/**
 * @brief 安全发射一个逆时针 CCW 有效三角形并统计其三维展开面积
 *
 * 保护措施：
 *   - 校验 3 个顶点下标均在 `vertices.size()` 范围内且互不相同；
 *   - 校验投影面积大于容差阈值，避免垂直或退化共线点破坏后续 Delaunay 邻接构建与三棱柱叠加；
 *   - 自动调整顶点顺序为逆时针 CCW (`Orient2D > 0`)。
 */
bool EmitSafeTriangle(
    const std::vector<TinVertex>& vertices,
    std::vector<TinTriangle>& triangles,
    uint32_t v0,
    uint32_t v1,
    uint32_t v2,
    uint16_t region_tag,
    double& accum_area_3d) {
    if (v0 == v1 || v1 == v2 || v2 == v0) {
        return false;
    }
    const size_t v_count = vertices.size();
    if (v0 >= v_count || v1 >= v_count || v2 >= v_count) {
        return false;
    }

    const Vec3d p0 = vertices[v0].Position();
    const Vec3d p1 = vertices[v1].Position();
    const Vec3d p2 = vertices[v2].Position();

    const double ori = ExactPredicates::Orient2D(p0, p1, p2);
    if (std::abs(ori) <= 1e-10) {
        return false;
    }

    TinTriangle tri{};
    if (ori > 0.0) {
        tri.v[0] = v0;
        tri.v[1] = v1;
        tri.v[2] = v2;
    } else {
        tri.v[0] = v0;
        tri.v[1] = v2;
        tri.v[2] = v1;
    }
    tri.region_tag = region_tag;
    tri.is_active = 1;
    tri.constrained_mask = 0;

    triangles.push_back(tri);
    accum_area_3d += ComputeTriangleArea3D(p0, p1, p2);
    return true;
}

/**
 * @brief 组装单条规范化环带 [r -> r+1] 之间的全部水密边坡/马道三角形
 */
OperationResult EmitRingStripTriangles(
    const CanonicalGradingGrid& grid,
    const std::vector<std::vector<uint32_t>>& ring_vids,
    const std::vector<TinVertex>& vertices,
    size_t r,
    std::vector<TinTriangle>& out_triangles,
    double& out_slope_area_3d,
    double& out_berm_area_3d) {
    GEO_CHECK_INDEX("SLOPE", r, grid.ring_count, "EmitRingStripTriangles::ring_r");
    GEO_CHECK_INDEX("SLOPE", r + 1, grid.ring_count, "EmitRingStripTriangles::ring_r_plus_1");
    GEO_CHECK_INDEX("SLOPE", r, ring_vids.size(), "EmitRingStripTriangles::vids_r");
    GEO_CHECK_INDEX("SLOPE", r + 1, ring_vids.size(), "EmitRingStripTriangles::vids_r_plus_1");

    const size_t m = grid.station_count;
    if (ring_vids[r].size() != m || ring_vids[r + 1].size() != m) {
        const std::string err = "规范化环表顶点数与断面数不一致: r=" + std::to_string(r) +
                                ", expected=" + std::to_string(m);
        GEO_REPORT_DETAILED_ERROR("SLOPE", err);
        return OperationResult::Fail(StatusCode::kInternalError, err);
    }

    const bool is_slope_strip = ((r % 2) == 0);

    for (size_t i = 0; i < m; ++i) {
        const size_t next_i = (i + 1) % m;

        const uint32_t v00 = ring_vids[r][i];
        const uint32_t v01 = ring_vids[r][next_i];
        const uint32_t v10 = ring_vids[r + 1][i];
        const uint32_t v11 = ring_vids[r + 1][next_i];

        // 若两侧断面在本环带均已被钳位重合，无需生成任何面片
        if (v00 == v10 && v01 == v11) {
            continue;
        }

        // 依据断面实际挖填方向动态赋予区域标签（同一工程周边允许一侧挖方、一侧填方共存）
        uint16_t tag = kRegionBerm;
        if (is_slope_strip) {
            const bool is_cut =
                grid.rings[r + 1][i].is_cut_slope || grid.rings[r + 1][next_i].is_cut_slope;
            tag = is_cut ? kRegionCutSlope : kRegionFillSlope;
        }
        double& area_bucket = is_slope_strip ? out_slope_area_3d : out_berm_area_3d;

        // 退化为单三角形的楔形过渡段（一侧已先落地，另一侧仍在放坡）
        if (v00 == v10) {
            EmitSafeTriangle(vertices, out_triangles, v00, v01, v11, tag, area_bucket);
            continue;
        }
        if (v01 == v11) {
            EmitSafeTriangle(vertices, out_triangles, v00, v01, v10, tag, area_bucket);
            continue;
        }

        // 标准四边形：优选较短对角线剖分为两个质量更优的三角形，防止出现狭长针状面片
        const double diag_a_sq = vertices[v00].Position().DistanceSquared2D(vertices[v11].Position());
        const double diag_b_sq = vertices[v01].Position().DistanceSquared2D(vertices[v10].Position());
        if (diag_a_sq <= diag_b_sq) {
            EmitSafeTriangle(vertices, out_triangles, v00, v01, v11, tag, area_bucket);
            EmitSafeTriangle(vertices, out_triangles, v00, v11, v10, tag, area_bucket);
        } else {
            EmitSafeTriangle(vertices, out_triangles, v00, v01, v10, tag, area_bucket);
            EmitSafeTriangle(vertices, out_triangles, v01, v11, v10, tag, area_bucket);
        }
    }

    return OperationResult::Ok();
}

/**
 * @brief 将多级放坡设计面与第一期原地面合并生成无缝完整设计地形（零越界高性能裁剪合并）
 */
OperationResult BuildMergedDesignTerrain(
    const TiledTinSurface& original_terrain,
    const std::vector<TinVertex>& grading_vertices,
    const std::vector<TinTriangle>& grading_triangles,
    const std::vector<Vec3d>& footprint_poly,
    double tile_size,
    TiledTinSurface& out_merged_terrain) {
    if (!original_terrain.IsValid() || footprint_poly.size() < 3) {
        return OperationResult::Fail(
            StatusCode::kEmptyDataset,
            "无法生成缝合地形：原地面三角网无效或放坡外轮廓不足 3 个顶点");
    }

    // 计算放坡影响外包矩形用于 O(1) 快速排除远离放坡区的原地面三角形
    BoundingBox3d footprint_box;
    for (const Vec3d& p : footprint_poly) {
        footprint_box.Expand(p);
    }

    const auto& orig_verts = original_terrain.Vertices();
    const auto& orig_tris = original_terrain.Triangles();

    std::vector<TinVertex> merged_verts;
    std::vector<TinTriangle> merged_tris;
    merged_verts.reserve(orig_verts.size() + grading_vertices.size());
    merged_tris.reserve(orig_tris.size() + grading_triangles.size());

    // 1. 保留位于放坡影响外轮廓之外的原地面三角形，并紧缩映射顶点下标
    std::vector<uint32_t> orig_vid_remap(orig_verts.size(), UINT32_MAX);
    for (const TinTriangle& t : orig_tris) {
        if (!t.is_active) {
            continue;
        }
        if (t.v[0] >= orig_verts.size() ||
            t.v[1] >= orig_verts.size() ||
            t.v[2] >= orig_verts.size()) {
            continue;
        }

        const Vec3d p0 = orig_verts[t.v[0]].Position();
        const Vec3d p1 = orig_verts[t.v[1]].Position();
        const Vec3d p2 = orig_verts[t.v[2]].Position();

        const double cx = (p0.x + p1.x + p2.x) / 3.0;
        const double cy = (p0.y + p1.y + p2.y) / 3.0;

        if (footprint_box.Contains2D(cx, cy) && PointInPolygon2D(cx, cy, footprint_poly)) {
            // 三角形中心位于放坡覆盖区内，剔除以替换为精确放坡设计面
            continue;
        }

        TinTriangle mapped_tri{};
        for (int k = 0; k < 3; ++k) {
            const uint32_t old_vid = t.v[k];
            uint32_t new_vid = orig_vid_remap[old_vid];
            if (new_vid == UINT32_MAX) {
                new_vid = static_cast<uint32_t>(merged_verts.size());
                orig_vid_remap[old_vid] = new_vid;
                TinVertex mv = orig_verts[old_vid];
                mv.flags |= TinVertex::kFlagActive;
                merged_verts.push_back(mv);
            }
            mapped_tri.v[k] = new_vid;
        }
        mapped_tri.region_tag = kRegionOriginalTerrain;
        mapped_tri.is_active = 1;
        mapped_tri.constrained_mask = t.constrained_mask;
        merged_tris.push_back(mapped_tri);
    }

    // 2. 追加全部放坡设计面顶点与三角形（保持原有 region_tag 工程分区属性）
    const uint32_t grading_vid_offset = static_cast<uint32_t>(merged_verts.size());
    for (const TinVertex& gv : grading_vertices) {
        merged_verts.push_back(gv);
    }
    for (const TinTriangle& gt : grading_triangles) {
        if (!gt.is_active) {
            continue;
        }
        if (gt.v[0] >= grading_vertices.size() ||
            gt.v[1] >= grading_vertices.size() ||
            gt.v[2] >= grading_vertices.size()) {
            continue;
        }
        TinTriangle mt = gt;
        mt.v[0] += grading_vid_offset;
        mt.v[1] += grading_vid_offset;
        mt.v[2] += grading_vid_offset;
        mt.is_active = 1;
        merged_tris.push_back(mt);
    }

    if (merged_tris.empty()) {
        return OperationResult::Fail(
            StatusCode::kEmptyDataset,
            "缝合后的地形无任何有效三角形");
    }

    return out_merged_terrain.BuildFromCustomMesh(
        std::move(merged_verts), std::move(merged_tris), tile_size);
}

}  // namespace

OperationResult SlopeGradingEngine::GenerateMultiStageGrading(
    const TiledTinSurface& original_terrain,
    const MultiStageGradingOptions& options,
    TiledTinSurface& out_grading_surface,
    TiledTinSurface* out_merged_terrain,
    MultiStageGradingResult& out_result) const {
    const auto start_tp = std::chrono::steady_clock::now();

    out_grading_surface.Clear();
    if (out_merged_terrain != nullptr) {
        out_merged_terrain->Clear();
    }
    out_result = MultiStageGradingResult{};

    // 记录完整入参快照，任何环节失败或崩溃时均能在控制台精准复现问题现场
    std::ostringstream ctx_oss;
    ctx_oss << "dir=" << static_cast<int32_t>(options.direction)
            << ", vmode=" << static_cast<int32_t>(options.vertical_mode)
            << ", base_pts=" << options.base_polygon.size()
            << ", stages=" << options.stages.size()
            << ", auto_daylight=" << (options.auto_daylight_to_terrain ? 1 : 0)
            << ", extend_last=" << (options.extend_last_stage_to_terrain ? 1 : 0)
            << ", max_ext_h=" << options.max_extension_height
            << ", sample_step=" << options.perimeter_sample_step
            << ", terrain_valid=" << (original_terrain.IsValid() ? 1 : 0);
    ScopedDiagContext diag_ctx("SLOPE", __func__, ctx_oss.str());

    ExactPredicates::Initialize();

    // 1. 清洗并规范化基准轮廓多边形为逆时针 CCW
    std::vector<Vec3d> clean_ccw_poly;
    OperationResult res = SanitizeAndNormalizePolygonCCW(
        options.base_polygon,
        options.use_uniform_base_elevation,
        options.base_elevation,
        clean_ccw_poly);
    if (!res.IsOk()) {
        diag_ctx.MarkFailed(res.message);
        return res;
    }

    // 2. 沿基准轮廓加密生成放坡断面并计算平滑斜接方向与向内防自相交上限
    std::vector<PerimeterStation> stations;
    res = BuildPerimeterStations(
        clean_ccw_poly, options.direction, options.perimeter_sample_step, stations);
    if (!res.IsOk()) {
        diag_ctx.MarkFailed(res.message);
        return res;
    }

    // 3. 逐断面执行多级放坡推进、最后一级自动延长与原地面精确二分求交
    CanonicalGradingGrid grid;
    res = SolveCanonicalGradingGrid(original_terrain, stations, options, grid);
    if (!res.IsOk()) {
        diag_ctx.MarkFailed(res.message);
        return res;
    }

    const size_t m = grid.station_count;
    const size_t total_rings = grid.ring_count;
    if (m < 3 || total_rings < 2) {
        const std::string err = "规范化放坡网格尺寸异常: stations=" + std::to_string(m) +
                                ", rings=" + std::to_string(total_rings);
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kInternalError, err);
    }

    // 4. 将规范化环表映射为紧凑无重复顶点数组，并建立等长 ring_vids[R][M] 索引表
    std::vector<TinVertex> mesh_verts;
    mesh_verts.reserve(total_rings * m);
    std::vector<std::vector<uint32_t>> ring_vids(total_rings, std::vector<uint32_t>(m, UINT32_MAX));

    for (size_t r = 0; r < total_rings; ++r) {
        for (size_t i = 0; i < m; ++i) {
            const RingNode& node = grid.rings[r][i];
            if (r > 0) {
                const uint32_t prev_vid = ring_vids[r - 1][i];
                if (prev_vid < mesh_verts.size()) {
                    const Vec3d prev_pos = mesh_verts[prev_vid].Position();
                    const double d2 =
                        (node.pos.x - prev_pos.x) * (node.pos.x - prev_pos.x) +
                        (node.pos.y - prev_pos.y) * (node.pos.y - prev_pos.y) +
                        (node.pos.z - prev_pos.z) * (node.pos.z - prev_pos.z);
                    if (node.is_clamped_after_daylight || d2 <= 1e-10) {
                        ring_vids[r][i] = prev_vid;
                        continue;
                    }
                }
            }

            const uint32_t new_vid = static_cast<uint32_t>(mesh_verts.size());
            TinVertex v{};
            v.x = node.pos.x;
            v.y = node.pos.y;
            v.z = node.pos.z;
            v.source_point_id = static_cast<uint32_t>(r * m + i);
            v.code_id = node.code_id;
            v.flags = TinVertex::kFlagActive | SurveyPoint::kFlagFeature;
            mesh_verts.push_back(v);
            ring_vids[r][i] = new_vid;
        }
    }

    // 5. 生成所有边坡斜面与马道平台的三角形网格
    std::vector<TinTriangle> mesh_tris;
    mesh_tris.reserve((total_rings - 1) * m * 2 + m);

    double slope_area_3d = 0.0;
    double berm_area_3d = 0.0;
    double base_pad_area_3d = 0.0;

    for (size_t r = 0; r + 1 < total_rings; ++r) {
        res = EmitRingStripTriangles(
            grid, ring_vids, mesh_verts, r, mesh_tris, slope_area_3d, berm_area_3d);
        if (!res.IsOk()) {
            diag_ctx.MarkFailed(res.message);
            return res;
        }
    }

    // 6. 生成基准设计平台（向外放坡封顶）或基坑底板（向内放坡封底）
    const bool need_cap_ring0 = (options.direction == GradingDirection::kOutward);
    const bool need_cap_bottom =
        (options.direction == GradingDirection::kInward) &&
        options.cap_inward_bottom &&
        !grid.inward_bottom_collapsed;

    if (need_cap_ring0 || need_cap_bottom) {
        const size_t cap_ring_idx = need_cap_ring0 ? 0 : (total_rings - 1);
        std::vector<std::array<uint32_t, 3>> cap_tris;
        TriangulatePolygonEarClippingSafe(mesh_verts, ring_vids[cap_ring_idx], cap_tris);
        for (const auto& ct : cap_tris) {
            EmitSafeTriangle(
                mesh_verts,
                mesh_tris,
                ct[0],
                ct[1],
                ct[2],
                kRegionBasePad,
                base_pad_area_3d);
        }
    }

    if (mesh_tris.empty()) {
        const std::string err =
            "多级放坡未能生成任何有效三角面片（请检查设计平台高程与原地面是否完全重合或轮廓退化）";
        diag_ctx.MarkFailed(err);
        return OperationResult::Fail(StatusCode::kTopologyDegeneracy, err);
    }

    // 7. 构建纯放坡设计面分块三角网（供前端渲染与后续算量）
    const double tile_size = (options.output_tile_size > 1.0) ? options.output_tile_size : 128.0;
    std::vector<TinVertex> design_verts_copy = mesh_verts;
    std::vector<TinTriangle> design_tris_copy = mesh_tris;

    res = out_grading_surface.BuildFromCustomMesh(
        std::move(design_verts_copy), std::move(design_tris_copy), tile_size);
    if (!res.IsOk()) {
        diag_ctx.MarkFailed("构建放坡设计面分块网格失败: " + res.message);
        return res;
    }

    // 8. 计算坡脚线/开挖边线周长
    double daylight_perimeter = 0.0;
    for (size_t i = 1; i < grid.daylight_polyline.size(); ++i) {
        const Vec3d& a = grid.daylight_polyline[i - 1];
        const Vec3d& b = grid.daylight_polyline[i];
        daylight_perimeter += std::hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    }

    // 9. 调用精确三棱柱叠加土方引擎计算放坡挖填土方量
    if (original_terrain.IsValid()) {
        EarthworkOptions ew_opts;
        ew_opts.thread_count = 0;
        EarthworkCalculator ew_calc;
        const OperationResult ew_res = ew_calc.ComputeExactTinToTinVolume(
            original_terrain, out_grading_surface, ew_opts, out_result.earthwork);
        if (!ew_res.IsOk()) {
            // 若放坡区域位于原地面覆盖范围之外，仅记录告警而不中断三维放坡模型输出
            GEO_LOG_WARN(
                "[SLOPE] 放坡土方算量未产生重叠积分（仍输出三维放坡模型）: %s",
                ew_res.message.c_str());
        }
    }

    // 10. 可选：将放坡设计面与第一期原地面安全合并生成完整设计地形
    if (out_merged_terrain != nullptr && original_terrain.IsValid()) {
        std::vector<Vec3d> footprint_poly;
        footprint_poly.reserve(m);
        const size_t outer_ring_idx =
            (options.direction == GradingDirection::kOutward) ? (total_rings - 1) : 0;
        for (size_t i = 0; i < m; ++i) {
            footprint_poly.push_back(grid.rings[outer_ring_idx][i].pos);
        }

        const OperationResult merge_res = BuildMergedDesignTerrain(
            original_terrain,
            mesh_verts,
            mesh_tris,
            footprint_poly,
            tile_size,
            *out_merged_terrain);
        if (!merge_res.IsOk()) {
            GEO_LOG_WARN("[SLOPE] 原地面缝合地形生成失败（主放坡设计面已成功生成）: %s", merge_res.message.c_str());
        }
    }

    // 11. 汇总放坡工程量报告
    const auto end_tp = std::chrono::steady_clock::now();
    out_result.daylight_polyline = std::move(grid.daylight_polyline);
    out_result.daylight_perimeter_m = daylight_perimeter;
    out_result.slope_surface_area_m2 = slope_area_3d;
    out_result.berm_surface_area_m2 = berm_area_3d;
    out_result.base_pad_area_m2 = base_pad_area_3d;
    out_result.actual_stages_used = grid.max_stage_reached;
    out_result.daylight_converged = grid.all_stations_daylighted;
    out_result.elapsed_seconds = std::chrono::duration<double>(end_tp - start_tp).count();

    diag_ctx.MarkSucceeded();
    return OperationResult::Ok();
}

}  // namespace geo_kernel

