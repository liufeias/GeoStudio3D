#ifndef GEO_KERNEL_C_API_H_
#define GEO_KERNEL_C_API_H_

/**
 * @file geo_kernel_c_api.h
 * @brief 空间几何内核跨语言扁平 C ABI 接口契约 (Flat C ABI)
 *
 * 版本：2.6.0（第二阶段：新增方格网法算量、横断面法算量与土方零填挖平衡标高自动试算完整 C ABI）
 *
 * 完整向后兼容 v2.5.0 全部已有接口与结构体字段布局，所有新增变长明细读取（方格网逐格明细、
 * 零填挖线、横断面逐桩号明细与三维断面折线）均采用安全的两段式缓冲区大小探测协议。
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
// 第二阶段新增：方格网法、横断面法与土方平衡标高试算 C ABI 数据契约
// ------------------------------------------------------------------------------

/**
 * @brief 方格网法土方算量配置参数结构体
 */
typedef struct GeoGridEarthworkParams {
    double cell_size;                       /**< 方格边长（米，默认 10.0） */
    double rotation_deg;                    /**< 逆时针旋转方位角（度，默认 0.0） */
    bool use_custom_origin;                 /**< 是否采用自定义起算原点 */
    double origin_local_x;                  /**< 自定义原点局部 X */
    double origin_local_y;                  /**< 自定义原点局部 Y */
    bool use_uniform_design_elevation;      /**< true=按统一平场标高算量，false=对比 period2_slot */
    double design_elevation_local_z;        /**< 统一平场设计标高（局部 Z，米） */
    uint32_t thread_count;                  /**< 并行线程数（0=自动） */
} GeoGridEarthworkParams;

/**
 * @brief 单个方格网单元格工程明细结构体
 */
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

/**
 * @brief 方格网法土方算量汇总报告结构体
 */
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

/**
 * @brief 横断面法土方算量配置参数结构体
 */
typedef struct GeoSectionEarthworkParams {
    double start_mileage;                   /**< 起算里程桩号（米，默认 0.0） */
    double station_interval;                /**< 断面桩号间距（米，默认 20.0） */
    bool include_alignment_vertices;        /**< 是否在中心线转折角点处自动加桩 */
    double left_width;                      /**< 断面左侧采集宽度（米，默认 30.0） */
    double right_width;                     /**< 断面右侧采集宽度（米，默认 30.0） */
    double sample_step;                     /**< 断面横向高程采样间距（米，默认 1.0） */
    bool use_uniform_design_elevation;      /**< true=按统一设计标高算量，false=对比 period2_slot */
    double design_elevation_local_z;        /**< 统一设计标高（局部 Z，米） */
    int32_t volume_method;                  /**< 0=平均断面法, 1=棱台体积法 */
    uint32_t thread_count;                  /**< 并行线程数（0=自动） */
} GeoSectionEarthworkParams;

/**
 * @brief 单个里程桩号横断面摘要结构体
 */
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
    uint32_t profile_point_count;           /**< 本桩号三维断面折线的采样点数 */
} GeoSectionStationSummary;

/**
 * @brief 横断面法土方算量总报告结构体
 */
typedef struct GeoSectionEarthworkSummary {
    double cut_volume_m3;
    double fill_volume_m3;
    double net_volume_m3;
    double total_alignment_length_m;
    uint32_t station_count;
    int32_t volume_method;
    double elapsed_seconds;
} GeoSectionEarthworkSummary;

/**
 * @brief 土方零填挖平衡标高试算配置参数结构体
 */
typedef struct GeoBalanceElevationParams {
    double cut_to_fill_ratio;               /**< 挖填压实折算系数 ks（默认 1.0） */
    double target_net_volume_m3;            /**< 目标净土方量（默认 0.0 表示严格零填挖平衡） */
    double elevation_tolerance_m;           /**< 标高收敛容差（米，默认 1e-4） */
    uint32_t max_iterations;                /**< 最大迭代次数（默认 64） */
    uint32_t thread_count;                  /**< 并行线程数（0=自动） */
} GeoBalanceElevationParams;

/**
 * @brief 土方零填挖平衡标高试算结果摘要结构体
 */
