/**
 * @file app_state.ts
 * @brief 前端模块化架构的统一共享状态上下文、跨面板同步工具与全链路错误控制台上报中心
 *
 * 架构职责（单一真相来源 Single Source of Truth）：
 *   1. 集中保存跨控制器共享的多期数据集合、工程主 RTC 原点、联合高程极值、各业务选中槽位
 *      及 CAD 业务绑定状态，彻底消除模块间循环依赖与状态不一致；
 *   2. 提供企业级 `reportError(...)` 统一错误诊断上报接口：
 *      - 自动采集精确到毫秒的本地时间、模块名、操作描述、业务参数上下文 JSON 以及完整异常堆栈；
 *      - 无论 Debug 还是 Release 编译，始终同步输出至前端控制台 (`console.error`)、底部状态栏
 *        以及 Tauri 原生终端/持久化日志文件 (`logs/geostudio3d.log`)，确保一切运行期故障清晰可溯。
 */

import {
  formatErrorDetails,
  formatLocalTimestamp,
  frontendLogger,
  IGeoKernelBridge,
} from '../bridge/kernel_bridge';
import { GeoViewport3D } from '../renderer/geo_viewport';
import { PeriodRecord, SlotId } from '../types/geo_protocol';

export type EditorToolMode =
  | 'orbit'
  | 'flip-edge'
  | 'edit-z'
  | 'insert-pt'
  | 'delete-pt'
  | 'breakline'
  | 'clip-poly'
  | 'grading-poly';

/**
 * 提取跨平台文件路径中的短文件名
 */
export function extractShortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/**
 * 去除文件扩展名作为默认期数名称后缀
 */
export function stripFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * 全应用共享上下文与统一诊断服务
 */
export class AppSharedContext {
  public readonly bridge: IGeoKernelBridge;
  public readonly viewport: GeoViewport3D;

  // 多期土方数据集合与工程全局坐标系状态
  public readonly periods: PeriodRecord[] = [];
  public nextPeriodDisplaySeq = 1;
  public masterRtcOrigin: [number, number, number] | null = null;
  public globalMinZ = -20;
  public globalMaxZ = 120;
  public isImportBusy = false;

  // 各业务功能当前选中的期数槽位
  public activeEditSlot: SlotId | null = null;
  public selectedEwBaseSlot: SlotId | null = null;
  public selectedEwTargetSlot: SlotId | null = null;
  public selectedGradingBaseSlot: SlotId | null = null;
  public selectedCadTinSlot: SlotId | null = null;

  // 绑定至土方算量与多级放坡的 CAD 矢量实体 ID 与自定义轮廓
  public activeRoiEntityId: string | null = null;
  public activeGradingEntityId: string | null = null;
  public activeTool: EditorToolMode = 'orbit';
  public draftVertices: Array<[number, number, number]> = [];
  public customGradingPolygon: Array<[number, number, number]> = [];

  constructor(bridge: IGeoKernelBridge, viewport: GeoViewport3D) {
    this.bridge = bridge;
    this.viewport = viewport;
  }

  /**
   * 更新底部状态栏提示文本
   */
  public setStatus(msg: string): void {
    const el = document.getElementById('hud-status-msg');
    if (el) {
      el.textContent = msg;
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

    // 1. 始终向浏览器/WebView 开发者控制台输出完整错误报告
    console.error(fullReport);

    // 2. 通过前端日志器上报（Debug 模式下自动转发）；若处于 Release 模式则直连 Tauri 后端落盘与打终端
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

    // 3. 向底部状态栏呈现简洁清晰的中文错误提示
    this.setStatus(`${actionSummary}: ${shortMsg}`);
  }

  /**
   * 按槽位号查找已导入期数记录
   */
  public findPeriodBySlot(slot: SlotId | null): PeriodRecord | undefined {
    if (slot === null) return undefined;
    return this.periods.find((p) => p.slot === slot);
  }

  /**
   * 重新汇总全部已导入期数的联合局部包围盒、高程色带范围与大地等高线基准 RTC_Z
   */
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
   * 同步刷新界面中全部 7 个期数下拉选择框，确保增删/重命名期数后全界面实时联动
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

