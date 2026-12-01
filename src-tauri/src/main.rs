//! GeoStudio 3D Tauri v2 桌面端后端宿主入口 (v3.2.0 — 第三阶段核验分析与行业交付闭环版)
//!
//! 企业级健壮性与架构能力说明：
//!   1. 【跨平台 UTF-8 零乱码日志与全局 Rust Panic 全栈回溯】：
//!      - Windows 平台启动即锁定标准流为 `_O_TEXT` 并通过 Win32 `WriteConsoleW` / `WriteFile`
//!        直写中文日志，彻底免疫 MSVC UCRT Debug 断言；
//!      - 全局捕获 Rust Panic 与 C++20 崩溃/断言日志，同步汇聚至控制台与 `logs/geostudio3d.log`。
//!   2. 【企业级 `.geoproj` 工程文件原子防损读写】：
//!      - `cmd_save_project_file` 先写同目录 `.tmp` 并强制 `sync_all()` 落盘，再通过 `.bak` 备份
//!        原子替换目标 `.geoproj`，确保任意异常中断均不损毁已有工程文件。
//!   3. 【第三阶段核验与交付闭环全量原生命令】：
//!      - `cmd_sample_multi_period_profile`：后台线程池并发采样任意多期三角网沿指定切线的高程剖面；
//!      - `cmd_generate_cutfill_heatmap` + `geotile://heatmap/latest`：后台并行生成紧凑 3D 填挖高差
//!        热力网格并经自定义二进制协议以小端序 `GHTM` 零拷贝直传 WebGL2，杜绝大数组 JSON 序列化卡顿；
//!      - `cmd_export_dxf`：后台流式导出 AutoCAD R12 分层 `.dxf` 施工图纸（含 3DFACE、首/计曲线等高线、
//!        共享去重方格网与零填挖线、平面路线与多列排版 2D 横断面大样图集、放坡面与 CAD 矢量）；
//!      - `cmd_export_xlsx_report`：直连 C++20 内存无截断读取全量方格网与横断面明细，基于纯 Rust
//!        原生 OOXML 引擎原子写出审计级多工作表 `.xlsx` 土方工程计算书（自带实时 `SUM(...)` 复核公式）。
//!   4. 【完整保留第一、二阶段全套核心引擎能力】：
//!      - 任意多期 `.dat`/`.sjw` 点云与三角网、八叉树 LOD、AutoCAD 视锥体框选/批量删面/清网、
//!        统一 Undo/Redo、四大土方算量引擎（三棱柱 / 国标方格网 / 横断面 / 零填挖平衡标高）及多级放坡。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod kernel_ffi;
mod xlsx_exporter;

