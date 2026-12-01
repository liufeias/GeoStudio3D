/**
 * @file main.ts
 * @brief GeoStudio 3D v3.2 工程化六步闭环总控装配与启动容错入口（第三阶段核验分析与行业交付完整版）
 *
 * 模块化架构总览（高内聚、低耦合、严格三阶段零重入装配）：
 *   1. `AppSharedContext` (`controllers/app_state.ts`)：工程级单一真相状态中心、算量/核验缓存与全链路错误诊断总线；
 *   2. `ProjectExplorerController` (`controllers/project_explorer_controller.ts`)：左侧唯一工程资源树；
 *   3. `InspectorController` (`controllers/inspector_controller.ts`)：6 步工程流水线 Ribbon、视口悬浮条与右侧上下文属性面板；
 *   4. `ProjectIoController` (`controllers/project_io_controller.ts`)：`.geoproj` v1.1 工程原子防损读写引擎；
 *   5. `PeriodController` (`controllers/period_controller.ts`)：多期 `.dat`/`.sjw` 读写、曲面拓扑修编与实时剖面拉线；
 *   6. `CadController` (`controllers/cad_controller.ts`)：AutoCAD `SELECT`/`ERASE`/`OOPS`/`POINT`/`PLINE`/`3DPOLY` 与工程角色绑定；
 *   7. `EarthworkGradingController` (`controllers/earthwork_grading_controller.ts`)：四大土方算量（三棱柱 / 方格网 / 横断面 / 平衡标高）与多级放坡建模；
 *   8. `VerificationDeliveryController` (`controllers/verification_delivery_controller.ts`)：第三阶段多期实时 2D 剖面对比窗、3D 红蓝热力图、分层 AutoCAD `.dxf` 导出与审计级 `.xlsx` 计算书导出。
 */

