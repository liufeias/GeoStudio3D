/**
 * @file period_controller.ts
 * @brief 多期测绘点云与 SJW 三角网生命周期管理、拓扑修编及工程还原控制器 (v3.0.0)
 *
 * 新版四区架构职责边界（彻底告别旧版杂乱面板）：
 *   1. 不再负责视图显示开关（已抽离至视口悬浮条与 `InspectorController`），也不再渲染重复的期数卡片
 *      （统一由左侧唯一真相 `ProjectExplorerController` 与右侧 `InspectorController` 呈现）；
 *   2. 专注核心测绘数据与拓扑业务：
 *      - `.dat` 亿级点云与 `.sjw` 三角网批量混合导入、无损导出 `.sjw`；
 *      - `.geoproj` 工程还原单期数据 (`importSavedPeriodEntry`) 与静默清场 (`clearAllPeriodsSilent`)；
 *      - 7 大三角网交互拓扑修编工具（自动协调视口 Pickfirst 框选开关，彻底消除左键模态打架）；
 *      - 统一增量撤销/重做 (Undo/Redo) 与删面后显存零残影重建。
 */

import { frontendLogger } from '../bridge/kernel_bridge';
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
}

export class PeriodController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: PeriodControllerHooks;

  constructor(ctx: AppSharedContext, hooks: PeriodControllerHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    // 顶部 Ribbon【工程与数据】数据导入导出按钮
    document.getElementById('btn-import-periods')?.addEventListener('click', () => {
      void this.handleImportFiles(false);
    });
    document.getElementById('btn-import-sjw')?.addEventListener('click', () => {
      void this.handleImportFiles(true);
    });
    document.getElementById('btn-export-sjw')?.addEventListener('click', () => {
      if (this.ctx.activeEditSlot !== null) {
        const p = this.ctx.findPeriodBySlot(this.ctx.activeEditSlot);
        void this.handleExportSlotToSjw(
          this.ctx.activeEditSlot,
          p ? p.name : `期数_${this.ctx.activeEditSlot}`
        );
      } else {
        this.ctx.setStatus('请先导入至少一期三角网数据后再导出 .sjw');
      }
    });
    document.getElementById('btn-clear-periods')?.addEventListener('click', () => {
      void this.handleClearAllPeriodsWithConfirm();
    });

    // 通用撤销、重做与全图居中按钮
    document.getElementById('btn-undo')?.addEventListener('click', () => void this.handleUndo());
    document.getElementById('btn-redo')?.addEventListener('click', () => void this.handleRedo());
    document.getElementById('btn-reset-camera')?.addEventListener('click', () => {
      const bounds = this.ctx.recomputeGlobalBounds();
      if (bounds) {
        this.ctx.viewport.focusOnLocalBounds(bounds.min, bounds.max);
      }
    });

    // Ribbon【地形曲面】与右侧拓扑修编任务面板控件
    document.getElementById('btn-rebuild-active-tin')?.addEventListener('click', () => {
      if (this.ctx.activeEditSlot !== null) {
        void this.handleRebuildPeriodTin(this.ctx.activeEditSlot);
      } else {
        this.ctx.setStatus('请先导入至少一期土方数据后再重建三角网');
      }
    });

    document.getElementById('sel-edit-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      if (Number.isInteger(val)) {
        this.setActiveEditSlot(val);
      }
    });

    document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = (btn.dataset.tool ?? 'orbit') as EditorToolMode;
        this.hooks.onCancelCadDrawing();
        this.switchTool(tool);
        if (tool !== 'orbit' && tool !== 'grading-poly') {
          this.ctx.setInspectorTarget({ kind: 'tin_edit_task' });
        }
      });
    });

    document.getElementById('btn-commit-poly')?.addEventListener('click', () => {
      void this.commitActivePolylineTool();
    });
    document.getElementById('btn-cancel-poly')?.addEventListener('click', () => {
      this.ctx.draftVertices = [];
      this.ctx.viewport.updateDraftPolyline([], false);
      this.switchTool('orbit');
    });
  }

  public switchTool(tool: EditorToolMode): void {
    this.ctx.activeTool = tool;
    this.ctx.draftVertices = [];
    this.ctx.viewport.updateDraftPolyline([], false);

    // 仅在普通浏览态允许左键 Pickfirst 框选，进入翻转边/改高程等拓扑工具时自动关闭框选防止左键冲突
    this.ctx.viewport.setIdlePickfirstBoxEnabled(tool === 'orbit');

    document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tool === tool);
    });

    const polyBar = document.getElementById('poly-edit-actions');
    const isPolyTool =
      tool === 'breakline' || tool === 'clip-poly' || tool === 'grading-poly';
    if (polyBar) {
      polyBar.style.display = isPolyTool ? 'flex' : 'none';
    }

    const hintMap: Record<EditorToolMode, string> = {
      orbit: '浏览/预选模式：左键点击或拉框预选对象，中键平移，右键拖拽旋转，滚轮缩放。',
      'flip-edge': '对角线翻转：左键点击任意三角网边附近，自动检查凸性并翻转共享对角线。',
      'edit-z': '修改点高程：左键点击任意三角网顶点，输入新的大地高程 H 并刷新局部法线。',
      'insert-pt': '插入新测点：左键点击三角形内部，输入高程自动剖分并恢复局部 Delaunay 性质。',
      'delete-pt': '删除顶点：左键点击待删顶点，自动提取星形空腔并局部重剖分三角网。',
      breakline: '直接画特征线：依次左键点击节点，点击“完成并嵌入”或右键短按锁定约束边。',
      'clip-poly': '直接画裁剪边界：依次左键点击外边界顶点，完成后自动平滑裁剪外部三角形。',
      'grading-poly': '框选放坡轮廓：依次左键点击轮廓角点，完成后点击“生成放坡与算量”。',
    };
    const hintEl = document.getElementById('lbl-tool-hint');
    if (hintEl) hintEl.textContent = hintMap[tool];
  }

  public setActiveEditSlot(slot: SlotId | null): void {
    this.ctx.activeEditSlot = slot;
    this.ctx.viewport.setActiveInteractionSlot(slot);
    this.ctx.syncAllPeriodSelectors();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
    void this.refreshUndoRedoButtons();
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
    this.ctx.viewport.getTinManager(slot)?.setTintColor(colorHex);
    this.ctx.viewport.getOctreeManager(slot)?.setTintColor(colorHex);
    this.ctx.markProjectDirty();
    this.ctx.notifyExplorerChanged();
  }

  public async refreshSlotTinAfterFullRebuild(slot: SlotId): Promise<void> {
    const tinMgr = this.ctx.viewport.getTinManager(slot);
    if (tinMgr) {
      tinMgr.clearAll();
      await tinMgr.syncDirtyTiles();
    }
    const period = this.ctx.findPeriodBySlot(slot);
    if (period && tinMgr) {
      const curTris = tinMgr.getTotalTriangleCount();
      if (period.tinSummary) {
        period.tinSummary.tinTriangles = curTris;
      } else {
        period.tinSummary = {
          inputPoints: period.datSummary.validPoints,
          deduplicatedPoints: 0,
          decimatedPoints: 0,
          tinVertices: period.datSummary.validPoints,
          tinTriangles: curTris,
          totalTiles: tinMgr.getLoadedTileCount(),
          elapsedSeconds: 0,
        };
      }
    }
    this.ctx.markProjectDirty();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
    await this.refreshUndoRedoButtons();
  }

  public async handleExportSlotToSjw(slot: SlotId, displayLabel: string): Promise<void> {
    const safeFileName = `${displayLabel.replace(/[\\/:*?"<>|\s·]+/g, '_')}.sjw`;
    const savePath = await this.ctx.bridge.pickSaveSjwFileDialog(
      `导出 [${displayLabel}] 为标准 .sjw 三角网文件`,
      safeFileName
    );
    if (!savePath) return;

    try {
      this.ctx.setStatus(`正在无损导出 [${displayLabel}] 至 ${extractShortFileName(savePath)}...`);
      const res = await this.ctx.bridge.exportSjwFile(slot, savePath);
      this.ctx.setStatus(
        `SJW 导出成功: 共写出 ${res.exportedTriangles.toLocaleString()} 个三角形 (${(res.bytesWritten / 1024).toFixed(1)} KB, ${(res.elapsedSeconds * 1000).toFixed(1)} ms)`
      );
    } catch (err) {
      this.ctx.reportError('SJW_EXPORT', `导出 [${displayLabel}] 为 .sjw 失败`, err, {
        slot,
        savePath,
      });
    }
  }

  public async handleTerrainPickAction(ev: ViewportPickEvent): Promise<void> {
    if (ev.button === 2 && this.ctx.draftVertices.length > 0) {
      await this.commitActivePolylineTool();
      return;
    }
    if (ev.button !== 0 || !ev.hit.hit) return;

    const { hit, slot } = ev;
    const period = this.ctx.findPeriodBySlot(slot);
    const periodLabel = period ? period.name : `槽位 ${slot}`;
    const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0;

    try {
      switch (this.ctx.activeTool) {
        case 'orbit': {
          const globalH = (rtcZ + hit.hitLocalPos[2]).toFixed(3);
          this.ctx.setStatus(
            `[${periodLabel}] 拾取三角形 #${hit.triangleId} | 最近顶点 #${hit.nearestVertexId} | 大地高程 H = ${globalH} m`
          );
          break;
        }
        case 'flip-edge': {
          await this.ctx.bridge.flipTinEdge(slot, hit.triangleId, hit.nearestEdgeSlot, false);
          const updated = (await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles()) ?? 0;
          await this.refreshUndoRedoButtons();
          this.ctx.markProjectDirty();
          this.ctx.setStatus(`[${periodLabel}] 对角线翻转完成，已增量刷新 ${updated} 个脏瓦片`);
          break;
        }
        case 'edit-z': {
          const curGlobalZ = rtcZ + hit.hitLocalPos[2];
          const inputStr = window.prompt(
            `[${periodLabel}] 修改顶点 #${hit.nearestVertexId} 的大地高程 H (当前: ${curGlobalZ.toFixed(3)} m):`,
            curGlobalZ.toFixed(3)
          );
          if (inputStr === null) return;
          const newGlobalZ = Number.parseFloat(inputStr);
          if (!Number.isFinite(newGlobalZ)) {
            this.ctx.setStatus('输入的高程数值非法，已取消修改');
            return;
          }
          await this.ctx.bridge.modifyVertexElevation(slot, hit.nearestVertexId, newGlobalZ - rtcZ);
          await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
          this.ctx.markProjectDirty();
          this.ctx.setStatus(
            `[${periodLabel}] 顶点 #${hit.nearestVertexId} 高程已更新为 ${newGlobalZ.toFixed(3)} m`
          );
          break;
        }
        case 'insert-pt': {
          const defaultGlobalZ = rtcZ + hit.hitLocalPos[2];
          const inputStr = window.prompt(
            `[${periodLabel}] 在局部坐标 (${hit.hitLocalPos[0].toFixed(2)}, ${hit.hitLocalPos[1].toFixed(2)}) 插入新测点，请输入大地高程 H:`,
            defaultGlobalZ.toFixed(3)
          );
          if (inputStr === null) return;
          const newGlobalZ = Number.parseFloat(inputStr);
          if (!Number.isFinite(newGlobalZ)) {
            this.ctx.setStatus('输入的高程数值非法，已取消插点');
            return;
          }
          const newVid = await this.ctx.bridge.insertVertex(
            slot,
            [hit.hitLocalPos[0], hit.hitLocalPos[1], newGlobalZ - rtcZ],
            100
          );
          await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
          this.ctx.markProjectDirty();
          this.ctx.notifyExplorerChanged();
          this.ctx.setStatus(`[${periodLabel}] 已插入新顶点 #${newVid} 并恢复局部 Delaunay 拓扑`);
          break;
        }
        case 'delete-pt': {
          await this.ctx.bridge.deleteVertex(slot, hit.nearestVertexId);
          await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
          this.ctx.markProjectDirty();
          this.ctx.notifyExplorerChanged();
          this.ctx.setStatus(
            `[${periodLabel}] 已删除顶点 #${hit.nearestVertexId} 并完成局部空腔重剖分`
          );
          break;
        }
        case 'breakline':
        case 'clip-poly':
        case 'grading-poly': {
          this.ctx.draftVertices.push([...hit.hitLocalPos]);
          const closeLoop = this.ctx.activeTool !== 'breakline';
          this.ctx.viewport.updateDraftPolyline(this.ctx.draftVertices, closeLoop);
          this.ctx.setStatus(
            `已采集 ${this.ctx.draftVertices.length} 个节点（点击“完成并嵌入”或右键短按结束绘制）`
          );
          break;
        }
      }
    } catch (err) {
      this.ctx.reportError('EDIT', `地形编辑工具 [${this.ctx.activeTool}] 执行失败`, err, {
        slot,
        triangleId: hit.triangleId,
        nearestVertexId: hit.nearestVertexId,
      });
    }
  }

  public async handleUndo(): Promise<void> {
    if (this.ctx.activeEditSlot === null) return;
    const slot = this.ctx.activeEditSlot;
    try {
      await this.ctx.bridge.undoTin(slot);
      const tinMgr = this.ctx.viewport.getTinManager(slot);
      if (tinMgr) {
        const updated = await tinMgr.syncDirtyTiles();
        if (updated === 0) tinMgr.clearAll();
        const period = this.ctx.findPeriodBySlot(slot);
        if (period && period.tinSummary) {
          period.tinSummary.tinTriangles = tinMgr.getTotalTriangleCount();
        }
      }
      this.hooks.onClearTinSelectionAfterMutation();
      this.ctx.notifyExplorerChanged();
      this.ctx.notifyInspectorChanged();
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus('已撤销当前编辑期最近一次三角网修改');
    } catch (err) {
      this.ctx.reportError('HISTORY', '撤销三角网修改失败', err, { slot });
    }
  }

  public async handleRedo(): Promise<void> {
    if (this.ctx.activeEditSlot === null) return;
    const slot = this.ctx.activeEditSlot;
    try {
      await this.ctx.bridge.redoTin(slot);
      const tinMgr = this.ctx.viewport.getTinManager(slot);
      if (tinMgr) {
        const updated = await tinMgr.syncDirtyTiles();
        if (updated === 0) tinMgr.clearAll();
        const period = this.ctx.findPeriodBySlot(slot);
        if (period && period.tinSummary) {
          period.tinSummary.tinTriangles = tinMgr.getTotalTriangleCount();
        }
      }
      this.hooks.onClearTinSelectionAfterMutation();
      this.ctx.notifyExplorerChanged();
      this.ctx.notifyInspectorChanged();
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus('已重做当前编辑期三角网修改');
    } catch (err) {
      this.ctx.reportError('HISTORY', '重做三角网修改失败', err, { slot });
    }
  }

  public async refreshUndoRedoButtons(): Promise<void> {
    const undoBtn = document.getElementById('btn-undo') as HTMLButtonElement | null;
    const redoBtn = document.getElementById('btn-redo') as HTMLButtonElement | null;
    if (this.ctx.activeEditSlot === null) {
      if (undoBtn) undoBtn.disabled = true;
      if (redoBtn) redoBtn.disabled = true;
      return;
    }
    try {
      const state = await this.ctx.bridge.getHistoryState(this.ctx.activeEditSlot);
      if (undoBtn) undoBtn.disabled = !state.canUndo;
      if (redoBtn) redoBtn.disabled = !state.canRedo;
    } catch {
      if (undoBtn) undoBtn.disabled = true;
      if (redoBtn) redoBtn.disabled = true;
    }
  }

  /**
   * 批量导入 `.dat` 点云或 `.sjw` 三角网文件
   */
  public async handleImportFiles(sjwOnlyDialog: boolean): Promise<void> {
    if (this.ctx.isImportBusy) {
      this.ctx.setStatus('当前正在导入数据，请稍候完成...');
      return;
    }

    const filePaths = sjwOnlyDialog
      ? await this.ctx.bridge.pickSjwFilesDialog('选择一个或多个 .sjw 测绘三角网文件', true)
      : await this.ctx.bridge.pickDatFilesDialog(
          '选择一个或多个测绘点云 (.dat) 或三角网 (.sjw) 文件',
          true
        );
    if (filePaths.length === 0) return;

    this.ctx.isImportBusy = true;
    const { decimationStep, maxEdgeLength } = this.readTinBuildParamsFromUi();
    let successCount = 0;
    let lastImportedSlot: SlotId | null = null;
    const hadAnyBefore = this.ctx.periods.length > 0;

    try {
      for (let i = 0; i < filePaths.length; ++i) {
        const filePath = filePaths[i];
        const fileName = extractShortFileName(filePath);
        const isSjw = isSjwFilePath(filePath);
        const periodIdx = this.ctx.nextPeriodDisplaySeq++;
        const defaultName = `第${periodIdx}期 · ${stripFileExtension(fileName)}`;
        const colorHex = PERIOD_COLOR_PALETTE[(periodIdx - 1) % PERIOD_COLOR_PALETTE.length];
        const isFirst = this.ctx.periods.length === 0;

        try {
          const newSlot = await this.importSinglePeriodInternal({
            savedSlot: -1,
            name: defaultName,
            filePath,
            sourceFormat: isSjw ? 'sjw' : 'dat',
            colorHex,
            showPointCloud: !isSjw && isFirst,
            showTin: true,
            tinOpacity: isFirst ? 1.0 : 0.85,
            decimationStep: isSjw ? 0 : decimationStep,
            maxEdgeLength: isSjw ? 0 : maxEdgeLength,
          }, periodIdx, filePaths.length > 1 ? `[${i + 1}/${filePaths.length}] ` : '');

          lastImportedSlot = newSlot;
          ++successCount;
        } catch (err) {
          this.ctx.reportError('IMPORT', `导入文件 ${fileName} 失败`, err, { filePath, isSjw });
        }
      }

      if (successCount > 0) {
        const unionBounds = this.ctx.recomputeGlobalBounds();
        if (!hadAnyBefore && unionBounds) {
          this.ctx.viewport.focusOnLocalBounds(unionBounds.min, unionBounds.max);
        }
        this.ctx.markProjectDirty();
        if (lastImportedSlot !== null) {
          this.ctx.setInspectorTarget({ kind: 'period', slot: lastImportedSlot });
        }
        await this.refreshUndoRedoButtons();
        this.ctx.setStatus(
          `成功导入 ${successCount} 期数据（当前共 ${this.ctx.periods.length} 期，已统一主坐标原点）`
        );
      }
    } finally {
      this.ctx.isImportBusy = false;
    }
  }

  /**
   * 供 `.geoproj` 打开工程调用：严格按工程存档中的名称、配色、透明度与构网参数还原单期数据
   */
  public async importSavedPeriodEntry(entry: SavedPeriodEntry): Promise<SlotId> {
    const periodIdx = this.ctx.nextPeriodDisplaySeq++;
    return this.importSinglePeriodInternal(entry, periodIdx, '');
  }

  private async importSinglePeriodInternal(
    entry: SavedPeriodEntry,
    periodIdx: number,
    progressTag: string
  ): Promise<SlotId> {
    const fileName = extractShortFileName(entry.filePath);
    const isSjw = entry.sourceFormat === 'sjw' || isSjwFilePath(entry.filePath);
    let allocatedSlot: SlotId | null = null;

    try {
      allocatedSlot = await this.ctx.bridge.createPeriodSlot();
      let datSummary: DatSummary;
      let tinSummary: TinSummary;

      if (isSjw) {
        this.ctx.setStatus(`${progressTag}正在无损导入 SJW 三角网 ${entry.name}...`);
        const sjwSum = await this.ctx.bridge.loadSjwFile(allocatedSlot, entry.filePath, 128.0);
        datSummary = {
          fileBytes: sjwSum.fileBytes,
          totalLinesScanned: sjwSum.rawTrianglesRead * 9,
          validPoints: sjwSum.uniqueVertices,
          skippedLines: 0,
          malformedLines: 0,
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
          deduplicatedPoints: 0,
          decimatedPoints: 0,
          tinVertices: sjwSum.uniqueVertices,
          tinTriangles: sjwSum.validTriangles,
          totalTiles: sjwSum.totalTiles,
          elapsedSeconds: sjwSum.elapsedSeconds,
        };
      } else {
        this.ctx.setStatus(`${progressTag}正在多线程解析 ${entry.name} (${fileName})...`);
        datSummary = await this.ctx.bridge.loadDatFile(allocatedSlot, entry.filePath, 0);
        this.ctx.setStatus(`${progressTag}正在构建 ${entry.name} 分块 Delaunay 三角网...`);
        tinSummary = await this.ctx.bridge.buildTin(
          allocatedSlot,
          entry.decimationStep,
          128.0,
          entry.maxEdgeLength
        );
      }

      if (!this.ctx.masterRtcOrigin) {
        this.ctx.masterRtcOrigin = [...datSummary.rtcOrigin];
        const rtcEl = document.getElementById('hud-rtc-origin');
        if (rtcEl) {
          rtcEl.textContent = `E=${datSummary.rtcOrigin[0].toFixed(0)}, N=${datSummary.rtcOrigin[1].toFixed(0)}, H=${datSummary.rtcOrigin[2].toFixed(0)}`;
        }
        const midGlobalZ =
          datSummary.rtcOrigin[2] +
          0.5 * (datSummary.localMin[2] + datSummary.localMax[2]);
        const elevInput = document.getElementById('num-grade-elev') as HTMLInputElement | null;
        if (elevInput) elevInput.value = (midGlobalZ + 8.0).toFixed(1);
        const cadUniformInp = document.getElementById(
          'num-cad-uniform-z'
        ) as HTMLInputElement | null;
        if (cadUniformInp) cadUniformInp.value = midGlobalZ.toFixed(2);
        this.hooks.onMasterRtcInitialized(midGlobalZ);
      }

      const zBias = Math.min(0.018, this.ctx.periods.length * 0.003);
      const { octree, tin } = this.ctx.viewport.registerPeriodLayer(
        allocatedSlot,
        entry.colorHex,
        entry.tinOpacity,
        zBias
      );

      const octreeSummary = await this.ctx.bridge.buildOctree(allocatedSlot);
      octree.clearAll();
      octree.setBuilt(true);
      octree.setVisible(entry.showPointCloud);

      tin.clearAll();
      await tin.syncDirtyTiles();
      tin.setVisible(entry.showTin);

      const record: PeriodRecord = {
        slot: allocatedSlot,
        periodIndex: periodIdx,
        name: entry.name,
        filePath: entry.filePath,
        fileName,
        sourceFormat: isSjw ? 'sjw' : 'dat',
        colorHex: entry.colorHex,
        showPointCloud: entry.showPointCloud,
        showTin: entry.showTin,
        tinOpacity: entry.tinOpacity,
        decimationStep: isSjw ? 0 : entry.decimationStep,
        maxEdgeLength: isSjw ? 0 : entry.maxEdgeLength,
        datSummary,
        octreeSummary,
        tinSummary,
      };
      this.ctx.periods.push(record);

      if (this.ctx.activeEditSlot === null) {
        this.ctx.activeEditSlot = allocatedSlot;
        this.ctx.viewport.setActiveInteractionSlot(allocatedSlot);
      }
      if (this.ctx.selectedCadTinSlot === null) {
        this.ctx.selectedCadTinSlot = allocatedSlot;
        this.hooks.onCadTinSlotUpdated(allocatedSlot);
      }
      if (this.ctx.selectedEwBaseSlot === null) {
        this.ctx.selectedEwBaseSlot = allocatedSlot;
      } else if (
        this.ctx.selectedEwTargetSlot === null ||
        this.ctx.selectedEwTargetSlot === this.ctx.selectedEwBaseSlot
      ) {
        this.ctx.selectedEwTargetSlot = allocatedSlot;
      }
      if (this.ctx.selectedGradingBaseSlot === null) {
        this.ctx.selectedGradingBaseSlot = allocatedSlot;
      }

      this.ctx.recomputeGlobalBounds();
      this.ctx.viewport.rebalancePointBudgets();
      this.ctx.syncAllPeriodSelectors();
      this.ctx.notifyExplorerChanged();

      frontendLogger.info(
        'IMPORT',
        () =>
          `期数 ${entry.name} (${isSjw ? 'SJW' : 'DAT'}, slot=${allocatedSlot}) 加载完毕: ${tinSummary.tinTriangles} 面`
      );
      return allocatedSlot;
    } catch (err) {
      if (allocatedSlot !== null) {
        this.ctx.viewport.removePeriodLayer(allocatedSlot);
        await this.ctx.bridge.removePeriodSlot(allocatedSlot).catch(() => undefined);
      }
      throw err;
    }
  }

  public async handleRebuildPeriodTin(
    slot: SlotId,
    overrideDecimation?: number,
    overrideMaxEdge?: number
  ): Promise<void> {
    const period = this.ctx.findPeriodBySlot(slot);
    if (!period) return;

    const uiParams = this.readTinBuildParamsFromUi();
    const decimationStep =
      typeof overrideDecimation === 'number' ? overrideDecimation : uiParams.decimationStep;
    const maxEdgeLength =
      typeof overrideMaxEdge === 'number' ? overrideMaxEdge : uiParams.maxEdgeLength;

    try {
      this.ctx.setStatus(
        `正在按 抽稀=${decimationStep}m / 长边裁剪=${maxEdgeLength}m 重建 [${period.name}] 三角网...`
      );
      const tinSummary = await this.ctx.bridge.buildTin(slot, decimationStep, 128.0, maxEdgeLength);
      period.decimationStep = decimationStep;
      period.maxEdgeLength = maxEdgeLength;
      period.tinSummary = tinSummary;

      const tinMgr = this.ctx.viewport.getTinManager(slot);
      if (tinMgr) {
        tinMgr.clearAll();
        await tinMgr.syncDirtyTiles();
      }

      this.hooks.onClearTinSelectionAfterMutation();
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
      this.ctx.notifyInspectorChanged();
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus(
        `[${period.name}] 三角网重建完成: ${tinSummary.tinVertices.toLocaleString()} 顶点, ${tinSummary.tinTriangles.toLocaleString()} 三角形`
      );
    } catch (err) {
      this.ctx.reportError('TIN', `重建 [${period.name}] 三角网失败`, err, {
        slot,
        decimationStep,
        maxEdgeLength,
      });
    }
  }

  public async handleRemovePeriod(slot: SlotId): Promise<void> {
    const idx = this.ctx.periods.findIndex((p) => p.slot === slot);
    if (idx < 0) return;

    const removed = this.ctx.periods[idx];
    try {
      await this.ctx.bridge.removePeriodSlot(slot);
      this.ctx.viewport.removePeriodLayer(slot);
      this.ctx.periods.splice(idx, 1);

      if (this.ctx.periods.length === 0) {
        this.resetEmptyPeriodContext();
      } else {
        if (this.ctx.activeEditSlot === slot) {
          this.ctx.activeEditSlot = this.ctx.periods[0].slot;
          this.ctx.viewport.setActiveInteractionSlot(this.ctx.activeEditSlot);
        }
        if (this.ctx.selectedCadTinSlot === slot) {
          this.ctx.selectedCadTinSlot = this.ctx.periods[0].slot;
          this.hooks.onCadTinSlotUpdated(this.ctx.selectedCadTinSlot);
        }
        if (this.ctx.selectedEwBaseSlot === slot) {
          this.ctx.selectedEwBaseSlot = this.ctx.periods[0].slot;
        }
        if (this.ctx.selectedEwTargetSlot === slot) {
          this.ctx.selectedEwTargetSlot =
            this.ctx.periods.length > 1 ? this.ctx.periods[1].slot : this.ctx.periods[0].slot;
        }
        if (this.ctx.selectedGradingBaseSlot === slot) {
          this.ctx.selectedGradingBaseSlot = this.ctx.periods[0].slot;
        }
      }

      if (this.ctx.inspectorTarget.kind === 'period' && this.ctx.inspectorTarget.slot === slot) {
        this.ctx.inspectorTarget = { kind: 'overview' };
      }

      this.hooks.onClearTinSelectionAfterMutation();
      this.ctx.recomputeGlobalBounds();
      this.ctx.viewport.rebalancePointBudgets();
      this.ctx.markProjectDirty();
      this.ctx.syncAllPeriodSelectors();
      this.ctx.notifyExplorerChanged();
      this.ctx.notifyInspectorChanged();
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus(`已卸载期数 [${removed.name}] 并释放全部内核与显存资源`);
    } catch (err) {
      this.ctx.reportError('PERIOD', `卸载期数 [${removed.name}] 失败`, err, { slot });
    }
  }

  public async handleClearAllPeriodsWithConfirm(): Promise<void> {
    if (this.ctx.periods.length === 0) {
      this.ctx.setStatus('当前工程中暂无可清空的土方期数');
      return;
    }
    const ok = window.confirm(
      `确定清空当前工程全部 ${this.ctx.periods.length} 期土方数据及派生放坡成果吗？`
    );
    if (!ok) return;

    try {
      await this.clearAllPeriodsSilent();
      this.ctx.markProjectDirty();
      this.ctx.setStatus('已清空全部土方期数并重置工程统一坐标原点');
    } catch (err) {
      this.ctx.reportError('PERIOD', '清空全部工程期数失败', err);
    }
  }

  /**
   * 静默清空全部内核期数与显存曲面（供新建/打开 `.geoproj` 工程调用）
   */
  public async clearAllPeriodsSilent(): Promise<void> {
    await this.ctx.bridge.clearAllPeriods();
    this.ctx.viewport.clearAllUserPeriodLayers();
    this.ctx.periods.length = 0;
    this.resetEmptyPeriodContext();
    this.hooks.onClearTinSelectionAfterMutation();
    this.ctx.recomputeGlobalBounds();
    this.ctx.syncAllPeriodSelectors();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
    await this.refreshUndoRedoButtons();
  }

  private resetEmptyPeriodContext(): void {
    this.ctx.nextPeriodDisplaySeq = 1;
    this.ctx.masterRtcOrigin = null;
    this.ctx.activeEditSlot = null;
    this.ctx.selectedCadTinSlot = null;
    this.hooks.onCadTinSlotUpdated(null);
    this.ctx.selectedEwBaseSlot = null;
    this.ctx.selectedEwTargetSlot = null;
    this.ctx.selectedGradingBaseSlot = null;
    this.ctx.hasGradingDesignMesh = false;
    this.ctx.hasGradingMergedMesh = false;
    this.ctx.showGradingDesignLayer = true;
    this.ctx.showGradingMergedLayer = false;
    const rtcEl = document.getElementById('hud-rtc-origin');
    if (rtcEl) rtcEl.textContent = '未加载';
  }

  private readTinBuildParamsFromUi(): { decimationStep: number; maxEdgeLength: number } {
    const decInput = document.getElementById('num-tin-decimate') as HTMLInputElement | null;
    const edgeInput = document.getElementById('num-tin-max-edge') as HTMLInputElement | null;
    const decRaw = decInput ? Number.parseFloat(decInput.value) : 0.5;
    const edgeRaw = edgeInput ? Number.parseFloat(edgeInput.value) : 0.0;
    return {
      decimationStep: Number.isFinite(decRaw) && decRaw > 0 ? decRaw : 0.0,
      maxEdgeLength: Number.isFinite(edgeRaw) && edgeRaw > 0 ? edgeRaw : 0.0,
    };
  }

  private async commitActivePolylineTool(): Promise<void> {
    const pts = [...this.ctx.draftVertices];
    if (pts.length === 0) return;

    const editSlot = this.ctx.activeEditSlot;
    try {
      if (this.ctx.activeTool === 'breakline') {
        if (editSlot === null) {
          this.ctx.setStatus('请先导入并选择一个编辑目标期数');
          return;
        }
        if (pts.length < 2) {
          this.ctx.setStatus('特征折线至少需要 2 个顶点');
          return;
        }
        await this.ctx.bridge.insertBreakline(editSlot, pts, 201, true);
        await this.ctx.viewport.getTinManager(editSlot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.setStatus(`强制特征线 (${pts.length} 节点) 已嵌入当前编辑期三角网并锁定约束边`);
      } else if (this.ctx.activeTool === 'clip-poly') {
        if (editSlot === null) {
          this.ctx.setStatus('请先导入并选择一个编辑目标期数');
          return;
        }
        if (pts.length < 3) {
          this.ctx.setStatus('裁剪多边形至少需要 3 个顶点');
          return;
        }
        await this.ctx.bridge.clipByPolygon(editSlot, pts, true);
        await this.ctx.viewport.getTinManager(editSlot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.ctx.markProjectDirty();
        this.ctx.notifyExplorerChanged();
        this.ctx.setStatus(`已按 ${pts.length} 边形边界完成当前编辑期三角网平滑裁剪`);
      } else if (this.ctx.activeTool === 'grading-poly') {
        if (pts.length < 3) {
          this.ctx.setStatus('放坡设计轮廓至少需要 3 个顶点');
          return;
        }
        this.ctx.activeGradingEntityId = null;
        this.ctx.customGradingPolygon = pts;
        this.ctx.viewport.updateGradingOverlayLines(this.ctx.customGradingPolygon, []);
        this.hooks.onBusinessBindingsChanged();
        this.ctx.setInspectorTarget({ kind: 'grading_task' });
        this.ctx.setStatus(`已锁定 ${pts.length} 边形放坡设计轮廓，请点击“生成放坡与算量”`);
      }
    } catch (err) {
      this.ctx.reportError('TOOL', `提交绘制工具 [${this.ctx.activeTool}] 失败`, err, {
        editSlot,
        pointCount: pts.length,
      });
    } finally {
      this.ctx.draftVertices = [];
      this.ctx.viewport.updateDraftPolyline([], false);
      this.switchTool('orbit');
    }
  }
}

