#ifndef GEO_KERNEL_C_API_H_
#define GEO_KERNEL_C_API_H_

/**
 * @file geo_kernel_c_api.h
 * @brief 空间几何内核跨语言扁平 C ABI 接口契约 (Flat C ABI)
 *
 * 版本：2.8.0（第四阶段：新增 AutoCAD DXF 双向导入、多地层土石方剥离计量、场地水文排水分析/落水径流追踪与三维贴地表面积精密量测）
 *
 * 兼容性与安全性设计规范：
 *   1. 【100% 向下兼容】：完整保留 v2.7.0 及更早版本的全部枚举、结构体字段顺序与导出符号；
 *   2. 【零悬垂指针定长文本字段】：所有两段式返回的摘要记录（如导入的 DXF 图层名、岩土分层名称）
 *      均采用固定长度 UTF-8 字符数组（`char[128]` / `char[160]`），跨 Rust/C#/Python FFI 边界
 *      零生命周期管理风险；
 *   3. 【两段式安全缓冲区探测协议】：所有变长结果（DXF 导入实体与顶点池、多地层明细、水文积水坑、
 *      坡面流向箭头、积水岸线、落水径流轨迹）均支持先探长度再拷贝，彻底杜绝内存越界。
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#if defined(GEO_KERNEL_STATIC)
    #define GEO_C_API
#elif defined(_WIN32) || defined(__CYGWIN__)
    #if defined(GEO_KERNEL_EXPORTS)
        #define GEO_C_API __declspec(dllexport)
    #else
        #define GEO_C_API __declspec(dllimport)
    #endif
#else
    #if __GNUC__ >= 4
        #define GEO_C_API __attribute__((visibility("default")))
    #else
        #define GEO_C_API
    #endif
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct GeoProjectOpaque* GeoProjectHandle;

typedef enum GeoStatus {
    GEO_STATUS_OK = 0,
    GEO_STATUS_INVALID_ARGUMENT = 1,
    GEO_STATUS_FILE_NOT_FOUND = 2,
    GEO_STATUS_FILE_OPEN_FAILED = 3,
    GEO_STATUS_EMPTY_DATASET = 4,
    GEO_STATUS_PARSE_FORMAT_ERROR = 5,
    GEO_STATUS_OUT_OF_MEMORY = 6,
    GEO_STATUS_TOPOLOGY_DEGENERACY = 7,
    GEO_STATUS_CANCELLED = 8,
    GEO_STATUS_TILE_NOT_FOUND = 9,
    GEO_STATUS_INTERNAL_ERROR = 99
} GeoStatus;

typedef enum GeoLogLevel {
    GEO_LOG_LEVEL_DEBUG = 0,
    GEO_LOG_LEVEL_INFO = 1,
    GEO_LOG_LEVEL_WARN = 2,
    GEO_LOG_LEVEL_ERROR = 3
} GeoLogLevel;

typedef enum GeoCoordOrder {
    GEO_COORD_SURVEYING_YXZ = 0,
    GEO_COORD_CARTESIAN_XYZ = 1
} GeoCoordOrder;

typedef enum GeoSurfaceSlot {
    GEO_SURFACE_PERIOD_1_ORIGINAL = 0,
    GEO_SURFACE_PERIOD_2_TARGET = 1,
    GEO_SURFACE_GRADING_DESIGN_ONLY = 2,
    GEO_SURFACE_GRADING_MERGED_TERRAIN = 3,
    GEO_SURFACE_USER_PERIOD_START = 10
} GeoSurfaceSlot;

typedef bool (*GeoProgressCallback)(double progress, uint64_t processed_items, void* user_data);

typedef void (*GeoLogCallback)(
    int32_t level,
    const char* module_name,
    const char* source_location,
    const char* message,
    void* user_data);

typedef struct GeoDatLoadParams {
    int32_t coord_order;
    uint32_t thread_count;
    bool enable_elevation_filter;
    double min_valid_elevation;
    double max_valid_elevation;
    bool filter_zero_coordinates;
} GeoDatLoadParams;

typedef struct GeoDatSummary {
    uint64_t file_bytes;
    uint64_t total_lines_scanned;
    uint64_t valid_points;
    uint64_t skipped_lines;
    uint64_t malformed_lines;
    uint64_t filtered_outliers;
    double elapsed_seconds;
    double throughput_mpts_per_sec;
    double rtc_origin[3];
    double global_min[3];
    double global_max[3];
    double local_min[3];
    double local_max[3];
} GeoDatSummary;

typedef struct GeoOctreeParams {
    uint32_t max_depth;
    uint32_t max_points_per_leaf;
    uint32_t max_lod_points_per_node;
    uint32_t thread_count;
} GeoOctreeParams;

typedef struct GeoOctreeSummary {
    uint64_t total_points;
    uint32_t total_nodes;
    uint32_t leaf_nodes;
    uint32_t max_reached_depth;
    double elapsed_seconds;
} GeoOctreeSummary;

typedef struct GeoTinParams {
    double decimation_grid_size;
    double tile_size;
    double max_edge_length;
} GeoTinParams;

typedef struct GeoTinSummary {
    uint64_t input_points;
    uint64_t deduplicated_points;
    uint64_t decimated_points;
    uint64_t tin_vertices;
    uint64_t tin_triangles;
    uint32_t total_tiles;
    double elapsed_seconds;
} GeoTinSummary;

typedef struct GeoSjwImportSummary {
    uint64_t file_bytes;
    uint64_t raw_triangles_read;
    uint64_t valid_triangles;
    uint64_t skipped_degenerate_triangles;
    uint64_t unique_vertices;
    uint32_t total_tiles;
    double elapsed_seconds;
    double rtc_origin[3];
    double global_min[3];
    double global_max[3];
    double local_min[3];
    double local_max[3];
} GeoSjwImportSummary;

typedef struct GeoSjwExportSummary {
    uint64_t exported_triangles;
    uint64_t exported_vertices;
    uint64_t bytes_written;
    double elapsed_seconds;
} GeoSjwExportSummary;

typedef struct GeoCameraQuery {
    double camera_local_pos[3];
    double frustum_planes[6][4];
    double viewport_height_px;
    double fov_y_radians;
    double sse_threshold_px;
    uint64_t max_point_budget;
    bool enable_frustum_culling;
} GeoCameraQuery;

typedef struct GeoRayHitResult {
    bool hit;
    uint32_t triangle_id;
    uint32_t nearest_vertex_id;
    int32_t nearest_edge_slot;
    double distance;
    double hit_local_pos[3];
} GeoRayHitResult;

typedef struct GeoEarthworkSummary {
    double cut_volume_m3;
    double fill_volume_m3;
    double net_volume_m3;
    double total_overlap_area_m2;
    double cut_area_m2;
    double fill_area_m2;
    double zero_area_m2;
    double max_cut_depth_m;
    double max_fill_height_m;
    uint64_t intersected_prisms;
    double elapsed_seconds;
} GeoEarthworkSummary;

// ------------------------------------------------------------------------------
// 第二阶段：方格网法、横断面法与土方平衡标高试算 C ABI 数据契约
// ------------------------------------------------------------------------------

typedef struct GeoGridEarthworkParams {
    double cell_size;
    double rotation_deg;
    bool use_custom_origin;
    double origin_local_x;
    double origin_local_y;
    bool use_uniform_design_elevation;
    double design_elevation_local_z;
    uint32_t thread_count;
} GeoGridEarthworkParams;

typedef struct GeoGridCellDetail {
    int32_t col;
    int32_t row;
    double center_local_x;
    double center_local_y;
    double corner_x[4];
    double corner_y[4];
    double orig_z[4];
    double design_z[4];
    double delta_z[4];
    uint8_t valid_corner_mask;
    bool is_partial_cell;
    double cut_volume_m3;
    double fill_volume_m3;
    double cut_area_m2;
    double fill_area_m2;
} GeoGridCellDetail;

typedef struct GeoGridEarthworkSummary {
    double cut_volume_m3;
    double fill_volume_m3;
    double net_volume_m3;
    double total_area_m2;
    double cut_area_m2;
    double fill_area_m2;
    double zero_area_m2;
    double max_cut_depth_m;
    double max_fill_height_m;
    double cell_size;
    double rotation_deg;
    double origin_local_x;
    double origin_local_y;
    uint32_t grid_cols;
    uint32_t grid_rows;
    uint32_t valid_cell_count;
    uint32_t full_cell_count;
    uint32_t partial_cell_count;
    uint32_t zero_contour_segment_count;
    double elapsed_seconds;
} GeoGridEarthworkSummary;

typedef struct GeoSectionEarthworkParams {
    double start_mileage;
    double station_interval;
    bool include_alignment_vertices;
    double left_width;
    double right_width;
    double sample_step;
    bool use_uniform_design_elevation;
    double design_elevation_local_z;
    int32_t volume_method;
    uint32_t thread_count;
} GeoSectionEarthworkParams;

typedef struct GeoSectionStationSummary {
    uint32_t station_index;
    double mileage_m;
    double center_local_pos[3];
    double dir_right_x;
    double dir_right_y;
    double center_orig_z;
    double center_design_z;
    bool center_valid;
    double cut_area_m2;
    double fill_area_m2;
    double segment_cut_volume_m3;
    double segment_fill_volume_m3;
    double valid_width_m;
    uint32_t profile_point_count;
} GeoSectionStationSummary;

typedef struct GeoSectionEarthworkSummary {
    double cut_volume_m3;
    double fill_volume_m3;
    double net_volume_m3;
    double total_alignment_length_m;
    uint32_t station_count;
    int32_t volume_method;
    double elapsed_seconds;
} GeoSectionEarthworkSummary;

typedef struct GeoBalanceElevationParams {
    double cut_to_fill_ratio;
    double target_net_volume_m3;
    double elevation_tolerance_m;
    uint32_t max_iterations;
    uint32_t thread_count;
} GeoBalanceElevationParams;

typedef struct GeoBalanceElevationSummary {
    double balanced_local_z;
    double balanced_global_z;
    double cut_volume_m3;
    double fill_volume_m3;
    double effective_fill_from_cut_m3;
    double residual_volume_m3;
    double total_area_m2;
    double cut_area_m2;
    double fill_area_m2;
    double zero_area_m2;
    double min_terrain_global_z;
    double max_terrain_global_z;
    double mean_terrain_global_z;
    uint32_t iterations;
    bool converged;
    double elapsed_seconds;
} GeoBalanceElevationSummary;

// ------------------------------------------------------------------------------
// 第三阶段：多期实时剖面对比、3D 填挖热力图与分层 DXF 施工图导出 C ABI 契约
// ------------------------------------------------------------------------------

typedef struct GeoProfileSampleParams {
    double sample_step_m;
    bool include_polyline_vertices;
    uint32_t max_samples;
    uint32_t thread_count;
} GeoProfileSampleParams;

typedef struct GeoProfileSummary {
    double total_length_m;
    double effective_sample_step_m;
    uint32_t sample_count;
    uint32_t series_count;
    bool has_pair_comparison;
    double pair_cut_area_m2;
    double pair_fill_area_m2;
    double pair_max_cut_depth_m;
    double pair_max_fill_height_m;
    double elapsed_seconds;
} GeoProfileSummary;

typedef struct GeoProfileSeriesMeta {
    int32_t slot_id;
    uint32_t valid_count;
    double min_global_z;
    double max_global_z;
} GeoProfileSeriesMeta;

typedef struct GeoHeatmapParams {
    double grid_step_m;
    uint32_t max_grid_cells;
    double zero_band_threshold_m;
    double z_lift_m;
    bool use_uniform_design_elevation;
    double design_elevation_local_z;
    uint32_t thread_count;
} GeoHeatmapParams;

typedef struct GeoHeatmapSummary {
    uint32_t vertex_count;
    uint32_t triangle_count;
    uint32_t grid_cols;
    uint32_t grid_rows;
    double effective_grid_step_m;
    double min_delta_z_m;
    double max_delta_z_m;
    double p05_delta_z_m;
    double p95_delta_z_m;
    double mean_delta_z_m;
    double cut_area_m2;
    double fill_area_m2;
    double zero_area_m2;
    double elapsed_seconds;
} GeoHeatmapSummary;

typedef struct GeoDxfCadEntityDesc {
    int32_t kind;
    bool closed;
    const char* utf8_name;
    uint32_t point_offset;
    uint32_t point_count;
} GeoDxfCadEntityDesc;

typedef struct GeoDxfExportParams {
    bool export_tin_3dface;
    bool export_contours;
    double contour_interval_m;
    uint32_t contour_major_every;
    bool export_grid_earthwork;
    bool export_grid_annotations;
    bool export_section_earthwork;
    bool export_grading_surface;
    bool export_cad_vectors;
    double text_height_m;
} GeoDxfExportParams;

typedef struct GeoDxfExportSummary {
    uint64_t total_entities_written;
    uint64_t tin_faces_written;
    uint64_t contour_segments_written;
    uint64_t grid_cells_written;
    uint64_t section_sheets_written;
    uint64_t cad_entities_written;
    uint64_t bytes_written;
    double elapsed_seconds;
} GeoDxfExportSummary;

// ------------------------------------------------------------------------------
// 第四阶段新增：DXF 双向导入、多地层土石方剥离计量、水文排水与三维表面积量测契约
// ------------------------------------------------------------------------------

/**
 * @brief AutoCAD ASCII DXF 双向导入参数
 */
