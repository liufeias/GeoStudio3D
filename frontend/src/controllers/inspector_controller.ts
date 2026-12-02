/**
 * @file inspector_controller.ts
 * @brief 顶部 7 步工程作业流水线 (Ribbon)、视口悬浮视图条与右侧上下文动态属性面板控制器 (v3.3.0)
 *
 * 第四阶段核心升级要点：
 *   1. 【完整七步工程全过程协同流水线】：
 *      - 新增第 6 步【6. 深化分析 (`analysis`)】，与【7. 核验与交付 (`delivery`)】协同构成企业级全流程；
 *   2. 【右侧上下文动态检查器 9 种任务视图无缝切换】：
 *      - 新增 `case 'analysis_task'` 专属路由，自动联动展示 `#inspector-task-analysis` 深化分析工作台
 *        （多地层土石方剥离计量 / 场地水文排水与落水追踪 / 三维精密空间量测）；
 *   3. 【工程总览升级为七步全流程导引】：
 *      - 清晰引导从 `.dat`/`.sjw`/`.dxf` 多源导入到多地层结算、水文排涝与 DXF/Excel 审计交付的全部步骤。
 */

import { CadPolylineEntity, computeEntityMetrics } from '../cad/cad_types';
import { TinRenderMode } from '../shaders/terrain_tin_shader';
import { SlotId, SurfaceSlot } from '../types/geo_protocol';
import {
  AdvancedAnalysisSubMode,
  EarthworkSubMode,
  RibbonTabId,
} from '../types/project_schema';
import { AppSharedContext } from './app_state';

export interface InspectorControllerHooks {
  getCadEntityById: (id: string) => CadPolylineEntity | undefined;
  onRenameProject: (newName: string) => void;
  onRenamePeriod: (slot: SlotId, newName: string) => void;
  onChangePeriodColor: (slot: SlotId, colorHex: string) => void;
  onRebuildPeriodTin: (
    slot: SlotId,
    decimationStep: number,
    maxEdgeLength: number
  ) => Promise<void>;
  onSetActiveEditSlot: (slot: SlotId) => void;
  onExportSlotSjw: (slot: SlotId, label: string) => Promise<void>;
  onRemovePeriod: (slot: SlotId) => Promise<void>;
  onRenameCadEntity: (id: string, newName: string) => void;
  onToggleCadEntityVisible: (id: string, visible: boolean) => void;
  onDeleteCadEntity: (id: string) => void;
  onOpenConvertPlineModal: (id: string) => void;
  onToggleCadRoi: (id: string) => void;
  onToggleCadAlignment: (id: string) => void;
  onToggleCadGradingContour: (id: string) => void;
  onApplyCadBreakline: (id: string) => Promise<void>;
  onApplyCadClipTin: (id: string) => Promise<void>;
  onInsertCadPointToTin: (id: string) => Promise<void>;
  onUpdateCadVertexGeodetic: (
    entityId: string,
    vertexIndex: number,
    easting: number,
    northing: number,
    elevH: number
  ) => void;
  onSampleCadVertexFromTin: (entityId: string, vertexIndex: number) => Promise<void>;
  onSwitchEarthworkSubMode: (mode: EarthworkSubMode) => void;
  onDisplayHistoricalEarthworkTask: (taskId: string) => void;
  onSwitchAnalysisSubMode: (mode: AdvancedAnalysisSubMode) => void;
}

const MAX_INLINE_VERTEX_TABLE_ROWS = 120;

