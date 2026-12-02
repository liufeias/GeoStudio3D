//! GeoStudio 3D Tauri v2 桌面端后端宿主入口 (v3.3.0 — 第四阶段模块化生产架构版)
//!
//! 模块职责清晰拆分（遵循高内聚、低耦合原则）：
//!   - `kernel_ffi_types.rs` ：C++20 `v2.8.0` 全量 `#[repr(C)]` 内存契约与 Serde DTO；
//!   - `kernel_ffi.rs`       ：动态库同级目录装载、符号绑定与 `SafeGeoProject` RAII 线程安全封装；
//!   - `xlsx_exporter.rs`    ：零依赖纯 Rust 原生 OOXML 多工作表审计级 `.xlsx` 土方计算书引擎；
//!   - `commands_advanced.rs`：第三、四阶段全部高阶核验、行业交付与深化工程分析并发 IPC 命令；
//!   - `main.rs`（本文件）   ：跨平台 UTF-8 零乱码日志与 Panic 追踪、`.geoproj` 原子防损读写、
//!     第一/二阶段基础测绘/构网/修编/算量/放坡命令、自定义零拷贝 `geotile://` 协议及桌面主进程引导。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands_advanced;
mod kernel_ffi;
mod kernel_ffi_types;
mod xlsx_exporter;