typedef struct GeoDxfImportParams {
    double arc_tessellate_step_m;           /**< 圆与圆弧离散步长（米，默认 1.0m） */
    bool import_points;                     /**< 是否导入 POINT 高程点 */
    bool import_polylines;                  /**< 是否导入 LINE / LWPOLYLINE / POLYLINE / ARC / CIRCLE */
    const char* utf8_layer_filter;          /**< 可选图层过滤名称（NULL 或空串导入全部图层） */
    uint32_t max_entities;                  /**< 安全实体数上限（默认 50,000） */
} GeoDxfImportParams;

/**
 * @brief DXF 导入后的扁平顶点结构（含凸度 Bulge）
 */
typedef struct GeoDxfImportedVertexC {
    double x;
    double y;
    double z;
    double bulge;
} GeoDxfImportedVertexC;

/**
 * @brief DXF 导入后的扁平实体描述记录（定长 UTF-8 名称防跨语言悬垂指针）
 */
typedef struct GeoDxfImportedEntityInfo {
    int32_t kind;                           /**< 0=POINT, 1=PLINE, 2=3DPOLY */
    bool closed;                            /**< 是否闭合多段线 */
    double constant_local_z;                /**< PLINE 统一局部标高 */
    uint32_t vertex_offset;                 /**< 在顶点池中的起始下标 */
    uint32_t vertex_count;                  /**< 该实体包含的控制点数量 */
    char layer_name[128];                   /**< 原始 DXF 图层名 */
    char display_name[160];                 /**< 推荐展示名称 */
} GeoDxfImportedEntityInfo;

