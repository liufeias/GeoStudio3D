//! 空间几何内核 `GeoKernelCore` 动态库 FFI 安全封装层 (v2.6.1)
//!
//! 企业级健壮性与架构规范：
//!   1. 【逐字节严格 ABI 对齐与零警告编译】：
//!      - 全部 `#[repr(C)]` 结构体字段顺序、类型及内存对齐方式与 `include/geo_kernel/geo_kernel_c_api.h`
//!        (v2.6.0) 100% 严格一致，完整覆盖第二阶段三大算量引擎（方格网法、横断面法、平衡标高试算）；
//!      - 对由 C++20 跨语言 FFI 构造的 `GeoStatus` 变体及用于启动期 ABI 完整性校验的预留符号指针
//!        标注精确的 `#[allow(dead_code)]`，并实现标准 `fmt::Display` 人类可读中文状态说明，
//!        实现 Rust 宿主工程零编译警告。
//!   2. 【同级目录精确装载策略】：
//!      - 仅从当前主程序可执行文件所在的同级目录加载核心动态链接库（Windows: `GeoKernelCore.dll`，
//!        macOS: `libGeoKernelCore.dylib`，Linux: `libGeoKernelCore.so`），杜绝误载旧版系统库。
//!   3. 【安全两段式缓冲区探测与内存保护】：
//!      - 对方格网逐格明细、零填挖分界线、横断面逐桩号明细与三维断面折线统一采用两段式容量探测协议，
//!        在确保汇总数值 100% 为全量精确值的前提下防止超大规模网格引起 IPC 序列化卡顿。

use libloading::{Library, Symbol};
use serde::{Deserialize, Serialize};
use std::ffi::{CStr, CString};
use std::fmt;
use std::os::raw::{c_char, c_void};
use std::ptr;
use std::sync::Arc;

/// 内核执行状态码枚举（与 C ABI `GeoStatus` 数值严格一一对应；变体由 C++20 动态库通过 FFI 构造）
#[repr(C)]
#[allow(dead_code)]
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum GeoStatus {
    Ok = 0,
    InvalidArgument = 1,
    FileNotFound = 2,
    FileOpenFailed = 3,
    EmptyDataset = 4,
    ParseFormatError = 5,
    OutOfMemory = 6,
    TopologyDegeneracy = 7,
    Cancelled = 8,
    TileNotFound = 9,
    InternalError = 99,
}