export class InspectorController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: InspectorControllerHooks;

  constructor(ctx: AppSharedContext, hooks: InspectorControllerHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    this.bindRibbonTabEvents();
    this.bindViewportFloatingBarEvents();
  }

  // ============================================================================
  // 一、顶部 7 步工程流水线 Ribbon 切换
  // ============================================================================

  private bindRibbonTabEvents(): void {
    document.querySelectorAll<HTMLButtonElement>('.ribbon-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = (btn.dataset.ribbonTab ?? 'project') as RibbonTabId;
        this.switchRibbonTab(tab, true);
      });
    });
  }

  public switchRibbonTab(tab: RibbonTabId, autoFocusTaskPanel = false): void {
    this.ctx.activeRibbonTab = tab;

    document.querySelectorAll<HTMLButtonElement>('.ribbon-tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ribbonTab === tab);
    });

    document.querySelectorAll<HTMLElement>('.ribbon-strip').forEach((strip) => {
      strip.style.display = strip.dataset.ribbonPanel === tab ? 'flex' : 'none';
    });

    if (autoFocusTaskPanel) {
      if (tab === 'surface') {
        this.ctx.setInspectorTarget({ kind: 'tin_edit_task' });
      } else if (tab === 'grading') {
        this.ctx.setInspectorTarget({ kind: 'grading_task' });
      } else if (tab === 'earthwork') {
        this.ctx.setInspectorTarget({
          kind: 'earthwork_task',
          taskId: null,
          subMode: this.ctx.activeEarthworkSubMode,
        });
      } else if (tab === 'analysis') {
        this.ctx.setInspectorTarget({
          kind: 'analysis_task',
          subMode: this.ctx.activeAnalysisSubMode,
        });
      } else if (tab === 'delivery') {
        this.ctx.setInspectorTarget({ kind: 'delivery_task' });
      }
    }
  }

  // ============================================================================
  // 二、三维视口悬浮视图控制条
  // ============================================================================

  private bindViewportFloatingBarEvents(): void {
    const ds = (): typeof this.ctx.displaySettings => this.ctx.displaySettings;

    document.getElementById('btn-toggle-view-drawer')?.addEventListener('click', () => {
      const drawer = document.getElementById('viewport-view-drawer');
      const btn = document.getElementById('btn-toggle-view-drawer');
      if (!drawer) return;
      const open = drawer.style.display === 'none' || drawer.style.display === '';
      drawer.style.display = open ? 'flex' : 'none';
      btn?.classList.toggle('active', open);
    });

    document.getElementById('btn-view-3d')?.addEventListener('click', () => {
      ds().viewMode = '3d';
      this.ctx.viewport.setViewMode('3d');
      this.syncViewModeButtons();
      this.ctx.markProjectDirty();
      this.ctx.setStatus('已切换至 3D 立体透视（中键平移 | 右键拖拽或 Shift+中键旋转 | 左键选择/操作）');
    });

    document.getElementById('btn-view-2d')?.addEventListener('click', () => {
      ds().viewMode = '2d';
      this.ctx.viewport.setViewMode('2d');
      this.syncViewModeButtons();
      this.ctx.markProjectDirty();
      this.ctx.setStatus('已切换至 2D 正射俯视模式（北朝上，最适合 AutoCAD 绘线、拉剖面与水文核查）');
    });

    document.getElementById('chk-show-3d-surface')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().showSurface = checked;
      this.ctx.viewport.setAllTinSurfaceVisible(checked);
      this.ctx.markProjectDirty();
      this.checkTinChannelsNotice();
    });

    document.getElementById('chk-tin-wireframe')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().showWireframe = checked;
      this.ctx.viewport.setAllTinWireframe(checked);
      this.ctx.markProjectDirty();
      this.checkTinChannelsNotice();
    });

    document.getElementById('chk-show-contours')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().showContours = checked;
      this.ctx.viewport.setAllTinContoursVisible(checked);
      this.ctx.markProjectDirty();
      this.checkTinChannelsNotice();
    });

    document.getElementById('chk-3d-shading')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().enable3DShading = checked;
      this.ctx.viewport.set3DShadingEnabled(checked);
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-show-pointcloud')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().showPointCloud = checked;
      this.ctx.viewport.setGlobalPointCloudVisible(checked);
      this.ctx.viewport.rebalancePointBudgets();
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-edl-enable')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().enableEdl = checked;
      this.ctx.viewport.setEdlEnabled(checked);
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-show-refgrid')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().showRefGrid = checked;
      this.ctx.viewport.setReferenceGridVisible(checked);
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-pc-period-tint')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      ds().pointCloudPeriodTint = checked;
      this.ctx.viewport.setPointCloudTintMix(checked ? 0.85 : 0.0);
      this.ctx.markProjectDirty();
    });

    document.getElementById('sel-tin-shader')?.addEventListener('change', (e) => {
      const sel = e.target as HTMLSelectElement;
      const mode = Number.parseInt(sel.value, 10) as TinRenderMode;
      ds().tinRenderMode = mode;
      this.ctx.viewport.setAllUserTinRenderMode(mode);
      this.ctx.markProjectDirty();
      const label = sel.options[sel.selectedIndex]?.text ?? '';
      this.ctx.setStatus(
        ds().showSurface
          ? `三维实体设色方案已切换为: ${label}`
          : `已切换设色方案为 [${label}]（请勾选“实体”以查看着色曲面）`
      );
    });

    const syncContourInputs = (): void => {
      const intEl = document.getElementById('num-contour-interval') as HTMLInputElement | null;
      const majEl = document.getElementById('num-contour-major') as HTMLInputElement | null;
      const interval = intEl ? Number.parseFloat(intEl.value) : 1.0;
      const major = majEl ? Number.parseFloat(majEl.value) : 5.0;
      ds().contourInterval = Number.isFinite(interval) && interval >= 0.05 ? interval : 1.0;
      ds().contourMajorEvery = Number.isFinite(major) && major >= 1 ? Math.round(major) : 5;
      this.ctx.viewport.setContourInterval(ds().contourInterval, ds().contourMajorEvery);
      this.ctx.markProjectDirty();
    };
    document.getElementById('num-contour-interval')?.addEventListener('change', syncContourInputs);
    document.getElementById('num-contour-major')?.addEventListener('change', syncContourInputs);

    document.getElementById('rng-z-exaggeration')?.addEventListener('input', (e) => {
      const val = Number.parseFloat((e.target as HTMLInputElement).value);
      if (Number.isFinite(val)) {
        ds().zExaggeration = val;
        this.ctx.viewport.setZExaggeration(val);
        const lbl = document.getElementById('lbl-z-exaggeration');
        if (lbl) lbl.textContent = `${val.toFixed(1)}x`;
        this.ctx.markProjectDirty();
      }
    });

    document.getElementById('rng-point-budget')?.addEventListener('input', (e) => {
      const budget = Number.parseInt((e.target as HTMLInputElement).value, 10);
      if (Number.isFinite(budget)) {
        ds().pointBudget = budget;
        this.ctx.viewport.setGlobalPointBudget(budget);
        const lbl = document.getElementById('lbl-point-budget');
        if (lbl) lbl.textContent = `${Math.round(budget / 10000)} 万点`;
        this.ctx.markProjectDirty();
      }
    });
  }

  public syncDisplayControlsFromState(): void {
    const s = this.ctx.displaySettings;

    const setChk = (id: string, val: boolean): void => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.checked = val;
    };
    const setVal = (id: string, val: string): void => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (el) el.value = val;
    };

    setChk('chk-show-3d-surface', s.showSurface);
    setChk('chk-tin-wireframe', s.showWireframe);
    setChk('chk-show-contours', s.showContours);
    setChk('chk-3d-shading', s.enable3DShading);
    setChk('chk-show-pointcloud', s.showPointCloud);
    setChk('chk-edl-enable', s.enableEdl);
    setChk('chk-show-refgrid', s.showRefGrid);
    setChk('chk-pc-period-tint', s.pointCloudPeriodTint);
    setVal('sel-tin-shader', String(s.tinRenderMode));
    setVal('num-contour-interval', String(s.contourInterval));
    setVal('num-contour-major', String(s.contourMajorEvery));
    setVal('rng-z-exaggeration', String(s.zExaggeration));
    setVal('rng-point-budget', String(s.pointBudget));

    const zLbl = document.getElementById('lbl-z-exaggeration');
    if (zLbl) zLbl.textContent = `${s.zExaggeration.toFixed(1)}x`;
    const pLbl = document.getElementById('lbl-point-budget');
    if (pLbl) pLbl.textContent = `${Math.round(s.pointBudget / 10000)} 万点`;

    this.syncViewModeButtons();
    this.ctx.viewport.applyDisplaySettings(s);
  }

  private syncViewModeButtons(): void {
    const mode = this.ctx.displaySettings.viewMode;
    document.getElementById('btn-view-3d')?.classList.toggle('active', mode === '3d');
    document.getElementById('btn-view-2d')?.classList.toggle('active', mode === '2d');
  }

  private checkTinChannelsNotice(): void {
    const s = this.ctx.displaySettings;
    if (!s.showSurface && !s.showWireframe && !s.showContours) {
      this.ctx.setStatus('提示：三维实体面、三角网格网线与独立等高线均已关闭，请在视口悬浮条勾选任一项');
    } else if (!s.showSurface && s.showContours && !s.showWireframe) {
      this.ctx.setStatus('当前处于纯三维等高线透空显示模式（计曲线亮青、首曲线亮金）');
    } else if (!s.showSurface && s.showWireframe && !s.showContours) {
      this.ctx.setStatus('当前处于纯三角网高亮拓扑格网模式');
    }
  }

  // ============================================================================
  // 三、右侧上下文动态属性与任务面板 (Context Inspector) 渲染调度
  // ============================================================================

  public renderInspector(): void {
    const titleEl = document.getElementById('inspector-header-title');
    const dynView = document.getElementById('inspector-dynamic-view');
    const taskEdit = document.getElementById('inspector-task-tin-edit');
    const taskGrading = document.getElementById('inspector-task-grading');
    const taskEw = document.getElementById('inspector-task-earthwork');
    const taskAnalysis = document.getElementById('inspector-task-analysis');
    const taskDelivery = document.getElementById('inspector-task-delivery');

    const showOnly = (activeId: string): void => {
      if (dynView) dynView.style.display = activeId === 'dynamic' ? 'flex' : 'none';
      if (taskEdit) taskEdit.style.display = activeId === 'tin_edit' ? 'block' : 'none';
      if (taskGrading) taskGrading.style.display = activeId === 'grading' ? 'block' : 'none';
      if (taskEw) taskEw.style.display = activeId === 'earthwork' ? 'block' : 'none';
      if (taskAnalysis) taskAnalysis.style.display = activeId === 'analysis' ? 'block' : 'none';
      if (taskDelivery) taskDelivery.style.display = activeId === 'delivery' ? 'block' : 'none';
    };

    const target = this.ctx.inspectorTarget;

    switch (target.kind) {
      case 'tin_edit_task':
        if (titleEl) titleEl.textContent = '曲面拓扑修编工作台';
        showOnly('tin_edit');
        return;

      case 'grading_task':
        if (titleEl) titleEl.textContent = '向内 / 向外多级放坡设计';
        showOnly('grading');
        return;

      case 'earthwork_task': {
        if (target.subMode) {
          this.hooks.onSwitchEarthworkSubMode(target.subMode);
        }
        const hist = this.ctx.findEarthworkTask(target.taskId);
        if (titleEl) {
          titleEl.textContent = hist
            ? `算量报告 · ${hist.name}`
            : this.getEarthworkModeTitle(this.ctx.activeEarthworkSubMode);
        }
        showOnly('earthwork');
        if (target.taskId) {
          this.hooks.onDisplayHistoricalEarthworkTask(target.taskId);
        } else {
          const metaBox = document.getElementById('ew-active-task-meta');
          if (metaBox) metaBox.style.display = 'none';
        }
        return;
      }

      case 'analysis_task':
        if (target.subMode) {
          this.hooks.onSwitchAnalysisSubMode(target.subMode);
        }
        if (titleEl) {
          titleEl.textContent = this.getAnalysisModeTitle(this.ctx.activeAnalysisSubMode);
        }
        showOnly('analysis');
        return;

      case 'delivery_task':
        if (titleEl) titleEl.textContent = '成果核验与行业交付工作台';
        showOnly('delivery');
        return;

      case 'overview':
        if (titleEl) titleEl.textContent = '工程概况与七步作业导引';
        showOnly('dynamic');
        if (dynView) this.renderProjectOverviewInspector(dynView);
        return;

      case 'period':
        if (titleEl) titleEl.textContent = '期数与地形曲面属性';
        showOnly('dynamic');
        if (dynView) this.renderPeriodInspector(dynView, target.slot);
        return;

      case 'derived_surface':
        if (titleEl) titleEl.textContent = '派生放坡曲面属性';
        showOnly('dynamic');
        if (dynView) this.renderDerivedSurfaceInspector(dynView, target.slot);
        return;

      case 'cad_entity':
        if (titleEl) titleEl.textContent = 'CAD 矢量属性与节点高程表';
        showOnly('dynamic');
        if (dynView) this.renderCadEntityInspector(dynView, target.entityId);
        return;
    }
  }

  private getEarthworkModeTitle(mode: EarthworkSubMode): string {
    switch (mode) {
      case 'grid_cells':
        return '土方算量 · 国标方格网法';
      case 'section':
        return '土方算量 · 线性工程横断面法';
      case 'balance':
        return '土方算量 · 零填挖平衡标高试算';
      case 'tin':
      default:
        return '土方算量 · 两期三角网三棱柱法';
    }
  }

  private getAnalysisModeTitle(mode: AdvancedAnalysisSubMode): string {
    switch (mode) {
      case 'hydrology':
        return '深化分析 · 场地水文排水与落水追踪';
      case 'measure':
        return '深化分析 · 三维空间精密量测';
      case 'strata':
      default:
        return '深化分析 · 多地层土石方剥离计量';
    }
  }

  private renderProjectOverviewInspector(container: HTMLElement): void {
    const rtc = this.ctx.masterRtcOrigin;
    const rtcStr = rtc
      ? `E = ${rtc[0].toFixed(1)}, N = ${rtc[1].toFixed(1)}, H = ${rtc[2].toFixed(1)}`
      : '尚未建立（导入首个数据或 DXF 自动锁定）';

    let totalTris = 0;
    let totalPts = 0;
    for (const p of this.ctx.periods) {
      totalPts += p.datSummary.validPoints;
      totalTris += p.tinSummary?.tinTriangles ?? 0;
    }

    container.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'panel-card';
    card.innerHTML = `
      <h3 class="card-title">当前工程档案</h3>
      <div class="form-group">
        <label for="inp-insp-proj-name">工程名称</label>
        <input type="text" id="inp-insp-proj-name" class="form-control" value="${this.escapeHtml(this.ctx.projectName)}" />
      </div>
      <div class="insp-kv"><span>工程文件路径:</span><strong>${this.escapeHtml(this.ctx.projectFilePath ?? '未保存（草稿）')}</strong></div>
      <div class="insp-kv"><span>统一 RTC 原点:</span><strong>${rtcStr}</strong></div>
      <div class="result-grid" style="margin-top:8px;">
        <div class="result-item"><span>导入期数</span><strong>${this.ctx.periods.length} 期</strong></div>
        <div class="result-item"><span>累计测点</span><strong>${totalPts.toLocaleString()}</strong></div>
        <div class="result-item"><span>三角网总面数</span><strong>${totalTris.toLocaleString()}</strong></div>
        <div class="result-item"><span>已归档算量</span><strong>${this.ctx.earthworkTasks.length} 份</strong></div>
      </div>
    `;
    container.appendChild(card);

    card.querySelector<HTMLInputElement>('#inp-insp-proj-name')?.addEventListener('change', (e) => {
      const v = (e.target as HTMLInputElement).value.trim();
      if (v.length > 0) this.hooks.onRenameProject(v);
    });

    const guide = document.createElement('div');
    guide.className = 'panel-card';
    guide.innerHTML = `
      <h3 class="card-title">七步标准化土石方工程全过程闭环</h3>
      <ol class="workflow-guide-list">
        <li><strong>1. 工程与数据</strong>：导入多期 <code>.dat</code> 点云、<code>.sjw</code> 三角网或甲方 <code>.dxf</code> 红线图，自动统一主 RTC 原点。</li>
        <li><strong>2. 地形曲面</strong>：执行抽稀重构、外围长边裁剪、翻转边、嵌入特征线及 AutoCAD 窗选删面。</li>
        <li><strong>3. CAD 绘测</strong>：使用 <code>PLINE</code> / <code>3DPOLY</code> / <code>POINT</code> 绘测或导入 DXF 红线，一键绑定为算量范围 (ROI) 与中心线。</li>
        <li><strong>4. 场地与放坡</strong>：配置向内/向外多级边坡与马道（末级自动延长求交原地面）并生成缝合地形。</li>
        <li><strong>5. 土方算量</strong>：内置<strong>三棱柱法</strong>、<strong>国标方格网法</strong>、<strong>横断面法</strong>与<strong>零填挖平衡标高自动试算</strong>。</li>
        <li><strong>6. 深化分析</strong>：执行<strong>多地层土石方剥离计量与造价核算</strong>、<strong>场地水文积水检测与落水径流追踪</strong>及<strong>三维贴地表面积精密量测</strong>。</li>
        <li><strong>7. 核验与交付</strong>：拉线打开<strong>实时 2D 多期剖面窗</strong>、生成<strong>3D 红蓝高差热力图</strong>，一键导出 AutoCAD 分层 <code>.dxf</code> 与五表审计级 <code>.xlsx</code> 计算书。</li>
      </ol>
    `;
    container.appendChild(guide);
  }

  private renderPeriodInspector(container: HTMLElement, slot: SlotId): void {
    const p = this.ctx.findPeriodBySlot(slot);
    if (!p) {
      this.ctx.inspectorTarget = { kind: 'overview' };
      this.renderProjectOverviewInspector(container);
      return;
    }

    const isEditTarget = this.ctx.activeEditSlot === slot;
    const triCount = p.tinSummary?.tinTriangles ?? 0;

    container.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'panel-card';
    card.innerHTML = `
      <h3 class="card-title">基本信息与视觉样式</h3>
      <div class="form-group">
        <label for="inp-insp-per-name">期数 / 曲面名称</label>
        <input type="text" id="inp-insp-per-name" class="form-control" value="${this.escapeHtml(p.name)}" />
      </div>
      <div class="insp-kv"><span>原始来源:</span><strong>${this.escapeHtml(p.fileName)} (${p.sourceFormat.toUpperCase()})</strong></div>
      <div class="insp-kv"><span>有效测点 / 三角形:</span><strong>${p.datSummary.validPoints.toLocaleString()} 点 / ${triCount.toLocaleString()} 面</strong></div>
      <div class="insp-kv"><span>大地高程区间:</span><strong>${p.datSummary.globalMin[2].toFixed(2)} ~ ${p.datSummary.globalMax[2].toFixed(2)} m</strong></div>
      <div class="form-row-2" style="margin-top:8px;">
        <div class="form-group">
          <label for="inp-insp-per-color">主题标识色</label>
          <input type="color" id="inp-insp-per-color" class="form-control color-input" value="${p.colorHex}" />
        </div>
        <div class="form-group">
          <label for="rng-insp-per-opacity">不透明度: <strong id="lbl-insp-op">${Math.round(p.tinOpacity * 100)}%</strong></label>
          <input type="range" id="rng-insp-per-opacity" min="0.15" max="1" step="0.05" value="${p.tinOpacity}" />
        </div>
      </div>
      <div class="inline-actions" style="margin-top:6px;">
        <button id="btn-insp-set-edit" class="btn btn-primary btn-sm" ${isEditTarget ? 'disabled' : ''}>${isEditTarget ? '当前编辑目标' : '设为编辑目标'}</button>
        <button id="btn-insp-focus" class="btn btn-secondary btn-sm">居中定位</button>
      </div>
      <div class="inline-actions" style="margin-top:6px;">
        <button id="btn-insp-export-sjw" class="btn btn-cad btn-sm">导出 .sjw 三角网</button>
        <button id="btn-insp-remove-per" class="btn btn-danger-ghost btn-sm">移除此期</button>
      </div>
    `;
    container.appendChild(card);

    card.querySelector<HTMLInputElement>('#inp-insp-per-name')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLInputElement).value.trim();
      if (val) this.hooks.onRenamePeriod(slot, val);
    });
    card.querySelector<HTMLInputElement>('#inp-insp-per-color')?.addEventListener('input', (e) => {
      this.hooks.onChangePeriodColor(slot, (e.target as HTMLInputElement).value);
    });
    card.querySelector<HTMLInputElement>('#rng-insp-per-opacity')?.addEventListener('input', (e) => {
      const val = Number.parseFloat((e.target as HTMLInputElement).value);
      p.tinOpacity = val;
      const lbl = card.querySelector('#lbl-insp-op');
      if (lbl) lbl.textContent = `${Math.round(val * 100)}%`;
      this.ctx.viewport.getTinManager(slot)?.setOpacity(val);
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();
    });
    card.querySelector('#btn-insp-set-edit')?.addEventListener('click', () => {
      this.hooks.onSetActiveEditSlot(slot);
    });
    card.querySelector('#btn-insp-focus')?.addEventListener('click', () => {
      this.ctx.viewport.focusOnLocalBounds(p.datSummary.localMin, p.datSummary.localMax);
    });
    card.querySelector('#btn-insp-export-sjw')?.addEventListener('click', () => {
      void this.hooks.onExportSlotSjw(slot, p.name);
    });
    card.querySelector('#btn-insp-remove-per')?.addEventListener('click', () => {
      void this.hooks.onRemovePeriod(slot);
    });

    const buildCard = document.createElement('div');
    buildCard.className = 'panel-card';
    buildCard.innerHTML = `
      <h3 class="card-title">曲面构网质量参数</h3>
      <div class="form-row-2">
        <div class="form-group">
          <label for="inp-insp-decimate">抽稀步长 (m, 0=全量)</label>
          <input type="number" id="inp-insp-decimate" class="form-control" min="0" max="50" step="0.1" value="${p.decimationStep}" />
        </div>
        <div class="form-group">
          <label for="inp-insp-maxedge">外围长边裁剪 (m, 0=关)</label>
          <input type="number" id="inp-insp-maxedge" class="form-control" min="0" max="5000" step="5" value="${p.maxEdgeLength}" />
        </div>
      </div>
      <button id="btn-insp-rebuild-tin" class="btn btn-secondary btn-full">按以上参数重新构建本期三角网</button>
    `;
    container.appendChild(buildCard);

    buildCard.querySelector('#btn-insp-rebuild-tin')?.addEventListener('click', () => {
      const dec = Number.parseFloat(
        (buildCard.querySelector('#inp-insp-decimate') as HTMLInputElement).value
      );
      const maxEdge = Number.parseFloat(
        (buildCard.querySelector('#inp-insp-maxedge') as HTMLInputElement).value
      );
      void this.hooks.onRebuildPeriodTin(
        slot,
        Number.isFinite(dec) && dec > 0 ? dec : 0,
        Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : 0
      );
    });
  }

  private renderDerivedSurfaceInspector(container: HTMLElement, slot: SlotId): void {
    const isMerged = slot === SurfaceSlot.GradingMergedTerrain;
    const label = isMerged ? '放坡缝合完整地形' : '多级放坡设计面';
    const triCount = this.ctx.viewport.getTinManager(slot)?.getTotalTriangleCount() ?? 0;

    container.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'panel-card';
    card.innerHTML = `
      <h3 class="card-title">${label}</h3>
      <div class="insp-kv"><span>曲面槽位:</span><strong>系统派生槽位 #${slot}</strong></div>
      <div class="insp-kv"><span>三角面片数:</span><strong>${triCount.toLocaleString()} 面</strong></div>
      <div class="inline-actions" style="margin-top:10px;">
        <button id="btn-derived-export-sjw" class="btn btn-cad btn-sm">无损导出 .sjw</button>
        <button id="btn-derived-edit-grading" class="btn btn-secondary btn-sm">调整放坡参数</button>
      </div>
    `;
    container.appendChild(card);

    card.querySelector('#btn-derived-export-sjw')?.addEventListener('click', () => {
      void this.hooks.onExportSlotSjw(slot, label);
    });
    card.querySelector('#btn-derived-edit-grading')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'grading_task' });
    });
  }

  private renderCadEntityInspector(container: HTMLElement, entityId: string): void {
    const ent = this.hooks.getCadEntityById(entityId);
    if (!ent) {
      this.ctx.inspectorTarget = { kind: 'overview' };
      this.renderProjectOverviewInspector(container);
      return;
    }

    const rtc = this.ctx.masterRtcOrigin ?? [0, 0, 0];
    const metrics = computeEntityMetrics(ent, 1.0);
    const isRoi = ent.id === this.ctx.activeRoiEntityId;
    const isAlignment = ent.id === this.ctx.activeAlignmentEntityId;
    const isGrading = ent.id === this.ctx.activeGradingEntityId;

    container.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'panel-card';

    const minH = (rtc[2] + metrics.minLocalZ).toFixed(3);
    const maxH = (rtc[2] + metrics.maxLocalZ).toFixed(3);
    const zText = ent.kind === 'PLINE' ? `${minH} m (统一)` : `${minH} ~ ${maxH} m`;

    card.innerHTML = `
      <h3 class="card-title">${ent.kind} 矢量对象属性</h3>
      <div class="form-group">
        <label for="inp-insp-cad-name">对象名称</label>
        <input type="text" id="inp-insp-cad-name" class="form-control" value="${this.escapeHtml(ent.name)}" />
      </div>
      <div class="result-grid">
        <div class="result-item"><span>类型 / 状态</span><strong>${ent.kind} (${ent.closed ? '闭合' : '开放'})</strong></div>
        <div class="result-item"><span>控制顶点数</span><strong>${metrics.vertexCount} 点</strong></div>
        <div class="result-item"><span>空间长度</span><strong>${metrics.length3D.toFixed(2)} m</strong></div>
        <div class="result-item"><span>闭合投影面积</span><strong>${ent.closed ? `${metrics.area2D.toFixed(2)} m²` : '---'}</strong></div>
      </div>
      <div class="insp-kv" style="margin-top:6px;"><span>大地高程范围:</span><strong>${zText}</strong></div>
      <div id="insp-cad-action-grid" class="cad-entity-actions" style="margin-top:8px;"></div>
    `;
    container.appendChild(card);

    card.querySelector<HTMLInputElement>('#inp-insp-cad-name')?.addEventListener('change', (e) => {
      const v = (e.target as HTMLInputElement).value.trim();
      if (v) this.hooks.onRenameCadEntity(ent.id, v);
    });

    const actGrid = card.querySelector('#insp-cad-action-grid') as HTMLElement;
    const addActBtn = (
      text: string,
      cls: string,
      disabled: boolean,
      onClick: () => void,
      title?: string
    ): void => {
      const b = document.createElement('button');
      b.className = `btn btn-xs ${cls}`.trim();
      b.textContent = text;
      b.disabled = disabled;
      if (title) b.title = title;
      b.addEventListener('click', onClick);
      actGrid.appendChild(b);
    };

    if (ent.kind === 'POINT') {
      addActBtn('嵌入TIN', 'btn-cad', false, () => void this.hooks.onInsertCadPointToTin(ent.id));
    } else {
      if (ent.kind === 'PLINE') {
        addActBtn('转3DPOLY', 'btn-cad', false, () => this.hooks.onOpenConvertPlineModal(ent.id));
      }
      addActBtn(
        isRoi ? '取消ROI' : '设算量范围',
        isRoi ? 'btn-cad active' : '',
        !ent.closed,
        () => this.hooks.onToggleCadRoi(ent.id),
        '闭合多段线可设为三棱柱、方格网、平衡标高、多地层、水文与 3D 热力图的场地范围线 (ROI)'
      );
      addActBtn(
        isAlignment ? '取消中心线' : '设中心线',
        isAlignment ? 'btn-cad active' : '',
        ent.vertices.length < 2,
        () => this.hooks.onToggleCadAlignment(ent.id),
        '设为横断面法路线中心线或实时剖面核验基准线'
      );
      addActBtn(
        isGrading ? '取消放坡' : '设放坡轮廓',
        isGrading ? 'btn-cad active' : '',
        !ent.closed,
        () => this.hooks.onToggleCadGradingContour(ent.id)
      );
      addActBtn('嵌特征线', '', false, () => void this.hooks.onApplyCadBreakline(ent.id));
      addActBtn('裁剪TIN', '', !ent.closed, () => void this.hooks.onApplyCadClipTin(ent.id));
    }
    addActBtn('删除对象', 'btn-danger-ghost', false, () => this.hooks.onDeleteCadEntity(ent.id));

    const tableCard = document.createElement('div');
    tableCard.className = 'panel-card';
    const shownCount = Math.min(ent.vertices.length, MAX_INLINE_VERTEX_TABLE_ROWS);
    const titleSuffix =
      ent.vertices.length > shownCount ? ` (前 ${shownCount}/${ent.vertices.length} 点)` : '';

    tableCard.innerHTML = `
      <h3 class="card-title">逐节点大地坐标与高程表${titleSuffix}</h3>
      <div class="vertex-table-wrap">
        <table class="vertex-table">
          <thead>
            <tr>
              <th>#</th>
              <th>E (东)</th>
              <th>N (北)</th>
              <th>H (高程)</th>
              <th>采网</th>
            </tr>
          </thead>
          <tbody id="insp-vertex-tbody"></tbody>
        </table>
      </div>
    `;
    container.appendChild(tableCard);

    const tbody = tableCard.querySelector('#insp-vertex-tbody') as HTMLElement;
    for (let i = 0; i < shownCount; ++i) {
      const v = ent.vertices[i];
      const vz = ent.kind === 'PLINE' ? ent.constantLocalZ : v.z;
      const geodE = rtc[0] + v.x;
      const geodN = rtc[1] + v.y;
      const geodH = rtc[2] + vz;

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="vt-idx">${i + 1}</td>
        <td><input type="number" step="0.01" class="vt-inp" data-col="e" value="${geodE.toFixed(3)}" /></td>
        <td><input type="number" step="0.01" class="vt-inp" data-col="n" value="${geodN.toFixed(3)}" /></td>
        <td><input type="number" step="0.01" class="vt-inp" data-col="h" value="${geodH.toFixed(3)}" /></td>
        <td><button class="tree-mini-btn" title="从当前采样三角网采集此节点高程">采</button></td>
      `;

      const commitRow = (): void => {
        const eVal = Number.parseFloat(
          (tr.querySelector('input[data-col="e"]') as HTMLInputElement).value
        );
        const nVal = Number.parseFloat(
          (tr.querySelector('input[data-col="n"]') as HTMLInputElement).value
        );
        const hVal = Number.parseFloat(
          (tr.querySelector('input[data-col="h"]') as HTMLInputElement).value
        );
        if (Number.isFinite(eVal) && Number.isFinite(nVal) && Number.isFinite(hVal)) {
          this.hooks.onUpdateCadVertexGeodetic(ent.id, i, eVal, nVal, hVal);
        }
      };

      tr.querySelectorAll<HTMLInputElement>('input.vt-inp').forEach((inp) => {
        inp.addEventListener('change', commitRow);
      });
      tr.querySelector('button')?.addEventListener('click', () => {
        void this.hooks.onSampleCadVertexFromTin(ent.id, i);
      });

      tbody.appendChild(tr);
    }
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

