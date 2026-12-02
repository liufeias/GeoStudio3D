/**
 * @file project_explorer_controller.ts
 * @brief 左侧唯一真相工程资源树 (Project Explorer) 控制器 (v3.3.0 — 第四阶段全量协同版)
 *
 * 企业级界面交互与架构设计：
 *   1. 【四大工程资产分类树（单源同步、支持折叠与独立计数）】：
 *      - **测绘数据与多期地形 (Periods)**：展示全部 `.dat` 点云与 `.sjw` 三角网期数，
 *        提供行内点云/三角网双独立显隐开关、当前编辑目标星标切换、一键导出 `.sjw` 与双击居中聚焦；
 *      - **放坡与场地设计曲面 (Grading Surfaces)**：纳管系统派生的多级放坡设计面（槽位 2）与
 *        原地面无缝缝合完整地形（槽位 3），支持独立显隐、导出 `.sjw` 与属性直达；
 *      - **CAD 矢量与 DXF 红线实体 (CAD Vectors)**：纳管手绘及双向导入的 `POINT` / `PLINE` / `3DPOLY`，
 *        自动以高对比徽标标注其工程角色（`ROI` 范围线 / `中心线` / `放坡`）与当前多选集状态；
 *      - **土方算量与多地层方案台账 (Earthwork Tasks)**：完整覆盖三棱柱法、快速微分、国标方格网法、
 *        横断面法、零填挖平衡标高试算及第四阶段新增的 **多地层土石方剥离计量 (`strata`)** 归档记录，
 *        点击历史方案立即路由至对应右侧专业工作台并联动高亮三维结果。
 *   2. 【高容错与防事件冒泡保护】：
 *      - 对行内复选框与快捷操作按钮严格执行 `e.stopPropagation()`，避免误触发整行选中或镜头跳转；
 *      - 所有用户输入的工程名、期数名、图层名与方案名均经过严格 HTML 实体转义，杜绝 DOM 注入风险。
 */

import { CadPolylineEntity } from '../cad/cad_types';
import { SlotId, SurfaceSlot } from '../types/geo_protocol';
import {
  EarthworkSubMode,
  EarthworkTaskMethod,
  EarthworkTaskRecord,
} from '../types/project_schema';
import { AppSharedContext } from './app_state';

export interface ProjectExplorerHooks {
  getCadEntities: () => readonly CadPolylineEntity[];
  getCadSelectedEntityIds: () => ReadonlySet<string>;
  onImportFiles: (sjwOnly: boolean) => void;
  onSelectCadEntity: (entityId: string) => void;
  onToggleCadEntityVisible: (entityId: string, visible: boolean) => void;
  onSetActiveEditSlot: (slot: SlotId) => void;
  onExportSlotSjw: (slot: SlotId, label: string) => void;
  onOpenNewEarthworkTask: () => void;
  onOpenNewGradingTask: () => void;
  onStartQuickCadDraw: (kind: 'POINT' | 'PLINE' | '3DPOLY') => void;
}

type ExplorerSectionKey = 'periods' | 'derived' | 'cad' | 'tasks';

function getTaskBadgeSpec(method: EarthworkTaskMethod): { text: string; cls: string } {
  switch (method) {
    case 'exact':
      return { text: '三棱柱', cls: 'cyan' };
    case 'grid':
      return { text: '微分', cls: 'cyan' };
    case 'grid_cells':
      return { text: '方格网', cls: 'amber' };
    case 'section':
      return { text: '横断面', cls: 'green' };
    case 'balance':
      return { text: '平衡Z', cls: 'emerald' };
    case 'strata':
      return { text: '多地层', cls: 'rose' };
  }
}

function getEarthworkSubModeForTask(method: EarthworkTaskMethod): EarthworkSubMode {
  switch (method) {
    case 'grid_cells':
      return 'grid_cells';
    case 'section':
      return 'section';
    case 'balance':
      return 'balance';
    default:
      return 'tin';
  }
}

