//! 空间几何内核 `GeoKernelCore` (v2.8.0) FFI 数据契约与高层 IPC 序列化 DTO 定义模块
//!
//! 模块化职责说明：
//!   本模块独立承载全部与 `include/geo_kernel/geo_kernel_c_api.h` (v2.8.0) 逐字节对齐的
//!   `#[repr(C)]` 内存布局结构体、跨语言枚举状态码及供 Tauri IPC 通信使用的高层 Serde DTO，
//!   使 `kernel_ffi.rs` 专注于动态库装载与安全调用封装，避免单文件过度膨胀。
//!
//! 安全性保障：
//!   1. 针对包含定长数组 `[c_char; 128]` / `[c_char; 160]` 的结构体手动实现 `Default`，
//!      规避 Rust 标准库仅对长度 `<= 32` 的数组自动派生 `Default` 的限制；
//!   2. 提供零 `unsafe` 的 `fixed_c_char_array_to_string()` 安全解码函数，即使底层 C 缓冲区
//!      未以 `\0` 结尾也绝对不会发生越界读取或无效 UTF-8 崩溃。

use serde::{Deserialize, Serialize};
use std::fmt;
use std::os::raw::{c_char, c_void};

/// 3D 填挖高差热力网格紧凑二进制协议魔数（小端序 ASCII "GHTM"）
pub const HEATMAP_BINARY_MAGIC: u32 = 0x4D54_4847;
/// 3D 热力网格二进制协议版本号
pub const HEATMAP_BINARY_VERSION: u32 = 1;

