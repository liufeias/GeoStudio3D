/**
 * @file main.ts
 * @brief GeoStudio 3D 主应用控制器（多期点云三角网 + AutoCAD PLINE/3DPOLY 引擎 + 土方放坡全闭环）
 *
 * 企业级业务与交互特性总览：
 *   1. 【全兼容 AutoCAD 操作体验】：
 *      - 键盘无缝直输：在三维视口中直接键入 `PL` / `PLINE` / `3P` / `3DPOLY`、关键字 (`A/L/C/U/E/T`)、
 *        坐标 (`E,N,H` / `@dE,dN` / `@距离<角度`) 或直接距离数值，自动聚焦命令行并响应；
 *      - 经典热键：`Enter` / `Space` 提交命令或重复上一次绘图命令，`Esc` 取消当前命令或弹窗，
 *        `F8` 切换正交模式，`F3` 切换端点/节点/中点对象捕捉，`Ctrl+Z` / `Ctrl+Y` 撤销重做三角网；
 *      - 画布右键在绘图时直接确认完成绘制（与 AutoCAD 一致），同时全局拦截浏览器原生右键菜单。
 *   2. 【三大高程采集模式与 PLINE -> 3DPOLY 双向协同】：
 *      - 3DPOLY 绘制与 PLINE 转 3DPOLY 均完整支持：
 *          (a) 从任意指定期数三角网数据自动采集高程（支持长边地形贴合加密）；
 *          (b) 指定统一大地高程 H；
 *          (c) 逐节点手动输入高程（每个节点实时显示三角网参考高程，可一键切换采样期数、
 *              一键采三角网高程或手动输入精确值，并支持回退上一节点与剩余节点一键全采三角网）。
 *   3. 【CAD 矢量线直接赋能土方工程核心算量与建模】：
 *      - 闭合 `PLINE` / `3DPOLY` -> 一键设为“两期土方算量范围线 (ROI)”；
 *      - 开放或闭合 `PLINE` / `3DPOLY` -> 一键嵌入当前编辑期三角网作为强制特征线/断裂线
 *        （`3DPOLY` 自动保留其真实三维高程嵌入，`PLINE` 支持贴合原地形或保留自身标高）；
 *      - 闭合 `PLINE` / `3DPOLY` -> 一键平滑裁剪当前编辑期三角网外边界；
 *      - 闭合 `PLINE` / `3DPOLY` -> 一键设为“多级放坡设计基准轮廓”（支持 3DPOLY 变高程放坡）。
 */

import {
  createAutoKernelBridge,
  frontendLogger,
  IGeoKernelBridge,
} from './bridge/kernel_bridge';
import { CadCommandEngine, CadCommandLogEntry } from './cad/cad_command_engine';
import {
  CadCommandKeyword,
  CadConvertTo3DOptions,
  CadElevationMode,
  CadStepElevationRequest,
  computeEntityMetrics,
} from './cad/cad_types';
import {
  GeoViewport3D,
  ViewportCameraMode,
  ViewportPickEvent,
} from './renderer/geo_viewport';
import { TinRenderMode } from './shaders/terrain_tin_shader';
import {
  EarthworkSummary,
  GradingParams,
  PERIOD_COLOR_PALETTE,
  PeriodRecord,
  SlopeStageSpec,
  SlotId,
  SurfaceSlot,
} from './types/geo_protocol';

type EditorToolMode =
  | 'orbit'
  | 'flip-edge'
  | 'edit-z'
  | 'insert-pt'
  | 'delete-pt'
  | 'breakline'
  | 'clip-poly'
  | 'grading-poly';

/**
 * 从跨平台完整文件路径中提取短文件名（自动兼容 Windows 反斜杠与 POSIX 正斜杠）
 */
function extractShortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/**
 * 去除文件扩展名，用于自动生成清晰直观的期数默认名称
 */
function stripFileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

class GeoStudioApplication {
  private readonly bridge: IGeoKernelBridge;
  private readonly viewport: GeoViewport3D;
  private readonly cadEngine: CadCommandEngine;

  // 任意期数工程数据有序集合（按导入顺序维护，支持动态增删任意期数）
  private readonly periods: PeriodRecord[] = [];
  private nextPeriodDisplaySeq = 1;
  private masterRtcOrigin: [number, number, number] | null = null;
  private globalMinZ = -20;
  private globalMaxZ = 120;
  private isImportBusy = false;

  // 当前选中的编辑目标期、两期算量基准/对比期、放坡基准原地面期与 CAD 采样期
  private activeEditSlot: SlotId | null = null;
  private selectedEwBaseSlot: SlotId | null = null;
  private selectedEwTargetSlot: SlotId | null = null;
  private selectedGradingBaseSlot: SlotId | null = null;
  private selectedCadTinSlot: SlotId | null = null;

  // 绑定至工程算量与放坡功能的 CAD 矢量实体 ID
  private activeRoiEntityId: string | null = null;
  private activeGradingEntityId: string | null = null;
  private pendingConvertEntityId: string | null = null;

  private activeTool: EditorToolMode = 'orbit';
  private draftVertices: Array<[number, number, number]> = [];
  private customGradingPolygon: Array<[number, number, number]> = [];

  private lastMouseClientX = 0;
  private lastMouseClientY = 0;

  // 默认三级边坡参数配置（支持用户在右侧面板动态增删任意级数）
  private gradingStages: SlopeStageSpec[] = [
    { stageHeight: 6.0, slopeRatio: 1.5, bermWidth: 2.0, bermSlopeRatio: -0.02 },
    { stageHeight: 6.0, slopeRatio: 1.75, bermWidth: 2.0, bermSlopeRatio: -0.02 },
    { stageHeight: 10.0, slopeRatio: 2.0, bermWidth: 0.0, bermSlopeRatio: 0.0 },
  ];

  constructor() {
    this.installGlobalProtectionAndErrorHooks();

    const canvas = document.getElementById('gl-canvas') as HTMLCanvasElement;
    this.bridge = createAutoKernelBridge();
    void frontendLogger.initWithBridge(this.bridge);

    this.viewport = new GeoViewport3D(canvas, this.bridge);
    this.cadEngine = this.createCadEngine();

    this.bindViewportEvents();
    this.bindUiEvents();
    this.bindCadAndKeyboardEvents();
    this.syncInitialDisplayControlsToViewport();
    this.renderPeriodLayersList();
    this.syncAllPeriodSelectors();
    this.renderCadEntitiesList();
    this.renderGradingStagesList();
    this.startHudMonitor();

    this.setStatus(
      `内核就绪 (${this.bridge.backendName}) — 可导入多期 .dat 或键入 PLINE / 3DPOLY 绘线`
    );
    frontendLogger.info(
      'APP',
      () => `GeoStudio 3D 主应用初始化完毕 | 后端: ${this.bridge.backendName}`
    );
  }

  /**
   * 安装全局浏览器默认右键菜单防护与未处理异常诊断日志钩子
   */
  private installGlobalProtectionAndErrorHooks(): void {
    const blockContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };
    window.addEventListener('contextmenu', blockContextMenu, { capture: true });
    document.addEventListener('contextmenu', blockContextMenu, { capture: true });

    window.addEventListener('error', (ev: ErrorEvent) => {
      frontendLogger.error(
        'GLOBAL',
        () => `未处理窗口异常: ${ev.message} (${ev.filename}:${ev.lineno}:${ev.colno})`,
        ev.error
      );
    });

