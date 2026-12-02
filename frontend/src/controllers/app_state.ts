/**
 * @file app_state.ts
 * @brief GeoStudio 3D 工程级单一真相状态中心 (Single Source of Truth) 与全链路错误诊断总线 (v3.3.0)
 *
 * 第四阶段核心状态与槽位同步扩展：
 *   1. 【深化工程分析工具模式扩展】：
 *      - `EditorToolMode` 新增 `'water-drop'`（点击落水点实时追踪 RK2 连续三维径流路径）、
 *        `'measure-dist'`（三维空间多点水平距/斜距/高差/坡比量测）与 `'measure-area'`
 *        （闭合多边形 3D 贴地斜表面积与地形坡度精密量测）；
 *   2. 【多地层剥离、水文排水与精密量测运行态缓存】：
 *      - 统一纳管 `lastStrataResult`、`lastHydrologyResult`、`lastWaterDropResult` 与
 *        `lastSurfaceMeasureResult`，在新建/打开/清空工程时通过 `clearEarthworkAnalysisCaches()`
 *        同步释放全部内存缓存与三维 GPU 叠加层，杜绝跨工程残留；
 *   3. 【全量期数下拉选择器保活同步】：
 *      - 新增 `selectedStrataBaseSlot`、`selectedStrataTargetSlot`、`selectedHydroSlot` 与
 *        `selectedMeasureSlot`，在期数导入或删除时自动回退至有效槽位，并经 `onPeriodSelectorsSynced`
 *        回调同步刷新多地层配置表中的地质底界面可选期数列表。
 */

import {
  formatErrorDetails,
  formatLocalTimestamp,
  frontendLogger,
  IGeoKernelBridge,
} from '../bridge/kernel_bridge';
import { GeoViewport3D } from '../renderer/geo_viewport';
import {
  BalanceElevationSummary,
  GridEarthworkResult,
  HeatmapSummary,
  HydrologyAnalysisResult,
  MultiPeriodProfileResult,
  PeriodRecord,
  SectionEarthworkResult,
  SlotId,
  StrataEarthworkResult,
  SurfaceMeasureSummary,
  WaterDropTraceResult,
} from '../types/geo_protocol';
import {
  AdvancedAnalysisSubMode,
  createDefaultDisplaySettings,
  EarthworkSubMode,
  EarthworkTaskRecord,
  InspectorTarget,
  RibbonTabId,
  ViewportDisplaySettings,
} from '../types/project_schema';

export type EditorToolMode =
  | 'orbit'
  | 'flip-edge'
  | 'edit-z'
  | 'insert-pt'
  | 'delete-pt'
  | 'breakline'
  | 'clip-poly'
  | 'grading-poly'
  | 'profile-line'
  | 'water-drop'
  | 'measure-dist'
  | 'measure-area';

/**
 * 提取跨平台文件路径中的短文件名
 */
export function extractShortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/**
 * 去除文件扩展名
 */
export function stripFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * 判断文件路径是否为 `.sjw` 测绘三角网文件
 */
export function isSjwFilePath(filePath: string): boolean {
  return filePath.trim().toLowerCase().endsWith('.sjw');
}

export class AppSharedContext {
  public readonly bridge: IGeoKernelBridge;
  public readonly viewport: GeoViewport3D;

  // 工程级元数据与持久化状态
  public projectName = '未命名土方工程';
  public projectFilePath: string | null = null;
  public isProjectDirty = false;

  // 七步工程流水线与四区 CAD/BIM 界面导航状态
  public activeRibbonTab: RibbonTabId = 'project';
  public inspectorTarget: InspectorTarget = { kind: 'overview' };
  public activeEarthworkSubMode: EarthworkSubMode = 'tin';
  public activeAnalysisSubMode: AdvancedAnalysisSubMode = 'strata';
  public displaySettings: ViewportDisplaySettings = createDefaultDisplaySettings();

  // 多期土方数据集合与工程全局统一主 RTC 原点
  public readonly periods: PeriodRecord[] = [];
  public nextPeriodDisplaySeq = 1;
  public masterRtcOrigin: [number, number, number] | null = null;
  public globalMinZ = -20;
  public globalMaxZ = 120;
  public isImportBusy = false;

  // 系统派生放坡面可见性与生成状态
  public hasGradingDesignMesh = false;
  public hasGradingMergedMesh = false;
  public showGradingDesignLayer = true;
  public showGradingMergedLayer = false;