typedef struct GeoBalanceElevationSummary {
    double balanced_local_z;                /**< 最优平衡局部高程 Z（米） */
    double balanced_global_z;               /**< 最优平衡大地高程 H（米，已自动加上 RTC_Z） */
    double cut_volume_m3;                   /**< 天然挖方量（立方米） */
    double fill_volume_m3;                  /**< 压实填方量（立方米） */
    double effective_fill_from_cut_m3;      /**< 折算可用填方量 = ks * cut_volume_m3 */
    double residual_volume_m3;              /**< 最终残差（立方米） */
    double total_area_m2;                   /**< 有效场地总投影面积（平方米） */
    double cut_area_m2;                     /**< 挖方区面积（平方米） */
    double fill_area_m2;                    /**< 填方区面积（平方米） */
    double zero_area_m2;                    /**< 零填挖区面积（平方米） */
    double min_terrain_global_z;            /**< 场地内原地面最低大地高程（米） */
    double max_terrain_global_z;            /**< 场地内原地面最高大地高程（米） */
    double mean_terrain_global_z;           /**< 场地内原地面面积加权平均大地高程（米） */
    uint32_t iterations;                    /**< 实际迭代次数 */
    bool converged;                         /**< 是否收敛 */
    double elapsed_seconds;                 /**< 耗时（秒） */
} GeoBalanceElevationSummary;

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

/**
 * @brief 执行标准方格网法土方算量（支持任意旋转角、ROI 裁剪、逐格明细与零填挖线缓存）
 */
GEO_C_API GeoGridEarthworkParams geo_default_grid_earthwork_params(void);

GEO_C_API GeoStatus geo_project_compute_earthwork_grid_cells(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* roi_xyz_array,
    uint32_t roi_point_count,
    const GeoGridEarthworkParams* params,
    GeoGridEarthworkSummary* out_summary);

/**
 * @brief 两段式读取最近一次方格网法算量的逐格明细数组
 */
GEO_C_API GeoStatus geo_project_get_last_grid_earthwork_cells(
    GeoProjectHandle handle,
    GeoGridCellDetail* out_cells,
    uint32_t capacity,
    uint32_t* out_count);

/**
 * @brief 两段式读取最近一次方格网法算量的零填挖分界线（每线段 6 个 double: x0,y0,z0,x1,y1,z1）
 */
GEO_C_API GeoStatus geo_project_get_last_grid_earthwork_zero_contours(
    GeoProjectHandle handle,
    double* out_xyz6_flat,
    uint32_t segment_capacity,
    uint32_t* out_segment_count);

/**
 * @brief 执行线性工程横断面法土方算量（缓存逐桩号明细与三维断面折线）
 */
GEO_C_API GeoSectionEarthworkParams geo_default_section_earthwork_params(void);

GEO_C_API GeoStatus geo_project_compute_earthwork_sections(
    GeoProjectHandle handle,
    int32_t period1_slot,
    int32_t period2_slot,
    const double* alignment_xyz_array,
    uint32_t alignment_point_count,
    const GeoSectionEarthworkParams* params,
    GeoSectionEarthworkSummary* out_summary);

/**
 * @brief 两段式读取最近一次横断面法算量的逐桩号明细列表
 */
GEO_C_API GeoStatus geo_project_get_last_section_stations(
    GeoProjectHandle handle,
    GeoSectionStationSummary* out_stations,
    uint32_t capacity,
    uint32_t* out_count);

/**
 * @brief 两段式读取指定桩号的原地面与设计面三维横断面折线（每点 3 个 double）
 */
GEO_C_API GeoStatus geo_project_get_last_section_profile_xyz(
    GeoProjectHandle handle,
    uint32_t station_index,
    double* out_orig_xyz_flat,
    double* out_design_xyz_flat,
    uint32_t point_capacity,
    uint32_t* out_point_count);

/**
 * @brief 土方零填挖平衡标高自动试算（支持任意凹凸 ROI、压实系数与目标净方量）
 */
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

#ifdef __cplusplus
}
#endif

#endif  // GEO_KERNEL_C_API_H_

