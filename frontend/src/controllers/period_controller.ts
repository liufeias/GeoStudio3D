/**
 * @file period_controller.ts
 * @brief 多期测绘数据生命周期（.dat / .sjw 导入导出）、分块 TIN 构网、拓扑修编与三维深化交互工具控制器 (v3.3.0)
 *
 * 企业级核心能力与容错设计：
 *   1. 【多期测绘数据全量统一管理】：
 *      - 支持单选/批量多选导入 `.dat` 点云与 `.sjw` 三角网，自动按导入顺序锁定或复用全局统一主 RTC 原点，
 *        确保任意多期曲面、CAD 红线与放坡模型在亚毫米精度下无缝叠加；
 *      - 支持从 `.geoproj` 工程存档无损按原视觉样式恢复期数，支持对任意期数或派生放坡面导出标准 `.sjw`。
 *   2. 【交互式三角网拓扑修编与统一 Undo/Redo】：
 *      - 覆盖对角线翻转、修改顶点高程、插入新测点、删除顶点、直接画特征线、多边形边界裁剪、
 *        手动绘制放坡轮廓以及第三阶段实时剖面拉线 (`profile-line`)；
 *   3. 【第四阶段三维深化分析交互路由】：
 *      - `water-drop`   ：落水点连续追踪模式 — 左键点击地形任意处实时沿最陡下坡追踪 RK2 连续径流轨迹
 *        （可连续多点投放对比排水路径），右键短按或按 `Esc` 退出；
 *      - `measure-dist` ：三维空间精密测距模式 — 左键连续拾取测点，每新增一节点即时刷新总水平距、
 *        总空间斜距、净高差与工程坡比 `1:m`，右键短按锁定最终结果；
 *      - `measure-area` ：三维贴地表面积量测模式 — 左键顺次拾取至少 3 个顶点围合任意凸/凹区域，
 *        右键短按或点击提交按钮调用 C++20 引擎精确积分 3D 贴地斜表面积与地形坡度。
 */

import { ViewportPickEvent } from '../renderer/geo_viewport';
import {
  DatSummary,
  PERIOD_COLOR_PALETTE,
  PeriodRecord,
  SlotId,
  TinSummary,
} from '../types/geo_protocol';
import { SavedPeriodEntry } from '../types/project_schema';
import {
  AppSharedContext,
  EditorToolMode,
  extractShortFileName,
  isSjwFilePath,
  stripFileExtension,
} from './app_state';

export interface PeriodControllerHooks {
  onMasterRtcInitialized: (midGlobalZ: number) => void;
  onCadTinSlotUpdated: (slot: SlotId | null) => void;
  onCancelCadDrawing: () => void;
  onBusinessBindingsChanged: () => void;
  onClearTinSelectionAfterMutation: () => void;
  onCommitProfileLine: (polyline: Array<[number, number, number]>) => void;
  onWaterDropClick: (localPos: [number, number, number]) => void;
  onMeasureDistanceUpdate: (points: Array<[number, number, number]>) => void;
  onCommitMeasureArea: (polygon: Array<[number, number, number]>) => void;
}

const TOOL_HINT_TEXT: Record<EditorToolMode, string> = {
  orbit: '浏览/预选模式：左键点击或拉框预选对象，中键平移，右键拖拽旋转，滚轮缩放。',
  'flip-edge': '对角线翻转模式：左键点击任意公共边附近即可合法翻转相邻两个三角形的对角线。',
  'edit-z': '修改点高程模式：左键点击任意三角网顶点，在弹窗中输入新的大地高程 H (米)。',
  'insert-pt': '插入新测点模式：左键点击三角网表面，输入大地高程后将新点嵌入并局部重构 Delaunay。',
  'delete-pt': '删除顶点模式：左键点击目标顶点即可将其删除并自动修补周围空洞。',
  breakline: '特征线模式：左键沿地形连续点选折线节点，右键短按或点击“完成并嵌入”锁定约束边。',
  'clip-poly': '多边形裁剪模式：左键沿地形顺次点选至少 3 个顶点构成闭合区，右键短按保留内部并裁剪外部。',
  'grading-poly': '放坡轮廓模式：左键沿地形顺次点选至少 3 个顶点构成闭合平台轮廓，右键短按设为设计轮廓。',
  'profile-line': '实时剖面拉线模式：左键在地形上点击至少 2 个点拉出剖面切线，右键短按立即打开 2D 多期剖面对比窗。',
  'water-drop': '落水径流追踪模式：左键点击地形任意点位即时追踪水流路径（可连续多点点击），右键短按或 Esc 退出。',
  'measure-dist': '三维空间测距模式：左键顺次点击地形测点即时读取平距/斜距/高差/坡比，右键短按结束测距。',
  'measure-area': '三维贴地表面积模式：左键顺次点选至少 3 个顶点圈定闭合区，右键短按计算真实 3D 贴地斜表面积。',
};

