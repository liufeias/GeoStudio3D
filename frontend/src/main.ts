/**
 * @file main.ts
 * @brief GeoStudio 3D 精简装配与生命周期协调入口
 *
 * 模块化架构说明：
 *   本文件严格遵循单一职责原则，仅负责装配四大高内聚业务控制器与三维视口事件总线：
 *     - `AppSharedContext` (`controllers/app_state.ts`)：全局多期状态、统一诊断报错与下拉联动；
 *     - `PeriodController` (`controllers/period_controller.ts`)：多期点云导入、渲染通道与拓扑编辑；
 *     - `CadController` (`controllers/cad_controller.ts`)：AutoCAD PLINE / 3DPOLY 命令与高程采集；
 *     - `EarthworkGradingController` (`controllers/earthwork_grading_controller.ts`)：两期算量与多级放坡。
 */

import { createAutoKernelBridge, frontendLogger } from './bridge/kernel_bridge';
import { AppSharedContext } from './controllers/app_state';
import { CadController } from './controllers/cad_controller';
import { EarthworkGradingController } from './controllers/earthwork_grading_controller';
import { PeriodController } from './controllers/period_controller';
import { GeoViewport3D } from './renderer/geo_viewport';

class GeoStudioApplication {
  private readonly ctx: AppSharedContext;
  private readonly periodCtrl: PeriodController;
  private readonly cadCtrl: CadController;
  private readonly ewGradingCtrl: EarthworkGradingController;

  constructor() {
    this.installGlobalContextMenuShield();

    const canvas = document.getElementById('gl-canvas') as HTMLCanvasElement;
    const bridge = createAutoKernelBridge();
    void frontendLogger.initWithBridge(bridge);

    const viewport = new GeoViewport3D(canvas, bridge);
    this.ctx = new AppSharedContext(bridge, viewport);

    // 1. 装配 AutoCAD PLINE / 3DPOLY 矢量控制器
    this.cadCtrl = new CadController(this.ctx, {
      onResetToolToOrbit: () => this.periodCtrl.switchTool('orbit'),
      onUndoTin: () => this.periodCtrl.handleUndo(),
      onRedoTin: () => this.periodCtrl.handleRedo(),
      onRefreshHistoryButtons: () => this.periodCtrl.refreshUndoRedoButtons(),
    });

    // 2. 装配多期点云、显示通道与三角网拓扑编辑控制器
    this.periodCtrl = new PeriodController(this.ctx, {
      onMasterRtcInitialized: (midGlobalZ) => {
        this.cadCtrl.setUniformGlobalElevation(midGlobalZ);
      },
      onCadTinSlotUpdated: (slot) => {
        this.cadCtrl.setTinSampleSlot(slot);
      },
      onCancelCadDrawing: () => {
        this.cadCtrl.cancelDrawingIfActive(true);
      },
      onBusinessBindingsChanged: () => {
        this.cadCtrl.updateBusinessBindingBadges();
      },
    });

    // 3. 装配任意两期土方算量与多级放坡建模控制器
    this.ewGradingCtrl = new EarthworkGradingController(this.ctx, {
      getActiveRoiPolygon: () => this.cadCtrl.getActiveRoiPolygon(),
      getActiveGradingPolygon: () => this.cadCtrl.getActiveGradingPolygon(),
      onStartManualGradingDraw: () => {
        this.cadCtrl.cancelDrawingIfActive(true);
        this.periodCtrl.switchTool('grading-poly');
      },
    });

    // 4. 安装全局未捕获错误上报并绑定全部事件总线
    this.installGlobalErrorHooks();
    this.bindViewportBridgeEvents();
    this.periodCtrl.bindEvents();
    this.cadCtrl.bindEvents();
    this.ewGradingCtrl.bindEvents();

    // 5. 执行首次界面与视口状态同步
    this.periodCtrl.syncInitialDisplayControlsToViewport();
    this.periodCtrl.renderPeriodLayersList();
    this.ctx.syncAllPeriodSelectors();
    this.cadCtrl.renderCadEntitiesList();
    this.startHudMonitor();

    this.ctx.setStatus(
      `内核就绪 (${bridge.backendName}) — 可导入多期 .dat 或键入 PLINE / 3DPOLY 绘线`
    );
    frontendLogger.info(
      'APP',
      () => `GeoStudio 3D 模块化主应用启动完毕 | 后端: ${bridge.backendName}`
    );
  }

  /**
   * 全局拦截浏览器原生右键弹出菜单（保留 Three.js 右键平移与 AutoCAD 右键完成绘线）
   */
  private installGlobalContextMenuShield(): void {
    const blockContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };
    window.addEventListener('contextmenu', blockContextMenu, { capture: true });
    document.addEventListener('contextmenu', blockContextMenu, { capture: true });
  }

  /**
   * 捕获全局未处理同步错误与未处理 Promise 异常并输出详尽控制台诊断报告
   */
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

  /**
   * 将三维视口交互事件路由至对应业务控制器
   */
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

window.addEventListener('DOMContentLoaded', () => {
  new GeoStudioApplication();
});