  // 土方算量方案台账、第二/三/四阶段分析成果缓存
  public readonly earthworkTasks: EarthworkTaskRecord[] = [];
  public nextEarthworkTaskSeq = 1;
  public readonly gridResultCache = new Map<string, GridEarthworkResult>();
  public readonly sectionResultCache = new Map<string, SectionEarthworkResult>();
  public lastBalanceResult: BalanceElevationSummary | null = null;
  public lastProfileResult: MultiPeriodProfileResult | null = null;
  public lastProfileLineLocal: Array<[number, number, number]> = [];
  public lastHeatmapSummary: HeatmapSummary | null = null;
  public lastStrataResult: StrataEarthworkResult | null = null;
  public lastHydrologyResult: HydrologyAnalysisResult | null = null;
  public lastWaterDropResult: WaterDropTraceResult | null = null;
  public lastSurfaceMeasureResult: SurfaceMeasureSummary | null = null;

  // 各业务功能当前选中的期数槽位
  public activeEditSlot: SlotId | null = null;
  public selectedEwBaseSlot: SlotId | null = null;
  public selectedEwTargetSlot: SlotId | null = null;
  public selectedGradingBaseSlot: SlotId | null = null;
  public selectedCadTinSlot: SlotId | null = null;
  public selectedHmBaseSlot: SlotId | null = null;
  public selectedHmTargetSlot: SlotId | null = null;
  public selectedDxfBaseSlot: SlotId | null = null;
  public selectedStrataBaseSlot: SlotId | null = null;
  public selectedStrataTargetSlot: SlotId | null = null;
  public selectedHydroSlot: SlotId | null = null;
  public selectedMeasureSlot: SlotId | null = null;

  // 绑定至土方算量 ROI、横断面中心线与多级放坡轮廓的 CAD 矢量实体 ID
  public activeRoiEntityId: string | null = null;
  public activeAlignmentEntityId: string | null = null;
  public activeGradingEntityId: string | null = null;
  public activeTool: EditorToolMode = 'orbit';
  public draftVertices: Array<[number, number, number]> = [];
  public customGradingPolygon: Array<[number, number, number]> = [];

  // 解耦 UI 刷新观察者钩子（由 main.ts 在装配阶段挂接）
  public onExplorerNeedsRefresh?: () => void;
  public onInspectorNeedsRefresh?: () => void;
  public onRibbonTabChanged?: (tab: RibbonTabId) => void;
  public onPeriodSelectorsSynced?: () => void;

  constructor(bridge: IGeoKernelBridge, viewport: GeoViewport3D) {
    this.bridge = bridge;
    this.viewport = viewport;
  }

  public markProjectDirty(): void {
    if (!this.isProjectDirty) {
      this.isProjectDirty = true;
      this.syncProjectHeaderBadge();
    }
  }

  public clearProjectDirty(): void {
    this.isProjectDirty = false;
    this.syncProjectHeaderBadge();
  }

  public syncProjectHeaderBadge(): void {
    const nameEl = document.getElementById('hdr-project-name');
    if (nameEl) {
      nameEl.textContent = `${this.projectName}${this.isProjectDirty ? ' *' : ''}`;
      nameEl.title = this.projectFilePath
        ? `当前工程文件: ${this.projectFilePath}`
        : '当前工程尚未保存，点击“保存工程”可存档为 .geoproj';
    }
    document.title = `${this.projectName}${this.isProjectDirty ? ' *' : ''} — GeoStudio 3D`;
  }

  public setActiveRibbonTab(tab: RibbonTabId): void {
    this.activeRibbonTab = tab;
    this.onRibbonTabChanged?.(tab);
  }

  public setInspectorTarget(target: InspectorTarget): void {
    if (target.kind === 'earthwork_task' && target.subMode) {
      this.activeEarthworkSubMode = target.subMode;
    } else if (target.kind === 'analysis_task' && target.subMode) {
      this.activeAnalysisSubMode = target.subMode;
    }
    this.inspectorTarget = target;
    this.notifyInspectorChanged();
    this.notifyExplorerChanged();
  }

  public notifyExplorerChanged(): void {
    this.onExplorerNeedsRefresh?.();
  }

  public notifyInspectorChanged(): void {
    this.onInspectorNeedsRefresh?.();
  }

  public setStatus(msg: string): void {
    const el = document.getElementById('hud-status-msg');
    if (el) {
      el.textContent = msg;
      el.style.color = '';
    }
  }

