//! 第三、四阶段高阶核验、行业交付与深化工程分析 Tauri IPC 命令模块 (v3.3.0)
//!
//! 模块化拆分设计：
//!   将重型分析与文件导出命令独立抽离至本模块，全部通过 `tauri::async_runtime::spawn_blocking`
//!   在后台线程池中并发执行，彻底避免阻塞 Tauri 主消息循环与 WebView2 60FPS 交互渲染：
//!     1. 【第三阶段：核验与交付】：
//!        - `cmd_sample_multi_period_profile` ：多期实时高程剖面并发采样；
//!        - `cmd_generate_cutfill_heatmap`    ：填挖高差 3D 红蓝热力网格生成；
//!        - `cmd_export_dxf`                  ：AutoCAD R12 分层 `.dxf` 施工图纸原子导出；
//!        - `cmd_export_xlsx_report`          ：原生 OOXML 多工作表审计级 `.xlsx` 土方计算书导出
//!          （自动无截断汇入方格网明细、横断面明细、实时剖面数据及第四阶段多地层剥离计量附表 5）。
//!     2. 【第四阶段：深化分析与双向 CAD 协同】：
//!        - `cmd_import_dxf`                  ：AutoCAD ASCII `.dxf` 红线/矢量无损双向导入；
//!        - `cmd_compute_strata_earthwork`    ：多地层土石方分层剥离计量与工程造价核算；
//!        - `cmd_analyze_hydrology`           ：Priority-Flood 低洼积水坑检测与 D8 坡面流向分析；
//!        - `cmd_trace_water_drop`            ：RK2 连续地表梯度落水点三维径流路径追踪；
//!        - `cmd_measure_polygon_surface`     ：任意凹凸闭合多边形 3D 贴地斜表面积精密量测。

use crate::kernel_ffi::{
    DxfCadEntityInputDto, DxfImportFullResult, DxfImportParamsDto, GeoDxfExportParams,
    GeoDxfExportSummary, GeoHeatmapParams, GeoHeatmapSummary, GeoHydrologyParams,
    GeoProfileSampleParams, GeoStrataEarthworkParams, GeoSurfaceMeasureSummary, GeoWaterDropParams,
    HydrologyAnalysisFullResult, MultiPeriodProfileFullResult, StrataEarthworkFullResult,
    StratumLayerInputDto, WaterDropTraceFullResult,
};
use crate::xlsx_exporter::{
    export_earthwork_xlsx_report, ExcelExportRequestDto, ExcelExportSummaryDto,
};
use crate::{app_log, AppKernelState};
use std::sync::Arc;
use std::time::Instant;
use tauri::State;

// ==============================================================================
// 一、第三阶段：多期实时剖面对比、3D 热力图、分层 DXF 出图与审计级 Excel 计算书
// ==============================================================================

