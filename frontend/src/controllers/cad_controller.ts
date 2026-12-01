/**
 * @file cad_controller.ts
 * @brief AutoCAD 兼容 SELECT / ERASE / OOPS / POINT / PLINE / 3DPOLY 控制器 (v3.1.0)
 *
 * 第二阶段核心扩展：
 *   1. 【横断面中心线 (`activeAlignmentEntityId`) 完整工程角色绑定】：
 *      - 新增 `toggleEntityAsAlignment(entityId)` 与 `getActiveAlignmentPolyline()`：
 *        支持将任意开放或闭合的 `PLINE` / `3DPOLY` 指定为横断面法路线中心线（自动按 1.0m 弧长
 *        离散圆弧段，保证弯道处横断面里程与法向精确连续）；
 *      - 在三维视口同步以翡翠绿 (`#10b981`) 高亮当前绑定的中心线，并在右侧横断面面板实时显示
 *        中心线名称与一键清除按钮；
 *   2. 【删除/清场联动清理与全套 AutoCAD 命令保持 100% 兼容】：
 *      - 实体被删除或工程清空时自动同步释放 ROI、放坡轮廓与中心线绑定，杜绝悬空实体引用。
 */

import { CadCommandEngine, CadCommandLogEntry } from '../cad/cad_command_engine';
import {
  CadCommandKeyword,
  CadConvertTo3DOptions,
  CadElevationMode,
  CadPolylineEntity,
  CadScreenProjector,
  CadScreenRect,
  CadSelectionSet,
  CadSelectionSummary,
  CadStepElevationRequest,
  hitTestCadEntitiesOnScreen,
} from '../cad/cad_types';
import { SlotId } from '../types/geo_protocol';
import { AppSharedContext } from './app_state';

export interface CadControllerHooks {
  onResetToolToOrbit: () => void;
  onUndoTin: () => Promise<void>;
  onRedoTin: () => Promise<void>;
  onRefreshHistoryButtons: () => Promise<void>;
  onTinMutatedFullRebuild: (slot: SlotId) => Promise<void>;
}

const MAX_HIGHLIGHT_TRIANGLES_PER_FRAME = 20000;

