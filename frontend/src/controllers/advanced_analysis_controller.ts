/**
 * @file advanced_analysis_controller.ts
 * @brief 第四阶段深化工程分析总控：DXF 双向导入 + 多地层土石方剥离计量 + 场地水文排水/落水追踪 + 三维精密量测 (v3.3.1)
 *
 * 企业级核心业务闭环：
 *   1. 【AutoCAD `.dxf` 红线与矢量双向无损导入 (`handleImportDxf`)】：
 *      - 一键选择甲方 ASCII `.dxf` 图纸，在 C++20 端完成流式解析与主 RTC 自动对齐后，
 *        无缝注入原生 CAD 矢量引擎并居中聚焦，工程师可立刻将其设为 ROI 范围线、路线中心线或放坡轮廓；
 *   2. 【多地层土石方分层剥离计量与工程造价核算 (`handleRunStrataEarthwork`)】：
 *      - 内置动态可编辑岩土分层表（默认预设表土/普通土方/强风化软岩/爆破坚石 4 层），每层可自由选择
 *        “按固定厚度定义”或“绑定已导入的地质底界面 TIN 槽位”，支持配置各层综合挖运单价；
 *      - 算量结果同时归档至左侧工程资源树（`method: 'strata'`），并可一键写入 `.xlsx` 审计计算书附表 5；
 *   3. 【场地水文排水分析与点击落水径流追踪 (`handleRunHydrologyAnalysis` / `handleTraceWaterDropAt`)】：
 *      - 检出全场低洼积水风险盆地并按蓄水量降序列表展示（单击高亮水深柱与溢流环，双击相机聚焦）；
 *      - 通过 `selectedPondBasinId` 精确维护当前选中的积水盆地状态，避免重复点击同一行时冗余重建
 *        Three.js 显存高亮对象，并支持表格重绘时保持选中态一致；
 *      - 激活“点击落水追踪”工具后，在 3D 视口任意点击即可累计叠加多条 RK2 连续径流轨迹，即时判别
 *        该处降雨是顺利排出场外还是汇入积水内涝区；
 *   4. 【三维空间精密量测工具箱 (`handleMeasureDistancePoints` / `handleMeasureAreaPolygon`)】：
 *      - 支持 3D 视口多点空间测距（总水平距、总空间斜距、净高差、折算坡比 `1:m` 与纵坡百分比）与
 *        任意凹凸闭合多边形（或选中 CAD 闭合线）3D 贴地斜表面积精密量测（护坡/防渗膜结算专用）。
 */

import { CadPolylineEntity, tessellateEntityToPoints } from '../cad/cad_types';
import { WaterDropRenderPath } from '../renderer/hydrology_measure_overlay';
import {
  DxfImportedEntityRecord,
  HydrologyAnalysisResult,
  PondingBasinSummary,
  StrataEarthworkResult,
  StratumLayerInput,
  SurfaceMeasureSummary,
} from '../types/geo_protocol';
import {
  AdvancedAnalysisSubMode,
  createDefaultStrataLayers,
} from '../types/project_schema';
import { AppSharedContext, extractShortFileName } from './app_state';

export interface AdvancedAnalysisHooks {
  getActiveRoiPolygon: () => {
    polygon?: Array<[number, number, number]>;
    label: string;
  };
  getCadEntities: () => readonly CadPolylineEntity[];
  getSelectedCadEntityId: () => string | null;
  onImportDxfEntitiesToCad: (
    entities: DxfImportedEntityRecord[],
    rtcOrigin: [number, number, number],
    localMin: [number, number, number],
    localMax: [number, number, number]
  ) => number;
  onStartWaterDropTool: () => void;
  onStartMeasureDistTool: () => void;
  onStartMeasureAreaTool: () => void;
  onResetToolToOrbit: () => void;
}

