/**
 * @file geo_kernel_c_api_advanced.cpp
 * @brief 空间几何内核高阶核验、出图与第四阶段深化分析 C ABI 实现 (v2.8.0)
 *
 * 模块职责边界（与 `geo_kernel_c_api.cpp` 解耦拆分，保持单文件精炼易维护）：
 *   1. 【第三阶段：多期实时剖面对比、3D 填挖高差热力图与 AutoCAD 分层 `.dxf` 导出】：
 *      - `geo_project_sample_multi_period_profile` / 几何与单期高程序列两段式读取；
 *      - `geo_project_generate_cutfill_heatmap` / 紧凑顶点与索引缓冲读取；
 *      - `geo_project_export_dxf`（带无符号防溢出坐标池越界检查）。
 *   2. 【第四阶段：AutoCAD `.dxf` 双向无损导入】：
 *      - `geo_project_import_dxf`：支持“先导红线再导点云”与“先导点云再导红线”双向 RTC 自动对齐；
 *        导入后预展平至定长结构缓存，经 `geo_project_get_last_dxf_import_entities/vertices` 零拷贝读取。
 *   3. 【第四阶段：多地层土石方分层剥离计量与工程造价核算】：
 *      - `geo_project_compute_strata_earthwork` + `geo_project_get_last_strata_layers`：
 *        支持地质界面 TIN 槽位与埋深厚度自由混用，共享读锁并行积分不阻塞三维视口。
 *   4. 【第四阶段：场地水文坡面流向、Priority-Flood 积水坑检测、落水径流追踪与 3D 表面积量测】：
 *      - `geo_project_analyze_hydrology` + 积水盆地 / 流向箭头 / 水岸轮廓两段式读取；
 *      - `geo_project_trace_water_drop`（RK2 连续梯度落水轨迹实时追踪）；
 *      - `geo_project_measure_polygon_surface`（任意凹凸多边形 3D 贴地斜表面积与坡度统计）。
 */

#include "geo_kernel_c_api_internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <exception>
#include <filesystem>
#include <new>
#include <shared_mutex>
#include <string>
#include <utility>
#include <vector>

#include "geo_kernel/diagnostics.hpp"
#include "geo_kernel/dxf_exporter.hpp"
#include "geo_kernel/dxf_importer.hpp"
#include "geo_kernel/hydrology_analysis.hpp"
#include "geo_kernel/strata_earthwork.hpp"
#include "geo_kernel/verification_analysis.hpp"

namespace {

using namespace geo_kernel;
using namespace geo_kernel::c_api_internal;

}  // namespace

