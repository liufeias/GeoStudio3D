/**
 * @file cad_controller.ts
 * @brief AutoCAD 兼容 PLINE / 3DPOLY 交互控制器、命令行 UI、逐节点高程向导与工程矢量绑定管理
 *
 * 职责范围（高内聚模块化拆分）：
 *   1. 封装并驱动 `CadCommandEngine`，提供与 AutoCAD 一致的命令行输入、关键字胶囊、
 *      `F8` 正交、`F3` 对象捕捉、`Enter/Space` 确认/重复命令与 `Esc` 取消热键；
 *   2. 管理逐节点高程采集浮窗（手动输值 / 一键采三角网高程 / 回退上点 / 剩余全采三角网）；
 *   3. 管理 `PLINE` 转 `3DPOLY` 配置弹窗（统一高程 / 三角网自动采集贴合 / 逐节点手动输入）；
 *   4. 将持久化矢量线一键绑定至土方算量范围线 (ROI)、三角网强制特征线、三角网裁剪边界与多级放坡轮廓。
 */

import { CadCommandEngine, CadCommandLogEntry } from '../cad/cad_command_engine';
import {
  CadCommandKeyword,
  CadConvertTo3DOptions,
  CadElevationMode,
  CadStepElevationRequest,
  computeEntityMetrics,
} from '../cad/cad_types';
import { SlotId } from '../types/geo_protocol';
import { AppSharedContext } from './app_state';

export interface CadControllerHooks {
  onResetToolToOrbit: () => void;
  onUndoTin: () => Promise<void>;
  onRedoTin: () => Promise<void>;
  onRefreshHistoryButtons: () => Promise<void>;
}