import {
  createAutoKernelBridge,
  formatErrorDetails,
  frontendLogger,
} from './bridge/kernel_bridge';
import { AppSharedContext } from './controllers/app_state';
import { CadController } from './controllers/cad_controller';
import { EarthworkGradingController } from './controllers/earthwork_grading_controller';
import { InspectorController } from './controllers/inspector_controller';
import { PeriodController } from './controllers/period_controller';
import { ProjectExplorerController } from './controllers/project_explorer_controller';
import { ProjectIoController } from './controllers/project_io_controller';
import { VerificationDeliveryController } from './controllers/verification_delivery_controller';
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
  private readonly verifDelivCtrl: VerificationDeliveryController;
  private readonly explorerCtrl: ProjectExplorerController;
  private readonly inspectorCtrl: InspectorController;
  private readonly projectIoCtrl: ProjectIoController;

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

    // =========================================================================
    // 阶段 A：构建全部业务控制器实例（严格零构造期回调重入副作用）
    // =========================================================================

    this.cadCtrl = new CadController(this.ctx, {
      onResetToolToOrbit: () => this.periodCtrl.switchTool('orbit'),
      onUndoTin: () => this.periodCtrl.handleUndo(),
      onRedoTin: () => this.periodCtrl.handleRedo(),
      onRefreshHistoryButtons: () => this.periodCtrl.refreshUndoRedoButtons(),
      onTinMutatedFullRebuild: (slot) => this.periodCtrl.refreshSlotTinAfterFullRebuild(slot),
    });

    this.verifDelivCtrl = new VerificationDeliveryController(this.ctx, {
      getActiveRoiPolygon: () => this.cadCtrl.getActiveRoiPolygon(),
      getCadEntities: () => this.cadCtrl.getEngine().getEntities(),
      getSelectedCadEntityId: () => this.cadCtrl.getEngine().getSelectedEntityId(),
      onStartDrawProfileLine: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
        this.periodCtrl.switchTool('profile-line');
      },
    });

    this.periodCtrl = new PeriodController(this.ctx, {
      onMasterRtcInitialized: (midGlobalZ) => {
        this.cadCtrl.setUniformGlobalElevation(midGlobalZ);
        this.ewGradingCtrl.syncSuggestedDesignElevation(midGlobalZ);
        const hmDesignInp = document.getElementById('num-hm-design-z') as HTMLInputElement | null;
        if (hmDesignInp && Number.isFinite(midGlobalZ)) {
          hmDesignInp.value = midGlobalZ.toFixed(2);
        }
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
      onCommitProfileLine: (polyline) => {
        void this.verifDelivCtrl.runProfileComparison(polyline);
      },
    });

    this.ewGradingCtrl = new EarthworkGradingController(this.ctx, {
      getActiveRoiPolygon: () => this.cadCtrl.getActiveRoiPolygon(),
      getActiveAlignmentPolyline: () => this.cadCtrl.getActiveAlignmentPolyline(),
      getActiveGradingPolygon: () => this.cadCtrl.getActiveGradingPolygon(),
      onStartManualGradingDraw: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
        this.periodCtrl.switchTool('grading-poly');
      },
      onStartDrawAlignment: () => {
        this.inspectorCtrl.switchRibbonTab('cad', false);
        this.cadCtrl.startCommandQuick('PLINE');
        this.ctx.setStatus(
          '请在视口绘制一条 PLINE 路线中心线（右键/回车结束），随后在左侧资源树选中它并点击“设中心线”'
        );
      },
    });

    this.projectIoCtrl = new ProjectIoController(this.ctx, {
      getCadEntitiesSnapshot: () => this.cadCtrl.getEntitiesSnapshot(),
      getCadDrawConfig: () => this.cadCtrl.getDrawConfigSnapshot(),
      restoreCadEntities: (entities, drawCfg) => {
        this.cadCtrl.restoreFromProject(entities, drawCfg);
      },
      getGradingConfigSnapshot: () => this.ewGradingCtrl.getGradingConfigSnapshot(),
      applyGradingConfig: (cfg) => {
        this.ewGradingCtrl.applyGradingConfig(cfg);
      },
      getGridEarthworkConfigSnapshot: () => this.ewGradingCtrl.getGridEarthworkConfigSnapshot(),
      applyGridEarthworkConfig: (cfg) => {
        this.ewGradingCtrl.applyGridEarthworkConfig(cfg);
      },
      getSectionEarthworkConfigSnapshot: () =>
        this.ewGradingCtrl.getSectionEarthworkConfigSnapshot(),
      applySectionEarthworkConfig: (cfg) => {
        this.ewGradingCtrl.applySectionEarthworkConfig(cfg);
      },
      getBalanceElevationConfigSnapshot: () =>
        this.ewGradingCtrl.getBalanceElevationConfigSnapshot(),
      applyBalanceElevationConfig: (cfg) => {
        this.ewGradingCtrl.applyBalanceElevationConfig(cfg);
      },
      importSavedPeriodEntry: (entry) => this.periodCtrl.importSavedPeriodEntry(entry),
      clearAllPeriodsAndWorkspace: async () => {
        this.cadCtrl.clearAllEntitiesSilent();
        await this.periodCtrl.clearAllPeriodsSilent();
      },
      applyDisplaySettingsToUi: () => {
        this.inspectorCtrl.syncDisplayControlsFromState();
      },
      refreshUndoRedoButtons: () => this.periodCtrl.refreshUndoRedoButtons(),
    });

    this.explorerCtrl = new ProjectExplorerController(this.ctx, {
      getCadEntities: () => this.cadCtrl.getEngine().getEntities(),
      getCadSelectedEntityIds: () => this.cadCtrl.getEngine().getSelectionSet().entityIds,
      onImportFiles: (sjwOnly) => {
        void this.periodCtrl.handleImportFiles(sjwOnly);
      },
      onSelectCadEntity: (entityId) => {
        this.cadCtrl.selectEntityFromExplorer(entityId);
      },
      onToggleCadEntityVisible: (entityId, visible) => {
        this.cadCtrl.setEntityVisible(entityId, visible);
      },
      onSetActiveEditSlot: (slot) => {
        this.periodCtrl.setActiveEditSlot(slot);
      },
      onExportSlotSjw: (slot, label) => {
        void this.periodCtrl.handleExportSlotToSjw(slot, label);
      },
      onOpenNewEarthworkTask: () => {
        this.inspectorCtrl.switchRibbonTab('earthwork', false);
        this.ctx.setInspectorTarget({
          kind: 'earthwork_task',
          taskId: null,
          subMode: this.ctx.activeEarthworkSubMode,
        });
      },
      onOpenNewGradingTask: () => {
        this.inspectorCtrl.switchRibbonTab('grading', false);
        this.ctx.setInspectorTarget({ kind: 'grading_task' });
      },
      onStartQuickCadDraw: (kind) => {
        this.inspectorCtrl.switchRibbonTab('cad', false);
        this.cadCtrl.startCommandQuick(kind);
      },
    });

    this.inspectorCtrl = new InspectorController(this.ctx, {
      getCadEntityById: (id) => this.cadCtrl.getEngine().getEntityById(id),
      onRenameProject: (newName) => {
        this.projectIoCtrl.renameProject(newName);
      },
      onRenamePeriod: (slot, newName) => {
        this.periodCtrl.renamePeriod(slot, newName);
      },
      onChangePeriodColor: (slot, colorHex) => {
        this.periodCtrl.changePeriodColor(slot, colorHex);
      },
      onRebuildPeriodTin: (slot, decStep, maxEdge) =>
        this.periodCtrl.handleRebuildPeriodTin(slot, decStep, maxEdge),
      onSetActiveEditSlot: (slot) => {
        this.periodCtrl.setActiveEditSlot(slot);
      },
      onExportSlotSjw: (slot, label) => this.periodCtrl.handleExportSlotToSjw(slot, label),
      onRemovePeriod: (slot) => this.periodCtrl.handleRemovePeriod(slot),
      onRenameCadEntity: (id, newName) => {
        this.cadCtrl.renameEntity(id, newName);
      },
      onToggleCadEntityVisible: (id, visible) => {
        this.cadCtrl.setEntityVisible(id, visible);
      },
      onDeleteCadEntity: (id) => {
        this.cadCtrl.deleteEntity(id);
      },
      onOpenConvertPlineModal: (id) => {
        this.cadCtrl.openConvertModal(id);
      },
      onToggleCadRoi: (id) => {
        this.cadCtrl.toggleEntityAsEarthworkRoi(id);
      },
      onToggleCadAlignment: (id) => {
        this.cadCtrl.toggleEntityAsAlignment(id);
      },
      onToggleCadGradingContour: (id) => {
        this.cadCtrl.toggleEntityAsGradingContour(id);
      },
      onApplyCadBreakline: (id) => this.cadCtrl.applyEntityAsBreakline(id),
      onApplyCadClipTin: (id) => this.cadCtrl.applyEntityAsTinClip(id),
      onInsertCadPointToTin: (id) => this.cadCtrl.insertPointIntoActiveTin(id),
      onUpdateCadVertexGeodetic: (entityId, idx, e, n, h) => {
        this.cadCtrl.updateEntityVertexGeodetic(entityId, idx, e, n, h);
      },
      onSampleCadVertexFromTin: (entityId, idx) =>
        this.cadCtrl.sampleEntityVertexFromTin(entityId, idx),
      onSwitchEarthworkSubMode: (mode) => {
        this.ewGradingCtrl.switchEarthworkSubMode(mode);
      },
      onDisplayHistoricalEarthworkTask: (taskId) => {
        this.ewGradingCtrl.displayHistoricalEarthworkTask(taskId);
      },
    });

    // =========================================================================
    // 阶段 B：挂接观察者事件总线、全局异常守护与全部 UI / 视口监听器
    // =========================================================================

    this.ctx.onExplorerNeedsRefresh = () => this.explorerCtrl.render();
    this.ctx.onInspectorNeedsRefresh = () => this.inspectorCtrl.renderInspector();
    this.ctx.onRibbonTabChanged = (tab) => this.inspectorCtrl.switchRibbonTab(tab, false);

    this.installGlobalErrorHooks();
    this.bindViewportBridgeEvents();
    this.projectIoCtrl.bindEvents();
    this.periodCtrl.bindEvents();
    this.cadCtrl.bindEvents();
    this.ewGradingCtrl.bindEvents();
    this.verifDelivCtrl.bindEvents();
    this.explorerCtrl.bindEvents();
    this.inspectorCtrl.bindEvents();

    // =========================================================================
    // 阶段 C：执行首次界面状态同步、CAD 首帧广播与性能监控
    // =========================================================================

    this.inspectorCtrl.syncDisplayControlsFromState();
    this.inspectorCtrl.switchRibbonTab('project', false);
    this.ctx.syncProjectHeaderBadge();
    this.ctx.syncAllPeriodSelectors();
    this.cadCtrl.initialize();
    this.explorerCtrl.render();
    this.inspectorCtrl.renderInspector();
    this.startHudMonitor();

    window.requestAnimationFrame(() => {
      this.ctx.viewport.handleResize();
    });

    this.ctx.setStatus(
      `系统就绪 (${bridge.backendName}) — 完整支持四大土方算量、实时 2D 剖面对比、3D 红蓝热力图及 DXF/Excel 行业交付`
    );
    frontendLogger.info(
      'APP',
      () => `GeoStudio 3D v3.2 六步工程闭环系统启动完毕 | 后端: ${bridge.backendName}`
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

