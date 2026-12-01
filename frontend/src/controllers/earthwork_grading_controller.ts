/**
 * @file earthwork_grading_controller.ts
 * @brief 任意两期三角网土方算量（方案台账归档）与多级放坡建模控制器 (v3.0.0)
 *
 * 新版第一阶段升级特性：
 *   1. 【算量方案自动归档至工程资源树】：
 *      - 每次执行精确三棱柱算量或网格估算完成后，自动创建 `EarthworkTaskRecord` 存入工程台账，
 *        在左侧工程资源树【土方算量方案与报告】中持久展示，点击任意历史方案即可瞬间回显其完整指标；
 *   2. 【多级放坡成果自动入树与导出联动】：
 *      - 生成放坡设计面或缝合后完整地形后，自动更新 `ctx.hasGradingDesignMesh` / `ctx.hasGradingMergedMesh`
 *        并刷新左侧资源树【地形与设计曲面】节点，随时一键导出 `.sjw`；
 *   3. 【`.geoproj` 工程配置完整双向读写】：
 *      - 提供 `getGradingConfigSnapshot()` 与 `applyGradingConfig(cfg)`，完整保存与还原放坡方向、
 *        自动延长至原地面选项、安全高差上限、平台标高及全部分级坡比与马道参数。
 */

import {
  EarthworkSummary,
  GradingParams,
  SlopeStageSpec,
  SurfaceSlot,
} from '../types/geo_protocol';
import {
  createDefaultGradingConfig,
  EarthworkTaskRecord,
  SavedGradingConfig,
} from '../types/project_schema';
import { AppSharedContext } from './app_state';

export interface EarthworkGradingHooks {
  getActiveRoiPolygon: () => {
    polygon?: Array<[number, number, number]>;
    label: string;
  };
  getActiveGradingPolygon: () => Array<[number, number, number]>;
  onStartManualGradingDraw: () => void;
}