impl fmt::Display for GeoStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let desc = match self {
            GeoStatus::Ok => "操作成功 (OK)",
            GeoStatus::InvalidArgument => "参数非法 (InvalidArgument)",
            GeoStatus::FileNotFound => "文件不存在 (FileNotFound)",
            GeoStatus::FileOpenFailed => "文件打开失败 (FileOpenFailed)",
            GeoStatus::EmptyDataset => "数据集为空 (EmptyDataset)",
            GeoStatus::ParseFormatError => "数据解析格式错误 (ParseFormatError)",
            GeoStatus::OutOfMemory => "内存分配不足 (OutOfMemory)",
            GeoStatus::TopologyDegeneracy => "几何拓扑退化 (TopologyDegeneracy)",
            GeoStatus::Cancelled => "操作已取消 (Cancelled)",
            GeoStatus::TileNotFound => "目标瓦片或坐标点超出覆盖范围 (TileNotFound)",
            GeoStatus::InternalError => "内核内部异常 (InternalError)",
        };
        write!(f, "{}", desc)
    }
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoDatLoadParams {
    pub coord_order: i32,
    pub thread_count: u32,
    pub enable_elevation_filter: bool,
    pub min_valid_elevation: f64,
    pub max_valid_elevation: f64,
    pub filter_zero_coordinates: bool,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoDatSummary {
    pub file_bytes: u64,
    pub total_lines_scanned: u64,
    pub valid_points: u64,
    pub skipped_lines: u64,
    pub malformed_lines: u64,
    pub filtered_outliers: u64,
    pub elapsed_seconds: f64,
    pub throughput_mpts_per_sec: f64,
    pub rtc_origin: [f64; 3],
    pub global_min: [f64; 3],
    pub global_max: [f64; 3],
    pub local_min: [f64; 3],
    pub local_max: [f64; 3],
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoOctreeParams {
    pub max_depth: u32,
    pub max_points_per_leaf: u32,
    pub max_lod_points_per_node: u32,
    pub thread_count: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoOctreeSummary {
    pub total_points: u64,
    pub total_nodes: u32,
    pub leaf_nodes: u32,
    pub max_reached_depth: u32,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoTinParams {
    pub decimation_grid_size: f64,
    pub tile_size: f64,
    pub max_edge_length: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoTinSummary {
    pub input_points: u64,
    pub deduplicated_points: u64,
    pub decimated_points: u64,
    pub tin_vertices: u64,
    pub tin_triangles: u64,
    pub total_tiles: u32,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSjwImportSummary {
    pub file_bytes: u64,
    pub raw_triangles_read: u64,
    pub valid_triangles: u64,
    pub skipped_degenerate_triangles: u64,
    pub unique_vertices: u64,
    pub total_tiles: u32,
    pub elapsed_seconds: f64,
    pub rtc_origin: [f64; 3],
    pub global_min: [f64; 3],
    pub global_max: [f64; 3],
    pub local_min: [f64; 3],
    pub local_max: [f64; 3],
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSjwExportSummary {
    pub exported_triangles: u64,
    pub exported_vertices: u64,
    pub bytes_written: u64,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoCameraQuery {
    pub camera_local_pos: [f64; 3],
    pub frustum_planes: [[f64; 4]; 6],
    pub viewport_height_px: f64,
    pub fov_y_radians: f64,
    pub sse_threshold_px: f64,
    pub max_point_budget: u64,
    pub enable_frustum_culling: bool,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoRayHitResult {
    pub hit: bool,
    pub triangle_id: u32,
    pub nearest_vertex_id: u32,
    pub nearest_edge_slot: i32,
    pub distance: f64,
    pub hit_local_pos: [f64; 3],
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoEarthworkSummary {
    pub cut_volume_m3: f64,
    pub fill_volume_m3: f64,
    pub net_volume_m3: f64,
    pub total_overlap_area_m2: f64,
    pub cut_area_m2: f64,
    pub fill_area_m2: f64,
    pub zero_area_m2: f64,
    pub max_cut_depth_m: f64,
    pub max_fill_height_m: f64,
    pub intersected_prisms: u64,
    pub elapsed_seconds: f64,
}

// ------------------------------------------------------------------------------
// 第二阶段新增：方格网法、横断面法与土方平衡标高试算 FFI 结构体
// ------------------------------------------------------------------------------

fn default_zero_u32() -> u32 {
    0
}

fn default_grid_cell_size() -> f64 {
    10.0
}

fn default_section_interval() -> f64 {
    20.0
}

fn default_section_width() -> f64 {
    30.0
}

fn default_section_step() -> f64 {
    1.0
}

fn default_true_bool() -> bool {
    true
}

fn default_balance_ratio() -> f64 {
    1.0
}

fn default_balance_tol() -> f64 {
    1e-4
}

fn default_balance_max_iter() -> u32 {
    64
}

/// 方格网法土方算量参数（与 C ABI `GeoGridEarthworkParams` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoGridEarthworkParams {
    #[serde(default = "default_grid_cell_size")]
    pub cell_size: f64,
    #[serde(default)]
    pub rotation_deg: f64,
    #[serde(default)]
    pub use_custom_origin: bool,
    #[serde(default)]
    pub origin_local_x: f64,
    #[serde(default)]
    pub origin_local_y: f64,
    #[serde(default)]
    pub use_uniform_design_elevation: bool,
    #[serde(default)]
    pub design_elevation_local_z: f64,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

/// 单个方格网单元格工程明细（与 C ABI `GeoGridCellDetail` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoGridCellDetail {
    pub col: i32,
    pub row: i32,
    pub center_local_x: f64,
    pub center_local_y: f64,
    pub corner_x: [f64; 4],
    pub corner_y: [f64; 4],
    pub orig_z: [f64; 4],
    pub design_z: [f64; 4],
    pub delta_z: [f64; 4],
    pub valid_corner_mask: u8,
    pub is_partial_cell: bool,
    pub cut_volume_m3: f64,
    pub fill_volume_m3: f64,
    pub cut_area_m2: f64,
    pub fill_area_m2: f64,
}

/// 方格网法土方算量汇总摘要（与 C ABI `GeoGridEarthworkSummary` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoGridEarthworkSummary {
    pub cut_volume_m3: f64,
    pub fill_volume_m3: f64,
    pub net_volume_m3: f64,
    pub total_area_m2: f64,
    pub cut_area_m2: f64,
    pub fill_area_m2: f64,
    pub zero_area_m2: f64,
    pub max_cut_depth_m: f64,
    pub max_fill_height_m: f64,
    pub cell_size: f64,
    pub rotation_deg: f64,
    pub origin_local_x: f64,
    pub origin_local_y: f64,
    pub grid_cols: u32,
    pub grid_rows: u32,
    pub valid_cell_count: u32,
    pub full_cell_count: u32,
    pub partial_cell_count: u32,
    pub zero_contour_segment_count: u32,
    pub elapsed_seconds: f64,
}

/// 横断面法土方算量参数（与 C ABI `GeoSectionEarthworkParams` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSectionEarthworkParams {
    #[serde(default)]
    pub start_mileage: f64,
    #[serde(default = "default_section_interval")]
    pub station_interval: f64,
    #[serde(default = "default_true_bool")]
    pub include_alignment_vertices: bool,
    #[serde(default = "default_section_width")]
    pub left_width: f64,
    #[serde(default = "default_section_width")]
    pub right_width: f64,
    #[serde(default = "default_section_step")]
    pub sample_step: f64,
    #[serde(default)]
    pub use_uniform_design_elevation: bool,
    #[serde(default)]
    pub design_elevation_local_z: f64,
    #[serde(default)]
    pub volume_method: i32,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

/// 单个里程桩号横断面摘要（与 C ABI `GeoSectionStationSummary` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSectionStationSummary {
    pub station_index: u32,
    pub mileage_m: f64,
    pub center_local_pos: [f64; 3],
    pub dir_right_x: f64,
    pub dir_right_y: f64,
    pub center_orig_z: f64,
    pub center_design_z: f64,
    pub center_valid: bool,
    pub cut_area_m2: f64,
    pub fill_area_m2: f64,
    pub segment_cut_volume_m3: f64,
    pub segment_fill_volume_m3: f64,
    pub valid_width_m: f64,
    pub profile_point_count: u32,
}

/// 横断面法土方算量总摘要（与 C ABI `GeoSectionEarthworkSummary` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSectionEarthworkSummary {
    pub cut_volume_m3: f64,
    pub fill_volume_m3: f64,
    pub net_volume_m3: f64,
    pub total_alignment_length_m: f64,
    pub station_count: u32,
    pub volume_method: i32,
    pub elapsed_seconds: f64,
}

/// 土方零填挖平衡标高试算参数（与 C ABI `GeoBalanceElevationParams` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoBalanceElevationParams {
    #[serde(default = "default_balance_ratio")]
    pub cut_to_fill_ratio: f64,
    #[serde(default)]
    pub target_net_volume_m3: f64,
    #[serde(default = "default_balance_tol")]
    pub elevation_tolerance_m: f64,
    #[serde(default = "default_balance_max_iter")]
    pub max_iterations: u32,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

/// 土方零填挖平衡标高试算结果摘要（与 C ABI `GeoBalanceElevationSummary` 逐字节对齐）
#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoBalanceElevationSummary {
    pub balanced_local_z: f64,
    pub balanced_global_z: f64,
    pub cut_volume_m3: f64,
    pub fill_volume_m3: f64,
    pub effective_fill_from_cut_m3: f64,
    pub residual_volume_m3: f64,
    pub total_area_m2: f64,
    pub cut_area_m2: f64,
    pub fill_area_m2: f64,
    pub zero_area_m2: f64,
    pub min_terrain_global_z: f64,
    pub max_terrain_global_z: f64,
    pub mean_terrain_global_z: f64,
    pub iterations: u32,
    pub converged: bool,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSlopeStageSpec {
    pub stage_height: f64,
    pub slope_ratio: f64,
    pub berm_width: f64,
    pub berm_slope_ratio: f64,
}

fn default_extend_last_stage() -> bool {
    true
}

fn default_max_extension_height() -> f64 {
    500.0
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoGradingParams {
    pub direction: i32,
    pub vertical_mode: i32,
    pub use_uniform_base_elevation: bool,
    pub base_elevation: f64,
    pub auto_daylight_to_terrain: bool,
    #[serde(default = "default_extend_last_stage")]
    pub extend_last_stage_to_terrain: bool,
    #[serde(default = "default_max_extension_height")]
    pub max_extension_height: f64,
    pub cap_inward_bottom: bool,
    pub perimeter_sample_step: f64,
    pub output_tile_size: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoGradingSummary {
    pub earthwork: GeoEarthworkSummary,
    pub daylight_perimeter_m: f64,
    pub slope_surface_area_m2: f64,
    pub berm_surface_area_m2: f64,
    pub base_pad_area_m2: f64,
    pub actual_stages_used: u32,
    pub daylight_vertex_count: u32,
    pub daylight_converged: bool,
    pub elapsed_seconds: f64,
}

pub type GeoProjectHandle = *mut c_void;
pub type GeoProgressCallback = Option<extern "C" fn(f64, u64, *mut c_void) -> bool>;
pub type GeoLogCallback = Option<
    extern "C" fn(
        level: i32,
        module_name: *const c_char,
        source_location: *const c_char,
        message: *const c_char,
        user_data: *mut c_void,
    ),
>;

/// 供 Tauri 命令返回的完整方格网法算量结果载荷
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GridEarthworkFullResult {
    pub summary: GeoGridEarthworkSummary,
    pub cells: Vec<GeoGridCellDetail>,
    pub cells_truncated: bool,
    pub zero_contours: Vec<[f64; 6]>,
}

/// 单个里程桩号含三维断面折线的完整输出记录
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionStationFullRecord {
    #[serde(flatten)]
    pub summary: GeoSectionStationSummary,
    pub orig_profile_3d: Vec<[f64; 3]>,
    pub design_profile_3d: Vec<[f64; 3]>,
}

/// 供 Tauri 命令返回的完整横断面法算量结果载荷
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionEarthworkFullResult {
    pub summary: GeoSectionEarthworkSummary,
    pub stations: Vec<SectionStationFullRecord>,
}

/// 动态加载的 C++20 空间几何内核完整 C ABI 函数指针表 (v2.6.0)
///
/// 注：表内保存全部 v2.6.0 标准 C ABI 符号并在启动期强校验绑定，
/// 部分供后续阶段（如 DXF/Excel 导出与 RTC 查询）或默认构造使用的契约符号标记 `#[allow(dead_code)]`。
#[allow(dead_code)]
pub struct GeoKernelLib {
    _lib: Library,
    pub geo_get_last_error: unsafe extern "C" fn() -> *const c_char,
    pub geo_set_log_callback: Option<unsafe extern "C" fn(GeoLogCallback, *mut c_void)>,
    pub geo_install_crash_diagnostics: Option<unsafe extern "C" fn()>,
    pub geo_project_create: unsafe extern "C" fn() -> GeoProjectHandle,
    pub geo_project_destroy: unsafe extern "C" fn(GeoProjectHandle),
    pub geo_project_create_period_slot:
        unsafe extern "C" fn(GeoProjectHandle, *mut i32) -> GeoStatus,
    pub geo_project_remove_slot: unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus,
    pub geo_project_clear_all_periods: unsafe extern "C" fn(GeoProjectHandle) -> GeoStatus,
    pub geo_project_list_slots:
        unsafe extern "C" fn(GeoProjectHandle, *mut i32, u32, *mut u32) -> GeoStatus,
    pub geo_project_get_master_rtc:
        unsafe extern "C" fn(GeoProjectHandle, *mut f64, *mut bool) -> GeoStatus,
    pub geo_default_dat_load_params: unsafe extern "C" fn() -> GeoDatLoadParams,
    pub geo_project_load_dat: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const c_char,
        *const GeoDatLoadParams,
        GeoProgressCallback,
        *mut c_void,
        *mut GeoDatSummary,
    ) -> GeoStatus,
    pub geo_project_load_sjw: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const c_char,
        f64,
        *mut GeoSjwImportSummary,
    ) -> GeoStatus,
    pub geo_project_export_sjw: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const c_char,
        *mut GeoSjwExportSummary,
    ) -> GeoStatus,
    pub geo_default_octree_params: unsafe extern "C" fn() -> GeoOctreeParams,
    pub geo_project_build_octree: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const GeoOctreeParams,
        *mut GeoOctreeSummary,
    ) -> GeoStatus,
    pub geo_project_query_visible_octree_nodes: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const GeoCameraQuery,
        *mut u32,
        u32,
        *mut u32,
        *mut u64,
    ) -> GeoStatus,
    pub geo_project_fetch_octree_node_gpu_packet: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        u32,
        *mut u8,
        usize,
        *mut usize,
    ) -> GeoStatus,
    pub geo_default_tin_params: unsafe extern "C" fn() -> GeoTinParams,
    pub geo_project_build_tin: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const GeoTinParams,
        GeoProgressCallback,
        *mut c_void,
        *mut GeoTinSummary,
    ) -> GeoStatus,
    pub geo_project_query_elevation:
        unsafe extern "C" fn(GeoProjectHandle, i32, f64, f64, *mut f64, *mut f64) -> GeoStatus,
    pub geo_project_get_dirty_tin_tiles:
        unsafe extern "C" fn(GeoProjectHandle, i32, *mut u32, u32, *mut u32) -> GeoStatus,
    pub geo_project_fetch_tin_tile_gpu_packet: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        u32,
        bool,
        *mut u8,
        usize,
        *mut usize,
    ) -> GeoStatus,
    pub geo_project_select_tin_triangles_frustum: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const [f64; 4],
        bool,
        u32,
        *mut u32,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_tin_triangles_xyz: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const u32,
        u32,
        *mut f64,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_pick_tin_ray: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const f64,
        *const f64,
        *mut GeoRayHitResult,
    ) -> GeoStatus,
    pub geo_project_tin_flip_edge:
        unsafe extern "C" fn(GeoProjectHandle, i32, u32, i32, bool) -> GeoStatus,
    pub geo_project_tin_modify_vertex_z:
        unsafe extern "C" fn(GeoProjectHandle, i32, u32, f64) -> GeoStatus,
    pub geo_project_tin_insert_vertex:
        unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u16, bool, *mut u32) -> GeoStatus,
    pub geo_project_tin_insert_breakline:
        unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, u16, bool) -> GeoStatus,
    pub geo_project_tin_delete_vertex:
        unsafe extern "C" fn(GeoProjectHandle, i32, u32) -> GeoStatus,
    pub geo_project_tin_delete_triangles:
        unsafe extern "C" fn(GeoProjectHandle, i32, *const u32, u32, *mut u32) -> GeoStatus,
    pub geo_project_tin_clear: unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus,
    pub geo_project_tin_clip_polygon:
        unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, bool) -> GeoStatus,
    pub geo_project_tin_undo: unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus,
    pub geo_project_tin_redo: unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus,
    pub geo_project_tin_get_history_state:
        unsafe extern "C" fn(GeoProjectHandle, i32, *mut bool, *mut bool) -> GeoStatus,
    pub geo_project_compute_earthwork_exact: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        i32,
        *const f64,
        u32,
        u32,
        *mut GeoEarthworkSummary,
    ) -> GeoStatus,
    pub geo_project_compute_earthwork_grid: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        i32,
        f64,
        *const f64,
        u32,
        u32,
        *mut GeoEarthworkSummary,
    ) -> GeoStatus,
    // 第二阶段新增 10 个核心算量符号
    pub geo_default_grid_earthwork_params: unsafe extern "C" fn() -> GeoGridEarthworkParams,
    pub geo_project_compute_earthwork_grid_cells: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        i32,
        *const f64,
        u32,
        *const GeoGridEarthworkParams,
        *mut GeoGridEarthworkSummary,
    ) -> GeoStatus,
    pub geo_project_get_last_grid_earthwork_cells: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoGridCellDetail,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_last_grid_earthwork_zero_contours:
        unsafe extern "C" fn(GeoProjectHandle, *mut f64, u32, *mut u32) -> GeoStatus,
    pub geo_default_section_earthwork_params: unsafe extern "C" fn() -> GeoSectionEarthworkParams,
    pub geo_project_compute_earthwork_sections: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        i32,
        *const f64,
        u32,
        *const GeoSectionEarthworkParams,
        *mut GeoSectionEarthworkSummary,
    ) -> GeoStatus,
    pub geo_project_get_last_section_stations: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoSectionStationSummary,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_last_section_profile_xyz: unsafe extern "C" fn(
        GeoProjectHandle,
        u32,
        *mut f64,
        *mut f64,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_default_balance_elevation_params: unsafe extern "C" fn() -> GeoBalanceElevationParams,
    pub geo_project_solve_balance_elevation: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const f64,
        u32,
        *const GeoBalanceElevationParams,
        *mut GeoBalanceElevationSummary,
    ) -> GeoStatus,
    pub geo_project_compute_slope_grading: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const f64,
        u32,
        *const GeoSlopeStageSpec,
        u32,
        *const GeoGradingParams,
        bool,
        *mut f64,
        u32,
        *mut GeoGradingSummary,
    ) -> GeoStatus,
}