use kernel_ffi::{
    GeoBalanceElevationParams, GeoBalanceElevationSummary, GeoCameraQuery, GeoDatSummary,
    GeoEarthworkSummary, GeoGradingParams, GeoGradingSummary, GeoGridEarthworkParams, GeoKernelLib,
    GeoOctreeSummary, GeoRayHitResult, GeoSectionEarthworkParams, GeoSjwExportSummary,
    GeoSjwImportSummary, GeoSlopeStageSpec, GeoStatus, GeoTinSummary, GridEarthworkFullResult,
    SafeGeoProject, SectionEarthworkFullResult,
};
use serde::{Deserialize, Serialize};
use std::backtrace::Backtrace;
use std::ffi::CStr;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::raw::{c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::http::{
    header::{CACHE_CONTROL, CONTENT_TYPE},
    Response, StatusCode,
};
use tauri::State;

// ==============================================================================
// 1. 跨平台企业级双通道 UTF-8 日志与全局 Panic 诊断系统
// ==============================================================================

static GLOBAL_LOG_FILE: OnceLock<Mutex<Option<File>>> = OnceLock::new();

#[cfg(target_os = "windows")]
fn init_windows_stdio_safety() {
    const _O_TEXT: c_int = 0x4000;
    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4;
    const CP_UTF8: u32 = 65001;

    extern "C" {
        fn __acrt_iob_func(ix: u32) -> *mut c_void;
        fn _fileno(stream: *mut c_void) -> c_int;
        fn _get_osfhandle(fd: c_int) -> isize;
        fn _setmode(fd: c_int, mode: c_int) -> c_int;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleOutputCP(wCodePageID: u32) -> i32;
        fn SetConsoleCP(wCodePageID: u32) -> i32;
        fn GetStdHandle(nStdHandle: u32) -> isize;
    }

    unsafe {
        let _ = SetConsoleOutputCP(CP_UTF8);
        let _ = SetConsoleCP(CP_UTF8);
        for (idx, std_id) in [(1u32, STD_OUTPUT_HANDLE), (2u32, STD_ERROR_HANDLE)] {
            let h = GetStdHandle(std_id);
            if h != 0 && h != -1 {
                let stream = __acrt_iob_func(idx);
                if !stream.is_null() {
                    let fd = _fileno(stream);
                    if fd >= 0 {
                        let osf = _get_osfhandle(fd);
                        if osf != 0 && osf != -1 {
                            let _ = _setmode(fd, _O_TEXT);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn init_windows_stdio_safety() {}

fn format_timestamp_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = now.as_secs();
    let millis = now.subsec_millis();
    let days = (total_secs / 86400) as i64;
    let day_secs = total_secs % 86400;
    let hour = day_secs / 3600;
    let minute = (day_secs % 3600) / 60;
    let second = day_secs % 60;

    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        year, m, d, hour, minute, second, millis
    )
}

fn write_console_utf8(line: &str) {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;

        #[link(name = "kernel32")]
        extern "system" {
            fn GetStdHandle(nStdHandle: u32) -> isize;
            fn GetConsoleMode(hConsoleHandle: isize, lpMode: *mut u32) -> i32;
            fn WriteConsoleW(
                hConsoleOutput: isize,
                lpBuffer: *const u16,
                nNumberOfCharsToWrite: u32,
                lpNumberOfCharsWritten: *mut u32,
                lpReserved: *mut c_void,
            ) -> i32;
            fn WriteFile(
                hFile: isize,
                lpBuffer: *const u8,
                nNumberOfBytesToWrite: u32,
                lpNumberOfBytesWritten: *mut u32,
                lpOverlapped: *mut c_void,
            ) -> i32;
        }

        unsafe {
            let h_out = GetStdHandle(STD_OUTPUT_HANDLE);
            if h_out != 0 && h_out != -1 {
                let mut mode: u32 = 0;
                if GetConsoleMode(h_out, &mut mode) != 0 {
                    let wide: Vec<u16> = OsStr::new(line).encode_wide().collect();
                    let mut written: u32 = 0;
                    let _ = WriteConsoleW(
                        h_out,
                        wide.as_ptr(),
                        wide.len() as u32,
                        &mut written,
                        ptr::null_mut(),
                    );
                } else {
                    let bytes = line.as_bytes();
                    let mut written: u32 = 0;
                    let _ = WriteFile(
                        h_out,
                        bytes.as_ptr(),
                        bytes.len() as u32,
                        &mut written,
                        ptr::null_mut(),
                    );
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = std::io::stdout().write_all(line.as_bytes());
        let _ = std::io::stdout().flush();
    }
}

fn init_app_logger() {
    init_windows_stdio_safety();
    let log_file = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("logs")))
        .and_then(|log_dir| {
            let _ = fs::create_dir_all(&log_dir);
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(log_dir.join("geostudio3d.log"))
                .ok()
        });
    let _ = GLOBAL_LOG_FILE.set(Mutex::new(log_file));

    std::panic::set_hook(Box::new(|panic_info| {
        let location = panic_info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "未知位置".to_string());
        let payload = if let Some(s) = panic_info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = panic_info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "非文本 Panic 载荷".to_string()
        };
        let bt = Backtrace::force_capture();
        let report = format!(
            "\n================ [Rust 宿主 Panic 致命异常报告] ================\n\
             位置: {}\n\
             原因: {}\n\
             调用栈:\n{}\n\
             =================================================================",
            location, payload, bt
        );
        app_log("ERROR", "PANIC", &report);
    }));
}

pub(crate) fn app_log(level: &str, module: &str, msg: &str) {
    let ts = format_timestamp_now();
    let tid = std::thread::current().id();
    let formatted = format!("[{}] [{:<5}] [{:?}] [{}] {}\n", ts, level, tid, module, msg);
    write_console_utf8(&formatted);
    if let Some(lock) = GLOBAL_LOG_FILE.get() {
        if let Ok(mut guard) = lock.lock() {
            if let Some(ref mut file) = *guard {
                let _ = file.write_all(formatted.as_bytes());
                let _ = file.flush();
            }
        }
    }
}

extern "C" fn cpp_kernel_log_bridge(
    level: i32,
    module_name: *const c_char,
    source_location: *const c_char,
    message: *const c_char,
    _user_data: *mut c_void,
) {
    let level_str = match level {
        0 => "DEBUG",
        1 => "INFO",
        2 => "WARN",
        _ => "ERROR",
    };
    let mod_str = if module_name.is_null() {
        "CPP"
    } else {
        unsafe { CStr::from_ptr(module_name).to_str().unwrap_or("CPP") }
    };
    let loc_str = if source_location.is_null() {
        ""
    } else {
        unsafe { CStr::from_ptr(source_location).to_str().unwrap_or("") }
    };
    let msg_str = if message.is_null() {
        ""
    } else {
        unsafe { CStr::from_ptr(message).to_str().unwrap_or("") }
    };
    let full_msg = if loc_str.is_empty() {
        msg_str.to_string()
    } else {
        format!("({}) {}", loc_str, msg_str)
    };
    app_log(level_str, mod_str, &full_msg);
}

fn show_native_fatal_dialog(title: &str, message: &str) {
    app_log("ERROR", "FATAL", &format!("{}: {}", title, message));

    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "user32")]
        extern "system" {
            fn MessageBoxW(
                hwnd: *mut c_void,
                text: *const u16,
                caption: *const u16,
                utype: u32,
            ) -> i32;
        }
        let wide_msg: Vec<u16> = OsStr::new(message)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let wide_title: Vec<u16> = OsStr::new(title)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            MessageBoxW(
                ptr::null_mut(),
                wide_msg.as_ptr(),
                wide_title.as_ptr(),
                0x0000_1010,
            );
        }
    }

    #[cfg(target_os = "macos")]
    {
        let escaped = message.replace('"', "\\\"");
        let script = format!(
            "display dialog \"{}\" with title \"{}\" buttons {{\"确定\"}} default button \"确定\" with icon stop",
            escaped, title
        );
        let _ = std::process::Command::new("osascript")
            .args(["-e", &script])
            .status();
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("zenity")
            .args(["--error", "--title", title, "--text", message])
            .status()
            .or_else(|_| {
                std::process::Command::new("kdialog")
                    .args(["--error", message, "--title", title])
                    .status()
            });
    }
}

