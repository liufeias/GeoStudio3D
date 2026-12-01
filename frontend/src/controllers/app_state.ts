/**
 * @file app_state.ts
 * @brief GeoStudio 3D 工程级单一真相状态中心 (Single Source of Truth) 与全链路错误诊断总线 (v3.0.0)
 *
 * 架构职责升级：
 *   1. 统一纳管工程元数据（工程名称、`.geoproj` 磁盘路径、未保存脏标记）、多期测绘数据、
 *      派生放坡图层状态、土方算量方案报告台账、当前流程 Ribbon 标签及右侧动态检查器目标；
 *   2. 提供轻量级解耦事件通知机制 (`notifyExplorerChanged` / `notifyInspectorChanged`)，
 *      任意控制器修改数据后，左侧“工程资源树”与右侧“上下文属性面板”自动实时同步，零循环依赖；
 *   3. 保留全链路 `reportError(...)` 诊断上报通道，无论 Debug 还是 Release 编译均把完整报错上下文
 *      同步输出至浏览器 DevTools 控制台、原生终端、日志文件 (`logs/geostudio3d.log`) 与界面状态栏。
 */

import {
  formatErrorDetails,
  formatLocalTimestamp,
  frontendLogger,
  IGeoKernelBridge,
} from '../bridge/kernel_bridge';
import { GeoViewport3D } from '../renderer/geo_viewport';
import { PeriodRecord, SlotId } from '../types/geo_protocol';
import {
  createDefaultDisplaySettings,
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
  | 'grading-poly';

export function extractShortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

export function stripFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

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

  // 新版四区 CAD/BIM 界面导航状态
  public activeRibbonTab: RibbonTabId = 'project';
  public inspectorTarget: InspectorTarget = { kind: 'overview' };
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

  // 土方算量方案与历史报告台账（呈现在左侧工程资源树“土方算量方案与报告”分支下）
  public readonly earthworkTasks: EarthworkTaskRecord[] = [];
  public nextEarthworkTaskSeq = 1;

  // 各业务功能当前选中的期数槽位
  public activeEditSlot: SlotId | null = null;
  public selectedEwBaseSlot: SlotId | null = null;
  public selectedEwTargetSlot: SlotId | null = null;
  public selectedGradingBaseSlot: SlotId | null = null;
  public selectedCadTinSlot: SlotId | null = null;

  // 绑定至土方算量与多级放坡的 CAD 矢量实体 ID 与交互绘制状态
  public activeRoiEntityId: string | null = null;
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
   * 标记当前工程存在未保存的修改并同步刷新标题栏星号提示
   */
  public markProjectDirty(): void {
    if (!this.isProjectDirty) {
      this.isProjectDirty = true;
      this.syncProjectHeaderBadge();
    }
  }

  /**
   * 清除未保存脏标记（保存或新加载工程完毕后调用）
   */
  public clearProjectDirty(): void {
    this.isProjectDirty = false;
    this.syncProjectHeaderBadge();
  }

  /**
   * 同步刷新顶部栏工程名称与未保存标记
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
   * 切换顶部 5 步流程标签页
   */
  public setActiveRibbonTab(tab: RibbonTabId): void {
    this.activeRibbonTab = tab;
    this.onRibbonTabChanged?.(tab);
  }

  /**
   * 切换右侧上下文动态属性与任务检查器目标并立即刷新面板
   */
  public setInspectorTarget(target: InspectorTarget): void {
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
    if (this.inspectorTarget.kind === 'earthwork_task' && this.inspectorTarget.taskId === id) {
      this.inspectorTarget = { kind: 'earthwork_task', taskId: null };
    }
    this.markProjectDirty();
    this.notifyExplorerChanged();
    this.notifyInspectorChanged();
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
   * 同步刷新界面中全部动态存在的期数下拉框（兼容 Ribbon 内嵌控件与动态上下文检查器）
   */
  public syncAllPeriodSelectors(): void {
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
    populateSelect('sel-ew-base-period', this.selectedEwBaseSlot, '请先导入至少两期数据');
    populateSelect('sel-ew-target-period', this.selectedEwTargetSlot, '请先导入至少两期数据');
    populateSelect('sel-grading-base-period', this.selectedGradingBaseSlot, '请先导入原地面数据');
    populateSelect('sel-cad-tin-slot', this.selectedCadTinSlot, '无可用三角网');
    populateSelect('sel-conv-tin-slot', this.selectedCadTinSlot, '无可用三角网');
    populateSelect('sel-step-tin-slot', this.selectedCadTinSlot, '无可用三角网');
  }
}