impl GeoKernelLib {
    /// 严格从当前可执行文件同级目录装载核心动态链接库并绑定全部 v2.6.0 ABI 符号
    pub fn load_auto<F>(mut log_fn: F) -> Result<Self, String>
    where
        F: FnMut(&str),
    {
        #[cfg(target_os = "windows")]
        let lib_name = "GeoKernelCore.dll";
        #[cfg(target_os = "macos")]
        let lib_name = "libGeoKernelCore.dylib";
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        let lib_name = "libGeoKernelCore.so";

        let exe_path = std::env::current_exe()
            .map_err(|e| format!("无法获取当前主程序可执行文件路径: {}", e))?;
        let exe_dir = exe_path
            .parent()
            .ok_or_else(|| "无法解析当前主程序所在父目录".to_string())?;

        let exact_dll_path = exe_dir.join(lib_name);
        log_fn(&format!(
            "正在检测核心几何内核动态库: {}",
            exact_dll_path.display()
        ));

        if !exact_dll_path.is_file() {
            return Err(format!(
                "同级目录下缺少核心几何内核动态库 {}。\n期望精确路径: {}\n请确保 {} 与主程序放在同一文件夹内。",
                lib_name,
                exact_dll_path.display(),
                lib_name
            ));
        }

        let lib = unsafe { Library::new(&exact_dll_path) }.map_err(|err| {
            format!(
                "加载同级目录核心动态库失败。\n目标路径: {}\n系统错误详情: {}",
                exact_dll_path.display(),
                err
            )
        })?;

        log_fn("核心动态库装载成功，开始绑定全部 v2.6.0 C ABI 符号...");
        let bound = unsafe { Self::bind_symbols(lib)? };
        log_fn("C++20 核心动态库全部 v2.6.0 ABI 符号绑定完成");
        Ok(bound)
    }