// ==============================================================================
// 2. Tauri 共享状态与基础命令 DTO
// ==============================================================================

pub(crate) struct AppKernelState {
    pub(crate) project: Arc<SafeGeoProject>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CameraQueryDto {
    camera_local_pos: [f64; 3],
    frustum_planes: Vec<[f64; 4]>,
    viewport_height_px: f64,
    fov_y_radians: f64,
    sse_threshold_px: f64,
    max_point_budget: u64,
    enable_frustum_culling: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VisibleOctreeNodesDto {
    node_ids: Vec<u32>,
    estimated_points: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ElevationResultDto {
    local_z: f64,
    global_z: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryStateDto {
    can_undo: bool,
    can_redo: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GradingSummaryDto {
    #[serde(flatten)]
    base: GeoGradingSummary,
    daylight_polyline: Vec<[f64; 3]>,
}

// ==============================================================================
// 3. `.geoproj` 工程文件原子防损读写与基础日志/槽位/构网/修编/算量命令
// ==============================================================================

#[tauri::command]
fn cmd_save_project_file(file_path: String, content: String) -> Result<u64, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("保存工程失败：目标文件路径为空".to_string());
    }
    let target_path = PathBuf::from(trimmed);
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建工程文件目录失败 ({}): {}", parent.display(), e))?;
        }
    }

    let pid = std::process::id();
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let tmp_path = PathBuf::from(format!("{}.tmp.{}.{}", trimmed, pid, ts_ms));
    let bak_path = PathBuf::from(format!("{}.bak.{}", trimmed, pid));

    let bytes = content.as_bytes();
    {
        let mut tmp_file = File::create(&tmp_path)
            .map_err(|e| format!("无法创建临时工程文件 ({}): {}", tmp_path.display(), e))?;
        tmp_file
            .write_all(bytes)
            .map_err(|e| format!("写入临时工程文件失败: {}", e))?;
        tmp_file
            .sync_all()
            .map_err(|e| format!("工程文件磁盘同步刷盘失败: {}", e))?;
    }

    let had_existing = target_path.exists();
    if had_existing {
        let _ = fs::remove_file(&bak_path);
        fs::rename(&target_path, &bak_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("替换已有工程文件前创建备份失败: {}", e)
        })?;
    }

    if let Err(rename_err) = fs::rename(&tmp_path, &target_path) {
        if had_existing {
            let _ = fs::rename(&bak_path, &target_path);
        }
        let _ = fs::remove_file(&tmp_path);
        let msg = format!("原子替换工程文件失败: {}", rename_err);
        app_log("ERROR", "PROJECT_IO", &msg);
        return Err(msg);
    }

    if had_existing {
        let _ = fs::remove_file(&bak_path);
    }
    app_log(
        "INFO",
        "PROJECT_IO",
        &format!(
            "已原子保存工程文件: path={}, bytes={}",
            target_path.display(),
            bytes.len()
        ),
    );
    Ok(bytes.len() as u64)
}

#[tauri::command]
fn cmd_read_project_file(file_path: String) -> Result<String, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("打开工程失败：工程文件路径为空".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_file() {
        let msg = format!("工程文件不存在或不可访问: {}", path.display());
        app_log("ERROR", "PROJECT_IO", &msg);
        return Err(msg);
    }
    let text = fs::read_to_string(path).map_err(|e| {
        let msg = format!("读取工程文件失败 ({}): {}", path.display(), e);
        app_log("ERROR", "PROJECT_IO", &msg);
        msg
    })?;
    app_log(
        "INFO",
        "PROJECT_IO",
        &format!("已读取工程文件: path={}, bytes={}", path.display(), text.len()),
    );
    Ok(text)
}