/// 将定长 C 字符数组安全转换为 Rust UTF-8 字符串（零 unsafe、防缺失 '\0' 越界）
pub fn fixed_c_char_array_to_string(buf: &[c_char]) -> String {
    let bytes: Vec<u8> = buf
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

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

// ==============================================================================
// Serde 缺省值辅助函数集（保障前后端版本演进平滑兼容）
// ==============================================================================

fn default_zero_u32() -> u32 {
    0
}
fn default_true_bool() -> bool {
    true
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
fn default_balance_ratio() -> f64 {
    1.0
}
fn default_balance_tol() -> f64 {
    1e-4
}
fn default_balance_max_iter() -> u32 {
    64
}
fn default_extend_last_stage() -> bool {
    true
}
fn default_max_extension_height() -> f64 {
    500.0
}
fn default_profile_step() -> f64 {
    0.5
}
fn default_profile_max_samples() -> u32 {
    4096
}
fn default_heatmap_max_cells() -> u32 {
    90_000
}
fn default_heatmap_zero_band() -> f64 {
    0.05
}
fn default_heatmap_z_lift() -> f64 {
    0.08
}
fn default_contour_interval() -> f64 {
    1.0
}
fn default_contour_major_every() -> u32 {
    5
}
fn default_dxf_arc_step() -> f64 {
    1.0
}
fn default_dxf_max_entities() -> u32 {
    50_000
}
fn default_strata_step() -> f64 {
    1.0
}
fn default_hydro_max_cells() -> u32 {
    90_000
}
fn default_hydro_min_depth() -> f64 {
    0.05
}
fn default_hydro_min_area() -> f64 {
    2.0
}
fn default_hydro_max_arrows() -> u32 {
    3500
}
fn default_water_drop_step() -> f64 {
    0.5
}
fn default_water_drop_max_steps() -> u32 {
    2000
}
fn default_water_drop_min_slope() -> f64 {
    1e-4
}
fn default_neg_one_i32() -> i32 {
    -1
}

// ==============================================================================
// 一、基础点云、SJW 三角网、八叉树与射线拾取 FFI 结构体
// ==============================================================================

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

// ==============================================================================
// 二、第二阶段：四大土方算量引擎与多级放坡 FFI 结构体
// ==============================================================================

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

// ==============================================================================
// 三、第三阶段：多期实时剖面对比、3D 红蓝热力图与分层 DXF 导出 FFI 结构体
// ==============================================================================

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoProfileSampleParams {
    #[serde(default = "default_profile_step")]
    pub sample_step_m: f64,
    #[serde(default = "default_true_bool")]
    pub include_polyline_vertices: bool,
    #[serde(default = "default_profile_max_samples")]
    pub max_samples: u32,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoProfileSummary {
    pub total_length_m: f64,
    pub effective_sample_step_m: f64,
    pub sample_count: u32,
    pub series_count: u32,
    pub has_pair_comparison: bool,
    pub pair_cut_area_m2: f64,
    pub pair_fill_area_m2: f64,
    pub pair_max_cut_depth_m: f64,
    pub pair_max_fill_height_m: f64,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoProfileSeriesMeta {
    pub slot_id: i32,
    pub valid_count: u32,
    pub min_global_z: f64,
    pub max_global_z: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoHeatmapParams {
    #[serde(default)]
    pub grid_step_m: f64,
    #[serde(default = "default_heatmap_max_cells")]
    pub max_grid_cells: u32,
    #[serde(default = "default_heatmap_zero_band")]
    pub zero_band_threshold_m: f64,
    #[serde(default = "default_heatmap_z_lift")]
    pub z_lift_m: f64,
    #[serde(default)]
    pub use_uniform_design_elevation: bool,
    #[serde(default)]
    pub design_elevation_local_z: f64,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoHeatmapSummary {
    pub vertex_count: u32,
    pub triangle_count: u32,
    pub grid_cols: u32,
    pub grid_rows: u32,
    pub effective_grid_step_m: f64,
    pub min_delta_z_m: f64,
    pub max_delta_z_m: f64,
    pub p05_delta_z_m: f64,
    pub p95_delta_z_m: f64,
    pub mean_delta_z_m: f64,
    pub cut_area_m2: f64,
    pub fill_area_m2: f64,
    pub zero_area_m2: f64,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoDxfCadEntityDesc {
    pub kind: i32,
    pub closed: bool,
    pub utf8_name: *const c_char,
    pub point_offset: u32,
    pub point_count: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoDxfExportParams {
    #[serde(default = "default_true_bool")]
    pub export_tin_3dface: bool,
    #[serde(default = "default_true_bool")]
    pub export_contours: bool,
    #[serde(default = "default_contour_interval")]
    pub contour_interval_m: f64,
    #[serde(default = "default_contour_major_every")]
    pub contour_major_every: u32,
    #[serde(default = "default_true_bool")]
    pub export_grid_earthwork: bool,
    #[serde(default = "default_true_bool")]
    pub export_grid_annotations: bool,
    #[serde(default = "default_true_bool")]
    pub export_section_earthwork: bool,
    #[serde(default = "default_true_bool")]
    pub export_grading_surface: bool,
    #[serde(default = "default_true_bool")]
    pub export_cad_vectors: bool,
    #[serde(default)]
    pub text_height_m: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoDxfExportSummary {
    pub total_entities_written: u64,
    pub tin_faces_written: u64,
    pub contour_segments_written: u64,
    pub grid_cells_written: u64,
    pub section_sheets_written: u64,
    pub cad_entities_written: u64,
    pub bytes_written: u64,
    pub elapsed_seconds: f64,
}

// ==============================================================================
// 四、第四阶段：DXF 双向导入、多地层土石方剥离、水文排水与 3D 表面积量测 FFI 结构体
// ==============================================================================

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoDxfImportParams {
    pub arc_tessellate_step_m: f64,
    pub import_points: bool,
    pub import_polylines: bool,
    pub utf8_layer_filter: *const c_char,
    pub max_entities: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoDxfImportedVertexC {
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub bulge: f64,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub struct GeoDxfImportedEntityInfo {
    pub kind: i32,
    pub closed: bool,
    pub constant_local_z: f64,
    pub vertex_offset: u32,
    pub vertex_count: u32,
    pub layer_name: [c_char; 128],
    pub display_name: [c_char; 160],
}

impl Default for GeoDxfImportedEntityInfo {
    fn default() -> Self {
        Self {
            kind: 1,
            closed: false,
            constant_local_z: 0.0,
            vertex_offset: 0,
            vertex_count: 0,
            layer_name: [0; 128],
            display_name: [0; 160],
        }
    }
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoDxfImportSummary {
    pub file_bytes: u64,
    pub total_entities: u32,
    pub total_vertices: u32,
    pub point_count: u32,
    pub pline_count: u32,
    pub poly3d_count: u32,
    pub skipped_entities: u32,
    pub truncated_by_limit: bool,
    pub rtc_origin: [f64; 3],
    pub local_min: [f64; 3],
    pub local_max: [f64; 3],
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone)]
pub struct GeoStratumLayerInput {
    pub utf8_name: *const c_char,
    pub bottom_tin_slot: i32,
    pub thickness_m: f64,
    pub unit_price_cny: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoStrataEarthworkParams {
    #[serde(default = "default_strata_step")]
    pub grid_step_m: f64,
    #[serde(default)]
    pub use_uniform_design_elevation: bool,
    #[serde(default)]
    pub design_elevation_local_z: f64,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub struct GeoStratumLayerSummary {
    pub layer_index: u32,
    pub name: [c_char; 128],
    pub cut_volume_m3: f64,
    pub cut_area_m2: f64,
    pub avg_cut_thickness_m: f64,
    pub max_cut_thickness_m: f64,
    pub volume_ratio_pct: f64,
    pub unit_price_cny: f64,
    pub estimated_cost_cny: f64,
}

impl Default for GeoStratumLayerSummary {
    fn default() -> Self {
        Self {
            layer_index: 0,
            name: [0; 128],
            cut_volume_m3: 0.0,
            cut_area_m2: 0.0,
            avg_cut_thickness_m: 0.0,
            max_cut_thickness_m: 0.0,
            volume_ratio_pct: 0.0,
            unit_price_cny: 0.0,
            estimated_cost_cny: 0.0,
        }
    }
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoStrataEarthworkSummary {
    pub total_cut_volume_m3: f64,
    pub total_fill_volume_m3: f64,
    pub total_net_volume_m3: f64,
    pub total_overlap_area_m2: f64,
    pub total_estimated_cost_cny: f64,
    pub effective_grid_step_m: f64,
    pub sampled_cells: u64,
    pub layer_count: u32,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoHydrologyParams {
    #[serde(default)]
    pub grid_step_m: f64,
    #[serde(default = "default_hydro_max_cells")]
    pub max_grid_cells: u32,
    #[serde(default = "default_hydro_min_depth")]
    pub min_pond_depth_m: f64,
    #[serde(default = "default_hydro_min_area")]
    pub min_pond_area_m2: f64,
    #[serde(default = "default_hydro_max_arrows")]
    pub max_flow_arrows: u32,
    #[serde(default = "default_zero_u32")]
    pub thread_count: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoPondingBasinSummary {
    pub basin_id: u32,
    pub lowest_local_pos: [f64; 3],
    pub centroid_local_pos: [f64; 3],
    pub spill_elevation_local_z: f64,
    pub max_depth_m: f64,
    pub avg_depth_m: f64,
    pub area_m2: f64,
    pub storage_volume_m3: f64,
    pub cell_count: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoFlowArrowSegment {
    pub start_xyz: [f64; 3],
    pub end_xyz: [f64; 3],
    pub slope_pct: f64,
    pub flow_accum_cells: u32,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoHydrologySummary {
    pub grid_cols: u32,
    pub grid_rows: u32,
    pub effective_grid_step_m: f64,
    pub valid_cell_count: u32,
    pub ponding_basin_count: u32,
    pub flow_arrow_count: u32,
    pub pond_outline_segment_count: u32,
    pub total_ponding_area_m2: f64,
    pub total_ponding_volume_m3: f64,
    pub max_ponding_depth_m: f64,
    pub mean_slope_pct: f64,
    pub flat_area_ratio_pct: f64,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoWaterDropParams {
    #[serde(default = "default_water_drop_step")]
    pub step_length_m: f64,
    #[serde(default = "default_water_drop_max_steps")]
    pub max_steps: u32,
    #[serde(default = "default_water_drop_min_slope")]
    pub min_slope_ratio: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoWaterDropSummary {
    pub point_count: u32,
    pub total_length_2d_m: f64,
    pub total_length_3d_m: f64,
    pub total_drop_m: f64,
    pub avg_slope_pct: f64,
    pub max_slope_pct: f64,
    pub terminated_at_sink: bool,
    pub terminated_at_boundary: bool,
    pub elapsed_seconds: f64,
}

#[repr(C)]
#[derive(Debug, Copy, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSurfaceMeasureSummary {
    pub area_2d_m2: f64,
    pub surface_area_3d_m2: f64,
    pub perimeter_2d_m: f64,
    pub perimeter_3d_m: f64,
    pub min_global_z_m: f64,
    pub max_global_z_m: f64,
    pub mean_global_z_m: f64,
    pub mean_slope_deg: f64,
    pub max_slope_deg: f64,
    pub covered_triangles: u64,
    pub elapsed_seconds: f64,
}

// ==============================================================================
// 五、供 Tauri IPC 序列化与反序列化的高层 Rust 载荷 DTO
// ==============================================================================

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GridEarthworkFullResult {
    pub summary: GeoGridEarthworkSummary,
    pub cells: Vec<GeoGridCellDetail>,
    pub cells_truncated: bool,
    pub zero_contours: Vec<[f64; 6]>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionStationFullRecord {
    #[serde(flatten)]
    pub summary: GeoSectionStationSummary,
    pub orig_profile_3d: Vec<[f64; 3]>,
    pub design_profile_3d: Vec<[f64; 3]>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionEarthworkFullResult {
    pub summary: GeoSectionEarthworkSummary,
    pub stations: Vec<SectionStationFullRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSeriesFullRecord {
    pub slot_id: i32,
    pub valid_count: u32,
    pub min_global_z: f64,
    pub max_global_z: f64,
    pub local_z: Vec<Option<f64>>,
    pub global_z: Vec<Option<f64>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiPeriodProfileFullResult {
    pub summary: GeoProfileSummary,
    pub distances_m: Vec<f64>,
    pub plan_points: Vec<[f64; 3]>,
    pub series: Vec<ProfileSeriesFullRecord>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DxfCadEntityInputDto {
    pub kind: i32,
    #[serde(default)]
    pub closed: bool,
    #[serde(default)]
    pub name: String,
    pub local_points: Vec<[f64; 3]>,
}

/// 前端发起 DXF 双向导入的参数 DTO
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DxfImportParamsDto {
    #[serde(default = "default_dxf_arc_step")]
    pub arc_tessellate_step_m: f64,
    #[serde(default = "default_true_bool")]
    pub import_points: bool,
    #[serde(default = "default_true_bool")]
    pub import_polylines: bool,
    #[serde(default)]
    pub layer_filter: String,
    #[serde(default = "default_dxf_max_entities")]
    pub max_entities: u32,
}

/// 单个从 DXF 导入的标准化实体（供前端直接注入 CAD 引擎）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DxfImportedEntityRecordDto {
    pub kind: i32,
    pub closed: bool,
    pub constant_local_z: f64,
    pub layer_name: String,
    pub display_name: String,
    pub vertices: Vec<GeoDxfImportedVertexC>,
}

/// DXF 双向导入完整返回载荷
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DxfImportFullResult {
    pub summary: GeoDxfImportSummary,
    pub entities: Vec<DxfImportedEntityRecordDto>,
}

/// 前端配置单个岩土分层的输入 DTO
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StratumLayerInputDto {
    pub name: String,
    #[serde(default = "default_neg_one_i32")]
    pub bottom_tin_slot: i32,
    #[serde(default)]
    pub thickness_m: f64,
    #[serde(default)]
    pub unit_price_cny: f64,
}

/// 单个岩土分层的计量与造价输出记录（同时供前端表格与 `.xlsx` 计算书附表 5 共享）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StratumLayerRecordDto {
    pub layer_index: u32,
    pub name: String,
    pub cut_volume_m3: f64,
    pub cut_area_m2: f64,
    pub avg_cut_thickness_m: f64,
    pub max_cut_thickness_m: f64,
    pub volume_ratio_pct: f64,
    pub unit_price_cny: f64,
    pub estimated_cost_cny: f64,
}

/// 多地层土石方剥离算量完整返回载荷
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrataEarthworkFullResult {
    pub summary: GeoStrataEarthworkSummary,
    pub layers: Vec<StratumLayerRecordDto>,
}

/// 场地水文排水分析完整返回载荷
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HydrologyAnalysisFullResult {
    pub summary: GeoHydrologySummary,
    pub ponds: Vec<GeoPondingBasinSummary>,
    pub flow_arrows: Vec<GeoFlowArrowSegment>,
    pub pond_outlines: Vec<[f64; 6]>,
}

/// 落水点三维连续径流追踪完整返回载荷
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaterDropTraceFullResult {
    pub summary: GeoWaterDropSummary,
    pub path_points: Vec<[f64; 3]>,
}

