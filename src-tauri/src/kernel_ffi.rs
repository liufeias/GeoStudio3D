//! 空间几何内核 `GeoKernelCore` 动态库 FFI 安全封装层 (v2.8.0 — 第四阶段模块化升级版)
//!
//! 模块化架构规范：
//!   - 全部 `#[repr(C)]` 数据契约与 Serde DTO 独立收敛至 `kernel_ffi_types.rs` 并通过 `pub use`
//!     无缝重导出，保持对外调用路径零破坏；
//!   - 本文件专职承载动态库同级目录严格装载、`GeoKernelLib` 全量 v2.8.0 符号绑定（共 64 项）
//!     及 `SafeGeoProject` RAII 工程句柄的线程安全方法封装；
//!   - 所有变长数组返回均严格遵循两段式缓冲区探测协议，所有字符串输入（如 DXF 图层过滤器与
//!     岩土层名称列表）均严格托管 `CString` 生命周期直至 FFI 调用完全返回，杜绝悬垂指针。

pub use crate::kernel_ffi_types::*;

use libloading::{Library, Symbol};
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::ptr;
use std::sync::Arc;

/// 动态加载的 C++20 空间几何内核完整 C ABI 函数指针表 (v2.8.0)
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
    // 第三阶段核验与出图符号
    pub geo_default_profile_sample_params: unsafe extern "C" fn() -> GeoProfileSampleParams,
    pub geo_project_sample_multi_period_profile: unsafe extern "C" fn(
        GeoProjectHandle,
        *const i32,
        u32,
        *const f64,
        u32,
        *const GeoProfileSampleParams,
        *mut GeoProfileSummary,
    ) -> GeoStatus,
    pub geo_project_get_last_profile_geometry: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut f64,
        *mut f64,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_last_profile_series: unsafe extern "C" fn(
        GeoProjectHandle,
        u32,
        *mut GeoProfileSeriesMeta,
        *mut f64,
        *mut f64,
        *mut u8,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_default_heatmap_params: unsafe extern "C" fn() -> GeoHeatmapParams,
    pub geo_project_generate_cutfill_heatmap: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        i32,
        *const f64,
        u32,
        *const GeoHeatmapParams,
        *mut GeoHeatmapSummary,
    ) -> GeoStatus,
    pub geo_project_get_last_heatmap_buffers: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut f32,
        *mut f32,
        u32,
        *mut u32,
        *mut u32,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_default_dxf_export_params: unsafe extern "C" fn() -> GeoDxfExportParams,
    pub geo_project_export_dxf: unsafe extern "C" fn(
        GeoProjectHandle,
        *const c_char,
        i32,
        *const GeoDxfExportParams,
        *const GeoDxfCadEntityDesc,
        u32,
        *const f64,
        u32,
        *mut GeoDxfExportSummary,
    ) -> GeoStatus,
    // 第四阶段深化分析符号（DXF 导入 / 多地层剥离 / 水文分析 / 落水径流 / 3D 表面积量测）
    pub geo_default_dxf_import_params: unsafe extern "C" fn() -> GeoDxfImportParams,
    pub geo_project_import_dxf: unsafe extern "C" fn(
        GeoProjectHandle,
        *const c_char,
        *const GeoDxfImportParams,
        *mut GeoDxfImportSummary,
    ) -> GeoStatus,
    pub geo_project_get_last_dxf_import_entities: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoDxfImportedEntityInfo,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_last_dxf_import_vertices: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoDxfImportedVertexC,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_default_strata_earthwork_params: unsafe extern "C" fn() -> GeoStrataEarthworkParams,
    pub geo_project_compute_strata_earthwork: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        i32,
        *const f64,
        u32,
        *const GeoStratumLayerInput,
        u32,
        *const GeoStrataEarthworkParams,
        *mut GeoStrataEarthworkSummary,
    ) -> GeoStatus,
    pub geo_project_get_last_strata_layers: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoStratumLayerSummary,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_default_hydrology_params: unsafe extern "C" fn() -> GeoHydrologyParams,
    pub geo_project_analyze_hydrology: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const f64,
        u32,
        *const GeoHydrologyParams,
        *mut GeoHydrologySummary,
    ) -> GeoStatus,
    pub geo_project_get_last_hydrology_ponds: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoPondingBasinSummary,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_last_hydrology_flow_arrows: unsafe extern "C" fn(
        GeoProjectHandle,
        *mut GeoFlowArrowSegment,
        u32,
        *mut u32,
    ) -> GeoStatus,
    pub geo_project_get_last_hydrology_pond_outlines:
        unsafe extern "C" fn(GeoProjectHandle, *mut f64, u32, *mut u32) -> GeoStatus,
    pub geo_default_water_drop_params: unsafe extern "C" fn() -> GeoWaterDropParams,
    pub geo_project_trace_water_drop: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const f64,
        *const GeoWaterDropParams,
        *mut f64,
        u32,
        *mut GeoWaterDropSummary,
    ) -> GeoStatus,
    pub geo_project_measure_polygon_surface: unsafe extern "C" fn(
        GeoProjectHandle,
        i32,
        *const f64,
        u32,
        *mut GeoSurfaceMeasureSummary,
    ) -> GeoStatus,
}

impl GeoKernelLib {
    /// 严格从当前可执行文件同级目录装载核心动态链接库并绑定全部 v2.8.0 ABI 符号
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

        log_fn("核心动态库装载成功，开始绑定全部 v2.8.0 C ABI 符号...");
        let bound = unsafe { Self::bind_symbols(lib)? };
        log_fn("C++20 核心动态库全部 v2.8.0 ABI 符号绑定完成");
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