#[tauri::command]
fn cmd_is_debug_mode() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
fn cmd_write_frontend_log(level: String, module: String, message: String) {
    let is_important = level.eq_ignore_ascii_case("ERROR") || level.eq_ignore_ascii_case("WARN");
    if cfg!(debug_assertions) || is_important {
        app_log(&level, &format!("FE:{}", module), &message);
    }
}

#[tauri::command]
fn cmd_create_period_slot(state: State<'_, AppKernelState>) -> Result<i32, String> {
    state.project.create_period_slot()
}

#[tauri::command]
fn cmd_remove_period_slot(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    state.project.remove_slot(slot)
}

#[tauri::command]
fn cmd_clear_all_periods(state: State<'_, AppKernelState>) -> Result<(), String> {
    state.project.clear_all_periods()
}

#[tauri::command]
fn cmd_list_period_slots(state: State<'_, AppKernelState>) -> Result<Vec<i32>, String> {
    state.project.list_slots()
}

#[tauri::command]
async fn cmd_load_dat(
    state: State<'_, AppKernelState>,
    slot: i32,
    file_path: String,
    coord_order: i32,
) -> Result<GeoDatSummary, String> {
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_log = file_path.clone();
    let res =
        tauri::async_runtime::spawn_blocking(move || proj.load_dat(slot, &file_path, coord_order))
            .await
            .map_err(|e| format!("后台任务调度异常: {}", e))?;
    match &res {
        Ok(s) => app_log(
            "INFO",
            "IPC",
            &format!(
                "导入点云完成: slot={}, pts={}, 耗时 {:.1} ms",
                slot,
                s.valid_points,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "IPC", &format!("导入点云失败 ({}): {}", path_log, e)),
    }
    res
}

#[tauri::command]
async fn cmd_load_sjw(
    state: State<'_, AppKernelState>,
    slot: i32,
    file_path: String,
    tile_size: Option<f64>,
) -> Result<GeoSjwImportSummary, String> {
    let ts = tile_size.unwrap_or(128.0);
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || proj.load_sjw(slot, &file_path, ts))
        .await
        .map_err(|e| format!("后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_export_sjw(
    state: State<'_, AppKernelState>,
    slot: i32,
    file_path: String,
) -> Result<GeoSjwExportSummary, String> {
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || proj.export_sjw(slot, &file_path))
        .await
        .map_err(|e| format!("后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_build_octree(
    state: State<'_, AppKernelState>,
    slot: i32,
) -> Result<GeoOctreeSummary, String> {
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        let params = unsafe { (proj.lib.geo_default_octree_params)() };
        let mut summary = GeoOctreeSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_build_octree)(proj.handle, slot, &params, &mut summary)
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_build_tin(
    state: State<'_, AppKernelState>,
    slot: i32,
    decimation_grid_size: f64,
    tile_size: f64,
    max_edge_length: Option<f64>,
) -> Result<GeoTinSummary, String> {
    let proj = Arc::clone(&state.project);
    let max_edge = max_edge_length.unwrap_or(0.0).max(0.0);
    tauri::async_runtime::spawn_blocking(move || {
        let mut params = unsafe { (proj.lib.geo_default_tin_params)() };
        params.decimation_grid_size = decimation_grid_size.max(0.0);
        params.tile_size = if tile_size > 1.0 { tile_size } else { 128.0 };
        params.max_edge_length = max_edge;
        let mut summary = GeoTinSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_build_tin)(
                proj.handle,
                slot,
                &params,
                None,
                ptr::null_mut(),
                &mut summary,
            )
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?
}

#[tauri::command]
fn cmd_query_visible_octree_nodes(
    state: State<'_, AppKernelState>,
    slot: i32,
    query: CameraQueryDto,
) -> Result<VisibleOctreeNodesDto, String> {
    if query.frustum_planes.len() != 6 {
        return Err("视锥体裁剪平面数量必须严格为 6 个".to_string());
    }
    let mut planes = [[0.0f64; 4]; 6];
    planes.copy_from_slice(&query.frustum_planes);
    let c_query = GeoCameraQuery {
        camera_local_pos: query.camera_local_pos,
        frustum_planes: planes,
        viewport_height_px: query.viewport_height_px,
        fov_y_radians: query.fov_y_radians,
        sse_threshold_px: query.sse_threshold_px,
        max_point_budget: query.max_point_budget,
        enable_frustum_culling: query.enable_frustum_culling,
    };
    let proj = &state.project;
    let mut count: u32 = 0;
    let mut est_pts: u64 = 0;
    let st1 = unsafe {
        (proj.lib.geo_project_query_visible_octree_nodes)(
            proj.handle,
            slot,
            &c_query,
            ptr::null_mut(),
            0,
            &mut count,
            &mut est_pts,
        )
    };
    proj.lib.check_status(st1)?;
    let mut node_ids = vec![0u32; count as usize];
    if count > 0 {
        let st2 = unsafe {
            (proj.lib.geo_project_query_visible_octree_nodes)(
                proj.handle,
                slot,
                &c_query,
                node_ids.as_mut_ptr(),
                count,
                &mut count,
                &mut est_pts,
            )
        };
        proj.lib.check_status(st2)?;
    }
    Ok(VisibleOctreeNodesDto {
        node_ids,
        estimated_points: est_pts,
    })
}

#[tauri::command]
fn cmd_query_elevation(
    state: State<'_, AppKernelState>,
    slot: i32,
    local_x: f64,
    local_y: f64,
) -> Result<Option<ElevationResultDto>, String> {
    let proj = &state.project;
    let mut local_z = 0.0f64;
    let mut global_z = 0.0f64;
    let st = unsafe {
        (proj.lib.geo_project_query_elevation)(
            proj.handle,
            slot,
            local_x,
            local_y,
            &mut local_z,
            &mut global_z,
        )
    };
    if st == GeoStatus::TileNotFound {
        return Ok(None);
    }
    proj.lib.check_status(st)?;
    Ok(Some(ElevationResultDto { local_z, global_z }))
}

#[tauri::command]
fn cmd_get_dirty_tin_tiles(state: State<'_, AppKernelState>, slot: i32) -> Result<Vec<u32>, String> {
    let proj = &state.project;
    let mut count: u32 = 0;
    let st1 = unsafe {
        (proj.lib.geo_project_get_dirty_tin_tiles)(proj.handle, slot, ptr::null_mut(), 0, &mut count)
    };
    proj.lib.check_status(st1)?;
    let mut tiles = vec![0u32; count as usize];
    if count > 0 {
        let st2 = unsafe {
            (proj.lib.geo_project_get_dirty_tin_tiles)(
                proj.handle,
                slot,
                tiles.as_mut_ptr(),
                count,
                &mut count,
            )
        };
        proj.lib.check_status(st2)?;
    }
    Ok(tiles)
}

#[tauri::command]
fn cmd_select_tin_triangles_frustum(
    state: State<'_, AppKernelState>,
    slot: i32,
    frustum_planes: Vec<[f64; 4]>,
    crossing_mode: bool,
    max_results: Option<u32>,
) -> Result<Vec<u32>, String> {
    if frustum_planes.len() != 4 {
        return Err("选框视锥体裁剪平面数量必须严格为 4 个".to_string());
    }
    let mut planes = [[0.0f64; 4]; 4];
    planes.copy_from_slice(&frustum_planes);
    state.project.select_tin_triangles_frustum(
        slot,
        &planes,
        crossing_mode,
        max_results.unwrap_or(100_000),
    )
}

#[tauri::command]
fn cmd_get_tin_triangles_xyz(
    state: State<'_, AppKernelState>,
    slot: i32,
    triangle_ids: Vec<u32>,
) -> Result<Vec<f64>, String> {
    state.project.get_tin_triangles_xyz(slot, &triangle_ids)
}

#[tauri::command]
fn cmd_tin_delete_triangles(
    state: State<'_, AppKernelState>,
    slot: i32,
    triangle_ids: Vec<u32>,
) -> Result<u32, String> {
    state.project.tin_delete_triangles(slot, &triangle_ids)
}

#[tauri::command]
fn cmd_tin_clear(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    state.project.tin_clear(slot)
}

#[tauri::command]
fn cmd_pick_tin_ray(
    state: State<'_, AppKernelState>,
    slot: i32,
    ray_origin: [f64; 3],
    ray_dir: [f64; 3],
) -> Result<GeoRayHitResult, String> {
    let proj = &state.project;
    let mut hit = GeoRayHitResult::default();
    let st = unsafe {
        (proj.lib.geo_project_pick_tin_ray)(
            proj.handle,
            slot,
            ray_origin.as_ptr(),
            ray_dir.as_ptr(),
            &mut hit,
        )
    };
    proj.lib.check_status(st)?;
    Ok(hit)
}

#[tauri::command]
fn cmd_tin_flip_edge(
    state: State<'_, AppKernelState>,
    slot: i32,
    triangle_id: u32,
    edge_slot: i32,
    force_flip: bool,
) -> Result<(), String> {
    let proj = &state.project;
    let st = unsafe {
        (proj.lib.geo_project_tin_flip_edge)(proj.handle, slot, triangle_id, edge_slot, force_flip)
    };
    proj.lib.check_status(st)
}

#[tauri::command]
fn cmd_tin_modify_vertex_z(
    state: State<'_, AppKernelState>,
    slot: i32,
    vertex_id: u32,
    new_local_z: f64,
) -> Result<(), String> {
    let proj = &state.project;
    let st = unsafe {
        (proj.lib.geo_project_tin_modify_vertex_z)(proj.handle, slot, vertex_id, new_local_z)
    };
    proj.lib.check_status(st)
}

#[tauri::command]
fn cmd_tin_insert_vertex(
    state: State<'_, AppKernelState>,
    slot: i32,
    local_xyz: [f64; 3],
    code_id: u16,
) -> Result<u32, String> {
    let proj = &state.project;
    let mut out_vid: u32 = 0;
    let st = unsafe {
        (proj.lib.geo_project_tin_insert_vertex)(
            proj.handle,
            slot,
            local_xyz.as_ptr(),
            code_id,
            true,
            &mut out_vid,
        )
    };
    proj.lib.check_status(st)?;
    Ok(out_vid)
}

#[tauri::command]
fn cmd_tin_insert_breakline(
    state: State<'_, AppKernelState>,
    slot: i32,
    polyline: Vec<[f64; 3]>,
    code_id: u16,
    interpolate_z_from_tin: bool,
) -> Result<(), String> {
    let flat: Vec<f64> = polyline.iter().flat_map(|p| p.iter().copied()).collect();
    let proj = &state.project;
    let st = unsafe {
        (proj.lib.geo_project_tin_insert_breakline)(
            proj.handle,
            slot,
            flat.as_ptr(),
            polyline.len() as u32,
            code_id,
            interpolate_z_from_tin,
        )
    };
    proj.lib.check_status(st)
}

#[tauri::command]
fn cmd_tin_delete_vertex(
    state: State<'_, AppKernelState>,
    slot: i32,
    vertex_id: u32,
) -> Result<(), String> {
    let proj = &state.project;
    let st = unsafe { (proj.lib.geo_project_tin_delete_vertex)(proj.handle, slot, vertex_id) };
    proj.lib.check_status(st)
}

#[tauri::command]
fn cmd_tin_clip_polygon(
    state: State<'_, AppKernelState>,
    slot: i32,
    polygon: Vec<[f64; 3]>,
    keep_inside: bool,
) -> Result<(), String> {
    let flat: Vec<f64> = polygon.iter().flat_map(|p| p.iter().copied()).collect();
    let proj = &state.project;
    let st = unsafe {
        (proj.lib.geo_project_tin_clip_polygon)(
            proj.handle,
            slot,
            flat.as_ptr(),
            polygon.len() as u32,
            keep_inside,
        )
    };
    proj.lib.check_status(st)
}

#[tauri::command]
fn cmd_tin_undo(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    let proj = &state.project;
    proj.lib
        .check_status(unsafe { (proj.lib.geo_project_tin_undo)(proj.handle, slot) })
}

#[tauri::command]
fn cmd_tin_redo(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    let proj = &state.project;
    proj.lib
        .check_status(unsafe { (proj.lib.geo_project_tin_redo)(proj.handle, slot) })
}

#[tauri::command]
fn cmd_tin_get_history_state(
    state: State<'_, AppKernelState>,
    slot: i32,
) -> Result<HistoryStateDto, String> {
    let proj = &state.project;
    let mut can_undo = false;
    let mut can_redo = false;
    let st = unsafe {
        (proj.lib.geo_project_tin_get_history_state)(
            proj.handle,
            slot,
            &mut can_undo,
            &mut can_redo,
        )
    };
    proj.lib.check_status(st)?;
    Ok(HistoryStateDto { can_undo, can_redo })
}

#[tauri::command]
async fn cmd_compute_earthwork_exact(
    state: State<'_, AppKernelState>,
    period1_slot: i32,
    period2_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
) -> Result<GeoEarthworkSummary, String> {
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        let flat: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let mut summary = GeoEarthworkSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_compute_earthwork_exact)(
                proj.handle,
                period1_slot,
                period2_slot,
                if flat.is_empty() { ptr::null() } else { flat.as_ptr() },
                roi_polygon.len() as u32,
                0,
                &mut summary,
            )
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_compute_earthwork_grid(
    state: State<'_, AppKernelState>,
    period1_slot: i32,
    period2_slot: i32,
    grid_step: f64,
    roi_polygon: Vec<[f64; 3]>,
) -> Result<GeoEarthworkSummary, String> {
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        let flat: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let mut summary = GeoEarthworkSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_compute_earthwork_grid)(
                proj.handle,
                period1_slot,
                period2_slot,
                grid_step,
                if flat.is_empty() { ptr::null() } else { flat.as_ptr() },
                roi_polygon.len() as u32,
                0,
                &mut summary,
            )
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_compute_earthwork_grid_cells(
    state: State<'_, AppKernelState>,
    period1_slot: i32,
    period2_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
    params: GeoGridEarthworkParams,
    max_detail_cells: Option<u32>,
) -> Result<GridEarthworkFullResult, String> {
    let detail_cap = max_detail_cells.unwrap_or(20_000).clamp(1, 250_000);
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        proj.compute_earthwork_grid_cells(
            period1_slot,
            period2_slot,
            &roi_polygon,
            &params,
            detail_cap,
        )
    })
    .await
    .map_err(|e| format!("方格网法后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_compute_earthwork_sections(
    state: State<'_, AppKernelState>,
    period1_slot: i32,
    period2_slot: i32,
    alignment_polyline: Vec<[f64; 3]>,
    params: GeoSectionEarthworkParams,
) -> Result<SectionEarthworkFullResult, String> {
    if alignment_polyline.len() < 2 {
        return Err("横断面法中心线至少需要 2 个顶点".to_string());
    }
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        proj.compute_earthwork_sections(period1_slot, period2_slot, &alignment_polyline, &params)
    })
    .await
    .map_err(|e| format!("横断面法后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_solve_balance_elevation(
    state: State<'_, AppKernelState>,
    terrain_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
    params: GeoBalanceElevationParams,
) -> Result<GeoBalanceElevationSummary, String> {
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        proj.solve_balance_elevation(terrain_slot, &roi_polygon, &params)
    })
    .await
    .map_err(|e| format!("平衡标高试算后台任务调度异常: {}", e))?
}

#[tauri::command]
async fn cmd_compute_slope_grading(
    state: State<'_, AppKernelState>,
    original_slot: i32,
    base_polygon: Vec<[f64; 3]>,
    stages: Vec<GeoSlopeStageSpec>,
    params: GeoGradingParams,
    generate_merged_terrain: bool,
) -> Result<GradingSummaryDto, String> {
    let proj = Arc::clone(&state.project);
    tauri::async_runtime::spawn_blocking(move || {
        let flat_base: Vec<f64> = base_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let max_daylight_pts: u32 = 8192;
        let mut daylight_flat = vec![0.0f64; (max_daylight_pts as usize) * 3];
        let mut summary = GeoGradingSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_compute_slope_grading)(
                proj.handle,
                original_slot,
                flat_base.as_ptr(),
                base_polygon.len() as u32,
                stages.as_ptr(),
                stages.len() as u32,
                &params,
                generate_merged_terrain,
                daylight_flat.as_mut_ptr(),
                max_daylight_pts,
                &mut summary,
            )
        };
        proj.lib.check_status(st)?;

        let valid_dl_count = (summary.daylight_vertex_count.min(max_daylight_pts)) as usize;
        let mut daylight_polyline = Vec::with_capacity(valid_dl_count);
        for i in 0..valid_dl_count {
            daylight_polyline.push([
                daylight_flat[i * 3],
                daylight_flat[i * 3 + 1],
                daylight_flat[i * 3 + 2],
            ]);
        }
        Ok(GradingSummaryDto {
            base: summary,
            daylight_polyline,
        })
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?
}

// ==============================================================================
// 4. Tauri 主应用启动入口与自定义零拷贝二进制协议注册
// ==============================================================================

fn try_run_app() -> Result<(), String> {
    let mode_label = if cfg!(debug_assertions) {
        "DEBUG 模式"
    } else {
        "RELEASE 模式"
    };
    app_log(
        "INFO",
        "BOOT",
        &format!("=== GeoStudio 3D v3.3 ({}) 深化分析与全流程土方协同系统启动 ===", mode_label),
    );

    let kernel_lib = Arc::new(GeoKernelLib::load_auto(|msg| {
        app_log("INFO", "FFI", msg);
    })?);
    kernel_lib.set_log_callback(Some(cpp_kernel_log_bridge));
    kernel_lib.install_crash_diagnostics();

    let project = Arc::new(SafeGeoProject::new(kernel_lib)?);
    let protocol_project = Arc::clone(&project);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppKernelState { project })
        .setup(|_app| {
            app_log("INFO", "TAURI", "主窗口与 geotile:// (点云/TIN/热力图) 零拷贝协议就绪");
            Ok(())
        })
        .register_uri_scheme_protocol("geotile", move |_ctx, request| {
            let uri = request.uri();
            let path = uri.path();
            let query = uri.query().unwrap_or("");
            let clear_dirty = query.contains("clear=1");
            let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();

            let result: Result<Vec<u8>, String> = match segments.as_slice() {
                ["octree", slot_str, node_str] => {
                    match (slot_str.parse::<i32>(), node_str.parse::<u32>()) {
                        (Ok(s), Ok(nid)) => protocol_project.fetch_octree_packet(s, nid),
                        _ => Err("非法八叉树节点参数".to_string()),
                    }
                }
                ["tin", slot_str, tile_str] => {
                    match (slot_str.parse::<i32>(), tile_str.parse::<u32>()) {
                        (Ok(s), Ok(tidx)) => {
                            protocol_project.fetch_tin_tile_packet(s, tidx, clear_dirty)
                        }
                        _ => Err("非法三角网瓦片参数".to_string()),
                    }
                }
                ["heatmap", _tag] => protocol_project.fetch_last_heatmap_binary(),
                _ => Err(format!("未知几何瓦片协议路径: {}", path)),
            };

            match result {
                Ok(binary_bytes) => Response::builder()
                    .status(StatusCode::OK)
                    .header(CONTENT_TYPE, "application/octet-stream")
                    .header(CACHE_CONTROL, "no-store, no-cache, must-revalidate")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(binary_bytes)
                    .unwrap(),
                Err(err_msg) => {
                    app_log("ERROR", "GEOTILE", &format!("二进制几何请求 {} 失败: {}", path, err_msg));
                    Response::builder()
                        .status(StatusCode::BAD_REQUEST)
                        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
                        .header(CACHE_CONTROL, "no-store")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(err_msg.into_bytes())
                        .unwrap()
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            cmd_is_debug_mode,
            cmd_write_frontend_log,
            cmd_save_project_file,
            cmd_read_project_file,
            cmd_create_period_slot,
            cmd_remove_period_slot,
            cmd_clear_all_periods,
            cmd_list_period_slots,
            cmd_load_dat,
            cmd_load_sjw,
            cmd_export_sjw,
            cmd_build_octree,
            cmd_build_tin,
            cmd_query_visible_octree_nodes,
            cmd_query_elevation,
            cmd_get_dirty_tin_tiles,
            cmd_select_tin_triangles_frustum,
            cmd_get_tin_triangles_xyz,
            cmd_tin_delete_triangles,
            cmd_tin_clear,
            cmd_pick_tin_ray,
            cmd_tin_flip_edge,
            cmd_tin_modify_vertex_z,
            cmd_tin_insert_vertex,
            cmd_tin_insert_breakline,
            cmd_tin_delete_vertex,
            cmd_tin_clip_polygon,
            cmd_tin_undo,
            cmd_tin_redo,
            cmd_tin_get_history_state,
            cmd_compute_earthwork_exact,
            cmd_compute_earthwork_grid,
            cmd_compute_earthwork_grid_cells,
            cmd_compute_earthwork_sections,
            cmd_solve_balance_elevation,
            cmd_compute_slope_grading,
            commands_advanced::cmd_sample_multi_period_profile,
            commands_advanced::cmd_generate_cutfill_heatmap,
            commands_advanced::cmd_export_dxf,
            commands_advanced::cmd_export_xlsx_report,
            commands_advanced::cmd_import_dxf,
            commands_advanced::cmd_compute_strata_earthwork,
            commands_advanced::cmd_analyze_hydrology,
            commands_advanced::cmd_trace_water_drop,
            commands_advanced::cmd_measure_polygon_surface,
        ])
        .run(tauri::generate_context!())
        .map_err(|e| format!("Tauri 桌面窗口引擎启动失败: {}", e))
}

fn main() {
    init_app_logger();
    if let Err(err_msg) = try_run_app() {
        show_native_fatal_dialog("GeoStudio 3D 启动错误", &err_msg);
        std::process::exit(1);
    }
}