export class AdvancedAnalysisController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: AdvancedAnalysisHooks;

  private strataLayers: StratumLayerInput[] = createDefaultStrataLayers();
  private readonly activeWaterDropPaths: WaterDropRenderPath[] = [];
  private selectedPondBasinId: number | null = null;
  private isImportDxfBusy = false;

  constructor(ctx: AppSharedContext, hooks: AdvancedAnalysisHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    this.bindRibbonAndSubtabEvents();
    this.bindStrataEvents();
    this.bindHydrologyEvents();
    this.bindMeasureEvents();

    this.renderStrataLayersEditor();
    this.syncStrataUniformUiState();
    this.switchAnalysisSubMode(this.ctx.activeAnalysisSubMode);
  }

  /**
   * 获取当前在积水盆地清单中选中的盆地编号（未选中返回 null）
   */
  public getSelectedPondBasinId(): number | null {
    return this.selectedPondBasinId;
  }

  public switchAnalysisSubMode(mode: AdvancedAnalysisSubMode): void {
    this.ctx.activeAnalysisSubMode = mode;
    document.querySelectorAll<HTMLButtonElement>('.analysis-subtab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.analysisSubtab === mode);
    });
    document.querySelectorAll<HTMLElement>('.analysis-subpanel').forEach((panel) => {
      panel.style.display = panel.dataset.analysisSubpanel === mode ? 'block' : 'none';
    });
  }

  public syncSuggestedDesignElevation(midGlobalZ: number): void {
    if (!Number.isFinite(midGlobalZ)) return;
    const inp = document.getElementById('num-strata-design-z') as HTMLInputElement | null;
    if (inp) inp.value = midGlobalZ.toFixed(2);
  }

  public refreshStrataLayerTinSelectors(): void {
    this.renderStrataLayersEditor();
  }

  // ============================================================================
  // 一、Ribbon 快捷入口与 DXF 双向红线导入
  // ============================================================================

  private bindRibbonAndSubtabEvents(): void {
    // 工序 1 与工序 3 中的“导入 DXF 红线”按钮均直连此统一入口
    document.getElementById('btn-import-dxf')?.addEventListener('click', () => {
      void this.handleImportDxf();
    });
    document.getElementById('btn-cad-import-dxf')?.addEventListener('click', () => {
      void this.handleImportDxf();
    });

    // 工序 6【深化分析】顶部快捷按钮
    document.getElementById('btn-ribbon-analysis-strata')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'analysis_task', subMode: 'strata' });
    });
    document.getElementById('btn-ribbon-analysis-hydro')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'analysis_task', subMode: 'hydrology' });
      void this.handleRunHydrologyAnalysis();
    });
    document.getElementById('btn-ribbon-analysis-waterdrop')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'analysis_task', subMode: 'hydrology' });
      this.hooks.onStartWaterDropTool();
    });
    document.getElementById('btn-ribbon-analysis-measure-dist')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'analysis_task', subMode: 'measure' });
      this.hooks.onStartMeasureDistTool();
    });
    document.getElementById('btn-ribbon-analysis-measure-area')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'analysis_task', subMode: 'measure' });
      this.hooks.onStartMeasureAreaTool();
    });

    document.querySelectorAll<HTMLButtonElement>('.analysis-subtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn.dataset.analysisSubtab ?? 'strata') as AdvancedAnalysisSubMode;
        this.switchAnalysisSubMode(mode);
      });
    });
  }

  /**
   * 双向无损导入 AutoCAD ASCII .dxf 图纸矢量（POINT / LINE / LWPOLYLINE / POLYLINE / ARC / CIRCLE）
   */
  public async handleImportDxf(): Promise<void> {
    if (this.isImportDxfBusy) {
      this.ctx.setStatus('正在解析 DXF 图纸，请稍候...');
      return;
    }

    let filePath: string | null = null;
    try {
      filePath = await this.ctx.bridge.pickOpenDxfFileDialog(
        '导入 AutoCAD ASCII 红线与工程矢量图纸 (.dxf)'
      );
    } catch (err) {
      this.ctx.reportError('DXF_IMPORT', '打开 DXF 文件选择框失败', err);
      return;
    }
    if (!filePath) return;

    this.isImportDxfBusy = true;
    try {
      const shortName = extractShortFileName(filePath);
      this.ctx.setStatus(`正在流式解析 AutoCAD 图纸 ${shortName} 并归化至统一主 RTC 原点...`);

      const res = await this.ctx.bridge.importDxfFile(filePath, {
        arcTessellateStepM: 1.0,
        importPoints: true,
        importPolylines: true,
        layerFilter: '',
        maxEntities: 50000,
      });

      const addedCount = this.hooks.onImportDxfEntitiesToCad(
        res.entities,
        res.summary.rtcOrigin,
        res.summary.localMin,
        res.summary.localMax
      );

      this.ctx.markProjectDirty();
      this.ctx.setStatus(
        `DXF 图纸 [${shortName}] 导入成功 (${(res.summary.elapsedSeconds * 1000).toFixed(1)} ms) | ` +
          `已注入 ${addedCount} 个 CAD 对象 (点=${res.summary.pointCount}, PLINE=${res.summary.plineCount}, 3DPOLY=${res.summary.poly3dCount})` +
          `${res.summary.truncatedByLimit ? ' [已达安全上限截断]' : ''}`
      );
    } catch (err) {
      this.ctx.reportError('DXF_IMPORT', '导入 AutoCAD DXF 矢量图纸失败', err, { filePath });
    } finally {
      this.isImportDxfBusy = false;
    }
  }

  // ============================================================================
  // 二、多地层土石方分层剥离计量与分项造价核算
  // ============================================================================

  private bindStrataEvents(): void {
    document.getElementById('sel-strata-base-period')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedStrataBaseSlot = Number.isInteger(v) ? v : null;
    });
    document.getElementById('sel-strata-target-period')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedStrataTargetSlot = Number.isInteger(v) ? v : null;
    });
    document.getElementById('chk-strata-uniform')?.addEventListener('change', () => {
      this.syncStrataUniformUiState();
    });

    document.getElementById('btn-add-stratum-layer')?.addEventListener('click', () => {
      this.strataLayers.push({
        name: `岩土第 ${this.strataLayers.length + 1} 层`,
        bottomTinSlot: -1,
        thicknessM: 2.0,
        unitPriceCny: 45.0,
      });
      this.renderStrataLayersEditor();
    });

    document.getElementById('btn-reset-strata-template')?.addEventListener('click', () => {
      this.strataLayers = createDefaultStrataLayers();
      this.renderStrataLayersEditor();
      this.ctx.setStatus('已恢复四层标准土木岩土剥离模板（表土 / 土方 / 强风化 / 坚石）');
    });

    document.getElementById('btn-calc-strata')?.addEventListener('click', () => {
      void this.handleRunStrataEarthwork();
    });
  }

  private syncStrataUniformUiState(): void {
    const isUniform = this.readChk('chk-strata-uniform', false);
    const targetRow = document.getElementById('row-strata-target-period');
    const designRow = document.getElementById('row-strata-design-z');
    if (targetRow) targetRow.style.display = isUniform ? 'none' : 'block';
    if (designRow) designRow.style.display = isUniform ? 'block' : 'none';
  }

  private renderStrataLayersEditor(): void {
    const container = document.getElementById('strata-layers-list');
    if (!container) return;
    container.innerHTML = '';

    this.strataLayers.forEach((layer, idx) => {
      const card = document.createElement('div');
      card.className = 'stratum-row';

      // 若之前绑定的地质界面期数已被删除，自动降级为厚度模式
      if (
        layer.bottomTinSlot >= 0 &&
        !this.ctx.periods.some((p) => p.slot === layer.bottomTinSlot)
      ) {
        layer.bottomTinSlot = -1;
      }

      const tinOptionsHtml = [
        `<option value="-1" ${layer.bottomTinSlot < 0 ? 'selected' : ''}>按层厚偏移 (m)</option>`,
        ...this.ctx.periods.map(
          (p) =>
            `<option value="${p.slot}" ${layer.bottomTinSlot === p.slot ? 'selected' : ''}>底界TIN: ${this.escapeHtml(p.name)}</option>`
        ),
      ].join('');

      card.innerHTML = `
        <div class="stratum-row-head">
          <input type="text" class="stratum-name-inp" value="${this.escapeHtml(layer.name)}" placeholder="岩土层名称" />
          <button class="tree-mini-btn danger" title="移除本岩土层" ${this.strataLayers.length <= 1 ? 'disabled' : ''}>删</button>
        </div>
        <div class="stratum-row-grid">
          <select class="form-control form-control-xs stratum-src-sel" title="底界面来源">${tinOptionsHtml}</select>
          <input type="number" class="form-control form-control-xs stratum-thick-inp" step="0.1" min="0" value="${layer.thicknessM}" title="固定层厚(m)，0表示无限深基岩" placeholder="厚(m)" />
          <input type="number" class="form-control form-control-xs stratum-price-inp" step="1" min="0" value="${layer.unitPriceCny}" title="综合挖运单价(元/m³)" placeholder="元/m³" />
        </div>
      `;

      const nameInp = card.querySelector('.stratum-name-inp') as HTMLInputElement;
      const srcSel = card.querySelector('.stratum-src-sel') as HTMLSelectElement;
      const thickInp = card.querySelector('.stratum-thick-inp') as HTMLInputElement;
      const priceInp = card.querySelector('.stratum-price-inp') as HTMLInputElement;
      const delBtn = card.querySelector('button') as HTMLButtonElement;

      nameInp.addEventListener('change', () => {
        layer.name = nameInp.value.trim() || `岩土第 ${idx + 1} 层`;
      });
      srcSel.addEventListener('change', () => {
        layer.bottomTinSlot = Number.parseInt(srcSel.value, 10);
      });
      thickInp.addEventListener('change', () => {
        const v = Number.parseFloat(thickInp.value);
        layer.thicknessM = Number.isFinite(v) && v >= 0 ? v : 0;
      });
      priceInp.addEventListener('change', () => {
        const v = Number.parseFloat(priceInp.value);
        layer.unitPriceCny = Number.isFinite(v) && v >= 0 ? v : 0;
      });
      delBtn.addEventListener('click', () => {
        if (this.strataLayers.length <= 1) return;
        this.strataLayers.splice(idx, 1);
        this.renderStrataLayersEditor();
      });

      container.appendChild(card);
    });
  }

  public async handleRunStrataEarthwork(): Promise<void> {
    const baseSlot = this.ctx.selectedStrataBaseSlot ?? this.ctx.selectedEwBaseSlot;
    if (baseSlot === null || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入原地面地形数据后再执行多地层土石方剥离计量');
      return;
    }

    const useUniform = this.readChk('chk-strata-uniform', false);
    const targetSlot = this.ctx.selectedStrataTargetSlot ?? this.ctx.selectedEwTargetSlot;
    if (!useUniform) {
      if (this.ctx.periods.length < 2 || targetSlot === null) {
        this.ctx.setStatus('两期多地层剥离计量需要至少 2 期地形数据（或勾选按统一设计标高）');
        return;
      }
      if (baseSlot === targetSlot) {
        this.ctx.setStatus('原地面期数与设计/收方期数不能选择同一槽位');
        return;
      }
    }

    if (this.strataLayers.length === 0) {
      this.ctx.setStatus('请至少配置 1 个岩土分层');
      return;
    }

    const gridStep = Math.max(0.0, this.readNum('num-strata-step', 1.0));
    const designGlobalZ = this.readNum('num-strata-design-z', 100.0);
    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();

    try {
      this.ctx.setStatus(`正在并行执行 ${this.strataLayers.length} 层岩土剥离积分与预算核算 (${roiDesc})...`);
      const res = await this.ctx.bridge.computeStrataEarthwork(
        baseSlot,
        useUniform ? baseSlot : (targetSlot ?? baseSlot),
        this.strataLayers,
        {
          gridStepM: gridStep,
          useUniformDesignElevation: useUniform,
          designElevationLocalZ: designGlobalZ - this.ctx.masterRtcOrigin[2],
          threadCount: 0,
        },
        roiPolygon
      );

      this.ctx.lastStrataResult = res;
      this.renderStrataResultUi(res);

      // 将多地层剥离计量结果自动归档至左侧工程资源树与审计 Excel 汇总表
      const baseName = this.ctx.findPeriodBySlot(baseSlot)?.name ?? `槽位 #${baseSlot}`;
      const targetName = useUniform
        ? `平场标高 H=${designGlobalZ.toFixed(2)}m`
        : (this.ctx.findPeriodBySlot(targetSlot)?.name ?? `槽位 #${targetSlot}`);

      const seq = this.ctx.nextEarthworkTaskSeq++;
      this.ctx.addEarthworkTask({
        id: `ew_strata_${Date.now()}_${seq}`,
        name: `多地层剥离 #${seq} (${res.layers.length}层)`,
        method: 'strata',
        baseSlot,
        baseName,
        targetSlot: useUniform ? baseSlot : (targetSlot ?? baseSlot),
        targetName,
        roiName: roiDesc,
        paramsNote: `${res.layers.length}层岩土剥离 | 步长${res.summary.effectiveGridStepM.toFixed(2)}m | 估算造价¥${res.summary.totalEstimatedCostCny.toFixed(0)}`,
        createdAt: Date.now(),
        summary: {
          cutVolumeM3: res.summary.totalCutVolumeM3,
          fillVolumeM3: res.summary.totalFillVolumeM3,
          netVolumeM3: res.summary.totalNetVolumeM3,
          totalOverlapAreaM2: res.summary.totalOverlapAreaM2,
          cutAreaM2: res.summary.totalOverlapAreaM2,
          fillAreaM2: 0,
          zeroAreaM2: 0,
          maxCutDepthM: res.layers.reduce((m, l) => Math.max(m, l.maxCutThicknessM), 0),
          maxFillHeightM: 0,
          intersectedPrisms: res.summary.sampledCells,
          elapsedSeconds: res.summary.elapsedSeconds,
        },
        strataSummary: res.summary,
      });

      this.ctx.setStatus(
        `多地层土石方剥离计量完成 (${(res.summary.elapsedSeconds * 1000).toFixed(1)} ms) | ` +
          `总挖=${res.summary.totalCutVolumeM3.toFixed(2)} m³, 估算造价=¥${res.summary.totalEstimatedCostCny.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      );
    } catch (err) {
      this.ctx.reportError('STRATA_EW', '多地层土石方剥离计量失败', err, {
        baseSlot,
        targetSlot,
        layers: this.strataLayers,
      });
    }
  }

  private renderStrataResultUi(res: StrataEarthworkResult): void {
    const s = res.summary;
    this.setText('res-strata-cut', `${s.totalCutVolumeM3.toFixed(2)} m³`);
    this.setText('res-strata-fill', `${s.totalFillVolumeM3.toFixed(2)} m³`);
    this.setText('res-strata-net', `${s.totalNetVolumeM3.toFixed(2)} m³`);
    this.setText('res-strata-area', `${s.totalOverlapAreaM2.toFixed(1)} m²`);
    this.setText(
      'res-strata-cost',
      `¥${s.totalEstimatedCostCny.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    );
    this.setText('res-strata-step', `${s.effectiveGridStepM.toFixed(2)} m`);

    const tbody = document.getElementById('tbody-strata-results');
    if (!tbody) return;
    tbody.innerHTML = '';

    for (const l of res.layers) {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td title="${this.escapeHtml(l.name)}">${this.escapeHtml(l.name)}</td>
        <td class="num-cut">${l.cutVolumeM3.toFixed(1)}</td>
        <td>${l.volumeRatioPct.toFixed(1)}%</td>
        <td>${l.avgCutThicknessM.toFixed(2)}m</td>
        <td>¥${l.estimatedCostCny.toFixed(0)}</td>
      `;
      tbody.appendChild(tr);
    }
  }

  // ============================================================================
  // 三、场地水文排水分析（积水坑检测 + 坡面流向）与点击落水追踪
  // ============================================================================

  private bindHydrologyEvents(): void {
    document.getElementById('sel-hydro-period')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedHydroSlot = Number.isInteger(v) ? v : null;
    });

    document.getElementById('btn-run-hydrology')?.addEventListener('click', () => {
      void this.handleRunHydrologyAnalysis();
    });

    document.getElementById('btn-clear-hydrology')?.addEventListener('click', () => {
      this.ctx.lastHydrologyResult = null;
      this.selectedPondBasinId = null;
      this.activeWaterDropPaths.length = 0;
      this.ctx.viewport.clearHydrologyAndMeasureOverlays();
      const tbody = document.getElementById('tbody-hydro-ponds');
      if (tbody) tbody.innerHTML = '';
      this.setText('res-water-drop-status', '已清除水文流向、积水坑与落水径流叠加层');
      this.hooks.onResetToolToOrbit();
      this.ctx.setStatus('已清除三维视口中的水文排水分析图层');
    });

    const syncVis = (): void => {
      const showArrows = this.readChk('chk-hydro-show-arrows', true);
      const showPonds = this.readChk('chk-hydro-show-ponds', true);
      this.ctx.viewport.setHydrologyOverlayVisible(showArrows, showPonds);
    };
    document.getElementById('chk-hydro-show-arrows')?.addEventListener('change', syncVis);
    document.getElementById('chk-hydro-show-ponds')?.addEventListener('change', syncVis);

    document.getElementById('btn-tool-water-drop')?.addEventListener('click', () => {
      this.hooks.onStartWaterDropTool();
    });

    document.getElementById('btn-clear-water-drops')?.addEventListener('click', () => {
      this.activeWaterDropPaths.length = 0;
      this.ctx.lastWaterDropResult = null;
      this.ctx.viewport.clearWaterDropPaths();
      this.setText('res-water-drop-status', '已清除全部落水径流曲线');
    });
  }

  public async handleRunHydrologyAnalysis(): Promise<void> {
    const slot = this.ctx.selectedHydroSlot ?? this.ctx.activeEditSlot;
    if (slot === null) {
      this.ctx.setStatus('请先导入至少一期地形数据后再执行场地水文排水分析');
      return;
    }

    const gridStep = Math.max(0.0, this.readNum('num-hydro-step', 0.0));
    const minDepth = Math.max(0.005, this.readNum('num-hydro-min-depth', 0.05));
    const minArea = Math.max(0.0, this.readNum('num-hydro-min-area', 2.0));
    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();

    try {
      this.ctx.setStatus(`正在执行 Priority-Flood 低洼积水检测与 D8 坡面流向分析 (${roiDesc})...`);
      const res = await this.ctx.bridge.analyzeHydrology(
        slot,
        {
          gridStepM: gridStep,
          maxGridCells: 90000,
          minPondDepthM: minDepth,
          minPondAreaM2: minArea,
          maxFlowArrows: 3500,
          threadCount: 0,
        },
        roiPolygon
      );

      this.ctx.lastHydrologyResult = res;
      this.selectedPondBasinId = null;

      const showArrows = this.readChk('chk-hydro-show-arrows', true);
      const showPonds = this.readChk('chk-hydro-show-ponds', true);
      this.ctx.viewport.updateHydrologyOverlay(
        res.flowArrows,
        res.pondOutlines,
        res.ponds,
        showArrows,
        showPonds
      );

      this.renderHydrologyResultUi(res);
      this.ctx.setStatus(
        `场地水文分析完成 (${(res.summary.elapsedSeconds * 1000).toFixed(1)} ms) | ` +
          `检出 ${res.summary.pondingBasinCount} 处积水风险坑 (总蓄水 ${res.summary.totalPondingVolumeM3.toFixed(1)} m³, 最大深 ${res.summary.maxPondingDepthM.toFixed(2)}m)`
      );
    } catch (err) {
      this.ctx.reportError('HYDROLOGY', '场地水文排水分析失败', err, { slot, gridStep, minDepth });
    }
  }

  private renderHydrologyResultUi(res: HydrologyAnalysisResult): void {
    const s = res.summary;
    this.setText('res-hydro-ponds', `${s.pondingBasinCount} 处`);
    this.setText('res-hydro-area', `${s.totalPondingAreaM2.toFixed(1)} m²`);
    this.setText('res-hydro-vol', `${s.totalPondingVolumeM3.toFixed(1)} m³`);
    this.setText('res-hydro-maxd', `${s.maxPondingDepthM.toFixed(2)} m`);
    this.setText('res-hydro-slope', `${s.meanSlopePct.toFixed(1)} %`);
    this.setText('res-hydro-flat', `${s.flatAreaRatioPct.toFixed(1)} %`);

    const tbody = document.getElementById('tbody-hydro-ponds');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (res.ponds.length === 0) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td colspan="4" style="text-align:center;color:#4ade80;">场地排水通畅，未检出超阈值的封闭低洼积水坑</td>`;
      tbody.appendChild(tr);
      return;
    }

    const shown = res.ponds.slice(0, 200);
    for (const pond of shown) {
      const tr = document.createElement('tr');
      const isSelected = this.selectedPondBasinId === pond.basinId;
      tr.className = isSelected ? 'detail-row-clickable selected-row' : 'detail-row-clickable';
      tr.innerHTML = `
        <td>#${pond.basinId}</td>
        <td class="num-cut">${pond.maxDepthM.toFixed(2)}m</td>
        <td>${pond.areaM2.toFixed(1)}</td>
        <td class="num-fill">${pond.storageVolumeM3.toFixed(1)}</td>
      `;
      tr.addEventListener('click', () => this.selectPondRow(pond, tr, tbody));
      tr.addEventListener('dblclick', () => {
        this.selectPondRow(pond, tr, tbody);
        const c = pond.centroidLocalPos;
        const r = Math.max(12, Math.sqrt(pond.areaM2 / Math.PI) * 2.5);
        this.ctx.viewport.focusOnLocalBounds(
          [c[0] - r, c[1] - r, pond.lowestLocalPos[2] - 5],
          [c[0] + r, c[1] + r, pond.spillElevationLocalZ + 8]
        );
      });
      tbody.appendChild(tr);
    }
  }

  private selectPondRow(
    pond: PondingBasinSummary,
    rowEl: HTMLTableRowElement,
    tbody: HTMLElement
  ): void {
    const isSameSelection = this.selectedPondBasinId === pond.basinId;
    this.selectedPondBasinId = pond.basinId;

    tbody.querySelectorAll('tr.selected-row').forEach((el) => el.classList.remove('selected-row'));
    rowEl.classList.add('selected-row');

    // 仅当选中的积水盆地发生变化时重建三维定位标尺与溢流环，避免双击触发两次冗余 GPU 缓冲重建
    if (!isSameSelection) {
      this.ctx.viewport.highlightPondBasin(pond);
    }

    const rtc = this.ctx.masterRtcOrigin ?? [0, 0, 0];
    this.ctx.setStatus(
      `积水坑 #${pond.basinId} | 坑底最低大地高程 H=${(rtc[2] + pond.lowestLocalPos[2]).toFixed(2)}m, ` +
        `溢流水面 H=${(rtc[2] + pond.spillElevationLocalZ).toFixed(2)}m, 最大水深=${pond.maxDepthM.toFixed(2)}m, 蓄水=${pond.storageVolumeM3.toFixed(1)}m³`
    );
  }

  /**
   * 响应三维视口“点击落水追踪”点击事件：实时追踪并累加渲染 RK2 地表径流路径
   */
  public async handleTraceWaterDropAt(localPos: [number, number, number]): Promise<void> {
    const slot = this.ctx.selectedHydroSlot ?? this.ctx.activeEditSlot;
    if (slot === null) {
      this.ctx.setStatus('请先导入有效地形数据');
      return;
    }

    try {
      const res = await this.ctx.bridge.traceWaterDrop(slot, localPos, {
        stepLengthM: 0.5,
        maxSteps: 2000,
        minSlopeRatio: 1e-4,
      });

      this.ctx.lastWaterDropResult = res;
      this.activeWaterDropPaths.push({
        points: res.pathPoints,
        terminatedAtSink: res.summary.terminatedAtSink,
      });
      // 最多保留最近 40 条落水路径以保持画面整洁
      if (this.activeWaterDropPaths.length > 40) {
        this.activeWaterDropPaths.shift();
      }
      this.ctx.viewport.updateWaterDropPaths(this.activeWaterDropPaths);

      const endTag = res.summary.terminatedAtSink
        ? '⚠ 陷入局部封闭洼地/积水坑'
        : res.summary.terminatedAtBoundary
          ? '✓ 顺利排出场地边界'
          : '到达平缓区/最大步数';
      const msg =
        `${endTag} | 流长 ${res.summary.totalLength3dM.toFixed(2)}m (平距 ${res.summary.totalLength2dM.toFixed(2)}m) | ` +
        `总落差 ${res.summary.totalDropM.toFixed(2)}m | 均坡 ${res.summary.avgSlopePct.toFixed(1)}%`;
      this.setText('res-water-drop-status', msg);
      this.ctx.setStatus(`落水追踪 #${this.activeWaterDropPaths.length}: ${msg}`);
    } catch (err) {
      this.ctx.reportError('WATER_DROP', '落水点径流路径追踪失败', err, { slot, localPos });
    }
  }

  // ============================================================================
  // 四、三维空间精密量测工具箱（多点空间距离/坡比 & 闭合多边形 3D 贴地表面积）
  // ============================================================================

  private bindMeasureEvents(): void {
    document.getElementById('sel-measure-period')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedMeasureSlot = Number.isInteger(v) ? v : null;
    });

    document.getElementById('btn-measure-dist-start')?.addEventListener('click', () => {
      this.hooks.onStartMeasureDistTool();
    });
    document.getElementById('btn-measure-area-start')?.addEventListener('click', () => {
      this.hooks.onStartMeasureAreaTool();
    });
    document.getElementById('btn-measure-from-cad')?.addEventListener('click', () => {
      void this.handleMeasureSelectedCadPolygon();
    });
    document.getElementById('btn-measure-clear')?.addEventListener('click', () => {
      this.clearAllMeasureVisuals();
      this.hooks.onResetToolToOrbit();
      this.ctx.setStatus('已清除三维精密量测标绘与读数');
    });
  }

  /**
   * 精确计算并展示多点三维空间斜距、水平投影距、净高差与折算工程坡比 (1:m)
   */
  public handleMeasureDistancePoints(points: Array<[number, number, number]>): void {
    if (points.length < 2) return;

    let dist2d = 0;
    let dist3d = 0;
    let climbUp = 0;
    let dropDown = 0;
    for (let i = 1; i < points.length; ++i) {
      const dx = points[i][0] - points[i - 1][0];
      const dy = points[i][1] - points[i - 1][1];
      const dz = points[i][2] - points[i - 1][2];
      const seg2d = Math.hypot(dx, dy);
      dist2d += seg2d;
      dist3d += Math.hypot(seg2d, dz);
      if (dz >= 0) climbUp += dz;
      else dropDown += -dz;
    }

    const netDz = points[points.length - 1][2] - points[0][2];
    const absDz = Math.abs(netDz);
    const slopePct = dist2d > 1e-6 ? (absDz / dist2d) * 100.0 : 0.0;
    const slopeRatioStr =
      absDz > 1e-4 ? `1:${(dist2d / absDz).toFixed(2)} (${slopePct.toFixed(1)}%)` : '平坡 (0.0%)';

    this.ctx.viewport.updateMeasurementOverlay(points, false);
    this.setText('res-meas-dist-2d', `${dist2d.toFixed(3)} m`);
    this.setText('res-meas-dist-3d', `${dist3d.toFixed(3)} m`);
    this.setText(
      'res-meas-dz',
      `${netDz >= 0 ? '+' : ''}${netDz.toFixed(3)} m (↑${climbUp.toFixed(2)} / ↓${dropDown.toFixed(2)})`
    );
    this.setText('res-meas-slope', slopeRatioStr);

    this.ctx.setStatus(
      `三维测距 (${points.length}点): 水平距=${dist2d.toFixed(3)}m | 空间斜距=${dist3d.toFixed(3)}m | 高差=${netDz >= 0 ? '+' : ''}${netDz.toFixed(3)}m | 坡比=${slopeRatioStr}`
    );
  }

  public async handleMeasureSelectedCadPolygon(): Promise<void> {
    const entities = this.hooks.getCadEntities();
    const selId = this.hooks.getSelectedCadEntityId() ?? this.ctx.activeRoiEntityId;
    let target = selId
      ? entities.find((e) => e.id === selId && e.closed && e.kind !== 'POINT')
      : undefined;
    if (!target) {
      target = entities.find((e) => e.closed && e.kind !== 'POINT' && e.vertices.length >= 3);
    }
    if (!target) {
      this.ctx.setStatus('未找到已闭合的 CAD 多段线，请点击“3D 圈选贴地表面积”直接绘制');
      return;
    }
    const pts = tessellateEntityToPoints(target, 1.0, false);
    if (pts.length < 3) {
      this.ctx.setStatus('所选闭合多段线有效顶点数不足 3 个');
      return;
    }
    await this.handleMeasureAreaPolygon(pts);
  }

  public async handleMeasureAreaPolygon(polygon: Array<[number, number, number]>): Promise<void> {
    const slot = this.ctx.selectedMeasureSlot ?? this.ctx.activeEditSlot;
    if (slot === null) {
      this.ctx.setStatus('请先导入至少一期地形数据后再量测三维贴地斜表面积');
      return;
    }
    if (polygon.length < 3) {
      this.ctx.setStatus('贴地表面积量测闭合多边形至少需要 3 个顶点');
      return;
    }

    try {
      this.ctx.setStatus('正在积分计算多边形覆盖区域的真实 3D 贴地斜表面积与坡度...');
      const res = await this.ctx.bridge.measurePolygonSurface(slot, polygon);
      this.ctx.lastSurfaceMeasureResult = res;
      this.ctx.viewport.updateMeasurementOverlay(polygon, true);
      this.renderSurfaceMeasureUi(res);

      this.ctx.setStatus(
        `三维贴地面积量测完成 (${(res.elapsedSeconds * 1000).toFixed(1)} ms) | ` +
          `水平投影=${res.area2dM2.toFixed(2)} m² | 3D 贴地斜表面积=${res.surfaceArea3dM2.toFixed(2)} m² | 均坡=${res.meanSlopeDeg.toFixed(1)}°`
      );
    } catch (err) {
      this.ctx.reportError('MEASURE', '三维贴地表面积精密量测失败', err, {
        slot,
        pointCount: polygon.length,
      });
    }
  }

  private renderSurfaceMeasureUi(s: SurfaceMeasureSummary): void {
    this.setText('res-meas-area-2d', `${s.area2dM2.toFixed(2)} m²`);
    this.setText('res-meas-area-3d', `${s.surfaceArea3dM2.toFixed(2)} m²`);
    this.setText(
      'res-meas-perim-3d',
      `${s.perimeter3dM.toFixed(2)} m (平${s.perimeter2dM.toFixed(1)}m)`
    );
    this.setText('res-meas-zrange', `${s.minGlobalZM.toFixed(2)} ~ ${s.maxGlobalZM.toFixed(2)} m`);
    this.setText(
      'res-meas-mean-slope',
      `${s.meanSlopeDeg.toFixed(1)}° (最大 ${s.maxSlopeDeg.toFixed(1)}°)`
    );
    this.setText('res-meas-tris', `${s.coveredTriangles.toLocaleString()} 面`);
  }

  public clearAllMeasureVisuals(): void {
    this.ctx.lastSurfaceMeasureResult = null;
    this.ctx.viewport.clearMeasurementOverlay();
    this.setText('res-meas-dist-2d', '0.000 m');
    this.setText('res-meas-dist-3d', '0.000 m');
    this.setText('res-meas-dz', '0.000 m');
    this.setText('res-meas-slope', '---');
    this.setText('res-meas-area-2d', '0.00 m²');
    this.setText('res-meas-area-3d', '0.00 m²');
    this.setText('res-meas-perim-3d', '0.00 m');
    this.setText('res-meas-zrange', '---');
    this.setText('res-meas-mean-slope', '---');
    this.setText('res-meas-tris', '0 面');
  }

  // ============================================================================
  // 五、内部 DOM 读写辅助工具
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

  private setText(id: string, val: string): void {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