/**
 * @brief DXF 双向导入结果统计摘要
 */
typedef struct GeoDxfImportSummary {
    uint64_t file_bytes;
    uint32_t total_entities;
    uint32_t total_vertices;
    uint32_t point_count;
    uint32_t pline_count;
    uint32_t poly3d_count;
    uint32_t skipped_entities;
    bool truncated_by_limit;
    double rtc_origin[3];
    double local_min[3];
    double local_max[3];
    double elapsed_seconds;
} GeoDxfImportSummary;

/**
 * @brief 多地层土石方剥离计量单层输入规格
 */
typedef struct GeoStratumLayerInput {
    const char* utf8_name;                  /**< 岩土层名称（如“表土”、“强风化”、“坚石”） */
    int32_t bottom_tin_slot;                /**< 可选底界地质三角网槽位号（< 0 表示按厚度偏移定义） */
    double thickness_m;                     /**< >0 表示该层固定厚度（米），<=0 表示无限深最底层基岩 */
    double unit_price_cny;                  /**< 该岩土层综合挖运单价（元/立方米） */
} GeoStratumLayerInput;

/**
 * @brief 多地层土石方分层剥离计量参数
 */
typedef struct GeoStrataEarthworkParams {
    double grid_step_m;                     /**< 积分微分步长（米，<=0 自动推算） */
    bool use_uniform_design_elevation;      /**< true=按统一平场设计标高计算，false=对比 period2_slot */
    double design_elevation_local_z;        /**< 统一平场设计标高（局部 Z，米） */
    uint32_t thread_count;                  /**< 并行线程数（0=自动） */
} GeoStrataEarthworkParams;