export class CadController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: CadControllerHooks;
  private readonly cadEngine: CadCommandEngine;

  private pendingConvertEntityId: string | null = null;
  private lastMouseClientX = 0;
  private lastMouseClientY = 0;

  constructor(ctx: AppSharedContext, hooks: CadControllerHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
    this.cadEngine = this.createCadEngine();
  }

  public getEngine(): CadCommandEngine {
    return this.cadEngine;
  }

  public cancelDrawingIfActive(silent = true): void {
    if (this.cadEngine.isDrawingActive()) {
      this.cadEngine.cancelActiveCommand(silent);
    }
  }

  public setUniformGlobalElevation(globalH: number): void {
    this.cadEngine.setUniformGlobalElevation(globalH);
  }

  public setTinSampleSlot(slot: SlotId | null): void {
    this.cadEngine.setTinSampleSlot(slot);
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

  /**
   * 提取当前绑定作为土方算量 ROI 的闭合矢量多边形
   */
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
   * 实时提取当前绑定作为多级放坡基准轮廓的离散多边形（确保 PLINE 转 3DPOLY 后立刻生效）
   */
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
    const startPline = (): void => {
      this.hooks.onResetToolToOrbit();
      this.cadEngine.startPlineCommand();
      (document.getElementById('cad-cmd-input') as HTMLInputElement | null)?.focus();
    };
    const start3DPoly = (): void => {
      this.hooks.onResetToolToOrbit();
      this.cadEngine.start3DPolyCommand();
      (document.getElementById('cad-cmd-input') as HTMLInputElement | null)?.focus();
    };

    document.getElementById('btn-cmd-pline')?.addEventListener('click', startPline);
    document.getElementById('btn-panel-pline')?.addEventListener('click', startPline);
    document.getElementById('btn-cmd-3dpoly')?.addEventListener('click', start3DPoly);
    document.getElementById('btn-panel-3dpoly')?.addEventListener('click', start3DPoly);

    document.getElementById('btn-clear-cad')?.addEventListener('click', () => {
      if (this.cadEngine.getEntities().length === 0) return;
      if (window.confirm('确定清空全部已绘制的 PLINE / 3DPOLY 矢量多段线吗？')) {
        this.cadEngine.clearAllEntities();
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
      }
    });

    // AutoCAD 底部命令行回车与空格提交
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
        this.cadEngine.cancelActiveCommand();
      }
    });

    // 逐节点高程采集浮窗交互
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
            if (sampled !== null) {
              void this.cadEngine.submitStepElevation(sampled);
            }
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
          if (sampled !== null) {
            void this.cadEngine.submitStepElevation(sampled);
          }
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

    // PLINE -> 3DPOLY 转换配置弹窗事件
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

    // 清除 ROI 与放坡轮廓绑定
    document.getElementById('btn-clear-ew-roi')?.addEventListener('click', () => {
      if (this.ctx.activeRoiEntityId) {
        this.cadEngine.setEntityRole(this.ctx.activeRoiEntityId, 'general');
      }
      this.ctx.activeRoiEntityId = null;
      this.syncCadEntitiesToViewport();
      this.updateBusinessBindingBadges();
      this.ctx.setStatus('已清除土方算量范围线，恢复计算两期全部重叠区域');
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
      this.ctx.setStatus('已清除自定义放坡轮廓，恢复默认测区中心矩形');
    });

    // 全局 AutoCAD 键盘调度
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
        if (this.cadEngine.isDrawingActive()) {
          e.preventDefault();
          this.cadEngine.cancelActiveCommand();
          return;
        }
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

    const grLbl = document.getElementById('lbl-grade-poly-status');
    const clearGrBtn = document.getElementById('btn-clear-grade-poly');
    const grEnt = this.ctx.activeGradingEntityId
      ? this.cadEngine.getEntityById(this.ctx.activeGradingEntityId)
      : undefined;
    if (grLbl) {
      if (grEnt) {
        grLbl.textContent = `设计轮廓: ${grEnt.name}`;
      } else if (this.ctx.customGradingPolygon.length >= 3) {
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

  public renderCadEntitiesList(): void {
    const entities = this.cadEngine.getEntities();
    const selectedId = this.cadEngine.getSelectedEntityId();
    const countEl = document.getElementById('lbl-cad-count');
    if (countEl) countEl.textContent = String(entities.length);

    const container = document.getElementById('cad-entities-list');
    if (!container) return;

    if (entities.length === 0) {
      container.innerHTML =
        '<div class="empty-period-hint">尚未绘制矢量线。可使用 PLINE / 3DPOLY 绘制边界或特征线，支持 PLINE 转 3DPOLY 并一键用于算量范围、特征线嵌入、裁剪或放坡。</div>';
      return;
    }

    const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0;
    container.innerHTML = '';

    for (const ent of entities) {
      const metrics = computeEntityMetrics(ent, 1.0);
      const isSelected = ent.id === selectedId;
      const isRoi = ent.id === this.ctx.activeRoiEntityId;
      const isGrading = ent.id === this.ctx.activeGradingEntityId;

      const card = document.createElement('div');
      card.className = `cad-entity-card${isSelected ? ' selected' : ''}`;
      card.addEventListener('click', (e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (tag === 'BUTTON' || tag === 'INPUT') return;
        this.cadEngine.selectEntity(ent.id);
      });

      const header = document.createElement('div');
      header.className = 'cad-entity-header';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'period-title-wrap';

      const visChk = document.createElement('input');
      visChk.type = 'checkbox';
      visChk.checked = ent.visible;
      visChk.title = '显示/隐藏该多段线';
      visChk.addEventListener('change', () => {
        this.cadEngine.setEntityVisible(ent.id, visChk.checked);
      });

      const kindBadge = document.createElement('span');
      kindBadge.className = `cad-kind-badge ${ent.kind === 'PLINE' ? 'pline' : 'poly3d'}`;
      kindBadge.textContent = ent.kind;

      const nameEl = document.createElement('span');
      nameEl.className = 'period-name';
      nameEl.textContent = ent.name;
      nameEl.title = `${ent.name}\n双击可自定义重命名`;
      nameEl.addEventListener('dblclick', () => {
        const renamed = window.prompt('请输入该矢量线的新名称:', ent.name);
        if (renamed && renamed.trim().length > 0) {
          this.cadEngine.renameEntity(ent.id, renamed);
        }
      });

      titleWrap.appendChild(visChk);
      titleWrap.appendChild(kindBadge);
      titleWrap.appendChild(nameEl);
      header.appendChild(titleWrap);

      if (isRoi) {
        const rb = document.createElement('span');
        rb.className = 'cad-role-badge';
        rb.textContent = '算量ROI';
        header.appendChild(rb);
      } else if (isGrading) {
        const gb = document.createElement('span');
        gb.className = 'cad-role-badge';
        gb.textContent = '放坡轮廓';
        header.appendChild(gb);
      }
      card.appendChild(header);

      const meta = document.createElement('div');
      meta.className = 'period-meta';
      const minH = (rtcZ + metrics.minLocalZ).toFixed(2);
      const maxH = (rtcZ + metrics.maxLocalZ).toFixed(2);
      const zSummary = ent.kind === 'PLINE' ? `H=${minH}m` : `H=${minH}~${maxH}m`;
      const areaSummary = ent.closed ? ` | 面积 ${metrics.area2D.toFixed(1)}m²` : '';
      meta.textContent = `${metrics.vertexCount}点 | 长 ${metrics.length3D.toFixed(1)}m${areaSummary} | ${zSummary}`;
      card.appendChild(meta);

      const actions = document.createElement('div');
      actions.className = 'cad-entity-actions';

      if (ent.kind === 'PLINE') {
        const btnConv = document.createElement('button');
        btnConv.className = 'btn btn-xs btn-cad';
        btnConv.textContent = '转3DPOLY';
        btnConv.title = '将此二维多段线转换为三维多段线（支持统一高程/三角网采集/逐节点输入）';
        btnConv.addEventListener('click', () => this.openConvertModal(ent.id));
        actions.appendChild(btnConv);
      }

      const btnRoi = document.createElement('button');
      btnRoi.className = 'btn btn-xs';
      btnRoi.textContent = isRoi ? '取消ROI' : '算量范围';
      btnRoi.disabled = !ent.closed;
      btnRoi.addEventListener('click', () => this.toggleEntityAsEarthworkRoi(ent.id));
      actions.appendChild(btnRoi);

      const btnBreak = document.createElement('button');
      btnBreak.className = 'btn btn-xs';
      btnBreak.textContent = '特征线';
      btnBreak.addEventListener('click', () => void this.applyEntityAsBreakline(ent.id));
      actions.appendChild(btnBreak);

      const btnClip = document.createElement('button');
      btnClip.className = 'btn btn-xs';
      btnClip.textContent = '裁剪TIN';
      btnClip.disabled = !ent.closed;
      btnClip.addEventListener('click', () => void this.applyEntityAsTinClip(ent.id));
      actions.appendChild(btnClip);

      const btnGrade = document.createElement('button');
      btnGrade.className = 'btn btn-xs';
      btnGrade.textContent = isGrading ? '取消放坡' : '放坡轮廓';
      btnGrade.disabled = !ent.closed;
      btnGrade.addEventListener('click', () => this.toggleEntityAsGradingContour(ent.id));
      actions.appendChild(btnGrade);

      const btnDel = document.createElement('button');
      btnDel.className = 'btn btn-xs btn-danger-ghost';
      btnDel.textContent = '删除';
      btnDel.addEventListener('click', () => this.cadEngine.deleteEntity(ent.id));
      actions.appendChild(btnDel);

      card.appendChild(actions);
      container.appendChild(card);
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
      onLog: (entry) => this.appendCadCommandLog(entry),
      onPromptChanged: (promptText, keywords, activeCmd) =>
        this.updateCadPromptBar(promptText, keywords, activeCmd),
      onPreviewChanged: (preview) => {
        this.ctx.viewport.setCadPreview(preview);
        this.updateCadCursorHud(preview.active ? preview.cursorHudText : '');
      },
      onSnapChanged: (snap) => {
        this.ctx.viewport.setCadSnapIndicator(snap);
      },
      onEntitiesChanged: () => {
        this.cleanupDeletedEntityBindings();
        this.syncCadEntitiesToViewport();
        this.renderCadEntitiesList();
        this.updateBusinessBindingBadges();
      },
      onStepElevationPrompt: (req) => this.renderStepElevationFloatingPanel(req),
      onFocusVertexChanged: (pos) => this.ctx.viewport.setCadFocusVertex(pos),
      onModeFlagsChanged: (flags) => {
        const rtcZ = this.ctx.masterRtcOrigin ? this.ctx.masterRtcOrigin[2] : 0;
        const cfg = this.cadEngine?.getDrawElevationConfig();
        const fallbackLocalZ =
          cfg && cfg.mode === 'uniform'
            ? cfg.uniformGlobalZ - rtcZ
            : this.ctx.periods.length > 0
              ? 0.5 * (this.ctx.globalMinZ + this.ctx.globalMaxZ)
              : 0.0;
        this.ctx.viewport.setCadDrawingActive(flags.drawingActive, fallbackLocalZ);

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

  private syncCadEntitiesToViewport(): void {
    this.ctx.viewport.syncCadEntities(
      this.cadEngine.getEntities(),
      this.cadEngine.getSelectedEntityId(),
      this.ctx.activeRoiEntityId,
      this.ctx.activeGradingEntityId
    );
  }

  private cleanupDeletedEntityBindings(): void {
    if (
      this.ctx.activeRoiEntityId &&
      !this.cadEngine.getEntityById(this.ctx.activeRoiEntityId)
    ) {
      this.ctx.activeRoiEntityId = null;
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

    document
      .getElementById('btn-cmd-pline')
      ?.classList.toggle('active', activeCommandName === 'PLINE');
    document
      .getElementById('btn-cmd-3dpoly')
      ?.classList.toggle('active', activeCommandName === '3DPOLY');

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

  private openConvertModal(entityId: string): void {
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

  private toggleEntityAsEarthworkRoi(entityId: string): void {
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
      this.ctx.setStatus(`已将闭合矢量线 [${ent.name}] 设为两期土方算量范围线 (ROI)`);
    }
    this.syncCadEntitiesToViewport();
    this.renderCadEntitiesList();
    this.updateBusinessBindingBadges();
  }

  private toggleEntityAsGradingContour(entityId: string): void {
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
    this.renderCadEntitiesList();
    this.updateBusinessBindingBadges();
  }

  private async applyEntityAsBreakline(entityId: string): Promise<void> {
    if (this.ctx.activeEditSlot === null) {
      this.ctx.setStatus('请先导入并选择一个目标编辑期数后再嵌入特征线');
      return;
    }
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent) return;

    const pts = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
    if (ent.closed && pts.length >= 3) {
      pts.push([...pts[0]]);
    }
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

  private async applyEntityAsTinClip(entityId: string): Promise<void> {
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
      this.ctx.setStatus(`已按闭合多段线 [${ent.name}] 完成当前编辑期三角网平滑裁剪`);
    } catch (err) {
      this.ctx.reportError('CAD', `按 [${ent.name}] 裁剪三角网失败`, err, {
        slot: this.ctx.activeEditSlot,
        pointCount: pts.length,
      });
    }
  }
}

