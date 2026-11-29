#ifndef GEO_KERNEL_C_API_H_
#define GEO_KERNEL_C_API_H_

/**
 * @file geo_kernel_c_api.h
 * @brief 空间几何内核跨语言扁平 C ABI 接口契约 (Flat C ABI)
 *
 * 版本：2.4.0（多期动态土方 + 进程级崩溃/断言调用栈诊断 + 最后一级边坡自动延长至原地面相交）
 *
 * 核心能力覆盖：
 *   1. 任意期数工程数据动态生命周期管理与全局统一主 RTC 坐标原点自动对齐；
 *   2. 亿级 .dat 点云内存映射并发解析与异常容错过滤；
 *   3. 并行莫顿码多级 LOD 点云八叉树构建、视锥体/SSE 调度与 GPU 二进制打包；
 *   4. 空间分块邻接 Delaunay 三角网构建、高程精确内插、脏瓦片追踪与 GPU 网格导出；
 *   5. 三角网交互式动态拓扑编辑与多步增量撤销/重做（支持任意期数）；
 *   6. 任意两期三角网高精度三棱柱布尔叠加土方算量与实时网格微分估算；
 *   7. 向内/向外多级放坡建模（支持最后一级边坡自动延长至与原地面相交）、原地面无缝缝合与算量；
 *   8. 跨语言结构化诊断日志回调与进程级崩溃/断言堆栈诊断安装接口。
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

typedef struct GeoSlopeStageSpec {
    double stage_height;
    double slope_ratio;
    double berm_width;
    double berm_slope_ratio;
} GeoSlopeStageSpec;

/**
 * @brief 多级放坡整体设计参数结构体（与 Rust FFI 逐字节对齐）
 */
typedef struct GeoGradingParams {
    int32_t direction;                      /**< 0 = 向外放坡 (Outward), 1 = 向内放坡 (Inward) */
    int32_t vertical_mode;                  /**< 0 = 自动挖填, -1 = 强制向下放坡, 1 = 强制向上放坡 */
    bool use_uniform_base_elevation;        /**< 是否统一设计基准平台高程 */
    double base_elevation;                  /**< 统一基准高程（局部 Z，米） */
    bool auto_daylight_to_terrain;          /**< 是否自动与原地面求交生成坡脚线/开挖边线 */
    bool extend_last_stage_to_terrain;      /**< 是否允许最后一级边坡按其坡比自动延长直至与原地面相交 */
    double max_extension_height;            /**< 最后一级自动延长的最大安全垂直高差上限（米，默认 500.0） */
    bool cap_inward_bottom;                 /**< 向内放坡时是否自动封底 */
    double perimeter_sample_step;           /**< 基准轮廓加密采样步长（米，默认 1.5m） */
    double output_tile_size;                /**< 输出放坡三角网瓦片尺寸（米，默认 128.0m） */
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
// 2. 亿级 .dat 点云导入与多级 LOD 八叉树接口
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
// 3. 空间分块三角网 (TIN) 构建、高程查询与 GPU 网格包接口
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

// ==============================================================================
// 4. 三角网交互式动态拓扑编辑与 Undo/Redo 接口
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
// 5. 任意两期三角网高精度土方算量接口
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

