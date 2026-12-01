/**
 * @file app_state.ts
 * @brief GeoStudio 3D 工程级单一真相状态中心 (Single Source of Truth) 与全链路错误诊断总线 (v3.2.0)
 *
 * 第三阶段核心状态扩展：
 *   1. 【实时剖面核验与 3D 填挖热力图状态纳管】：
 *      - `EditorToolMode` 新增 `'profile-line'`（三维视口直接拉线剖切多期高程对比工具）；
 *      - 新增 `lastProfileResult`、`lastProfileLineLocal` 与 `lastHeatmapSummary` 缓存字段，
 *        同时支撑实时 2D 剖面对比窗渲染、3D 热力图色标图例联动及审计级 `.xlsx` 计算书一键附带剖面数据；
 *   2. 【核验与交付模块槽位选择自动兜底同步】：
 *      - 新增 `selectedHmBaseSlot`、`selectedHmTargetSlot` 与 `selectedDxfBaseSlot`，
 *        在 `syncAllPeriodSelectors()` 中自动与已导入期数列表保活同步，若尚未手动指定则智能继承
 *        当前算量对比两期或当前编辑目标期，确保零配置即可开箱使用；
 *   3. 【全链路错误诊断与清理闭环】：
 *      - `clearEarthworkAnalysisCaches()` 统一释放方格网明细、横断面折线、平衡标高、实时剖面
 *        及 3D 填挖热力图全部内存与 GPU 显存叠加层，彻底杜绝切换工程时的跨工程视觉残留。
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
  MultiPeriodProfileResult,
  PeriodRecord,
  SectionEarthworkResult,
  SlotId,
} from '../types/geo_protocol';
import {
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
  | 'profile-line';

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

  // 六步工程流水线与四区 CAD/BIM 界面导航状态
  public activeRibbonTab: RibbonTabId = 'project';
  public inspectorTarget: InspectorTarget = { kind: 'overview' };
  public activeEarthworkSubMode: EarthworkSubMode = 'tin';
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

  // 土方算量方案台账、第二阶段专项明细缓存与第三阶段核验缓存
  public readonly earthworkTasks: EarthworkTaskRecord[] = [];
  public nextEarthworkTaskSeq = 1;
  public readonly gridResultCache = new Map<string, GridEarthworkResult>();
  public readonly sectionResultCache = new Map<string, SectionEarthworkResult>();
  public lastBalanceResult: BalanceElevationSummary | null = null;
  public lastProfileResult: MultiPeriodProfileResult | null = null;
  public lastProfileLineLocal: Array<[number, number, number]> = [];
  public lastHeatmapSummary: HeatmapSummary | null = null;

  // 各业务功能当前选中的期数槽位
  public activeEditSlot: SlotId | null = null;
  public selectedEwBaseSlot: SlotId | null = null;
  public selectedEwTargetSlot: SlotId | null = null;
  public selectedGradingBaseSlot: SlotId | null = null;
  public selectedCadTinSlot: SlotId | null = null;
  public selectedHmBaseSlot: SlotId | null = null;
  public selectedHmTargetSlot: SlotId | null = null;
  public selectedDxfBaseSlot: SlotId | null = null;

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

  constructor(bridge: IGeoKernelBridge, viewport: GeoViewport3D) {
    this.bridge = bridge;
    this.viewport = viewport;
  }

  /**
   * 标记当前工程存在未保存修改并更新标题栏星号提示
   */
  public markProjectDirty(): void {
    if (!this.isProjectDirty) {
      this.isProjectDirty = true;
      this.syncProjectHeaderBadge();
    }
  }

  /**
   * 清除未保存脏标记（保存或加载工程完毕后调用）
   */
  public clearProjectDirty(): void {
    this.isProjectDirty = false;
    this.syncProjectHeaderBadge();
  }

  /**
   * 同步刷新顶部栏工程名称与窗口标题
   */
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

  /**
   * 切换顶部 6 步流程标签页
   */
  public setActiveRibbonTab(tab: RibbonTabId): void {
    this.activeRibbonTab = tab;
    this.onRibbonTabChanged?.(tab);
  }

  /**
   * 切换右侧上下文动态属性与任务检查器目标并立即刷新面板与资源树选中态
   */
  public setInspectorTarget(target: InspectorTarget): void {
    if (target.kind === 'earthwork_task' && target.subMode) {
      this.activeEarthworkSubMode = target.subMode;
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
   * 清空全部第二、三阶段算量/核验内存缓存与三维视口叠加层（新建/打开/清空工程时调用）
   */
  public clearEarthworkAnalysisCaches(): void {
    this.gridResultCache.clear();
    this.sectionResultCache.clear();
    this.lastBalanceResult = null;
    this.lastProfileResult = null;
    this.lastProfileLineLocal = [];
    this.lastHeatmapSummary = null;
    this.viewport.clearAllEarthworkAnalysisOverlays();
    this.viewport.clearCutFillHeatmapMesh();
    this.viewport.clearProfileOverlay();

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
   * 同步刷新全界面中所有期数下拉选择框（包含热力图与 DXF 导出基准期自动保活回退）
   */
  public syncAllPeriodSelectors(): void {
    const hasSlot = (s: SlotId | null): boolean =>
      s !== null && this.periods.some((p) => p.slot === s);

    if (this.periods.length === 0) {
      this.selectedHmBaseSlot = null;
      this.selectedHmTargetSlot = null;
      this.selectedDxfBaseSlot = null;
    } else {
      if (!hasSlot(this.selectedHmBaseSlot)) {
        this.selectedHmBaseSlot = this.selectedEwBaseSlot ?? this.periods[0].slot;
      }
      if (!hasSlot(this.selectedHmTargetSlot)) {
        this.selectedHmTargetSlot =
          this.selectedEwTargetSlot ??
          (this.periods.length > 1 ? this.periods[1].slot : this.periods[0].slot);
      }
      if (!hasSlot(this.selectedDxfBaseSlot)) {
        this.selectedDxfBaseSlot = this.activeEditSlot ?? this.periods[0].slot;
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
  }
}

