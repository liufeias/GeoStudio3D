/**
 * @file period_controller.ts
 * @brief 多期土方数据生命周期管理（.dat 点云 + .sjw 三角网无损导入导出）、显示通道与拓扑编辑控制器
 *
 * 本次新增核心能力：
 *   1. 【`.sjw` 测绘三角网双向无损导入导出】：
 *      - 导入：自动识别 `.sjw` / `.SJW` 文件后缀（支持与 `.dat` 在同一选择框批量混合导入，
 *        也支持点击顶部专用“导入 SJW”按钮导入），直接保留原始三角网全部拓扑面片而不重新剖分；
 *      - 导出：支持将任意一期三角网（含拓扑编辑或 ERASE 删面后的最新状态）以及系统生成的
 *        “多级放坡设计面”和“缝合后完整设计地形”一键无损导出为标准 `.sjw` 文件。
 *   2. 【删面/清网与 Undo/Redo 显存零残影同步】：
 *      - 新增 `refreshSlotTinAfterFullRebuild(slot)` 与智能 `handleUndo` / `handleRedo`，
 *        在批量删除三角形、删除整幅三角网或撤销恢复后精准同步 GPU 显存瓦片与期数卡片三角形数。
 */

import { frontendLogger } from '../bridge/kernel_bridge';
import { ViewportCameraMode, ViewportPickEvent } from '../renderer/geo_viewport';
import { TinRenderMode } from '../shaders/terrain_tin_shader';
import {
  DatSummary,
  PERIOD_COLOR_PALETTE,
  PeriodRecord,
  SlotId,
  SurfaceSlot,
  TinSummary,
} from '../types/geo_protocol';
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
    document.getElementById('btn-import-periods')?.addEventListener('click', () => {
      void this.handleImportFiles(false);
    });
    document.getElementById('btn-quick-add-period')?.addEventListener('click', () => {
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
      void this.handleClearAllPeriods();
    });

    // 派生放坡设计面与缝合地形的 SJW 一键导出按钮
    document.getElementById('btn-export-grading-sjw')?.addEventListener('click', () => {
      void this.handleExportSlotToSjw(SurfaceSlot.GradingDesignOnly, '多级放坡设计面');
    });
    document.getElementById('btn-export-merged-sjw')?.addEventListener('click', () => {
      void this.handleExportSlotToSjw(SurfaceSlot.GradingMergedTerrain, '放坡缝合完整地形');
    });

    document.getElementById('btn-view-3d')?.addEventListener('click', () => {
      this.switchViewModeUi('3d');
    });
    document.getElementById('btn-view-2d')?.addEventListener('click', () => {
      this.switchViewModeUi('2d');
    });

    document.getElementById('btn-undo')?.addEventListener('click', () => void this.handleUndo());
    document.getElementById('btn-redo')?.addEventListener('click', () => void this.handleRedo());

    document.getElementById('btn-reset-camera')?.addEventListener('click', () => {
      const bounds = this.ctx.recomputeGlobalBounds();
      if (bounds) {
        this.ctx.viewport.focusOnLocalBounds(bounds.min, bounds.max);
      }
    });

    document.getElementById('chk-layer-grading')?.addEventListener('change', (e) => {
      this.ctx.viewport
        .getTinManager(SurfaceSlot.GradingDesignOnly)
        ?.setVisible((e.target as HTMLInputElement).checked);
    });
    document.getElementById('chk-layer-merged')?.addEventListener('change', (e) => {
      this.ctx.viewport
        .getTinManager(SurfaceSlot.GradingMergedTerrain)
        ?.setVisible((e.target as HTMLInputElement).checked);
    });

    document.getElementById('chk-show-3d-surface')?.addEventListener('change', (e) => {
      this.ctx.viewport.setAllTinSurfaceVisible((e.target as HTMLInputElement).checked);
      this.checkTinChannelsNotice();
    });
    document.getElementById('chk-tin-wireframe')?.addEventListener('change', (e) => {
      this.ctx.viewport.setAllTinWireframe((e.target as HTMLInputElement).checked);
      this.checkTinChannelsNotice();
    });
    document.getElementById('chk-show-contours')?.addEventListener('change', (e) => {
      this.ctx.viewport.setAllTinContoursVisible((e.target as HTMLInputElement).checked);
      this.checkTinChannelsNotice();
    });
    document.getElementById('chk-3d-shading')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      this.ctx.viewport.set3DShadingEnabled(checked);
      this.ctx.setStatus(checked ? '已开启三维地形立体浮雕太阳光照' : '已切换为无影平面设色模式');
    });
    document.getElementById('chk-show-pointcloud')?.addEventListener('change', (e) => {
      this.ctx.viewport.setGlobalPointCloudVisible((e.target as HTMLInputElement).checked);
      this.ctx.viewport.rebalancePointBudgets();
    });
    document.getElementById('chk-edl-enable')?.addEventListener('change', (e) => {
      this.ctx.viewport.setEdlEnabled((e.target as HTMLInputElement).checked);
    });
    document.getElementById('chk-show-refgrid')?.addEventListener('change', (e) => {
      this.ctx.viewport.setReferenceGridVisible((e.target as HTMLInputElement).checked);
    });
    document.getElementById('chk-pc-period-tint')?.addEventListener('change', (e) => {
      this.ctx.viewport.setPointCloudTintMix((e.target as HTMLInputElement).checked ? 0.85 : 0.0);
    });

    document.getElementById('sel-tin-shader')?.addEventListener('change', (e) => {
      const sel = e.target as HTMLSelectElement;
      const mode = Number.parseInt(sel.value, 10) as TinRenderMode;
      this.ctx.viewport.setAllUserTinRenderMode(mode);
      const label = sel.options[sel.selectedIndex]?.text ?? '';
      const surfOn = (document.getElementById('chk-show-3d-surface') as HTMLInputElement | null)
        ?.checked;
      this.ctx.setStatus(
        surfOn
          ? `三维实体设色方案已切换为: ${label}`
          : `已切换设色方案为 [${label}]（请勾选“三维实体表面”以显示着色曲面）`
      );
    });

    document.getElementById('num-contour-interval')?.addEventListener('change', () => {
      this.applyContourIntervalFromUi();
    });
    document.getElementById('num-contour-major')?.addEventListener('change', () => {
      this.applyContourIntervalFromUi();
    });
    document.getElementById('rng-z-exaggeration')?.addEventListener('input', (e) => {
      const val = Number.parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(val)) {
        this.ctx.viewport.setZExaggeration(val);
        const lbl = document.getElementById('lbl-z-exaggeration');
        if (lbl) lbl.textContent = `${val.toFixed(1)}x`;
      }
    });
    document.getElementById('rng-point-budget')?.addEventListener('input', (e) => {
      const budget = Number.parseInt((e.target as HTMLInputElement).value, 10);
      this.ctx.viewport.setGlobalPointBudget(budget);
      const lbl = document.getElementById('lbl-point-budget');
      if (lbl) lbl.textContent = `${Math.round(budget / 10000)} 万点`;
    });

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

  public syncInitialDisplayControlsToViewport(): void {
    const isChecked = (id: string, fallback: boolean): boolean => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      return el ? el.checked : fallback;
    };

    this.ctx.viewport.setAllTinSurfaceVisible(isChecked('chk-show-3d-surface', true));
    this.ctx.viewport.setAllTinWireframe(isChecked('chk-tin-wireframe', false));
    this.ctx.viewport.setAllTinContoursVisible(isChecked('chk-show-contours', true));
    this.ctx.viewport.set3DShadingEnabled(isChecked('chk-3d-shading', true));
    this.ctx.viewport.setGlobalPointCloudVisible(isChecked('chk-show-pointcloud', true));
    this.ctx.viewport.setEdlEnabled(isChecked('chk-edl-enable', true));
    this.ctx.viewport.setReferenceGridVisible(isChecked('chk-show-refgrid', true));
    this.ctx.viewport.setPointCloudTintMix(isChecked('chk-pc-period-tint', false) ? 0.85 : 0.0);

    const shaderSel = document.getElementById('sel-tin-shader') as HTMLSelectElement | null;
    if (shaderSel) {
      const mode = Number.parseInt(shaderSel.value, 10) as TinRenderMode;
      this.ctx.viewport.setAllUserTinRenderMode(mode);
    }

    this.applyContourIntervalFromUi();

    const zExagEl = document.getElementById('rng-z-exaggeration') as HTMLInputElement | null;
    if (zExagEl) {
      const factor = Number.parseFloat(zExagEl.value);
      if (Number.isFinite(factor)) {
        this.ctx.viewport.setZExaggeration(factor);
      }
    }
  }

  public switchTool(tool: EditorToolMode): void {
    this.ctx.activeTool = tool;
    this.ctx.draftVertices = [];
    this.ctx.viewport.updateDraftPolyline([], false);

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
      orbit: '当前模式：自由旋转/平移/缩放视口，左键点击查询坐标与高程（也可直接键入 SELECT/ERASE）。',
      'flip-edge': '对角线翻转：左键点击任意三角网边附近，自动检查凸性并翻转共享对角线。',
      'edit-z': '修改点高程：左键点击任意三角网顶点，输入新的大地高程 H 并刷新局部法线。',
      'insert-pt': '插入新测点：左键点击三角形内部，输入高程自动剖分并恢复局部 Delaunay 性质。',
      'delete-pt': '删除顶点：左键点击待删顶点，自动提取星形空腔并局部重剖分三角网。',
      breakline: '绘制特征线：依次左键点击节点，点击“完成并嵌入”锁定约束边。',
      'clip-poly': '多边形裁剪：依次左键点击外边界顶点，完成后自动平滑裁剪多边形外部三角形。',
      'grading-poly': '框选放坡轮廓：依次左键点击轮廓角点，完成后点击“生成放坡与算量”。',
    };
    const hintEl = document.getElementById('lbl-tool-hint');
    if (hintEl) hintEl.textContent = hintMap[tool];
  }

  public setActiveEditSlot(slot: SlotId | null): void {
    this.ctx.activeEditSlot = slot;
    this.ctx.viewport.setActiveInteractionSlot(slot);
    this.renderPeriodLayersList();
    this.ctx.syncAllPeriodSelectors();
    void this.refreshUndoRedoButtons();
  }

  /**
   * 供批量删除三角形、清空整幅三角网等全网级修改后调用：清空旧显存瓦片并全量拉取最新网格状态
   */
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
      this.renderPeriodLayersList();
    }
    await this.refreshUndoRedoButtons();
  }

  /**
   * 将任意指定槽位（用户期数或放坡设计面/缝合地形）的当前三角网无损导出为标准 `.sjw` 文件
   */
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
          this.ctx.setStatus(`[${periodLabel}] 已插入新顶点 #${newVid} 并恢复局部 Delaunay 拓扑`);
          break;
        }
        case 'delete-pt': {
          await this.ctx.bridge.deleteVertex(slot, hit.nearestVertexId);
          await this.ctx.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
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
            `已采集 ${this.ctx.draftVertices.length} 个节点（点击“完成并嵌入”或右键结束绘制）`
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
        if (updated === 0) {
          tinMgr.clearAll();
        }
        const period = this.ctx.findPeriodBySlot(slot);
        if (period && period.tinSummary) {
          period.tinSummary.tinTriangles = tinMgr.getTotalTriangleCount();
          this.renderPeriodLayersList();
        }
      }
      this.hooks.onClearTinSelectionAfterMutation();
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
        if (updated === 0) {
          tinMgr.clearAll();
        }
        const period = this.ctx.findPeriodBySlot(slot);
        if (period && period.tinSummary) {
          period.tinSummary.tinTriangles = tinMgr.getTotalTriangleCount();
          this.renderPeriodLayersList();
        }
      }
      this.hooks.onClearTinSelectionAfterMutation();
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

  public renderPeriodLayersList(): void {
    const countEl = document.getElementById('lbl-period-count');
    if (countEl) countEl.textContent = String(this.ctx.periods.length);

    const container = document.getElementById('period-layers-list');
    if (!container) return;

    if (this.ctx.periods.length === 0) {
      container.innerHTML =
        '<div class="empty-period-hint">尚未导入土方数据。支持导入 .dat 点云或 .sjw 三角网文件（可一次多选）。</div>';
      return;
    }

    container.innerHTML = '';

    for (const period of this.ctx.periods) {
      const isEditTarget = period.slot === this.ctx.activeEditSlot;
      const triCount = period.tinSummary?.tinTriangles ?? 0;
      const card = document.createElement('div');
      card.className = `period-item${isEditTarget ? ' active-edit' : ''}`;

      const header = document.createElement('div');
      header.className = 'period-header';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'period-title-wrap';

      const swatch = document.createElement('span');
      swatch.className = 'period-swatch';
      swatch.style.backgroundColor = period.colorHex;

      const fmtBadge = document.createElement('span');
      fmtBadge.className = `period-fmt-badge ${period.sourceFormat}`;
      fmtBadge.textContent = period.sourceFormat.toUpperCase();

      const nameEl = document.createElement('span');
      nameEl.className = 'period-name';
      nameEl.title = `${period.name}\n来源: ${period.filePath}\n双击可自定义重命名`;
      nameEl.textContent = period.name;
      nameEl.addEventListener('dblclick', () => {
        const renamed = window.prompt('请输入该期土方数据的新名称:', period.name);
        if (renamed && renamed.trim().length > 0) {
          period.name = renamed.trim();
          this.renderPeriodLayersList();
          this.ctx.syncAllPeriodSelectors();
        }
      });

      titleWrap.appendChild(swatch);
      titleWrap.appendChild(fmtBadge);
      titleWrap.appendChild(nameEl);
      header.appendChild(titleWrap);

      if (isEditTarget) {
        const badge = document.createElement('span');
        badge.className = 'period-badge-edit';
        badge.textContent = '编辑中';
        header.appendChild(badge);
      }
      card.appendChild(header);

      const meta = document.createElement('div');
      meta.className = 'period-meta';
      meta.textContent = `节点 ${period.datSummary.validPoints.toLocaleString()} | 三角网 ${triCount.toLocaleString()} 面`;
      card.appendChild(meta);

      const toggleRow = document.createElement('div');
      toggleRow.className = 'period-toggles-row';

      const checks = document.createElement('div');
      checks.className = 'period-inline-checks';

      const pcLabel = document.createElement('label');
      const pcChk = document.createElement('input');
      pcChk.type = 'checkbox';
      pcChk.checked = period.showPointCloud;
      pcChk.addEventListener('change', () => {
        period.showPointCloud = pcChk.checked;
        this.ctx.viewport.getOctreeManager(period.slot)?.setVisible(pcChk.checked);
        this.ctx.viewport.rebalancePointBudgets();
      });
      pcLabel.appendChild(pcChk);
      pcLabel.appendChild(document.createTextNode('点云'));

      const tinLabel = document.createElement('label');
      const tinChk = document.createElement('input');
      tinChk.type = 'checkbox';
      tinChk.checked = period.showTin;
      tinChk.addEventListener('change', () => {
        period.showTin = tinChk.checked;
        this.ctx.viewport.getTinManager(period.slot)?.setVisible(tinChk.checked);
      });
      tinLabel.appendChild(tinChk);
      tinLabel.appendChild(document.createTextNode('三角网'));

      checks.appendChild(pcLabel);
      checks.appendChild(tinLabel);

      const opacityWrap = document.createElement('div');
      opacityWrap.className = 'period-opacity-wrap';
      opacityWrap.title = '调节该期三角网不透明度';
      const opText = document.createElement('span');
      opText.textContent = `${Math.round(period.tinOpacity * 100)}%`;
      const opRange = document.createElement('input');
      opRange.type = 'range';
      opRange.min = '0.15';
      opRange.max = '1';
      opRange.step = '0.05';
      opRange.value = String(period.tinOpacity);
      opRange.addEventListener('input', () => {
        const val = Number.parseFloat(opRange.value);
        period.tinOpacity = val;
        opText.textContent = `${Math.round(val * 100)}%`;
        this.ctx.viewport.getTinManager(period.slot)?.setOpacity(val);
      });
      opacityWrap.appendChild(opText);
      opacityWrap.appendChild(opRange);

      toggleRow.appendChild(checks);
      toggleRow.appendChild(opacityWrap);
      card.appendChild(toggleRow);

      const actionsRow = document.createElement('div');
      actionsRow.className = 'period-actions-row';

      const btnEdit = document.createElement('button');
      btnEdit.className = 'btn btn-xs';
      btnEdit.textContent = isEditTarget ? '编辑中' : '设编辑';
      btnEdit.disabled = isEditTarget;
      btnEdit.addEventListener('click', () => this.setActiveEditSlot(period.slot));

      const btnFocus = document.createElement('button');
      btnFocus.className = 'btn btn-xs';
      btnFocus.textContent = '居中';
      btnFocus.addEventListener('click', () => {
        this.ctx.viewport.focusOnLocalBounds(
          period.datSummary.localMin,
          period.datSummary.localMax
        );
      });

      const btnExport = document.createElement('button');
      btnExport.className = 'btn btn-xs btn-cad';
      btnExport.textContent = '导SJW';
      btnExport.title = '无损导出本期三角网为标准 .sjw 文件';
      btnExport.addEventListener('click', () => {
        void this.handleExportSlotToSjw(period.slot, period.name);
      });

      const btnRebuild = document.createElement('button');
      btnRebuild.className = 'btn btn-xs';
      btnRebuild.textContent = '重构';
      btnRebuild.title = '按当前抽稀步长和长边裁剪阈值重新构建本期 Delaunay 三角网';
      btnRebuild.addEventListener('click', () => {
        void this.handleRebuildPeriodTin(period.slot);
      });

      const btnDel = document.createElement('button');
      btnDel.className = 'btn btn-xs btn-danger-ghost';
      btnDel.textContent = '删';
      btnDel.title = '彻底移除该期全部点云与三角网数据';
      btnDel.addEventListener('click', () => {
        void this.handleRemovePeriod(period.slot);
      });

      actionsRow.appendChild(btnEdit);
      actionsRow.appendChild(btnFocus);
      actionsRow.appendChild(btnExport);
      actionsRow.appendChild(btnRebuild);
      actionsRow.appendChild(btnDel);
      card.appendChild(actionsRow);

      container.appendChild(card);
    }
  }

  private applyContourIntervalFromUi(): void {
    const intEl = document.getElementById('num-contour-interval') as HTMLInputElement | null;
    const majEl = document.getElementById('num-contour-major') as HTMLInputElement | null;
    const interval = intEl ? Number.parseFloat(intEl.value) : 1.0;
    const major = majEl ? Number.parseFloat(majEl.value) : 5.0;
    this.ctx.viewport.setContourInterval(
      Number.isFinite(interval) && interval >= 0.05 ? interval : 1.0,
      Number.isFinite(major) && major >= 1 ? major : 5.0
    );
  }

  private switchViewModeUi(mode: ViewportCameraMode): void {
    this.ctx.viewport.setViewMode(mode);
    document.getElementById('btn-view-3d')?.classList.toggle('active', mode === '3d');
    document.getElementById('btn-view-2d')?.classList.toggle('active', mode === '2d');
    this.ctx.setStatus(
      mode === '3d'
        ? '已切换至 3D 立体透视模式（左键自由旋转、右键平移、滚轮缩放）'
        : '已切换至 2D 平面正射俯视模式（北朝上，最适合 AutoCAD 精准绘线与框选）'
    );
  }

  private checkTinChannelsNotice(): void {
    const surf = (document.getElementById('chk-show-3d-surface') as HTMLInputElement | null)
      ?.checked;
    const wire = (document.getElementById('chk-tin-wireframe') as HTMLInputElement | null)
      ?.checked;
    const cont = (document.getElementById('chk-show-contours') as HTMLInputElement | null)
      ?.checked;
    if (!surf && !wire && !cont) {
      this.ctx.setStatus('提示：三维实体表面、三角网格网线与独立等高线均已关闭，请勾选任一显示项');
    } else if (!surf && cont && !wire) {
      this.ctx.setStatus('当前已进入纯三维等高线透空显示模式（计曲线亮青、首曲线亮金）');
    } else if (!surf && wire && !cont) {
      this.ctx.setStatus('当前已进入纯三角网高亮拓扑格网模式');
    }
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

  /**
   * 统一多文件导入入口：自动按扩展名路由至 `.sjw` 无损三角网导入或 `.dat` 点云构网
   */
  private async handleImportFiles(sjwOnlyDialog: boolean): Promise<void> {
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
    const hadAnyBefore = this.ctx.periods.length > 0;

    try {
      for (let i = 0; i < filePaths.length; ++i) {
        const filePath = filePaths[i];
        const fileName = extractShortFileName(filePath);
        const isSjw = isSjwFilePath(filePath);
        const periodIdx = this.ctx.nextPeriodDisplaySeq++;
        const defaultName = `第${periodIdx}期 · ${stripFileExtension(fileName)}`;
        const colorHex = PERIOD_COLOR_PALETTE[(periodIdx - 1) % PERIOD_COLOR_PALETTE.length];
        const progressTag = filePaths.length > 1 ? `[${i + 1}/${filePaths.length}] ` : '';

        let allocatedSlot: SlotId | null = null;
        try {
          allocatedSlot = await this.ctx.bridge.createPeriodSlot();
          let datSummary: DatSummary;
          let tinSummary: TinSummary;
          let initialShowPc = false;

          if (isSjw) {
            this.ctx.setStatus(`${progressTag}正在无损导入 SJW 三角网 ${defaultName}...`);
            const sjwSum = await this.ctx.bridge.loadSjwFile(allocatedSlot, filePath, 128.0);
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
            initialShowPc = false;
          } else {
            this.ctx.setStatus(`${progressTag}正在多线程解析 ${defaultName} (${fileName})...`);
            datSummary = await this.ctx.bridge.loadDatFile(allocatedSlot, filePath, 0);
            initialShowPc = this.ctx.periods.length === 0;
            this.ctx.setStatus(`${progressTag}正在构建 ${defaultName} 分块 Delaunay 三角网...`);
            tinSummary = await this.ctx.bridge.buildTin(
              allocatedSlot,
              decimationStep,
              128.0,
              maxEdgeLength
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

          const isFirst = this.ctx.periods.length === 0;
          const initialOpacity = isFirst ? 1.0 : 0.85;
          const zBias = Math.min(0.018, this.ctx.periods.length * 0.003);

          const { octree, tin } = this.ctx.viewport.registerPeriodLayer(
            allocatedSlot,
            colorHex,
            initialOpacity,
            zBias
          );

          // 同时为 .dat 与 .sjw 的顶点集构建八叉树，便于按需开启测点云查看
          const octreeSummary = await this.ctx.bridge.buildOctree(allocatedSlot);
          octree.clearAll();
          octree.setBuilt(true);
          octree.setVisible(initialShowPc);

          tin.clearAll();
          await tin.syncDirtyTiles();
          tin.setVisible(true);

          const record: PeriodRecord = {
            slot: allocatedSlot,
            periodIndex: periodIdx,
            name: defaultName,
            filePath,
            fileName,
            sourceFormat: isSjw ? 'sjw' : 'dat',
            colorHex,
            showPointCloud: initialShowPc,
            showTin: true,
            tinOpacity: initialOpacity,
            decimationStep: isSjw ? 0 : decimationStep,
            maxEdgeLength: isSjw ? 0 : maxEdgeLength,
            datSummary,
            octreeSummary,
            tinSummary,
          };
          this.ctx.periods.push(record);
          ++successCount;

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
          this.renderPeriodLayersList();
          this.ctx.syncAllPeriodSelectors();

          frontendLogger.info(
            'IMPORT',
            () =>
              `期数 ${defaultName} (${isSjw ? 'SJW' : 'DAT'}, slot=${allocatedSlot}) 导入完成: ${tinSummary.tinTriangles} 三角形`
          );
        } catch (err) {
          if (allocatedSlot !== null) {
            this.ctx.viewport.removePeriodLayer(allocatedSlot);
            await this.ctx.bridge.removePeriodSlot(allocatedSlot).catch(() => undefined);
          }
          this.ctx.reportError('IMPORT', `导入文件 ${fileName} 失败`, err, {
            filePath,
            isSjw,
            allocatedSlot,
          });
        }
      }

      if (successCount > 0) {
        const unionBounds = this.ctx.recomputeGlobalBounds();
        if (!hadAnyBefore && unionBounds) {
          this.ctx.viewport.focusOnLocalBounds(unionBounds.min, unionBounds.max);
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

  private async handleRebuildPeriodTin(slot: SlotId): Promise<void> {
    const period = this.ctx.findPeriodBySlot(slot);
    if (!period) return;

    const { decimationStep, maxEdgeLength } = this.readTinBuildParamsFromUi();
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
      this.renderPeriodLayersList();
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

  private async handleRemovePeriod(slot: SlotId): Promise<void> {
    const idx = this.ctx.periods.findIndex((p) => p.slot === slot);
    if (idx < 0) return;

    const removed = this.ctx.periods[idx];
    try {
      await this.ctx.bridge.removePeriodSlot(slot);
      this.ctx.viewport.removePeriodLayer(slot);
      this.ctx.periods.splice(idx, 1);

      if (this.ctx.periods.length === 0) {
        this.ctx.masterRtcOrigin = null;
        this.ctx.nextPeriodDisplaySeq = 1;
        this.ctx.activeEditSlot = null;
        this.ctx.selectedCadTinSlot = null;
        this.hooks.onCadTinSlotUpdated(null);
        this.ctx.selectedEwBaseSlot = null;
        this.ctx.selectedEwTargetSlot = null;
        this.ctx.selectedGradingBaseSlot = null;
        const rtcEl = document.getElementById('hud-rtc-origin');
        if (rtcEl) rtcEl.textContent = '未加载';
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

      this.hooks.onClearTinSelectionAfterMutation();
      this.ctx.recomputeGlobalBounds();
      this.ctx.viewport.rebalancePointBudgets();
      this.renderPeriodLayersList();
      this.ctx.syncAllPeriodSelectors();
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus(`已卸载期数 [${removed.name}] 并释放全部内核与显存资源`);
    } catch (err) {
      this.ctx.reportError('PERIOD', `卸载期数 [${removed.name}] 失败`, err, { slot });
    }
  }

  private async handleClearAllPeriods(): Promise<void> {
    if (this.ctx.periods.length === 0) {
      this.ctx.setStatus('当前工程中暂无可清空的土方期数');
      return;
    }
    const ok = window.confirm(
      `确定清空当前工程全部 ${this.ctx.periods.length} 期土方数据及派生放坡成果吗？`
    );
    if (!ok) return;

    try {
      await this.ctx.bridge.clearAllPeriods();
      this.ctx.viewport.clearAllUserPeriodLayers();
      this.ctx.periods.length = 0;
      this.ctx.nextPeriodDisplaySeq = 1;
      this.ctx.masterRtcOrigin = null;
      this.ctx.activeEditSlot = null;
      this.ctx.selectedCadTinSlot = null;
      this.hooks.onCadTinSlotUpdated(null);
      this.ctx.selectedEwBaseSlot = null;
      this.ctx.selectedEwTargetSlot = null;
      this.ctx.selectedGradingBaseSlot = null;

      const rtcEl = document.getElementById('hud-rtc-origin');
      if (rtcEl) rtcEl.textContent = '未加载';

      this.hooks.onClearTinSelectionAfterMutation();
      this.ctx.recomputeGlobalBounds();
      this.renderPeriodLayersList();
      this.ctx.syncAllPeriodSelectors();
      await this.refreshUndoRedoButtons();
      this.ctx.setStatus('已清空全部土方期数并重置工程统一坐标原点');
    } catch (err) {
      this.ctx.reportError('PERIOD', '清空全部工程期数失败', err);
    }
  }
}