/**
 * @brief 单个岩土分层的计量与造价结果（定长 UTF-8 名称）
 */
typedef struct GeoStratumLayerSummary {
    uint32_t layer_index;
    char name[128];
    double cut_volume_m3;
    double cut_area_m2;
    double avg_cut_thickness_m;
    double max_cut_thickness_m;
    double volume_ratio_pct;
    double unit_price_cny;
    double estimated_cost_cny;
} GeoStratumLayerSummary;

/**
 * @brief 多地层土石方分层剥离总摘要
 */
typedef struct GeoStrataEarthworkSummary {
    double total_cut_volume_m3;
    double total_fill_volume_m3;
    double total_net_volume_m3;
    double total_overlap_area_m2;
    double total_estimated_cost_cny;
    double effective_grid_step_m;
    uint64_t sampled_cells;
    uint32_t layer_count;
    double elapsed_seconds;
} GeoStrataEarthworkSummary;

/**
 * @brief 场地水文坡面流向与积水坑检测参数
 */
typedef struct GeoHydrologyParams {
    double grid_step_m;
    uint32_t max_grid_cells;
    double min_pond_depth_m;
    double min_pond_area_m2;
    uint32_t max_flow_arrows;
    uint32_t thread_count;
} GeoHydrologyParams;

/**
 * @brief 单个检测出的低洼积水盆地摘要
 */
typedef struct GeoPondingBasinSummary {
    uint32_t basin_id;
    double lowest_local_pos[3];
    double centroid_local_pos[3];
    double spill_elevation_local_z;
    double max_depth_m;
    double avg_depth_m;
    double area_m2;
    double storage_volume_m3;
    uint32_t cell_count;
} GeoPondingBasinSummary;