export class CadController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: CadControllerHooks;
  private readonly cadEngine: CadCommandEngine;

  private pendingConvertEntityId: string | null = null;
  private lastMouseClientX = 0;
  private lastMouseClientY = 0;
  private highlightSyncSeq = 0;

  constructor(ctx: AppSharedContext, hooks: CadControllerHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
    this.cadEngine = this.createCadEngine();
  }

  public initialize(): void {
    this.cadEngine.initialize();
    this.updateBusinessBindingBadges();
  }

  public getEngine(): CadCommandEngine {
    return this.cadEngine;
  }

  public getEntitiesSnapshot(): CadPolylineEntity[] {
    return this.cadEngine.exportEntitiesSnapshot();
  }

  public getDrawConfigSnapshot(): {
    elevationMode: CadElevationMode;
    uniformGlobalZ: number;
  } {
    const cfg = this.cadEngine.getDrawElevationConfig();
    return {
      elevationMode: cfg.mode,
      uniformGlobalZ: cfg.uniformGlobalZ,
    };
  }

  /**
   * 从 `.geoproj` 工程文件恢复全部 CAD 矢量实体与默认高程采集参数
   */
  public restoreFromProject(
    entities: CadPolylineEntity[],
    drawConfig: { elevationMode: CadElevationMode; uniformGlobalZ: number }
  ): void {
    this.cadEngine.setDrawElevationMode(drawConfig.elevationMode, true);
    this.cadEngine.setUniformGlobalElevation(drawConfig.uniformGlobalZ);
    this.cadEngine.setTinSampleSlot(this.ctx.selectedCadTinSlot);

    const modeSel = document.getElementById('sel-cad-elev-mode') as HTMLSelectElement | null;
    if (modeSel) modeSel.value = drawConfig.elevationMode;
    const zInp = document.getElementById('num-cad-uniform-z') as HTMLInputElement | null;
    if (zInp) zInp.value = drawConfig.uniformGlobalZ.toFixed(2);

    this.cadEngine.replaceAllEntities(entities);
    this.syncCadEntitiesToViewport();
    this.updateBusinessBindingBadges();
  }

  public clearAllEntitiesSilent(): void {
    this.cadEngine.clearAllEntities(true);
    this.ctx.activeRoiEntityId = null;
    this.ctx.activeAlignmentEntityId = null;
    this.ctx.activeGradingEntityId = null;
    this.ctx.customGradingPolygon = [];
    this.ctx.viewport.updateGradingOverlayLines([], []);
    this.syncCadEntitiesToViewport();
    this.updateBusinessBindingBadges();
  }

  public cancelDrawingOrSelectIfActive(silent = true): void {
    if (this.cadEngine.isDrawingActive() || this.cadEngine.isSelectionCommandActive()) {
      this.cadEngine.cancelActiveCommand(silent);
    }
  }

  public clearTinSelectionAfterMutation(): void {
    this.cadEngine.clearSelection(true);
  }

  public setUniformGlobalElevation(globalH: number): void {
    this.cadEngine.setUniformGlobalElevation(globalH);
  }

  public setTinSampleSlot(slot: SlotId | null): void {
    this.cadEngine.setTinSampleSlot(slot);
  }

  public startCommandQuick(kind: 'POINT' | 'PLINE' | '3DPOLY' | 'SELECT' | 'ERASE'): void {
    this.hooks.onResetToolToOrbit();
    if (kind === 'POINT') this.cadEngine.startPointCommand();
    else if (kind === 'PLINE') this.cadEngine.startPlineCommand();
    else if (kind === '3DPOLY') this.cadEngine.start3DPolyCommand();
    else if (kind === 'SELECT') this.cadEngine.startSelectCommand();
    else void this.cadEngine.startEraseCommand();
    (document.getElementById('cad-cmd-input') as HTMLInputElement | null)?.focus();
  }

  public selectEntityFromExplorer(entityId: string): void {
    this.cadEngine.selectEntity(entityId);
  }

  public renameEntity(entityId: string, newName: string): void {
    this.cadEngine.renameEntity(entityId, newName);
  }

  public setEntityVisible(entityId: string, visible: boolean): void {
    this.cadEngine.setEntityVisible(entityId, visible);
  }

  public deleteEntity(entityId: string): void {
    this.cadEngine.deleteEntity(entityId);
  }

  public updateEntityVertexGeodetic(
    entityId: string,
    vertexIndex: number,
    easting: number,
    northing: number,
    elevH: number
  ): void {
    const rtc = this.ctx.masterRtcOrigin ?? [0, 0, 0];
    const ok = this.cadEngine.updateEntityVertexLocal(
      entityId,
      vertexIndex,
      easting - rtc[0],
      northing - rtc[1],
      elevH - rtc[2]
    );
    if (ok) {
      if (this.ctx.activeGradingEntityId === entityId) {
        this.ctx.customGradingPolygon = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
        this.ctx.viewport.updateGradingOverlayLines(this.ctx.customGradingPolygon, []);
      }
      this.ctx.setStatus(
        `已更新第 ${vertexIndex + 1} 节点坐标: E=${easting.toFixed(3)}, N=${northing.toFixed(3)}, H=${elevH.toFixed(3)} m`
      );
    }
  }

  public async sampleEntityVertexFromTin(entityId: string, vertexIndex: number): Promise<void> {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || vertexIndex < 0 || vertexIndex >= ent.vertices.length) return;

    const slot = this.ctx.selectedCadTinSlot ?? this.ctx.activeEditSlot;
    if (slot === null) {
      this.ctx.setStatus('当前没有可用三角网期数，无法采集节点高程');
      return;
    }

    const v = ent.vertices[vertexIndex];
    try {
      const q = await this.ctx.bridge.queryElevationAt(slot, v.x, v.y);
      if (!q) {
        this.ctx.setStatus(`第 ${vertexIndex + 1} 节点位于所选三角网范围之外，无法采样高程`);
        return;
      }
      this.cadEngine.updateEntityVertexLocalZ(entityId, vertexIndex, q.localZ);
      this.ctx.setStatus(`已从三角网采集第 ${vertexIndex + 1} 节点高程: H = ${q.globalZ.toFixed(3)} m`);
    } catch (err) {
      this.ctx.reportError('CAD', '采集节点三角网高程失败', err, { entityId, vertexIndex, slot });
    }
  }

  public handleViewportCadMove(
    localPos: [number, number, number],
    hitTin: boolean,
    clientX: number,
    clientY: number
  ): void {
    this.lastMouseClientX = clientX;
    this.lastMouseClientY = clientY;
    this.cadEngine.handlePointerMove(localPos, hitTin);
  }

  public handleViewportCadClick(
    localPos: [number, number, number],
    hitTin: boolean,
    button: number
  ): void {
    void this.cadEngine.handlePointerClick(localPos, hitTin, button);
  }

  public async handleViewportSelectionPointClick(
    screenX: number,
    screenY: number,
    projector: CadScreenProjector,
    shiftPressed: boolean,
    isIdlePickfirst: boolean
  ): Promise<boolean> {
    if (isIdlePickfirst) {
      if (this.ctx.activeTool !== 'orbit') {
        return false;
      }
      const hitEnt = hitTestCadEntitiesOnScreen(
        screenX,
        screenY,
        this.cadEngine.getEntities(),
        projector,
        10.0
      );
      if (!hitEnt) {
        return false;
      }
      const matched = await this.cadEngine.handleSelectionPointClick(
        screenX,
        screenY,
        projector,
        shiftPressed
      );
      if (matched && !shiftPressed) {
        this.ctx.setInspectorTarget({ kind: 'cad_entity', entityId: hitEnt.id });
      }
      return matched;
    }

    return this.cadEngine.handleSelectionPointClick(screenX, screenY, projector, shiftPressed);
  }

  public async handleViewportSelectionBoxComplete(
    rect: CadScreenRect,
    projector: CadScreenProjector,
    shiftPressed: boolean
  ): Promise<void> {
    await this.cadEngine.handleSelectionBoxComplete(rect, projector, shiftPressed);
  }

  public handleViewportSelectionRightClick(): void {
    void this.cadEngine.handleEnterOrSpace();
  }

  public updateSelectionBoxOverlay(rect: CadScreenRect | null): void {
    const boxEl = document.getElementById('cad-selection-box');
    if (!boxEl) return;

    if (!rect) {
      boxEl.style.display = 'none';
      return;
    }

    const left = Math.min(rect.x1, rect.x2);
    const top = Math.min(rect.y1, rect.y2);
    const width = Math.abs(rect.x2 - rect.x1);
    const height = Math.abs(rect.y2 - rect.y1);

    boxEl.style.display = 'block';
    boxEl.style.left = `${left}px`;
    boxEl.style.top = `${top}px`;
    boxEl.style.width = `${width}px`;
    boxEl.style.height = `${height}px`;
    boxEl.classList.toggle('window', rect.mode === 'window');
    boxEl.classList.toggle('crossing', rect.mode === 'crossing');
  }

  public getActiveRoiPolygon(): {
    polygon?: Array<[number, number, number]>;
    label: string;
  } {
    if (this.ctx.activeRoiEntityId) {
      const roiEnt = this.cadEngine.getEntityById(this.ctx.activeRoiEntityId);
      if (roiEnt && roiEnt.closed) {
        const pts = this.cadEngine.getTessellatedEntityPoints(this.ctx.activeRoiEntityId, 1.0);
        if (pts.length >= 3) {
          return { polygon: pts, label: `范围线 ${roiEnt.name}` };
        }
      }
    }
    return { label: '全部重叠区' };
  }

  /**
   * 提取当前绑定的横断面法路线中心线（若未显式指定则自动尝试回退至当前选中的非点多段线）
   */
  public getActiveAlignmentPolyline(): {
    polyline: Array<[number, number, number]>;
    label: string;
  } {
    const targetId = this.ctx.activeAlignmentEntityId;
    if (targetId) {
      const ent = this.cadEngine.getEntityById(targetId);
      if (ent && ent.kind !== 'POINT') {
        const pts = this.cadEngine.getTessellatedEntityPoints(targetId, 1.0);
        if (ent.closed && pts.length >= 3) {
          pts.push([...pts[0]]);
        }
        if (pts.length >= 2) {
          return { polyline: pts, label: ent.name };
        }
      }
    }
    return { polyline: [], label: '未指定' };
  }

  public getActiveGradingPolygon(): Array<[number, number, number]> {
    if (this.ctx.activeGradingEntityId) {
      const ent = this.cadEngine.getEntityById(this.ctx.activeGradingEntityId);
      if (ent && ent.closed) {
        return this.cadEngine.getTessellatedEntityPoints(this.ctx.activeGradingEntityId, 1.0);
      }
    }
    if (this.ctx.customGradingPolygon.length >= 3) {
      return this.ctx.customGradingPolygon.map((p) => [p[0], p[1], p[2]]);
    }
    return [];
  }

  public bindEvents(): void {
    document.getElementById('btn-cmd-select')?.addEventListener('click', () => {
      this.startCommandQuick('SELECT');
    });
    document.getElementById('btn-cmd-erase')?.addEventListener('click', () => {
      this.startCommandQuick('ERASE');
    });
    document.getElementById('btn-cmd-oops')?.addEventListener('click', () => {
      this.cadEngine.executeOopsCommand();
    });
    document.getElementById('btn-cmd-point')?.addEventListener('click', () => {
      this.startCommandQuick('POINT');
    });
    document.getElementById('btn-cmd-pline')?.addEventListener('click', () => {
      this.startCommandQuick('PLINE');
    });
    document.getElementById('btn-cmd-3dpoly')?.addEventListener('click', () => {
      this.startCommandQuick('3DPOLY');
    });
    document.getElementById('btn-cmd-convert-3d')?.addEventListener('click', () => {
      const curId = this.cadEngine.getSelectedEntityId();
      const ent = curId ? this.cadEngine.getEntityById(curId) : undefined;
      if (ent && ent.kind === 'PLINE') {
        this.openConvertModal(ent.id);
      } else {
        const firstPline = this.cadEngine.getEntities().find((e) => e.kind === 'PLINE');
        if (firstPline) {
          this.openConvertModal(firstPline.id);
        } else {
          this.ctx.setStatus('当前工程尚无可转换的 PLINE 二维多段线，请先使用 PLINE 命令绘制');
        }
      }
    });

    document.getElementById('btn-cad-ortho')?.addEventListener('click', () => {
      this.cadEngine.toggleOrtho();
    });
    document.getElementById('btn-cad-osnap')?.addEventListener('click', () => {
      this.cadEngine.toggleOsnap();
    });

    document.getElementById('sel-cad-elev-mode')?.addEventListener('change', (e) => {
      const mode = (e.target as HTMLSelectElement).value as CadElevationMode;
      this.cadEngine.setDrawElevationMode(mode);
      this.ctx.markProjectDirty();
    });
    document.getElementById('sel-cad-tin-slot')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedCadTinSlot = Number.isInteger(val) ? val : null;
      this.cadEngine.setTinSampleSlot(this.ctx.selectedCadTinSlot);
    });
    document.getElementById('num-cad-uniform-z')?.addEventListener('change', (e) => {
      const h = Number.parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(h)) {
        this.cadEngine.setUniformGlobalElevation(h);
        this.ctx.markProjectDirty();
      }
    });

    const cmdInput = document.getElementById('cad-cmd-input') as HTMLInputElement | null;
    cmdInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const text = cmdInput.value;
        cmdInput.value = '';
        void this.cadEngine.executeCommandText(text);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cmdInput.value = '';
        this.ctx.viewport.cancelActiveSelectionBoxOverlay();
        this.cadEngine.cancelActiveCommand();
      }
    });

    const stepInput = document.getElementById('inp-step-global-z') as HTMLInputElement | null;
    const submitCurrentStepInput = (): void => {
      if (!stepInput) return;
      const val = Number.parseFloat(stepInput.value);
      if (!Number.isFinite(val)) {
        this.ctx.setStatus('请输入有效的数字高程值，或点击“采三角网高程 (T)”');
        stepInput.focus();
        stepInput.select();
        return;
      }
      void this.cadEngine.submitStepElevation(val);
    };

    stepInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitCurrentStepInput();
      } else if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        const slotSel = document.getElementById('sel-step-tin-slot') as HTMLSelectElement | null;
        const slotVal = slotSel ? Number.parseInt(slotSel.value, 10) : NaN;
        void this.cadEngine
          .sampleStepElevationFromTin(Number.isInteger(slotVal) ? slotVal : undefined)
          .then((sampled) => {
            if (sampled !== null) void this.cadEngine.submitStepElevation(sampled);
          });
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.cadEngine.cancelStepElevation();
      }
    });

    document.getElementById('btn-step-confirm')?.addEventListener('click', submitCurrentStepInput);
    document.getElementById('btn-step-pick-tin')?.addEventListener('click', () => {
      const slotSel = document.getElementById('sel-step-tin-slot') as HTMLSelectElement | null;
      const slotVal = slotSel ? Number.parseInt(slotSel.value, 10) : NaN;
      void this.cadEngine
        .sampleStepElevationFromTin(Number.isInteger(slotVal) ? slotVal : undefined)
        .then((sampled) => {
          if (sampled !== null) void this.cadEngine.submitStepElevation(sampled);
        });
    });
    document.getElementById('btn-step-fill-tin')?.addEventListener('click', () => {
      const slotSel = document.getElementById('sel-step-tin-slot') as HTMLSelectElement | null;
      const slotVal = slotSel ? Number.parseInt(slotSel.value, 10) : NaN;
      void this.cadEngine.sampleStepElevationFromTin(
        Number.isInteger(slotVal) ? slotVal : undefined
      );
    });
    document.getElementById('sel-step-tin-slot')?.addEventListener('change', (e) => {
      const slotVal = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      if (Number.isInteger(slotVal)) {
        void this.cadEngine.sampleStepElevationFromTin(slotVal);
      }
    });
    document.getElementById('btn-step-prev')?.addEventListener('click', () => {
      void this.cadEngine.stepElevationGoPrevious();
    });
    document.getElementById('btn-step-all-tin')?.addEventListener('click', () => {
      const slotSel = document.getElementById('sel-step-tin-slot') as HTMLSelectElement | null;
      const slotVal = slotSel ? Number.parseInt(slotSel.value, 10) : NaN;
      void this.cadEngine.stepElevationFillRemainingFromTin(
        Number.isInteger(slotVal) ? slotVal : undefined
      );
    });
    document.getElementById('btn-step-cancel')?.addEventListener('click', () => {
      this.cadEngine.cancelStepElevation();
    });

    document.getElementById('sel-conv-mode')?.addEventListener('change', () => {
      this.refreshConvertModalFieldVisibility();
    });
    document.getElementById('btn-conv-close')?.addEventListener('click', () => {
      this.closeConvertModal();
    });
    document.getElementById('btn-conv-cancel')?.addEventListener('click', () => {
      this.closeConvertModal();
    });
    document.getElementById('btn-conv-confirm')?.addEventListener('click', () => {
      void this.confirmConvertModal();
    });

    document.getElementById('btn-clear-ew-roi')?.addEventListener('click', () => {
      if (this.ctx.activeRoiEntityId) {
        this.cadEngine.setEntityRole(this.ctx.activeRoiEntityId, 'general');
      }
      this.ctx.activeRoiEntityId = null;
      this.syncCadEntitiesToViewport();
      this.updateBusinessBindingBadges();
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
      this.ctx.setStatus('已清除土方算量范围线，恢复计算全部重叠区域');
    });

    document.getElementById('btn-clear-ew-align')?.addEventListener('click', () => {
      this.ctx.activeAlignmentEntityId = null;
      this.syncCadEntitiesToViewport();
      this.updateBusinessBindingBadges();
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
      this.ctx.notifyInspectorChanged();
      this.ctx.setStatus('已取消横断面中心线绑定');
    });

    document.getElementById('btn-clear-grade-poly')?.addEventListener('click', () => {
      if (this.ctx.activeGradingEntityId) {
        this.cadEngine.setEntityRole(this.ctx.activeGradingEntityId, 'general');
      }
      this.ctx.activeGradingEntityId = null;
      this.ctx.customGradingPolygon = [];
      this.ctx.viewport.updateGradingOverlayLines([], []);
      this.syncCadEntitiesToViewport();
      this.updateBusinessBindingBadges();
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
      this.ctx.setStatus('已清除自定义放坡轮廓，恢复默认测区中心矩形');
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'F8') {
        e.preventDefault();
        this.cadEngine.toggleOrtho();
        return;
      }
      if (e.key === 'F3') {
        e.preventDefault();
        this.cadEngine.toggleOsnap();
        return;
      }

      if (e.key === 'Escape') {
        const modal = document.getElementById('modal-convert-3dpoly');
        if (modal && modal.style.display !== 'none') {
          e.preventDefault();
          this.closeConvertModal();
          return;
        }
        if (this.cadEngine.isStepElevationActive()) {
          e.preventDefault();
          this.cadEngine.cancelStepElevation();
          return;
        }
        this.ctx.viewport.cancelActiveSelectionBoxOverlay();
        this.cadEngine.cancelActiveCommand();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) void this.hooks.onRedoTin();
        else void this.hooks.onUndoTin();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        void this.hooks.onRedoTin();
        return;
      }

      const target = e.target as HTMLElement | null;
      const isEditingControl =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT');
      if (isEditingControl) return;

      if (e.key === 'Delete') {
        e.preventDefault();
        if (this.cadEngine.getSelectionSummary().totalCount > 0) {
          void this.cadEngine.executeEraseOnCurrentSelection();
        } else {
          void this.cadEngine.startEraseCommand();
        }
        return;
      }

      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void this.cadEngine.handleEnterOrSpace();
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && cmdInput) {
        cmdInput.focus();
      }
    });
  }

  public updateBusinessBindingBadges(): void {
    if (!this.cadEngine) return;

    // 1. 算量范围线 (ROI) 徽标
    const roiLbl = document.getElementById('lbl-ew-roi-status');
    const clearRoiBtn = document.getElementById('btn-clear-ew-roi');
    const roiEnt = this.ctx.activeRoiEntityId
      ? this.cadEngine.getEntityById(this.ctx.activeRoiEntityId)
      : undefined;
    if (roiLbl) {
      roiLbl.textContent = roiEnt ? `算量范围(ROI): ${roiEnt.name}` : '算量范围: 全部重叠区域';
    }
    if (clearRoiBtn) {
      clearRoiBtn.style.display = roiEnt ? 'inline-block' : 'none';
    }

    // 2. 横断面中心线徽标
    const alignLbl = document.getElementById('lbl-ew-align-status');
    const clearAlignBtn = document.getElementById('btn-clear-ew-align');
    const alignEnt = this.ctx.activeAlignmentEntityId
      ? this.cadEngine.getEntityById(this.ctx.activeAlignmentEntityId)
      : undefined;
    if (alignLbl) {
      alignLbl.textContent = alignEnt
        ? `断面中心线: ${alignEnt.name}`
        : '断面中心线: 未指定（请绘制 PLINE 并设为中心线）';
    }
    if (clearAlignBtn) {
      clearAlignBtn.style.display = alignEnt ? 'inline-block' : 'none';
    }

    // 3. 多级放坡轮廓徽标
    const grLbl = document.getElementById('lbl-grade-poly-status');
    const clearGrBtn = document.getElementById('btn-clear-grade-poly');
    const grEnt = this.ctx.activeGradingEntityId
      ? this.cadEngine.getEntityById(this.ctx.activeGradingEntityId)
      : undefined;
    if (grLbl) {
      if (grEnt) grLbl.textContent = `设计轮廓: ${grEnt.name}`;
      else if (this.ctx.customGradingPolygon.length >= 3) {
        grLbl.textContent = `设计轮廓: 自定义 ${this.ctx.customGradingPolygon.length} 边形`;
      } else {
        grLbl.textContent = '设计轮廓: 默认场地矩形';
      }
    }
    if (clearGrBtn) {
      clearGrBtn.style.display =
        grEnt || this.ctx.customGradingPolygon.length >= 3 ? 'inline-block' : 'none';
    }
  }

  public openConvertModal(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || ent.kind !== 'PLINE') return;

    this.pendingConvertEntityId = entityId;
    const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0;
    const lbl = document.getElementById('lbl-conv-source-name');
    if (lbl) {
      lbl.textContent = `源 PLINE: ${ent.name} (${ent.vertices.length} 顶点, 当前标高 H=${(rtcZ + ent.constantLocalZ).toFixed(2)}m)`;
    }
    const uniformInp = document.getElementById('inp-conv-uniform-z') as HTMLInputElement | null;
    if (uniformInp) {
      uniformInp.value = (rtcZ + ent.constantLocalZ).toFixed(2);
    }
    this.refreshConvertModalFieldVisibility();
    const modal = document.getElementById('modal-convert-3dpoly');
    if (modal) modal.style.display = 'flex';
  }

  public async insertPointIntoActiveTin(entityId: string): Promise<void> {
    if (this.ctx.activeEditSlot === null) {
      this.ctx.setStatus('请先导入并选择一个编辑目标期数');
      return;
    }
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || ent.kind !== 'POINT' || ent.vertices.length === 0) return;

    const v = ent.vertices[0];
    try {
      const vid = await this.ctx.bridge.insertVertex(
        this.ctx.activeEditSlot,
        [v.x, v.y, v.z],
        100
      );
      await this.ctx.viewport.getTinManager(this.ctx.activeEditSlot)?.syncDirtyTiles();
      await this.hooks.onRefreshHistoryButtons();
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
      this.ctx.setStatus(`已将高程点 [${ent.name}] 插入编辑期三角网 (新顶点 #${vid})`);
    } catch (err) {
      this.ctx.reportError('CAD', `将高程点 [${ent.name}] 插入三角网失败`, err, {
        slot: this.ctx.activeEditSlot,
      });
    }
  }

  public toggleEntityAsEarthworkRoi(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || !ent.closed) {
      this.ctx.setStatus('土方算量范围线必须为闭合多段线');
      return;
    }

    if (this.ctx.activeRoiEntityId === entityId) {
      this.cadEngine.setEntityRole(entityId, 'general');
      this.ctx.activeRoiEntityId = null;
      this.ctx.setStatus(`已取消 [${ent.name}] 的算量范围线绑定`);
    } else {
      if (this.ctx.activeRoiEntityId) {
        this.cadEngine.setEntityRole(this.ctx.activeRoiEntityId, 'general');
      }
      this.ctx.activeRoiEntityId = entityId;
      this.cadEngine.setEntityRole(entityId, 'roi');
      this.ctx.setStatus(`已将闭合矢量线 [${ent.name}] 设为土方算量范围线 (ROI)`);
    }
    this.syncCadEntitiesToViewport();
    this.updateBusinessBindingBadges();
    this.ctx.markProjectDirty();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
  }

  /**
   * 绑定或取消指定多段线作为横断面法路线中心线
   */
  public toggleEntityAsAlignment(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || ent.kind === 'POINT' || ent.vertices.length < 2) {
      this.ctx.setStatus('横断面中心线必须为至少包含 2 个顶点的 PLINE 或 3DPOLY 多段线');
      return;
    }

    if (this.ctx.activeAlignmentEntityId === entityId) {
      this.ctx.activeAlignmentEntityId = null;
      this.ctx.setStatus(`已取消 [${ent.name}] 的横断面中心线绑定`);
    } else {
      this.ctx.activeAlignmentEntityId = entityId;
      this.ctx.setStatus(`已将 [${ent.name}] 设为横断面法路线中心线`);
    }
    this.syncCadEntitiesToViewport();
    this.updateBusinessBindingBadges();
    this.ctx.markProjectDirty();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
  }

  public toggleEntityAsGradingContour(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || !ent.closed) {
      this.ctx.setStatus('多级放坡基准设计轮廓必须为闭合多段线');
      return;
    }

    if (this.ctx.activeGradingEntityId === entityId) {
      this.cadEngine.setEntityRole(entityId, 'general');
      this.ctx.activeGradingEntityId = null;
      this.ctx.customGradingPolygon = [];
      this.ctx.viewport.updateGradingOverlayLines([], []);
      this.ctx.setStatus(`已取消 [${ent.name}] 的放坡基准轮廓绑定`);
    } else {
      if (this.ctx.activeGradingEntityId) {
        this.cadEngine.setEntityRole(this.ctx.activeGradingEntityId, 'general');
      }
      this.ctx.activeGradingEntityId = entityId;
      this.cadEngine.setEntityRole(entityId, 'grading');
      this.ctx.customGradingPolygon = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
      this.ctx.viewport.updateGradingOverlayLines(this.ctx.customGradingPolygon, []);
      const usePolyZChk = document.getElementById(
        'chk-grade-use-poly-z'
      ) as HTMLInputElement | null;
      if (usePolyZChk) {
        usePolyZChk.checked = ent.kind === '3DPOLY';
      }
      this.ctx.setStatus(
        `已将 [${ent.name}] 设为多级放坡基准设计轮廓 (${this.ctx.customGradingPolygon.length} 个轮廓节点)`
      );
    }
    this.syncCadEntitiesToViewport();
    this.updateBusinessBindingBadges();
    this.ctx.markProjectDirty();
    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
  }

  public async applyEntityAsBreakline(entityId: string): Promise<void> {
    if (this.ctx.activeEditSlot === null) {
      this.ctx.setStatus('请先导入并选择一个目标编辑期数后再嵌入特征线');
      return;
    }
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent) return;

    const pts = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
    if (ent.closed && pts.length >= 3) pts.push([...pts[0]]);
    if (pts.length < 2) {
      this.ctx.setStatus('特征线至少需要 2 个有效顶点');
      return;
    }

    try {
      const interpolateFromTin = ent.kind === 'PLINE';
      await this.ctx.bridge.insertBreakline(
        this.ctx.activeEditSlot,
        pts,
        201,
        interpolateFromTin
      );
      await this.ctx.viewport.getTinManager(this.ctx.activeEditSlot)?.syncDirtyTiles();
      await this.hooks.onRefreshHistoryButtons();
      this.cadEngine.setEntityRole(entityId, 'breakline');
      this.ctx.setStatus(
        `已将 [${ent.name}] (${pts.length} 节点) 嵌入当前编辑期三角网并锁定约束特征边`
      );
    } catch (err) {
      this.ctx.reportError('CAD', `将 [${ent.name}] 嵌入特征线失败`, err, {
        slot: this.ctx.activeEditSlot,
        pointCount: pts.length,
      });
    }
  }

  public async applyEntityAsTinClip(entityId: string): Promise<void> {
    if (this.ctx.activeEditSlot === null) {
      this.ctx.setStatus('请先导入并选择一个目标编辑期数后再执行多边形裁剪');
      return;
    }
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || !ent.closed) {
      this.ctx.setStatus('三角网裁剪边界必须为闭合多段线');
      return;
    }

    const pts = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
    if (pts.length < 3) {
      this.ctx.setStatus('裁剪多边形至少需要 3 个顶点');
      return;
    }

    try {
      await this.ctx.bridge.clipByPolygon(this.ctx.activeEditSlot, pts, true);
      await this.ctx.viewport.getTinManager(this.ctx.activeEditSlot)?.syncDirtyTiles();
      await this.hooks.onRefreshHistoryButtons();
      this.cadEngine.setEntityRole(entityId, 'clip');
      this.ctx.notifyExplorerChanged();
      this.ctx.setStatus(`已按闭合多段线 [${ent.name}] 完成当前编辑期三角网平滑裁剪`);
    } catch (err) {
      this.ctx.reportError('CAD', `按 [${ent.name}] 裁剪三角网失败`, err, {
        slot: this.ctx.activeEditSlot,
        pointCount: pts.length,
      });
    }
  }

  private createCadEngine(): CadCommandEngine {
    return new CadCommandEngine({
      getRtcOrigin: () => this.ctx.masterRtcOrigin ?? [0, 0, 0],
      getActiveTinSlot: () => this.ctx.selectedCadTinSlot ?? this.ctx.activeEditSlot,
      getFallbackLocalZ: () =>
        this.ctx.periods.length > 0 ? 0.5 * (this.ctx.globalMinZ + this.ctx.globalMaxZ) : 0.0,
      getSnapRadiusWorld: () => this.ctx.viewport.getWorldSnapRadius(),
      queryTinElevation: (slot, localX, localY) =>
        this.ctx.bridge.queryElevationAt(slot, localX, localY),
      selectTinTrianglesInScreenRect: async (slot, rect) => {
        const planes = this.ctx.viewport.computeSelectionBoxFrustum4Planes(rect);
        return this.ctx.bridge.selectTinTrianglesInFrustum(
          slot,
          planes,
          rect.mode === 'crossing',
          100000
        );
      },
      pickTinTriangleAtScreen: (slot, screenX, screenY) =>
        this.ctx.viewport.pickTinTriangleAtOffset(slot, screenX, screenY),
      eraseTinTargets: async (trianglesBySlot, wholeTinSlots) => {
        let deletedTriangles = 0;
        let clearedTins = 0;
        const mutatedSlots = new Set<SlotId>();

        for (const slot of wholeTinSlots) {
          await this.ctx.bridge.clearTinSurface(slot);
          mutatedSlots.add(slot);
          ++clearedTins;
        }
        for (const [slot, triIds] of trianglesBySlot.entries()) {
          if (mutatedSlots.has(slot) || triIds.length === 0) continue;
          const cnt = await this.ctx.bridge.deleteTinTriangles(slot, triIds);
          deletedTriangles += cnt;
          mutatedSlots.add(slot);
        }
        for (const slot of mutatedSlots) {
          await this.hooks.onTinMutatedFullRebuild(slot);
        }
        return { deletedTriangles, clearedTins };
      },
      onLog: (entry) => this.appendCadCommandLog(entry),
      onPromptChanged: (promptText, keywords, activeCmd) =>
        this.updateCadPromptBar(promptText, keywords, activeCmd),
      onPreviewChanged: (preview) => {
        this.ctx.viewport.setCadPreview(preview);
        this.updateCadCursorHud(preview.active ? preview.cursorHudText : '');
      },
      onSnapChanged: (snap) => this.ctx.viewport.setCadSnapIndicator(snap),
      onEntitiesChanged: (_entities, _selectedId, isMutation) => {
        if (!this.cadEngine) return;
        this.cleanupDeletedEntityBindings();
        this.syncCadEntitiesToViewport();
        this.updateBusinessBindingBadges();
        if (isMutation) {
          this.ctx.markProjectDirty();
        }
        this.ctx.notifyExplorerChanged();
        if (this.ctx.inspectorTarget.kind === 'cad_entity') {
          this.ctx.notifyInspectorChanged();
        }
      },
      onSelectionChanged: (selection, summary) => {
        if (!this.cadEngine) return;
        this.syncCadEntitiesToViewport();
        this.updateSelectionSummaryBadge(summary);
        this.ctx.notifyExplorerChanged();
        void this.syncTinSelectionHighlightsToViewport(selection);
      },
      onStepElevationPrompt: (req) => this.renderStepElevationFloatingPanel(req),
      onFocusVertexChanged: (pos) => this.ctx.viewport.setCadFocusVertex(pos),
      onModeFlagsChanged: (flags) => {
        const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0;
        const cfg = this.cadEngine ? this.cadEngine.getDrawElevationConfig() : null;
        const fallbackLocalZ =
          cfg && cfg.mode === 'uniform'
            ? cfg.uniformGlobalZ - rtcZ
            : this.ctx.periods.length > 0
              ? 0.5 * (this.ctx.globalMinZ + this.ctx.globalMaxZ)
              : 0.0;
        this.ctx.viewport.setCadInteractionMode(
          flags.drawingActive,
          flags.selectionCommandActive,
          flags.forcedBoxMode,
          fallbackLocalZ
        );

        const orthoBtn = document.getElementById('btn-cad-ortho');
        if (orthoBtn) {
          orthoBtn.classList.toggle('active', flags.ortho);
          orthoBtn.textContent = `F8 正交: ${flags.ortho ? '开' : '关'}`;
        }
        const osnapBtn = document.getElementById('btn-cad-osnap');
        if (osnapBtn) {
          osnapBtn.classList.toggle('active', flags.osnap);
          osnapBtn.textContent = `F3 捕捉: ${flags.osnap ? '开' : '关'}`;
        }
        if (!flags.drawingActive) {
          this.updateCadCursorHud('');
        }
      },
    });
  }

  private async syncTinSelectionHighlightsToViewport(selection: CadSelectionSet): Promise<void> {
    const seq = ++this.highlightSyncSeq;

    const wholeBoxes: Array<{ min: [number, number, number]; max: [number, number, number] }> = [];
    for (const slot of selection.wholeTinSlots) {
      const p = this.ctx.findPeriodBySlot(slot);
      if (p) wholeBoxes.push({ min: p.datSummary.localMin, max: p.datSummary.localMax });
    }
    this.ctx.viewport.setWholeTinSelectedBounds(wholeBoxes);

    const allXyz: number[] = [];
    let budget = MAX_HIGHLIGHT_TRIANGLES_PER_FRAME;
    for (const [slot, triSet] of selection.tinTrianglesBySlot.entries()) {
      if (selection.wholeTinSlots.has(slot) || triSet.size === 0 || budget <= 0) continue;
      const ids = Array.from(triSet).slice(0, budget);
      budget -= ids.length;
      try {
        const xyz = await this.ctx.bridge.getTinTrianglesXyz(slot, ids);
        if (seq !== this.highlightSyncSeq) return;
        for (let i = 0; i < xyz.length; ++i) allXyz.push(xyz[i]);
      } catch (err) {
        this.ctx.reportError('SELECT', '获取选中三角形高亮几何失败', err, {
          slot,
          count: ids.length,
        });
      }
    }

    if (seq === this.highlightSyncSeq) {
      this.ctx.viewport.setSelectedTinTrianglesHighlight(allXyz);
    }
  }

  private updateSelectionSummaryBadge(sum: CadSelectionSummary): void {
    const el = document.getElementById('hud-selection-badge');
    if (!el) return;
    if (sum.totalCount === 0) {
      el.style.display = 'none';
      return;
    }
    const parts: string[] = [];
    if (sum.pointCount > 0) parts.push(`${sum.pointCount}高程点`);
    if (sum.plineCount > 0) parts.push(`${sum.plineCount}PLINE`);
    if (sum.poly3dCount > 0) parts.push(`${sum.poly3dCount}3DPOLY`);
    if (sum.triangleCount > 0) parts.push(`${sum.triangleCount}三角形`);
    if (sum.wholeTinCount > 0) parts.push(`${sum.wholeTinCount}整幅三角网`);
    el.textContent = `已选 ${sum.totalCount} 项: ${parts.join(' / ')} (Delete/E 删除, Esc 取消)`;
    el.style.display = 'inline-block';
  }

  private syncCadEntitiesToViewport(): void {
    if (!this.cadEngine) return;
    this.ctx.viewport.syncCadEntities(
      this.cadEngine.getEntities(),
      this.cadEngine.getSelectedEntityId(),
      this.cadEngine.getSelectionSet().entityIds,
      this.ctx.activeRoiEntityId,
      this.ctx.activeGradingEntityId,
      this.ctx.activeAlignmentEntityId
    );
  }

  private cleanupDeletedEntityBindings(): void {
    if (!this.cadEngine) return;
    if (
      this.ctx.activeRoiEntityId &&
      !this.cadEngine.getEntityById(this.ctx.activeRoiEntityId)
    ) {
      this.ctx.activeRoiEntityId = null;
    }
    if (
      this.ctx.activeAlignmentEntityId &&
      !this.cadEngine.getEntityById(this.ctx.activeAlignmentEntityId)
    ) {
      this.ctx.activeAlignmentEntityId = null;
    }
    if (
      this.ctx.activeGradingEntityId &&
      !this.cadEngine.getEntityById(this.ctx.activeGradingEntityId)
    ) {
      this.ctx.activeGradingEntityId = null;
      this.ctx.customGradingPolygon = [];
      this.ctx.viewport.updateGradingOverlayLines([], []);
    }
  }

  private appendCadCommandLog(entry: CadCommandLogEntry): void {
    const box = document.getElementById('cad-cmd-history');
    if (!box) return;
    const line = document.createElement('div');
    line.className = `cad-log-line ${entry.type}`;
    line.textContent = `[${entry.timestamp}] ${entry.text}`;
    box.appendChild(line);
    while (box.children.length > 120) {
      box.removeChild(box.firstChild as ChildNode);
    }
    box.scrollTop = box.scrollHeight;
  }

  private updateCadPromptBar(
    promptText: string,
    keywords: CadCommandKeyword[],
    activeCommandName: string | null
  ): void {
    const badge = document.getElementById('cad-cmd-active-badge');
    if (badge) {
      badge.textContent = activeCommandName ?? '就绪';
      badge.classList.toggle('running', activeCommandName !== null);
    }
    const promptEl = document.getElementById('cad-cmd-prompt-text');
    if (promptEl) promptEl.textContent = promptText;

    document.getElementById('btn-cmd-select')?.classList.toggle('active', activeCommandName === 'SELECT');
    document.getElementById('btn-cmd-erase')?.classList.toggle('active', activeCommandName === 'ERASE');
    document.getElementById('btn-cmd-point')?.classList.toggle('active', activeCommandName === 'POINT');
    document.getElementById('btn-cmd-pline')?.classList.toggle('active', activeCommandName === 'PLINE');
    document.getElementById('btn-cmd-3dpoly')?.classList.toggle('active', activeCommandName === '3DPOLY');

    const kwContainer = document.getElementById('cad-cmd-keywords');
    if (kwContainer) {
      kwContainer.innerHTML = '';
      for (const kw of keywords) {
        const pill = document.createElement('button');
        pill.className = 'cad-kw-pill';
        pill.textContent = kw.label;
        pill.title = kw.hint;
        pill.addEventListener('click', () => void this.cadEngine.triggerKeyword(kw.key));
        kwContainer.appendChild(pill);
      }
    }
  }

  private updateCadCursorHud(text: string): void {
    const hud = document.getElementById('cad-cursor-hud');
    const container = document.querySelector('.viewport-container');
    if (!hud || !container) return;

    if (!text) {
      hud.style.display = 'none';
      return;
    }
    const rect = container.getBoundingClientRect();
    const x = Math.max(12, Math.min(rect.width - 280, this.lastMouseClientX - rect.left + 16));
    const y = Math.max(12, Math.min(rect.height - 64, this.lastMouseClientY - rect.top - 30));
    hud.style.left = `${x}px`;
    hud.style.top = `${y}px`;
    hud.textContent = text;
    hud.style.display = 'block';
  }

  private renderStepElevationFloatingPanel(req: CadStepElevationRequest | null): void {
    const panel = document.getElementById('cad-step-elev-panel');
    if (!panel) return;
    if (!req) {
      panel.style.display = 'none';
      return;
    }

    panel.style.display = 'flex';
    const titleEl = document.getElementById('step-elev-title');
    const progEl = document.getElementById('step-elev-progress');
    const coordsEl = document.getElementById('step-elev-coords');
    const tinValEl = document.getElementById('step-elev-tin-val');
    const inpEl = document.getElementById('inp-step-global-z') as HTMLInputElement | null;
    const allTinBtn = document.getElementById('btn-step-all-tin') as HTMLButtonElement | null;
    const prevBtn = document.getElementById('btn-step-prev') as HTMLButtonElement | null;
    const stepTinSel = document.getElementById('sel-step-tin-slot') as HTMLSelectElement | null;

    if (titleEl) titleEl.textContent = req.title;
    if (progEl) {
      progEl.textContent =
        req.totalVertices !== null
          ? `节点 ${req.vertexIndex + 1} / ${req.totalVertices}`
          : req.source === 'draw_point'
            ? '高程点'
            : `第 ${req.vertexIndex + 1} 节点`;
    }
    if (coordsEl) {
      coordsEl.textContent = `大地坐标: E = ${req.geodeticE.toFixed(3)} m, N = ${req.geodeticN.toFixed(3)} m`;
    }
    if (tinValEl) {
      tinValEl.textContent =
        req.sampledTinGlobalZ !== null
          ? `三角网高程: ${req.sampledTinGlobalZ.toFixed(3)} m`
          : '三角网高程: 该点位于三角网外';
    }
    if (stepTinSel && req.sampledSlot !== null) {
      stepTinSel.value = String(req.sampledSlot);
    }
    if (allTinBtn) {
      allTinBtn.style.display = req.source === 'convert_pline' ? 'inline-block' : 'none';
    }
    if (prevBtn) {
      prevBtn.disabled = req.source === 'convert_pline' && req.vertexIndex === 0;
    }
    if (inpEl) {
      inpEl.value = req.suggestedGlobalZ.toFixed(3);
      window.setTimeout(() => {
        inpEl.focus();
        inpEl.select();
      }, 0);
    }
  }

  private closeConvertModal(): void {
    this.pendingConvertEntityId = null;
    const modal = document.getElementById('modal-convert-3dpoly');
    if (modal) modal.style.display = 'none';
  }

  private refreshConvertModalFieldVisibility(): void {
    const mode =
      ((document.getElementById('sel-conv-mode') as HTMLSelectElement | null)
        ?.value as CadElevationMode) ?? 'tin';
    const rowTin = document.getElementById('row-conv-tin-slot');
    const rowUni = document.getElementById('row-conv-uniform-z');
    const rowDen = document.getElementById('row-conv-densify');
    if (rowTin) rowTin.style.display = mode === 'uniform' ? 'none' : 'block';
    if (rowUni) rowUni.style.display = mode === 'uniform' ? 'block' : 'none';
    if (rowDen) rowDen.style.display = mode === 'tin' ? 'block' : 'none';
  }

  private async confirmConvertModal(): Promise<void> {
    if (!this.pendingConvertEntityId) return;
    const entityId = this.pendingConvertEntityId;

    const mode =
      ((document.getElementById('sel-conv-mode') as HTMLSelectElement | null)
        ?.value as CadElevationMode) ?? 'tin';
    const slotStr =
      (document.getElementById('sel-conv-tin-slot') as HTMLSelectElement | null)?.value ?? '';
    const parsedSlot = Number.parseInt(slotStr, 10);
    const uniformZ = Number.parseFloat(
      (document.getElementById('inp-conv-uniform-z') as HTMLInputElement | null)?.value ?? '100'
    );
    const arcStep = Number.parseFloat(
      (document.getElementById('inp-conv-arc-step') as HTMLInputElement | null)?.value ?? '1.0'
    );
    const densifyStep = Number.parseFloat(
      (document.getElementById('inp-conv-densify-step') as HTMLInputElement | null)?.value ?? '2.0'
    );
    const keepOrig =
      (document.getElementById('chk-conv-keep-orig') as HTMLInputElement | null)?.checked ?? true;

    const options: CadConvertTo3DOptions = {
      elevationMode: mode,
      uniformGlobalZ: Number.isFinite(uniformZ) ? uniformZ : 100.0,
      tinSlot: Number.isInteger(parsedSlot) ? parsedSlot : null,
      arcTessellateStepM: Number.isFinite(arcStep) && arcStep >= 0.1 ? arcStep : 1.0,
      terrainDensifyStepM: Number.isFinite(densifyStep) && densifyStep >= 0 ? densifyStep : 0.0,
      keepOriginal: keepOrig,
    };

    this.closeConvertModal();
    await this.cadEngine.convertPlineTo3DPoly(entityId, options);
  }
}

