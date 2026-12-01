/**
 * @file earthwork_grading_controller.ts
 * @brief 四大工程土方算量引擎（三棱柱 / 国标方格网 / 横断面 / 零填挖平衡标高）与多级放坡统一控制器 (v3.1.1)
 *
 * 企业级核心能力与交互闭环：
 *   1. 【四大土方算量引擎选项卡协同工作台 (`switchEarthworkSubMode`)】：
 *      - **三角网法 (`tin`)**：两期精确三棱柱布尔叠加与快速并行网格微分估算；
 *      - **方格网法 (`grid_cells`)**：自定义边长、任意旋转方位角、支持“两期对比”与“统一平场标高”双模式、
 *        自动绘制挖填分色 3D 方格网与 Marching Squares 零填挖分界线，并提供可点击定位的逐格工程明细表；
 *      - **横断面法 (`section`)**：绑定任意 CAD 多段线作为中心线，自定义起算里程、桩距、左右宽度、采样步长、
 *        平均断面法 / 棱台法公式，自动绘制全线原地面与设计面三维断面折线，点击明细表任意桩号即在 3D 视口
 *        高亮锁定该断面；
 *      - **平衡标高试算 (`balance`)**：支持压实/松散折算系数 $k_s$、目标净土方量与任意凹凸 ROI，毫秒级自动
 *        反算最优平衡大地标高 $H^*$ 并叠加半透明翠绿参考水平面，支持**一键回填至多级放坡或方格网平场标高**。
 *   2. 【方案台账归档与历史回显 (`displayHistoricalEarthworkTask`)】：
 *      - 四类算量结果均自动归档至左侧工程资源树【土方算量方案与报告】，点击历史方案自动切至对应子标签、
 *        恢复汇总指标、明细表与三维叠加层；同时对外暴露只读成果访问器 (`getActiveGridResult` / `getActiveSectionResult`)
 *        以支撑后续 DXF/Excel 成果导出与二维剖面核验。
 *   3. 【多级放坡与 `.geoproj` 工程全量快照】：
 *      - 完整保留向内/向外多级放坡与最后一级自动延长至原地面相交能力，并提供四套配置快照读写方法。
 */

import {
  BalanceElevationParams,
  BalanceElevationSummary,
  EarthworkSummary,
  GradingParams,
  GridCellDetail,
  GridEarthworkParams,
  GridEarthworkResult,
  GridEarthworkSummary,
  SectionEarthworkParams,
  SectionEarthworkResult,
  SectionEarthworkSummary,
  SectionStationRecord,
  SectionVolumeMethod,
  SlopeStageSpec,
  SurfaceSlot,
  formatMileageStation,
} from '../types/geo_protocol';
import {
  EarthworkSubMode,
  EarthworkTaskRecord,
  SavedBalanceElevationConfig,
  SavedGradingConfig,
  SavedGridEarthworkConfig,
  SavedSectionEarthworkConfig,
  createDefaultBalanceElevationConfig,
  createDefaultGradingConfig,
  createDefaultGridEarthworkConfig,
  createDefaultSectionEarthworkConfig,
} from '../types/project_schema';
import { AppSharedContext } from './app_state';

export interface EarthworkGradingHooks {
  getActiveRoiPolygon: () => {
    polygon?: Array<[number, number, number]>;
    label: string;
  };
  getActiveAlignmentPolyline: () => {
    polyline: Array<[number, number, number]>;
    label: string;
  };
  getActiveGradingPolygon: () => Array<[number, number, number]>;
  onStartManualGradingDraw: () => void;
  onStartDrawAlignment: () => void;
}

// 右侧明细表前端 DOM 单次最多渲染行数，防止万级方格/桩号造成浏览器布局卡顿（汇总与 3D 仍保持全量）
const MAX_GRID_TABLE_DOM_ROWS = 400;
const MAX_SECTION_TABLE_DOM_ROWS = 500;