/**
 * @brief 单支 3D 坡面流向箭头线段
 */
typedef struct GeoFlowArrowSegment {
    double start_xyz[3];
    double end_xyz[3];
    double slope_pct;
    uint32_t flow_accum_cells;
} GeoFlowArrowSegment;

/**
 * @brief 场地水文排水分析总摘要
 */
typedef struct GeoHydrologySummary {
    uint32_t grid_cols;
    uint32_t grid_rows;
    double effective_grid_step_m;
    uint32_t valid_cell_count;
    uint32_t ponding_basin_count;
    uint32_t flow_arrow_count;
    uint32_t pond_outline_segment_count;
    double total_ponding_area_m2;
    double total_ponding_volume_m3;
    double max_ponding_depth_m;
    double mean_slope_pct;
    double flat_area_ratio_pct;
    double elapsed_seconds;
} GeoHydrologySummary;

/**
 * @brief 落水点三维连续径流追踪参数
 */
typedef struct GeoWaterDropParams {
    double step_length_m;
    uint32_t max_steps;
    double min_slope_ratio;
} GeoWaterDropParams;

/**
 * @brief 落水点三维径流追踪摘要
 */
typedef struct GeoWaterDropSummary {
    uint32_t point_count;
    double total_length_2d_m;
    double total_length_3d_m;
    double total_drop_m;
    double avg_slope_pct;
    double max_slope_pct;
    bool terminated_at_sink;
    bool terminated_at_boundary;
    double elapsed_seconds;
} GeoWaterDropSummary;

/**
 * @brief 闭合多边形三维贴地精密量测摘要
 */
typedef struct GeoSurfaceMeasureSummary {
    double area_2d_m2;
    double surface_area_3d_m2;
    double perimeter_2d_m;
    double perimeter_3d_m;
    double min_global_z_m;
    double max_global_z_m;
    double mean_global_z_m;
    double mean_slope_deg;
    double max_slope_deg;
    uint64_t covered_triangles;
    double elapsed_seconds;
} GeoSurfaceMeasureSummary;

typedef struct GeoSlopeStageSpec {
    double stage_height;
    double slope_ratio;
    double berm_width;
    double berm_slope_ratio;
} GeoSlopeStageSpec;

typedef struct GeoGradingParams {
    int32_t direction;
    int32_t vertical_mode;
    bool use_uniform_base_elevation;
    double base_elevation;
    bool auto_daylight_to_terrain;
    bool extend_last_stage_to_terrain;
    double max_extension_height;
    bool cap_inward_bottom;
    double perimeter_sample_step;
    double output_tile_size;
} GeoGradingParams;

typedef struct GeoGradingSummary {
    GeoEarthworkSummary earthwork;
    double daylight_perimeter_m;
    double slope_surface_area_m2;
    double berm_surface_area_m2;
    double base_pad_area_m2;
    uint32_t actual_stages_used;
    uint32_t daylight_vertex_count;
    bool daylight_converged;
    double elapsed_seconds;
} GeoGradingSummary;

// ==============================================================================
// 1. 生命周期、崩溃诊断安装、日志桥接与任意期数槽位管理接口
// ==============================================================================

GEO_C_API const char* geo_get_version(void);
GEO_C_API const char* geo_get_last_error(void);
GEO_C_API void geo_set_log_callback(GeoLogCallback callback, void* user_data);
GEO_C_API void geo_install_crash_diagnostics(void);

GEO_C_API GeoProjectHandle geo_project_create(void);
GEO_C_API void geo_project_destroy(GeoProjectHandle handle);

GEO_C_API GeoStatus geo_project_create_period_slot(
    GeoProjectHandle handle,
    int32_t* out_slot_id);

GEO_C_API GeoStatus geo_project_remove_slot(
    GeoProjectHandle handle,
    int32_t surface_slot);

GEO_C_API GeoStatus geo_project_clear_all_periods(GeoProjectHandle handle);