    unsafe fn bind_symbols(lib: Library) -> Result<Self, String> {
        macro_rules! load_sym {
            ($name:ident, $ty:ty) => {{
                let sym: Symbol<$ty> = lib
                    .get(concat!(stringify!($name), "\0").as_bytes())
                    .map_err(|e| format!("绑定内核符号 {} 失败: {}", stringify!($name), e))?;
                *sym
            }};
        }

        let log_cb_sym: Option<unsafe extern "C" fn(GeoLogCallback, *mut c_void)> = lib
            .get::<unsafe extern "C" fn(GeoLogCallback, *mut c_void)>(b"geo_set_log_callback\0")
            .ok()
            .map(|s| *s);

        let diag_sym: Option<unsafe extern "C" fn()> = lib
            .get::<unsafe extern "C" fn()>(b"geo_install_crash_diagnostics\0")
            .ok()
            .map(|s| *s);

        Ok(Self {
            geo_get_last_error: load_sym!(
                geo_get_last_error,
                unsafe extern "C" fn() -> *const c_char
            ),
            geo_set_log_callback: log_cb_sym,
            geo_install_crash_diagnostics: diag_sym,
            geo_project_create: load_sym!(
                geo_project_create,
                unsafe extern "C" fn() -> GeoProjectHandle
            ),
            geo_project_destroy: load_sym!(
                geo_project_destroy,
                unsafe extern "C" fn(GeoProjectHandle)
            ),
            geo_project_create_period_slot: load_sym!(
                geo_project_create_period_slot,
                unsafe extern "C" fn(GeoProjectHandle, *mut i32) -> GeoStatus
            ),
            geo_project_remove_slot: load_sym!(
                geo_project_remove_slot,
                unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus
            ),
            geo_project_clear_all_periods: load_sym!(
                geo_project_clear_all_periods,
                unsafe extern "C" fn(GeoProjectHandle) -> GeoStatus
            ),
            geo_project_list_slots: load_sym!(
                geo_project_list_slots,
                unsafe extern "C" fn(GeoProjectHandle, *mut i32, u32, *mut u32) -> GeoStatus
            ),
            geo_project_get_master_rtc: load_sym!(
                geo_project_get_master_rtc,
                unsafe extern "C" fn(GeoProjectHandle, *mut f64, *mut bool) -> GeoStatus
            ),
            geo_default_dat_load_params: load_sym!(
                geo_default_dat_load_params,
                unsafe extern "C" fn() -> GeoDatLoadParams
            ),
            geo_project_load_dat: load_sym!(
                geo_project_load_dat,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const c_char,
                    *const GeoDatLoadParams,
                    GeoProgressCallback,
                    *mut c_void,
                    *mut GeoDatSummary,
                ) -> GeoStatus
            ),
            geo_project_load_sjw: load_sym!(
                geo_project_load_sjw,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const c_char,
                    f64,
                    *mut GeoSjwImportSummary,
                ) -> GeoStatus
            ),
            geo_project_export_sjw: load_sym!(
                geo_project_export_sjw,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const c_char,
                    *mut GeoSjwExportSummary,
                ) -> GeoStatus
            ),
            geo_default_octree_params: load_sym!(
                geo_default_octree_params,
                unsafe extern "C" fn() -> GeoOctreeParams
            ),
            geo_project_build_octree: load_sym!(
                geo_project_build_octree,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const GeoOctreeParams,
                    *mut GeoOctreeSummary,
                ) -> GeoStatus
            ),
            geo_project_query_visible_octree_nodes: load_sym!(
                geo_project_query_visible_octree_nodes,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const GeoCameraQuery,
                    *mut u32,
                    u32,
                    *mut u32,
                    *mut u64,
                ) -> GeoStatus
            ),
            geo_project_fetch_octree_node_gpu_packet: load_sym!(
                geo_project_fetch_octree_node_gpu_packet,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    u32,
                    *mut u8,
                    usize,
                    *mut usize,
                ) -> GeoStatus
            ),
            geo_default_tin_params: load_sym!(
                geo_default_tin_params,
                unsafe extern "C" fn() -> GeoTinParams
            ),
            geo_project_build_tin: load_sym!(
                geo_project_build_tin,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const GeoTinParams,
                    GeoProgressCallback,
                    *mut c_void,
                    *mut GeoTinSummary,
                ) -> GeoStatus
            ),
            geo_project_query_elevation: load_sym!(
                geo_project_query_elevation,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    f64,
                    f64,
                    *mut f64,
                    *mut f64,
                ) -> GeoStatus
            ),
            geo_project_get_dirty_tin_tiles: load_sym!(
                geo_project_get_dirty_tin_tiles,
                unsafe extern "C" fn(GeoProjectHandle, i32, *mut u32, u32, *mut u32) -> GeoStatus
            ),
            geo_project_fetch_tin_tile_gpu_packet: load_sym!(
                geo_project_fetch_tin_tile_gpu_packet,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    u32,
                    bool,
                    *mut u8,
                    usize,
                    *mut usize,
                ) -> GeoStatus
            ),
            geo_project_select_tin_triangles_frustum: load_sym!(
                geo_project_select_tin_triangles_frustum,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const [f64; 4],
                    bool,
                    u32,
                    *mut u32,
                    u32,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_project_get_tin_triangles_xyz: load_sym!(
                geo_project_get_tin_triangles_xyz,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const u32,
                    u32,
                    *mut f64,
                    u32,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_project_pick_tin_ray: load_sym!(
                geo_project_pick_tin_ray,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const f64,
                    *const f64,
                    *mut GeoRayHitResult,
                ) -> GeoStatus
            ),
            geo_project_tin_flip_edge: load_sym!(
                geo_project_tin_flip_edge,
                unsafe extern "C" fn(GeoProjectHandle, i32, u32, i32, bool) -> GeoStatus
            ),
            geo_project_tin_modify_vertex_z: load_sym!(
                geo_project_tin_modify_vertex_z,
                unsafe extern "C" fn(GeoProjectHandle, i32, u32, f64) -> GeoStatus
            ),
            geo_project_tin_insert_vertex: load_sym!(
                geo_project_tin_insert_vertex,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const f64,
                    u16,
                    bool,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_project_tin_insert_breakline: load_sym!(
                geo_project_tin_insert_breakline,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const f64,
                    u32,
                    u16,
                    bool,
                ) -> GeoStatus
            ),
            geo_project_tin_delete_vertex: load_sym!(
                geo_project_tin_delete_vertex,
                unsafe extern "C" fn(GeoProjectHandle, i32, u32) -> GeoStatus
            ),
            geo_project_tin_delete_triangles: load_sym!(
                geo_project_tin_delete_triangles,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const u32,
                    u32,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_project_tin_clear: load_sym!(
                geo_project_tin_clear,
                unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus
            ),
            geo_project_tin_clip_polygon: load_sym!(
                geo_project_tin_clip_polygon,
                unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, bool) -> GeoStatus
            ),
            geo_project_tin_undo: load_sym!(
                geo_project_tin_undo,
                unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus
            ),
            geo_project_tin_redo: load_sym!(
                geo_project_tin_redo,
                unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus
            ),
            geo_project_tin_get_history_state: load_sym!(
                geo_project_tin_get_history_state,
                unsafe extern "C" fn(GeoProjectHandle, i32, *mut bool, *mut bool) -> GeoStatus
            ),
            geo_project_compute_earthwork_exact: load_sym!(
                geo_project_compute_earthwork_exact,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    i32,
                    *const f64,
                    u32,
                    u32,
                    *mut GeoEarthworkSummary,
                ) -> GeoStatus
            ),
            geo_project_compute_earthwork_grid: load_sym!(
                geo_project_compute_earthwork_grid,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    i32,
                    f64,
                    *const f64,
                    u32,
                    u32,
                    *mut GeoEarthworkSummary,
                ) -> GeoStatus
            ),
            geo_default_grid_earthwork_params: load_sym!(
                geo_default_grid_earthwork_params,
                unsafe extern "C" fn() -> GeoGridEarthworkParams
            ),
            geo_project_compute_earthwork_grid_cells: load_sym!(
                geo_project_compute_earthwork_grid_cells,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    i32,
                    *const f64,
                    u32,
                    *const GeoGridEarthworkParams,
                    *mut GeoGridEarthworkSummary,
                ) -> GeoStatus
            ),
            geo_project_get_last_grid_earthwork_cells: load_sym!(
                geo_project_get_last_grid_earthwork_cells,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    *mut GeoGridCellDetail,
                    u32,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_project_get_last_grid_earthwork_zero_contours: load_sym!(
                geo_project_get_last_grid_earthwork_zero_contours,
                unsafe extern "C" fn(GeoProjectHandle, *mut f64, u32, *mut u32) -> GeoStatus
            ),
            geo_default_section_earthwork_params: load_sym!(
                geo_default_section_earthwork_params,
                unsafe extern "C" fn() -> GeoSectionEarthworkParams
            ),
            geo_project_compute_earthwork_sections: load_sym!(
                geo_project_compute_earthwork_sections,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    i32,
                    *const f64,
                    u32,
                    *const GeoSectionEarthworkParams,
                    *mut GeoSectionEarthworkSummary,
                ) -> GeoStatus
            ),
            geo_project_get_last_section_stations: load_sym!(
                geo_project_get_last_section_stations,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    *mut GeoSectionStationSummary,
                    u32,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_project_get_last_section_profile_xyz: load_sym!(
                geo_project_get_last_section_profile_xyz,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    u32,
                    *mut f64,
                    *mut f64,
                    u32,
                    *mut u32,
                ) -> GeoStatus
            ),
            geo_default_balance_elevation_params: load_sym!(
                geo_default_balance_elevation_params,
                unsafe extern "C" fn() -> GeoBalanceElevationParams
            ),
            geo_project_solve_balance_elevation: load_sym!(
                geo_project_solve_balance_elevation,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const f64,
                    u32,
                    *const GeoBalanceElevationParams,
                    *mut GeoBalanceElevationSummary,
                ) -> GeoStatus
            ),
            geo_project_compute_slope_grading: load_sym!(
                geo_project_compute_slope_grading,
                unsafe extern "C" fn(
                    GeoProjectHandle,
                    i32,
                    *const f64,
                    u32,
                    *const GeoSlopeStageSpec,
                    u32,
                    *const GeoGradingParams,
                    bool,
                    *mut f64,
                    u32,
                    *mut GeoGradingSummary,
                ) -> GeoStatus
            ),
            _lib: lib,
        })
    }

    pub fn set_log_callback(&self, cb: GeoLogCallback) {
        if let Some(func) = self.geo_set_log_callback {
            unsafe {
                func(cb, ptr::null_mut());
            }
        }
    }

    pub fn install_crash_diagnostics(&self) {
        if let Some(func) = self.geo_install_crash_diagnostics {
            unsafe {
                func();
            }
        }
    }

    pub fn last_error_string(&self) -> String {
        unsafe {
            let ptr = (self.geo_get_last_error)();
            if ptr.is_null() {
                return "未知几何内核错误".to_string();
            }
            CStr::from_ptr(ptr).to_string_lossy().into_owned()
        }
    }

    pub fn check_status(&self, st: GeoStatus) -> Result<(), String> {
        if st == GeoStatus::Ok {
            Ok(())
        } else {
            Err(format!("{} [状态: {}]", self.last_error_string(), st))
        }
    }
}