export class EarthworkGradingController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: EarthworkGradingHooks;

  private gradingStages: SlopeStageSpec[] = createDefaultGradingConfig().stages;

  constructor(ctx: AppSharedContext, hooks: EarthworkGradingHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    // Ribbon 快捷打开任务面板按钮
    document.getElementById('btn-ribbon-open-ew')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null });
    });
    document.getElementById('btn-ribbon-ew-exact')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null });
      void this.handleComputeEarthwork(true);
    });
    document.getElementById('btn-ribbon-ew-grid')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: null });
      void this.handleComputeEarthwork(false);
    });
    document.getElementById('btn-ribbon-open-grading')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'grading_task' });
    });
    document.getElementById('btn-ribbon-run-grading')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'grading_task' });
      void this.handleRunSlopeGrading();
    });

    // 右侧土方算量任务面板控件
    document.getElementById('sel-ew-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedEwBaseSlot = Number.isInteger(val) ? val : null;
      this.ctx.markProjectDirty();
    });
    document.getElementById('sel-ew-target-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedEwTargetSlot = Number.isInteger(val) ? val : null;
      this.ctx.markProjectDirty();
    });
    document.getElementById('btn-swap-ew-periods')?.addEventListener('click', () => {
      const tmp = this.ctx.selectedEwBaseSlot;
      this.ctx.selectedEwBaseSlot = this.ctx.selectedEwTargetSlot;
      this.ctx.selectedEwTargetSlot = tmp;
      this.ctx.syncAllPeriodSelectors();
      this.ctx.markProjectDirty();
    });
    document.getElementById('btn-calc-ew-exact')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(true);
    });
    document.getElementById('btn-calc-ew-grid')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(false);
    });

    // 右侧多级放坡任务面板控件
    document.getElementById('sel-grading-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedGradingBaseSlot = Number.isInteger(val) ? val : null;
      this.ctx.markProjectDirty();
    });

    document.getElementById('chk-grade-daylight')?.addEventListener('change', () => {
      this.syncGradingExtensionUiState();
      this.renderGradingStagesList();
      this.ctx.markProjectDirty();
    });
    document.getElementById('chk-grade-extend-last')?.addEventListener('change', () => {
      this.syncGradingExtensionUiState();
      this.renderGradingStagesList();
      this.ctx.markProjectDirty();
    });

    const dirtyIds = [
      'sel-grade-dir',
      'sel-grade-vmode',
      'num-grade-elev',
      'num-grade-step',
      'chk-grade-use-poly-z',
      'num-grade-max-ext-h',
      'chk-grade-stitch',
    ];
    for (const id of dirtyIds) {
      document.getElementById(id)?.addEventListener('change', () => {
        this.ctx.markProjectDirty();
      });
    }

    document.getElementById('btn-add-stage')?.addEventListener('click', () => {
      this.gradingStages.push({
        stageHeight: 6.0,
        slopeRatio: 1.5,
        bermWidth: 1.5,
        bermSlopeRatio: 0.0,
      });
      this.renderGradingStagesList();
      this.ctx.markProjectDirty();
    });

    document.getElementById('btn-draw-grade-poly')?.addEventListener('click', () => {
      this.hooks.onStartManualGradingDraw();
    });
    document.getElementById('btn-run-grading')?.addEventListener('click', () => {
      void this.handleRunSlopeGrading();
    });

    this.syncGradingExtensionUiState();
    this.renderGradingStagesList();
  }

  /**
   * 导出当前多级放坡完整配置快照（供 `.geoproj` 工程文件保存）
   */
  public getGradingConfigSnapshot(): SavedGradingConfig {
    const getNum = (id: string, fallback: number): number => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (!el) return fallback;
      const v = Number.parseFloat(el.value);
      return Number.isFinite(v) ? v : fallback;
    };
    const getChk = (id: string, fallback: boolean): boolean => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      return el ? el.checked : fallback;
    };

    const dirVal = Math.round(getNum('sel-grade-dir', 0)) === 1 ? 1 : 0;
    const rawVm = Math.round(getNum('sel-grade-vmode', 0));
    const vModeVal: -1 | 0 | 1 = rawVm === -1 ? -1 : rawVm === 1 ? 1 : 0;

    return {
      direction: dirVal,
      verticalMode: vModeVal,
      globalDesignElev: getNum('num-grade-elev', 115.0),
      sampleStep: Math.max(0.2, getNum('num-grade-step', 1.5)),
      usePolyOwnZ: getChk('chk-grade-use-poly-z', false),
      autoDaylight: getChk('chk-grade-daylight', true),
      extendLastStage: getChk('chk-grade-extend-last', true),
      maxExtensionHeight: Math.max(5.0, getNum('num-grade-max-ext-h', 500.0)),
      stitchTerrain: getChk('chk-grade-stitch', true),
      stages: this.gradingStages.map((s) => ({ ...s })),
    };
  }

  /**
   * 将 `.geoproj` 中的多级放坡配置无损恢复到界面表单与分级边坡表
   */
  public applyGradingConfig(cfg: SavedGradingConfig): void {
    const setVal = (id: string, val: string): void => {
      const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (el) el.value = val;
    };
    const setChk = (id: string, checked: boolean): void => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.checked = checked;
    };

    setVal('sel-grade-dir', String(cfg.direction));
    setVal('sel-grade-vmode', String(cfg.verticalMode));
    setVal('num-grade-elev', cfg.globalDesignElev.toFixed(2));
    setVal('num-grade-step', String(cfg.sampleStep));
    setChk('chk-grade-use-poly-z', cfg.usePolyOwnZ);
    setChk('chk-grade-daylight', cfg.autoDaylight);
    setChk('chk-grade-extend-last', cfg.extendLastStage);
    setVal('num-grade-max-ext-h', String(cfg.maxExtensionHeight));
    setChk('chk-grade-stitch', cfg.stitchTerrain);

    this.gradingStages =
      cfg.stages.length > 0
        ? cfg.stages.map((s) => ({ ...s }))
        : createDefaultGradingConfig().stages;
    this.syncGradingExtensionUiState();
    this.renderGradingStagesList();
  }

  /**
   * 回显左侧工程资源树中选中的某份历史土方算量方案报告
   */
  public displayHistoricalEarthworkTask(taskId: string): void {
    const task = this.ctx.findEarthworkTask(taskId);
    const metaBox = document.getElementById('ew-active-task-meta');
    if (!task) {
      if (metaBox) metaBox.style.display = 'none';
      return;
    }

    if (metaBox) {
      const dt = new Date(task.createdAt).toLocaleString('zh-CN', { hour12: false });
      metaBox.textContent = `${task.baseName} → ${task.targetName} | ${task.roiName} | ${dt}`;
      metaBox.style.display = 'block';
    }
    this.updateEarthworkUi(task.summary);
  }

  private syncGradingExtensionUiState(): void {
    const daylightChk = document.getElementById('chk-grade-daylight') as HTMLInputElement | null;
    const extChk = document.getElementById('chk-grade-extend-last') as HTMLInputElement | null;
    const maxExtRow = document.getElementById('row-grade-max-ext-h');
    const maxExtInp = document.getElementById('num-grade-max-ext-h') as HTMLInputElement | null;

    const daylightOn = daylightChk ? daylightChk.checked : true;
    if (extChk) extChk.disabled = !daylightOn;
    const extEffective = daylightOn && (extChk ? extChk.checked : true);
    if (maxExtRow) maxExtRow.style.opacity = extEffective ? '1' : '0.45';
    if (maxExtInp) maxExtInp.disabled = !extEffective;
  }

  private isLastStageAutoExtendActive(): boolean {
    const daylightOn =
      (document.getElementById('chk-grade-daylight') as HTMLInputElement | null)?.checked ?? true;
    const extendOn =
      (document.getElementById('chk-grade-extend-last') as HTMLInputElement | null)?.checked ??
      true;
    return daylightOn && extendOn;
  }

  public renderGradingStagesList(): void {
    const container = document.getElementById('grading-stages-list');
    if (!container) return;
    container.innerHTML = '';

    const autoExtendLast = this.isLastStageAutoExtendActive();

    this.gradingStages.forEach((st, idx) => {
      const isLast = idx === this.gradingStages.length - 1;
      const isAutoExtended = isLast && autoExtendLast;

      const row = document.createElement('div');
      row.className = 'stage-row';
      row.innerHTML = `
        <div class="stage-row-title">
          <span>第 ${idx + 1} 级边坡${isAutoExtended ? ' (自动延长至原地面)' : ''}</span>
          ${
            this.gradingStages.length > 1
              ? `<button class="btn btn-sm" data-del-stage="${idx}">删除</button>`
              : ''
          }
        </div>
        <div class="stage-inputs">
          <div>
            <label>${isAutoExtended ? '参考坡高(自动)' : '坡高 (m)'}</label>
            <input type="number" step="0.5" min="${isAutoExtended ? '0' : '0.5'}" value="${st.stageHeight}" data-stage-idx="${idx}" data-field="stageHeight" />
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
          this.ctx.markProjectDirty();
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>('button[data-del-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number.parseInt(btn.dataset.delStage ?? '0', 10);
        if (this.gradingStages.length > 1) {
          this.gradingStages.splice(idx, 1);
          this.renderGradingStagesList();
          this.ctx.markProjectDirty();
        }
      });
    });
  }

  public async handleComputeEarthwork(exactMode: boolean): Promise<void> {
    if (this.ctx.periods.length < 2) {
      this.ctx.setStatus('请至少导入 2 期土方数据后再执行两期土方算量');
      return;
    }
    if (this.ctx.selectedEwBaseSlot === null || this.ctx.selectedEwTargetSlot === null) {
      this.ctx.setStatus('请在右侧土方算量面板选择基准期与对比期');
      return;
    }
    if (this.ctx.selectedEwBaseSlot === this.ctx.selectedEwTargetSlot) {
      this.ctx.setStatus('基准期与对比期不能相同，请选择两个不同期数');
      return;
    }

    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwBaseSlot);
    const targetPeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwTargetSlot);
    const baseName = basePeriod?.name ?? `槽位 ${this.ctx.selectedEwBaseSlot}`;
    const targetName = targetPeriod?.name ?? `槽位 ${this.ctx.selectedEwTargetSlot}`;
    const pairLabel = `${baseName} → ${targetName}`;

    try {
      this.ctx.setStatus(
        exactMode
          ? `正在执行 [${pairLabel} | ${roiDesc}] 高精度三棱柱布尔叠加土方计算...`
          : `正在执行 [${pairLabel} | ${roiDesc}] 并行网格微分快速土方估算...`
      );

      const report: EarthworkSummary = exactMode
        ? await this.ctx.bridge.computeEarthworkExact(
            this.ctx.selectedEwBaseSlot,
            this.ctx.selectedEwTargetSlot,
            roiPolygon
          )
        : await this.ctx.bridge.computeEarthworkGrid(
            this.ctx.selectedEwBaseSlot,
            this.ctx.selectedEwTargetSlot,
            1.0,
            roiPolygon
          );

      // 自动归档该次算量结果至工程资源树“土方算量方案与报告”
      const seq = this.ctx.nextEarthworkTaskSeq++;
      const taskRecord: EarthworkTaskRecord = {
        id: `ew_${Date.now()}_${seq}`,
        name: `算量方案 #${seq} (${exactMode ? '三棱柱' : '网格'})`,
        method: exactMode ? 'exact' : 'grid',
        baseSlot: this.ctx.selectedEwBaseSlot,
        baseName,
        targetSlot: this.ctx.selectedEwTargetSlot,
        targetName,
        roiName: roiDesc,
        createdAt: Date.now(),
        summary: report,
      };
      this.ctx.addEarthworkTask(taskRecord);
      this.ctx.setInspectorTarget({ kind: 'earthwork_task', taskId: taskRecord.id });

      this.ctx.setStatus(
        `[${pairLabel} | ${roiDesc}] 算量完成并已归档 (${(report.elapsedSeconds * 1000).toFixed(1)} ms, 积分微元: ${report.intersectedPrisms.toLocaleString()})`
      );
    } catch (err) {
      this.ctx.reportError('EARTHWORK', `两期土方算量失败 [${pairLabel}]`, err, {
        exactMode,
        baseSlot: this.ctx.selectedEwBaseSlot,
        targetSlot: this.ctx.selectedEwTargetSlot,
        roiPointCount: roiPolygon?.length ?? 0,
      });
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

  public async handleRunSlopeGrading(): Promise<void> {
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedGradingBaseSlot);
    if (!basePeriod || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入至少一期原地面数据并选择放坡基准期后再执行多级放坡');
      return;
    }

    const cfg = this.getGradingConfigSnapshot();
    if (!Number.isFinite(cfg.globalDesignElev)) {
      this.ctx.setStatus('设计平台高程输入非法，请输入有效数字');
      return;
    }
    if (!Number.isFinite(cfg.sampleStep) || cfg.sampleStep < 0.2) {
      this.ctx.setStatus('轮廓加密步长必须大于等于 0.2 米');
      return;
    }

    const localDesignZ = cfg.globalDesignElev - this.ctx.masterRtcOrigin[2];
    let basePoly = this.hooks.getActiveGradingPolygon();
    const useUniformElev = !(cfg.usePolyOwnZ && basePoly.length >= 3);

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
      direction: cfg.direction,
      verticalMode: cfg.verticalMode,
      useUniformBaseElevation: useUniformElev,
      baseElevation: localDesignZ,
      autoDaylightToTerrain: cfg.autoDaylight,
      extendLastStageToTerrain: cfg.autoDaylight && cfg.extendLastStage,
      maxExtensionHeight: cfg.maxExtensionHeight,
      capInwardBottom: true,
      perimeterSampleStep: Math.max(0.25, cfg.sampleStep),
      outputTileSize: 128.0,
    };

    try {
      this.ctx.setStatus(
        `正在基于 [${basePeriod.name}] 执行多级放坡建模${params.extendLastStageToTerrain ? ' (最后一级自动延长至原地面)' : ''}...`
      );
      const res = await this.ctx.bridge.computeSlopeGrading(
        basePeriod.slot,
        basePoly,
        this.gradingStages,
        params,
        cfg.stitchTerrain
      );

      const gradingMgr = this.ctx.viewport.getTinManager(SurfaceSlot.GradingDesignOnly);
      if (gradingMgr) {
        gradingMgr.clearAll();
        await gradingMgr.syncDirtyTiles();
        gradingMgr.setVisible(true);
        this.ctx.hasGradingDesignMesh = true;
        this.ctx.showGradingDesignLayer = true;
      }

      if (cfg.stitchTerrain) {
        const mergedMgr = this.ctx.viewport.getTinManager(SurfaceSlot.GradingMergedTerrain);
        if (mergedMgr) {
          mergedMgr.clearAll();
          await mergedMgr.syncDirtyTiles();
          mergedMgr.setVisible(this.ctx.showGradingMergedLayer);
          this.ctx.hasGradingMergedMesh = true;
        }
      }

      this.ctx.viewport.updateGradingOverlayLines(basePoly, res.daylightPolyline);
      this.ctx.markProjectDirty();
      this.ctx.notifyExplorerChanged();

      const setTxt = (id: string, val: string) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };
      setTxt('res-gr-cut', `${res.earthwork.cutVolumeM3.toFixed(2)} m³`);
      setTxt('res-gr-fill', `${res.earthwork.fillVolumeM3.toFixed(2)} m³`);
      setTxt('res-gr-slope-area', `${res.slopeSurfaceAreaM2.toFixed(2)} m²`);
      setTxt('res-gr-berm-area', `${res.bermSurfaceAreaM2.toFixed(2)} m²`);
      setTxt('res-gr-perim', `${res.daylightPerimeterM.toFixed(2)} m`);
      setTxt('res-gr-conv', res.daylightConverged ? '全封闭相交' : '到达最大级数/上限');

      this.ctx.setStatus(
        `多级放坡建模完成 (${(res.elapsedSeconds * 1000).toFixed(1)} ms) | 填方: ${res.earthwork.fillVolumeM3.toFixed(1)} m³, 挖方: ${res.earthwork.cutVolumeM3.toFixed(1)} m³`
      );
    } catch (err) {
      this.ctx.reportError('GRADING', '多级放坡建模与算量失败', err, {
        originalSlot: basePeriod.slot,
        basePolygonCount: basePoly.length,
        stages: this.gradingStages,
        params,
        stitchTerrain: cfg.stitchTerrain,
      });
    }
  }
}