extern "C" {

// ==============================================================================
// 一、第三阶段：多期实时剖面对比、3D 填挖高差红蓝热力图与分层 DXF 出图
// ==============================================================================

GEO_C_API GeoProfileSampleParams geo_default_profile_sample_params(void) {
    GeoProfileSampleParams p{};
    p.sample_step_m = 0.5;
    p.include_polyline_vertices = true;
    p.max_samples = 4096;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_sample_multi_period_profile(
    GeoProjectHandle handle,
    const int32_t* slot_ids,
    uint32_t slot_count,
    const double* polyline_xyz_array,
    uint32_t polyline_point_count,
    const GeoProfileSampleParams* params,
    GeoProfileSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄或剖面汇总输出指针为空",
            true,
            __func__);
    }
    if (slot_ids == nullptr || slot_count == 0) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：至少需要指定 1 个参与剖面对比的曲面槽位",
            true,
            __func__);
    }
    if (polyline_xyz_array == nullptr || polyline_point_count < 2) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：剖面切线至少需要 2 个坐标顶点",
            true,
            __func__);
    }

    try {
        const GeoProfileSampleParams eff =
            (params != nullptr) ? *params : geo_default_profile_sample_params();

        ProfileSampleOptions opts;
        opts.polyline = UnpackVec3Array(polyline_xyz_array, polyline_point_count);
        opts.sample_step_m = eff.sample_step_m;
        opts.include_polyline_vertices = eff.include_polyline_vertices;
        opts.max_samples = eff.max_samples;
        opts.thread_count = eff.thread_count;

        MultiPeriodProfileReport report;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            std::vector<ProfileSurfaceInput> inputs;
            inputs.reserve(slot_count);

            for (uint32_t i = 0; i < slot_count; ++i) {
                const int32_t sid = slot_ids[i];
                const SurfaceSlotData* sd = handle->FindSlot(sid);
                if (sd != nullptr && sd->tin.IsValid()) {
                    ProfileSurfaceInput item{};
                    item.slot_id = sid;
                    item.surface = &sd->tin;
                    item.rtc_origin_z = sd->rtc_transform.initialized
                                            ? sd->rtc_transform.origin.z
                                            : handle->master_rtc.origin.z;
                    inputs.push_back(item);
                }
            }

            if (inputs.empty()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET,
                    "指定的期数槽位均尚未构建有效三角网，无法采样高程剖面",
                    true,
                    __func__);
            }

            ProfileComparisonSampler sampler;
            const OperationResult res = sampler.Sample(inputs, opts, report);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->total_length_m = report.total_length_m;
        out_summary->effective_sample_step_m = report.effective_sample_step_m;
        out_summary->sample_count = report.sample_count;
        out_summary->series_count = static_cast<uint32_t>(report.series.size());
        out_summary->has_pair_comparison = report.has_pair_comparison;
        out_summary->pair_cut_area_m2 = report.pair_cut_area_m2;
        out_summary->pair_fill_area_m2 = report.pair_fill_area_m2;
        out_summary->pair_max_cut_depth_m = report.pair_max_cut_depth_m;
        out_summary->pair_max_fill_height_m = report.pair_max_fill_height_m;
        out_summary->elapsed_seconds = report.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_profile_report = std::move(report);
        }

        return SetLastError(GEO_STATUS_OK, "多期实时高程剖面对比采样完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "多期剖面采样失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "多期剖面采样失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("多期剖面采样异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("多期剖面采样异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_profile_geometry(
    GeoProjectHandle handle,
    double* out_distances_m,
    double* out_plan_xyz3,
    uint32_t sample_capacity,
    uint32_t* out_sample_count) {
    if (handle == nullptr || out_sample_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或采样点数输出指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& rep = handle->last_profile_report;
        const uint32_t total = static_cast<uint32_t>(
            (std::min)(rep.distances_m.size(), rep.plan_points.size()));
        *out_sample_count = total;

        if ((out_distances_m == nullptr && out_plan_xyz3 == nullptr) ||
            sample_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回最近一次剖面采样总点数");
        }

        const uint32_t copy_n = (std::min)(sample_capacity, total);
        if (out_distances_m != nullptr) {
            std::memcpy(
                out_distances_m,
                rep.distances_m.data(),
                static_cast<size_t>(copy_n) * sizeof(double));
        }
        if (out_plan_xyz3 != nullptr) {
            for (uint32_t i = 0; i < copy_n; ++i) {
                const size_t base = static_cast<size_t>(i) * 3u;
                out_plan_xyz3[base + 0] = rep.plan_points[i].x;
                out_plan_xyz3[base + 1] = rep.plan_points[i].y;
                out_plan_xyz3[base + 2] = rep.plan_points[i].z;
            }
        }
        *out_sample_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取多期剖面轨迹与里程成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取剖面轨迹异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取剖面轨迹异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_profile_series(
    GeoProjectHandle handle,
    uint32_t series_index,
    GeoProfileSeriesMeta* out_meta,
    double* out_local_z,
    double* out_global_z,
    uint8_t* out_valid_mask,
    uint32_t sample_capacity,
    uint32_t* out_sample_count) {
    if (handle == nullptr || out_sample_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或点数输出指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& all_series = handle->last_profile_report.series;
        if (series_index >= all_series.size()) {
            *out_sample_count = 0;
            return SetLastError(GEO_STATUS_TILE_NOT_FOUND, "请求的剖面期数索引超出范围");
        }

        const ProfileSeriesData& sd = all_series[series_index];
        if (out_meta != nullptr) {
            out_meta->slot_id = sd.slot_id;
            out_meta->valid_count = sd.valid_count;
            out_meta->min_global_z = sd.min_global_z;
            out_meta->max_global_z = sd.max_global_z;
        }

        const uint32_t total = static_cast<uint32_t>(
            (std::min)({sd.local_z.size(), sd.global_z.size(), sd.valid_mask.size()}));
        *out_sample_count = total;

        const bool no_arrays =
            (out_local_z == nullptr && out_global_z == nullptr && out_valid_mask == nullptr);
        if (no_arrays || sample_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回单期剖面元数据与采样点数");
        }

        const uint32_t copy_n = (std::min)(sample_capacity, total);
        if (out_local_z != nullptr) {
            std::memcpy(out_local_z, sd.local_z.data(), static_cast<size_t>(copy_n) * sizeof(double));
        }
        if (out_global_z != nullptr) {
            std::memcpy(out_global_z, sd.global_z.data(), static_cast<size_t>(copy_n) * sizeof(double));
        }
        if (out_valid_mask != nullptr) {
            std::memcpy(
                out_valid_mask, sd.valid_mask.data(), static_cast<size_t>(copy_n) * sizeof(uint8_t));
        }
        *out_sample_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取单期剖面高程序列成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取单期剖面序列异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取单期剖面序列异常: ") + ex.what());
    }
}

GEO_C_API GeoHeatmapParams geo_default_heatmap_params(void) {
    GeoHeatmapParams p{};
    p.grid_step_m = 0.0;
    p.max_grid_cells = 90000;
    p.zero_band_threshold_m = 0.05;
    p.z_lift_m = 0.08;
    p.use_uniform_design_elevation = false;
    p.design_elevation_local_z = 0.0;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_generate_cutfill_heatmap(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoHeatmapParams* params,
    GeoHeatmapSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或热力图摘要输出指针为空",
            true,
            __func__);
    }
    try {
        const GeoHeatmapParams eff = (params != nullptr) ? *params : geo_default_heatmap_params();
        if (!eff.use_uniform_design_elevation && period1_slot == period2_slot) {
            return SetLastError(
                GEO_STATUS_INVALID_ARGUMENT,
                "两期填挖高差热力图模式下，基准期与对比期不能选择同一槽位",
                true,
                __func__);
        }

        CutFillHeatmapOptions opts;
        opts.grid_step_m = eff.grid_step_m;
        opts.max_grid_cells = eff.max_grid_cells;
        opts.zero_band_threshold_m = eff.zero_band_threshold_m;
        opts.z_lift_m = eff.z_lift_m;
        opts.use_uniform_design_elevation = eff.use_uniform_design_elevation;
        opts.design_elevation_local_z = eff.design_elevation_local_z;
        opts.thread_count = eff.thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        CutFillHeatmapMesh mesh;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
            if (slot1 == nullptr || !slot1->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET,
                    "选定的基准原地面期数尚未构建有效三角网",
                    true,
                    __func__);
            }
            const TiledTinSurface* tin2_ptr = nullptr;
            if (!eff.use_uniform_design_elevation) {
                const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
                if (slot2 == nullptr || !slot2->tin.IsValid()) {
                    return SetLastError(
                        GEO_STATUS_EMPTY_DATASET,
                        "选定的对比期目标面尚未构建有效三角网",
                        true,
                        __func__);
                }
                tin2_ptr = &slot2->tin;
            }

            CutFillHeatmapGenerator gen;
            const OperationResult res = gen.Generate(slot1->tin, tin2_ptr, opts, mesh);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->vertex_count = mesh.vertex_count;
        out_summary->triangle_count = mesh.triangle_count;
        out_summary->grid_cols = mesh.grid_cols;
        out_summary->grid_rows = mesh.grid_rows;
        out_summary->effective_grid_step_m = mesh.effective_grid_step_m;
        out_summary->min_delta_z_m = mesh.min_delta_z_m;
        out_summary->max_delta_z_m = mesh.max_delta_z_m;
        out_summary->p05_delta_z_m = mesh.p05_delta_z_m;
        out_summary->p95_delta_z_m = mesh.p95_delta_z_m;
        out_summary->mean_delta_z_m = mesh.mean_delta_z_m;
        out_summary->cut_area_m2 = mesh.cut_area_m2;
        out_summary->fill_area_m2 = mesh.fill_area_m2;
        out_summary->zero_area_m2 = mesh.zero_area_m2;
        out_summary->elapsed_seconds = mesh.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_heatmap_mesh = std::move(mesh);
        }

        return SetLastError(GEO_STATUS_OK, "填挖高差 3D 热力网格生成完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "生成 3D 填挖热力图失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "生成 3D 填挖热力图失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("生成 3D 填挖热力图异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("生成 3D 填挖热力图异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_heatmap_buffers(
    GeoProjectHandle handle,
    float* out_positions_xyz3,
    float* out_delta_z,
    uint32_t vertex_capacity,
    uint32_t* out_vertex_count,
    uint32_t* out_indices,
    uint32_t index_capacity,
    uint32_t* out_index_count) {
    if (handle == nullptr || out_vertex_count == nullptr || out_index_count == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或热力图缓冲长度输出指针为空",
            true,
            __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& mesh = handle->last_heatmap_mesh;
        const uint32_t v_total = static_cast<uint32_t>(mesh.delta_z.size());
        const uint32_t i_total = static_cast<uint32_t>(mesh.indices.size());

        *out_vertex_count = v_total;
        *out_index_count = i_total;

        if ((out_positions_xyz3 != nullptr || out_delta_z != nullptr) &&
            vertex_capacity > 0 && v_total > 0) {
            const uint32_t copy_v = (std::min)(vertex_capacity, v_total);
            if (out_positions_xyz3 != nullptr) {
                std::memcpy(
                    out_positions_xyz3,
                    mesh.positions_xyz.data(),
                    static_cast<size_t>(copy_v) * 3u * sizeof(float));
            }
            if (out_delta_z != nullptr) {
                std::memcpy(
                    out_delta_z,
                    mesh.delta_z.data(),
                    static_cast<size_t>(copy_v) * sizeof(float));
            }
            *out_vertex_count = copy_v;
        }

        if (out_indices != nullptr && index_capacity > 0 && i_total > 0) {
            const uint32_t copy_i = (std::min)(index_capacity, i_total);
            std::memcpy(
                out_indices,
                mesh.indices.data(),
                static_cast<size_t>(copy_i) * sizeof(uint32_t));
            *out_index_count = copy_i;
        }

        return SetLastError(GEO_STATUS_OK, "读取 3D 热力网格缓冲成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取热力图缓冲异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取热力图缓冲异常: ") + ex.what());
    }
}

GEO_C_API GeoDxfExportParams geo_default_dxf_export_params(void) {
    GeoDxfExportParams p{};
    p.export_tin_3dface = true;
    p.export_contours = true;
    p.contour_interval_m = 1.0;
    p.contour_major_every = 5;
    p.export_grid_earthwork = true;
    p.export_grid_annotations = true;
    p.export_section_earthwork = true;
    p.export_grading_surface = true;
    p.export_cad_vectors = true;
    p.text_height_m = 0.0;
    return p;
}

GEO_C_API GeoStatus geo_project_export_dxf(
    GeoProjectHandle handle,
    const char* utf8_file_path,
    int32_t base_tin_slot,
    const GeoDxfExportParams* params,
    const GeoDxfCadEntityDesc* cad_entities,
    uint32_t cad_entity_count,
    const double* cad_points_xyz3,
    uint32_t total_cad_points,
    GeoDxfExportSummary* out_summary) {
    if (handle == nullptr || utf8_file_path == nullptr || utf8_file_path[0] == '\0') {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄或 DXF 导出文件路径为空",
            true,
            __func__);
    }
    try {
        const GeoDxfExportParams eff =
            (params != nullptr) ? *params : geo_default_dxf_export_params();

        DxfExportOptions opts;
        opts.export_tin_3dface = eff.export_tin_3dface;
        opts.export_contours = eff.export_contours;
        opts.contour_interval_m = eff.contour_interval_m;
        opts.contour_major_every = eff.contour_major_every;
        opts.export_grid_earthwork = eff.export_grid_earthwork;
        opts.export_grid_annotations = eff.export_grid_annotations;
        opts.export_section_earthwork = eff.export_section_earthwork;
        opts.export_grading_surface = eff.export_grading_surface;
        opts.export_cad_vectors = eff.export_cad_vectors;
        opts.text_height_m = eff.text_height_m;

        std::vector<DxfCadEntityInput> unpacked_cad;
        if (cad_entities != nullptr && cad_entity_count > 0 &&
            cad_points_xyz3 != nullptr && total_cad_points > 0) {
            unpacked_cad.reserve(cad_entity_count);
            for (uint32_t i = 0; i < cad_entity_count; ++i) {
                const GeoDxfCadEntityDesc& desc = cad_entities[i];
                if (desc.point_count == 0) continue;
                if (desc.point_offset > total_cad_points ||
                    desc.point_count > total_cad_points - desc.point_offset) {
                    return SetLastError(
                        GEO_STATUS_INVALID_ARGUMENT,
                        "DXF 导出参数非法：CAD 矢量顶点偏移超出坐标池边界",
                        true,
                        __func__);
                }

                DxfCadEntityInput ent;
                ent.kind = desc.kind;
                ent.closed = desc.closed;
                if (desc.utf8_name != nullptr) {
                    ent.name = desc.utf8_name;
                }
                ent.local_points.reserve(desc.point_count);
                for (uint32_t k = 0; k < desc.point_count; ++k) {
                    const size_t base = static_cast<size_t>(desc.point_offset + k) * 3u;
                    ent.local_points.emplace_back(
                        cad_points_xyz3[base + 0],
                        cad_points_xyz3[base + 1],
                        cad_points_xyz3[base + 2]);
                }
                unpacked_cad.push_back(std::move(ent));
            }
        }

        DxfExportStats stats;
        const std::filesystem::path fs_path = Utf8ToFilesystemPath(utf8_file_path);

        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const TiledTinSurface* base_tin_ptr = nullptr;
            if (base_tin_slot >= 0) {
                const SurfaceSlotData* sd = handle->FindSlot(base_tin_slot);
                if (sd != nullptr && sd->tin.IsValid()) {
                    base_tin_ptr = &sd->tin;
                }
            }

            const TiledTinSurface* grading_tin_ptr = nullptr;
            const SurfaceSlotData* gr_sd = handle->FindSlot(GEO_SURFACE_GRADING_DESIGN_ONLY);
            if (gr_sd != nullptr && gr_sd->tin.IsValid()) {
                grading_tin_ptr = &gr_sd->tin;
            }

            const GridEarthworkReport* grid_ptr =
                !handle->last_grid_earthwork_report.cells.empty()
                    ? &handle->last_grid_earthwork_report
                    : nullptr;
            const SectionEarthworkReport* section_ptr =
                !handle->last_section_earthwork_report.stations.empty()
                    ? &handle->last_section_earthwork_report
                    : nullptr;

            DxfExporter exporter;
            const OperationResult res = exporter.ExportLayeredDrawing(
                fs_path,
                handle->master_rtc,
                base_tin_ptr,
                grading_tin_ptr,
                grid_ptr,
                section_ptr,
                unpacked_cad,
                opts,
                stats);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        if (out_summary != nullptr) {
            out_summary->total_entities_written = stats.total_entities_written;
            out_summary->tin_faces_written = stats.tin_faces_written;
            out_summary->contour_segments_written = stats.contour_segments_written;
            out_summary->grid_cells_written = stats.grid_cells_written;
            out_summary->section_sheets_written = stats.section_sheets_written;
            out_summary->cad_entities_written = stats.cad_entities_written;
            out_summary->bytes_written = stats.bytes_written;
            out_summary->elapsed_seconds = stats.elapsed_seconds;
        }

        return SetLastError(GEO_STATUS_OK, "AutoCAD 分层 DXF 图纸导出成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "DXF 导出失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "DXF 导出失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("DXF 导出异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("DXF 导出异常: ") + ex.what());
    }
}

// ==============================================================================
// 二、第四阶段：AutoCAD ASCII DXF 双向无损导入引擎 C ABI
// ==============================================================================

GEO_C_API GeoDxfImportParams geo_default_dxf_import_params(void) {
    GeoDxfImportParams p{};
    p.arc_tessellate_step_m = 1.0;
    p.import_points = true;
    p.import_polylines = true;
    p.utf8_layer_filter = nullptr;
    p.max_entities = 50000;
    return p;
}

GEO_C_API GeoStatus geo_project_import_dxf(
    GeoProjectHandle handle,
    const char* utf8_file_path,
    const GeoDxfImportParams* params,
    GeoDxfImportSummary* out_summary) {
    if (handle == nullptr || utf8_file_path == nullptr || utf8_file_path[0] == '\0' ||
        out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：工程句柄、DXF 导入路径或摘要输出指针为空",
            true,
            __func__);
    }
    try {
        const GeoDxfImportParams eff =
            (params != nullptr) ? *params : geo_default_dxf_import_params();

        DxfImportOptions opts;
        opts.arc_tessellate_step_m = eff.arc_tessellate_step_m;
        opts.import_points = eff.import_points;
        opts.import_polylines = eff.import_polylines;
        opts.max_entities = eff.max_entities;
        if (eff.utf8_layer_filter != nullptr && eff.utf8_layer_filter[0] != '\0') {
            opts.layer_filter = eff.utf8_layer_filter;
        }

        RtcTransform working_rtc;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            working_rtc = handle->master_rtc;
        }

        DxfImportReport report;
        DxfImporter importer;
        const std::filesystem::path fs_path = Utf8ToFilesystemPath(utf8_file_path);
        const OperationResult res = importer.ImportFile(fs_path, working_rtc, opts, report);
        if (!res.IsOk()) {
            return SetLastErrorFromResult(res, __func__);
        }

        // 在短时写锁下完成主 RTC 坐标原点同步与防竞态平移对齐，并展平至缓存池
        DxfImportFlatCache flat_cache;
        flat_cache.entities.reserve(report.entities.size());
        size_t est_verts = 0;
        for (const auto& e : report.entities) est_verts += e.vertices.size();
        flat_cache.vertices.reserve(est_verts);

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            Vec3d extra_shift{0.0, 0.0, 0.0};
            if (!handle->master_rtc.initialized) {
                handle->master_rtc = working_rtc;
                GEO_LOG_INFO(
                    "已由 DXF 红线图纸锁定工程全局主 RTC 原点: E=%.1f, N=%.1f, H=%.1f",
                    handle->master_rtc.origin.x,
                    handle->master_rtc.origin.y,
                    handle->master_rtc.origin.z);
            } else {
                extra_shift = working_rtc.origin - handle->master_rtc.origin;
                report.rtc_transform = handle->master_rtc;
                report.local_bounds.min_pt = report.local_bounds.min_pt + extra_shift;
                report.local_bounds.max_pt = report.local_bounds.max_pt + extra_shift;
            }

            uint32_t running_v_off = 0;
            for (const DxfImportedEntity& src : report.entities) {
                GeoDxfImportedEntityInfo info{};
                info.kind = src.kind;
                info.closed = src.closed;
                info.constant_local_z = src.constant_local_z + extra_shift.z;
                info.vertex_offset = running_v_off;
                info.vertex_count = static_cast<uint32_t>(src.vertices.size());
                CopyUtf8SafeToFixedBuffer(info.layer_name, sizeof(info.layer_name), src.layer_name);
                CopyUtf8SafeToFixedBuffer(
                    info.display_name, sizeof(info.display_name), src.display_name);

                for (const DxfImportedVertex& v : src.vertices) {
                    flat_cache.vertices.push_back({
                        v.x + extra_shift.x,
                        v.y + extra_shift.y,
                        v.z + extra_shift.z,
                        v.bulge
                    });
                }
                running_v_off += info.vertex_count;
                flat_cache.entities.push_back(info);
            }

            handle->last_dxf_import_cache = std::move(flat_cache);
        }

        out_summary->file_bytes = report.file_bytes;
        out_summary->total_entities = static_cast<uint32_t>(report.entities.size());
        out_summary->total_vertices = static_cast<uint32_t>(est_verts);
        out_summary->point_count = report.point_count;
        out_summary->pline_count = report.pline_count;
        out_summary->poly3d_count = report.poly3d_count;
        out_summary->skipped_entities = report.skipped_entities;
        out_summary->truncated_by_limit = report.truncated_by_limit;
        out_summary->rtc_origin[0] = report.rtc_transform.origin.x;
        out_summary->rtc_origin[1] = report.rtc_transform.origin.y;
        out_summary->rtc_origin[2] = report.rtc_transform.origin.z;
        out_summary->local_min[0] = report.local_bounds.min_pt.x;
        out_summary->local_min[1] = report.local_bounds.min_pt.y;
        out_summary->local_min[2] = report.local_bounds.min_pt.z;
        out_summary->local_max[0] = report.local_bounds.max_pt.x;
        out_summary->local_max[1] = report.local_bounds.max_pt.y;
        out_summary->local_max[2] = report.local_bounds.max_pt.z;
        out_summary->elapsed_seconds = report.elapsed_seconds;

        return SetLastError(GEO_STATUS_OK, "AutoCAD DXF 矢量导入成功");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "DXF 导入失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "DXF 导入失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("DXF 导入异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("DXF 导入异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_dxf_import_entities(
    GeoProjectHandle handle,
    GeoDxfImportedEntityInfo* out_entities,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出计数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& ents = handle->last_dxf_import_cache.entities;
        const uint32_t total = static_cast<uint32_t>(ents.size());
        *out_count = total;
        if (out_entities == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回 DXF 导入实体总数");
        }
        const uint32_t copy_n = (std::min)(capacity, total);
        std::memcpy(
            out_entities,
            ents.data(),
            static_cast<size_t>(copy_n) * sizeof(GeoDxfImportedEntityInfo));
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取 DXF 导入实体列表成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取 DXF 实体列表异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取 DXF 实体列表异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_dxf_import_vertices(
    GeoProjectHandle handle,
    GeoDxfImportedVertexC* out_vertices,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出顶点数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& verts = handle->last_dxf_import_cache.vertices;
        const uint32_t total = static_cast<uint32_t>(verts.size());
        *out_count = total;
        if (out_vertices == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回 DXF 导入顶点池总数");
        }
        const uint32_t copy_n = (std::min)(capacity, total);
        std::memcpy(
            out_vertices,
            verts.data(),
            static_cast<size_t>(copy_n) * sizeof(GeoDxfImportedVertexC));
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取 DXF 导入顶点池成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取 DXF 顶点池异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取 DXF 顶点池异常: ") + ex.what());
    }
}

// ==============================================================================
// 三、第四阶段：多地层土石方分层剥离计量与工程造价核算 C ABI
// ==============================================================================

GEO_C_API GeoStrataEarthworkParams geo_default_strata_earthwork_params(void) {
    GeoStrataEarthworkParams p{};
    p.grid_step_m = 1.0;
    p.use_uniform_design_elevation = false;
    p.design_elevation_local_z = 0.0;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_compute_strata_earthwork(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoStratumLayerInput* layers,
    uint32_t layer_count,
    const GeoStrataEarthworkParams* params,
    GeoStrataEarthworkSummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：句柄或多地层算量摘要指针为空",
            true,
            __func__);
    }
    if (layers == nullptr || layer_count == 0) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：至少需要配置 1 个岩土分层规格",
            true,
            __func__);
    }
    try {
        const GeoStrataEarthworkParams eff =
            (params != nullptr) ? *params : geo_default_strata_earthwork_params();

        if (!eff.use_uniform_design_elevation && period1_slot == period2_slot) {
            return SetLastError(
                GEO_STATUS_INVALID_ARGUMENT,
                "两期对比模式下，原地面期数与设计/收方期数不能选择同一槽位",
                true,
                __func__);
        }

        StrataEarthworkOptions opts;
        opts.grid_step_m = eff.grid_step_m;
        opts.use_uniform_design_elevation = eff.use_uniform_design_elevation;
        opts.design_elevation_local_z = eff.design_elevation_local_z;
        opts.thread_count = eff.thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        StrataEarthworkReport report;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* slot1 = handle->FindSlot(period1_slot);
            if (slot1 == nullptr || !slot1->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET, "基准原地面期数尚未构建有效三角网", true, __func__);
            }
            const TiledTinSurface* tin2_ptr = nullptr;
            if (!eff.use_uniform_design_elevation) {
                const SurfaceSlotData* slot2 = handle->FindSlot(period2_slot);
                if (slot2 == nullptr || !slot2->tin.IsValid()) {
                    return SetLastError(
                        GEO_STATUS_EMPTY_DATASET, "对比期设计/收方面尚未构建有效三角网", true, __func__);
                }
                tin2_ptr = &slot2->tin;
            }

            opts.layers.reserve(layer_count);
            for (uint32_t i = 0; i < layer_count; ++i) {
                const GeoStratumLayerInput& li = layers[i];
                StratumLayerSpec spec;
                spec.name = (li.utf8_name != nullptr && li.utf8_name[0] != '\0')
                                ? std::string(li.utf8_name)
                                : ("岩土第 " + std::to_string(i + 1) + " 层");
                spec.thickness_m = li.thickness_m;
                spec.unit_price_cny = li.unit_price_cny;

                if (li.bottom_tin_slot >= 0) {
                    const SurfaceSlotData* bot_sd = handle->FindSlot(li.bottom_tin_slot);
                    if (bot_sd == nullptr || !bot_sd->tin.IsValid()) {
                        return SetLastError(
                            GEO_STATUS_EMPTY_DATASET,
                            "岩土分层 [" + spec.name + "] 绑定的地质底界面槽位 #" +
                                std::to_string(li.bottom_tin_slot) + " 无有效三角网",
                            true,
                            __func__);
                    }
                    spec.bottom_tin = &bot_sd->tin;
                }
                opts.layers.push_back(std::move(spec));
            }

            StrataEarthworkCalculator calc;
            const OperationResult res = calc.Compute(slot1->tin, tin2_ptr, opts, report);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->total_cut_volume_m3 = report.total_cut_volume_m3;
        out_summary->total_fill_volume_m3 = report.total_fill_volume_m3;
        out_summary->total_net_volume_m3 = report.total_net_volume_m3;
        out_summary->total_overlap_area_m2 = report.total_overlap_area_m2;
        out_summary->total_estimated_cost_cny = report.total_estimated_cost_cny;
        out_summary->effective_grid_step_m = report.effective_grid_step_m;
        out_summary->sampled_cells = report.sampled_cells;
        out_summary->layer_count = static_cast<uint32_t>(report.layers.size());
        out_summary->elapsed_seconds = report.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_strata_report = std::move(report);
        }

        return SetLastError(GEO_STATUS_OK, "多地层土石方分层剥离计量完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "多地层土石方算量失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "多地层土石方算量失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("多地层土石方算量异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("多地层土石方算量异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_strata_layers(
    GeoProjectHandle handle,
    GeoStratumLayerSummary* out_layers,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出层数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& layers = handle->last_strata_report.layers;
        const uint32_t total = static_cast<uint32_t>(layers.size());
        *out_count = total;
        if (out_layers == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回多地层计量分层总数");
        }

        const uint32_t copy_n = (std::min)(capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const StratumLayerResult& src = layers[i];
            GeoStratumLayerSummary& dst = out_layers[i];
            dst.layer_index = src.layer_index;
            CopyUtf8SafeToFixedBuffer(dst.name, sizeof(dst.name), src.name);
            dst.cut_volume_m3 = src.cut_volume_m3;
            dst.cut_area_m2 = src.cut_area_m2;
            dst.avg_cut_thickness_m = src.avg_cut_thickness_m;
            dst.max_cut_thickness_m = src.max_cut_thickness_m;
            dst.volume_ratio_pct = src.volume_ratio_pct;
            dst.unit_price_cny = src.unit_price_cny;
            dst.estimated_cost_cny = src.estimated_cost_cny;
        }
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取多地层土石方计量明细成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取多地层明细异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取多地层明细异常: ") + ex.what());
    }
}

