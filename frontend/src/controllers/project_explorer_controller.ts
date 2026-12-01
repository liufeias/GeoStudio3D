/**
 * @file project_explorer_controller.ts
 * @brief 左侧唯一真相“工程资源树 (Project Explorer)”控制器
 *
 * 架构设计（借鉴 Autodesk Civil 3D Prospector 对象树）：
 *   将整个工程内的全部数据资产统一收拢为四大清晰分支，告别此前多处重复堆砌的列表卡片：
 *     1. 【测绘点云与原始数据】：管理各期导入的原始点集与八叉树点云显隐；
 *     2. 【地形与设计曲面】：管理各期三角网曲面、当前编辑期标识及系统派生的放坡设计面/缝合地形；
 *     3. 【CAD 矢量图层】：管理全部高程点 (POINT)、二维多段线 (PLINE) 与三维多段线 (3DPOLY)，
 *        直观标注“算量ROI / 放坡轮廓 / 特征线 / 已选”角色标签；
 *     4. 【土方算量方案与报告】：管理工程中保存的历史两期算量成果记录，点击即在右侧面板回看完整报告。
 *
 * 交互规范：
 *   - 勾选框：独立控制单个对象显隐（绝不触发节点选中跳页）；
 *   - 单击节点：选中该对象并在右侧“上下文属性面板”自动展示专属属性/编辑表/报告；
 *   - 双击节点：平滑将三维相机居中聚焦至该曲面或 CAD 矢量对象的空间范围。
 */

import { CadPolylineEntity, tessellateEntityToPoints } from '../cad/cad_types';
import { SlotId, SurfaceSlot } from '../types/geo_protocol';
import { AppSharedContext } from './app_state';

type TreeSectionKey = 'points' | 'surfaces' | 'cad' | 'earthwork';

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
  onStartQuickCadDraw: (kind: 'PLINE' | '3DPOLY' | 'POINT') => void;
}