    window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
      frontendLogger.error('GLOBAL', '未处理异步 Promise 拒绝异常', ev.reason);
    });
  }

  // ============================================================================
  // 一、AutoCAD PLINE / 3DPOLY 命令引擎初始化与宿主回调桥接
  // ============================================================================

  private createCadEngine(): CadCommandEngine {
    return new CadCommandEngine({
      getRtcOrigin: () => this.masterRtcOrigin ?? [0, 0, 0],
      getActiveTinSlot: () => this.selectedCadTinSlot ?? this.activeEditSlot,
      getFallbackLocalZ: () => {
        if (this.periods.length > 0) {
          return 0.5 * (this.globalMinZ + this.globalMaxZ);
        }
        return 0.0;
      },
      getSnapRadiusWorld: () => this.viewport.getWorldSnapRadius(),
      queryTinElevation: (slot, localX, localY) =>
        this.bridge.queryElevationAt(slot, localX, localY),
      onLog: (entry) => this.appendCadCommandLog(entry),
      onPromptChanged: (promptText, keywords, activeCmd) =>
        this.updateCadPromptBar(promptText, keywords, activeCmd),
      onPreviewChanged: (preview) => {
        this.viewport.setCadPreview(preview);
        this.updateCadCursorHud(preview.active ? preview.cursorHudText : '');
      },
      onSnapChanged: (snap) => {
        this.viewport.setCadSnapIndicator(snap);
      },
      onEntitiesChanged: () => {
        this.cleanupDeletedEntityBindings();
        this.syncCadEntitiesToViewport();
        this.renderCadEntitiesList();
        this.updateBusinessBindingBadges();
      },
      onStepElevationPrompt: (req) => this.renderStepElevationFloatingPanel(req),
      onFocusVertexChanged: (pos) => this.viewport.setCadFocusVertex(pos),
      onModeFlagsChanged: (flags) => {
        const rtcZ = this.masterRtcOrigin ? this.masterRtcOrigin[2] : 0;
        const cfg = this.cadEngine?.getDrawElevationConfig();
        const fallbackLocalZ =
          cfg && cfg.mode === 'uniform'
            ? cfg.uniformGlobalZ - rtcZ
            : this.periods.length > 0
              ? 0.5 * (this.globalMinZ + this.globalMaxZ)
              : 0.0;
        this.viewport.setCadDrawingActive(flags.drawingActive, fallbackLocalZ);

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

  private appendCadCommandLog(entry: CadCommandLogEntry): void {
    const box = document.getElementById('cad-cmd-history');
    if (!box) return;
    const line = document.createElement('div');
    line.className = `cad-log-line ${entry.type}`;
    line.textContent = `[${entry.timestamp}] ${entry.text}`;
    box.appendChild(line);
    // 严格限制命令行历史 DOM 节点上限，确保长时间高频绘图零内存泄漏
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
    if (promptEl) {
      promptEl.textContent = promptText;
    }

    const plineBtn = document.getElementById('btn-cmd-pline');
    const poly3dBtn = document.getElementById('btn-cmd-3dpoly');
    plineBtn?.classList.toggle('active', activeCommandName === 'PLINE');
    poly3dBtn?.classList.toggle('active', activeCommandName === '3DPOLY');

    const kwContainer = document.getElementById('cad-cmd-keywords');
    if (kwContainer) {
      kwContainer.innerHTML = '';
      for (const kw of keywords) {
        const pill = document.createElement('button');
        pill.className = 'cad-kw-pill';
        pill.textContent = kw.label;
        pill.title = kw.hint;
        pill.addEventListener('click', () => {
          void this.cadEngine.triggerKeyword(kw.key);
        });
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
      // 自动聚焦并选中输入框数值，测量员可直接敲入高程按 Enter，或直接按 T 键一键采三角网高程
      window.setTimeout(() => {
        inpEl.focus();
        inpEl.select();
      }, 0);
    }
  }

  private syncCadEntitiesToViewport(): void {
    this.viewport.syncCadEntities(
      this.cadEngine.getEntities(),
      this.cadEngine.getSelectedEntityId(),
      this.activeRoiEntityId,
      this.activeGradingEntityId
    );
  }

  private cleanupDeletedEntityBindings(): void {
    if (this.activeRoiEntityId && !this.cadEngine.getEntityById(this.activeRoiEntityId)) {
      this.activeRoiEntityId = null;
    }
    if (
      this.activeGradingEntityId &&
      !this.cadEngine.getEntityById(this.activeGradingEntityId)
    ) {
      this.activeGradingEntityId = null;
      this.customGradingPolygon = [];
      this.viewport.updateGradingOverlayLines([], []);
    }
  }

  private updateBusinessBindingBadges(): void {
    const roiLbl = document.getElementById('lbl-ew-roi-status');
    const clearRoiBtn = document.getElementById('btn-clear-ew-roi');
    const roiEnt = this.activeRoiEntityId
      ? this.cadEngine.getEntityById(this.activeRoiEntityId)
      : undefined;
    if (roiLbl) {
      roiLbl.textContent = roiEnt
        ? `算量范围(ROI): ${roiEnt.name}`
        : '算量范围: 全部重叠区域';
    }
    if (clearRoiBtn) {
      clearRoiBtn.style.display = roiEnt ? 'inline-block' : 'none';
    }

    const grLbl = document.getElementById('lbl-grade-poly-status');
    const clearGrBtn = document.getElementById('btn-clear-grade-poly');
    const grEnt = this.activeGradingEntityId
      ? this.cadEngine.getEntityById(this.activeGradingEntityId)
      : undefined;
    if (grLbl) {
      if (grEnt) {
        grLbl.textContent = `设计轮廓: ${grEnt.name}`;
      } else if (this.customGradingPolygon.length >= 3) {
        grLbl.textContent = `设计轮廓: 自定义 ${this.customGradingPolygon.length} 边形`;
      } else {
        grLbl.textContent = '设计轮廓: 默认场地矩形';
      }
    }
    if (clearGrBtn) {
      clearGrBtn.style.display =
        grEnt || this.customGradingPolygon.length >= 3 ? 'inline-block' : 'none';
    }
  }

  // ============================================================================
  // 二、CAD 命令行、快捷键、逐节点浮窗与 PLINE 转 3DPOLY 弹窗事件绑定
  // ============================================================================

  private bindCadAndKeyboardEvents(): void {
    const startPline = (): void => {
      this.switchTool('orbit');
      this.cadEngine.startPlineCommand();
      (document.getElementById('cad-cmd-input') as HTMLInputElement | null)?.focus();
    };
    const start3DPoly = (): void => {
      this.switchTool('orbit');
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

    // F8 正交与 F3 对象捕捉状态切换按钮
    document.getElementById('btn-cad-ortho')?.addEventListener('click', () => {
      this.cadEngine.toggleOrtho();
    });
    document.getElementById('btn-cad-osnap')?.addEventListener('click', () => {
      this.cadEngine.toggleOsnap();
    });

    // 绘图高程采集方式配置
    document.getElementById('sel-cad-elev-mode')?.addEventListener('change', (e) => {
      const mode = (e.target as HTMLSelectElement).value as CadElevationMode;
      this.cadEngine.setDrawElevationMode(mode);
    });
    document.getElementById('sel-cad-tin-slot')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.selectedCadTinSlot = Number.isInteger(val) ? val : null;
      this.cadEngine.setTinSampleSlot(this.selectedCadTinSlot);
    });
    document.getElementById('num-cad-uniform-z')?.addEventListener('change', (e) => {
      const h = Number.parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(h)) {
        this.cadEngine.setUniformGlobalElevation(h);
      }
    });

    // AutoCAD 命令行输入框回车与空格提交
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

    // 逐节点高程采集浮窗交互事件
    const stepInput = document.getElementById('inp-step-global-z') as HTMLInputElement | null;
    const submitCurrentStepInput = (): void => {
      if (!stepInput) return;
      const val = Number.parseFloat(stepInput.value);
      if (!Number.isFinite(val)) {
        this.setStatus('请输入有效的数字高程值，或点击“采三角网高程 (T)”');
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
    const convModeSel = document.getElementById('sel-conv-mode') as HTMLSelectElement | null;
    convModeSel?.addEventListener('change', () => this.refreshConvertModalFieldVisibility());
    document.getElementById('btn-conv-close')?.addEventListener('click', () => {
      this.closeConvertModal();
    });
    document.getElementById('btn-conv-cancel')?.addEventListener('click', () => {
      this.closeConvertModal();
    });
    document.getElementById('btn-conv-confirm')?.addEventListener('click', () => {
      void this.confirmConvertModal();
    });

    // 清除 ROI 与放坡轮廓快捷按钮
    document.getElementById('btn-clear-ew-roi')?.addEventListener('click', () => {
      if (this.activeRoiEntityId) {
        this.cadEngine.setEntityRole(this.activeRoiEntityId, 'general');
      }
      this.activeRoiEntityId = null;
      this.syncCadEntitiesToViewport();
      this.updateBusinessBindingBadges();
      this.setStatus('已清除土方算量范围线，恢复计算两期全部重叠区域');
    });

    document.getElementById('btn-clear-grade-poly')?.addEventListener('click', () => {
      if (this.activeGradingEntityId) {
        this.cadEngine.setEntityRole(this.activeGradingEntityId, 'general');
      }
      this.activeGradingEntityId = null;
      this.customGradingPolygon = [];
      this.viewport.updateGradingOverlayLines([], []);
      this.syncCadEntitiesToViewport();
      this.updateBusinessBindingBadges();
      this.setStatus('已清除自定义放坡轮廓，恢复默认测区中心矩形');
    });

    // 全局 AutoCAD 键盘事件调度（F8 / F3 / Esc / Enter / Space / Ctrl+Z / 直接敲命令）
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

      // Esc 优先关闭转换弹窗 -> 取消逐节点浮窗 -> 取消当前绘图命令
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
        if (e.shiftKey) void this.handleRedo();
        else void this.handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        void this.handleRedo();
        return;
      }

      // 若焦点位于表单输入控件内，不劫持常规输入按键
      const target = e.target as HTMLElement | null;
      const isEditingControl =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT');
      if (isEditingControl) {
        return;
      }

      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void this.cadEngine.handleEnterOrSpace();
        return;
      }

      // AutoCAD 动态直输体验：未聚焦输入框时直接敲字母/数字/@，自动转入底部命令行
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && cmdInput) {
        cmdInput.focus();
      }
    });
  }

  // ============================================================================
  // 三、PLINE 转 3DPOLY 配置弹窗控制
  // ============================================================================

  private openConvertModal(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent) return;
    if (ent.kind !== 'PLINE') {
      this.setStatus(`[${ent.name}] 已经是 3DPOLY 三维多段线`);
      return;
    }

    this.pendingConvertEntityId = entityId;
    const lbl = document.getElementById('lbl-conv-source-name');
    if (lbl) {
      const rtcZ = this.masterRtcOrigin ? this.masterRtcOrigin[2] : 0;
      lbl.textContent = `源 PLINE: ${ent.name} (${ent.vertices.length} 顶点, 当前标高 H=${(rtcZ + ent.constantLocalZ).toFixed(2)}m)`;
    }

    const uniformInp = document.getElementById('inp-conv-uniform-z') as HTMLInputElement | null;
    if (uniformInp) {
      const rtcZ = this.masterRtcOrigin ? this.masterRtcOrigin[2] : 0;
      uniformInp.value = (rtcZ + ent.constantLocalZ).toFixed(2);
    }

    this.refreshConvertModalFieldVisibility();
    const modal = document.getElementById('modal-convert-3dpoly');
    if (modal) {
      modal.style.display = 'flex';
    }
  }

  private closeConvertModal(): void {
    this.pendingConvertEntityId = null;
    const modal = document.getElementById('modal-convert-3dpoly');
    if (modal) {
      modal.style.display = 'none';
    }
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

  // ============================================================================
  // 四、CAD 矢量实体清单渲染与一键应用至工程业务（ROI / 特征线 / 裁剪 / 放坡）
  // ============================================================================

  private renderCadEntitiesList(): void {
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

    const rtcZ = this.masterRtcOrigin ? this.masterRtcOrigin[2] : 0;
    container.innerHTML = '';

    for (const ent of entities) {
      const metrics = computeEntityMetrics(ent, 1.0);
      const isSelected = ent.id === selectedId;
      const isRoi = ent.id === this.activeRoiEntityId;
      const isGrading = ent.id === this.activeGradingEntityId;

      const card = document.createElement('div');
      card.className = `cad-entity-card${isSelected ? ' selected' : ''}`;
      card.addEventListener('click', (e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (tag === 'BUTTON' || tag === 'INPUT') {
          return;
        }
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

      // 业务应用操作按钮网格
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
      btnRoi.title = '设为两期土方算量边界范围线 (仅闭合多段线可用)';
      btnRoi.disabled = !ent.closed;
      btnRoi.addEventListener('click', () => this.toggleEntityAsEarthworkRoi(ent.id));
      actions.appendChild(btnRoi);

      const btnBreak = document.createElement('button');
      btnBreak.className = 'btn btn-xs';
      btnBreak.textContent = '特征线';
      btnBreak.title = '嵌入当前编辑期三角网作为强制特征线/断裂线';
      btnBreak.addEventListener('click', () => void this.applyEntityAsBreakline(ent.id));
      actions.appendChild(btnBreak);

      const btnClip = document.createElement('button');
      btnClip.className = 'btn btn-xs';
      btnClip.textContent = '裁剪TIN';
      btnClip.title = '按此闭合多段线平滑裁剪当前编辑期三角网外边界';
      btnClip.disabled = !ent.closed;
      btnClip.addEventListener('click', () => void this.applyEntityAsTinClip(ent.id));
      actions.appendChild(btnClip);

      const btnGrade = document.createElement('button');
      btnGrade.className = 'btn btn-xs';
      btnGrade.textContent = isGrading ? '取消放坡' : '放坡轮廓';
      btnGrade.title = '设为多级放坡基准设计轮廓 (仅闭合多段线可用)';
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

  private toggleEntityAsEarthworkRoi(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || !ent.closed) {
      this.setStatus('土方算量范围线必须为闭合多段线');
      return;
    }

    if (this.activeRoiEntityId === entityId) {
      this.cadEngine.setEntityRole(entityId, 'general');
      this.activeRoiEntityId = null;
      this.setStatus(`已取消 [${ent.name}] 的算量范围线绑定`);
    } else {
      if (this.activeRoiEntityId) {
        this.cadEngine.setEntityRole(this.activeRoiEntityId, 'general');
      }
      this.activeRoiEntityId = entityId;
      this.cadEngine.setEntityRole(entityId, 'roi');
      this.setStatus(`已将闭合矢量线 [${ent.name}] 设为两期土方算量范围线 (ROI)`);
    }
    this.syncCadEntitiesToViewport();
    this.renderCadEntitiesList();
    this.updateBusinessBindingBadges();
  }

  private toggleEntityAsGradingContour(entityId: string): void {
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || !ent.closed) {
      this.setStatus('多级放坡基准设计轮廓必须为闭合多段线');
      return;
    }

    if (this.activeGradingEntityId === entityId) {
      this.cadEngine.setEntityRole(entityId, 'general');
      this.activeGradingEntityId = null;
      this.customGradingPolygon = [];
      this.viewport.updateGradingOverlayLines([], []);
      this.setStatus(`已取消 [${ent.name}] 的放坡基准轮廓绑定`);
    } else {
      if (this.activeGradingEntityId) {
        this.cadEngine.setEntityRole(this.activeGradingEntityId, 'general');
      }
      this.activeGradingEntityId = entityId;
      this.cadEngine.setEntityRole(entityId, 'grading');
      this.customGradingPolygon = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
      this.viewport.updateGradingOverlayLines(this.customGradingPolygon, []);
      const usePolyZChk = document.getElementById(
        'chk-grade-use-poly-z'
      ) as HTMLInputElement | null;
      if (usePolyZChk) {
        usePolyZChk.checked = ent.kind === '3DPOLY';
      }
      this.setStatus(
        `已将 [${ent.name}] 设为多级放坡基准设计轮廓 (${this.customGradingPolygon.length} 个轮廓节点)`
      );
    }
    this.syncCadEntitiesToViewport();
    this.renderCadEntitiesList();
    this.updateBusinessBindingBadges();
  }

  private async applyEntityAsBreakline(entityId: string): Promise<void> {
    if (this.activeEditSlot === null) {
      this.setStatus('请先导入并选择一个目标编辑期数后再嵌入特征线');
      return;
    }
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent) return;

    const pts = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
    if (ent.closed && pts.length >= 3) {
      // 闭合特征线需显式补回起点以锁定最后一条封闭约束边
      pts.push([...pts[0]]);
    }
    if (pts.length < 2) {
      this.setStatus('特征线至少需要 2 个有效顶点');
      return;
    }

    try {
      // 3DPOLY 直接采用其真实三维高程嵌入三角网；PLINE 自动贴合当前三角网表面高程嵌入
      const interpolateFromTin = ent.kind === 'PLINE';
      await this.bridge.insertBreakline(
        this.activeEditSlot,
        pts,
        201,
        interpolateFromTin
      );
      await this.viewport.getTinManager(this.activeEditSlot)?.syncDirtyTiles();
      await this.refreshUndoRedoButtons();
      this.cadEngine.setEntityRole(entityId, 'breakline');
      this.setStatus(
        `已将 [${ent.name}] (${pts.length} 节点) 嵌入当前编辑期三角网并锁定约束特征边`
      );
    } catch (err) {
      frontendLogger.error('CAD', '矢量线嵌入三角网特征线失败', err);
      this.setStatus(`嵌入特征线失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async applyEntityAsTinClip(entityId: string): Promise<void> {
    if (this.activeEditSlot === null) {
      this.setStatus('请先导入并选择一个目标编辑期数后再执行多边形裁剪');
      return;
    }
    const ent = this.cadEngine.getEntityById(entityId);
    if (!ent || !ent.closed) {
      this.setStatus('三角网裁剪边界必须为闭合多段线');
      return;
    }

    const pts = this.cadEngine.getTessellatedEntityPoints(entityId, 1.0);
    if (pts.length < 3) {
      this.setStatus('裁剪多边形至少需要 3 个顶点');
      return;
    }

    try {
      await this.bridge.clipByPolygon(this.activeEditSlot, pts, true);
      await this.viewport.getTinManager(this.activeEditSlot)?.syncDirtyTiles();
      await this.refreshUndoRedoButtons();
      this.cadEngine.setEntityRole(entityId, 'clip');
      this.setStatus(`已按闭合多段线 [${ent.name}] 完成当前编辑期三角网平滑裁剪`);
    } catch (err) {
      frontendLogger.error('CAD', '矢量线裁剪三角网失败', err);
      this.setStatus(`裁剪三角网失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ============================================================================
  // 五、常规显示控制初始化与三维视口交互绑定
  // ============================================================================

  private syncInitialDisplayControlsToViewport(): void {
    const isChecked = (id: string, fallback: boolean): boolean => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      return el ? el.checked : fallback;
    };

    this.viewport.setAllTinSurfaceVisible(isChecked('chk-show-3d-surface', true));
    this.viewport.setAllTinWireframe(isChecked('chk-tin-wireframe', false));
    this.viewport.setAllTinContoursVisible(isChecked('chk-show-contours', true));
    this.viewport.set3DShadingEnabled(isChecked('chk-3d-shading', true));
    this.viewport.setGlobalPointCloudVisible(isChecked('chk-show-pointcloud', true));
    this.viewport.setEdlEnabled(isChecked('chk-edl-enable', true));
    this.viewport.setReferenceGridVisible(isChecked('chk-show-refgrid', true));
    this.viewport.setPointCloudTintMix(isChecked('chk-pc-period-tint', false) ? 0.85 : 0.0);

    const shaderSel = document.getElementById('sel-tin-shader') as HTMLSelectElement | null;
    if (shaderSel) {
      const mode = Number.parseInt(shaderSel.value, 10) as TinRenderMode;
      this.viewport.setAllUserTinRenderMode(mode);
    }

    this.applyContourIntervalFromUi();

    const zExagEl = document.getElementById('rng-z-exaggeration') as HTMLInputElement | null;
    if (zExagEl) {
      const factor = Number.parseFloat(zExagEl.value);
      if (Number.isFinite(factor)) {
        this.viewport.setZExaggeration(factor);
      }
    }
  }

  private setStatus(msg: string): void {
    const el = document.getElementById('hud-status-msg');
    if (el) el.textContent = msg;
  }

  private findPeriodBySlot(slot: SlotId | null): PeriodRecord | undefined {
    if (slot === null) return undefined;
    return this.periods.find((p) => p.slot === slot);
  }

  private recomputeGlobalBounds(): {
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

  private bindViewportEvents(): void {
    this.viewport.onCursorTerrainMove = (localPos, slot) => {
      const coordEl = document.getElementById('hud-cursor-coord');
      if (!coordEl) return;
      if (!localPos) {
        coordEl.textContent = '大地坐标: E = ---, N = ---, H = ---';
        return;
      }
      const rtc = this.masterRtcOrigin ?? [0, 0, 0];
      const period = this.findPeriodBySlot(slot);
      const tag = period ? `[${period.name}] ` : '';
      const easting = (rtc[0] + localPos[0]).toFixed(3);
      const northing = (rtc[1] + localPos[1]).toFixed(3);
      const elev = (rtc[2] + localPos[2]).toFixed(3);
      coordEl.textContent = `${tag}大地坐标: E = ${easting} m, N = ${northing} m, H = ${elev} m`;
    };

    // CAD 绘图事件转发
    this.viewport.onCadPointerMove = (localPos, hitTin, clientX, clientY) => {
      this.lastMouseClientX = clientX;
      this.lastMouseClientY = clientY;
      this.cadEngine.handlePointerMove(localPos, hitTin);
    };

    this.viewport.onCadPointerClick = (localPos, hitTin, button) => {
      void this.cadEngine.handlePointerClick(localPos, hitTin, button);
    };

    // 常规地形与拓扑编辑拾取事件
    this.viewport.onViewportClickPick = (ev: ViewportPickEvent) => {
      if (ev.button === 2 && this.draftVertices.length > 0) {
        void this.commitActivePolylineTool();
        return;
      }
      if (ev.button !== 0 || !ev.hit.hit) return;
      void this.handleTerrainPickAction(ev);
    };
  }

  private async handleTerrainPickAction(ev: ViewportPickEvent): Promise<void> {
    const { hit, slot } = ev;
    const period = this.findPeriodBySlot(slot);
    const periodLabel = period ? period.name : `槽位 ${slot}`;
    const rtcZ = this.masterRtcOrigin ? this.masterRtcOrigin[2] : 0;

    try {
      switch (this.activeTool) {
        case 'orbit': {
          const globalH = (rtcZ + hit.hitLocalPos[2]).toFixed(3);
          this.setStatus(
            `[${periodLabel}] 拾取三角形 #${hit.triangleId} | 最近顶点 #${hit.nearestVertexId} | 大地高程 H = ${globalH} m`
          );
          break;
        }
        case 'flip-edge': {
          await this.bridge.flipTinEdge(slot, hit.triangleId, hit.nearestEdgeSlot, false);
          const updated = (await this.viewport.getTinManager(slot)?.syncDirtyTiles()) ?? 0;
          await this.refreshUndoRedoButtons();
          this.setStatus(`[${periodLabel}] 对角线翻转完成，已增量刷新 ${updated} 个脏瓦片`);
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
            this.setStatus('输入的高程数值非法，已取消修改');
            return;
          }
          await this.bridge.modifyVertexElevation(slot, hit.nearestVertexId, newGlobalZ - rtcZ);
          await this.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
          this.setStatus(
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
            this.setStatus('输入的高程数值非法，已取消插点');
            return;
          }
          const newVid = await this.bridge.insertVertex(
            slot,
            [hit.hitLocalPos[0], hit.hitLocalPos[1], newGlobalZ - rtcZ],
            100
          );
          await this.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
          this.setStatus(`[${periodLabel}] 已插入新顶点 #${newVid} 并恢复局部 Delaunay 拓扑`);
          break;
        }
        case 'delete-pt': {
          await this.bridge.deleteVertex(slot, hit.nearestVertexId);
          await this.viewport.getTinManager(slot)?.syncDirtyTiles();
          await this.refreshUndoRedoButtons();
          this.setStatus(`[${periodLabel}] 已删除顶点 #${hit.nearestVertexId} 并完成局部空腔重剖分`);
          break;
        }
        case 'breakline':
        case 'clip-poly':
        case 'grading-poly': {
          this.draftVertices.push([...hit.hitLocalPos]);
          const closeLoop = this.activeTool !== 'breakline';
          this.viewport.updateDraftPolyline(this.draftVertices, closeLoop);
          this.setStatus(
            `已采集 ${this.draftVertices.length} 个节点（点击“完成并嵌入”或右键结束绘制）`
          );
          break;
        }
      }
    } catch (err) {
      frontendLogger.error('EDIT', () => `地形编辑工具 [${this.activeTool}] 执行失败`, err);
      this.setStatus(`编辑操作失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async commitActivePolylineTool(): Promise<void> {
    const pts = [...this.draftVertices];
    if (pts.length === 0) return;

    const editSlot = this.activeEditSlot;
    try {
      if (this.activeTool === 'breakline') {
        if (editSlot === null) {
          this.setStatus('请先导入并选择一个编辑目标期数');
          return;
        }
        if (pts.length < 2) {
          this.setStatus('特征折线至少需要 2 个顶点');
          return;
        }
        await this.bridge.insertBreakline(editSlot, pts, 201, true);
        await this.viewport.getTinManager(editSlot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.setStatus(`强制特征线 (${pts.length} 节点) 已嵌入当前编辑期三角网并锁定约束边`);
      } else if (this.activeTool === 'clip-poly') {
        if (editSlot === null) {
          this.setStatus('请先导入并选择一个编辑目标期数');
          return;
        }
        if (pts.length < 3) {
          this.setStatus('裁剪多边形至少需要 3 个顶点');
          return;
        }
        await this.bridge.clipByPolygon(editSlot, pts, true);
        await this.viewport.getTinManager(editSlot)?.syncDirtyTiles();
        await this.refreshUndoRedoButtons();
        this.setStatus(`已按 ${pts.length} 边形边界完成当前编辑期三角网平滑裁剪`);
      } else if (this.activeTool === 'grading-poly') {
        if (pts.length < 3) {
          this.setStatus('放坡设计轮廓至少需要 3 个顶点');
          return;
        }
        this.activeGradingEntityId = null;
        this.customGradingPolygon = pts;
        this.viewport.updateGradingOverlayLines(this.customGradingPolygon, []);
        this.updateBusinessBindingBadges();
        this.setStatus(`已锁定 ${pts.length} 边形放坡设计轮廓，请点击“生成放坡与算量”`);
      }
    } catch (err) {
      frontendLogger.error('TOOL', () => `提交绘制工具 [${this.activeTool}] 失败`, err);
      this.setStatus(`执行失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.draftVertices = [];
      this.viewport.updateDraftPolyline([], false);
      this.switchTool('orbit');
    }
  }

  // ============================================================================
  // 六、面板基础 UI 事件绑定
  // ============================================================================

  private applyContourIntervalFromUi(): void {
    const intEl = document.getElementById('num-contour-interval') as HTMLInputElement | null;
    const majEl = document.getElementById('num-contour-major') as HTMLInputElement | null;
    const interval = intEl ? Number.parseFloat(intEl.value) : 1.0;
    const major = majEl ? Number.parseFloat(majEl.value) : 5.0;
    this.viewport.setContourInterval(
      Number.isFinite(interval) && interval >= 0.05 ? interval : 1.0,
      Number.isFinite(major) && major >= 1 ? major : 5.0
    );
  }

  private switchViewModeUi(mode: ViewportCameraMode): void {
    this.viewport.setViewMode(mode);
    document.getElementById('btn-view-3d')?.classList.toggle('active', mode === '3d');
    document.getElementById('btn-view-2d')?.classList.toggle('active', mode === '2d');
    this.setStatus(
      mode === '3d'
        ? '已切换至 3D 立体透视模式（左键自由旋转、右键平移、滚轮缩放）'
        : '已切换至 2D 平面正射俯视模式（北朝上，最适合 AutoCAD 风格精准平面绘线）'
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
      this.setStatus('提示：三维实体表面、三角网格网线与独立等高线均已关闭，请勾选任一显示项');
    } else if (!surf && cont && !wire) {
      this.setStatus('当前已进入纯三维等高线透空显示模式（计曲线亮青、首曲线亮金）');
    } else if (!surf && wire && !cont) {
      this.setStatus('当前已进入纯三角网高亮拓扑格网模式');
    }
  }

  private bindUiEvents(): void {
    document.getElementById('btn-import-periods')?.addEventListener('click', () => {
      void this.handleImportPeriods();
    });
    document.getElementById('btn-quick-add-period')?.addEventListener('click', () => {
      void this.handleImportPeriods();
    });
    document.getElementById('btn-clear-periods')?.addEventListener('click', () => {
      void this.handleClearAllPeriods();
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
      const bounds = this.recomputeGlobalBounds();
      if (bounds) {
        this.viewport.focusOnLocalBounds(bounds.min, bounds.max);
      }
    });

    document.getElementById('chk-layer-grading')?.addEventListener('change', (e) => {
      this.viewport
        .getTinManager(SurfaceSlot.GradingDesignOnly)
        ?.setVisible((e.target as HTMLInputElement).checked);
    });
    document.getElementById('chk-layer-merged')?.addEventListener('change', (e) => {
      this.viewport
        .getTinManager(SurfaceSlot.GradingMergedTerrain)
        ?.setVisible((e.target as HTMLInputElement).checked);
    });

    document.getElementById('chk-show-3d-surface')?.addEventListener('change', (e) => {
      this.viewport.setAllTinSurfaceVisible((e.target as HTMLInputElement).checked);
      this.checkTinChannelsNotice();
    });
    document.getElementById('chk-tin-wireframe')?.addEventListener('change', (e) => {
      this.viewport.setAllTinWireframe((e.target as HTMLInputElement).checked);
      this.checkTinChannelsNotice();
    });
    document.getElementById('chk-show-contours')?.addEventListener('change', (e) => {
      this.viewport.setAllTinContoursVisible((e.target as HTMLInputElement).checked);
      this.checkTinChannelsNotice();
    });
    document.getElementById('chk-3d-shading')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      this.viewport.set3DShadingEnabled(checked);
      this.setStatus(checked ? '已开启三维地形立体浮雕太阳光照' : '已切换为无影平面设色模式');
    });
    document.getElementById('chk-show-pointcloud')?.addEventListener('change', (e) => {
      this.viewport.setGlobalPointCloudVisible((e.target as HTMLInputElement).checked);
      this.viewport.rebalancePointBudgets();
    });
    document.getElementById('chk-edl-enable')?.addEventListener('change', (e) => {
      this.viewport.setEdlEnabled((e.target as HTMLInputElement).checked);
    });
    document.getElementById('chk-show-refgrid')?.addEventListener('change', (e) => {
      this.viewport.setReferenceGridVisible((e.target as HTMLInputElement).checked);
    });
    document.getElementById('chk-pc-period-tint')?.addEventListener('change', (e) => {
      this.viewport.setPointCloudTintMix((e.target as HTMLInputElement).checked ? 0.85 : 0.0);
    });

    document.getElementById('sel-tin-shader')?.addEventListener('change', (e) => {
      const sel = e.target as HTMLSelectElement;
      const mode = Number.parseInt(sel.value, 10) as TinRenderMode;
      this.viewport.setAllUserTinRenderMode(mode);
      const label = sel.options[sel.selectedIndex]?.text ?? '';
      const surfOn = (document.getElementById('chk-show-3d-surface') as HTMLInputElement | null)
        ?.checked;
      this.setStatus(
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
        this.viewport.setZExaggeration(val);
        const lbl = document.getElementById('lbl-z-exaggeration');
        if (lbl) lbl.textContent = `${val.toFixed(1)}x`;
      }
    });

    document.getElementById('rng-point-budget')?.addEventListener('input', (e) => {
      const budget = Number.parseInt((e.target as HTMLInputElement).value, 10);
      this.viewport.setGlobalPointBudget(budget);
      const lbl = document.getElementById('lbl-point-budget');
      if (lbl) lbl.textContent = `${Math.round(budget / 10000)} 万点`;
    });

    document.getElementById('btn-rebuild-active-tin')?.addEventListener('click', () => {
      if (this.activeEditSlot !== null) {
        void this.handleRebuildPeriodTin(this.activeEditSlot);
      } else {
        this.setStatus('请先导入至少一期土方数据后再重建三角网');
      }
    });

    document.getElementById('sel-edit-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      if (Number.isInteger(val)) {
        this.setActiveEditSlot(val);
      }
    });

    document.getElementById('sel-ew-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.selectedEwBaseSlot = Number.isInteger(val) ? val : null;
    });
    document.getElementById('sel-ew-target-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.selectedEwTargetSlot = Number.isInteger(val) ? val : null;
    });
    document.getElementById('btn-swap-ew-periods')?.addEventListener('click', () => {
      const tmp = this.selectedEwBaseSlot;
      this.selectedEwBaseSlot = this.selectedEwTargetSlot;
      this.selectedEwTargetSlot = tmp;
      this.syncAllPeriodSelectors();
    });

    document.getElementById('sel-grading-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.selectedGradingBaseSlot = Number.isInteger(val) ? val : null;
    });

    document.querySelectorAll<HTMLButtonElement>('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tool = (btn.dataset.tool ?? 'orbit') as EditorToolMode;
        if (this.cadEngine.isDrawingActive()) {
          this.cadEngine.cancelActiveCommand(true);
        }
        this.switchTool(tool);
      });
    });
    document.getElementById('btn-commit-poly')?.addEventListener('click', () => {
      void this.commitActivePolylineTool();
    });
    document.getElementById('btn-cancel-poly')?.addEventListener('click', () => {
      this.draftVertices = [];
      this.viewport.updateDraftPolyline([], false);
      this.switchTool('orbit');
    });

    document.getElementById('btn-calc-ew-exact')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(true);
    });
    document.getElementById('btn-calc-ew-grid')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(false);
    });

    document.getElementById('btn-add-stage')?.addEventListener('click', () => {
      this.gradingStages.push({
        stageHeight: 6.0,
        slopeRatio: 1.5,
        bermWidth: 1.5,
        bermSlopeRatio: 0.0,
      });
      this.renderGradingStagesList();
    });
    document.getElementById('btn-draw-grade-poly')?.addEventListener('click', () => {
      if (this.cadEngine.isDrawingActive()) {
        this.cadEngine.cancelActiveCommand(true);
      }
      this.switchTool('grading-poly');
    });
    document.getElementById('btn-run-grading')?.addEventListener('click', () => {
      void this.handleRunSlopeGrading();
    });
  }

  private switchTool(tool: EditorToolMode): void {
    this.activeTool = tool;
    this.draftVertices = [];
    this.viewport.updateDraftPolyline([], false);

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
      orbit: '当前模式：自由旋转/平移/缩放视口，左键点击查询当前目标期三角网精确坐标与高程。',
      'flip-edge': '对角线翻转：左键点击任意三角网边附近，自动检查凸性并翻转共享对角线。',
      'edit-z': '修改点高程：左键点击任意三角网顶点，输入新的大地高程 H 并刷新局部法线。',
      'insert-pt': '插入新测点：左键点击三角形内部，输入高程自动剖分并恢复局部 Delaunay 性质。',
      'delete-pt': '删除顶点：左键点击待删顶点，自动提取星形空腔并局部重剖分三角网。',
      breakline: '绘制特征线：依次左键点击节点，点击“完成并嵌入”锁定约束边（亦可先画 PLINE/3DPOLY 再一键嵌入）。',
      'clip-poly': '多边形裁剪：依次左键点击外边界顶点，完成后自动平滑裁剪多边形外部三角形。',
      'grading-poly': '框选放坡轮廓：依次左键点击轮廓角点，完成后点击“生成放坡与算量”。',
    };
    const hintEl = document.getElementById('lbl-tool-hint');
    if (hintEl) hintEl.textContent = hintMap[tool];
  }

  private setActiveEditSlot(slot: SlotId | null): void {
    this.activeEditSlot = slot;
    this.viewport.setActiveInteractionSlot(slot);
    this.renderPeriodLayersList();
    this.syncAllPeriodSelectors();
    void this.refreshUndoRedoButtons();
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

  // ============================================================================
  // 七、任意期数土方数据批量/增量导入、重建与卸载管理
  // ============================================================================

  private async handleImportPeriods(): Promise<void> {
    if (this.isImportBusy) {
      this.setStatus('当前正在导入点云数据，请稍候完成...');
      return;
    }

    const filePaths = await this.bridge.pickDatFilesDialog(
      '选择一个或多个测绘点云文件（每文件自动建立独立土方期数）',
      true
    );
    if (filePaths.length === 0) return;

    this.isImportBusy = true;
    const { decimationStep, maxEdgeLength } = this.readTinBuildParamsFromUi();
    let successCount = 0;
    const hadAnyBefore = this.periods.length > 0;

    try {
      for (let i = 0; i < filePaths.length; ++i) {
        const filePath = filePaths[i];
        const fileName = extractShortFileName(filePath);
        const periodIdx = this.nextPeriodDisplaySeq++;
        const defaultName = `第${periodIdx}期 · ${stripFileExtension(fileName)}`;
        const colorHex = PERIOD_COLOR_PALETTE[(periodIdx - 1) % PERIOD_COLOR_PALETTE.length];
        const progressTag = filePaths.length > 1 ? `[${i + 1}/${filePaths.length}] ` : '';

        let allocatedSlot: SlotId | null = null;
        try {
          allocatedSlot = await this.bridge.createPeriodSlot();
          this.setStatus(`${progressTag}正在多线程解析 ${defaultName} (${fileName})...`);

          const datSummary = await this.bridge.loadDatFile(allocatedSlot, filePath, 0);

          if (!this.masterRtcOrigin) {
            this.masterRtcOrigin = [...datSummary.rtcOrigin];
            const rtcEl = document.getElementById('hud-rtc-origin');
            if (rtcEl) {
              rtcEl.textContent = `E=${datSummary.rtcOrigin[0].toFixed(0)}, N=${datSummary.rtcOrigin[1].toFixed(0)}, H=${datSummary.rtcOrigin[2].toFixed(0)}`;
            }
            const midGlobalZ =
              datSummary.rtcOrigin[2] +
              0.5 * (datSummary.localMin[2] + datSummary.localMax[2]);
            const elevInput = document.getElementById('num-grade-elev') as HTMLInputElement | null;
            if (elevInput) {
              elevInput.value = (midGlobalZ + 8.0).toFixed(1);
            }
            const cadUniformInp = document.getElementById(
              'num-cad-uniform-z'
            ) as HTMLInputElement | null;
            if (cadUniformInp) {
              cadUniformInp.value = midGlobalZ.toFixed(2);
              this.cadEngine.setUniformGlobalElevation(midGlobalZ);
            }
          }

          const isFirst = this.periods.length === 0;
          const initialOpacity = isFirst ? 1.0 : 0.85;
          const zBias = Math.min(0.018, this.periods.length * 0.003);

          const { octree, tin } = this.viewport.registerPeriodLayer(
            allocatedSlot,
            colorHex,
            initialOpacity,
            zBias
          );

          this.setStatus(
            `${progressTag}${defaultName} 解析完毕 (${datSummary.validPoints.toLocaleString()} 点)，正在构建八叉树...`
          );
          const octreeSummary = await this.bridge.buildOctree(allocatedSlot);
          octree.clearAll();
          octree.setBuilt(true);
          const initialShowPc = isFirst;
          octree.setVisible(initialShowPc);

          this.setStatus(`${progressTag}正在构建 ${defaultName} 分块 Delaunay 三角网...`);
          const tinSummary = await this.bridge.buildTin(
            allocatedSlot,
            decimationStep,
            128.0,
            maxEdgeLength
          );
          tin.clearAll();
          await tin.syncDirtyTiles();
          tin.setVisible(true);

          const record: PeriodRecord = {
            slot: allocatedSlot,
            periodIndex: periodIdx,
            name: defaultName,
            filePath,
            fileName,
            colorHex,
            showPointCloud: initialShowPc,
            showTin: true,
            tinOpacity: initialOpacity,
            decimationStep,
            maxEdgeLength,
            datSummary,
            octreeSummary,
            tinSummary,
          };
          this.periods.push(record);
          ++successCount;

          if (this.activeEditSlot === null) {
            this.activeEditSlot = allocatedSlot;
            this.viewport.setActiveInteractionSlot(allocatedSlot);
          }
          if (this.selectedCadTinSlot === null) {
            this.selectedCadTinSlot = allocatedSlot;
            this.cadEngine.setTinSampleSlot(allocatedSlot);
          }
          if (this.selectedEwBaseSlot === null) {
            this.selectedEwBaseSlot = allocatedSlot;
          } else if (
            this.selectedEwTargetSlot === null ||
            this.selectedEwTargetSlot === this.selectedEwBaseSlot
          ) {
            this.selectedEwTargetSlot = allocatedSlot;
          }
          if (this.selectedGradingBaseSlot === null) {
            this.selectedGradingBaseSlot = allocatedSlot;
          }

          this.recomputeGlobalBounds();
          this.viewport.rebalancePointBudgets();
          this.renderPeriodLayersList();
          this.syncAllPeriodSelectors();
        } catch (err) {
          if (allocatedSlot !== null) {
            this.viewport.removePeriodLayer(allocatedSlot);
            await this.bridge.removePeriodSlot(allocatedSlot).catch(() => undefined);
          }
          frontendLogger.error('IMPORT', () => `导入文件 ${fileName} 失败`, err);
          this.setStatus(
            `导入 ${fileName} 失败: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      if (successCount > 0) {
        const unionBounds = this.recomputeGlobalBounds();
        if (!hadAnyBefore && unionBounds) {
          this.viewport.focusOnLocalBounds(unionBounds.min, unionBounds.max);
        }
        await this.refreshUndoRedoButtons();
        this.setStatus(
          `成功导入 ${successCount} 期数据（共 ${this.periods.length} 期，已统一坐标系，可使用 PLINE / 3DPOLY 绘制范围线与特征线）`
        );
      }
    } finally {
      this.isImportBusy = false;
    }
  }

  private async handleRebuildPeriodTin(slot: SlotId): Promise<void> {
    const period = this.findPeriodBySlot(slot);
    if (!period) return;

    const { decimationStep, maxEdgeLength } = this.readTinBuildParamsFromUi();
    try {
      this.setStatus(
        `正在按 抽稀=${decimationStep}m / 长边裁剪=${maxEdgeLength}m 重建 [${period.name}] 三角网...`
      );
      const tinSummary = await this.bridge.buildTin(slot, decimationStep, 128.0, maxEdgeLength);
      period.decimationStep = decimationStep;
      period.maxEdgeLength = maxEdgeLength;
      period.tinSummary = tinSummary;

      const tinMgr = this.viewport.getTinManager(slot);
      if (tinMgr) {
        tinMgr.clearAll();
        await tinMgr.syncDirtyTiles();
      }

      this.renderPeriodLayersList();
      await this.refreshUndoRedoButtons();
      this.setStatus(
        `[${period.name}] 三角网重建完成: ${tinSummary.tinVertices.toLocaleString()} 顶点, ${tinSummary.tinTriangles.toLocaleString()} 三角形`
      );
    } catch (err) {
      frontendLogger.error('TIN', () => `重建期数槽位 ${slot} 三角网失败`, err);
      this.setStatus(`重建三角网失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleRemovePeriod(slot: SlotId): Promise<void> {
    const idx = this.periods.findIndex((p) => p.slot === slot);
    if (idx < 0) return;

    const removed = this.periods[idx];
    try {
      await this.bridge.removePeriodSlot(slot);
      this.viewport.removePeriodLayer(slot);
      this.periods.splice(idx, 1);

      if (this.periods.length === 0) {
        this.masterRtcOrigin = null;
        this.nextPeriodDisplaySeq = 1;
        this.activeEditSlot = null;
        this.selectedCadTinSlot = null;
        this.cadEngine.setTinSampleSlot(null);
        this.selectedEwBaseSlot = null;
        this.selectedEwTargetSlot = null;
        this.selectedGradingBaseSlot = null;
        const rtcEl = document.getElementById('hud-rtc-origin');
        if (rtcEl) rtcEl.textContent = '未加载';
      } else {
        if (this.activeEditSlot === slot) {
          this.activeEditSlot = this.periods[0].slot;
          this.viewport.setActiveInteractionSlot(this.activeEditSlot);
        }
        if (this.selectedCadTinSlot === slot) {
          this.selectedCadTinSlot = this.periods[0].slot;
          this.cadEngine.setTinSampleSlot(this.selectedCadTinSlot);
        }
        if (this.selectedEwBaseSlot === slot) {
          this.selectedEwBaseSlot = this.periods[0].slot;
        }
        if (this.selectedEwTargetSlot === slot) {
          this.selectedEwTargetSlot =
            this.periods.length > 1 ? this.periods[1].slot : this.periods[0].slot;
        }
        if (this.selectedGradingBaseSlot === slot) {
          this.selectedGradingBaseSlot = this.periods[0].slot;
        }
      }

      this.recomputeGlobalBounds();
      this.viewport.rebalancePointBudgets();
      this.renderPeriodLayersList();
      this.syncAllPeriodSelectors();
      await this.refreshUndoRedoButtons();
      this.setStatus(`已卸载期数 [${removed.name}] 并释放全部内核与显存资源`);
    } catch (err) {
      frontendLogger.error('PERIOD', () => `卸载期数槽位 ${slot} 失败`, err);
      this.setStatus(`卸载期数失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleClearAllPeriods(): Promise<void> {
    if (this.periods.length === 0) {
      this.setStatus('当前工程中暂无可清空的土方期数');
      return;
    }
    const ok = window.confirm(
      `确定清空当前工程全部 ${this.periods.length} 期土方数据及派生放坡成果吗？`
    );
    if (!ok) return;

    try {
      await this.bridge.clearAllPeriods();
      this.viewport.clearAllUserPeriodLayers();
      this.periods.length = 0;
      this.nextPeriodDisplaySeq = 1;
      this.masterRtcOrigin = null;
      this.activeEditSlot = null;
      this.selectedCadTinSlot = null;
      this.cadEngine.setTinSampleSlot(null);
      this.selectedEwBaseSlot = null;
      this.selectedEwTargetSlot = null;
      this.selectedGradingBaseSlot = null;

      const rtcEl = document.getElementById('hud-rtc-origin');
      if (rtcEl) rtcEl.textContent = '未加载';

      this.recomputeGlobalBounds();
      this.renderPeriodLayersList();
      this.syncAllPeriodSelectors();
      await this.refreshUndoRedoButtons();
      this.setStatus('已清空全部土方期数并重置工程统一坐标原点');
    } catch (err) {
      frontendLogger.error('PERIOD', '清空全部工程期数失败', err);
      this.setStatus(`清空失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private renderPeriodLayersList(): void {
    const countEl = document.getElementById('lbl-period-count');
    if (countEl) countEl.textContent = String(this.periods.length);

    const container = document.getElementById('period-layers-list');
    if (!container) return;

    if (this.periods.length === 0) {
      container.innerHTML =
        '<div class="empty-period-hint">尚未导入土方数据。点击上方“导入期数数据”可一次导入单期或批量导入任意多期 .dat 点云文件。</div>';
      return;
    }

    container.innerHTML = '';

    for (const period of this.periods) {
      const isEditTarget = period.slot === this.activeEditSlot;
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

      const nameEl = document.createElement('span');
      nameEl.className = 'period-name';
      nameEl.title = `${period.name}\n文件: ${period.filePath}\n双击可自定义重命名`;
      nameEl.textContent = period.name;
      nameEl.addEventListener('dblclick', () => {
        const renamed = window.prompt('请输入该期土方数据的新名称:', period.name);
        if (renamed && renamed.trim().length > 0) {
          period.name = renamed.trim();
          this.renderPeriodLayersList();
          this.syncAllPeriodSelectors();
        }
      });

      titleWrap.appendChild(swatch);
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
      meta.textContent = `点云 ${period.datSummary.validPoints.toLocaleString()} | 三角网 ${triCount.toLocaleString()} 面`;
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
        this.viewport.getOctreeManager(period.slot)?.setVisible(pcChk.checked);
        this.viewport.rebalancePointBudgets();
      });
      pcLabel.appendChild(pcChk);
      pcLabel.appendChild(document.createTextNode('点云'));

      const tinLabel = document.createElement('label');
      const tinChk = document.createElement('input');
      tinChk.type = 'checkbox';
      tinChk.checked = period.showTin;
      tinChk.addEventListener('change', () => {
        period.showTin = tinChk.checked;
        this.viewport.getTinManager(period.slot)?.setVisible(tinChk.checked);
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
        this.viewport.getTinManager(period.slot)?.setOpacity(val);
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
      btnEdit.textContent = isEditTarget ? '当前编辑' : '设为编辑';
      btnEdit.disabled = isEditTarget;
      btnEdit.addEventListener('click', () => this.setActiveEditSlot(period.slot));

      const btnFocus = document.createElement('button');
      btnFocus.className = 'btn btn-xs';
      btnFocus.textContent = '居中';
      btnFocus.addEventListener('click', () => {
        this.viewport.focusOnLocalBounds(
          period.datSummary.localMin,
          period.datSummary.localMax
        );
      });

      const btnRebuild = document.createElement('button');
      btnRebuild.className = 'btn btn-xs';
      btnRebuild.textContent = '重构网';
      btnRebuild.addEventListener('click', () => {
        void this.handleRebuildPeriodTin(period.slot);
      });

      const btnDel = document.createElement('button');
      btnDel.className = 'btn btn-xs btn-danger-ghost';
      btnDel.textContent = '删除';
      btnDel.addEventListener('click', () => {
        void this.handleRemovePeriod(period.slot);
      });

      actionsRow.appendChild(btnEdit);
      actionsRow.appendChild(btnFocus);
      actionsRow.appendChild(btnRebuild);
      actionsRow.appendChild(btnDel);
      card.appendChild(actionsRow);

      container.appendChild(card);
    }
  }

  private syncAllPeriodSelectors(): void {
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

  // ============================================================================
  // 八、撤销/重做、两期土方算量（含 CAD 范围线 ROI）与多级放坡建模
  // ============================================================================

  private async handleUndo(): Promise<void> {
    if (this.activeEditSlot === null) return;
    try {
      await this.bridge.undoTin(this.activeEditSlot);
      await this.viewport.getTinManager(this.activeEditSlot)?.syncDirtyTiles();
      await this.refreshUndoRedoButtons();
      this.setStatus('已撤销当前编辑期最近一次三角网拓扑修改');
    } catch (err) {
      this.setStatus(`撤销失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleRedo(): Promise<void> {
    if (this.activeEditSlot === null) return;
    try {
      await this.bridge.redoTin(this.activeEditSlot);
      await this.viewport.getTinManager(this.activeEditSlot)?.syncDirtyTiles();
      await this.refreshUndoRedoButtons();
      this.setStatus('已重做当前编辑期三角网拓扑修改');
    } catch (err) {
      this.setStatus(`重做失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async refreshUndoRedoButtons(): Promise<void> {
    const undoBtn = document.getElementById('btn-undo') as HTMLButtonElement | null;
    const redoBtn = document.getElementById('btn-redo') as HTMLButtonElement | null;
    if (this.activeEditSlot === null) {
      if (undoBtn) undoBtn.disabled = true;
      if (redoBtn) redoBtn.disabled = true;
      return;
    }
    try {
      const state = await this.bridge.getHistoryState(this.activeEditSlot);
      if (undoBtn) undoBtn.disabled = !state.canUndo;
      if (redoBtn) redoBtn.disabled = !state.canRedo;
    } catch {
      if (undoBtn) undoBtn.disabled = true;
      if (redoBtn) redoBtn.disabled = true;
    }
  }

  private async handleComputeEarthwork(exactMode: boolean): Promise<void> {
    if (this.periods.length < 2) {
      this.setStatus('请至少导入 2 期土方点云数据后再执行两期土方算量');
      return;
    }
    if (this.selectedEwBaseSlot === null || this.selectedEwTargetSlot === null) {
      this.setStatus('请在右侧面板选择基准期与对比期');
      return;
    }
    if (this.selectedEwBaseSlot === this.selectedEwTargetSlot) {
      this.setStatus('基准期与对比期不能相同，请选择两个不同期数');
      return;
    }

    // 若用户已指定闭合 CAD 矢量线作为计算范围线 (ROI)，自动将其离散为多边形传入内核
    let roiPolygon: Array<[number, number, number]> | undefined;
    let roiDesc = '全部重叠区';
    if (this.activeRoiEntityId) {
      const roiEnt = this.cadEngine.getEntityById(this.activeRoiEntityId);
      if (roiEnt && roiEnt.closed) {
        const pts = this.cadEngine.getTessellatedEntityPoints(this.activeRoiEntityId, 1.0);
        if (pts.length >= 3) {
          roiPolygon = pts;
          roiDesc = `范围线 ${roiEnt.name}`;
        }
      }
    }

    const basePeriod = this.findPeriodBySlot(this.selectedEwBaseSlot);
    const targetPeriod = this.findPeriodBySlot(this.selectedEwTargetSlot);
    const pairLabel = `${basePeriod?.name ?? this.selectedEwBaseSlot} → ${targetPeriod?.name ?? this.selectedEwTargetSlot}`;

    try {
      this.setStatus(
        exactMode
          ? `正在执行 [${pairLabel} | ${roiDesc}] 高精度三棱柱布尔叠加土方计算...`
          : `正在执行 [${pairLabel} | ${roiDesc}] 并行网格微分快速土方估算...`
      );

      const report: EarthworkSummary = exactMode
        ? await this.bridge.computeEarthworkExact(
            this.selectedEwBaseSlot,
            this.selectedEwTargetSlot,
            roiPolygon
          )
        : await this.bridge.computeEarthworkGrid(
            this.selectedEwBaseSlot,
            this.selectedEwTargetSlot,
            1.0,
            roiPolygon
          );

      this.updateEarthworkUi(report);
      this.setStatus(
        `[${pairLabel} | ${roiDesc}] 算量完成 (${(report.elapsedSeconds * 1000).toFixed(1)} ms, 积分微元: ${report.intersectedPrisms.toLocaleString()})`
      );
    } catch (err) {
      frontendLogger.error('EARTHWORK', '两期土方算量失败', err);
      this.setStatus(`土方算量失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private updateEarthworkUi(rep: EarthworkSummary): void {
    const setTxt = (id: string, val: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setTxt('res-ew-cut', `${rep.cutVolumeM3.toFixed(2)} m³`);
    setTxt('res-ew-fill', `${rep.fillVolumeM3.toFixed(2)} m³`);
    setTxt('res-ew-net', `${rep.netVolumeM3.toFixed(2)} m³`);
    setTxt('res-ew-area', `${rep.totalOverlapAreaM2.toFixed(2)} m²`);
    setTxt('res-ew-maxcut', `${rep.maxCutDepthM.toFixed(2)} m`);
    setTxt('res-ew-maxfill', `${rep.maxFillHeightM.toFixed(2)} m`);
  }

  private renderGradingStagesList(): void {
    const container = document.getElementById('grading-stages-list');
    if (!container) return;
    container.innerHTML = '';

    this.gradingStages.forEach((st, idx) => {
      const row = document.createElement('div');
      row.className = 'stage-row';
      row.innerHTML = `
        <div class="stage-row-title">
          <span>第 ${idx + 1} 级边坡</span>
          ${
            this.gradingStages.length > 1
              ? `<button class="btn btn-sm" data-del-stage="${idx}">删除</button>`
              : ''
          }
        </div>
        <div class="stage-inputs">
          <div>
            <label>坡高 (m)</label>
            <input type="number" step="0.5" min="0.5" value="${st.stageHeight}" data-stage-idx="${idx}" data-field="stageHeight" />
          </div>
          <div>
            <label>坡比 1:m</label>
            <input type="number" step="0.1" min="0" value="${st.slopeRatio}" data-stage-idx="${idx}" data-field="slopeRatio" />
          </div>
          <div>
            <label>马道宽 (m)</label>
            <input type="number" step="0.5" min="0" value="${st.bermWidth}" data-stage-idx="${idx}" data-field="bermWidth" />
          </div>
        </div>
      `;
      container.appendChild(row);
    });

    container.querySelectorAll<HTMLInputElement>('input[data-stage-idx]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const idx = Number.parseInt(inp.dataset.stageIdx ?? '0', 10);
        const field = inp.dataset.field as keyof SlopeStageSpec;
        const val = Number.parseFloat(inp.value);
        if (Number.isFinite(val) && this.gradingStages[idx]) {
          this.gradingStages[idx][field] = val;
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('button[data-del-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number.parseInt(btn.dataset.delStage ?? '0', 10);
        if (this.gradingStages.length > 1) {
          this.gradingStages.splice(idx, 1);
          this.renderGradingStagesList();
        }
      });
    });
  }

  private async handleRunSlopeGrading(): Promise<void> {
    const basePeriod = this.findPeriodBySlot(this.selectedGradingBaseSlot);
    if (!basePeriod || !this.masterRtcOrigin) {
      this.setStatus('请先导入至少一期原地面点云并选择放坡基准期后再执行多级放坡');
      return;
    }

    try {
      const dirVal = Number.parseInt(
        (document.getElementById('sel-grade-dir') as HTMLSelectElement).value,
        10
      ) as 0 | 1;
      const vModeVal = Number.parseInt(
        (document.getElementById('sel-grade-vmode') as HTMLSelectElement).value,
        10
      ) as -1 | 0 | 1;
      const globalDesignElev = Number.parseFloat(
        (document.getElementById('num-grade-elev') as HTMLInputElement).value
      );
      const sampleStep = Number.parseFloat(
        (document.getElementById('num-grade-step') as HTMLInputElement).value
      );
      const usePolyOwnZ =
        (document.getElementById('chk-grade-use-poly-z') as HTMLInputElement | null)?.checked ??
        false;
      const autoDaylight = (
        document.getElementById('chk-grade-daylight') as HTMLInputElement
      ).checked;
      const stitchTerrain = (
        document.getElementById('chk-grade-stitch') as HTMLInputElement
      ).checked;

      const localDesignZ = globalDesignElev - this.masterRtcOrigin[2];

      // 若绑定了 CAD 实体，实时提取其最新离散点（确保转换 3DPOLY 后立刻生效）
      let basePoly: Array<[number, number, number]> = [];
      if (this.activeGradingEntityId) {
        const ent = this.cadEngine.getEntityById(this.activeGradingEntityId);
        if (ent && ent.closed) {
          basePoly = this.cadEngine.getTessellatedEntityPoints(this.activeGradingEntityId, 1.0);
        }
      } else if (this.customGradingPolygon.length >= 3) {
        basePoly = this.customGradingPolygon.map((p) => [p[0], p[1], p[2]]);
      }

      const useUniformElev = !(usePolyOwnZ && basePoly.length >= 3);
      if (basePoly.length < 3) {
        const cx =
          0.5 * (basePeriod.datSummary.localMin[0] + basePeriod.datSummary.localMax[0]);
        const cy =
          0.5 * (basePeriod.datSummary.localMin[1] + basePeriod.datSummary.localMax[1]);
        basePoly = [
          [cx - 30, cy - 20, localDesignZ],
          [cx + 30, cy - 20, localDesignZ],
          [cx + 30, cy + 20, localDesignZ],
          [cx - 30, cy + 20, localDesignZ],
        ];
      } else if (useUniformElev) {
        basePoly = basePoly.map((p) => [p[0], p[1], localDesignZ]);
      }

      const params: GradingParams = {
        direction: dirVal,
        verticalMode: vModeVal,
        useUniformBaseElevation: useUniformElev,
        baseElevation: localDesignZ,
        autoDaylightToTerrain: autoDaylight,
        capInwardBottom: true,
        perimeterSampleStep: Math.max(0.25, sampleStep),
        outputTileSize: 128.0,
      };

      this.setStatus(
        `正在基于 [${basePeriod.name}] 执行多级放坡建模、原地面求交与土方计算...`
      );
      const res = await this.bridge.computeSlopeGrading(
        basePeriod.slot,
        basePoly,
        this.gradingStages,
        params,
        stitchTerrain
      );

      const gradingMgr = this.viewport.getTinManager(SurfaceSlot.GradingDesignOnly);
      if (gradingMgr) {
        gradingMgr.clearAll();
        await gradingMgr.syncDirtyTiles();
        const chkGrad = document.getElementById('chk-layer-grading') as HTMLInputElement | null;
        if (chkGrad) chkGrad.checked = true;
        gradingMgr.setVisible(true);
      }

      if (stitchTerrain) {
        const mergedMgr = this.viewport.getTinManager(SurfaceSlot.GradingMergedTerrain);
        if (mergedMgr) {
          mergedMgr.clearAll();
          await mergedMgr.syncDirtyTiles();
        }
      }

      this.viewport.updateGradingOverlayLines(basePoly, res.daylightPolyline);

      const setTxt = (id: string, val: string) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };
      setTxt('res-gr-cut', `${res.earthwork.cutVolumeM3.toFixed(2)} m³`);
      setTxt('res-gr-fill', `${res.earthwork.fillVolumeM3.toFixed(2)} m³`);
      setTxt('res-gr-slope-area', `${res.slopeSurfaceAreaM2.toFixed(2)} m²`);
      setTxt('res-gr-berm-area', `${res.bermSurfaceAreaM2.toFixed(2)} m²`);
      setTxt('res-gr-perim', `${res.daylightPerimeterM.toFixed(2)} m`);
      setTxt('res-gr-conv', res.daylightConverged ? '全封闭相交' : '到达最大级数');

      this.setStatus(
        `多级放坡建模完成 (${(res.elapsedSeconds * 1000).toFixed(1)} ms) | 填方: ${res.earthwork.fillVolumeM3.toFixed(1)} m³, 挖方: ${res.earthwork.cutVolumeM3.toFixed(1)} m³`
      );
    } catch (err) {
      frontendLogger.error('GRADING', '多级放坡建模与算量失败', err);
      this.setStatus(`多级放坡计算失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private startHudMonitor(): void {
    window.setInterval(() => {
      const s = this.viewport.getStatsSummary();
      const fpsEl = document.getElementById('hud-fps');
      const perEl = document.getElementById('hud-period-total');
      const ptsEl = document.getElementById('hud-vis-pts');
      const trisEl = document.getElementById('hud-tin-tris');
      const tilesEl = document.getElementById('hud-gpu-tiles');
      if (fpsEl) fpsEl.textContent = String(s.fps);
      if (perEl) perEl.textContent = String(this.periods.length);
      if (ptsEl) ptsEl.textContent = s.visiblePoints.toLocaleString();
      if (trisEl) trisEl.textContent = s.tinTriangles.toLocaleString();
      if (tilesEl) tilesEl.textContent = String(s.cachedTiles);
    }, 300);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  new GeoStudioApplication();
});

