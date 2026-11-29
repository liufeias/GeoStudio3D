/**
 * @file main.ts
 * @brief GeoStudio 3D 精简装配、启动期容错守护与生命周期协调入口 (v2.5.1)
 *
 * 企业级启动健壮性保障：
 *   1. 【最早期全局异常与日志守护】：在创建 WebGL 视口与任何控制器之前即安装同步/异步错误拦截，
 *      确保启动期间即便遇到驱动或初始化异常，也能立即向控制台、Tauri 原生日志及界面状态栏输出清晰诊断；
 *   2. 【兼容 `document.readyState` 防漏启动】：若 ES 模块异步加载完成时 DOM 已处于 `interactive`
 *      或 `complete` 状态，立即执行引导而不死等已错过的 `DOMContentLoaded` 事件；
 *   3. 【严格无循环依赖的两阶段装配顺序】：
 *      阶段 A：创建全部控制器实例（构造函数零外部回调副作用）；
 *      阶段 B：统一绑定视口与全部 DOM 按钮事件监听；
 *      阶段 C：调用 `cadCtrl.initialize()` 与首次渲染参数同步，保证界面交互 100% 稳定响应。
 */

import {
  createAutoKernelBridge,
  formatErrorDetails,
  frontendLogger,
} from './bridge/kernel_bridge';
import { AppSharedContext } from './controllers/app_state';
import { CadController } from './controllers/cad_controller';
import { EarthworkGradingController } from './controllers/earthwork_grading_controller';
import { PeriodController } from './controllers/period_controller';
import { GeoViewport3D } from './renderer/geo_viewport';

/**
 * 在应用主体尚未就绪的极端启动异常阶段，直接向控制台、界面状态栏与 Tauri 原生日志上报致命错误
 */
function reportBootstrapFatalError(stage: string, err: unknown): void {
  const details = formatErrorDetails(err);
  const shortMsg = err instanceof Error ? err.message : String(err);
  const fullText = `[GeoStudio 3D 启动阶段异常][${stage}] ${details}`;

  console.error(fullText);

  const statusEl = document.getElementById('hud-status-msg');
  if (statusEl) {
    statusEl.textContent = `系统启动异常 (${stage}): ${shortMsg}`;
    statusEl.style.color = '#f87171';
  }

  const win = window as unknown as Record<string, unknown>;
  if (
    typeof win.__TAURI_INTERNALS__ !== 'undefined' ||
    typeof win.__TAURI__ !== 'undefined'
  ) {
    void import('@tauri-apps/api/core')
      .then(({ invoke }) =>
        invoke('cmd_write_frontend_log', {
          level: 'ERROR',
          module: 'BOOT',
          message: fullText,
        })
      )
      .catch(() => undefined);
  }
}

class GeoStudioApplication {
  private readonly ctx: AppSharedContext;
  private readonly periodCtrl: PeriodController;
  private readonly cadCtrl: CadController;
  private readonly ewGradingCtrl: EarthworkGradingController;

  constructor() {
    this.installGlobalContextMenuShield();

    const canvas = document.getElementById('gl-canvas') as HTMLCanvasElement | null;
    if (!canvas) {
      throw new Error('页面缺少主三维画布元素 #gl-canvas，无法启动渲染视口');
    }

    const bridge = createAutoKernelBridge();
    void frontendLogger.initWithBridge(bridge);

    const viewport = new GeoViewport3D(canvas, bridge);
    this.ctx = new AppSharedContext(bridge, viewport);

    // 阶段 A：创建全部业务控制器实例（所有构造函数严格零回调重入）
    this.cadCtrl = new CadController(this.ctx, {
      onResetToolToOrbit: () => this.periodCtrl.switchTool('orbit'),
      onUndoTin: () => this.periodCtrl.handleUndo(),
      onRedoTin: () => this.periodCtrl.handleRedo(),
      onRefreshHistoryButtons: () => this.periodCtrl.refreshUndoRedoButtons(),
      onTinMutatedFullRebuild: (slot) => this.periodCtrl.refreshSlotTinAfterFullRebuild(slot),
    });

    this.periodCtrl = new PeriodController(this.ctx, {
      onMasterRtcInitialized: (midGlobalZ) => {
        this.cadCtrl.setUniformGlobalElevation(midGlobalZ);
      },
      onCadTinSlotUpdated: (slot) => {
        this.cadCtrl.setTinSampleSlot(slot);
      },
      onCancelCadDrawing: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
      },
      onBusinessBindingsChanged: () => {
        this.cadCtrl.updateBusinessBindingBadges();
      },
      onClearTinSelectionAfterMutation: () => {
        this.cadCtrl.clearTinSelectionAfterMutation();
      },
    });