export class PeriodController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: PeriodControllerHooks;

  constructor(ctx: AppSharedContext, hooks: PeriodControllerHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    document.getElementById('btn-import-periods')?.addEventListener('click', () => {
      void this.handleImportFiles(false);
    });
    document.getElementById('btn-import-sjw')?.addEventListener('click', () => {
      void this.handleImportFiles(true);
    });
    document.getElementById('btn-export-sjw')?.addEventListener('click', () => {
      const activePeriod = this.ctx.findPeriodBySlot(this.ctx.activeEditSlot);
      if (!activePeriod) {
        this.ctx.setStatus('请先导入并选择一个有效测绘期数后再导出 .sjw 三角网');
        return;
      }
      void this.handleExportSlotToSjw(activePeriod.slot, activePeriod.name);
    });
    document.getElementById('btn-clear-periods')?.addEventListener('click', () => {
      if (this.ctx.periods.length === 0) {
        this.ctx.setStatus('当前工程没有已导入的测绘期数');
        return;
      }
      const ok = window.confirm(
        `确定清空当前全部 ${this.ctx.periods.length} 期测绘数据并重置工程坐标原点吗？`
      );
      if (!ok) return;
      void this.clearAllPeriodsSilent().then(() => {
        this.ctx.markProjectDirty();
        this.ctx.setStatus('已清空全部测绘期数数据并重置工程坐标原点');
      });
    });

    document.getElementById('btn-undo')?.addEventListener('click', () => {
      void this.handleUndo();
    });
    document.getElementById('btn-redo')?.addEventListener('click', () => {
      void this.handleRedo();
    });
    document.getElementById('btn-reset-camera')?.addEventListener('click', () => {
      const bounds = this.ctx.recomputeGlobalBounds();
      if (bounds) {
        this.ctx.viewport.focusOnLocalBounds(bounds.min, bounds.max);
        this.ctx.setStatus('已将全部已导入测绘期数整体居中显示');
      } else {
        this.ctx.setStatus('当前工程尚未导入地形数据');
      }
    });

    document.getElementById('sel-edit-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      if (Number.isInteger(val)) {
        this.setActiveEditSlot(val);
      }
    });

    document.getElementById('btn-rebuild-active-tin')?.addEventListener('click', () => {
      if (this.ctx.activeEditSlot === null) {
        this.ctx.setStatus('请先导入并选择一个目标测绘期数');
        return;
      }
      const decInput = document.getElementById('num-tin-decimate') as HTMLInputElement | null;
      const edgeInput = document.getElementById('num-tin-max-edge') as HTMLInputElement | null;
      const decVal = decInput ? Number.parseFloat(decInput.value) : 0.5;
      const maxEdgeVal = edgeInput ? Number.parseFloat(edgeInput.value) : 0.0;
      void this.handleRebuildPeriodTin(
        this.ctx.activeEditSlot,
        Number.isFinite(decVal) && decVal > 0 ? decVal : 0.0,
        Number.isFinite(maxEdgeVal) && maxEdgeVal > 0 ? maxEdgeVal : 0.0
      );
    });

    document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = (btn.dataset.tool ?? 'orbit') as EditorToolMode;
        this.switchTool(tool);
      });
    });

    document.getElementById('btn-commit-poly')?.addEventListener('click', () => {
      void this.commitActiveDraftPolyline();
    });
    document.getElementById('btn-cancel-poly')?.addEventListener('click', () => {
      this.switchTool('orbit');
      this.ctx.setStatus('已取消当前交互草图绘制，返回浏览模式');
    });

    // 全局 Esc 一键退出非浏览模式（含特征线、实时剖面、落水追踪与三维量测）
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.ctx.activeTool !== 'orbit') {
        this.switchTool('orbit');
        this.ctx.setStatus('已退出当前交互工具，返回浏览/预选模式');
      }
    });
  }

  // ============================================================================
  // 一、多期测绘文件导入、工程存档恢复与 SJW 无损导出
  // ============================================================================

  public async handleImportFiles(sjwOnly: boolean): Promise<void> {
    if (this.ctx.isImportBusy) {
      this.ctx.setStatus('正在导入数据中，请等待当前任务完成...');
      return;
    }

    let filePaths: string[] = [];
    try {
      filePaths = sjwOnly
        ? await this.ctx.bridge.pickSjwFilesDialog('选择测绘三角网文件 (.sjw)', true)
        : await this.ctx.bridge.pickDatFilesDialog('选择多期测绘点云 (.dat) 或三角网 (.sjw)', true);
    } catch (err) {
      this.ctx.reportError('IMPORT', '打开测绘数据文件选择对话框失败', err);
      return;
    }

    if (filePaths.length === 0) return;

    this.ctx.isImportBusy = true;
    const decInput = document.getElementById('num-tin-decimate') as HTMLInputElement | null;
    const edgeInput = document.getElementById('num-tin-max-edge') as HTMLInputElement | null;
    const defaultDec =
      decInput && Number.isFinite(Number.parseFloat(decInput.value))
        ? Math.max(0, Number.parseFloat(decInput.value))
        : 0.5;
    const defaultMaxEdge =
      edgeInput && Number.isFinite(Number.parseFloat(edgeInput.value))
        ? Math.max(0, Number.parseFloat(edgeInput.value))
        : 0.0;

    let importedCount = 0;
    try {
      for (let i = 0; i < filePaths.length; ++i) {
        const fp = filePaths[i];
        const shortName = extractShortFileName(fp);
        const seq = this.ctx.nextPeriodDisplaySeq++;
        const colorHex = PERIOD_COLOR_PALETTE[(seq - 1) % PERIOD_COLOR_PALETTE.length];
        const isSjw = isSjwFilePath(fp);

        const entry: SavedPeriodEntry = {
          savedSlot: -1,
          name: `第${seq}期 · ${stripFileExtension(shortName)}`,
          filePath: fp,
          sourceFormat: isSjw ? 'sjw' : 'dat',
          colorHex,
          showPointCloud: !isSjw,
          showTin: true,
          tinOpacity: 1.0,
          decimationStep: defaultDec,
          maxEdgeLength: defaultMaxEdge,
        };

        this.ctx.setStatus(
          `正在导入 [${i + 1}/${filePaths.length}] ${shortName} (${isSjw ? 'SJW 三角网' : 'DAT 点云'})...`
        );
        await this.importSavedPeriodEntry(entry);
        ++importedCount;
      }

      if (importedCount > 0) {
        const bounds = this.ctx.recomputeGlobalBounds();
        if (bounds) {
          this.ctx.viewport.focusOnLocalBounds(bounds.min, bounds.max);
        }
        this.ctx.markProjectDirty();
        this.ctx.syncAllPeriodSelectors();
        this.ctx.notifyExplorerChanged();
        this.ctx.notifyInspectorChanged();
        await this.refreshUndoRedoButtons();
        this.ctx.setStatus(
          `已成功导入 ${importedCount} 期测绘数据（当前工程共 ${this.ctx.periods.length} 期，已统一对齐主 RTC 坐标系）`
        );
      }
    } catch (err) {
      this.ctx.reportError('IMPORT', '批量导入测绘数据失败', err, {
        totalSelected: filePaths.length,
        importedCount,
      });
    } finally {
      this.ctx.isImportBusy = false;
    }
  }

  public async importSavedPeriodEntry(entry: SavedPeriodEntry): Promise<SlotId> {
    const slot = await this.ctx.bridge.createPeriodSlot();
    const shortName = extractShortFileName(entry.filePath);
    const isSjw = entry.sourceFormat === 'sjw' || isSjwFilePath(entry.filePath);

    try {
      let datSummary: DatSummary;
      let tinSummary: TinSummary;

      if (isSjw) {
        const sjwSum = await this.ctx.bridge.loadSjwFile(slot, entry.filePath, 128.0);
        datSummary = {
          fileBytes: sjwSum.fileBytes,
          totalLinesScanned: sjwSum.rawTrianglesRead,
          validPoints: sjwSum.uniqueVertices,
          skippedLines: 0,
          malformedLines: sjwSum.skippedDegenerateTriangles,
          filteredOutliers: 0,
          elapsedSeconds: sjwSum.elapsedSeconds,
          throughputMptsPerSec: 0,
          rtcOrigin: sjwSum.rtcOrigin,
          globalMin: sjwSum.globalMin,
          globalMax: sjwSum.globalMax,
          localMin: sjwSum.localMin,
          localMax: sjwSum.localMax,
        };
        tinSummary = {
          inputPoints: sjwSum.uniqueVertices,
          deduplicatedPoints: sjwSum.uniqueVertices,
          decimatedPoints: sjwSum.uniqueVertices,
          tinVertices: sjwSum.uniqueVertices,
          tinTriangles: sjwSum.validTriangles,
          totalTiles: sjwSum.totalTiles,
          elapsedSeconds: sjwSum.elapsedSeconds,
        };
      } else {
        datSummary = await this.ctx.bridge.loadDatFile(slot, entry.filePath, 0);
        tinSummary = await this.ctx.bridge.buildTin(
          slot,
          entry.decimationStep,
          128.0,
          entry.maxEdgeLength
        );
      }

      let octreeSummary = null;
      try {
        octreeSummary = await this.ctx.bridge.buildOctree(slot);
      } catch (octErr) {
        this.ctx.reportError('OCTREE', `期数 [${entry.name}] 八叉树构建降级跳过`, octErr, {
          slot,
        });
      }

      const wasFirstPeriod = this.ctx.masterRtcOrigin === null;
      if (wasFirstPeriod) {
        this.ctx.masterRtcOrigin = [...datSummary.rtcOrigin];
        this.updateRtcHudDisplay();
        const midGlobalZ = 0.5 * (datSummary.globalMin[2] + datSummary.globalMax[2]);
        this.hooks.onMasterRtcInitialized(midGlobalZ);
      }

      const periodIndex = this.ctx.periods.length + 1;
      const zBias = (periodIndex - 1) * 0.005;
      const { octree, tin } = this.ctx.viewport.registerPeriodLayer(
        slot,
        entry.colorHex,
        entry.tinOpacity,
        zBias
      );

      if (octreeSummary) {
        octree.markOctreeReady(octreeSummary.totalPoints);
      }
      octree.setVisible(entry.showPointCloud);
      await tin.syncDirtyTiles();
      tin.setVisible(entry.showTin);

      const record: PeriodRecord = {
        slot,
        periodIndex,
        name: entry.name,
        filePath: entry.filePath,
        fileName: shortName,
        sourceFormat: isSjw ? 'sjw' : 'dat',
        colorHex: entry.colorHex,
        showPointCloud: entry.showPointCloud,
        showTin: entry.showTin,
        tinOpacity: entry.tinOpacity,
        decimationStep: entry.decimationStep,
        maxEdgeLength: entry.maxEdgeLength,
        datSummary,
        octreeSummary,
        tinSummary,
      };
      this.ctx.periods.push(record);
      this.ctx.nextPeriodDisplaySeq = Math.max(
        this.ctx.nextPeriodDisplaySeq,
        this.ctx.periods.length + 1
      );

      if (this.ctx.activeEditSlot === null) {
        this.ctx.activeEditSlot = slot;
        this.ctx.viewport.setActiveInteractionSlot(slot);
      }
      if (this.ctx.selectedCadTinSlot === null) {
        this.ctx.selectedCadTinSlot = slot;
        this.hooks.onCadTinSlotUpdated(slot);
      }
      if (this.ctx.selectedEwBaseSlot === null) {
        this.ctx.selectedEwBaseSlot = slot;
      } else if (
        this.ctx.selectedEwTargetSlot === null ||
        this.ctx.selectedEwTargetSlot === this.ctx.selectedEwBaseSlot
      ) {
        this.ctx.selectedEwTargetSlot = slot;
      }
      if (this.ctx.selectedGradingBaseSlot === null) {
        this.ctx.selectedGradingBaseSlot = slot;
      }

      this.ctx.recomputeGlobalBounds();
      this.ctx.viewport.rebalancePointBudgets();
      return slot;
    } catch (err) {
      try {
        await this.ctx.bridge.removePeriodSlot(slot);
      } catch {
        // 忽略回滚清理次生异常
      }
      throw err;
    }
  }

  public async handleExportSlotToSjw(slot: SlotId, label: string): Promise<void> {
    const safeName = `${label.replace(/[\\/:*?"<>|]+/g, '_')}.sjw`;
    const savePath = await this.ctx.bridge.pickSaveSjwFileDialog(
      `无损导出 [${label}] 为测绘三角网 (.sjw)`,
      safeName
    );
    if (!savePath) return;

    try {
      this.ctx.setStatus(`正在无损导出 [${label}] 至 ${extractShortFileName(savePath)}...`);
      const sum = await this.ctx.bridge.exportSjwFile(slot, savePath);
      this.ctx.setStatus(
        `已成功导出 SJW: ${extractShortFileName(savePath)} (${sum.exportedTriangles.toLocaleString()} 面, ${(sum.bytesWritten / 1024).toFixed(1)} KB, 耗时 ${(sum.elapsedSeconds * 1000).toFixed(1)} ms)`
      );
    } catch (err) {
      this.ctx.reportError('SJW', `导出 [${label}] 为 .sjw 失败`, err, { slot, savePath });
    }
  }

  // ============================================================================
  // 二、期数属性更新、重建三角网、移除单期与清场
  // ============================================================================

  public setActiveEditSlot(slot: SlotId): void {
    const target = this.ctx.findPeriodBySlot(slot);
    if (!target) return;
    this.ctx.activeEditSlot = slot;
    this.ctx.viewport.setActiveInteractionSlot(slot);
    this.ctx.syncAllPeriodSelectors();
    this.ctx.notifyExplorerChanged();
    if (this.ctx.inspectorTarget.kind === 'period') {
      this.ctx.notifyInspectorChanged();
    }
    void this.refreshUndoRedoButtons();
    this.ctx.setStatus(`当前活动拾取与拓扑编辑目标已切换为: ${target.name}`);
  }

  public renamePeriod(slot: SlotId, newName: string): void {
    const p = this.ctx.findPeriodBySlot(slot);
    if (!p || !newName.trim()) return;
    p.name = newName.trim();
    this.ctx.markProjectDirty();
    this.ctx.syncAllPeriodSelectors();
    this.ctx.notifyExplorerChanged();
  }

  public changePeriodColor(slot: SlotId, colorHex: string): void {
    const p = this.ctx.findPeriodBySlot(slot);
    if (!p) return;
    p.colorHex = colorHex;
    this.ctx.viewport.getOctreeManager(slot)?.setTintColor(colorHex);
    this.ctx.viewport.getTinManager(slot)?.setTintColor(colorHex);
    this.ctx.markProjectDirty();
    this.ctx.notifyExplorerChanged();
  }

  public async handleRebuildPeriodTin(
    slot: SlotId,
    decimationStep: number,
    maxEdgeLength: number
  ): Promise<void> {
    const p = this.ctx.findPeriodBySlot(slot);
    if (!p) return;

    try {
      this.ctx.setStatus(
        `正在重新构建 [${p.name}] 三角网 (抽稀=${decimationStep}m, 长边裁剪=${maxEdgeLength}m)...`
      );
      const tinSum = await this.ctx.bridge.buildTin(slot, decimationStep, 128.0, maxEdgeLength);
      p.decimationStep = decimationStep;
      p.maxEdgeLength = maxEdgeLength;
      p.tinSummary = tinSum;

      await this.refreshSlotTinAfterFullRebuild(slot);
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
      this.ctx.notifyInspectorChanged();
      this.ctx.setStatus(
        `[${p.name}] 三角网重构完成 (${tinSum.tinTriangles.toLocaleString()} 面, 耗时 ${(tinSum.elapsedSeconds * 1000).toFixed(1)} ms)`
      );
    } catch (err) {
      this.ctx.reportError('TIN', `重构 [${p.name}] 三角网失败`, err, {
        slot,
        decimationStep,
        maxEdgeLength,
      });
    }
  }

  public async refreshSlotTinAfterFullRebuild(slot: SlotId): Promise<void> {
    const tinMgr = this.ctx.viewport.getTinManager(slot);
    if (tinMgr) {
      tinMgr.clearAll();
      await tinMgr.syncDirtyTiles();
    }
    const p = this.ctx.findPeriodBySlot(slot);
    if (p && tinMgr && p.tinSummary) {
      p.tinSummary.tinTriangles = tinMgr.getTotalTriangleCount();
    }
    this.hooks.onClearTinSelectionAfterMutation();
    await this.refreshUndoRedoButtons();
    this.ctx.notifyExplorerChanged();
  }

  public async handleRemovePeriod(slot: SlotId): Promise<void> {
    const idx = this.ctx.periods.findIndex((p) => p.slot === slot);
    if (idx < 0) return;
    const removed = this.ctx.periods[idx];

    try {
      await this.ctx.bridge.removePeriodSlot(slot);
      this.ctx.viewport.removePeriodLayer(slot);
      this.ctx.periods.splice(idx, 1);

      const fallbackSlot = this.ctx.periods.length > 0 ? this.ctx.periods[0].slot : null;
      if (this.ctx.activeEditSlot === slot) {
        this.ctx.activeEditSlot = fallbackSlot;
        this.ctx.viewport.setActiveInteractionSlot(fallbackSlot);
      }
      if (this.ctx.selectedCadTinSlot === slot) {
        this.ctx.selectedCadTinSlot = fallbackSlot;
        this.hooks.onCadTinSlotUpdated(fallbackSlot);
      }
      if (this.ctx.selectedEwBaseSlot === slot) this.ctx.selectedEwBaseSlot = fallbackSlot;
      if (this.ctx.selectedEwTargetSlot === slot) {
        this.ctx.selectedEwTargetSlot =
          this.ctx.periods.length > 1 ? this.ctx.periods[1].slot : fallbackSlot;
      }
      if (this.ctx.selectedGradingBaseSlot === slot) {
        this.ctx.selectedGradingBaseSlot = fallbackSlot;
      }

      if (this.ctx.periods.length === 0) {
        this.ctx.masterRtcOrigin = null;
        this.ctx.hasGradingDesignMesh = false;
        this.ctx.hasGradingMergedMesh = false;
        this.ctx.clearEarthworkAnalysisCaches();
        this.updateRtcHudDisplay();
      }

      this.ctx.recomputeGlobalBounds();
      this.ctx.syncAllPeriodSelectors();
      this.ctx.markProjectDirty();
      if (this.ctx.inspectorTarget.kind === 'period' && this.ctx.inspectorTarget.slot === slot) {
        this.ctx.setInspectorTarget({ kind: 'overview' });
      } else {
        this.ctx.notifyExplorerChanged();
        this.ctx.notifyInspectorChanged();
      }
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus(`已移除测绘期数: ${removed.name}`);
    } catch (err) {
      this.ctx.reportError('PERIOD', `移除期数 [${removed.name}] 失败`, err, { slot });
    }
  }

  public async clearAllPeriodsSilent(): Promise<void> {
    await this.ctx.bridge.clearAllPeriods();
    this.ctx.viewport.clearAllUserPeriodLayers();
    this.ctx.periods.length = 0;
    this.ctx.nextPeriodDisplaySeq = 1;
    this.ctx.masterRtcOrigin = null;
    this.ctx.hasGradingDesignMesh = false;
    this.ctx.hasGradingMergedMesh = false;
    this.ctx.activeEditSlot = null;
    this.ctx.selectedEwBaseSlot = null;
    this.ctx.selectedEwTargetSlot = null;
    this.ctx.selectedGradingBaseSlot = null;
    this.ctx.selectedCadTinSlot = null;
    this.ctx.selectedHmBaseSlot = null;
    this.ctx.selectedHmTargetSlot = null;
    this.ctx.selectedDxfBaseSlot = null;
    this.ctx.selectedStrataBaseSlot = null;
    this.ctx.selectedStrataTargetSlot = null;
    this.ctx.selectedHydroSlot = null;
    this.ctx.selectedMeasureSlot = null;
    this.hooks.onCadTinSlotUpdated(null);
    this.switchTool('orbit');
    this.ctx.recomputeGlobalBounds();
    this.updateRtcHudDisplay();
    this.ctx.syncAllPeriodSelectors();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
    await this.refreshUndoRedoButtons();
  }

  public updateRtcHudDisplay(): void {
    const el = document.getElementById('hud-rtc-origin');
    if (!el) return;
    if (!this.ctx.masterRtcOrigin) {
      el.textContent = '未加载';
      return;
    }
    const [rx, ry, rz] = this.ctx.masterRtcOrigin;
    el.textContent = `E=${rx.toFixed(1)}, N=${ry.toFixed(1)}, H=${rz.toFixed(1)}`;
  }

  // ============================================================================
  // 三、交互式地形修编、实时剖面拉线、落水追踪与三维精密量测路由
  // ============================================================================

  public switchTool(tool: EditorToolMode): void {
    if (tool !== 'orbit') {
      this.hooks.onCancelCadDrawing();
    }
    this.ctx.activeTool = tool;
    this.ctx.draftVertices = [];
    this.ctx.viewport.updateDraftPolyline([], false);

    // 仅在浏览/预选模式下启用空闲 Pickfirst 框选，防止与其他交互点击冲突
    this.ctx.viewport.setIdlePickfirstBoxEnabled(tool === 'orbit');

    document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tool === tool);
    });

    const hintEl = document.getElementById('lbl-tool-hint');
    if (hintEl) {
      hintEl.textContent = TOOL_HINT_TEXT[tool];
    }

    const isDraftTool =
      tool === 'breakline' ||
      tool === 'clip-poly' ||
      tool === 'grading-poly' ||
      tool === 'profile-line' ||
      tool === 'measure-dist' ||
      tool === 'measure-area';

    const actionsEl = document.getElementById('poly-edit-actions');
    if (actionsEl) {
      actionsEl.style.display = isDraftTool ? 'flex' : 'none';
    }
    const commitBtn = document.getElementById('btn-commit-poly');
    if (commitBtn) {
      if (tool === 'profile-line') commitBtn.textContent = '完成并打开 2D 剖面';
      else if (tool === 'measure-dist') commitBtn.textContent = '结束三维测距';
      else if (tool === 'measure-area') commitBtn.textContent = '计算 3D 贴地表面积';
      else if (tool === 'grading-poly') commitBtn.textContent = '设为放坡轮廓';
      else if (tool === 'clip-poly') commitBtn.textContent = '执行多边形裁剪';
      else commitBtn.textContent = '完成并嵌入特征线';
    }

    if (tool !== 'orbit') {
      this.ctx.setStatus(TOOL_HINT_TEXT[tool]);
    }
  }

  public async handleTerrainPickAction(ev: ViewportPickEvent): Promise<void> {
    const tool = this.ctx.activeTool;
    if (tool === 'orbit') return;

    // 1. 第四阶段：点击落水点实时追踪 RK2 连续径流路径（支持连续多点投放）
    if (tool === 'water-drop') {
      if (ev.button === 2) {
        this.switchTool('orbit');
        this.ctx.setStatus('已退出落水径流追踪模式（历史径流线保留在 3D 视口中）');
        return;
      }
      if (ev.button !== 0) return;
      if (!ev.hit.hit) {
        this.ctx.setStatus('请点击地形三角网有效表面以放置落水起始点');
        return;
      }
      this.hooks.onWaterDropClick([...ev.hit.hitLocalPos]);
      return;
    }

    // 2. 折线/多边形草图类工具（特征线 / 裁剪 / 放坡轮廓 / 实时剖面 / 三维测距 / 贴地表面积）
    if (
      tool === 'breakline' ||
      tool === 'clip-poly' ||
      tool === 'grading-poly' ||
      tool === 'profile-line' ||
      tool === 'measure-dist' ||
      tool === 'measure-area'
    ) {
      if (ev.button === 2) {
        await this.commitActiveDraftPolyline();
        return;
      }
      if (ev.button !== 0) return;
      if (!ev.hit.hit) {
        this.ctx.setStatus('请点击地形三角网有效表面以采集节点坐标');
        return;
      }
      this.ctx.draftVertices.push([...ev.hit.hitLocalPos]);
      const closeLoop =
        tool === 'clip-poly' || tool === 'grading-poly' || tool === 'measure-area';
      this.ctx.viewport.updateDraftPolyline(this.ctx.draftVertices, closeLoop);

      const n = this.ctx.draftVertices.length;
      if (tool === 'measure-dist') {
        if (n >= 2) {
          this.hooks.onMeasureDistanceUpdate(
            this.ctx.draftVertices.map((p) => [p[0], p[1], p[2]])
          );
        } else {
          this.ctx.viewport.updateMeasurementOverlay(this.ctx.draftVertices, false);
          this.ctx.setStatus('已确定测距起点 (第 1 点)，请左键点击下一点位即时计算斜距与坡比');
        }
      } else if (tool === 'measure-area') {
        this.ctx.setStatus(
          n >= 3
            ? `已采集面积量测第 ${n} 顶点：继续左键添加顶点，右键短按立即积分计算 3D 贴地斜表面积`
            : `已采集第 ${n} 个面积边界点（至少需 3 点构成闭合区）`
        );
      } else if (tool === 'profile-line') {
        this.ctx.setStatus(
          n >= 2
            ? `已采集剖面切线第 ${n} 点：左键可继续添加折点，右键短按立即采样并打开 2D 多期剖面窗`
            : '已确定剖面切线起点 (第 1 点)，请左键点击终点或下一转折点'
        );
      } else {
        this.ctx.setStatus(`已采集第 ${n} 个轮廓节点，右键短按完成或继续左键点选`);
      }
      return;
    }

    // 3. 单点/单边拓扑编辑工具
    if (ev.button !== 0 || !ev.hit.hit) return;
    const slot = this.ctx.activeEditSlot;
    if (slot === null) {
      this.ctx.setStatus('请先选择一个目标编辑期数');
      return;
    }

    const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0.0;

    try {
      if (tool === 'flip-edge') {
        if (ev.hit.nearestEdgeSlot < 0) {
          this.ctx.setStatus('未命中有效内部边，请点击相邻三角形的公共边附近');
          return;
        }
        await this.ctx.bridge.flipTinEdge(slot, ev.hit.triangleId, ev.hit.nearestEdgeSlot, false);
        await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(`已完成三角形 #${ev.hit.triangleId} 公共边合法翻转`);
      } else if (tool === 'edit-z') {
        const curGlobalH = rtcZ + ev.hit.hitLocalPos[2];
        const raw = window.prompt(
          `修改顶点 #${ev.hit.nearestVertexId} 的大地高程 H (米):`,
          curGlobalH.toFixed(3)
        );
        if (raw === null) return;
        const newH = Number.parseFloat(raw);
        if (!Number.isFinite(newH)) {
          this.ctx.setStatus('高程输入非法，请输入有效数字');
          return;
        }
        await this.ctx.bridge.modifyVertexElevation(slot, ev.hit.nearestVertexId, newH - rtcZ);
        await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(
          `已将顶点 #${ev.hit.nearestVertexId} 大地高程修改为 H = ${newH.toFixed(3)} m`
        );
      } else if (tool === 'insert-pt') {
        const curGlobalH = rtcZ + ev.hit.hitLocalPos[2];
        const raw = window.prompt('插入新测点大地高程 H (米):', curGlobalH.toFixed(3));
        if (raw === null) return;
        const newH = Number.parseFloat(raw);
        if (!Number.isFinite(newH)) {
          this.ctx.setStatus('高程输入非法，请输入有效数字');
          return;
        }
        const vid = await this.ctx.bridge.insertVertex(
          slot,
          [ev.hit.hitLocalPos[0], ev.hit.hitLocalPos[1], newH - rtcZ],
          100
        );
        await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(`已插入新测点 #${vid} (H = ${newH.toFixed(3)} m)`);
      } else if (tool === 'delete-pt') {
        await this.ctx.bridge.deleteVertex(slot, ev.hit.nearestVertexId);
        await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(`已删除顶点 #${ev.hit.nearestVertexId} 并局部修补三角网`);
      }
    } catch (err) {
      this.ctx.reportError('EDIT', `三角网交互编辑 (${tool}) 执行失败`, err, {
        slot,
        hit: ev.hit,
      });
    }
  }

  private async commitActiveDraftPolyline(): Promise<void> {
    const tool = this.ctx.activeTool;
    const pts = this.ctx.draftVertices.map<[number, number, number]>((p) => [p[0], p[1], p[2]]);

    if (tool === 'measure-dist') {
      this.switchTool('orbit');
      if (pts.length >= 2) {
        this.hooks.onMeasureDistanceUpdate(pts);
      } else {
        this.ctx.setStatus('测距节点不足 2 个，已取消');
      }
      return;
    }

    if (tool === 'measure-area') {
      this.switchTool('orbit');
      if (pts.length < 3) {
        this.ctx.setStatus('贴地表面积量测闭合多边形至少需要 3 个顶点，已取消');
        return;
      }
      this.hooks.onCommitMeasureArea(pts);
      return;
    }

    if (tool === 'profile-line') {
      this.switchTool('orbit');
      if (pts.length < 2) {
        this.ctx.setStatus('剖面切线至少需要 2 个点，已取消本次剖切');
        return;
      }
      this.hooks.onCommitProfileLine(pts);
      return;
    }

    if (tool === 'grading-poly') {
      this.switchTool('orbit');
      if (pts.length < 3) {
        this.ctx.setStatus('放坡基准轮廓至少需要 3 个顶点，已取消');
        return;
      }
      this.ctx.activeGradingEntityId = null;
      this.ctx.customGradingPolygon = pts;
      this.ctx.viewport.updateGradingOverlayLines(pts, []);
      this.hooks.onBusinessBindingsChanged();
      this.ctx.markProjectDirty();
      this.ctx.setStatus(`已设定自定义 ${pts.length} 边形放坡设计轮廓`);
      return;
    }

    const slot = this.ctx.activeEditSlot;
    if (slot === null) {
      this.switchTool('orbit');
      this.ctx.setStatus('当前无目标编辑期数，无法提交操作');
      return;
    }

    try {
      if (tool === 'breakline') {
        if (pts.length < 2) {
          this.ctx.setStatus('特征线至少需要 2 个顶点');
          return;
        }
        await this.ctx.bridge.insertBreakline(slot, pts, 201, false);
        await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(`已成功嵌入 ${pts.length} 节点强制特征线`);
      } else if (tool === 'clip-poly') {
        if (pts.length < 3) {
          this.ctx.setStatus('裁剪多边形至少需要 3 个顶点');
          return;
        }
        await this.ctx.bridge.clipByPolygon(slot, pts, true);
        await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(`已按 ${pts.length} 边形完成三角网边界裁剪`);
      }
    } catch (err) {
      this.ctx.reportError('EDIT', `提交折线/多边形编辑 (${tool}) 失败`, err, {
        slot,
        pointCount: pts.length,
      });
    } finally {
      this.switchTool('orbit');
    }
  }

  // ============================================================================
  // 四、统一 Undo / Redo 历史栈控制
  // ============================================================================

  public async handleUndo(): Promise<void> {
    const slot = this.ctx.activeEditSlot;
    if (slot === null) return;
    try {
      await this.ctx.bridge.undoTin(slot);
      await this.refreshSlotTinAfterFullRebuild(slot);
      this.ctx.markProjectDirty();
      this.ctx.setStatus('已撤销上一步三角网修编/删面操作');
    } catch (err) {
      this.ctx.reportError('HISTORY', '撤销三角网操作失败', err, { slot });
    }
  }

  public async handleRedo(): Promise<void> {
    const slot = this.ctx.activeEditSlot;
    if (slot === null) return;
    try {
      await this.ctx.bridge.redoTin(slot);
      await this.refreshSlotTinAfterFullRebuild(slot);
      this.ctx.markProjectDirty();
      this.ctx.setStatus('已重做三角网修编/删面操作');
    } catch (err) {
      this.ctx.reportError('HISTORY', '重做三角网操作失败', err, { slot });
    }
  }

  public async refreshUndoRedoButtons(): Promise<void> {
    const undoBtn = document.getElementById('btn-undo') as HTMLButtonElement | null;
    const redoBtn = document.getElementById('btn-redo') as HTMLButtonElement | null;
    const slot = this.ctx.activeEditSlot;
    if (slot === null) {
      if (undoBtn) undoBtn.disabled = true;
      if (redoBtn) redoBtn.disabled = true;
      return;
    }
    try {
      const st = await this.ctx.bridge.getHistoryState(slot);
      if (undoBtn) undoBtn.disabled = !st.canUndo;
      if (redoBtn) redoBtn.disabled = !st.canRedo;
    } catch {
      if (undoBtn) undoBtn.disabled = true;
      if (redoBtn) redoBtn.disabled = true;
    }
  }
}