/// 线程安全的工程句柄 RAII 包装器
pub struct SafeGeoProject {
    pub lib: Arc<GeoKernelLib>,
    pub handle: GeoProjectHandle,
}

unsafe impl Send for SafeGeoProject {}
unsafe impl Sync for SafeGeoProject {}

impl SafeGeoProject {
    pub fn new(lib: Arc<GeoKernelLib>) -> Result<Self, String> {
        let handle = unsafe { (lib.geo_project_create)() };
        if handle.is_null() {
            return Err(lib.last_error_string());
        }
        Ok(Self { lib, handle })
    }

    pub fn create_period_slot(&self) -> Result<i32, String> {
        let mut slot_id: i32 = -1;
        let st = unsafe { (self.lib.geo_project_create_period_slot)(self.handle, &mut slot_id) };
        self.lib.check_status(st)?;
        Ok(slot_id)
    }

    pub fn remove_slot(&self, slot: i32) -> Result<(), String> {
        let st = unsafe { (self.lib.geo_project_remove_slot)(self.handle, slot) };
        self.lib.check_status(st)
    }

    pub fn clear_all_periods(&self) -> Result<(), String> {
        let st = unsafe { (self.lib.geo_project_clear_all_periods)(self.handle) };
        self.lib.check_status(st)
    }