// ==============================================================================
// 四、第四阶段：场地水文排水分析、落水径流追踪与三维贴地表面积精密量测 C ABI
// ==============================================================================

GEO_C_API GeoHydrologyParams geo_default_hydrology_params(void) {
    GeoHydrologyParams p{};
    p.grid_step_m = 0.0;
    p.max_grid_cells = 90000;
    p.min_pond_depth_m = 0.05;
    p.min_pond_area_m2 = 2.0;
    p.max_flow_arrows = 3500;
    p.thread_count = 0;
    return p;
}

GEO_C_API GeoStatus geo_project_analyze_hydrology(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoHydrologyParams* params,
    GeoHydrologySummary* out_summary) {
    if (handle == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或水文摘要指针为空", true, __func__);
    }
    try {
        const GeoHydrologyParams eff =
            (params != nullptr) ? *params : geo_default_hydrology_params();

        HydrologyAnalysisOptions opts;
        opts.grid_step_m = eff.grid_step_m;
        opts.max_grid_cells = eff.max_grid_cells;
        opts.min_pond_depth_m = eff.min_pond_depth_m;
        opts.min_pond_area_m2 = eff.min_pond_area_m2;
        opts.max_flow_arrows = eff.max_flow_arrows;
        opts.thread_count = eff.thread_count;
        if (roi_xyz_array != nullptr && roi_point_count >= 3) {
            opts.roi_polygon = UnpackVec3Array(roi_xyz_array, roi_point_count);
        }

        HydrologyAnalysisReport report;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* sd = handle->FindSlot(terrain_slot);
            if (sd == nullptr || !sd->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET, "选定的分析期数尚未构建有效三角网", true, __func__);
            }
            HydrologyAnalyzer analyzer;
            const OperationResult res = analyzer.AnalyzeSurface(sd->tin, opts, report);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->grid_cols = report.grid_cols;
        out_summary->grid_rows = report.grid_rows;
        out_summary->effective_grid_step_m = report.effective_grid_step_m;
        out_summary->valid_cell_count = report.valid_cell_count;
        out_summary->ponding_basin_count = report.ponding_basin_count;
        out_summary->flow_arrow_count = static_cast<uint32_t>(report.flow_arrows.size());
        out_summary->pond_outline_segment_count = static_cast<uint32_t>(report.pond_outlines.size());
        out_summary->total_ponding_area_m2 = report.total_ponding_area_m2;
        out_summary->total_ponding_volume_m3 = report.total_ponding_volume_m3;
        out_summary->max_ponding_depth_m = report.max_ponding_depth_m;
        out_summary->mean_slope_pct = report.mean_slope_pct;
        out_summary->flat_area_ratio_pct = report.flat_area_ratio_pct;
        out_summary->elapsed_seconds = report.elapsed_seconds;

        {
            std::unique_lock<std::shared_mutex> write_lock(handle->rw_mutex);
            handle->last_hydrology_report = std::move(report);
        }

        return SetLastError(GEO_STATUS_OK, "场地水文坡面流向与低洼积水分析完成");
    } catch (const std::bad_alloc&) {
        GEO_REPORT_DETAILED_ERROR("C_API", "水文分析失败：内存分配不足");
        return SetLastError(GEO_STATUS_OUT_OF_MEMORY, "水文分析失败：内存分配不足");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("水文分析异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("水文分析异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_hydrology_ponds(
    GeoProjectHandle handle,
    GeoPondingBasinSummary* out_ponds,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出积水坑计数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& ponds = handle->last_hydrology_report.ponds;
        const uint32_t total = static_cast<uint32_t>(ponds.size());
        *out_count = total;
        if (out_ponds == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回积水盆地总数");
        }
        const uint32_t copy_n = (std::min)(capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const PondingBasinInfo& src = ponds[i];
            GeoPondingBasinSummary& dst = out_ponds[i];
            dst.basin_id = src.basin_id;
            dst.lowest_local_pos[0] = src.lowest_local_pt.x;
            dst.lowest_local_pos[1] = src.lowest_local_pt.y;
            dst.lowest_local_pos[2] = src.lowest_local_pt.z;
            dst.centroid_local_pos[0] = src.centroid_local_pt.x;
            dst.centroid_local_pos[1] = src.centroid_local_pt.y;
            dst.centroid_local_pos[2] = src.centroid_local_pt.z;
            dst.spill_elevation_local_z = src.spill_elevation_local_z;
            dst.max_depth_m = src.max_depth_m;
            dst.avg_depth_m = src.avg_depth_m;
            dst.area_m2 = src.area_m2;
            dst.storage_volume_m3 = src.storage_volume_m3;
            dst.cell_count = src.cell_count;
        }
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取积水盆地明细成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取积水盆地异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取积水盆地异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_hydrology_flow_arrows(
    GeoProjectHandle handle,
    GeoFlowArrowSegment* out_arrows,
    uint32_t capacity,
    uint32_t* out_count) {
    if (handle == nullptr || out_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出箭头数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& arrows = handle->last_hydrology_report.flow_arrows;
        const uint32_t total = static_cast<uint32_t>(arrows.size());
        *out_count = total;
        if (out_arrows == nullptr || capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回流向箭头总数");
        }
        const uint32_t copy_n = (std::min)(capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const FlowDirectionArrow& src = arrows[i];
            GeoFlowArrowSegment& dst = out_arrows[i];
            dst.start_xyz[0] = src.start_pt.x;
            dst.start_xyz[1] = src.start_pt.y;
            dst.start_xyz[2] = src.start_pt.z;
            dst.end_xyz[0] = src.end_pt.x;
            dst.end_xyz[1] = src.end_pt.y;
            dst.end_xyz[2] = src.end_pt.z;
            dst.slope_pct = src.slope_pct;
            dst.flow_accum_cells = src.flow_accum_cells;
        }
        *out_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取坡面流向箭头场成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取流向箭头异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取流向箭头异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_get_last_hydrology_pond_outlines(
    GeoProjectHandle handle,
    double* out_xyz6_flat,
    uint32_t segment_capacity,
    uint32_t* out_segment_count) {
    if (handle == nullptr || out_segment_count == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄或输出线段数指针为空", true, __func__);
    }
    try {
        std::shared_lock<std::shared_mutex> lock(handle->rw_mutex);
        const auto& segs = handle->last_hydrology_report.pond_outlines;
        const uint32_t total = static_cast<uint32_t>(segs.size());
        *out_segment_count = total;
        if (out_xyz6_flat == nullptr || segment_capacity == 0 || total == 0) {
            return SetLastError(GEO_STATUS_OK, "已返回积水岸线总段数");
        }
        const uint32_t copy_n = (std::min)(segment_capacity, total);
        for (uint32_t i = 0; i < copy_n; ++i) {
            const size_t base = static_cast<size_t>(i) * 6u;
            out_xyz6_flat[base + 0] = segs[i].start_pt.x;
            out_xyz6_flat[base + 1] = segs[i].start_pt.y;
            out_xyz6_flat[base + 2] = segs[i].start_pt.z;
            out_xyz6_flat[base + 3] = segs[i].end_pt.x;
            out_xyz6_flat[base + 4] = segs[i].end_pt.y;
            out_xyz6_flat[base + 5] = segs[i].end_pt.z;
        }
        *out_segment_count = copy_n;
        return SetLastError(GEO_STATUS_OK, "读取积水坑水岸轮廓成功");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("读取积水轮廓异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("读取积水轮廓异常: ") + ex.what());
    }
}

GEO_C_API GeoWaterDropParams geo_default_water_drop_params(void) {
    GeoWaterDropParams p{};
    p.step_length_m = 0.5;
    p.max_steps = 2000;
    p.min_slope_ratio = 1e-4;
    return p;
}

GEO_C_API GeoStatus geo_project_trace_water_drop(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double start_local_xyz[3],
    const GeoWaterDropParams* params,
    double* out_path_xyz3,
    uint32_t point_capacity,
    GeoWaterDropSummary* out_summary) {
    if (handle == nullptr || start_local_xyz == nullptr || out_summary == nullptr) {
        return SetLastError(GEO_STATUS_INVALID_ARGUMENT, "参数非法：句柄、落水起点或摘要指针为空", true, __func__);
    }
    try {
        const GeoWaterDropParams eff =
            (params != nullptr) ? *params : geo_default_water_drop_params();

        WaterDropOptions opts;
        opts.start_local_pt = {start_local_xyz[0], start_local_xyz[1], start_local_xyz[2]};
        opts.step_length_m = eff.step_length_m;
        opts.max_steps = eff.max_steps;
        opts.min_slope_ratio = eff.min_slope_ratio;

        WaterDropTraceResult trace;
        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* sd = handle->FindSlot(terrain_slot);
            if (sd == nullptr || !sd->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET, "选定期数尚未构建有效三角网，无法追踪落水径流", true, __func__);
            }
            HydrologyAnalyzer analyzer;
            const OperationResult res = analyzer.TraceWaterDrop(sd->tin, opts, trace);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        const uint32_t total_pts = static_cast<uint32_t>(trace.path_points.size());
        uint32_t copied_pts = total_pts;
        if (out_path_xyz3 != nullptr && point_capacity > 0 && total_pts > 0) {
            copied_pts = (std::min)(point_capacity, total_pts);
            for (uint32_t i = 0; i < copied_pts; ++i) {
                const size_t base = static_cast<size_t>(i) * 3u;
                out_path_xyz3[base + 0] = trace.path_points[i].x;
                out_path_xyz3[base + 1] = trace.path_points[i].y;
                out_path_xyz3[base + 2] = trace.path_points[i].z;
            }
        }

        out_summary->point_count = copied_pts;
        out_summary->total_length_2d_m = trace.total_length_2d_m;
        out_summary->total_length_3d_m = trace.total_length_3d_m;
        out_summary->total_drop_m = trace.total_drop_m;
        out_summary->avg_slope_pct = trace.avg_slope_pct;
        out_summary->max_slope_pct = trace.max_slope_pct;
        out_summary->terminated_at_sink = trace.terminated_at_sink;
        out_summary->terminated_at_boundary = trace.terminated_at_boundary;
        out_summary->elapsed_seconds = trace.elapsed_seconds;

        return SetLastError(GEO_STATUS_OK, "落水点三维径流轨迹追踪完成");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("落水径流追踪异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("落水径流追踪异常: ") + ex.what());
    }
}

GEO_C_API GeoStatus geo_project_measure_polygon_surface(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double* polygon_xyz_array,
    uint32_t polygon_point_count,
    GeoSurfaceMeasureSummary* out_summary) {
    if (handle == nullptr || polygon_xyz_array == nullptr || polygon_point_count < 3 ||
        out_summary == nullptr) {
        return SetLastError(
            GEO_STATUS_INVALID_ARGUMENT,
            "参数非法：三维贴地表面积量测需要至少 3 个闭合多边形顶点",
            true,
            __func__);
    }
    try {
        const std::vector<Vec3d> poly = UnpackVec3Array(polygon_xyz_array, polygon_point_count);
        SurfaceMeasurementReport rep;

        {
            std::shared_lock<std::shared_mutex> read_lock(handle->rw_mutex);
            const SurfaceSlotData* sd = handle->FindSlot(terrain_slot);
            if (sd == nullptr || !sd->tin.IsValid()) {
                return SetLastError(
                    GEO_STATUS_EMPTY_DATASET, "选定期数尚未构建有效三角网，无法量测表面积", true, __func__);
            }
            const double rtc_z = sd->rtc_transform.initialized
                                     ? sd->rtc_transform.origin.z
                                     : handle->master_rtc.origin.z;
            TerrainSpatialMeasurer measurer;
            const OperationResult res = measurer.MeasurePolygonSurface(sd->tin, rtc_z, poly, rep);
            if (!res.IsOk()) {
                return SetLastErrorFromResult(res, __func__);
            }
        }

        out_summary->area_2d_m2 = rep.area_2d_m2;
        out_summary->surface_area_3d_m2 = rep.surface_area_3d_m2;
        out_summary->perimeter_2d_m = rep.perimeter_2d_m;
        out_summary->perimeter_3d_m = rep.perimeter_3d_m;
        out_summary->min_global_z_m = rep.min_global_z_m;
        out_summary->max_global_z_m = rep.max_global_z_m;
        out_summary->mean_global_z_m = rep.mean_global_z_m;
        out_summary->mean_slope_deg = rep.mean_slope_deg;
        out_summary->max_slope_deg = rep.max_slope_deg;
        out_summary->covered_triangles = rep.covered_triangles;
        out_summary->elapsed_seconds = rep.elapsed_seconds;

        return SetLastError(GEO_STATUS_OK, "三维贴地表面积精密量测完成");
    } catch (const std::exception& ex) {
        GEO_REPORT_DETAILED_ERROR("C_API", std::string("三维表面积量测异常: ") + ex.what());
        return SetLastError(GEO_STATUS_INTERNAL_ERROR, std::string("三维表面积量测异常: ") + ex.what());
    }
}

}  // extern "C"