    this.ewGradingCtrl = new EarthworkGradingController(this.ctx, {
      getActiveRoiPolygon: () => this.cadCtrl.getActiveRoiPolygon(),
      getActiveGradingPolygon: () => this.cadCtrl.getActiveGradingPolygon(),
      onStartManualGradingDraw: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
        this.periodCtrl.switchTool('grading-poly');
      },
    });

    // 阶段 B：绑定全局异常追踪、三维视口事件总线与全部 UI 按钮/表单事件
    this.installGlobalErrorHooks();
    this.bindViewportBridgeEvents();
    this.periodCtrl.bindEvents();
    this.cadCtrl.bindEvents();
    this.ewGradingCtrl.bindEvents();

    // 阶段 C：在所有实例与事件绑定完毕后，执行首帧状态广播与界面同步
    this.periodCtrl.syncInitialDisplayControlsToViewport();
    this.periodCtrl.renderPeriodLayersList();
    this.ctx.syncAllPeriodSelectors();
    this.cadCtrl.initialize();
    this.startHudMonitor();

    this.ctx.setStatus(
      `内核就绪 (${bridge.backendName}) — 支持 .dat/.sjw 无损读写与 AutoCAD SELECT / ERASE / PLINE / 3DPOLY`
    );
    frontendLogger.info(
      'APP',
      () => `GeoStudio 3D v2.5.1 启动完毕 | 后端: ${bridge.backendName}`
    );
  }

  private installGlobalContextMenuShield(): void {
    const blockContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };
    window.addEventListener('contextmenu', blockContextMenu, { capture: true });
    document.addEventListener('contextmenu', blockContextMenu, { capture: true });
  }

  private installGlobalErrorHooks(): void {
    window.addEventListener('error', (ev: ErrorEvent) => {
      this.ctx.reportError(
        'GLOBAL',
        `捕获未处理窗口异常 (${ev.filename}:${ev.lineno}:${ev.colno})`,
        ev.error ?? ev.message
      );
    });

    window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
      this.ctx.reportError('GLOBAL', '捕获未处理异步 Promise 拒绝异常', ev.reason);
    });
  }

  private bindViewportBridgeEvents(): void {
    this.ctx.viewport.onCursorTerrainMove = (localPos, slot) => {
      const coordEl = document.getElementById('hud-cursor-coord');
      if (!coordEl) return;
      if (!localPos) {
        coordEl.textContent = '大地坐标: E = ---, N = ---, H = ---';
        return;
      }
      const rtc = this.ctx.masterRtcOrigin ?? [0, 0, 0];
      const period = this.ctx.findPeriodBySlot(slot);
      const tag = period ? `[${period.name}] ` : '';
      const easting = (rtc[0] + localPos[0]).toFixed(3);
      const northing = (rtc[1] + localPos[1]).toFixed(3);
      const elev = (rtc[2] + localPos[2]).toFixed(3);
      coordEl.textContent = `${tag}大地坐标: E = ${easting} m, N = ${northing} m, H = ${elev} m`;
    };

    this.ctx.viewport.onCadPointerMove = (localPos, hitTin, clientX, clientY) => {
      this.cadCtrl.handleViewportCadMove(localPos, hitTin, clientX, clientY);
    };

    this.ctx.viewport.onCadPointerClick = (localPos, hitTin, button) => {
      this.cadCtrl.handleViewportCadClick(localPos, hitTin, button);
    };

    this.ctx.viewport.onCadSelectionPointClick = (
      screenX,
      screenY,
      projector,
      shiftPressed,
      isIdlePickfirst
    ) =>
      this.cadCtrl.handleViewportSelectionPointClick(
        screenX,
        screenY,
        projector,
        shiftPressed,
        isIdlePickfirst
      );

    this.ctx.viewport.onCadSelectionBoxComplete = (rect, projector, shiftPressed) =>
      this.cadCtrl.handleViewportSelectionBoxComplete(rect, projector, shiftPressed);

    this.ctx.viewport.onCadSelectionRightClick = () => {
      this.cadCtrl.handleViewportSelectionRightClick();
    };

    this.ctx.viewport.onSelectionBoxOverlayChanged = (rect) => {
      this.cadCtrl.updateSelectionBoxOverlay(rect);
    };

    this.ctx.viewport.onViewportClickPick = (ev) => {
      void this.periodCtrl.handleTerrainPickAction(ev);
    };
  }

  private startHudMonitor(): void {
    window.setInterval(() => {
      const s = this.ctx.viewport.getStatsSummary();
      const fpsEl = document.getElementById('hud-fps');
      const perEl = document.getElementById('hud-period-total');
      const ptsEl = document.getElementById('hud-vis-pts');
      const trisEl = document.getElementById('hud-tin-tris');
      const tilesEl = document.getElementById('hud-gpu-tiles');
      if (fpsEl) fpsEl.textContent = String(s.fps);
      if (perEl) perEl.textContent = String(this.ctx.periods.length);
      if (ptsEl) ptsEl.textContent = s.visiblePoints.toLocaleString();
      if (trisEl) trisEl.textContent = s.tinTriangles.toLocaleString();
      if (tilesEl) tilesEl.textContent = String(s.cachedTiles);
    }, 300);
  }
}

let appBootstrapped = false;

/**
 * 幂等启动引导函数：兼顾 DOMContentLoaded 尚未触发与已触发两种场景，并全量捕获启动异常
 */
function bootstrapGeoStudioApp(): void {
  if (appBootstrapped) return;
  appBootstrapped = true;
  try {
    new GeoStudioApplication();
  } catch (err) {
    reportBootstrapFatalError('GeoStudioApplication 构造初始化', err);
  }
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', bootstrapGeoStudioApp, { once: true });
} else {
  bootstrapGeoStudioApp();
}