#[tauri::command]
pub async fn cmd_sample_multi_period_profile(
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

#[tauri::command]
pub async fn cmd_generate_cutfill_heatmap(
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

#[tauri::command]
pub async fn cmd_export_dxf(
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

#[tauri::command]
pub async fn cmd_export_xlsx_report(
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
            "开始导出审计级 .xlsx 土方计算书: path={}, periods={}, tasks={}, grid={}, section={}, strata={}",
            file_path,
            request.periods.len(),
            request.tasks.len(),
            request.include_grid_sheet,
            request.include_section_sheet,
            request.include_strata_sheet
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();

    let res = tauri::async_runtime::spawn_blocking(move || {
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
        let strata_layers = if request.include_strata_sheet {
            proj.get_last_strata_layers_all().unwrap_or_default()
        } else {
            Vec::new()
        };

        export_earthwork_xlsx_report(
            &file_path,
            &request,
            rtc_origin,
            &grid_cells,
            &section_stations,
            &strata_layers,
        )
    })
    .await
    .map_err(|e| format!("Excel 导出后台任务调度异常: {}", e))?;

    match &res {
        Ok(s) => app_log(
            "INFO",
            "XLSX_EXPORT",
            &format!(
                "审计级 .xlsx 计算书导出完成: path={}, sheets={}, grid={}, section={}, profile={}, strata={}, size={:.1} KB, 耗时 {:.1} ms",
                path_for_log,
                s.sheet_count,
                s.grid_rows_written,
                s.section_rows_written,
                s.profile_rows_written,
                s.strata_rows_written,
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
// 二、第四阶段：DXF 双向导入、多地层土石方剥离、场地水文排水与 3D 表面积量测
// ==============================================================================

#[tauri::command]
pub async fn cmd_import_dxf(
    state: State<'_, AppKernelState>,
    file_path: String,
    params: DxfImportParamsDto,
) -> Result<DxfImportFullResult, String> {
    if file_path.trim().is_empty() {
        return Err("DXF 导入失败：文件路径为空".to_string());
    }
    app_log(
        "INFO",
        "DXF_IMPORT",
        &format!(
            "开始导入 AutoCAD DXF 矢量图纸: path={}, layer_filter='{}', arc_step={:.2}m",
            file_path, params.layer_filter, params.arc_tessellate_step_m
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);
    let path_for_log = file_path.clone();

    let res = tauri::async_runtime::spawn_blocking(move || proj.import_dxf(&file_path, &params))
        .await
        .map_err(|e| format!("DXF 导入后台任务调度异常: {}", e))?;

    match &res {
        Ok(r) => app_log(
            "INFO",
            "DXF_IMPORT",
            &format!(
                "DXF 导入完成: path={}, 共 {} 实体 (点={}, PLINE={}, 3DPOLY={}, 跳过={}), 耗时 {:.1} ms",
                path_for_log,
                r.entities.len(),
                r.summary.point_count,
                r.summary.pline_count,
                r.summary.poly3d_count,
                r.summary.skipped_entities,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log(
            "ERROR",
            "DXF_IMPORT",
            &format!("DXF 导入失败: path={}, 原因={}", path_for_log, e),
        ),
    }
    res
}

#[tauri::command]
pub async fn cmd_compute_strata_earthwork(
    state: State<'_, AppKernelState>,
    period1_slot: i32,
    period2_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
    layers: Vec<StratumLayerInputDto>,
    params: GeoStrataEarthworkParams,
) -> Result<StrataEarthworkFullResult, String> {
    if layers.is_empty() {
        return Err("至少需要定义 1 个岩土分层参数".to_string());
    }
    app_log(
        "INFO",
        "STRATA_EW",
        &format!(
            "开始多地层土石方剥离计量: slot1={}, slot2={}, layers={}, step={}, uniform_z={}, roi_pts={}",
            period1_slot,
            period2_slot,
            layers.len(),
            params.grid_step_m,
            params.use_uniform_design_elevation,
            roi_polygon.len()
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);

    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.compute_strata_earthwork(period1_slot, period2_slot, &roi_polygon, &layers, &params)
    })
    .await
    .map_err(|e| format!("多地层土石方算量后台任务调度异常: {}", e))?;

    match &res {
        Ok(r) => app_log(
            "INFO",
            "STRATA_EW",
            &format!(
                "多地层剥离计量完成: {} 层 | 总挖={:.2} m³, 总填={:.2} m³, 估算造价={:.2} 元, 耗时 {:.1} ms",
                r.layers.len(),
                r.summary.total_cut_volume_m3,
                r.summary.total_fill_volume_m3,
                r.summary.total_estimated_cost_cny,
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "STRATA_EW", &format!("多地层土石方算量失败: {}", e)),
    }
    res
}

#[tauri::command]
pub async fn cmd_analyze_hydrology(
    state: State<'_, AppKernelState>,
    terrain_slot: i32,
    roi_polygon: Vec<[f64; 3]>,
    params: GeoHydrologyParams,
) -> Result<HydrologyAnalysisFullResult, String> {
    app_log(
        "INFO",
        "HYDROLOGY",
        &format!(
            "开始场地水文坡面流向与积水坑检测: slot={}, step={}, min_depth={}m, roi_pts={}",
            terrain_slot,
            params.grid_step_m,
            params.min_pond_depth_m,
            roi_polygon.len()
        ),
    );
    let t0 = Instant::now();
    let proj = Arc::clone(&state.project);

    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.analyze_hydrology(terrain_slot, &roi_polygon, &params)
    })
    .await
    .map_err(|e| format!("场地水文分析后台任务调度异常: {}", e))?;

    match &res {
        Ok(r) => app_log(
            "INFO",
            "HYDROLOGY",
            &format!(
                "水文分析完成: 检出 {} 个积水坑 (总积水面积 {:.1} m², 蓄水 {:.1} m³), {} 支流向箭头, 耗时 {:.1} ms",
                r.summary.ponding_basin_count,
                r.summary.total_ponding_area_m2,
                r.summary.total_ponding_volume_m3,
                r.flow_arrows.len(),
                t0.elapsed().as_secs_f64() * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "HYDROLOGY", &format!("场地水文分析失败: {}", e)),
    }
    res
}

#[tauri::command]
pub async fn cmd_trace_water_drop(
    state: State<'_, AppKernelState>,
    terrain_slot: i32,
    start_local_xyz: [f64; 3],
    params: GeoWaterDropParams,
) -> Result<WaterDropTraceFullResult, String> {
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.trace_water_drop(terrain_slot, start_local_xyz, &params)
    })
    .await
    .map_err(|e| format!("落水径流追踪后台任务调度异常: {}", e))?;

    if let Err(ref e) = res {
        app_log(
            "ERROR",
            "WATER_DROP",
            &format!("落水径流追踪失败 (slot={}): {}", terrain_slot, e),
        );
    }
    res
}

#[tauri::command]
pub async fn cmd_measure_polygon_surface(
    state: State<'_, AppKernelState>,
    terrain_slot: i32,
    polygon: Vec<[f64; 3]>,
) -> Result<GeoSurfaceMeasureSummary, String> {
    if polygon.len() < 3 {
        return Err("闭合量测多边形至少需要 3 个顶点".to_string());
    }
    let proj = Arc::clone(&state.project);
    let res = tauri::async_runtime::spawn_blocking(move || {
        proj.measure_polygon_surface(terrain_slot, &polygon)
    })
    .await
    .map_err(|e| format!("三维表面积量测后台任务调度异常: {}", e))?;

    match &res {
        Ok(s) => app_log(
            "INFO",
            "MEASURE",
            &format!(
                "三维贴地表面积量测完成: 投影面积={:.2} m², 贴地斜表面积={:.2} m², 平均坡度={:.1}°, 耗时 {:.1} ms",
                s.area_2d_m2,
                s.surface_area_3d_m2,
                s.mean_slope_deg,
                s.elapsed_seconds * 1000.0
            ),
        ),
        Err(e) => app_log("ERROR", "MEASURE", &format!("三维表面积量测失败: {}", e)),
    }
    res
}