use kernel_ffi::{
    DxfCadEntityInputDto, GeoBalanceElevationParams, GeoBalanceElevationSummary, GeoCameraQuery,
    GeoDatSummary, GeoDxfExportParams, GeoDxfExportSummary, GeoEarthworkSummary, GeoGradingParams,
    GeoGradingSummary, GeoGridEarthworkParams, GeoHeatmapParams, GeoHeatmapSummary, GeoKernelLib,
    GeoOctreeSummary, GeoProfileSampleParams, GeoRayHitResult, GeoSectionEarthworkParams,
    GeoSjwExportSummary, GeoSjwImportSummary, GeoSlopeStageSpec, GeoStatus, GeoTinSummary,
    GridEarthworkFullResult, MultiPeriodProfileFullResult, SafeGeoProject,
    SectionEarthworkFullResult,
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
use xlsx_exporter::{export_earthwork_xlsx_report, ExcelExportRequestDto, ExcelExportSummaryDto};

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

fn app_log(level: &str, module: &str, msg: &str) {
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
// 2. Tauri 应用状态与数据传输对象 (DTO)
// ==============================================================================

struct AppKernelState {
    project: Arc<SafeGeoProject>,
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
// 3. `.geoproj` 工程文件原子防损持久化命令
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

// ==============================================================================
// 4. Tauri 业务命令集（涵盖第一、二、三阶段全套几何、算量、核验与出图接口）
// ==============================================================================

#[tauri::command]
fn cmd_is_debug_mode() -> bool {
    cfg!(debug_assertions)
}

#[tauri::command]
fn cmd_write_frontend_log(level: String, module: String, message: String) {
    let is_important = level.eq_ignore_ascii_case("ERROR") || level.eq_ignore_ascii_case("WARN");
    if cfg!(debug_assertions) || is_important {
        let mod_name = format!("FE:{}", module);
        app_log(&level, &mod_name, &message);
    }
}

#[tauri::command]
fn cmd_create_period_slot(state: State<'_, AppKernelState>) -> Result<i32, String> {
    let slot_id = state.project.create_period_slot().map_err(|e| {
        app_log("ERROR", "PERIOD", &format!("分配新期数槽位失败: {}", e));
        e
    })?;
    app_log("INFO", "PERIOD", &format!("动态创建新期数槽位: slot={}", slot_id));
    Ok(slot_id)
}

#[tauri::command]
fn cmd_remove_period_slot(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    app_log("INFO", "PERIOD", &format!("卸载并释放期数槽位: slot={}", slot));
    state.project.remove_slot(slot).map_err(|e| {
        app_log("ERROR", "PERIOD", &format!("卸载槽位 {} 失败: {}", slot, e));
        e
    })
}

#[tauri::command]
fn cmd_clear_all_periods(state: State<'_, AppKernelState>) -> Result<(), String> {
    app_log("INFO", "PERIOD", "清空工程全部期数数据");
    state.project.clear_all_periods().map_err(|e| {
        app_log("ERROR", "PERIOD", &format!("清空工程期数失败: {}", e));
        e
    })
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
    app_log(
        "INFO",
        "IPC",
        &format!(
            "开始导入点云: slot={}, coord_order={}, path={}",
            slot, coord_order, file_path
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();
    let res =
        tauri::async_runtime::spawn_blocking(move || proj.load_dat(slot, &file_path, coord_order))
            .await
            .map_err(|e| format!("后台任务调度异常: {}", e))?;
    match &res {
        Ok(s) => app_log(
            "INFO",
            "IPC",
            &format!(
                "导入点云完成: slot={}, valid_pts={}, 耗时 {:.1} ms",
                slot,
                s.valid_points,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log(
            "ERROR",
            "IPC",
            &format!("导入点云失败: slot={}, path={}, 原因={}", slot, path_for_log, e),
        ),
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
    app_log(
        "INFO",
        "SJW",
        &format!("开始无损导入 SJW 三角网: slot={}, tile_size={}, path={}", slot, ts, file_path),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();
    let res = tauri::async_runtime::spawn_blocking(move || proj.load_sjw(slot, &file_path, ts))
        .await
        .map_err(|e| format!("后台任务调度异常: {}", e))?;
    match &res {
        Ok(s) => app_log(
            "INFO",
            "SJW",
            &format!(
                "导入 SJW 完成: slot={}, valid_tris={}, unique_verts={}, tiles={}, 耗时 {:.1} ms",
                slot,
                s.valid_triangles,
                s.unique_vertices,
                s.total_tiles,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log(
            "ERROR",
            "SJW",
            &format!("导入 SJW 失败: slot={}, path={}, 原因={}", slot, path_for_log, e),
        ),
    }
    res
}

#[tauri::command]
async fn cmd_export_sjw(
    state: State<'_, AppKernelState>,
    slot: i32,
    file_path: String,
) -> Result<GeoSjwExportSummary, String> {
    app_log(
        "INFO",
        "SJW",
        &format!("开始无损导出 SJW 三角网: slot={}, path={}", slot, file_path),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();
    let res = tauri::async_runtime::spawn_blocking(move || proj.export_sjw(slot, &file_path))
        .await
        .map_err(|e| format!("后台任务调度异常: {}", e))?;
    match &res {
        Ok(s) => app_log(
            "INFO",
            "SJW",
            &format!(
                "导出 SJW 完成: slot={}, exported_tris={}, bytes={}, 耗时 {:.1} ms",
                slot,
                s.exported_triangles,
                s.bytes_written,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log(
            "ERROR",
            "SJW",
            &format!("导出 SJW 失败: slot={}, path={}, 原因={}", slot, path_for_log, e),
        ),
    }
    res
}

#[tauri::command]
async fn cmd_build_octree(
    state: State<'_, AppKernelState>,
    slot: i32,
) -> Result<GeoOctreeSummary, String> {
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        let params = unsafe { (proj.lib.geo_default_octree_params)() };
        let mut summary = GeoOctreeSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_build_octree)(proj.handle, slot, &params, &mut summary)
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?;
    if let Err(ref e) = res {
        app_log("ERROR", "OCTREE", &format!("构建八叉树失败 (slot={}): {}", slot, e));
    }
    res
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
    app_log(
        "INFO",
        "TIN",
        &format!(
            "开始构建三角网: slot={}, decimation={}, tile_size={}, max_edge={}",
            slot, decimation_grid_size, tile_size, max_edge
        ),
    );
    let res = tauri::async_runtime::spawn_blocking(move || {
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
    .map_err(|e| format!("后台任务调度异常: {}", e))?;
    if let Err(ref e) = res {
        app_log("ERROR", "TIN", &format!("构建三角网失败 (slot={}): {}", slot, e));
    }
    res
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
    for i in 0..6 {
        planes[i] = query.frustum_planes[i];
    }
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
fn cmd_get_dirty_tin_tiles(
    state: State<'_, AppKernelState>,
    slot: i32,
) -> Result<Vec<u32>, String> {
    let proj = &state.project;
    let mut count: u32 = 0;
    let st1 = unsafe {
        (proj.lib.geo_project_get_dirty_tin_tiles)(
            proj.handle,
            slot,
            ptr::null_mut(),
            0,
            &mut count,
        )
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
    for i in 0..4 {
        planes[i] = frustum_planes[i];
    }
    state
        .project
        .select_tin_triangles_frustum(slot, &planes, crossing_mode, max_results.unwrap_or(100_000))
        .map_err(|e| {
            app_log("ERROR", "SELECT", &format!("视锥体框选三角形失败 (slot={}): {}", slot, e));
            e
        })
}

#[tauri::command]
fn cmd_get_tin_triangles_xyz(
    state: State<'_, AppKernelState>,
    slot: i32,
    triangle_ids: Vec<u32>,
) -> Result<Vec<f64>, String> {
    state
        .project
        .get_tin_triangles_xyz(slot, &triangle_ids)
        .map_err(|e| {
            app_log("ERROR", "SELECT", &format!("提取选中三角形坐标失败 (slot={}): {}", slot, e));
            e
        })
}

#[tauri::command]
fn cmd_tin_delete_triangles(
    state: State<'_, AppKernelState>,
    slot: i32,
    triangle_ids: Vec<u32>,
) -> Result<u32, String> {
    app_log(
        "INFO",
        "ERASE",
        &format!("批量删除三角网三角形: slot={}, count={}", slot, triangle_ids.len()),
    );
    state
        .project
        .tin_delete_triangles(slot, &triangle_ids)
        .map_err(|e| {
            app_log("ERROR", "ERASE", &format!("批量删除三角形失败 (slot={}): {}", slot, e));
            e
        })
}

#[tauri::command]
fn cmd_tin_clear(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    app_log("INFO", "ERASE", &format!("删除整幅三角网: slot={}", slot));
    state.project.tin_clear(slot).map_err(|e| {
        app_log("ERROR", "ERASE", &format!("删除整幅三角网失败 (slot={}): {}", slot, e));
        e
    })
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
        (proj.lib.geo_project_tin_flip_edge)(
            proj.handle,
            slot,
            triangle_id,
            edge_slot,
            force_flip,
        )
    };
    proj.lib.check_status(st).map_err(|e| {
        app_log("ERROR", "EDIT", &format!("翻转边失败 (slot={}, tri={}): {}", slot, triangle_id, e));
        e
    })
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
    proj.lib.check_status(st).map_err(|e| {
        app_log("ERROR", "EDIT", &format!("修改点高程失败 (slot={}, vid={}): {}", slot, vertex_id, e));
        e
    })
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
    proj.lib.check_status(st).map_err(|e| {
        app_log("ERROR", "EDIT", &format!("插入新测点失败 (slot={}): {}", slot, e));
        e
    })?;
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
    proj.lib.check_status(st).map_err(|e| {
        app_log("ERROR", "EDIT", &format!("嵌入特征线失败 (slot={}, pts={}): {}", slot, polyline.len(), e));
        e
    })
}

#[tauri::command]
fn cmd_tin_delete_vertex(
    state: State<'_, AppKernelState>,
    slot: i32,
    vertex_id: u32,
) -> Result<(), String> {
    let proj = &state.project;
    let st = unsafe { (proj.lib.geo_project_tin_delete_vertex)(proj.handle, slot, vertex_id) };
    proj.lib.check_status(st).map_err(|e| {
        app_log("ERROR", "EDIT", &format!("删除顶点失败 (slot={}, vid={}): {}", slot, vertex_id, e));
        e
    })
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
    proj.lib.check_status(st).map_err(|e| {
        app_log("ERROR", "EDIT", &format!("多边形裁剪失败 (slot={}, pts={}): {}", slot, polygon.len(), e));
        e
    })
}

#[tauri::command]
fn cmd_tin_undo(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    let proj = &state.project;
    let st = unsafe { (proj.lib.geo_project_tin_undo)(proj.handle, slot) };
    proj.lib.check_status(st)
}

#[tauri::command]
fn cmd_tin_redo(state: State<'_, AppKernelState>, slot: i32) -> Result<(), String> {
    let proj = &state.project;
    let st = unsafe { (proj.lib.geo_project_tin_redo)(proj.handle, slot) };
    proj.lib.check_status(st)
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
    app_log(
        "INFO",
        "EARTHWORK",
        &format!(
            "开始精确三棱柱土方算量: slot1={}, slot2={}, roi_pts={}",
            period1_slot,
            period2_slot,
            roi_polygon.len()
        ),
    );
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        let flat: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let roi_ptr = if flat.is_empty() { ptr::null() } else { flat.as_ptr() };
        let mut summary = GeoEarthworkSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_compute_earthwork_exact)(
                proj.handle,
                period1_slot,
                period2_slot,
                roi_ptr,
                roi_polygon.len() as u32,
                0,
                &mut summary,
            )
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?;
    if let Err(ref e) = res {
        app_log("ERROR", "EARTHWORK", &format!("精确土方算量失败: {}", e));
    }
    res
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
    let res = tauri::async_runtime::spawn_blocking(move || {
        let flat: Vec<f64> = roi_polygon.iter().flat_map(|p| p.iter().copied()).collect();
        let roi_ptr = if flat.is_empty() { ptr::null() } else { flat.as_ptr() };
        let mut summary = GeoEarthworkSummary::default();
        let st = unsafe {
            (proj.lib.geo_project_compute_earthwork_grid)(
                proj.handle,
                period1_slot,
                period2_slot,
                grid_step,
                roi_ptr,
                roi_polygon.len() as u32,
                0,
                &mut summary,
            )
        };
        proj.lib.check_status(st)?;
        Ok(summary)
    })
    .await
    .map_err(|e| format!("后台任务调度异常: {}", e))?;
    if let Err(ref e) = res {
        app_log("ERROR", "EARTHWORK", &format!("网格微分土方估算失败: {}", e));
    }
    res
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
    app_log(
        "INFO",
        "GRID_EW",
        &format!(
            "开始方格网法土方算量: slot1={}, slot2={}, cell_size={}, rot_deg={}, uniform_z={}, roi_pts={}, detail_cap={}",
            period1_slot,
            period2_slot,
            params.cell_size,
            params.rotation_deg,
            params.use_uniform_design_elevation,
            roi_polygon.len(),
            detail_cap
        ),
    );

    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.compute_earthwork_grid_cells(
            period1_slot,
            period2_slot,
            &roi_polygon,
            &params,
            detail_cap,
        )
    })
    .await
    .map_err(|e| format!("方格网法后台任务调度异常: {}", e))?;

    match &res {
        Ok(r) => app_log(
            "INFO",
            "GRID_EW",
            &format!(
                "方格网法算量完成: {}x{} ({} 有效格, 回传 {} 格, 零线 {} 段) | 挖={:.2} m³, 填={:.2} m³, 耗时 {:.1} ms",
                r.summary.grid_cols,
                r.summary.grid_rows,
                r.summary.valid_cell_count,
                r.cells.len(),
                r.zero_contours.len(),
                r.summary.cut_volume_m3,
                r.summary.fill_volume_m3,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "GRID_EW", &format!("方格网法算量失败: {}", e)),
    }
    res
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
        return Err("横断面法中心线至少需要 2 个顶点，请先绘制并指定中心线".to_string());
    }

    app_log(
        "INFO",
        "SECTION_EW",
        &format!(
            "开始横断面法土方算量: slot1={}, slot2={}, align_pts={}, interval={}, L/R={}/{}, step={}, method={}",
            period1_slot,
            period2_slot,
            alignment_polyline.len(),
            params.station_interval,
            params.left_width,
            params.right_width,
            params.sample_step,
            params.volume_method
        ),
    );

    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.compute_earthwork_sections(period1_slot, period2_slot, &alignment_polyline, &params)
    })
    .await
    .map_err(|e| format!("横断面法后台任务调度异常: {}", e))?;

    match &res {
        Ok(r) => app_log(
            "INFO",
            "SECTION_EW",
            &format!(
                "横断面法算量完成: {} 桩号 (总长 {:.2} m) | 挖={:.2} m³, 填={:.2} m³, 耗时 {:.1} ms",
                r.summary.station_count,
                r.summary.total_alignment_length_m,
                r.summary.cut_volume_m3,
                r.summary.fill_volume_m3,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "SECTION_EW", &format!("横断面法算量失败: {}", e)),
    }
    res
}

#[tauri::command]
async fn cmd_solve_balance_elevation(
    state: State<'_, AppKernelState>,
    terrain_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
    params: GeoBalanceElevationParams,
) -> Result<GeoBalanceElevationSummary, String> {
    app_log(
        "INFO",
        "BALANCE_Z",
        &format!(
            "开始土方平衡标高自动试算: slot={}, roi_pts={}, ratio={}, target_net={}, tol={}",
            terrain_slot,
            roi_polygon.len(),
            params.cut_to_fill_ratio,
            params.target_net_volume_m3,
            params.elevation_tolerance_m
        ),
    );

    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.solve_balance_elevation(terrain_slot, &roi_polygon, &params)
    })
    .await
    .map_err(|e| format!("平衡标高试算后台任务调度异常: {}", e))?;

    match &res {
        Ok(s) => app_log(
            "INFO",
            "BALANCE_Z",
            &format!(
                "平衡标高试算完成: H*={:.4} m (local={:.4} m), 挖={:.2} m³, 填={:.2} m³, 残差={:.4} m³, 迭代 {} 次, 耗时 {:.1} ms",
                s.balanced_global_z,
                s.balanced_local_z,
                s.cut_volume_m3,
                s.fill_volume_m3,
                s.residual_volume_m3,
                s.iterations,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "BALANCE_Z", &format!("平衡标高试算失败: {}", e)),
    }
    res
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
    app_log(
        "INFO",
        "GRADING",
        &format!(
            "开始多级放坡建模: orig_slot={}, base_pts={}, stages={}, dir={}, vmode={}, auto_daylight={}, extend_last={}, max_ext_h={}, stitch={}",
            original_slot,
            base_polygon.len(),
            stages.len(),
            params.direction,
            params.vertical_mode,
            params.auto_daylight_to_terrain,
            params.extend_last_stage_to_terrain,
            params.max_extension_height,
            generate_merged_terrain
        ),
    );

    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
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
    .map_err(|e| format!("后台任务调度异常: {}", e))?;

    match &res {
        Ok(dto) => app_log(
            "INFO",
            "GRADING",
            &format!(
                "多级放坡完成: stages_used={}, converged={}, dl_pts={}, cut={:.2} m³, fill={:.2} m³, 耗时 {:.1} ms",
                dto.base.actual_stages_used,
                dto.base.daylight_converged,
                dto.daylight_polyline.len(),
                dto.base.earthwork.cut_volume_m3,
                dto.base.earthwork.fill_volume_m3,
                dto.base.elapsed_seconds * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "GRADING", &format!("多级放坡建模失败: {}", e)),
    }

    res
}

// ------------------------------------------------------------------------------
// 第三阶段新增 4 个原生核验分析与行业交付命令
// ------------------------------------------------------------------------------

/// 第三阶段命令 1：沿指定折线并发采样任意多期地形高程剖面（供实时 2D 剖面对比窗核查）
#[tauri::command]
async fn cmd_sample_multi_period_profile(
    state: State<'_, AppKernelState>,
    slot_ids: Vec<i32>,
    polyline: Vec<[f64; 3]>,
    params: GeoProfileSampleParams,
) -> Result<MultiPeriodProfileFullResult, String> {
    if slot_ids.is_empty() {
        return Err("请至少选择 1 个有效地形曲面期数执行剖面采样".to_string());
    }
    if polyline.len() < 2 {
        return Err("剖面切线至少需要 2 个坐标顶点".to_string());
    }

    app_log(
        "INFO",
        "PROFILE",
        &format!(
            "开始多期实时剖面采样: slots={:?}, poly_pts={}, step={:.2}m",
            slot_ids,
            polyline.len(),
            params.sample_step_m
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.sample_multi_period_profile(&slot_ids, &polyline, &params)
    })
    .await
    .map_err(|e| format!("多期剖面采样后台任务调度异常: {}", e))?;

    match &res {
        Ok(r) => app_log(
            "INFO",
            "PROFILE",
            &format!(
                "多期实时剖面采样完成: {} 期, {} 点 (全长 {:.2}m), 耗时 {:.1} ms",
                r.summary.series_count,
                r.summary.sample_count,
                r.summary.total_length_m,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "PROFILE", &format!("多期实时剖面采样失败: {}", e)),
    }
    res
}

/// 第三阶段命令 2：后台并行生成填挖高差 3D 红蓝热力网格（随后由前端经 geotile://heatmap/latest 零拷贝拉取）
#[tauri::command]
async fn cmd_generate_cutfill_heatmap(
    state: State<'_, AppKernelState>,
    period1_slot: i32,
    period2_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
    params: GeoHeatmapParams,
) -> Result<GeoHeatmapSummary, String> {
    app_log(
        "INFO",
        "HEATMAP",
        &format!(
            "开始生成填挖高差 3D 红蓝热力图: slot1={}, slot2={}, step={}, max_cells={}, uniform_z={}, roi_pts={}",
            period1_slot,
            period2_slot,
            params.grid_step_m,
            params.max_grid_cells,
            params.use_uniform_design_elevation,
            roi_polygon.len()
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.generate_cutfill_heatmap(period1_slot, period2_slot, &roi_polygon, &params)
    })
    .await
    .map_err(|e| format!("3D 热力图后台任务调度异常: {}", e))?;

    match &res {
        Ok(s) => app_log(
            "INFO",
            "HEATMAP",
            &format!(
                "3D 填挖热力网格就绪: {} 顶点, {} 三角形 (步长 {:.2}m), ΔZ=[{:.2}, {:.2}]m, 耗时 {:.1} ms",
                s.vertex_count,
                s.triangle_count,
                s.effective_grid_step_m,
                s.min_delta_z_m,
                s.max_delta_z_m,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "HEATMAP", &format!("生成 3D 热力图失败: {}", e)),
    }
    res
}

/// 第三阶段命令 3：后台流式原子导出 AutoCAD R12 分层 `.dxf` 工程图纸
#[tauri::command]
async fn cmd_export_dxf(
    state: State<'_, AppKernelState>,
    file_path: String,
    base_tin_slot: i32,
    params: GeoDxfExportParams,
    cad_entities: Vec<DxfCadEntityInputDto>,
) -> Result<GeoDxfExportSummary, String> {
    if file_path.trim().is_empty() {
        return Err("DXF 导出失败：目标文件路径为空".to_string());
    }
    app_log(
        "INFO",
        "DXF_EXPORT",
        &format!(
            "开始导出 AutoCAD 分层 DXF 图纸: path={}, base_slot={}, cad_entities={}",
            file_path,
            base_tin_slot,
            cad_entities.len()
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.export_dxf(&file_path, base_tin_slot, &params, &cad_entities)
    })
    .await
    .map_err(|e| format!("DXF 导出后台任务调度异常: {}", e))?;

    match &res {
        Ok(s) => app_log(
            "INFO",
            "DXF_EXPORT",
            &format!(
                "分层 DXF 导出完成: path={}, total_entities={}, faces={}, contours={}, grid_cells={}, section_sheets={}, size={:.1} KB, 耗时 {:.1} ms",
                path_for_log,
                s.total_entities_written,
                s.tin_faces_written,
                s.contour_segments_written,
                s.grid_cells_written,
                s.section_sheets_written,
                (s.bytes_written as f64) / 1024.0,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log(
            "ERROR",
            "DXF_EXPORT",
            &format!("分层 DXF 导出失败: path={}, 原因={}", path_for_log, e),
        ),
    }
    res
}

/// 第三阶段命令 4：后台原子导出审计级多工作表 `.xlsx` 土方工程计算书（全量无截断直连 C++20 缓存）
#[tauri::command]
async fn cmd_export_xlsx_report(
    state: State<'_, AppKernelState>,
    file_path: String,
    request: ExcelExportRequestDto,
) -> Result<ExcelExportSummaryDto, String> {
    if file_path.trim().is_empty() {
        return Err("Excel 计算书导出失败：目标文件路径为空".to_string());
    }
    app_log(
        "INFO",
        "XLSX_EXPORT",
        &format!(
            "开始导出审计级 .xlsx 土方计算书: path={}, periods={}, tasks={}, grid={}, section={}",
            file_path,
            request.periods.len(),
            request.tasks.len(),
            request.include_grid_sheet,
            request.include_section_sheet
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();

    let res = tauri::async_runtime::spawn_blocking(move || {
        // 优先从 C++20 内核实时获取权威主 RTC 原点，若尚未初始化则回退至前端传入值
        let rtc_origin = proj
            .get_master_rtc()
            .ok()
            .flatten()
            .unwrap_or(request.master_rtc_origin);

        let grid_cells = if request.include_grid_sheet {
            proj.get_last_grid_cells_all().unwrap_or_default()
        } else {
            Vec::new()
        };
        let section_stations = if request.include_section_sheet {
            proj.get_last_section_stations_all().unwrap_or_default()
        } else {
            Vec::new()
        };

        export_earthwork_xlsx_report(&file_path, &request, rtc_origin, &grid_cells, &section_stations)
    })
    .await
    .map_err(|e| format!("Excel 导出后台任务调度异常: {}", e))?;

    match &res {
        Ok(s) => app_log(
            "INFO",
            "XLSX_EXPORT",
            &format!(
                "审计级 .xlsx 计算书导出完成: path={}, sheets={}, grid_rows={}, section_rows={}, profile_rows={}, size={:.1} KB, 耗时 {:.1} ms",
                path_for_log,
                s.sheet_count,
                s.grid_rows_written,
                s.section_rows_written,
                s.profile_rows_written,
                (s.bytes_written as f64) / 1024.0,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log(
            "ERROR",
            "XLSX_EXPORT",
            &format!("导出 .xlsx 计算书失败: path={}, 原因={}", path_for_log, e),
        ),
    }
    res
}

// ==============================================================================
// 5. Tauri 主应用启动入口与自定义零拷贝二进制协议注册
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
        &format!("=== GeoStudio 3D v3.2 ({}) 核验分析与行业交付工程系统启动 ===", mode_label),
    );

    let kernel_lib = Arc::new(GeoKernelLib::load_auto(|msg| {
        app_log("INFO", "FFI", msg);
    })?);
    kernel_lib.set_log_callback(Some(cpp_kernel_log_bridge));
    kernel_lib.install_crash_diagnostics();

    let project = Arc::new(SafeGeoProject::new(kernel_lib)?);
    let protocol_project = Arc::clone(&project);

    app_log("INFO", "TAURI", "正在初始化 Tauri v2 桌面窗口与 WebView2 渲染引擎...");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppKernelState { project })
        .setup(|_app| {
            app_log("INFO", "TAURI", "主窗口与自定义二进制协议 geotile:// (点云/TIN/热力图) 就绪");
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
                    let slot = slot_str
                        .parse::<i32>()
                        .map_err(|_| "非法期数槽位编号".to_string());
                    let node_id = node_str
                        .parse::<u32>()
                        .map_err(|_| "非法八叉树节点编号".to_string());
                    match (slot, node_id) {
                        (Ok(s), Ok(nid)) => protocol_project.fetch_octree_packet(s, nid),
                        (Err(e), _) | (_, Err(e)) => Err(e),
                    }
                }
                ["tin", slot_str, tile_str] => {
                    let slot = slot_str
                        .parse::<i32>()
                        .map_err(|_| "非法期数槽位编号".to_string());
                    let tile_idx = tile_str
                        .parse::<u32>()
                        .map_err(|_| "非法三角网瓦片编号".to_string());
                    match (slot, tile_idx) {
                        (Ok(s), Ok(tidx)) => {
                            protocol_project.fetch_tin_tile_packet(s, tidx, clear_dirty)
                        }
                        (Err(e), _) | (_, Err(e)) => Err(e),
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
            cmd_sample_multi_period_profile,
            cmd_generate_cutfill_heatmap,
            cmd_export_dxf,
            cmd_export_xlsx_report,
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