    pub fn list_slots(&self) -> Result<Vec<i32>, String> {
        let mut count: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_list_slots)(self.handle, ptr::null_mut(), 0, &mut count)
        };
        self.lib.check_status(st1)?;
        let mut ids = vec![0i32; count as usize];
        if count > 0 {
            let st2 = unsafe {
                (self.lib.geo_project_list_slots)(
                    self.handle,
                    ids.as_mut_ptr(),
                    count,
                    &mut count,
                )
            };
            self.lib.check_status(st2)?;
        }
        Ok(ids)
    }

    /// 获取工程级全局统一主 RTC 坐标原点（若尚未导入任何期数则返回 None）
    #[allow(dead_code)]
    pub fn get_master_rtc(&self) -> Result<Option<[f64; 3]>, String> {
        let mut origin = [0.0f64; 3];
        let mut initialized = false;
        let st = unsafe {
            (self.lib.geo_project_get_master_rtc)(
                self.handle,
                origin.as_mut_ptr(),
                &mut initialized,
            )
        };
        self.lib.check_status(st)?;
        Ok(if initialized { Some(origin) } else { None })
    }

    pub fn load_dat(
        &self,
        slot: i32,
        file_path: &str,
        coord_order: i32,
    ) -> Result<GeoDatSummary, String> {
        let c_path = CString::new(file_path).map_err(|_| "文件路径包含非法空字符".to_string())?;
        let mut params = unsafe { (self.lib.geo_default_dat_load_params)() };
        params.coord_order = coord_order;
        let mut summary = GeoDatSummary::default();
        let st = unsafe {
            (self.lib.geo_project_load_dat)(
                self.handle,
                slot,
                c_path.as_ptr(),
                &params,
                None,
                ptr::null_mut(),
                &mut summary,
            )
        };
        self.lib.check_status(st)?;
        Ok(summary)
    }

    pub fn load_sjw(
        &self,
        slot: i32,
        file_path: &str,
        tile_size: f64,
    ) -> Result<GeoSjwImportSummary, String> {
        let c_path = CString::new(file_path).map_err(|_| "SJW 文件路径包含非法空字符".to_string())?;
        let mut summary = GeoSjwImportSummary::default();
        let st = unsafe {
            (self.lib.geo_project_load_sjw)(
                self.handle,
                slot,
                c_path.as_ptr(),
                tile_size,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;
        Ok(summary)
    }

    pub fn export_sjw(
        &self,
        slot: i32,
        file_path: &str,
    ) -> Result<GeoSjwExportSummary, String> {
        let c_path = CString::new(file_path).map_err(|_| "SJW 导出路径包含非法空字符".to_string())?;
        let mut summary = GeoSjwExportSummary::default();
        let st = unsafe {
            (self.lib.geo_project_export_sjw)(
                self.handle,
                slot,
                c_path.as_ptr(),
                &mut summary,
            )
        };
        self.lib.check_status(st)?;
        Ok(summary)
    }

    pub fn select_tin_triangles_frustum(
        &self,
        slot: i32,
        planes: &[[f64; 4]; 4],
        crossing_mode: bool,
        max_results: u32,
    ) -> Result<Vec<u32>, String> {
        let mut count: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_select_tin_triangles_frustum)(
                self.handle,
                slot,
                planes.as_ptr(),
                crossing_mode,
                max_results,
                ptr::null_mut(),
                0,
                &mut count,
            )
        };
        self.lib.check_status(st1)?;

        let mut ids = vec![0u32; count as usize];
        if count > 0 {
            let st2 = unsafe {
                (self.lib.geo_project_select_tin_triangles_frustum)(
                    self.handle,
                    slot,
                    planes.as_ptr(),
                    crossing_mode,
                    max_results,
                    ids.as_mut_ptr(),
                    count,
                    &mut count,
                )
            };
            self.lib.check_status(st2)?;
            ids.truncate(count as usize);
        }
        Ok(ids)
    }

    pub fn get_tin_triangles_xyz(
        &self,
        slot: i32,
        triangle_ids: &[u32],
    ) -> Result<Vec<f64>, String> {
        if triangle_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut valid_tris: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_get_tin_triangles_xyz)(
                self.handle,
                slot,
                triangle_ids.as_ptr(),
                triangle_ids.len() as u32,
                ptr::null_mut(),
                0,
                &mut valid_tris,
            )
        };
        self.lib.check_status(st1)?;
        if valid_tris == 0 {
            return Ok(Vec::new());
        }

        let total_doubles = (valid_tris as usize) * 9;
        let mut out_xyz = vec![0.0f64; total_doubles];
        let mut copied_tris: u32 = 0;
        let st2 = unsafe {
            (self.lib.geo_project_get_tin_triangles_xyz)(
                self.handle,
                slot,
                triangle_ids.as_ptr(),
                triangle_ids.len() as u32,
                out_xyz.as_mut_ptr(),
                total_doubles as u32,
                &mut copied_tris,
            )
        };
        self.lib.check_status(st2)?;
        out_xyz.truncate((copied_tris as usize) * 9);
        Ok(out_xyz)
    }

    pub fn tin_delete_triangles(&self, slot: i32, triangle_ids: &[u32]) -> Result<u32, String> {
        if triangle_ids.is_empty() {
            return Ok(0);
        }
        let mut deleted_count: u32 = 0;
        let st = unsafe {
            (self.lib.geo_project_tin_delete_triangles)(
                self.handle,
                slot,
                triangle_ids.as_ptr(),
                triangle_ids.len() as u32,
                &mut deleted_count,
            )
        };
        self.lib.check_status(st)?;
        Ok(deleted_count)
    }

    pub fn tin_clear(&self, slot: i32) -> Result<(), String> {
        let st = unsafe { (self.lib.geo_project_tin_clear)(self.handle, slot) };
        self.lib.check_status(st)
    }

    /// 执行标准方格网法土方算量并安全提取逐格明细（受 max_detail_cells 保护防 IPC 爆栈）与零填挖分界线
    pub fn compute_earthwork_grid_cells(
        &self,
        period1_slot: i32,
        period2_slot: i32,
        roi_polygon: &[[f64; 3]],
        params: &GeoGridEarthworkParams,
        max_detail_cells: u32,
    ) -> Result<GridEarthworkFullResult, String> {
        let flat_roi: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let roi_ptr = if flat_roi.is_empty() {
            ptr::null()
        } else {
            flat_roi.as_ptr()
        };

        let mut summary = GeoGridEarthworkSummary::default();
        let st = unsafe {
            (self.lib.geo_project_compute_earthwork_grid_cells)(
                self.handle,
                period1_slot,
                period2_slot,
                roi_ptr,
                roi_polygon.len() as u32,
                params,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;

        // 两段式读取逐格明细（对超大网格安全截断回传，汇总数据仍保持全量精确值）
        let mut total_cells: u32 = 0;
        let st_c1 = unsafe {
            (self.lib.geo_project_get_last_grid_earthwork_cells)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut total_cells,
            )
        };
        self.lib.check_status(st_c1)?;

        let fetch_cells = total_cells.min(max_detail_cells.max(1));
        let cells_truncated = total_cells > fetch_cells;
        let mut cells = vec![GeoGridCellDetail::default(); fetch_cells as usize];
        if fetch_cells > 0 {
            let mut copied: u32 = 0;
            let st_c2 = unsafe {
                (self.lib.geo_project_get_last_grid_earthwork_cells)(
                    self.handle,
                    cells.as_mut_ptr(),
                    fetch_cells,
                    &mut copied,
                )
            };
            self.lib.check_status(st_c2)?;
            cells.truncate(copied as usize);
        }

        // 两段式读取零填挖分界线段
        let mut total_segs: u32 = 0;
        let st_z1 = unsafe {
            (self.lib.geo_project_get_last_grid_earthwork_zero_contours)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut total_segs,
            )
        };
        self.lib.check_status(st_z1)?;

        let fetch_segs = total_segs.min(100_000);
        let mut zero_contours: Vec<[f64; 6]> = Vec::with_capacity(fetch_segs as usize);
        if fetch_segs > 0 {
            let mut flat_segs = vec![0.0f64; (fetch_segs as usize) * 6];
            let mut copied_segs: u32 = 0;
            let st_z2 = unsafe {
                (self.lib.geo_project_get_last_grid_earthwork_zero_contours)(
                    self.handle,
                    flat_segs.as_mut_ptr(),
                    fetch_segs,
                    &mut copied_segs,
                )
            };
            self.lib.check_status(st_z2)?;
            for i in 0..(copied_segs as usize) {
                let b = i * 6;
                zero_contours.push([
                    flat_segs[b],
                    flat_segs[b + 1],
                    flat_segs[b + 2],
                    flat_segs[b + 3],
                    flat_segs[b + 4],
                    flat_segs[b + 5],
                ]);
            }
        }

        Ok(GridEarthworkFullResult {
            summary,
            cells,
            cells_truncated,
            zero_contours,
        })
    }

    /// 执行线性工程横断面法土方算量并提取全部逐桩号明细与三维断面折线
    pub fn compute_earthwork_sections(
        &self,
        period1_slot: i32,
        period2_slot: i32,
        alignment: &[[f64; 3]],
        params: &GeoSectionEarthworkParams,
    ) -> Result<SectionEarthworkFullResult, String> {
        let flat_align: Vec<f64> = alignment.iter().flat_map(|p| p.iter().copied()).collect();
        let mut summary = GeoSectionEarthworkSummary::default();
        let st = unsafe {
            (self.lib.geo_project_compute_earthwork_sections)(
                self.handle,
                period1_slot,
                period2_slot,
                flat_align.as_ptr(),
                alignment.len() as u32,
                params,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;

        // 读取全部桩号摘要列表
        let mut total_st: u32 = 0;
        let st_s1 = unsafe {
            (self.lib.geo_project_get_last_section_stations)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut total_st,
            )
        };
        self.lib.check_status(st_s1)?;

        let mut raw_stations = vec![GeoSectionStationSummary::default(); total_st as usize];
        if total_st > 0 {
            let mut copied: u32 = 0;
            let st_s2 = unsafe {
                (self.lib.geo_project_get_last_section_stations)(
                    self.handle,
                    raw_stations.as_mut_ptr(),
                    total_st,
                    &mut copied,
                )
            };
            self.lib.check_status(st_s2)?;
            raw_stations.truncate(copied as usize);
        }

        // 逐桩号提取原地面与设计面三维断面折线（超过 2000 桩时自动抽稀抽取三维线以防前端卡顿）
        let profile_stride: usize = if raw_stations.len() > 2000 {
            (raw_stations.len() + 1999) / 2000
        } else {
            1
        };

        let mut stations = Vec::with_capacity(raw_stations.len());
        for (idx, st_sum) in raw_stations.into_iter().enumerate() {
            let mut orig_profile_3d = Vec::new();
            let mut design_profile_3d = Vec::new();

            if st_sum.profile_point_count > 0 && (idx % profile_stride == 0) {
                let pt_cnt = st_sum.profile_point_count as usize;
                let mut flat_orig = vec![0.0f64; pt_cnt * 3];
                let mut flat_design = vec![0.0f64; pt_cnt * 3];
                let mut copied_pts: u32 = 0;
                let st_p = unsafe {
                    (self.lib.geo_project_get_last_section_profile_xyz)(
                        self.handle,
                        st_sum.station_index,
                        flat_orig.as_mut_ptr(),
                        flat_design.as_mut_ptr(),
                        st_sum.profile_point_count,
                        &mut copied_pts,
                    )
                };
                if st_p == GeoStatus::Ok {
                    orig_profile_3d.reserve(copied_pts as usize);
                    design_profile_3d.reserve(copied_pts as usize);
                    for k in 0..(copied_pts as usize) {
                        let b = k * 3;
                        orig_profile_3d.push([flat_orig[b], flat_orig[b + 1], flat_orig[b + 2]]);
                        design_profile_3d
                            .push([flat_design[b], flat_design[b + 1], flat_design[b + 2]]);
                    }
                }
            }

            stations.push(SectionStationFullRecord {
                summary: st_sum,
                orig_profile_3d,
                design_profile_3d,
            });
        }

        Ok(SectionEarthworkFullResult { summary, stations })
    }

    /// 执行场地平场土方零填挖平衡标高自动试算
    pub fn solve_balance_elevation(
        &self,
        terrain_slot: i32,
        roi_polygon: &[[f64; 3]],
        params: &GeoBalanceElevationParams,
    ) -> Result<GeoBalanceElevationSummary, String> {
        let flat_roi: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let roi_ptr = if flat_roi.is_empty() {
            ptr::null()
        } else {
            flat_roi.as_ptr()
        };
        let mut summary = GeoBalanceElevationSummary::default();
        let st = unsafe {
            (self.lib.geo_project_solve_balance_elevation)(
                self.handle,
                terrain_slot,
                roi_ptr,
                roi_polygon.len() as u32,
                params,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;
        Ok(summary)
    }

    pub fn fetch_octree_packet(&self, slot: i32, node_id: u32) -> Result<Vec<u8>, String> {
        let mut byte_size: usize = 0;
        let st1 = unsafe {
            (self.lib.geo_project_fetch_octree_node_gpu_packet)(
                self.handle,
                slot,
                node_id,
                ptr::null_mut(),
                0,
                &mut byte_size,
            )
        };
        self.lib.check_status(st1)?;
        let mut buf = vec![0u8; byte_size];
        if byte_size > 0 {
            let st2 = unsafe {
                (self.lib.geo_project_fetch_octree_node_gpu_packet)(
                    self.handle,
                    slot,
                    node_id,
                    buf.as_mut_ptr(),
                    buf.len(),
                    &mut byte_size,
                )
            };
            self.lib.check_status(st2)?;
        }
        Ok(buf)
    }

    pub fn fetch_tin_tile_packet(
        &self,
        slot: i32,
        tile_index: u32,
        clear_dirty: bool,
    ) -> Result<Vec<u8>, String> {
        let mut byte_size: usize = 0;
        let st1 = unsafe {
            (self.lib.geo_project_fetch_tin_tile_gpu_packet)(
                self.handle,
                slot,
                tile_index,
                false,
                ptr::null_mut(),
                0,
                &mut byte_size,
            )
        };
        self.lib.check_status(st1)?;
        let mut buf = vec![0u8; byte_size];
        if byte_size > 0 {
            let st2 = unsafe {
                (self.lib.geo_project_fetch_tin_tile_gpu_packet)(
                    self.handle,
                    slot,
                    tile_index,
                    clear_dirty,
                    buf.as_mut_ptr(),
                    buf.len(),
                    &mut byte_size,
                )
            };
            self.lib.check_status(st2)?;
        }
        Ok(buf)
    }
}

impl Drop for SafeGeoProject {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                (self.lib.geo_project_destroy)(self.handle);
            }
            self.handle = ptr::null_mut();
        }
    }
}