export class ProjectExplorerController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: ProjectExplorerHooks;

  // 各资源树分支展开状态（默认全部展开，便于一眼掌握工程全貌）
  private readonly expandedSections: Record<TreeSectionKey, boolean> = {
    points: true,
    surfaces: true,
    cad: true,
    earthwork: true,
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
   * 全量重绘左侧工程资源树（高内聚单向数据流，耗时 < 1ms）
   */
  public render(): void {
    const root = document.getElementById('project-explorer-tree');
    if (!root) return;

    const overviewBtn = document.getElementById('btn-explorer-overview');
    overviewBtn?.classList.toggle('active', this.ctx.inspectorTarget.kind === 'overview');

    root.innerHTML = '';

    root.appendChild(this.buildPointCloudSection());
    root.appendChild(this.buildSurfacesSection());
    root.appendChild(this.buildCadVectorsSection());
    root.appendChild(this.buildEarthworkTasksSection());
  }

  // ============================================================================
  // 分支 1：测绘点云与原始数据
  // ============================================================================

  private buildPointCloudSection(): HTMLElement {
    const periods = this.ctx.periods;
    const section = this.createSectionShell(
      'points',
      '测绘点云与原始数据',
      periods.length,
      '+ 导入',
      '导入 .dat 点云或 .sjw 三角网文件',
      () => this.hooks.onImportFiles(false)
    );

    if (!this.expandedSections.points) return section;

    const body = section.querySelector('.tree-section-body') as HTMLElement;
    if (periods.length === 0) {
      body.appendChild(this.createEmptyNode('尚未导入原始点云或 SJW 数据'));
      return section;
    }

    for (const p of periods) {
      const isSelected =
        this.ctx.inspectorTarget.kind === 'period' && this.ctx.inspectorTarget.slot === p.slot;
      const row = document.createElement('div');
      row.className = `tree-item${isSelected ? ' active' : ''}`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = p.showPointCloud;
      chk.title = '显示/隐藏该期八叉树点云';
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        p.showPointCloud = chk.checked;
        this.ctx.viewport.getOctreeManager(p.slot)?.setVisible(chk.checked);
        this.ctx.viewport.rebalancePointBudgets();
        this.ctx.markProjectDirty();
      });

      const swatch = document.createElement('span');
      swatch.className = 'tree-swatch';
      swatch.style.backgroundColor = p.colorHex;

      const labelWrap = document.createElement('div');
      labelWrap.className = 'tree-label-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'tree-item-name';
      nameEl.textContent = p.name;
      nameEl.title = `${p.name}\n来源: ${p.filePath}\n单击查看属性，双击居中`;

      const subEl = document.createElement('span');
      subEl.className = 'tree-item-sub';
      subEl.textContent = `${p.sourceFormat.toUpperCase()} · ${p.datSummary.validPoints.toLocaleString()} 点`;

      labelWrap.appendChild(nameEl);
      labelWrap.appendChild(subEl);

      row.appendChild(chk);
      row.appendChild(swatch);
      row.appendChild(labelWrap);

      row.addEventListener('click', () => {
        this.ctx.setInspectorTarget({ kind: 'period', slot: p.slot });
      });
      row.addEventListener('dblclick', () => {
        this.ctx.viewport.focusOnLocalBounds(p.datSummary.localMin, p.datSummary.localMax);
      });

      body.appendChild(row);
    }

    return section;
  }

  // ============================================================================
  // 分支 2：地形与设计曲面（多期 TIN + 系统派生放坡设计面/缝合地形）
  // ============================================================================

  private buildSurfacesSection(): HTMLElement {
    const derivedCount =
      (this.ctx.hasGradingDesignMesh ? 1 : 0) + (this.ctx.hasGradingMergedMesh ? 1 : 0);
    const totalCount = this.ctx.periods.length + derivedCount;

    const section = this.createSectionShell(
      'surfaces',
      '地形与设计曲面 (TIN)',
      totalCount,
      '放坡',
      '打开多级放坡设计任务面板',
      () => this.hooks.onOpenNewGradingTask()
    );

    if (!this.expandedSections.surfaces) return section;

    const body = section.querySelector('.tree-section-body') as HTMLElement;
    if (totalCount === 0) {
      body.appendChild(this.createEmptyNode('导入数据后自动生成地形曲面'));
      return section;
    }

    for (const p of this.ctx.periods) {
      const isSelected =
        this.ctx.inspectorTarget.kind === 'period' && this.ctx.inspectorTarget.slot === p.slot;
      const isEditTarget = p.slot === this.ctx.activeEditSlot;
      const triCount = p.tinSummary?.tinTriangles ?? 0;

      const row = document.createElement('div');
      row.className = `tree-item${isSelected ? ' active' : ''}`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = p.showTin;
      chk.title = '显示/隐藏该期三角网曲面';
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        p.showTin = chk.checked;
        this.ctx.viewport.getTinManager(p.slot)?.setVisible(chk.checked);
        this.ctx.markProjectDirty();
      });

      const swatch = document.createElement('span');
      swatch.className = 'tree-swatch';
      swatch.style.backgroundColor = p.colorHex;

      const labelWrap = document.createElement('div');
      labelWrap.className = 'tree-label-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'tree-item-name';
      nameEl.textContent = p.name;
      nameEl.title = `${p.name} (${triCount.toLocaleString()} 个三角形)\n双击居中定位`;

      const subEl = document.createElement('span');
      subEl.className = 'tree-item-sub';
      subEl.textContent = `${triCount.toLocaleString()} 面 · ${Math.round(p.tinOpacity * 100)}%`;

      labelWrap.appendChild(nameEl);
      labelWrap.appendChild(subEl);

      row.appendChild(chk);
      row.appendChild(swatch);
      row.appendChild(labelWrap);

      if (isEditTarget) {
        const badge = document.createElement('span');
        badge.className = 'tree-badge cyan';
        badge.textContent = '编辑';
        row.appendChild(badge);
      } else {
        const setEditBtn = document.createElement('button');
        setEditBtn.className = 'tree-mini-btn';
        setEditBtn.textContent = '设编';
        setEditBtn.title = '将此曲面设为当前拾取、框选与拓扑编辑目标';
        setEditBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.hooks.onSetActiveEditSlot(p.slot);
        });
        row.appendChild(setEditBtn);
      }

      row.addEventListener('click', () => {
        this.ctx.setInspectorTarget({ kind: 'period', slot: p.slot });
      });
      row.addEventListener('dblclick', () => {
        this.ctx.viewport.focusOnLocalBounds(p.datSummary.localMin, p.datSummary.localMax);
      });

      body.appendChild(row);
    }

    // 派生放坡设计面节点
    if (this.ctx.hasGradingDesignMesh) {
      body.appendChild(
        this.createDerivedSurfaceRow(
          SurfaceSlot.GradingDesignOnly,
          '多级放坡设计面',
          '#f59e0b',
          this.ctx.showGradingDesignLayer,
          (checked) => {
            this.ctx.showGradingDesignLayer = checked;
            this.ctx.viewport.getTinManager(SurfaceSlot.GradingDesignOnly)?.setVisible(checked);
          }
        )
      );
    }

    // 派生缝合后完整设计地形节点
    if (this.ctx.hasGradingMergedMesh) {
      body.appendChild(
        this.createDerivedSurfaceRow(
          SurfaceSlot.GradingMergedTerrain,
          '放坡缝合完整地形',
          '#22c55e',
          this.ctx.showGradingMergedLayer,
          (checked) => {
            this.ctx.showGradingMergedLayer = checked;
            this.ctx.viewport.getTinManager(SurfaceSlot.GradingMergedTerrain)?.setVisible(checked);
          }
        )
      );
    }

    return section;
  }

  private createDerivedSurfaceRow(
    slot: SlotId,
    title: string,
    colorHex: string,
    visible: boolean,
    onToggle: (checked: boolean) => void
  ): HTMLElement {
    const isSelected =
      this.ctx.inspectorTarget.kind === 'derived_surface' &&
      this.ctx.inspectorTarget.slot === slot;
    const triCount = this.ctx.viewport.getTinManager(slot)?.getTotalTriangleCount() ?? 0;

    const row = document.createElement('div');
    row.className = `tree-item${isSelected ? ' active' : ''}`;

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = visible;
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', () => onToggle(chk.checked));

    const swatch = document.createElement('span');
    swatch.className = 'tree-swatch';
    swatch.style.backgroundColor = colorHex;

    const labelWrap = document.createElement('div');
    labelWrap.className = 'tree-label-wrap';

    const nameEl = document.createElement('span');
    nameEl.className = 'tree-item-name';
    nameEl.textContent = title;

    const subEl = document.createElement('span');
    subEl.className = 'tree-item-sub';
    subEl.textContent = `派生设计面 · ${triCount.toLocaleString()} 面`;

    labelWrap.appendChild(nameEl);
    labelWrap.appendChild(subEl);

    const expBtn = document.createElement('button');
    expBtn.className = 'tree-mini-btn';
    expBtn.textContent = 'SJW';
    expBtn.title = `将 [${title}] 无损导出为 .sjw 文件`;
    expBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.hooks.onExportSlotSjw(slot, title);
    });

    row.appendChild(chk);
    row.appendChild(swatch);
    row.appendChild(labelWrap);
    row.appendChild(expBtn);

    row.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'derived_surface', slot });
    });

    return row;
  }

  // ============================================================================
  // 分支 3：CAD 矢量图层（高程点 POINT / PLINE / 3DPOLY）
  // ============================================================================

  private buildCadVectorsSection(): HTMLElement {
    const entities = this.hooks.getCadEntities();
    const selectedIds = this.hooks.getCadSelectedEntityIds();

    const section = this.createSectionShell(
      'cad',
      'CAD 矢量与范围/特征线',
      entities.length,
      '+ 绘线',
      '快速启动 AutoCAD PLINE 二维多段线命令',
      () => this.hooks.onStartQuickCadDraw('PLINE')
    );

    if (!this.expandedSections.cad) return section;

    const body = section.querySelector('.tree-section-body') as HTMLElement;
    if (entities.length === 0) {
      body.appendChild(this.createEmptyNode('使用顶部 CAD 绘测栏绘制点、PLINE 或 3DPOLY'));
      return section;
    }

    for (const ent of entities) {
      const isInspected =
        this.ctx.inspectorTarget.kind === 'cad_entity' &&
        this.ctx.inspectorTarget.entityId === ent.id;
      const isInSelection = selectedIds.has(ent.id);
      const isRoi = ent.id === this.ctx.activeRoiEntityId;
      const isGrading = ent.id === this.ctx.activeGradingEntityId;

      const row = document.createElement('div');
      row.className = `tree-item${isInspected ? ' active' : ''}${isInSelection ? ' in-sel' : ''}`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = ent.visible;
      chk.title = '显示/隐藏该矢量对象';
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        this.hooks.onToggleCadEntityVisible(ent.id, chk.checked);
      });

      const kindTag = document.createElement('span');
      const kindCls =
        ent.kind === 'POINT' ? 'point' : ent.kind === 'PLINE' ? 'pline' : 'poly3d';
      kindTag.className = `cad-kind-badge ${kindCls}`;
      kindTag.textContent = ent.kind === 'POINT' ? 'PT' : ent.kind === 'PLINE' ? 'PL' : '3P';

      const labelWrap = document.createElement('div');
      labelWrap.className = 'tree-label-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'tree-item-name';
      nameEl.textContent = ent.name;
      nameEl.title = `${ent.name}\n单击编辑属性与节点高程表，双击居中定位`;

      labelWrap.appendChild(nameEl);

      row.appendChild(chk);
      row.appendChild(kindTag);
      row.appendChild(labelWrap);

      if (isRoi) {
        const b = document.createElement('span');
        b.className = 'tree-badge green';
        b.textContent = 'ROI';
        row.appendChild(b);
      } else if (isGrading) {
        const b = document.createElement('span');
        b.className = 'tree-badge amber';
        b.textContent = '放坡';
        row.appendChild(b);
      } else if (ent.role === 'breakline') {
        const b = document.createElement('span');
        b.className = 'tree-badge purple';
        b.textContent = '特征';
        row.appendChild(b);
      } else if (isInSelection) {
        const b = document.createElement('span');
        b.className = 'tree-badge cyan';
        b.textContent = '已选';
        row.appendChild(b);
      }

      row.addEventListener('click', () => {
        this.hooks.onSelectCadEntity(ent.id);
        this.ctx.setInspectorTarget({ kind: 'cad_entity', entityId: ent.id });
      });

      row.addEventListener('dblclick', () => {
        this.focusOnCadEntity(ent);
      });

      body.appendChild(row);
    }

    return section;
  }

  // ============================================================================
  // 分支 4：土方算量方案与报告台账
  // ============================================================================

  private buildEarthworkTasksSection(): HTMLElement {
    const tasks = this.ctx.earthworkTasks;
    const section = this.createSectionShell(
      'earthwork',
      '土方算量方案与报告',
      tasks.length,
      '+ 算量',
      '打开两期土方算量面板执行新计算',
      () => this.hooks.onOpenNewEarthworkTask()
    );

    if (!this.expandedSections.earthwork) return section;

    const body = section.querySelector('.tree-section-body') as HTMLElement;
    if (tasks.length === 0) {
      body.appendChild(this.createEmptyNode('完成算量后，各方案结果将自动归档于此'));
      return section;
    }

    for (const task of tasks) {
      const isSelected =
        this.ctx.inspectorTarget.kind === 'earthwork_task' &&
        this.ctx.inspectorTarget.taskId === task.id;

      const row = document.createElement('div');
      row.className = `tree-item${isSelected ? ' active' : ''}`;

      const badge = document.createElement('span');
      badge.className = `tree-badge ${task.method === 'exact' ? 'cyan' : 'amber'}`;
      badge.textContent = task.method === 'exact' ? '精确' : '网格';

      const labelWrap = document.createElement('div');
      labelWrap.className = 'tree-label-wrap';

      const nameEl = document.createElement('span');
      nameEl.className = 'tree-item-name';
      nameEl.textContent = task.name;
      nameEl.title = `${task.baseName} → ${task.targetName}\n范围: ${task.roiName}`;

      const subEl = document.createElement('span');
      subEl.className = 'tree-item-sub';
      subEl.textContent = `挖 ${task.summary.cutVolumeM3.toFixed(1)} / 填 ${task.summary.fillVolumeM3.toFixed(1)} m³`;

      labelWrap.appendChild(nameEl);
      labelWrap.appendChild(subEl);

      const delBtn = document.createElement('button');
      delBtn.className = 'tree-mini-btn danger';
      delBtn.textContent = '×';
      delBtn.title = '删除该算量方案记录';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.ctx.removeEarthworkTask(task.id);
      });

      row.appendChild(badge);
      row.appendChild(labelWrap);
      row.appendChild(delBtn);

      row.addEventListener('click', () => {
        this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: task.id });
      });

      body.appendChild(row);
    }

    return section;
  }

  private createSectionShell(
    key: TreeSectionKey,
    title: string,
    count: number,
    actionLabel: string,
    actionTitle: string,
    onAction: () => void
  ): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'tree-section';

    const header = document.createElement('div');
    header.className = 'tree-section-header';

    const left = document.createElement('div');
    left.className = 'tree-section-toggle';
    const arrow = document.createElement('span');
    arrow.className = 'tree-arrow';
    arrow.textContent = this.expandedSections[key] ? '▾' : '▸';
    const titleEl = document.createElement('span');
    titleEl.className = 'tree-section-title';
    titleEl.textContent = `${title} (${count})`;

    left.appendChild(arrow);
    left.appendChild(titleEl);
    left.addEventListener('click', () => {
      this.expandedSections[key] = !this.expandedSections[key];
      this.render();
    });

    const actBtn = document.createElement('button');
    actBtn.className = 'tree-section-act';
    actBtn.textContent = actionLabel;
    actBtn.title = actionTitle;
    actBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onAction();
    });

    header.appendChild(left);
    header.appendChild(actBtn);
    wrap.appendChild(header);

    if (this.expandedSections[key]) {
      const body = document.createElement('div');
      body.className = 'tree-section-body';
      wrap.appendChild(body);
    }

    return wrap;
  }

  private createEmptyNode(text: string): HTMLElement {
    const el = document.createElement('div');
    el.className = 'tree-empty';
    el.textContent = text;
    return el;
  }

  private focusOnCadEntity(ent: CadPolylineEntity): void {
    const pts = tessellateEntityToPoints(ent, 1.0, false);
    if (pts.length === 0) return;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;

    for (const p of pts) {
      minX = Math.min(minX, p[0]);
      minY = Math.min(minY, p[1]);
      minZ = Math.min(minZ, p[2]);
      maxX = Math.max(maxX, p[0]);
      maxY = Math.max(maxY, p[1]);
      maxZ = Math.max(maxZ, p[2]);
    }
    const pad = ent.kind === 'POINT' ? 15.0 : 5.0;
    this.ctx.viewport.focusOnLocalBounds(
      [minX - pad, minY - pad, minZ - 2],
      [maxX + pad, maxY + pad, maxZ + 2]
    );
  }
}