  /**
   * 企业级全链路错误上报：同步输出详细上下文与堆栈至 DevTools 控制台、原生终端、日志文件与状态栏
   */
  public reportError(
    module: string,
    actionSummary: string,
    err: unknown,
    context?: Record<string, unknown>
  ): void {
    const ts = formatLocalTimestamp();
    const detailText = formatErrorDetails(err);
    const shortMsg = err instanceof Error ? err.message : String(err);

    let ctxText = '';
    if (context) {
      try {
        ctxText = `\n  参数上下文: ${JSON.stringify(context)}`;
      } catch {
        ctxText = '\n  参数上下文: <无法序列化>';
      }
    }

    const fullReport =
      `\n[GeoStudio 3D 错误诊断 @ ${ts}] [${module}] ${actionSummary}` +
      `${ctxText}\n  错误详情: ${detailText}\n`;

    console.error(fullReport);

    if (frontendLogger.isEnabled()) {
      frontendLogger.error(module, () => `${actionSummary}${ctxText}`, err);
    } else {
      const win = window as unknown as Record<string, unknown>;
      if (
        typeof win.__TAURI_INTERNALS__ !== 'undefined' ||
        typeof win.__TAURI__ !== 'undefined'
      ) {
        void import('@tauri-apps/api/core')
          .then(({ invoke }) =>
            invoke('cmd_write_frontend_log', {
              level: 'ERROR',
              module,
              message: `${actionSummary}${ctxText} | ${detailText}`,
            })
          )
          .catch(() => undefined);
      }
    }

    const el = document.getElementById('hud-status-msg');
    if (el) {
      el.textContent = `${actionSummary}: ${shortMsg}`;
      el.style.color = '#f87171';
    }
  }

  public findPeriodBySlot(slot: SlotId | null): PeriodRecord | undefined {
    if (slot === null) return undefined;
    return this.periods.find((p) => p.slot === slot);
  }

  public addEarthworkTask(task: EarthworkTaskRecord): void {
    this.earthworkTasks.unshift(task);
    this.markProjectDirty();
    this.notifyExplorerChanged();
  }

  public findEarthworkTask(id: string | null): EarthworkTaskRecord | undefined {
    if (!id) return undefined;
    return this.earthworkTasks.find((t) => t.id === id);
  }

  public removeEarthworkTask(id: string): void {
    const idx = this.earthworkTasks.findIndex((t) => t.id === id);
    if (idx < 0) return;
    this.earthworkTasks.splice(idx, 1);
    this.gridResultCache.delete(id);
    this.sectionResultCache.delete(id);
    if (this.inspectorTarget.kind === 'earthwork_task' && this.inspectorTarget.taskId === id) {
      this.inspectorTarget = {
        kind: 'earthwork_task',
        taskId: null,
        subMode: this.activeEarthworkSubMode,
      };
    }
    this.markProjectDirty();
    this.notifyExplorerChanged();
    this.notifyInspectorChanged();
  }

  /**
   * 清空全部第二、三、四阶段分析缓存与三维视口叠加层（新建/打开/清空工程时调用）
   */
  public clearEarthworkAnalysisCaches(): void {
    this.gridResultCache.clear();
    this.sectionResultCache.clear();
    this.lastBalanceResult = null;
    this.lastProfileResult = null;
    this.lastProfileLineLocal = [];
    this.lastHeatmapSummary = null;
    this.lastStrataResult = null;
    this.lastHydrologyResult = null;
    this.lastWaterDropResult = null;
    this.lastSurfaceMeasureResult = null;

    this.viewport.clearAllEarthworkAnalysisOverlays();
    this.viewport.clearCutFillHeatmapMesh();
    this.viewport.clearProfileOverlay();
    this.viewport.clearHydrologyAndMeasureOverlays();

    const profDock = document.getElementById('profile-compare-dock');
    if (profDock) profDock.style.display = 'none';
    const hmLegend = document.getElementById('hud-heatmap-legend');
    if (hmLegend) hmLegend.style.display = 'none';
  }

  public recomputeGlobalBounds(): {
    min: [number, number, number];
    max: [number, number, number];
  } | null {
    const rtcZ = this.masterRtcOrigin ? this.masterRtcOrigin[2] : 0.0;
    if (this.periods.length === 0) {
      this.globalMinZ = -20;
      this.globalMaxZ = 120;
      this.viewport.updateGlobalElevationBounds(this.globalMinZ, this.globalMaxZ, rtcZ);
      return null;
    }

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;

    for (const p of this.periods) {
      minX = Math.min(minX, p.datSummary.localMin[0]);
      minY = Math.min(minY, p.datSummary.localMin[1]);
      minZ = Math.min(minZ, p.datSummary.localMin[2]);
      maxX = Math.max(maxX, p.datSummary.localMax[0]);
      maxY = Math.max(maxY, p.datSummary.localMax[1]);
      maxZ = Math.max(maxZ, p.datSummary.localMax[2]);
    }

    this.globalMinZ = minZ;
    this.globalMaxZ = maxZ;
    this.viewport.updateGlobalElevationBounds(minZ, maxZ, rtcZ);

    return {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    };
  }