GEO_C_API GeoStatus geo_project_list_slots(
    GeoProjectHandle handle,
    int32_t* out_slot_ids,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStatus geo_project_get_master_rtc(
    GeoProjectHandle handle,
    double out_rtc_origin[3],
    bool* out_initialized);

// ==============================================================================
// 2. 亿级 .dat 点云导入、.sjw 三角网双向无损导入导出与多级 LOD 八叉树接口
// ==============================================================================

GEO_C_API GeoDatLoadParams geo_default_dat_load_params(void);

GEO_C_API GeoStatus geo_project_load_dat(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const char* utf8_file_path,
    const GeoDatLoadParams* params,
    GeoProgressCallback progress_cb,
    void* user_data,
    GeoDatSummary* out_summary);

GEO_C_API GeoStatus geo_project_load_sjw(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const char* utf8_file_path,
    double tile_size,
    GeoSjwImportSummary* out_summary);

GEO_C_API GeoStatus geo_project_export_sjw(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const char* utf8_file_path,
    GeoSjwExportSummary* out_summary);

GEO_C_API GeoOctreeParams geo_default_octree_params(void);

GEO_C_API GeoStatus geo_project_build_octree(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const GeoOctreeParams* params,
    GeoOctreeSummary* out_summary);

GEO_C_API GeoStatus geo_project_query_visible_octree_nodes(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const GeoCameraQuery* query,
    uint32_t* out_node_ids,
    uint32_t capacity,
    uint32_t* out_node_count,
    uint64_t* out_estimated_points);

GEO_C_API GeoStatus geo_project_fetch_octree_node_gpu_packet(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t node_id,
    uint8_t* out_buffer,
    size_t buffer_capacity,
    size_t* out_byte_size);

// ==============================================================================
// 3. 空间分块三角网 (TIN) 构建、高程查询、选框查询与 GPU 网格包接口
// ==============================================================================

GEO_C_API GeoTinParams geo_default_tin_params(void);

GEO_C_API GeoStatus geo_project_build_tin(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const GeoTinParams* params,
    GeoProgressCallback progress_cb,
    void* user_data,
    GeoTinSummary* out_summary);

GEO_C_API GeoStatus geo_project_query_elevation(
    GeoProjectHandle handle,
    int32_t surface_slot,
    double local_x,
    double local_y,
    double* out_local_z,
    double* out_global_z);

GEO_C_API GeoStatus geo_project_get_dirty_tin_tiles(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t* out_tile_indices,
    uint32_t capacity,
    uint32_t* out_tile_count);

GEO_C_API GeoStatus geo_project_fetch_tin_tile_gpu_packet(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t tile_index,
    bool clear_dirty_flag,
    uint8_t* out_buffer,
    size_t buffer_capacity,
    size_t* out_byte_size);

GEO_C_API GeoStatus geo_project_select_tin_triangles_frustum(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double frustum_4_planes[4][4],
    bool crossing_mode,
    uint32_t max_results,
    uint32_t* out_triangle_ids,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStatus geo_project_get_tin_triangles_xyz(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const uint32_t* triangle_ids,
    uint32_t triangle_count,
    double* out_xyz_flat,
    uint32_t xyz_double_capacity,
    uint32_t* out_valid_triangle_count);

// ==============================================================================
// 4. 三角网交互式动态拓扑编辑、批量删除三角形、清空三角网与统一 Undo/Redo 接口
// ==============================================================================

GEO_C_API GeoStatus geo_project_pick_tin_ray(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double ray_origin[3],
    const double ray_dir[3],
    GeoRayHitResult* out_hit);

GEO_C_API GeoStatus geo_project_tin_flip_edge(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t triangle_id,
    int32_t edge_slot,
    bool force_flip);

GEO_C_API GeoStatus geo_project_tin_modify_vertex_z(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t vertex_id,
    double new_local_z);

GEO_C_API GeoStatus geo_project_tin_insert_vertex(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double local_xyz[3],
    uint16_t code_id,
    bool legalize_delaunay,
    uint32_t* out_vertex_id);

GEO_C_API GeoStatus geo_project_tin_insert_breakline(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double* xyz_array,
    uint32_t point_count,
    uint16_t code_id,
    bool interpolate_z_from_tin);

GEO_C_API GeoStatus geo_project_tin_delete_vertex(
    GeoProjectHandle handle,
    int32_t surface_slot,
    uint32_t vertex_id);

GEO_C_API GeoStatus geo_project_tin_delete_triangles(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const uint32_t* triangle_ids,
    uint32_t triangle_count,
    uint32_t* out_deleted_count);

GEO_C_API GeoStatus geo_project_tin_clear(
    GeoProjectHandle handle,
    int32_t surface_slot);

GEO_C_API GeoStatus geo_project_tin_clip_polygon(
    GeoProjectHandle handle,
    int32_t surface_slot,
    const double* xyz_array,
    uint32_t point_count,
    bool keep_inside);

GEO_C_API GeoStatus geo_project_tin_undo(GeoProjectHandle handle, int32_t surface_slot);
GEO_C_API GeoStatus geo_project_tin_redo(GeoProjectHandle handle, int32_t surface_slot);

GEO_C_API GeoStatus geo_project_tin_get_history_state(
    GeoProjectHandle handle,
    int32_t surface_slot,
    bool* out_can_undo,
    bool* out_can_redo);

// ==============================================================================
// 5. 四大工程土方算量接口（三棱柱叠加 / 快速微分 / 方格网法 / 横断面法 / 平衡标高试算）
// ==============================================================================

GEO_C_API GeoStatus geo_project_compute_earthwork_exact(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    uint32_t thread_count,
    GeoEarthworkSummary* out_summary);

GEO_C_API GeoStatus geo_project_compute_earthwork_grid(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    double grid_step,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    uint32_t thread_count,
    GeoEarthworkSummary* out_summary);

GEO_C_API GeoGridEarthworkParams geo_default_grid_earthwork_params(void);

GEO_C_API GeoStatus geo_project_compute_earthwork_grid_cells(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoGridEarthworkParams* params,
    GeoGridEarthworkSummary* out_summary);

GEO_C_API GeoStatus geo_project_get_last_grid_earthwork_cells(
    GeoProjectHandle handle,
    GeoGridCellDetail* out_cells,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStatus geo_project_get_last_grid_earthwork_zero_contours(
    GeoProjectHandle handle,
    double* out_xyz6_flat,
    uint32_t segment_capacity,
    uint32_t* out_segment_count);

GEO_C_API GeoSectionEarthworkParams geo_default_section_earthwork_params(void);

GEO_C_API GeoStatus geo_project_compute_earthwork_sections(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* alignment_xyz_array,
    uint32_t alignment_point_count,
    const GeoSectionEarthworkParams* params,
    GeoSectionEarthworkSummary* out_summary);

GEO_C_API GeoStatus geo_project_get_last_section_stations(
    GeoProjectHandle handle,
    GeoSectionStationSummary* out_stations,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStatus geo_project_get_last_section_profile_xyz(
    GeoProjectHandle handle,
    uint32_t station_index,
    double* out_orig_xyz_flat,
    double* out_design_xyz_flat,
    uint32_t point_capacity,
    uint32_t* out_point_count);

GEO_C_API GeoBalanceElevationParams geo_default_balance_elevation_params(void);

GEO_C_API GeoStatus geo_project_solve_balance_elevation(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoBalanceElevationParams* params,
    GeoBalanceElevationSummary* out_summary);

// ==============================================================================
// 6. 向内与向外多级放坡建模与土方计算接口
// ==============================================================================

GEO_C_API GeoGradingParams geo_default_grading_params(void);

GEO_C_API GeoStatus geo_project_compute_slope_grading(
    GeoProjectHandle handle,
    int32_t original_terrain_slot,
    const double* base_xyz_array,
    uint32_t base_point_count,
    const GeoSlopeStageSpec* stages,
    uint32_t stage_count,
    const GeoGradingParams* params,
    bool generate_merged_terrain,
    double* out_daylight_xyz,
    uint32_t daylight_xyz_capacity,
    GeoGradingSummary* out_summary);

// ==============================================================================
// 7. 第三阶段核验与交付接口（实时多期剖面对比 / 3D 填挖热力图 / 分层 DXF 出图）
// ==============================================================================

GEO_C_API GeoProfileSampleParams geo_default_profile_sample_params(void);

GEO_C_API GeoStatus geo_project_sample_multi_period_profile(
    GeoProjectHandle handle,
    const int32_t* slot_ids,
    uint32_t slot_count,
    const double* polyline_xyz_array,
    uint32_t polyline_point_count,
    const GeoProfileSampleParams* params,
    GeoProfileSummary* out_summary);

GEO_C_API GeoStatus geo_project_get_last_profile_geometry(
    GeoProjectHandle handle,
    double* out_distances_m,
    double* out_plan_xyz3,
    uint32_t sample_capacity,
    uint32_t* out_sample_count);

GEO_C_API GeoStatus geo_project_get_last_profile_series(
    GeoProjectHandle handle,
    uint32_t series_index,
    GeoProfileSeriesMeta* out_meta,
    double* out_local_z,
    double* out_global_z,
    uint8_t* out_valid_mask,
    uint32_t sample_capacity,
    uint32_t* out_sample_count);

GEO_C_API GeoHeatmapParams geo_default_heatmap_params(void);

GEO_C_API GeoStatus geo_project_generate_cutfill_heatmap(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoHeatmapParams* params,
    GeoHeatmapSummary* out_summary);

GEO_C_API GeoStatus geo_project_get_last_heatmap_buffers(
    GeoProjectHandle handle,
    float* out_positions_xyz3,
    float* out_delta_z,
    uint32_t vertex_capacity,
    uint32_t* out_vertex_count,
    uint32_t* out_indices,
    uint32_t index_capacity,
    uint32_t* out_index_count);

GEO_C_API GeoDxfExportParams geo_default_dxf_export_params(void);

GEO_C_API GeoStatus geo_project_export_dxf(
    GeoProjectHandle handle,
    const char* utf8_file_path,
    int32_t base_tin_slot,
    const GeoDxfExportParams* params,
    const GeoDxfCadEntityDesc* cad_entities,
    uint32_t cad_entity_count,
    const double* cad_points_xyz3,
    uint32_t total_cad_points,
    GeoDxfExportSummary* out_summary);

// ==============================================================================
// 8. 第四阶段深化分析接口（DXF 双向导入 / 多地层剥离计量 / 场地水文排水 / 3D 精密量测）
// ==============================================================================

GEO_C_API GeoDxfImportParams geo_default_dxf_import_params(void);

/**
 * @brief 流式导入 AutoCAD ASCII .dxf 图纸中的矢量图元，自动归化至统一工程主 RTC 坐标系并缓存
 */
GEO_C_API GeoStatus geo_project_import_dxf(
    GeoProjectHandle handle,
    const char* utf8_file_path,
    const GeoDxfImportParams* params,
    GeoDxfImportSummary* out_summary);

/**
 * @brief 读取最近一次 DXF 导入的扁平实体描述表
 */
GEO_C_API GeoStatus geo_project_get_last_dxf_import_entities(
    GeoProjectHandle handle,
    GeoDxfImportedEntityInfo* out_entities,
    uint32_t capacity,
    uint32_t* out_count);

/**
 * @brief 读取最近一次 DXF 导入的扁平控制点坐标池（含 Bulge 凸度）
 */
GEO_C_API GeoStatus geo_project_get_last_dxf_import_vertices(
    GeoProjectHandle handle,
    GeoDxfImportedVertexC* out_vertices,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStrataEarthworkParams geo_default_strata_earthwork_params(void);

/**
 * @brief 执行多地层土石方分层剥离计量与工程造价核算并缓存结果
 */
GEO_C_API GeoStatus geo_project_compute_strata_earthwork(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoStratumLayerInput* layers,
    uint32_t layer_count,
    const GeoStrataEarthworkParams* params,
    GeoStrataEarthworkSummary* out_summary);

/**
 * @brief 读取最近一次多地层土石方剥离各岩土分层的计量与造价明细
 */
GEO_C_API GeoStatus geo_project_get_last_strata_layers(
    GeoProjectHandle handle,
    GeoStratumLayerSummary* out_layers,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoHydrologyParams geo_default_hydrology_params(void);

/**
 * @brief 执行全场地 Priority-Flood 低洼积水坑检测与 D8 坡面流向分析并缓存结果
 */
GEO_C_API GeoStatus geo_project_analyze_hydrology(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoHydrologyParams* params,
    GeoHydrologySummary* out_summary);

GEO_C_API GeoStatus geo_project_get_last_hydrology_ponds(
    GeoProjectHandle handle,
    GeoPondingBasinSummary* out_ponds,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStatus geo_project_get_last_hydrology_flow_arrows(
    GeoProjectHandle handle,
    GeoFlowArrowSegment* out_arrows,
    uint32_t capacity,
    uint32_t* out_count);

GEO_C_API GeoStatus geo_project_get_last_hydrology_pond_outlines(
    GeoProjectHandle handle,
    double* out_xyz6_flat,
    uint32_t segment_capacity,
    uint32_t* out_segment_count);

GEO_C_API GeoWaterDropParams geo_default_water_drop_params(void);

/**
 * @brief 从指定落水点沿三角网表面执行 RK2 连续三维径流路径追踪（两段式或直接写入 out_path_xyz3）
 */
GEO_C_API GeoStatus geo_project_trace_water_drop(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double start_local_xyz[3],
    const GeoWaterDropParams* params,
    double* out_path_xyz3,
    uint32_t point_capacity,
    GeoWaterDropSummary* out_summary);

/**
 * @brief 精密量测任意凸/凹闭合多边形在指定三角网上的 3D 贴地斜表面积、投影面积与坡度特征
 */
GEO_C_API GeoStatus geo_project_measure_polygon_surface(
    GeoProjectHandle handle,
    int32_t terrain_slot,
    const double* polygon_xyz_array,
    uint32_t polygon_point_count,
    GeoSurfaceMeasureSummary* out_summary);

#ifdef __cplusplus
}
#endif

#endif  // GEO_KERNEL_C_API_H_