        let log_cb_sym = lib
            .get::<unsafe extern "C" fn(GeoLogCallback, *mut c_void)>(b"geo_set_log_callback\0")
            .ok()
            .map(|s| *s);
        let diag_sym = lib
            .get::<unsafe extern "C" fn()>(b"geo_install_crash_diagnostics\0")
            .ok()
            .map(|s| *s);

        Ok(Self {
            geo_get_last_error: load_sym!(geo_get_last_error, unsafe extern "C" fn() -> *const c_char),
            geo_set_log_callback: log_cb_sym,
            geo_install_crash_diagnostics: diag_sym,
            geo_project_create: load_sym!(geo_project_create, unsafe extern "C" fn() -> GeoProjectHandle),
            geo_project_destroy: load_sym!(geo_project_destroy, unsafe extern "C" fn(GeoProjectHandle)),
            geo_project_create_period_slot: load_sym!(geo_project_create_period_slot, unsafe extern "C" fn(GeoProjectHandle, *mut i32) -> GeoStatus),
            geo_project_remove_slot: load_sym!(geo_project_remove_slot, unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus),
            geo_project_clear_all_periods: load_sym!(geo_project_clear_all_periods, unsafe extern "C" fn(GeoProjectHandle) -> GeoStatus),
            geo_project_list_slots: load_sym!(geo_project_list_slots, unsafe extern "C" fn(GeoProjectHandle, *mut i32, u32, *mut u32) -> GeoStatus),
            geo_project_get_master_rtc: load_sym!(geo_project_get_master_rtc, unsafe extern "C" fn(GeoProjectHandle, *mut f64, *mut bool) -> GeoStatus),
            geo_default_dat_load_params: load_sym!(geo_default_dat_load_params, unsafe extern "C" fn() -> GeoDatLoadParams),
            geo_project_load_dat: load_sym!(geo_project_load_dat, unsafe extern "C" fn(GeoProjectHandle, i32, *const c_char, *const GeoDatLoadParams, GeoProgressCallback, *mut c_void, *mut GeoDatSummary) -> GeoStatus),
            geo_project_load_sjw: load_sym!(geo_project_load_sjw, unsafe extern "C" fn(GeoProjectHandle, i32, *const c_char, f64, *mut GeoSjwImportSummary) -> GeoStatus),
            geo_project_export_sjw: load_sym!(geo_project_export_sjw, unsafe extern "C" fn(GeoProjectHandle, i32, *const c_char, *mut GeoSjwExportSummary) -> GeoStatus),
            geo_default_octree_params: load_sym!(geo_default_octree_params, unsafe extern "C" fn() -> GeoOctreeParams),
            geo_project_build_octree: load_sym!(geo_project_build_octree, unsafe extern "C" fn(GeoProjectHandle, i32, *const GeoOctreeParams, *mut GeoOctreeSummary) -> GeoStatus),
            geo_project_query_visible_octree_nodes: load_sym!(geo_project_query_visible_octree_nodes, unsafe extern "C" fn(GeoProjectHandle, i32, *const GeoCameraQuery, *mut u32, u32, *mut u32, *mut u64) -> GeoStatus),
            geo_project_fetch_octree_node_gpu_packet: load_sym!(geo_project_fetch_octree_node_gpu_packet, unsafe extern "C" fn(GeoProjectHandle, i32, u32, *mut u8, usize, *mut usize) -> GeoStatus),
            geo_default_tin_params: load_sym!(geo_default_tin_params, unsafe extern "C" fn() -> GeoTinParams),
            geo_project_build_tin: load_sym!(geo_project_build_tin, unsafe extern "C" fn(GeoProjectHandle, i32, *const GeoTinParams, GeoProgressCallback, *mut c_void, *mut GeoTinSummary) -> GeoStatus),
            geo_project_query_elevation: load_sym!(geo_project_query_elevation, unsafe extern "C" fn(GeoProjectHandle, i32, f64, f64, *mut f64, *mut f64) -> GeoStatus),
            geo_project_get_dirty_tin_tiles: load_sym!(geo_project_get_dirty_tin_tiles, unsafe extern "C" fn(GeoProjectHandle, i32, *mut u32, u32, *mut u32) -> GeoStatus),
            geo_project_fetch_tin_tile_gpu_packet: load_sym!(geo_project_fetch_tin_tile_gpu_packet, unsafe extern "C" fn(GeoProjectHandle, i32, u32, bool, *mut u8, usize, *mut usize) -> GeoStatus),
            geo_project_select_tin_triangles_frustum: load_sym!(geo_project_select_tin_triangles_frustum, unsafe extern "C" fn(GeoProjectHandle, i32, *const [f64; 4], bool, u32, *mut u32, u32, *mut u32) -> GeoStatus),
            geo_project_get_tin_triangles_xyz: load_sym!(geo_project_get_tin_triangles_xyz, unsafe extern "C" fn(GeoProjectHandle, i32, *const u32, u32, *mut f64, u32, *mut u32) -> GeoStatus),
            geo_project_pick_tin_ray: load_sym!(geo_project_pick_tin_ray, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, *const f64, *mut GeoRayHitResult) -> GeoStatus),
            geo_project_tin_flip_edge: load_sym!(geo_project_tin_flip_edge, unsafe extern "C" fn(GeoProjectHandle, i32, u32, i32, bool) -> GeoStatus),
            geo_project_tin_modify_vertex_z: load_sym!(geo_project_tin_modify_vertex_z, unsafe extern "C" fn(GeoProjectHandle, i32, u32, f64) -> GeoStatus),
            geo_project_tin_insert_vertex: load_sym!(geo_project_tin_insert_vertex, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u16, bool, *mut u32) -> GeoStatus),
            geo_project_tin_insert_breakline: load_sym!(geo_project_tin_insert_breakline, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, u16, bool) -> GeoStatus),
            geo_project_tin_delete_vertex: load_sym!(geo_project_tin_delete_vertex, unsafe extern "C" fn(GeoProjectHandle, i32, u32) -> GeoStatus),
            geo_project_tin_delete_triangles: load_sym!(geo_project_tin_delete_triangles, unsafe extern "C" fn(GeoProjectHandle, i32, *const u32, u32, *mut u32) -> GeoStatus),
            geo_project_tin_clear: load_sym!(geo_project_tin_clear, unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus),
            geo_project_tin_clip_polygon: load_sym!(geo_project_tin_clip_polygon, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, bool) -> GeoStatus),
            geo_project_tin_undo: load_sym!(geo_project_tin_undo, unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus),
            geo_project_tin_redo: load_sym!(geo_project_tin_redo, unsafe extern "C" fn(GeoProjectHandle, i32) -> GeoStatus),
            geo_project_tin_get_history_state: load_sym!(geo_project_tin_get_history_state, unsafe extern "C" fn(GeoProjectHandle, i32, *mut bool, *mut bool) -> GeoStatus),
            geo_project_compute_earthwork_exact: load_sym!(geo_project_compute_earthwork_exact, unsafe extern "C" fn(GeoProjectHandle, i32, i32, *const f64, u32, u32, *mut GeoEarthworkSummary) -> GeoStatus),
            geo_project_compute_earthwork_grid: load_sym!(geo_project_compute_earthwork_grid, unsafe extern "C" fn(GeoProjectHandle, i32, i32, f64, *const f64, u32, u32, *mut GeoEarthworkSummary) -> GeoStatus),
            geo_default_grid_earthwork_params: load_sym!(geo_default_grid_earthwork_params, unsafe extern "C" fn() -> GeoGridEarthworkParams),
            geo_project_compute_earthwork_grid_cells: load_sym!(geo_project_compute_earthwork_grid_cells, unsafe extern "C" fn(GeoProjectHandle, i32, i32, *const f64, u32, *const GeoGridEarthworkParams, *mut GeoGridEarthworkSummary) -> GeoStatus),
            geo_project_get_last_grid_earthwork_cells: load_sym!(geo_project_get_last_grid_earthwork_cells, unsafe extern "C" fn(GeoProjectHandle, *mut GeoGridCellDetail, u32, *mut u32) -> GeoStatus),
            geo_project_get_last_grid_earthwork_zero_contours: load_sym!(geo_project_get_last_grid_earthwork_zero_contours, unsafe extern "C" fn(GeoProjectHandle, *mut f64, u32, *mut u32) -> GeoStatus),
            geo_default_section_earthwork_params: load_sym!(geo_default_section_earthwork_params, unsafe extern "C" fn() -> GeoSectionEarthworkParams),
            geo_project_compute_earthwork_sections: load_sym!(geo_project_compute_earthwork_sections, unsafe extern "C" fn(GeoProjectHandle, i32, i32, *const f64, u32, *const GeoSectionEarthworkParams, *mut GeoSectionEarthworkSummary) -> GeoStatus),
            geo_project_get_last_section_stations: load_sym!(geo_project_get_last_section_stations, unsafe extern "C" fn(GeoProjectHandle, *mut GeoSectionStationSummary, u32, *mut u32) -> GeoStatus),
            geo_project_get_last_section_profile_xyz: load_sym!(geo_project_get_last_section_profile_xyz, unsafe extern "C" fn(GeoProjectHandle, u32, *mut f64, *mut f64, u32, *mut u32) -> GeoStatus),
            geo_default_balance_elevation_params: load_sym!(geo_default_balance_elevation_params, unsafe extern "C" fn() -> GeoBalanceElevationParams),
            geo_project_solve_balance_elevation: load_sym!(geo_project_solve_balance_elevation, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, *const GeoBalanceElevationParams, *mut GeoBalanceElevationSummary) -> GeoStatus),
            geo_project_compute_slope_grading: load_sym!(geo_project_compute_slope_grading, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, *const GeoSlopeStageSpec, u32, *const GeoGradingParams, bool, *mut f64, u32, *mut GeoGradingSummary) -> GeoStatus),
            geo_default_profile_sample_params: load_sym!(geo_default_profile_sample_params, unsafe extern "C" fn() -> GeoProfileSampleParams),
            geo_project_sample_multi_period_profile: load_sym!(geo_project_sample_multi_period_profile, unsafe extern "C" fn(GeoProjectHandle, *const i32, u32, *const f64, u32, *const GeoProfileSampleParams, *mut GeoProfileSummary) -> GeoStatus),
            geo_project_get_last_profile_geometry: load_sym!(geo_project_get_last_profile_geometry, unsafe extern "C" fn(GeoProjectHandle, *mut f64, *mut f64, u32, *mut u32) -> GeoStatus),
            geo_project_get_last_profile_series: load_sym!(geo_project_get_last_profile_series, unsafe extern "C" fn(GeoProjectHandle, u32, *mut GeoProfileSeriesMeta, *mut f64, *mut f64, *mut u8, u32, *mut u32) -> GeoStatus),
            geo_default_heatmap_params: load_sym!(geo_default_heatmap_params, unsafe extern "C" fn() -> GeoHeatmapParams),
            geo_project_generate_cutfill_heatmap: load_sym!(geo_project_generate_cutfill_heatmap, unsafe extern "C" fn(GeoProjectHandle, i32, i32, *const f64, u32, *const GeoHeatmapParams, *mut GeoHeatmapSummary) -> GeoStatus),
            geo_project_get_last_heatmap_buffers: load_sym!(geo_project_get_last_heatmap_buffers, unsafe extern "C" fn(GeoProjectHandle, *mut f32, *mut f32, u32, *mut u32, *mut u32, u32, *mut u32) -> GeoStatus),
            geo_default_dxf_export_params: load_sym!(geo_default_dxf_export_params, unsafe extern "C" fn() -> GeoDxfExportParams),
            geo_project_export_dxf: load_sym!(geo_project_export_dxf, unsafe extern "C" fn(GeoProjectHandle, *const c_char, i32, *const GeoDxfExportParams, *const GeoDxfCadEntityDesc, u32, *const f64, u32, *mut GeoDxfExportSummary) -> GeoStatus),
            geo_default_dxf_import_params: load_sym!(geo_default_dxf_import_params, unsafe extern "C" fn() -> GeoDxfImportParams),
            geo_project_import_dxf: load_sym!(geo_project_import_dxf, unsafe extern "C" fn(GeoProjectHandle, *const c_char, *const GeoDxfImportParams, *mut GeoDxfImportSummary) -> GeoStatus),
            geo_project_get_last_dxf_import_entities: load_sym!(geo_project_get_last_dxf_import_entities, unsafe extern "C" fn(GeoProjectHandle, *mut GeoDxfImportedEntityInfo, u32, *mut u32) -> GeoStatus),
            geo_project_get_last_dxf_import_vertices: load_sym!(geo_project_get_last_dxf_import_vertices, unsafe extern "C" fn(GeoProjectHandle, *mut GeoDxfImportedVertexC, u32, *mut u32) -> GeoStatus),
            geo_default_strata_earthwork_params: load_sym!(geo_default_strata_earthwork_params, unsafe extern "C" fn() -> GeoStrataEarthworkParams),
            geo_project_compute_strata_earthwork: load_sym!(geo_project_compute_strata_earthwork, unsafe extern "C" fn(GeoProjectHandle, i32, i32, *const f64, u32, *const GeoStratumLayerInput, u32, *const GeoStrataEarthworkParams, *mut GeoStrataEarthworkSummary) -> GeoStatus),
            geo_project_get_last_strata_layers: load_sym!(geo_project_get_last_strata_layers, unsafe extern "C" fn(GeoProjectHandle, *mut GeoStratumLayerSummary, u32, *mut u32) -> GeoStatus),
            geo_default_hydrology_params: load_sym!(geo_default_hydrology_params, unsafe extern "C" fn() -> GeoHydrologyParams),
            geo_project_analyze_hydrology: load_sym!(geo_project_analyze_hydrology, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, *const GeoHydrologyParams, *mut GeoHydrologySummary) -> GeoStatus),
            geo_project_get_last_hydrology_ponds: load_sym!(geo_project_get_last_hydrology_ponds, unsafe extern "C" fn(GeoProjectHandle, *mut GeoPondingBasinSummary, u32, *mut u32) -> GeoStatus),
            geo_project_get_last_hydrology_flow_arrows: load_sym!(geo_project_get_last_hydrology_flow_arrows, unsafe extern "C" fn(GeoProjectHandle, *mut GeoFlowArrowSegment, u32, *mut u32) -> GeoStatus),
            geo_project_get_last_hydrology_pond_outlines: load_sym!(geo_project_get_last_hydrology_pond_outlines, unsafe extern "C" fn(GeoProjectHandle, *mut f64, u32, *mut u32) -> GeoStatus),
            geo_default_water_drop_params: load_sym!(geo_default_water_drop_params, unsafe extern "C" fn() -> GeoWaterDropParams),
            geo_project_trace_water_drop: load_sym!(geo_project_trace_water_drop, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, *const GeoWaterDropParams, *mut f64, u32, *mut GeoWaterDropSummary) -> GeoStatus),
            geo_project_measure_polygon_surface: load_sym!(geo_project_measure_polygon_surface, unsafe extern "C" fn(GeoProjectHandle, i32, *const f64, u32, *mut GeoSurfaceMeasureSummary) -> GeoStatus),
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
                (self.lib.geo_project_list_slots)(self.handle, ids.as_mut_ptr(), count, &mut count)
            };
            self.lib.check_status(st2)?;
        }
        Ok(ids)
    }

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
        let c_path =
            CString::new(file_path).map_err(|_| "SJW 文件路径包含非法空字符".to_string())?;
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

    pub fn export_sjw(&self, slot: i32, file_path: &str) -> Result<GeoSjwExportSummary, String> {
        let c_path =
            CString::new(file_path).map_err(|_| "SJW 导出路径包含非法空字符".to_string())?;
        let mut summary = GeoSjwExportSummary::default();
        let st = unsafe {
            (self.lib.geo_project_export_sjw)(self.handle, slot, c_path.as_ptr(), &mut summary)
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
        let mut zero_contours = Vec::with_capacity(fetch_segs as usize);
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

    pub fn get_last_grid_cells_all(&self) -> Result<Vec<GeoGridCellDetail>, String> {
        let mut total: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_get_last_grid_earthwork_cells)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut total,
            )
        };
        self.lib.check_status(st1)?;
        if total == 0 {
            return Ok(Vec::new());
        }
        let mut cells = vec![GeoGridCellDetail::default(); total as usize];
        let mut copied: u32 = 0;
        let st2 = unsafe {
            (self.lib.geo_project_get_last_grid_earthwork_cells)(
                self.handle,
                cells.as_mut_ptr(),
                total,
                &mut copied,
            )
        };
        self.lib.check_status(st2)?;
        cells.truncate(copied as usize);
        Ok(cells)
    }

    pub fn get_last_section_stations_all(&self) -> Result<Vec<GeoSectionStationSummary>, String> {
        let mut total: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_get_last_section_stations)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut total,
            )
        };
        self.lib.check_status(st1)?;
        if total == 0 {
            return Ok(Vec::new());
        }
        let mut stations = vec![GeoSectionStationSummary::default(); total as usize];
        let mut copied: u32 = 0;
        let st2 = unsafe {
            (self.lib.geo_project_get_last_section_stations)(
                self.handle,
                stations.as_mut_ptr(),
                total,
                &mut copied,
            )
        };
        self.lib.check_status(st2)?;
        stations.truncate(copied as usize);
        Ok(stations)
    }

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

        let raw_stations = self.get_last_section_stations_all()?;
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

    // --------------------------------------------------------------------------
    // 第三阶段：多期实时剖面对比、3D 热力图二进制直传与分层 DXF 导出
    // --------------------------------------------------------------------------

    pub fn sample_multi_period_profile(
        &self,
        slot_ids: &[i32],
        polyline: &[[f64; 3]],
        params: &GeoProfileSampleParams,
    ) -> Result<MultiPeriodProfileFullResult, String> {
        if slot_ids.is_empty() {
            return Err("至少需要选择 1 个地形曲面槽位进行剖面采样".to_string());
        }
        if polyline.len() < 2 {
            return Err("剖面切线至少需要 2 个坐标顶点".to_string());
        }
        let flat_poly: Vec<f64> = polyline.iter().flat_map(|p| p.iter().copied()).collect();
        let mut summary = GeoProfileSummary::default();
        let st = unsafe {
            (self.lib.geo_project_sample_multi_period_profile)(
                self.handle,
                slot_ids.as_ptr(),
                slot_ids.len() as u32,
                flat_poly.as_ptr(),
                polyline.len() as u32,
                params,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;

        let mut sample_cnt: u32 = 0;
        let st_g1 = unsafe {
            (self.lib.geo_project_get_last_profile_geometry)(
                self.handle,
                ptr::null_mut(),
                ptr::null_mut(),
                0,
                &mut sample_cnt,
            )
        };
        self.lib.check_status(st_g1)?;
        let mut distances_m = vec![0.0f64; sample_cnt as usize];
        let mut flat_plan = vec![0.0f64; (sample_cnt as usize) * 3];
        if sample_cnt > 0 {
            let mut copied: u32 = 0;
            let st_g2 = unsafe {
                (self.lib.geo_project_get_last_profile_geometry)(
                    self.handle,
                    distances_m.as_mut_ptr(),
                    flat_plan.as_mut_ptr(),
                    sample_cnt,
                    &mut copied,
                )
            };
            self.lib.check_status(st_g2)?;
            distances_m.truncate(copied as usize);
            flat_plan.truncate((copied as usize) * 3);
        }

        let mut plan_points = Vec::with_capacity(distances_m.len());
        for i in 0..distances_m.len() {
            let b = i * 3;
            plan_points.push([flat_plan[b], flat_plan[b + 1], flat_plan[b + 2]]);
        }

        let mut series = Vec::with_capacity(summary.series_count as usize);
        let cap = distances_m.len() as u32;
        for s_idx in 0..summary.series_count {
            let mut meta = GeoProfileSeriesMeta::default();
            let mut raw_local_z = vec![0.0f64; cap as usize];
            let mut raw_global_z = vec![0.0f64; cap as usize];
            let mut raw_mask = vec![0u8; cap as usize];
            let mut copied: u32 = 0;
            let st_s = unsafe {
                (self.lib.geo_project_get_last_profile_series)(
                    self.handle,
                    s_idx,
                    &mut meta,
                    raw_local_z.as_mut_ptr(),
                    raw_global_z.as_mut_ptr(),
                    raw_mask.as_mut_ptr(),
                    cap,
                    &mut copied,
                )
            };
            self.lib.check_status(st_s)?;

            let n = copied as usize;
            let mut local_z = Vec::with_capacity(n);
            let mut global_z = Vec::with_capacity(n);
            for i in 0..n {
                if raw_mask[i] != 0 && raw_local_z[i].is_finite() && raw_global_z[i].is_finite() {
                    local_z.push(Some(raw_local_z[i]));
                    global_z.push(Some(raw_global_z[i]));
                } else {
                    local_z.push(None);
                    global_z.push(None);
                }
            }
            series.push(ProfileSeriesFullRecord {
                slot_id: meta.slot_id,
                valid_count: meta.valid_count,
                min_global_z: meta.min_global_z,
                max_global_z: meta.max_global_z,
                local_z,
                global_z,
            });
        }
        Ok(MultiPeriodProfileFullResult {
            summary,
            distances_m,
            plan_points,
            series,
        })
    }

    pub fn generate_cutfill_heatmap(
        &self,
        period1_slot: i32,
        period2_slot: i32,
        roi_polygon: &[[f64; 3]],
        params: &GeoHeatmapParams,
    ) -> Result<GeoHeatmapSummary, String> {
        let flat_roi: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let roi_ptr = if flat_roi.is_empty() {
            ptr::null()
        } else {
            flat_roi.as_ptr()
        };
        let mut summary = GeoHeatmapSummary::default();
        let st = unsafe {
            (self.lib.geo_project_generate_cutfill_heatmap)(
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
        Ok(summary)
    }

    pub fn fetch_last_heatmap_binary(&self) -> Result<Vec<u8>, String> {
        let mut v_cnt: u32 = 0;
        let mut i_cnt: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_get_last_heatmap_buffers)(
                self.handle,
                ptr::null_mut(),
                ptr::null_mut(),
                0,
                &mut v_cnt,
                ptr::null_mut(),
                0,
                &mut i_cnt,
            )
        };
        self.lib.check_status(st1)?;
        if v_cnt == 0 || i_cnt == 0 {
            return Err("当前尚无已生成的 3D 填挖高差热力图数据".to_string());
        }
        let mut positions = vec![0.0f32; (v_cnt as usize) * 3];
        let mut delta_z = vec![0.0f32; v_cnt as usize];
        let mut indices = vec![0u32; i_cnt as usize];
        let mut copied_v: u32 = 0;
        let mut copied_i: u32 = 0;
        let st2 = unsafe {
            (self.lib.geo_project_get_last_heatmap_buffers)(
                self.handle,
                positions.as_mut_ptr(),
                delta_z.as_mut_ptr(),
                v_cnt,
                &mut copied_v,
                indices.as_mut_ptr(),
                i_cnt,
                &mut copied_i,
            )
        };
        self.lib.check_status(st2)?;

        let nv = copied_v as usize;
        let ni = copied_i as usize;
        let mut out = Vec::with_capacity(16 + nv * 16 + ni * 4);
        out.extend_from_slice(&HEATMAP_BINARY_MAGIC.to_le_bytes());
        out.extend_from_slice(&(nv as u32).to_le_bytes());
        out.extend_from_slice(&(ni as u32).to_le_bytes());
        out.extend_from_slice(&HEATMAP_BINARY_VERSION.to_le_bytes());
        for &val in &positions[..(nv * 3)] {
            out.extend_from_slice(&val.to_le_bytes());
        }
        for &val in &delta_z[..nv] {
            out.extend_from_slice(&val.to_le_bytes());
        }
        for &idx in &indices[..ni] {
            out.extend_from_slice(&idx.to_le_bytes());
        }
        Ok(out)
    }

    pub fn export_dxf(
        &self,
        file_path: &str,
        base_tin_slot: i32,
        params: &GeoDxfExportParams,
        cad_entities: &[DxfCadEntityInputDto],
    ) -> Result<GeoDxfExportSummary, String> {
        let c_path =
            CString::new(file_path).map_err(|_| "DXF 导出路径包含非法空字符".to_string())?;
        let total_pts: usize = cad_entities.iter().map(|e| e.local_points.len()).sum();
        let mut flat_pts = Vec::<f64>::with_capacity(total_pts * 3);
        let mut owned_names = Vec::<CString>::with_capacity(cad_entities.len());
        let mut descs = Vec::<GeoDxfCadEntityDesc>::with_capacity(cad_entities.len());

        let mut running_offset: u32 = 0;
        for ent in cad_entities {
            if ent.local_points.is_empty() {
                continue;
            }
            let cname = CString::new(ent.name.replace('\0', ""))
                .unwrap_or_else(|_| CString::new("").unwrap());
            let name_ptr = cname.as_ptr();
            owned_names.push(cname);
            let pt_cnt = ent.local_points.len() as u32;
            for p in &ent.local_points {
                flat_pts.push(p[0]);
                flat_pts.push(p[1]);
                flat_pts.push(p[2]);
            }
            descs.push(GeoDxfCadEntityDesc {
                kind: ent.kind,
                closed: ent.closed,
                utf8_name: name_ptr,
                point_offset: running_offset,
                point_count: pt_cnt,
            });
            running_offset = running_offset.saturating_add(pt_cnt);
        }

        let mut summary = GeoDxfExportSummary::default();
        let st = unsafe {
            (self.lib.geo_project_export_dxf)(
                self.handle,
                c_path.as_ptr(),
                base_tin_slot,
                params,
                if descs.is_empty() { ptr::null() } else { descs.as_ptr() },
                descs.len() as u32,
                if flat_pts.is_empty() { ptr::null() } else { flat_pts.as_ptr() },
                running_offset,
                &mut summary,
            )
        };
        drop(descs);
        drop(owned_names);
        drop(flat_pts);
        self.lib.check_status(st)?;
        Ok(summary)
    }

    // --------------------------------------------------------------------------
    // 第四阶段：DXF 双向导入、多地层土石方剥离、水文分析、落水追踪与 3D 表面积量测
    // --------------------------------------------------------------------------

    /// 流式导入 AutoCAD ASCII .dxf 图纸中的矢量实体并按主 RTC 原点归化返回
    pub fn import_dxf(
        &self,
        file_path: &str,
        params: &DxfImportParamsDto,
    ) -> Result<DxfImportFullResult, String> {
        let c_path =
            CString::new(file_path).map_err(|_| "DXF 导入文件路径包含非法空字符".to_string())?;
        let trimmed_filter = params.layer_filter.trim().replace('\0', "");
        let c_filter = if trimmed_filter.is_empty() {
            None
        } else {
            Some(CString::new(trimmed_filter).map_err(|_| "图层过滤名称非法".to_string())?)
        };

        let c_params = GeoDxfImportParams {
            arc_tessellate_step_m: params.arc_tessellate_step_m,
            import_points: params.import_points,
            import_polylines: params.import_polylines,
            utf8_layer_filter: c_filter.as_ref().map_or(ptr::null(), |s| s.as_ptr()),
            max_entities: params.max_entities,
        };

        let mut summary = GeoDxfImportSummary::default();
        let st = unsafe {
            (self.lib.geo_project_import_dxf)(
                self.handle,
                c_path.as_ptr(),
                &c_params,
                &mut summary,
            )
        };
        drop(c_filter);
        self.lib.check_status(st)?;

        // 读取全部实体描述与控制点池并重组为前端就绪结构
        let mut ent_cnt: u32 = 0;
        let st_e1 = unsafe {
            (self.lib.geo_project_get_last_dxf_import_entities)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut ent_cnt,
            )
        };
        self.lib.check_status(st_e1)?;
        let mut raw_ents = vec![GeoDxfImportedEntityInfo::default(); ent_cnt as usize];
        if ent_cnt > 0 {
            let mut copied: u32 = 0;
            let st_e2 = unsafe {
                (self.lib.geo_project_get_last_dxf_import_entities)(
                    self.handle,
                    raw_ents.as_mut_ptr(),
                    ent_cnt,
                    &mut copied,
                )
            };
            self.lib.check_status(st_e2)?;
            raw_ents.truncate(copied as usize);
        }

        let mut vert_cnt: u32 = 0;
        let st_v1 = unsafe {
            (self.lib.geo_project_get_last_dxf_import_vertices)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut vert_cnt,
            )
        };
        self.lib.check_status(st_v1)?;
        let mut raw_verts = vec![GeoDxfImportedVertexC::default(); vert_cnt as usize];
        if vert_cnt > 0 {
            let mut copied: u32 = 0;
            let st_v2 = unsafe {
                (self.lib.geo_project_get_last_dxf_import_vertices)(
                    self.handle,
                    raw_verts.as_mut_ptr(),
                    vert_cnt,
                    &mut copied,
                )
            };
            self.lib.check_status(st_v2)?;
            raw_verts.truncate(copied as usize);
        }

        let mut entities = Vec::with_capacity(raw_ents.len());
        for info in &raw_ents {
            let start = info.vertex_offset as usize;
            let end = start.saturating_add(info.vertex_count as usize);
            if end > raw_verts.len() || start >= end {
                continue;
            }
            entities.push(DxfImportedEntityRecordDto {
                kind: info.kind,
                closed: info.closed,
                constant_local_z: info.constant_local_z,
                layer_name: fixed_c_char_array_to_string(&info.layer_name),
                display_name: fixed_c_char_array_to_string(&info.display_name),
                vertices: raw_verts[start..end].to_vec(),
            });
        }

        Ok(DxfImportFullResult { summary, entities })
    }

    /// 执行多地层土石方分层剥离计量与分项造价核算
    pub fn compute_strata_earthwork(
        &self,
        period1_slot: i32,
        period2_slot: i32,
        roi_polygon: &[[f64; 3]],
        layers: &[StratumLayerInputDto],
        params: &GeoStrataEarthworkParams,
    ) -> Result<StrataEarthworkFullResult, String> {
        if layers.is_empty() {
            return Err("至少需要定义 1 个岩土分层".to_string());
        }
        let flat_roi: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let mut owned_names = Vec::<CString>::with_capacity(layers.len());
        let mut c_layers = Vec::<GeoStratumLayerInput>::with_capacity(layers.len());

        for l in layers {
            let cname = CString::new(l.name.replace('\0', ""))
                .unwrap_or_else(|_| CString::new("岩土层").unwrap());
            let name_ptr = cname.as_ptr();
            owned_names.push(cname);
            c_layers.push(GeoStratumLayerInput {
                utf8_name: name_ptr,
                bottom_tin_slot: l.bottom_tin_slot,
                thickness_m: l.thickness_m,
                unit_price_cny: l.unit_price_cny,
            });
        }

        let mut summary = GeoStrataEarthworkSummary::default();
        let st = unsafe {
            (self.lib.geo_project_compute_strata_earthwork)(
                self.handle,
                period1_slot,
                period2_slot,
                if flat_roi.is_empty() { ptr::null() } else { flat_roi.as_ptr() },
                roi_polygon.len() as u32,
                c_layers.as_ptr(),
                c_layers.len() as u32,
                params,
                &mut summary,
            )
        };
        drop(c_layers);
        drop(owned_names);
        self.lib.check_status(st)?;

        let layer_records = self.get_last_strata_layers_all()?;
        Ok(StrataEarthworkFullResult {
            summary,
            layers: layer_records,
        })
    }

    /// 无截断读取最近一次多地层土石方剥离计量各岩土层明细（同时供 `.xlsx` 附表 5 直读）
    pub fn get_last_strata_layers_all(&self) -> Result<Vec<StratumLayerRecordDto>, String> {
        let mut total: u32 = 0;
        let st1 = unsafe {
            (self.lib.geo_project_get_last_strata_layers)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut total,
            )
        };
        self.lib.check_status(st1)?;
        if total == 0 {
            return Ok(Vec::new());
        }
        let mut raw = vec![GeoStratumLayerSummary::default(); total as usize];
        let mut copied: u32 = 0;
        let st2 = unsafe {
            (self.lib.geo_project_get_last_strata_layers)(
                self.handle,
                raw.as_mut_ptr(),
                total,
                &mut copied,
            )
        };
        self.lib.check_status(st2)?;
        raw.truncate(copied as usize);

        Ok(raw
            .iter()
            .map(|r| StratumLayerRecordDto {
                layer_index: r.layer_index,
                name: fixed_c_char_array_to_string(&r.name),
                cut_volume_m3: r.cut_volume_m3,
                cut_area_m2: r.cut_area_m2,
                avg_cut_thickness_m: r.avg_cut_thickness_m,
                max_cut_thickness_m: r.max_cut_thickness_m,
                volume_ratio_pct: r.volume_ratio_pct,
                unit_price_cny: r.unit_price_cny,
                estimated_cost_cny: r.estimated_cost_cny,
            })
            .collect())
    }

    /// 执行全场地 Priority-Flood 低洼积水坑检测与 D8 坡面流向分析
    pub fn analyze_hydrology(
        &self,
        terrain_slot: i32,
        roi_polygon: &[[f64; 3]],
        params: &GeoHydrologyParams,
    ) -> Result<HydrologyAnalysisFullResult, String> {
        let flat_roi: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let mut summary = GeoHydrologySummary::default();
        let st = unsafe {
            (self.lib.geo_project_analyze_hydrology)(
                self.handle,
                terrain_slot,
                if flat_roi.is_empty() { ptr::null() } else { flat_roi.as_ptr() },
                roi_polygon.len() as u32,
                params,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;

        // 读取积水盆地清单
        let mut pond_cnt: u32 = 0;
        let st_p1 = unsafe {
            (self.lib.geo_project_get_last_hydrology_ponds)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut pond_cnt,
            )
        };
        self.lib.check_status(st_p1)?;
        let fetch_ponds = pond_cnt.min(5000);
        let mut ponds = vec![GeoPondingBasinSummary::default(); fetch_ponds as usize];
        if fetch_ponds > 0 {
            let mut copied: u32 = 0;
            let st_p2 = unsafe {
                (self.lib.geo_project_get_last_hydrology_ponds)(
                    self.handle,
                    ponds.as_mut_ptr(),
                    fetch_ponds,
                    &mut copied,
                )
            };
            self.lib.check_status(st_p2)?;
            ponds.truncate(copied as usize);
        }

        // 读取坡面流向箭头场
        let mut arrow_cnt: u32 = 0;
        let st_a1 = unsafe {
            (self.lib.geo_project_get_last_hydrology_flow_arrows)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut arrow_cnt,
            )
        };
        self.lib.check_status(st_a1)?;
        let fetch_arrows = arrow_cnt.min(12_000);
        let mut flow_arrows = vec![GeoFlowArrowSegment::default(); fetch_arrows as usize];
        if fetch_arrows > 0 {
            let mut copied: u32 = 0;
            let st_a2 = unsafe {
                (self.lib.geo_project_get_last_hydrology_flow_arrows)(
                    self.handle,
                    flow_arrows.as_mut_ptr(),
                    fetch_arrows,
                    &mut copied,
                )
            };
            self.lib.check_status(st_a2)?;
            flow_arrows.truncate(copied as usize);
        }

        // 读取积水坑精确水岸轮廓线段
        let mut seg_cnt: u32 = 0;
        let st_o1 = unsafe {
            (self.lib.geo_project_get_last_hydrology_pond_outlines)(
                self.handle,
                ptr::null_mut(),
                0,
                &mut seg_cnt,
            )
        };
        self.lib.check_status(st_o1)?;
        let fetch_segs = seg_cnt.min(80_000);
        let mut pond_outlines = Vec::with_capacity(fetch_segs as usize);
        if fetch_segs > 0 {
            let mut flat_segs = vec![0.0f64; (fetch_segs as usize) * 6];
            let mut copied: u32 = 0;
            let st_o2 = unsafe {
                (self.lib.geo_project_get_last_hydrology_pond_outlines)(
                    self.handle,
                    flat_segs.as_mut_ptr(),
                    fetch_segs,
                    &mut copied,
                )
            };
            self.lib.check_status(st_o2)?;
            for i in 0..(copied as usize) {
                let b = i * 6;
                pond_outlines.push([
                    flat_segs[b],
                    flat_segs[b + 1],
                    flat_segs[b + 2],
                    flat_segs[b + 3],
                    flat_segs[b + 4],
                    flat_segs[b + 5],
                ]);
            }
        }

        Ok(HydrologyAnalysisFullResult {
            summary,
            ponds,
            flow_arrows,
            pond_outlines,
        })
    }

    /// 从指定落水起点沿三角网连续最陡坡向执行 RK2 径流轨迹追踪
    pub fn trace_water_drop(
        &self,
        terrain_slot: i32,
        start_local_xyz: [f64; 3],
        params: &GeoWaterDropParams,
    ) -> Result<WaterDropTraceFullResult, String> {
        let cap = params.max_steps.clamp(16, 10_000) + 4;
        let mut flat_pts = vec![0.0f64; (cap as usize) * 3];
        let mut summary = GeoWaterDropSummary::default();
        let st = unsafe {
            (self.lib.geo_project_trace_water_drop)(
                self.handle,
                terrain_slot,
                start_local_xyz.as_ptr(),
                params,
                flat_pts.as_mut_ptr(),
                cap,
                &mut summary,
            )
        };
        self.lib.check_status(st)?;

        let n = (summary.point_count.min(cap)) as usize;
        let mut path_points = Vec::with_capacity(n);
        for i in 0..n {
            let b = i * 3;
            path_points.push([flat_pts[b], flat_pts[b + 1], flat_pts[b + 2]]);
        }
        Ok(WaterDropTraceFullResult {
            summary,
            path_points,
        })
    }

    /// 精密量测闭合多边形覆盖区域的 3D 贴地斜表面积、投影面积与地形坡度特征
    pub fn measure_polygon_surface(
        &self,
        terrain_slot: i32,
        polygon: &[[f64; 3]],
    ) -> Result<GeoSurfaceMeasureSummary, String> {
        if polygon.len() < 3 {
            return Err("闭合量测多边形至少需要 3 个顶点".to_string());
        }
        let flat_poly: Vec<f64> = polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let mut summary = GeoSurfaceMeasureSummary::default();
        let st = unsafe {
            (self.lib.geo_project_measure_polygon_surface)(
                self.handle,
                terrain_slot,
                flat_poly.as_ptr(),
                polygon.len() as u32,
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