export class EarthworkGradingController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: EarthworkGradingHooks;

  private gradingStages: SlopeStageSpec[] = createDefaultGradingConfig().stages;
  private activeGridResult: GridEarthworkResult | null = null;
  private activeSectionResult: SectionEarthworkResult | null = null;
  private highlightedStationIndex: number | null = null;

  constructor(ctx: AppSharedContext, hooks: EarthworkGradingHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  /**
   * 获取当前激活的方格网法完整算量结果（供三维交互定位与后续报表/图纸导出模块读取）
   */
  public getActiveGridResult(): GridEarthworkResult | null {
    return this.activeGridResult;
  }

  /**
   * 获取当前激活的横断面法完整算量结果（供三维交互定位、剖面核验与后续报表/图纸导出模块读取）
   */
  public getActiveSectionResult(): SectionEarthworkResult | null {
    return this.activeSectionResult;
  }

  public bindEvents(): void {
    this.bindRibbonAndSubTabEvents();
    this.bindTinEarthworkEvents();
    this.bindGridEarthworkEvents();
    this.bindSectionEarthworkEvents();
    this.bindBalanceElevationEvents();
    this.bindSlopeGradingEvents();

    this.switchEarthworkSubMode(this.ctx.activeEarthworkSubMode);
    this.syncGridUniformDesignUiState();
    this.syncSectionUniformDesignUiState();
    this.syncGradingExtensionUiState();
    this.renderGradingStagesList();
  }

  // ============================================================================
  // 一、顶部 Ribbon 与算量四模式子选项卡切换
  // ============================================================================

  private bindRibbonAndSubTabEvents(): void {
    // 顶部 Ribbon【土方算量】快捷入口
    document.getElementById('btn-ribbon-open-ew')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({
        kind: 'earthwork_task',
        taskId: null,
        subMode: this.ctx.activeEarthworkSubMode,
      });
    });
    document.getElementById('btn-ribbon-ew-exact')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null, subMode: 'tin' });
      void this.handleComputeEarthwork(true);
    });
    document.getElementById('btn-ribbon-ew-grid-cells')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null, subMode: 'grid_cells' });
    });
    document.getElementById('btn-ribbon-ew-sections')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null, subMode: 'section' });
    });
    document.getElementById('btn-ribbon-ew-balance')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null, subMode: 'balance' });
    });

    // 顶部 Ribbon【场地与放坡】快捷入口
    document.getElementById('btn-ribbon-open-grading')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'grading_task' });
    });
    document.getElementById('btn-ribbon-run-grading')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'grading_task' });
      void this.handleRunSlopeGrading();
    });

    // 右侧算量面板内 4 模式子选项卡
    document.querySelectorAll<HTMLButtonElement>('.ew-subtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn.dataset.ewSubtab ?? 'tin') as EarthworkSubMode;
        this.switchEarthworkSubMode(mode);
      });
    });

    // 一键清除三维视口中全部算量叠加层（方格网/零填挖线/横断面线/平衡平面）
    document.getElementById('btn-clear-ew-overlays')?.addEventListener('click', () => {
      this.ctx.viewport.clearAllEarthworkAnalysisOverlays();
      this.highlightedStationIndex = null;
      this.ctx.setStatus('已清除三维视口中的方格网、零填挖线、横断面与平衡参考平面叠加层');
    });
  }

  /**
   * 切换右侧土方算量工作台的 4 个专业子模式（三角网法 / 方格网法 / 横断面法 / 平衡标高）
   */
  public switchEarthworkSubMode(mode: EarthworkSubMode): void {
    this.ctx.activeEarthworkSubMode = mode;

    document.querySelectorAll<HTMLButtonElement>('.ew-subtab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ewSubtab === mode);
    });
    document.querySelectorAll<HTMLElement>('.ew-subpanel').forEach((panel) => {
      panel.style.display = panel.dataset.ewSubpanel === mode ? 'block' : 'none';
    });

    // 平衡标高试算仅依赖单期原地面，隐藏对比期下拉减少干扰；其余模式按需显示对比期
    const targetGroup = document.getElementById('group-ew-target-period');
    if (targetGroup) {
      targetGroup.style.display = mode === 'balance' ? 'none' : 'block';
    }
  }

  /**
   * 同步默认平场高程建议值（导入首期测绘数据锁定 RTC 原点后自动调用）
   */
  public syncSuggestedDesignElevation(midGlobalZ: number): void {
    if (!Number.isFinite(midGlobalZ)) return;
    const gridZInp = document.getElementById('num-ew-grid-design-z') as HTMLInputElement | null;
    if (gridZInp) gridZInp.value = midGlobalZ.toFixed(2);
    const secZInp = document.getElementById('num-ew-sec-design-z') as HTMLInputElement | null;
    if (secZInp) secZInp.value = midGlobalZ.toFixed(2);
  }

  // ============================================================================
  // 二、模式 1：两期三角网法（精确三棱柱布尔叠加 + 快速微分估算）
  // ============================================================================

  private bindTinEarthworkEvents(): void {
    document.getElementById('sel-ew-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedEwBaseSlot = Number.isInteger(val) ? val : null;
      this.ctx.markProjectDirty();
    });
    document.getElementById('sel-ew-target-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedEwTargetSlot = Number.isInteger(val) ? val : null;
      this.ctx.markProjectDirty();
    });
    document.getElementById('btn-swap-ew-periods')?.addEventListener('click', () => {
      const tmp = this.ctx.selectedEwBaseSlot;
      this.ctx.selectedEwBaseSlot = this.ctx.selectedEwTargetSlot;
      this.ctx.selectedEwTargetSlot = tmp;
      this.ctx.syncAllPeriodSelectors();
      this.ctx.markProjectDirty();
    });
    document.getElementById('btn-calc-ew-exact')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(true);
    });
    document.getElementById('btn-calc-ew-grid')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(false);
    });
  }

  public async handleComputeEarthwork(exactMode: boolean): Promise<void> {
    if (this.ctx.periods.length < 2) {
      this.ctx.setStatus('请至少导入 2 期土方数据后再执行两期三角网土方算量');
      return;
    }
    if (this.ctx.selectedEwBaseSlot === null || this.ctx.selectedEwTargetSlot === null) {
      this.ctx.setStatus('请在右侧土方算量面板选择基准期与对比期');
      return;
    }
    if (this.ctx.selectedEwBaseSlot === this.ctx.selectedEwTargetSlot) {
      this.ctx.setStatus('基准期与对比期不能相同，请选择两个不同期数');
      return;
    }

    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwBaseSlot);
    const targetPeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwTargetSlot);
    const baseName = basePeriod?.name ?? `槽位 ${this.ctx.selectedEwBaseSlot}`;
    const targetName = targetPeriod?.name ?? `槽位 ${this.ctx.selectedEwTargetSlot}`;
    const pairLabel = `${baseName} → ${targetName}`;

    try {
      this.ctx.setStatus(
        exactMode
          ? `正在执行 [${pairLabel} | ${roiDesc}] 高精度三棱柱布尔叠加土方计算...`
          : `正在执行 [${pairLabel} | ${roiDesc}] 并行网格微分快速土方估算...`
      );

      const report: EarthworkSummary = exactMode
        ? await this.ctx.bridge.computeEarthworkExact(
            this.ctx.selectedEwBaseSlot,
            this.ctx.selectedEwTargetSlot,
            roiPolygon
          )
        : await this.ctx.bridge.computeEarthworkGrid(
            this.ctx.selectedEwBaseSlot,
            this.ctx.selectedEwTargetSlot,
            1.0,
            roiPolygon
          );

      const seq = this.ctx.nextEarthworkTaskSeq++;
      const taskRecord: EarthworkTaskRecord = {
        id: `ew_${Date.now()}_${seq}`,
        name: `三角网方案 #${seq} (${exactMode ? '三棱柱' : '微分'})`,
        method: exactMode ? 'exact' : 'grid',
        baseSlot: this.ctx.selectedEwBaseSlot,
        baseName,
        targetSlot: this.ctx.selectedEwTargetSlot,
        targetName,
        roiName: roiDesc,
        createdAt: Date.now(),
        summary: report,
      };
      this.ctx.addEarthworkTask(taskRecord);
      this.ctx.setInspectorTarget({
        kind: 'earthwork_task',
        taskId: taskRecord.id,
        subMode: 'tin',
      });

      this.ctx.setStatus(
        `[${pairLabel} | ${roiDesc}] 算量完成并已归档 (${(report.elapsedSeconds * 1000).toFixed(1)} ms, 积分微元: ${report.intersectedPrisms.toLocaleString()})`
      );
    } catch (err) {
      this.ctx.reportError('EARTHWORK', `两期三角网土方算量失败 [${pairLabel}]`, err, {
        exactMode,
        baseSlot: this.ctx.selectedEwBaseSlot,
        targetSlot: this.ctx.selectedEwTargetSlot,
        roiPointCount: roiPolygon?.length ?? 0,
      });
    }
  }

  private updateEarthworkUi(rep: EarthworkSummary): void {
    this.setText('res-ew-cut', `${rep.cutVolumeM3.toFixed(2)} m³`);
    this.setText('res-ew-fill', `${rep.fillVolumeM3.toFixed(2)} m³`);
    this.setText('res-ew-net', `${rep.netVolumeM3.toFixed(2)} m³`);
    this.setText('res-ew-area', `${rep.totalOverlapAreaM2.toFixed(2)} m²`);
    this.setText('res-ew-maxcut', `${rep.maxCutDepthM.toFixed(2)} m`);
    this.setText('res-ew-maxfill', `${rep.maxFillHeightM.toFixed(2)} m`);
  }

  // ============================================================================
  // 三、模式 2：国标方格网法土方算量（任意旋转角 + 零填挖线 + 逐格明细表）
  // ============================================================================

  private bindGridEarthworkEvents(): void {
    document.getElementById('chk-ew-grid-uniform')?.addEventListener('change', () => {
      this.syncGridUniformDesignUiState();
      this.ctx.markProjectDirty();
    });

    const syncGridOverlayToggles = (): void => {
      const cfg = this.getGridEarthworkConfigSnapshot();
      this.ctx.viewport.setGridEarthworkOverlayVisible(cfg.showGridOverlay, cfg.showZeroContours);
      this.ctx.markProjectDirty();
    };
    document.getElementById('chk-ew-grid-show-wire')?.addEventListener('change', syncGridOverlayToggles);
    document.getElementById('chk-ew-grid-show-zero')?.addEventListener('change', syncGridOverlayToggles);

    for (const id of ['num-ew-grid-size', 'num-ew-grid-rot', 'num-ew-grid-design-z']) {
      document.getElementById(id)?.addEventListener('change', () => this.ctx.markProjectDirty());
    }

    document.getElementById('btn-calc-grid-cells')?.addEventListener('click', () => {
      void this.handleComputeGridCellsEarthwork();
    });
  }

  private syncGridUniformDesignUiState(): void {
    const chk = document.getElementById('chk-ew-grid-uniform') as HTMLInputElement | null;
    const row = document.getElementById('row-ew-grid-design-z');
    if (row) {
      row.style.display = chk && chk.checked ? 'block' : 'none';
    }
  }

  public getGridEarthworkConfigSnapshot(): SavedGridEarthworkConfig {
    const def = createDefaultGridEarthworkConfig();
    return {
      cellSize: Math.max(0.5, Math.min(500.0, this.readNum('num-ew-grid-size', def.cellSize))),
      rotationDeg: this.readNum('num-ew-grid-rot', def.rotationDeg),
      useUniformDesignElevation: this.readChk('chk-ew-grid-uniform', def.useUniformDesignElevation),
      designGlobalZ: this.readNum('num-ew-grid-design-z', def.designGlobalZ),
      showGridOverlay: this.readChk('chk-ew-grid-show-wire', def.showGridOverlay),
      showZeroContours: this.readChk('chk-ew-grid-show-zero', def.showZeroContours),
    };
  }

  public applyGridEarthworkConfig(cfg: SavedGridEarthworkConfig): void {
    this.setVal('num-ew-grid-size', String(cfg.cellSize));
    this.setVal('num-ew-grid-rot', String(cfg.rotationDeg));
    this.setChk('chk-ew-grid-uniform', cfg.useUniformDesignElevation);
    this.setVal('num-ew-grid-design-z', cfg.designGlobalZ.toFixed(2));
    this.setChk('chk-ew-grid-show-wire', cfg.showGridOverlay);
    this.setChk('chk-ew-grid-show-zero', cfg.showZeroContours);
    this.syncGridUniformDesignUiState();
  }

  public async handleComputeGridCellsEarthwork(): Promise<void> {
    if (this.ctx.selectedEwBaseSlot === null || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入至少一期原地面数据并选择基准期后再执行方格网法算量');
      return;
    }

    const cfg = this.getGridEarthworkConfigSnapshot();
    if (!cfg.useUniformDesignElevation) {
      if (this.ctx.periods.length < 2 || this.ctx.selectedEwTargetSlot === null) {
        this.ctx.setStatus('两期方格网对比需要至少 2 期数据（若按单一平场标高算量请勾选“按统一平场设计标高”）');
        return;
      }
      if (this.ctx.selectedEwBaseSlot === this.ctx.selectedEwTargetSlot) {
        this.ctx.setStatus('方格网法两期对比时，基准期与对比期不能相同');
        return;
      }
    }

    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwBaseSlot);
    const targetPeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwTargetSlot);
    const baseName = basePeriod?.name ?? `槽位 ${this.ctx.selectedEwBaseSlot}`;
    const targetName = cfg.useUniformDesignElevation
      ? `平场标高 H=${cfg.designGlobalZ.toFixed(2)}m`
      : (targetPeriod?.name ?? `槽位 ${this.ctx.selectedEwTargetSlot}`);

    const params: GridEarthworkParams = {
      cellSize: cfg.cellSize,
      rotationDeg: cfg.rotationDeg,
      useCustomOrigin: false,
      originLocalX: 0,
      originLocalY: 0,
      useUniformDesignElevation: cfg.useUniformDesignElevation,
      designElevationLocalZ: cfg.designGlobalZ - this.ctx.masterRtcOrigin[2],
      threadCount: 0,
    };

    try {
      this.ctx.setStatus(
        `正在执行方格网法算量 (${cfg.cellSize}m×${cfg.cellSize}m, 旋转 ${cfg.rotationDeg}°, ${roiDesc})...`
      );
      const res = await this.ctx.bridge.computeEarthworkGridCells(
        this.ctx.selectedEwBaseSlot,
        cfg.useUniformDesignElevation
          ? this.ctx.selectedEwBaseSlot
          : (this.ctx.selectedEwTargetSlot ?? this.ctx.selectedEwBaseSlot),
        params,
        roiPolygon,
        20000
      );

      this.activeGridResult = res;
      this.renderGridEarthworkSummary(res.summary);
      this.renderGridCellsTable(res.cells, res.cellsTruncated, res.summary.validCellCount);
      this.ctx.viewport.updateGridEarthworkOverlay(
        res.cells,
        res.zeroContours,
        cfg.showGridOverlay,
        cfg.showZeroContours
      );

      const seq = this.ctx.nextEarthworkTaskSeq++;
      const normalizedSummary: EarthworkSummary = {
        cutVolumeM3: res.summary.cutVolumeM3,
        fillVolumeM3: res.summary.fillVolumeM3,
        netVolumeM3: res.summary.netVolumeM3,
        totalOverlapAreaM2: res.summary.totalAreaM2,
        cutAreaM2: res.summary.cutAreaM2,
        fillAreaM2: res.summary.fillAreaM2,
        zeroAreaM2: res.summary.zeroAreaM2,
        maxCutDepthM: res.summary.maxCutDepthM,
        maxFillHeightM: res.summary.maxFillHeightM,
        intersectedPrisms: res.summary.validCellCount,
        elapsedSeconds: res.summary.elapsedSeconds,
      };
      const taskRecord: EarthworkTaskRecord = {
        id: `ew_grid_${Date.now()}_${seq}`,
        name: `方格网 #${seq} (${cfg.cellSize}m)`,
        method: 'grid_cells',
        baseSlot: this.ctx.selectedEwBaseSlot,
        baseName,
        targetSlot: cfg.useUniformDesignElevation
          ? this.ctx.selectedEwBaseSlot
          : (this.ctx.selectedEwTargetSlot ?? this.ctx.selectedEwBaseSlot),
        targetName,
        roiName: roiDesc,
        paramsNote: `边长 ${cfg.cellSize}m | 旋转 ${cfg.rotationDeg}° | ${res.summary.gridCols}×${res.summary.gridRows}`,
        createdAt: Date.now(),
        summary: normalizedSummary,
        gridSummary: res.summary,
      };
      this.ctx.gridResultCache.set(taskRecord.id, res);
      this.ctx.addEarthworkTask(taskRecord);
      this.ctx.setInspectorTarget({
        kind: 'earthwork_task',
        taskId: taskRecord.id,
        subMode: 'grid_cells',
      });

      this.ctx.setStatus(
        `方格网法算量完成 (${(res.summary.elapsedSeconds * 1000).toFixed(1)} ms) | 有效 ${res.summary.validCellCount} 格, 零线 ${res.summary.zeroContourSegmentCount} 段 | 挖 ${res.summary.cutVolumeM3.toFixed(1)} m³, 填 ${res.summary.fillVolumeM3.toFixed(1)} m³`
      );
    } catch (err) {
      this.ctx.reportError('GRID_EW', '方格网法土方算量失败', err, {
        baseSlot: this.ctx.selectedEwBaseSlot,
        targetSlot: this.ctx.selectedEwTargetSlot,
        params,
      });
    }
  }

  private renderGridEarthworkSummary(s: GridEarthworkSummary): void {
    this.setText('res-grid-cut', `${s.cutVolumeM3.toFixed(2)} m³`);
    this.setText('res-grid-fill', `${s.fillVolumeM3.toFixed(2)} m³`);
    this.setText('res-grid-net', `${s.netVolumeM3.toFixed(2)} m³`);
    this.setText('res-grid-area', `${s.totalAreaM2.toFixed(2)} m²`);
    this.setText(
      'res-grid-cells',
      `${s.validCellCount} 格 (全 ${s.fullCellCount} / 边 ${s.partialCellCount})`
    );
    this.setText('res-grid-zeros', `${s.zeroContourSegmentCount} 段`);
  }

  private renderGridCellsTable(
    cells: readonly GridCellDetail[],
    truncatedByBackend: boolean,
    totalValidCells: number
  ): void {
    const tbody = document.getElementById('tbody-grid-cells');
    const noteEl = document.getElementById('lbl-grid-table-note');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (cells.length === 0) {
      if (noteEl) noteEl.textContent = '暂无逐格明细（点击“执行方格网法算量”生成）';
      return;
    }

    const shown = Math.min(cells.length, MAX_GRID_TABLE_DOM_ROWS);
    if (noteEl) {
      noteEl.textContent =
        totalValidCells > shown || truncatedByBackend
          ? `列表预览前 ${shown} / ${totalValidCells.toLocaleString()} 个有效方格（汇总为全量真值，点击行居中定位）`
          : `共 ${cells.length} 个有效方格（点击任意行居中定位）`;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < shown; ++i) {
      const c = cells[i];
      let sumDh = 0;
      let validCnt = 0;
      for (let k = 0; k < 4; ++k) {
        if ((c.validCornerMask & (1 << k)) !== 0) {
          sumDh += c.deltaZ[k];
          ++validCnt;
        }
      }
      const avgDh = validCnt > 0 ? sumDh / validCnt : 0;

      const tr = document.createElement('tr');
      tr.className = 'detail-row-clickable';
      tr.title = `行 ${c.row + 1} 列 ${c.col + 1} (${c.isPartialCell ? '边缘残缺格' : '完整标准格'}) — 点击居中定位`;
      tr.innerHTML = `
        <td>R${c.row + 1}C${c.col + 1}${c.isPartialCell ? '*' : ''}</td>
        <td class="${avgDh >= 0 ? 'num-fill' : 'num-cut'}">${avgDh >= 0 ? '+' : ''}${avgDh.toFixed(2)}</td>
        <td class="num-cut">${c.cutVolumeM3.toFixed(1)}</td>
        <td class="num-fill">${c.fillVolumeM3.toFixed(1)}</td>
      `;
      tr.addEventListener('click', () => {
        const half = Math.max(8, (this.activeGridResult?.summary.cellSize ?? 10) * 1.5);
        const zAvg = 0.25 * (c.origZ[0] + c.origZ[1] + c.origZ[2] + c.origZ[3]);
        this.ctx.viewport.focusOnLocalBounds(
          [c.centerLocalX - half, c.centerLocalY - half, zAvg - 5],
          [c.centerLocalX + half, c.centerLocalY + half, zAvg + 5]
        );
      });
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  // ============================================================================
  // 四、模式 3：线性工程横断面法（中心线绑定 + 逐桩号明细 + 3D 断面线高亮）
  // ============================================================================

  private bindSectionEarthworkEvents(): void {
    document.getElementById('chk-ew-sec-uniform')?.addEventListener('change', () => {
      this.syncSectionUniformDesignUiState();
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-ew-sec-show-3d')?.addEventListener('change', (e) => {
      this.ctx.viewport.setSectionEarthworkOverlayVisible((e.target as HTMLInputElement).checked);
      this.ctx.markProjectDirty();
    });

    document.getElementById('btn-draw-ew-align')?.addEventListener('click', () => {
      this.hooks.onStartDrawAlignment();
    });

    const secDirtyIds = [
      'num-ew-sec-start-m',
      'num-ew-sec-interval',
      'chk-ew-sec-inc-vert',
      'num-ew-sec-left-w',
      'num-ew-sec-right-w',
      'num-ew-sec-step',
      'sel-ew-sec-method',
      'num-ew-sec-design-z',
    ];
    for (const id of secDirtyIds) {
      document.getElementById(id)?.addEventListener('change', () => this.ctx.markProjectDirty());
    }

    document.getElementById('btn-calc-sections')?.addEventListener('click', () => {
      void this.handleComputeSectionEarthwork();
    });
  }

  private syncSectionUniformDesignUiState(): void {
    const chk = document.getElementById('chk-ew-sec-uniform') as HTMLInputElement | null;
    const row = document.getElementById('row-ew-sec-design-z');
    if (row) {
      row.style.display = chk && chk.checked ? 'block' : 'none';
    }
  }

  public getSectionEarthworkConfigSnapshot(): SavedSectionEarthworkConfig {
    const def = createDefaultSectionEarthworkConfig();
    const rawMethod = Math.round(this.readNum('sel-ew-sec-method', def.volumeMethod));
    const method: SectionVolumeMethod = rawMethod === 1 ? 1 : 0;
    return {
      startMileage: this.readNum('num-ew-sec-start-m', def.startMileage),
      stationInterval: Math.max(0.5, this.readNum('num-ew-sec-interval', def.stationInterval)),
      includeAlignmentVertices: this.readChk('chk-ew-sec-inc-vert', def.includeAlignmentVertices),
      leftWidth: Math.max(0, this.readNum('num-ew-sec-left-w', def.leftWidth)),
      rightWidth: Math.max(0, this.readNum('num-ew-sec-right-w', def.rightWidth)),
      sampleStep: Math.max(0.1, this.readNum('num-ew-sec-step', def.sampleStep)),
      useUniformDesignElevation: this.readChk('chk-ew-sec-uniform', def.useUniformDesignElevation),
      designGlobalZ: this.readNum('num-ew-sec-design-z', def.designGlobalZ),
      volumeMethod: method,
      showProfileOverlay: this.readChk('chk-ew-sec-show-3d', def.showProfileOverlay),
    };
  }

  public applySectionEarthworkConfig(cfg: SavedSectionEarthworkConfig): void {
    this.setVal('num-ew-sec-start-m', String(cfg.startMileage));
    this.setVal('num-ew-sec-interval', String(cfg.stationInterval));
    this.setChk('chk-ew-sec-inc-vert', cfg.includeAlignmentVertices);
    this.setVal('num-ew-sec-left-w', String(cfg.leftWidth));
    this.setVal('num-ew-sec-right-w', String(cfg.rightWidth));
    this.setVal('num-ew-sec-step', String(cfg.sampleStep));
    this.setVal('sel-ew-sec-method', String(cfg.volumeMethod));
    this.setChk('chk-ew-sec-uniform', cfg.useUniformDesignElevation);
    this.setVal('num-ew-sec-design-z', cfg.designGlobalZ.toFixed(2));
    this.setChk('chk-ew-sec-show-3d', cfg.showProfileOverlay);
    this.syncSectionUniformDesignUiState();
  }

  public async handleComputeSectionEarthwork(): Promise<void> {
    if (this.ctx.selectedEwBaseSlot === null || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入至少一期原地面数据并选择基准期后再执行横断面法算量');
      return;
    }

    const { polyline: alignment, label: alignLabel } = this.hooks.getActiveAlignmentPolyline();
    if (alignment.length < 2) {
      this.ctx.setStatus(
        '请先使用 PLINE 或 3DPOLY 绘制一条路线中心线，并在其属性面板点击“设中心线”'
      );
      return;
    }

    const cfg = this.getSectionEarthworkConfigSnapshot();
    if (!cfg.useUniformDesignElevation) {
      if (this.ctx.periods.length < 2 || this.ctx.selectedEwTargetSlot === null) {
        this.ctx.setStatus('两期横断面对比需要至少 2 期数据（或勾选“按统一设计标高”）');
        return;
      }
      if (this.ctx.selectedEwBaseSlot === this.ctx.selectedEwTargetSlot) {
        this.ctx.setStatus('横断面法两期对比时，基准期与对比期不能相同');
        return;
      }
    }

    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwBaseSlot);
    const targetPeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwTargetSlot);
    const baseName = basePeriod?.name ?? `槽位 ${this.ctx.selectedEwBaseSlot}`;
    const targetName = cfg.useUniformDesignElevation
      ? `设计标高 H=${cfg.designGlobalZ.toFixed(2)}m`
      : (targetPeriod?.name ?? `槽位 ${this.ctx.selectedEwTargetSlot}`);

    const params: SectionEarthworkParams = {
      startMileage: cfg.startMileage,
      stationInterval: cfg.stationInterval,
      includeAlignmentVertices: cfg.includeAlignmentVertices,
      leftWidth: cfg.leftWidth,
      rightWidth: cfg.rightWidth,
      sampleStep: cfg.sampleStep,
      useUniformDesignElevation: cfg.useUniformDesignElevation,
      designElevationLocalZ: cfg.designGlobalZ - this.ctx.masterRtcOrigin[2],
      volumeMethod: cfg.volumeMethod,
      threadCount: 0,
    };

    try {
      this.ctx.setStatus(
        `正在沿 [${alignLabel}] 执行横断面法算量 (桩距 ${cfg.stationInterval}m, 左${cfg.leftWidth}m/右${cfg.rightWidth}m)...`
      );
      const res = await this.ctx.bridge.computeEarthworkSections(
        this.ctx.selectedEwBaseSlot,
        cfg.useUniformDesignElevation
          ? this.ctx.selectedEwBaseSlot
          : (this.ctx.selectedEwTargetSlot ?? this.ctx.selectedEwBaseSlot),
        alignment,
        params
      );

      this.activeSectionResult = res;
      this.highlightedStationIndex = null;
      this.renderSectionSummary(res.summary);
      this.renderSectionStationsTable(res.stations);
      this.ctx.viewport.updateSectionEarthworkOverlay(
        res.stations,
        alignment,
        cfg.showProfileOverlay
      );

      const methodTag = cfg.volumeMethod === 1 ? '棱台法' : '平均断面法';
      const seq = this.ctx.nextEarthworkTaskSeq++;
      const normalizedSummary: EarthworkSummary = {
        cutVolumeM3: res.summary.cutVolumeM3,
        fillVolumeM3: res.summary.fillVolumeM3,
        netVolumeM3: res.summary.netVolumeM3,
        totalOverlapAreaM2: res.summary.totalAlignmentLengthM * (cfg.leftWidth + cfg.rightWidth),
        cutAreaM2: 0,
        fillAreaM2: 0,
        zeroAreaM2: 0,
        maxCutDepthM: 0,
        maxFillHeightM: 0,
        intersectedPrisms: res.summary.stationCount,
        elapsedSeconds: res.summary.elapsedSeconds,
      };
      const taskRecord: EarthworkTaskRecord = {
        id: `ew_sec_${Date.now()}_${seq}`,
        name: `横断面 #${seq} (${res.summary.stationCount}桩)`,
        method: 'section',
        baseSlot: this.ctx.selectedEwBaseSlot,
        baseName,
        targetSlot: cfg.useUniformDesignElevation
          ? this.ctx.selectedEwBaseSlot
          : (this.ctx.selectedEwTargetSlot ?? this.ctx.selectedEwBaseSlot),
        targetName,
        roiName: `中心线 ${alignLabel}`,
        paramsNote: `桩距 ${cfg.stationInterval}m | 左${cfg.leftWidth}/右${cfg.rightWidth}m | ${methodTag}`,
        createdAt: Date.now(),
        summary: normalizedSummary,
        sectionSummary: res.summary,
      };
      this.ctx.sectionResultCache.set(taskRecord.id, res);
      this.ctx.addEarthworkTask(taskRecord);
      this.ctx.setInspectorTarget({
        kind: 'earthwork_task',
        taskId: taskRecord.id,
        subMode: 'section',
      });

      this.ctx.setStatus(
        `横断面法算量完成 (${(res.summary.elapsedSeconds * 1000).toFixed(1)} ms) | ${res.summary.stationCount} 桩号, 全长 ${res.summary.totalAlignmentLengthM.toFixed(1)}m | 挖 ${res.summary.cutVolumeM3.toFixed(1)} m³, 填 ${res.summary.fillVolumeM3.toFixed(1)} m³`
      );
    } catch (err) {
      this.ctx.reportError('SECTION_EW', '横断面法土方算量失败', err, {
        baseSlot: this.ctx.selectedEwBaseSlot,
        targetSlot: this.ctx.selectedEwTargetSlot,
        alignmentPoints: alignment.length,
        params,
      });
    }
  }

  private renderSectionSummary(s: SectionEarthworkSummary): void {
    this.setText('res-sec-cut', `${s.cutVolumeM3.toFixed(2)} m³`);
    this.setText('res-sec-fill', `${s.fillVolumeM3.toFixed(2)} m³`);
    this.setText('res-sec-net', `${s.netVolumeM3.toFixed(2)} m³`);
    this.setText('res-sec-len', `${s.totalAlignmentLengthM.toFixed(2)} m`);
    this.setText('res-sec-count', `${s.stationCount} 个桩号`);
    this.setText('res-sec-method', s.volumeMethod === 1 ? '棱台体积法' : '平均断面法');
  }

  private renderSectionStationsTable(stations: readonly SectionStationRecord[]): void {
    const tbody = document.getElementById('tbody-section-stations');
    if (!tbody) return;
    tbody.innerHTML = '';

    const shown = Math.min(stations.length, MAX_SECTION_TABLE_DOM_ROWS);
    const totalStations = this.activeSectionResult?.summary.stationCount ?? stations.length;
    const totalLen = this.activeSectionResult?.summary.totalAlignmentLengthM;
    const frag = document.createDocumentFragment();

    for (let i = 0; i < shown; ++i) {
      const st = stations[i];
      const tr = document.createElement('tr');
      tr.className = `detail-row-clickable${this.highlightedStationIndex === st.stationIndex ? ' selected-row' : ''}`;
      tr.title =
        totalLen !== undefined
          ? `桩号 ${formatMileageStation(st.mileageM)} (共 ${totalStations} 桩 / 全长 ${totalLen.toFixed(1)}m) — 单击高亮 3D 断面，双击居中定位`
          : '单击在 3D 视口高亮该桩号横断面，双击居中定位';
      tr.innerHTML = `
        <td>${formatMileageStation(st.mileageM)}</td>
        <td class="num-cut">${st.cutAreaM2.toFixed(1)}</td>
        <td class="num-fill">${st.fillAreaM2.toFixed(1)}</td>
        <td class="num-cut">${st.segmentCutVolumeM3.toFixed(1)}</td>
        <td class="num-fill">${st.segmentFillVolumeM3.toFixed(1)}</td>
      `;

      tr.addEventListener('click', () => {
        this.highlightedStationIndex = st.stationIndex;
        tbody.querySelectorAll('tr').forEach((row) => row.classList.remove('selected-row'));
        tr.classList.add('selected-row');
        this.ctx.viewport.highlightSectionStation(st);
        const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0;
        this.ctx.setStatus(
          `高亮断面 ${formatMileageStation(st.mileageM)} | 中桩原高 ${(rtcZ + st.centerOrigZ).toFixed(2)}m, 设高 ${(rtcZ + st.centerDesignZ).toFixed(2)}m | 挖面 ${st.cutAreaM2.toFixed(2)}m², 填面 ${st.fillAreaM2.toFixed(2)}m²`
        );
      });

      tr.addEventListener('dblclick', () => {
        const span = Math.max(15, st.validWidthM * 0.75);
        const cz = st.centerLocalPos[2];
        this.ctx.viewport.focusOnLocalBounds(
          [st.centerLocalPos[0] - span, st.centerLocalPos[1] - span, cz - 8],
          [st.centerLocalPos[0] + span, st.centerLocalPos[1] + span, cz + 8]
        );
      });

      frag.appendChild(tr);
    }

    if (totalStations > shown) {
      const moreRow = document.createElement('tr');
      moreRow.innerHTML = `<td colspan="5" style="text-align:center;color:#93a4b8;padding:5px;">列表展示前 ${shown} / ${totalStations} 个桩号（总方量为全量精确汇总）</td>`;
      frag.appendChild(moreRow);
    }

    tbody.appendChild(frag);
  }

  // ============================================================================
  // 五、模式 4：场地平场土方零填挖平衡标高自动试算（含一键回填放坡与方格网）
  // ============================================================================

  private bindBalanceElevationEvents(): void {
    document.getElementById('chk-ew-bal-show-plane')?.addEventListener('change', (e) => {
      this.ctx.viewport.setBalancePlaneOverlayVisible((e.target as HTMLInputElement).checked);
      this.ctx.markProjectDirty();
    });

    for (const id of ['num-ew-bal-ratio', 'num-ew-bal-target-net', 'num-ew-bal-tol']) {
      document.getElementById(id)?.addEventListener('change', () => this.ctx.markProjectDirty());
    }

    document.getElementById('btn-solve-balance')?.addEventListener('click', () => {
      void this.handleSolveBalanceElevation();
    });

    document.getElementById('btn-apply-balance-to-grading')?.addEventListener('click', () => {
      const bal = this.ctx.lastBalanceResult;
      if (!bal) {
        this.ctx.setStatus('请先执行一次土方平衡标高试算');
        return;
      }
      this.setVal('num-grade-elev', bal.balancedGlobalZ.toFixed(3));
      this.ctx.markProjectDirty();
      this.ctx.setActiveRibbonTab('grading');
      this.ctx.setInspectorTarget({ kind: 'grading_task' });
      this.ctx.setStatus(
        `已将平衡标高 H* = ${bal.balancedGlobalZ.toFixed(3)} m 回填至多级放坡“设计平台高程”`
      );
    });

    document.getElementById('btn-apply-balance-to-grid')?.addEventListener('click', () => {
      const bal = this.ctx.lastBalanceResult;
      if (!bal) {
        this.ctx.setStatus('请先执行一次土方平衡标高试算');
        return;
      }
      this.setChk('chk-ew-grid-uniform', true);
      this.setVal('num-ew-grid-design-z', bal.balancedGlobalZ.toFixed(3));
      this.syncGridUniformDesignUiState();
      this.switchEarthworkSubMode('grid_cells');
      this.ctx.markProjectDirty();
      this.ctx.setStatus(
        `已将平衡标高 H* = ${bal.balancedGlobalZ.toFixed(3)} m 设为方格网统一平场设计标高`
      );
    });
  }

  public getBalanceElevationConfigSnapshot(): SavedBalanceElevationConfig {
    const def = createDefaultBalanceElevationConfig();
    return {
      cutToFillRatio: Math.max(
        0.05,
        Math.min(10.0, this.readNum('num-ew-bal-ratio', def.cutToFillRatio))
      ),
      targetNetVolumeM3: this.readNum('num-ew-bal-target-net', def.targetNetVolumeM3),
      elevationToleranceM: Math.max(
        1e-6,
        this.readNum('num-ew-bal-tol', def.elevationToleranceM)
      ),
      showBalancePlaneOverlay: this.readChk(
        'chk-ew-bal-show-plane',
        def.showBalancePlaneOverlay
      ),
    };
  }

  public applyBalanceElevationConfig(cfg: SavedBalanceElevationConfig): void {
    this.setVal('num-ew-bal-ratio', String(cfg.cutToFillRatio));
    this.setVal('num-ew-bal-target-net', String(cfg.targetNetVolumeM3));
    this.setVal('num-ew-bal-tol', String(cfg.elevationToleranceM));
    this.setChk('chk-ew-bal-show-plane', cfg.showBalancePlaneOverlay);
  }

  public async handleSolveBalanceElevation(): Promise<void> {
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwBaseSlot);
    if (!basePeriod || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入原地面数据并选择基准期后再试算土方平衡标高');
      return;
    }

    const cfg = this.getBalanceElevationConfigSnapshot();
    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();
    const params: BalanceElevationParams = {
      cutToFillRatio: cfg.cutToFillRatio,
      targetNetVolumeM3: cfg.targetNetVolumeM3,
      elevationToleranceM: cfg.elevationToleranceM,
      maxIterations: 64,
      threadCount: 0,
    };

    try {
      this.ctx.setStatus(
        `正在基于 [${basePeriod.name} | ${roiDesc}] 解析试算土方零填挖平衡标高...`
      );
      const res = await this.ctx.bridge.solveBalanceElevation(
        basePeriod.slot,
        params,
        roiPolygon
      );

      this.ctx.lastBalanceResult = res;
      this.renderBalanceSummary(res);

      this.ctx.viewport.updateBalanceElevationPlane(
        res.balancedLocalZ,
        basePeriod.datSummary.localMin,
        basePeriod.datSummary.localMax,
        roiPolygon,
        cfg.showBalancePlaneOverlay
      );

      const seq = this.ctx.nextEarthworkTaskSeq++;
      const normalizedSummary: EarthworkSummary = {
        cutVolumeM3: res.cutVolumeM3,
        fillVolumeM3: res.fillVolumeM3,
        netVolumeM3: res.fillVolumeM3 - res.cutVolumeM3,
        totalOverlapAreaM2: res.totalAreaM2,
        cutAreaM2: res.cutAreaM2,
        fillAreaM2: res.fillAreaM2,
        zeroAreaM2: res.zeroAreaM2,
        maxCutDepthM: Math.max(0, res.maxTerrainGlobalZ - res.balancedGlobalZ),
        maxFillHeightM: Math.max(0, res.balancedGlobalZ - res.minTerrainGlobalZ),
        intersectedPrisms: res.iterations,
        elapsedSeconds: res.elapsedSeconds,
      };
      const taskRecord: EarthworkTaskRecord = {
        id: `ew_bal_${Date.now()}_${seq}`,
        name: `平衡标高 #${seq} (H=${res.balancedGlobalZ.toFixed(2)}m)`,
        method: 'balance',
        baseSlot: basePeriod.slot,
        baseName: basePeriod.name,
        targetSlot: basePeriod.slot,
        targetName: `平衡标高 H*=${res.balancedGlobalZ.toFixed(3)}m`,
        roiName: roiDesc,
        paramsNote: `压实系数 ${cfg.cutToFillRatio} | 目标净方 ${cfg.targetNetVolumeM3} m³`,
        createdAt: Date.now(),
        summary: normalizedSummary,
        balanceSummary: res,
      };
      this.ctx.addEarthworkTask(taskRecord);
      this.ctx.setInspectorTarget({
        kind: 'earthwork_task',
        taskId: taskRecord.id,
        subMode: 'balance',
      });

      this.ctx.setStatus(
        `土方平衡标高试算完成 (${(res.elapsedSeconds * 1000).toFixed(1)} ms, ${res.iterations} 次迭代) | 最优平场标高 H* = ${res.balancedGlobalZ.toFixed(4)} m`
      );
    } catch (err) {
      this.ctx.reportError('BALANCE_Z', '土方零填挖平衡标高自动试算失败', err, {
        slot: basePeriod.slot,
        params,
      });
    }
  }

  private renderBalanceSummary(s: BalanceElevationSummary): void {
    this.setText('res-bal-z', `${s.balancedGlobalZ.toFixed(4)} m`);
    this.setText('res-bal-cut', `${s.cutVolumeM3.toFixed(2)} m³`);
    this.setText('res-bal-fill', `${s.fillVolumeM3.toFixed(2)} m³`);
    this.setText('res-bal-residual', `${s.residualVolumeM3.toFixed(4)} m³`);
    this.setText('res-bal-area', `${s.totalAreaM2.toFixed(2)} m²`);
    this.setText(
      'res-bal-terrain-range',
      `${s.minTerrainGlobalZ.toFixed(2)} ~ ${s.maxTerrainGlobalZ.toFixed(2)} m (均 ${s.meanTerrainGlobalZ.toFixed(2)}m)`
    );
    this.setText(
      'res-bal-iter',
      `${s.iterations} 次 (${s.converged ? '精确收敛' : '近似收敛'})`
    );

    const btnGrad = document.getElementById('btn-apply-balance-to-grading') as HTMLButtonElement | null;
    const btnGrid = document.getElementById('btn-apply-balance-to-grid') as HTMLButtonElement | null;
    if (btnGrad) btnGrad.disabled = false;
    if (btnGrid) btnGrid.disabled = false;
  }

  // ============================================================================
  // 六、历史算量方案回显（左侧资源树点击任意方案联动右侧面板与 3D 视口）
  // ============================================================================

  public displayHistoricalEarthworkTask(taskId: string): void {
    const task = this.ctx.findEarthworkTask(taskId);
    const metaBox = document.getElementById('ew-active-task-meta');
    if (!task) {
      if (metaBox) metaBox.style.display = 'none';
      return;
    }

    if (metaBox) {
      const dt = new Date(task.createdAt).toLocaleString('zh-CN', { hour12: false });
      const note = task.paramsNote ? ` | ${task.paramsNote}` : '';
      metaBox.textContent = `${task.baseName} → ${task.targetName} | ${task.roiName}${note} | ${dt}`;
      metaBox.style.display = 'block';
    }

    if (task.method === 'grid_cells') {
      this.switchEarthworkSubMode('grid_cells');
      if (task.gridSummary) {
        this.renderGridEarthworkSummary(task.gridSummary);
      }
      const cached = this.ctx.gridResultCache.get(task.id);
      if (cached) {
        this.activeGridResult = cached;
        this.renderGridCellsTable(
          cached.cells,
          cached.cellsTruncated,
          cached.summary.validCellCount
        );
        const cfg = this.getGridEarthworkConfigSnapshot();
        this.ctx.viewport.updateGridEarthworkOverlay(
          cached.cells,
          cached.zeroContours,
          cfg.showGridOverlay,
          cfg.showZeroContours
        );
      } else {
        this.activeGridResult = null;
        const tbody = document.getElementById('tbody-grid-cells');
        if (tbody) tbody.innerHTML = '';
        this.setText(
          'lbl-grid-table-note',
          '该方案来自工程存档（已恢复全部汇总指标），点击“执行方格网法算量”可重建逐格明细与 3D 格网'
        );
      }
      return;
    }

    if (task.method === 'section') {
      this.switchEarthworkSubMode('section');
      if (task.sectionSummary) {
        this.renderSectionSummary(task.sectionSummary);
      }
      const cached = this.ctx.sectionResultCache.get(task.id);
      if (cached) {
        this.activeSectionResult = cached;
        this.renderSectionStationsTable(cached.stations);
        const { polyline } = this.hooks.getActiveAlignmentPolyline();
        const cfg = this.getSectionEarthworkConfigSnapshot();
        this.ctx.viewport.updateSectionEarthworkOverlay(
          cached.stations,
          polyline,
          cfg.showProfileOverlay
        );
      } else {
        this.activeSectionResult = null;
        const tbody = document.getElementById('tbody-section-stations');
        if (tbody) {
          tbody.innerHTML =
            '<tr><td colspan="5" style="text-align:center;color:#93a4b8;padding:6px;">该方案来自工程存档，点击“执行横断面法算量”可重建三维断面折线</td></tr>';
        }
      }
      return;
    }

    if (task.method === 'balance') {
      this.switchEarthworkSubMode('balance');
      if (task.balanceSummary) {
        this.ctx.lastBalanceResult = task.balanceSummary;
        this.renderBalanceSummary(task.balanceSummary);
        const basePeriod = this.ctx.findPeriodBySlot(task.baseSlot);
        if (basePeriod) {
          const { polygon } = this.hooks.getActiveRoiPolygon();
          const cfg = this.getBalanceElevationConfigSnapshot();
          this.ctx.viewport.updateBalanceElevationPlane(
            task.balanceSummary.balancedLocalZ,
            basePeriod.datSummary.localMin,
            basePeriod.datSummary.localMax,
            polygon,
            cfg.showBalancePlaneOverlay
          );
        }
      }
      return;
    }

    this.switchEarthworkSubMode('tin');
    this.updateEarthworkUi(task.summary);
  }

  // ============================================================================
  // 七、向内 / 向外多级放坡建模与土方计算
  // ============================================================================

  private bindSlopeGradingEvents(): void {
    document.getElementById('sel-grading-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedGradingBaseSlot = Number.isInteger(val) ? val : null;
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-grade-daylight')?.addEventListener('change', () => {
      this.syncGradingExtensionUiState();
      this.renderGradingStagesList();
      this.ctx.markProjectDirty();
    });
    document.getElementById('chk-grade-extend-last')?.addEventListener('change', () => {
      this.syncGradingExtensionUiState();
      this.renderGradingStagesList();
      this.ctx.markProjectDirty();
    });

    const dirtyIds = [
      'sel-grade-dir',
      'sel-grade-vmode',
      'num-grade-elev',
      'num-grade-step',
      'chk-grade-use-poly-z',
      'num-grade-max-ext-h',
      'chk-grade-stitch',
    ];
    for (const id of dirtyIds) {
      document.getElementById(id)?.addEventListener('change', () => {
        this.ctx.markProjectDirty();
      });
    }

    document.getElementById('btn-add-stage')?.addEventListener('click', () => {
      this.gradingStages.push({
        stageHeight: 6.0,
        slopeRatio: 1.5,
        bermWidth: 1.5,
        bermSlopeRatio: 0.0,
      });
      this.renderGradingStagesList();
      this.ctx.markProjectDirty();
    });

    document.getElementById('btn-draw-grade-poly')?.addEventListener('click', () => {
      this.hooks.onStartManualGradingDraw();
    });
    document.getElementById('btn-run-grading')?.addEventListener('click', () => {
      void this.handleRunSlopeGrading();
    });
  }

  public getGradingConfigSnapshot(): SavedGradingConfig {
    const dirVal = Math.round(this.readNum('sel-grade-dir', 0)) === 1 ? 1 : 0;
    const rawVm = Math.round(this.readNum('sel-grade-vmode', 0));
    const vModeVal: -1 | 0 | 1 = rawVm === -1 ? -1 : rawVm === 1 ? 1 : 0;

    return {
      direction: dirVal,
      verticalMode: vModeVal,
      globalDesignElev: this.readNum('num-grade-elev', 115.0),
      sampleStep: Math.max(0.2, this.readNum('num-grade-step', 1.5)),
      usePolyOwnZ: this.readChk('chk-grade-use-poly-z', false),
      autoDaylight: this.readChk('chk-grade-daylight', true),
      extendLastStage: this.readChk('chk-grade-extend-last', true),
      maxExtensionHeight: Math.max(5.0, this.readNum('num-grade-max-ext-h', 500.0)),
      stitchTerrain: this.readChk('chk-grade-stitch', true),
      stages: this.gradingStages.map((s) => ({ ...s })),
    };
  }

  public applyGradingConfig(cfg: SavedGradingConfig): void {
    this.setVal('sel-grade-dir', String(cfg.direction));
    this.setVal('sel-grade-vmode', String(cfg.verticalMode));
    this.setVal('num-grade-elev', cfg.globalDesignElev.toFixed(2));
    this.setVal('num-grade-step', String(cfg.sampleStep));
    this.setChk('chk-grade-use-poly-z', cfg.usePolyOwnZ);
    this.setChk('chk-grade-daylight', cfg.autoDaylight);
    this.setChk('chk-grade-extend-last', cfg.extendLastStage);
    this.setVal('num-grade-max-ext-h', String(cfg.maxExtensionHeight));
    this.setChk('chk-grade-stitch', cfg.stitchTerrain);

    this.gradingStages =
      cfg.stages.length > 0
        ? cfg.stages.map((s) => ({ ...s }))
        : createDefaultGradingConfig().stages;
    this.syncGradingExtensionUiState();
    this.renderGradingStagesList();
  }

  private syncGradingExtensionUiState(): void {
    const daylightChk = document.getElementById('chk-grade-daylight') as HTMLInputElement | null;
    const extChk = document.getElementById('chk-grade-extend-last') as HTMLInputElement | null;
    const maxExtRow = document.getElementById('row-grade-max-ext-h');
    const maxExtInp = document.getElementById('num-grade-max-ext-h') as HTMLInputElement | null;

    const daylightOn = daylightChk ? daylightChk.checked : true;
    if (extChk) extChk.disabled = !daylightOn;
    const extEffective = daylightOn && (extChk ? extChk.checked : true);
    if (maxExtRow) maxExtRow.style.opacity = extEffective ? '1' : '0.45';
    if (maxExtInp) maxExtInp.disabled = !extEffective;
  }

  private isLastStageAutoExtendActive(): boolean {
    return (
      this.readChk('chk-grade-daylight', true) && this.readChk('chk-grade-extend-last', true)
    );
  }

  public renderGradingStagesList(): void {
    const container = document.getElementById('grading-stages-list');
    if (!container) return;
    container.innerHTML = '';

    const autoExtendLast = this.isLastStageAutoExtendActive();

    this.gradingStages.forEach((st, idx) => {
      const isLast = idx === this.gradingStages.length - 1;
      const isAutoExtended = isLast && autoExtendLast;

      const row = document.createElement('div');
      row.className = 'stage-row';
      row.innerHTML = `
        <div class="stage-row-title">
          <span>第 ${idx + 1} 级边坡${isAutoExtended ? ' (自动延长至原地面)' : ''}</span>
          ${
            this.gradingStages.length > 1
              ? `<button class="btn btn-sm" data-del-stage="${idx}">删除</button>`
              : ''
          }
        </div>
        <div class="stage-inputs">
          <div>
            <label>${isAutoExtended ? '参考坡高(自动)' : '坡高 (m)'}</label>
            <input type="number" step="0.5" min="${isAutoExtended ? '0' : '0.5'}" value="${st.stageHeight}" data-stage-idx="${idx}" data-field="stageHeight" />
          </div>
          <div>
            <label>坡比 1:m</label>
            <input type="number" step="0.1" min="0" value="${st.slopeRatio}" data-stage-idx="${idx}" data-field="slopeRatio" />
          </div>
          <div>
            <label>马道宽 (m)</label>
            <input type="number" step="0.5" min="0" value="${st.bermWidth}" data-stage-idx="${idx}" data-field="bermWidth" />
          </div>
        </div>
      `;
      container.appendChild(row);
    });

    container.querySelectorAll<HTMLInputElement>('input[data-stage-idx]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const idx = Number.parseInt(inp.dataset.stageIdx ?? '0', 10);
        const field = inp.dataset.field as keyof SlopeStageSpec;
        const val = Number.parseFloat(inp.value);
        if (Number.isFinite(val) && this.gradingStages[idx]) {
          this.gradingStages[idx][field] = val;
          this.ctx.markProjectDirty();
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('button[data-del-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number.parseInt(btn.dataset.delStage ?? '0', 10);
        if (this.gradingStages.length > 1) {
          this.gradingStages.splice(idx, 1);
          this.renderGradingStagesList();
          this.ctx.markProjectDirty();
        }
      });
    });
  }

  public async handleRunSlopeGrading(): Promise<void> {
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedGradingBaseSlot);
    if (!basePeriod || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入至少一期原地面数据并选择放坡基准期后再执行多级放坡');
      return;
    }

    const cfg = this.getGradingConfigSnapshot();
    if (!Number.isFinite(cfg.globalDesignElev)) {
      this.ctx.setStatus('设计平台高程输入非法，请输入有效数字');
      return;
    }
    if (!Number.isFinite(cfg.sampleStep) || cfg.sampleStep < 0.2) {
      this.ctx.setStatus('轮廓加密步长必须大于等于 0.2 米');
      return;
    }

    const localDesignZ = cfg.globalDesignElev - this.ctx.masterRtcOrigin[2];
    let basePoly = this.hooks.getActiveGradingPolygon();
    const useUniformElev = !(cfg.usePolyOwnZ && basePoly.length >= 3);

    if (basePoly.length < 3) {
      const cx =
        0.5 * (basePeriod.datSummary.localMin[0] + basePeriod.datSummary.localMax[0]);
      const cy =
        0.5 * (basePeriod.datSummary.localMin[1] + basePeriod.datSummary.localMax[1]);
      basePoly = [
        [cx - 30, cy - 20, localDesignZ],
        [cx + 30, cy - 20, localDesignZ],
        [cx + 30, cy + 20, localDesignZ],
        [cx - 30, cy + 20, localDesignZ],
      ];
    } else if (useUniformElev) {
      basePoly = basePoly.map((p) => [p[0], p[1], localDesignZ]);
    }

    const params: GradingParams = {
      direction: cfg.direction,
      verticalMode: cfg.verticalMode,
      useUniformBaseElevation: useUniformElev,
      baseElevation: localDesignZ,
      autoDaylightToTerrain: cfg.autoDaylight,
      extendLastStageToTerrain: cfg.autoDaylight && cfg.extendLastStage,
      maxExtensionHeight: cfg.maxExtensionHeight,
      capInwardBottom: true,
      perimeterSampleStep: Math.max(0.25, cfg.sampleStep),
      outputTileSize: 128.0,
    };

    try {
      this.ctx.setStatus(
        `正在基于 [${basePeriod.name}] 执行多级放坡建模${params.extendLastStageToTerrain ? ' (最后一级自动延长至原地面)' : ''}...`
      );
      const res = await this.ctx.bridge.computeSlopeGrading(
        basePeriod.slot,
        basePoly,
        this.gradingStages,
        params,
        cfg.stitchTerrain
      );

      const gradingMgr = this.ctx.viewport.getTinManager(SurfaceSlot.GradingDesignOnly);
      if (gradingMgr) {
        gradingMgr.clearAll();
        await gradingMgr.syncDirtyTiles();
        gradingMgr.setVisible(true);
        this.ctx.hasGradingDesignMesh = true;
        this.ctx.showGradingDesignLayer = true;
      }

      if (cfg.stitchTerrain) {
        const mergedMgr = this.ctx.viewport.getTinManager(SurfaceSlot.GradingMergedTerrain);
        if (mergedMgr) {
          mergedMgr.clearAll();
          await mergedMgr.syncDirtyTiles();
          mergedMgr.setVisible(this.ctx.showGradingMergedLayer);
          this.ctx.hasGradingMergedMesh = true;
        }
      }

      this.ctx.viewport.updateGradingOverlayLines(basePoly, res.daylightPolyline);
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();

      this.setText('res-gr-cut', `${res.earthwork.cutVolumeM3.toFixed(2)} m³`);
      this.setText('res-gr-fill', `${res.earthwork.fillVolumeM3.toFixed(2)} m³`);
      this.setText('res-gr-slope-area', `${res.slopeSurfaceAreaM2.toFixed(2)} m²`);
      this.setText('res-gr-berm-area', `${res.bermSurfaceAreaM2.toFixed(2)} m²`);
      this.setText('res-gr-perim', `${res.daylightPerimeterM.toFixed(2)} m`);
      this.setText('res-gr-conv', res.daylightConverged ? '全封闭相交' : '到达最大级数/上限');

      this.ctx.setStatus(
        `多级放坡建模完成 (${(res.elapsedSeconds * 1000).toFixed(1)} ms) | 填方: ${res.earthwork.fillVolumeM3.toFixed(1)} m³, 挖方: ${res.earthwork.cutVolumeM3.toFixed(1)} m³`
      );
    } catch (err) {
      this.ctx.reportError('GRADING', '多级放坡建模与算量失败', err, {
        originalSlot: basePeriod.slot,
        basePolygonCount: basePoly.length,
        stages: this.gradingStages,
        params,
        stitchTerrain: cfg.stitchTerrain,
      });
    }
  }

  // ============================================================================
  // 八、内部安全 DOM 读写辅助方法
  // ============================================================================

  private readNum(id: string, fallback: number): number {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return fallback;
    const v = Number.parseFloat(el.value);
    return Number.isFinite(v) ? v : fallback;
  }

  private readChk(id: string, fallback: boolean): boolean {
    const el = document.getElementById(id) as HTMLInputElement | null;
    return el ? el.checked : fallback;
  }

  private setVal(id: string, val: string): void {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (el) el.value = val;
  }

  private setChk(id: string, checked: boolean): void {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.checked = checked;
  }

  private setText(id: string, val: string): void {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }
}