  /**
   * 同步刷新全界面中所有期数下拉选择框（包含热力图、DXF、多地层、水文与量测期数自动保活回退）
   */
  public syncAllPeriodSelectors(): void {
    const hasSlot = (s: SlotId | null): boolean =>
      s !== null && this.periods.some((p) => p.slot === s);

    if (this.periods.length === 0) {
      this.selectedHmBaseSlot = null;
      this.selectedHmTargetSlot = null;
      this.selectedDxfBaseSlot = null;
      this.selectedStrataBaseSlot = null;
      this.selectedStrataTargetSlot = null;
      this.selectedHydroSlot = null;
      this.selectedMeasureSlot = null;
    } else {
      const firstSlot = this.periods[0].slot;
      const secondSlot = this.periods.length > 1 ? this.periods[1].slot : firstSlot;

      if (!hasSlot(this.selectedHmBaseSlot)) {
        this.selectedHmBaseSlot = this.selectedEwBaseSlot ?? firstSlot;
      }
      if (!hasSlot(this.selectedHmTargetSlot)) {
        this.selectedHmTargetSlot = this.selectedEwTargetSlot ?? secondSlot;
      }
      if (!hasSlot(this.selectedDxfBaseSlot)) {
        this.selectedDxfBaseSlot = this.activeEditSlot ?? firstSlot;
      }
      if (!hasSlot(this.selectedStrataBaseSlot)) {
        this.selectedStrataBaseSlot = this.selectedEwBaseSlot ?? firstSlot;
      }
      if (!hasSlot(this.selectedStrataTargetSlot)) {
        this.selectedStrataTargetSlot = this.selectedEwTargetSlot ?? secondSlot;
      }
      if (!hasSlot(this.selectedHydroSlot)) {
        this.selectedHydroSlot = this.activeEditSlot ?? firstSlot;
      }
      if (!hasSlot(this.selectedMeasureSlot)) {
        this.selectedMeasureSlot = this.activeEditSlot ?? firstSlot;
      }
    }

    const populateSelect = (
      id: string,
      selectedSlot: SlotId | null,
      emptyText: string
    ): void => {
      const sel = document.getElementById(id) as HTMLSelectElement | null;
      if (!sel) return;
      sel.innerHTML = '';

      if (this.periods.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = emptyText;
        sel.appendChild(opt);
        sel.disabled = true;
        return;
      }

      sel.disabled = false;
      for (const p of this.periods) {
        const opt = document.createElement('option');
        opt.value = String(p.slot);
        opt.textContent = p.name;
        if (selectedSlot !== null && p.slot === selectedSlot) {
          opt.selected = true;
        }
        sel.appendChild(opt);
      }
    };

    populateSelect('sel-edit-period', this.activeEditSlot, '请先导入期数数据');
    populateSelect('sel-ew-base-period', this.selectedEwBaseSlot, '请先导入原地面数据');
    populateSelect('sel-ew-target-period', this.selectedEwTargetSlot, '请先导入对比期数据');
    populateSelect('sel-grading-base-period', this.selectedGradingBaseSlot, '请先导入原地面数据');
    populateSelect('sel-cad-tin-slot', this.selectedCadTinSlot, '无可用三角网');
    populateSelect('sel-conv-tin-slot', this.selectedCadTinSlot, '无可用三角网');
    populateSelect('sel-step-tin-slot', this.selectedCadTinSlot, '无可用三角网');
    populateSelect('sel-hm-base-period', this.selectedHmBaseSlot, '请先导入原地面数据');
    populateSelect('sel-hm-target-period', this.selectedHmTargetSlot, '请先导入对比期数据');
    populateSelect('sel-dxf-base-tin', this.selectedDxfBaseSlot, '无可用三角网');
    populateSelect('sel-strata-base-period', this.selectedStrataBaseSlot, '请先导入原地面数据');
    populateSelect('sel-strata-target-period', this.selectedStrataTargetSlot, '请先导入设计/收方面');
    populateSelect('sel-hydro-period', this.selectedHydroSlot, '请先导入地形数据');
    populateSelect('sel-measure-period', this.selectedMeasureSlot, '请先导入地形数据');

    this.onPeriodSelectorsSynced?.();
  }
}