export class ProjectExplorerController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: ProjectExplorerHooks;

  // 各资源分组折叠展开状态（默认全部展开以方便工程全局总览）
  private readonly expandedSections: Record<ExplorerSectionKey, boolean> = {
    periods: true,
    derived: true,
    cad: true,
    tasks: true,
  };

  constructor(ctx: AppSharedContext, hooks: ProjectExplorerHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    document.getElementById('btn-explorer-overview')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'overview' });
    });
  }

  /**
   * 依据单一真相状态中心全量重绘左侧工程资源树（保持滚动位置稳定不跳动）
   */
  public render(): void {
    const container = document.getElementById('project-explorer-tree');
    if (!container) return;

    const overviewBtn = document.getElementById('btn-explorer-overview');
    if (overviewBtn) {
      overviewBtn.classList.toggle('active', this.ctx.inspectorTarget.kind === 'overview');
    }

    const prevScrollTop = container.scrollTop;
    const frag = document.createDocumentFragment();

    frag.appendChild(this.buildPeriodsSection());
    frag.appendChild(this.buildDerivedSurfacesSection());
    frag.appendChild(this.buildCadEntitiesSection());
    frag.appendChild(this.buildEarthworkTasksSection());

    container.innerHTML = '';
    container.appendChild(frag);
    container.scrollTop = prevScrollTop;
  }

  // ============================================================================
  // 一、分组 1：测绘数据与多期地形 (Periods)
  // ============================================================================

  private buildPeriodsSection(): HTMLElement {
    const count = this.ctx.periods.length;
    const { section, body } = this.createSectionShell(
      'periods',
      `测绘数据与多期地形 (${count})`,
      '+ 导入',
      '导入多期 .dat 点云或 .sjw 三角网',
      () => this.hooks.onImportFiles(false)
    );

    if (!this.expandedSections.periods) return section;

    if (count === 0) {
      body.appendChild(this.createEmptyHint('尚未导入地形数据，请点击右上角“+ 导入”'));
      return section;
    }

    for (const p of this.ctx.periods) {
      const isSelected =
        this.ctx.inspectorTarget.kind === 'period' &&
        this.ctx.inspectorTarget.slot === p.slot;
      const isEditTarget = this.ctx.activeEditSlot === p.slot;
      const triCount = p.tinSummary?.tinTriangles ?? 0;

      const row = document.createElement('div');
      row.className = `tree-item${isSelected ? ' active' : ''}`;
      row.title = `${p.name}\n来源: ${p.fileName}\n双击居中定位，单击查看属性`;

      // 三角网快速显隐复选框
      const chkTin = document.createElement('input');
      chkTin.type = 'checkbox';
      chkTin.checked = p.showTin;
      chkTin.title = '切换本期三角网 (TIN) 显隐';
      chkTin.addEventListener('click', (e) => e.stopPropagation());
      chkTin.addEventListener('change', () => {
        p.showTin = chkTin.checked;
        this.ctx.viewport.getTinManager(p.slot)?.setVisible(p.showTin);
        this.ctx.markProjectDirty();
      });
      row.appendChild(chkTin);

      // 期数主题色块
      const swatch = document.createElement('span');
      swatch.className = 'tree-swatch';
      swatch.style.background = p.colorHex;
      row.appendChild(swatch);

      // 名称与测点/三角面片数摘要
      const labelWrap = document.createElement('div');
      labelWrap.className = 'tree-label-wrap';
      labelWrap.innerHTML = `
        <span class="tree-item-name">${this.escapeHtml(p.name)}</span>
        <span class="tree-item-sub">${p.sourceFormat.toUpperCase()} · ${p.datSummary.validPoints.toLocaleString()}点 · ${triCount.toLocaleString()}面</span>
      `;
      row.appendChild(labelWrap);

      if (isEditTarget) {
        const editBadge = document.createElement('span');
        editBadge.className = 'tree-badge cyan';
        editBadge.textContent = '编辑';
        editBadge.title = '当前活动拾取与拓扑修编目标曲面';
        row.appendChild(editBadge);
      }

      // 点云独立显隐微型按钮
      const btnPc = document.createElement('button');
      btnPc.className = 'tree-mini-btn';
      btnPc.textContent = p.showPointCloud ? '点开' : '点关';
      btnPc.title = '切换本期八叉树点云显隐';
      if (p.showPointCloud) {
        btnPc.style.color = '#86efac';
        btnPc.style.borderColor = 'rgba(34, 197, 94, 0.5)';
      }
      btnPc.addEventListener('click', (e) => {
        e.stopPropagation();
        p.showPointCloud = !p.showPointCloud;
        this.ctx.viewport.getOctreeManager(p.slot)?.setVisible(p.showPointCloud);
        this.ctx.viewport.rebalancePointBudgets();
        this.ctx.markProjectDirty();
        this.render();
      });
      row.appendChild(btnPc);

      // 若非当前编辑目标，提供一键设为编辑目标微型按钮
      if (!isEditTarget) {
        const btnSetEdit = document.createElement('button');
        btnSetEdit.className = 'tree-mini-btn';
        btnSetEdit.textContent = '编';
        btnSetEdit.title = '设为当前活动拾取与修编目标期';
        btnSetEdit.addEventListener('click', (e) => {
          e.stopPropagation();
          this.hooks.onSetActiveEditSlot(p.slot);
        });
        row.appendChild(btnSetEdit);
      }

      row.addEventListener('click', () => {
        this.ctx.setInspectorTarget({ kind: 'period', slot: p.slot });
      });
      row.addEventListener('dblclick', () => {
        this.ctx.viewport.focusOnLocalBounds(p.datSummary.localMin, p.datSummary.localMax);
        this.ctx.setStatus(`已将三维视角居中定位至: ${p.name}`);
      });

      body.appendChild(row);
    }

    return section;
  }

  // ============================================================================
  // 二、分组 2：放坡与场地设计曲面 (Grading Surfaces)
  // ============================================================================

  private buildDerivedSurfacesSection(): HTMLElement {
    const derivedCount =
      (this.ctx.hasGradingDesignMesh ? 1 : 0) + (this.ctx.hasGradingMergedMesh ? 1 : 0);
    const { section, body } = this.createSectionShell(
      'derived',
      `放坡与设计曲面 (${derivedCount})`,
      '放坡设计',
      '打开多级放坡参数设计面板',
      () => this.hooks.onOpenNewGradingTask()
    );

    if (!this.expandedSections.derived) return section;

    if (derivedCount === 0) {
      body.appendChild(this.createEmptyHint('尚未生成多级放坡设计面或缝合地形'));
      return section;
    }

    const addDerivedRow = (
      slot: SlotId,
      label: string,
      colorHex: string,
      isVisible: boolean,
      onToggle: (v: boolean) => void
    ): void => {
      const isSelected =
        this.ctx.inspectorTarget.kind === 'derived_surface' &&
        this.ctx.inspectorTarget.slot === slot;
      const triCount = this.ctx.viewport.getTinManager(slot)?.getTotalTriangleCount() ?? 0;

      const row = document.createElement('div');
      row.className = `tree-item${isSelected ? ' active' : ''}`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = isVisible;
      chk.title = `切换 [${label}] 显隐`;
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        onToggle(chk.checked);
        this.ctx.viewport.getTinManager(slot)?.setVisible(chk.checked);
      });
      row.appendChild(chk);

      const sw = document.createElement('span');
      sw.className = 'tree-swatch';
      sw.style.background = colorHex;
      row.appendChild(sw);

      const lw = document.createElement('div');
      lw.className = 'tree-label-wrap';
      lw.innerHTML = `
        <span class="tree-item-name">${this.escapeHtml(label)}</span>
        <span class="tree-item-sub">系统槽位 #${slot} · ${triCount.toLocaleString()} 面</span>
      `;
      row.appendChild(lw);

      const btnSjw = document.createElement('button');
      btnSjw.className = 'tree-mini-btn';
      btnSjw.textContent = 'SJW';
      btnSjw.title = `无损导出 [${label}] 为 .sjw 三角网`;
      btnSjw.addEventListener('click', (e) => {
        e.stopPropagation();
        this.hooks.onExportSlotSjw(slot, label);
      });
      row.appendChild(btnSjw);

      row.addEventListener('click', () => {
        this.ctx.setInspectorTarget({ kind: 'derived_surface', slot });
      });

      body.appendChild(row);
    };

    if (this.ctx.hasGradingDesignMesh) {
      addDerivedRow(
        SurfaceSlot.GradingDesignOnly,
        '多级放坡设计面',
        '#f59e0b',
        this.ctx.showGradingDesignLayer,
        (v) => {
          this.ctx.showGradingDesignLayer = v;
        }
      );
    }

    if (this.ctx.hasGradingMergedMesh) {
      addDerivedRow(
        SurfaceSlot.GradingMergedTerrain,
        '放坡缝合完整地形',
        '#22c55e',
        this.ctx.showGradingMergedLayer,
        (v) => {
          this.ctx.showGradingMergedLayer = v;
        }
      );
    }

    return section;
  }

  // ============================================================================
  // 三、分组 3：CAD 矢量与 DXF 红线实体 (CAD Vectors)
  // ============================================================================

  private buildCadEntitiesSection(): HTMLElement {
    const entities = this.hooks.getCadEntities();
    const selectedSet = this.hooks.getCadSelectedEntityIds();

    const { section, body } = this.createSectionShell(
      'cad',
      `CAD 矢量与 DXF 红线 (${entities.length})`,
      '+ PLINE',
      '快速绘制一条 AutoCAD 二维多段线',
      () => this.hooks.onStartQuickCadDraw('PLINE')
    );

    if (!this.expandedSections.cad) return section;

    if (entities.length === 0) {
      body.appendChild(
        this.createEmptyHint('暂无矢量对象（支持 PLINE / 3DPOLY / POINT 绘测或导入 DXF 红线）')
      );
      return section;
    }

    // 超大 DXF 图纸性能保护：资源树最多同时展开前 300 条实体，避免万级 DOM 节点卡顿
    const MAX_TREE_CAD_ITEMS = 300;
    const shownCount = Math.min(entities.length, MAX_TREE_CAD_ITEMS);

    for (let i = 0; i < shownCount; ++i) {
      const ent = entities[i];
      const isFocused =
        this.ctx.inspectorTarget.kind === 'cad_entity' &&
        this.ctx.inspectorTarget.entityId === ent.id;
      const isInSelection = selectedSet.has(ent.id);

      const row = document.createElement('div');
      row.className = `tree-item${isFocused ? ' active' : ''}${isInSelection ? ' in-sel' : ''}`;
      row.title = `${ent.name} (${ent.kind}, ${ent.vertices.length} 顶点)\n单击查看属性，双击居中定位`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = ent.visible;
      chk.title = '切换此矢量对象显隐';
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        this.hooks.onToggleCadEntityVisible(ent.id, chk.checked);
      });
      row.appendChild(chk);

      const kindBadge = document.createElement('span');
      kindBadge.className = `cad-kind-badge ${
        ent.kind === 'POINT' ? 'point' : ent.kind === '3DPOLY' ? 'poly3d' : 'pline'
      }`;
      kindBadge.textContent = ent.kind === 'POINT' ? 'PT' : ent.kind === '3DPOLY' ? '3D' : '2D';
      row.appendChild(kindBadge);

      const lw = document.createElement('div');
      lw.className = 'tree-label-wrap';
      lw.innerHTML = `
        <span class="tree-item-name">${this.escapeHtml(ent.name)}</span>
        <span class="tree-item-sub">${ent.vertices.length} 点${ent.closed ? ' · 闭合' : ''}</span>
      `;
      row.appendChild(lw);

      // 业务工程角色徽标（算量 ROI / 横断面中心线 / 多级放坡轮廓）
      if (ent.id === this.ctx.activeRoiEntityId) {
        row.appendChild(this.createRoleBadge('ROI', 'cyan', '已绑定为土方/热力/水文算量范围线'));
      }
      if (ent.id === this.ctx.activeAlignmentEntityId) {
        row.appendChild(this.createRoleBadge('中心线', 'emerald', '已绑定为横断面路线中心线'));
      }
      if (ent.id === this.ctx.activeGradingEntityId) {
        row.appendChild(this.createRoleBadge('放坡', 'amber', '已绑定为多级放坡基准轮廓'));
      }

      row.addEventListener('click', () => {
        this.hooks.onSelectCadEntity(ent.id);
      });
      row.addEventListener('dblclick', () => {
        if (ent.vertices.length === 0) return;
        let minX = Number.POSITIVE_INFINITY, minY = Number.POSITIVE_INFINITY, minZ = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY, maxY = Number.NEGATIVE_INFINITY, maxZ = Number.NEGATIVE_INFINITY;
        for (const v of ent.vertices) {
          const vz = ent.kind === 'PLINE' ? ent.constantLocalZ : v.z;
          minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
          minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y);
          minZ = Math.min(minZ, vz); maxZ = Math.max(maxZ, vz);
        }
        const pad = Math.max(8, Math.hypot(maxX - minX, maxY - minY) * 0.2);
        this.ctx.viewport.focusOnLocalBounds(
          [minX - pad, minY - pad, minZ - 5],
          [maxX + pad, maxY + pad, maxZ + 5]
        );
      });

      body.appendChild(row);
    }

    if (entities.length > MAX_TREE_CAD_ITEMS) {
      body.appendChild(
        this.createEmptyHint(
          `仅列示前 ${MAX_TREE_CAD_ITEMS} / ${entities.length} 个矢量对象（全部均已正常渲染并可框选/导出）`
        )
      );
    }

    return section;
  }

  // ============================================================================
  // 四、分组 4：土方算量与多地层剥离方案台账 (Earthwork Tasks)
  // ============================================================================

  private buildEarthworkTasksSection(): HTMLElement {
    const tasks = this.ctx.earthworkTasks;
    const { section, body } = this.createSectionShell(
      'tasks',
      `土方算量与地层报告 (${tasks.length})`,
      '+ 算量',
      '打开四大土方算量工作台',
      () => this.hooks.onOpenNewEarthworkTask()
    );

    if (!this.expandedSections.tasks) return section;

    if (tasks.length === 0) {
      body.appendChild(this.createEmptyHint('尚未归档任何土方算量或多地层剥离报告'));
      return section;
    }

    for (const task of tasks) {
      body.appendChild(this.buildTaskRow(task));
    }

    return section;
  }

  private buildTaskRow(task: EarthworkTaskRecord): HTMLElement {
    const isSelected =
      this.ctx.inspectorTarget.kind === 'earthwork_task' &&
      this.ctx.inspectorTarget.taskId === task.id;
    const badge = getTaskBadgeSpec(task.method);

    const row = document.createElement('div');
    row.className = `tree-item${isSelected ? ' active' : ''}`;
    row.title = `${task.name}\n${task.baseName} → ${task.targetName}\n范围: ${task.roiName}${
      task.paramsNote ? `\n参数: ${task.paramsNote}` : ''
    }`;

    const badgeEl = document.createElement('span');
    badgeEl.className = `tree-badge ${badge.cls}`;
    badgeEl.textContent = badge.text;
    row.appendChild(badgeEl);

    const lw = document.createElement('div');
    lw.className = 'tree-label-wrap';
    const subText =
      task.method === 'strata' && task.strataSummary
        ? `挖 ${task.summary.cutVolumeM3.toFixed(1)}m³ · ¥${task.strataSummary.totalEstimatedCostCny.toFixed(0)}`
        : `挖 ${task.summary.cutVolumeM3.toFixed(1)} · 填 ${task.summary.fillVolumeM3.toFixed(1)}m³`;
    lw.innerHTML = `
      <span class="tree-item-name">${this.escapeHtml(task.name)}</span>
      <span class="tree-item-sub">${subText}</span>
    `;
    row.appendChild(lw);

    const delBtn = document.createElement('button');
    delBtn.className = 'tree-mini-btn danger';
    delBtn.textContent = '删';
    delBtn.title = '从工程台账中移除此条算量报告';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.ctx.removeEarthworkTask(task.id);
    });
    row.appendChild(delBtn);

    row.addEventListener('click', () => {
      if (task.method === 'strata') {
        this.ctx.setActiveRibbonTab('analysis');
        this.ctx.setInspectorTarget({ kind: 'analysis_task', subMode: 'strata' });
        this.ctx.setStatus(
          `查看归档方案 [${task.name}] | 总挖=${task.summary.cutVolumeM3.toFixed(2)} m³ | ${task.paramsNote ?? ''}`
        );
      } else {
        this.ctx.setActiveRibbonTab('earthwork');
        this.ctx.setInspectorTarget({
          kind: 'earthwork_task',
          taskId: task.id,
          subMode: getEarthworkSubModeForTask(task.method),
        });
      }
    });

    return row;
  }

  // ============================================================================
  // 五、通用树节构建与安全 HTML 转义工具
  // ============================================================================

  private createSectionShell(
    key: ExplorerSectionKey,
    title: string,
    actionLabel: string,
    actionTitle: string,
    onAction: () => void
  ): { section: HTMLElement; body: HTMLElement } {
    const expanded = this.expandedSections[key];
    const section = document.createElement('section');
    section.className = 'tree-section';

    const header = document.createElement('div');
    header.className = 'tree-section-header';

    const toggle = document.createElement('div');
    toggle.className = 'tree-section-toggle';
    toggle.innerHTML = `
      <span class="tree-arrow">${expanded ? '▾' : '▸'}</span>
      <span class="tree-section-title">${this.escapeHtml(title)}</span>
    `;
    toggle.addEventListener('click', () => {
      this.expandedSections[key] = !this.expandedSections[key];
      this.render();
    });
    header.appendChild(toggle);

    const actBtn = document.createElement('button');
    actBtn.className = 'tree-section-act';
    actBtn.textContent = actionLabel;
    actBtn.title = actionTitle;
    actBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onAction();
    });
    header.appendChild(actBtn);

    section.appendChild(header);

    const body = document.createElement('div');
    body.className = 'tree-section-body';
    if (!expanded) body.style.display = 'none';
    section.appendChild(body);

    return { section, body };
  }

  private createEmptyHint(text: string): HTMLElement {
    const div = document.createElement('div');
    div.className = 'tree-empty';
    div.textContent = text;
    return div;
  }

  private createRoleBadge(text: string, cls: string, title: string): HTMLElement {
    const sp = document.createElement('span');
    sp.className = `tree-badge ${cls}`;
    sp.textContent = text;
    sp.title = title;
    return sp;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

