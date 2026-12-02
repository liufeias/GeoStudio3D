/**
 * @file main.ts
 * @brief GeoStudio 3D v3.3 七步全过程土石方协同系统总控装配与启动容错入口 (v3.3.0 第四阶段完整版)
 *
 * 模块化架构总览（高内聚、低耦合、严格三阶段零重入装配）：
 *   1. `AppSharedContext` (`controllers/app_state.ts`)：工程级单一真相状态中心、全量分析缓存与诊断总线；
 *   2. `ProjectExplorerController` (`controllers/project_explorer_controller.ts`)：左侧唯一工程资源树；
 *   3. `InspectorController` (`controllers/inspector_controller.ts`)：7 步工程流水线 Ribbon、视口悬浮条与右侧检查器；
 *   4. `ProjectIoController` (`controllers/project_io_controller.ts`)：`.geoproj` v1.1 工程原子防损读写引擎；
 *   5. `PeriodController` (`controllers/period_controller.ts`)：多期 `.dat`/`.sjw` 读写、曲面修编与三维交互拾取路由；
 *   6. `CadController` (`controllers/cad_controller.ts`)：AutoCAD `SELECT`/`ERASE`/`OOPS`/`POINT`/`PLINE`/`3DPOLY` 与工程角色绑定；
 *   7. `EarthworkGradingController` (`controllers/earthwork_grading_controller.ts`)：四大土方算量与多级放坡建模；
 *   8. `AdvancedAnalysisController` (`controllers/advanced_analysis_controller.ts`)：第四阶段 DXF 红线双向导入、多地层土石方剥离计量、场地水文积水/落水径流追踪与三维精密空间量测；
 *   9. `VerificationDeliveryController` (`controllers/verification_delivery_controller.ts`)：实时 2D 多期剖面对比窗、3D 红蓝热力图、分层 AutoCAD `.dxf` 导出与五表审计级 `.xlsx` 计算书导出。
 */

import {
  createAutoKernelBridge,
  formatErrorDetails,
  frontendLogger,
} from './bridge/kernel_bridge';
import { CadPolylineEntity } from './cad/cad_types';
import { AdvancedAnalysisController } from './controllers/advanced_analysis_controller';
import { AppSharedContext } from './controllers/app_state';
import { CadController } from './controllers/cad_controller';
import { EarthworkGradingController } from './controllers/earthwork_grading_controller';
import { InspectorController } from './controllers/inspector_controller';
import { PeriodController } from './controllers/period_controller';
import { ProjectExplorerController } from './controllers/project_explorer_controller';
import { ProjectIoController } from './controllers/project_io_controller';
import { VerificationDeliveryController } from './controllers/verification_delivery_controller';
import { GeoViewport3D } from './renderer/geo_viewport';
import { DxfImportedEntityRecord, PERIOD_COLOR_PALETTE } from './types/geo_protocol';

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

/**
 * 按 DXF 原始图层名称计算确定性主题配色，确保同一 CAD 图层的图元视觉统一
 */
function pickColorForDxfLayer(layerName: string): string {
  let hash = 2166136261;
  for (let i = 0; i < layerName.length; ++i) {
    hash ^= layerName.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = Math.abs(hash) % PERIOD_COLOR_PALETTE.length;
  return PERIOD_COLOR_PALETTE[idx];
}

class GeoStudioApplication {
  private readonly ctx: AppSharedContext;
  private readonly periodCtrl: PeriodController;
  private readonly cadCtrl: CadController;
  private readonly ewGradingCtrl: EarthworkGradingController;
  private readonly advAnalysisCtrl: AdvancedAnalysisController;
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
    // 阶段 A：构建全部 9 大业务控制器实例（严格零构造期回调重入副作用）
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

    this.advAnalysisCtrl = new AdvancedAnalysisController(this.ctx, {
      getActiveRoiPolygon: () => this.cadCtrl.getActiveRoiPolygon(),
      getCadEntities: () => this.cadCtrl.getEngine().getEntities(),
      getSelectedCadEntityId: () => this.cadCtrl.getEngine().getSelectedEntityId(),
      onImportDxfEntitiesToCad: (importedList, rtcOrigin, localMin, localMax) =>
        this.mergeImportedDxfIntoCad(importedList, rtcOrigin, localMin, localMax),
      onStartWaterDropTool: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
        this.periodCtrl.switchTool('water-drop');
      },
      onStartMeasureDistTool: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
        this.periodCtrl.switchTool('measure-dist');
      },
      onStartMeasureAreaTool: () => {
        this.cadCtrl.cancelDrawingOrSelectIfActive(true);
        this.periodCtrl.switchTool('measure-area');
      },
      onResetToolToOrbit: () => this.periodCtrl.switchTool('orbit'),
    });

    this.periodCtrl = new PeriodController(this.ctx, {
      onMasterRtcInitialized: (midGlobalZ) => {
        this.cadCtrl.setUniformGlobalElevation(midGlobalZ);
        this.ewGradingCtrl.syncSuggestedDesignElevation(midGlobalZ);
        this.advAnalysisCtrl.syncSuggestedDesignElevation(midGlobalZ);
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
      onWaterDropClick: (localPos) => {
        void this.advAnalysisCtrl.handleTraceWaterDropAt(localPos);
      },
      onMeasureDistanceUpdate: (points) => {
        this.advAnalysisCtrl.handleMeasureDistancePoints(points);
      },
      onCommitMeasureArea: (polygon) => {
        void this.advAnalysisCtrl.handleMeasureAreaPolygon(polygon);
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
      onSwitchAnalysisSubMode: (mode) => {
        this.advAnalysisCtrl.switchAnalysisSubMode(mode);
      },
    });

    // =========================================================================
    // 阶段 B：挂接观察者事件总线、全局异常守护与全部 UI / 视口监听器
    // =========================================================================

    this.ctx.onExplorerNeedsRefresh = () => this.explorerCtrl.render();
    this.ctx.onInspectorNeedsRefresh = () => this.inspectorCtrl.renderInspector();
    this.ctx.onRibbonTabChanged = (tab) => this.inspectorCtrl.switchRibbonTab(tab, false);
    this.ctx.onPeriodSelectorsSynced = () => this.advAnalysisCtrl.refreshStrataLayerTinSelectors();

    this.installGlobalErrorHooks();
    this.bindViewportBridgeEvents();
    this.projectIoCtrl.bindEvents();
    this.periodCtrl.bindEvents();
    this.cadCtrl.bindEvents();
    this.ewGradingCtrl.bindEvents();
    this.advAnalysisCtrl.bindEvents();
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
      `系统就绪 (${bridge.backendName}) — 完整支持七步土石方全流程（DXF双向读写 / 多地层剥离 / 水文积水 / 3D量测 / 核验与审计交付）`
    );
    frontendLogger.info(
      'APP',
      () => `GeoStudio 3D v3.3 七步全过程土石方系统启动完毕 | 后端: ${bridge.backendName}`
    );
  }

  /**
   * 将 C++20 流式导入的 AutoCAD DXF 矢量记录无损并入原生 CAD 引擎，并同步初始化主 RTC 原点与视图焦点
   */
  private mergeImportedDxfIntoCad(
    importedList: DxfImportedEntityRecord[],
    rtcOrigin: [number, number, number],
    localMin: [number, number, number],
    localMax: [number, number, number]
  ): number {
    if (this.ctx.masterRtcOrigin === null) {
      this.ctx.masterRtcOrigin = [...rtcOrigin];
      this.periodCtrl.updateRtcHudDisplay();
      const midGlobalZ = rtcOrigin[2] + 0.5 * (localMin[2] + localMax[2]);
      this.cadCtrl.setUniformGlobalElevation(midGlobalZ);
      this.ewGradingCtrl.syncSuggestedDesignElevation(midGlobalZ);
      this.advAnalysisCtrl.syncSuggestedDesignElevation(midGlobalZ);
    }

    const baseTs = Date.now();
    const converted: CadPolylineEntity[] = [];
    for (let i = 0; i < importedList.length; ++i) {
      const rec = importedList[i];
      if (!rec.vertices || rec.vertices.length === 0) continue;
      const kind: CadPolylineEntity['kind'] =
        rec.kind === 0 ? 'POINT' : rec.kind === 2 ? '3DPOLY' : 'PLINE';

      converted.push({
        id: `dxf_${baseTs}_${i}_${Math.floor(Math.random() * 10000)}`,
        name: rec.displayName || `DXF-${rec.layerName}-${i + 1}`,
        kind,
        closed: kind !== 'POINT' && rec.closed,
        constantLocalZ: rec.constantLocalZ,
        vertices: rec.vertices.map((v) => ({
          x: v.x,
          y: v.y,
          z: v.z,
          bulge: Number.isFinite(v.bulge) ? v.bulge : 0,
        })),
        colorHex: pickColorForDxfLayer(rec.layerName || '0'),
        visible: true,
        role: 'general',
        createdAt: baseTs + i,
      });
    }

    if (converted.length > 0) {
      const existing = this.cadCtrl.getEntitiesSnapshot();
      const drawCfg = this.cadCtrl.getDrawConfigSnapshot();
      this.cadCtrl.restoreFromProject([...existing, ...converted], drawCfg);

      // 若工程尚未导入点云/三角网，自动居中聚焦到刚导入的 DXF 红线范围
      if (this.ctx.periods.length === 0) {
        this.ctx.viewport.focusOnLocalBounds(localMin, localMax);
      }
    }

    this.ctx.notifyExplorerChanged();
    this.ctx.notifyInspectorChanged();
    return converted.length;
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

