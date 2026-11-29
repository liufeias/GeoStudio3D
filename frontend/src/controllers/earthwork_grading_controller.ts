/**
 * @file earthwork_grading_controller.ts
 * @brief 任意两期三角网土方算量与多级放坡建模（含最后一级自动延长至原地面相交）业务控制器
 *
 * 职责范围（高内聚模块化拆分）：
 *   1. 驱动任意两期三角网高精度三棱柱布尔叠加算量与快速网格微分估算，自动消费 CAD 闭合范围线 (ROI)；
 *   2. 驱动向内/向外多级放坡建模、原地面动态求交（Daylighting）、最后一级边坡自动延长至原地面相交
 *      (`extendLastStageToTerrain` + `maxExtensionHeight`) 以及原地面无缝缝合完整地形；
 *   3. 执行严格前置参数校验与详细错误上下文上报，防止非法数值导致内核异常。
 */

import {
  EarthworkSummary,
  GradingParams,
  SlopeStageSpec,
  SurfaceSlot,
} from '../types/geo_protocol';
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

  // 默认三级边坡参数（最后一级在开启自动延长时自动延伸直至与原地面相交）
  private gradingStages: SlopeStageSpec[] = [
    { stageHeight: 6.0, slopeRatio: 1.5, bermWidth: 2.0, bermSlopeRatio: -0.02 },
    { stageHeight: 6.0, slopeRatio: 1.75, bermWidth: 2.0, bermSlopeRatio: -0.02 },
    { stageHeight: 10.0, slopeRatio: 2.0, bermWidth: 0.0, bermSlopeRatio: 0.0 },
  ];

  constructor(ctx: AppSharedContext, hooks: EarthworkGradingHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    // 任意两期土方算量选择器与按钮
    document.getElementById('sel-ew-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedEwBaseSlot = Number.isInteger(val) ? val : null;
    });
    document.getElementById('sel-ew-target-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedEwTargetSlot = Number.isInteger(val) ? val : null;
    });
    document.getElementById('btn-swap-ew-periods')?.addEventListener('click', () => {
      const tmp = this.ctx.selectedEwBaseSlot;
      this.ctx.selectedEwBaseSlot = this.ctx.selectedEwTargetSlot;
      this.ctx.selectedEwTargetSlot = tmp;
      this.ctx.syncAllPeriodSelectors();
    });
    document.getElementById('btn-calc-ew-exact')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(true);
    });
    document.getElementById('btn-calc-ew-grid')?.addEventListener('click', () => {
      void this.handleComputeEarthwork(false);
    });

    // 多级放坡基准期数、最后一级自动延长联动与执行按钮
    document.getElementById('sel-grading-base-period')?.addEventListener('change', (e) => {
      const val = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedGradingBaseSlot = Number.isInteger(val) ? val : null;
    });

    document.getElementById('chk-grade-daylight')?.addEventListener('change', () => {
      this.syncGradingExtensionUiState();
      this.renderGradingStagesList();
    });
    document.getElementById('chk-grade-extend-last')?.addEventListener('change', () => {
      this.syncGradingExtensionUiState();
      this.renderGradingStagesList();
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
      this.hooks.onStartManualGradingDraw();
    });
    document.getElementById('btn-run-grading')?.addEventListener('click', () => {
      void this.handleRunSlopeGrading();
    });

    this.syncGradingExtensionUiState();
    this.renderGradingStagesList();
  }

  /**
   * 同步“自动求交”与“最后一级边坡自动延长至与原地面相交”的控件联动可用状态
   */
  private syncGradingExtensionUiState(): void {
    const daylightChk = document.getElementById('chk-grade-daylight') as HTMLInputElement | null;
    const extChk = document.getElementById('chk-grade-extend-last') as HTMLInputElement | null;
    const maxExtRow = document.getElementById('row-grade-max-ext-h');
    const maxExtInp = document.getElementById('num-grade-max-ext-h') as HTMLInputElement | null;

    const daylightOn = daylightChk ? daylightChk.checked : true;
    if (extChk) {
      extChk.disabled = !daylightOn;
    }
    const extEffective = daylightOn && (extChk ? extChk.checked : true);
    if (maxExtRow) {
      maxExtRow.style.opacity = extEffective ? '1' : '0.45';
    }
    if (maxExtInp) {
      maxExtInp.disabled = !extEffective;
    }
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

  private async handleComputeEarthwork(exactMode: boolean): Promise<void> {
    if (this.ctx.periods.length < 2) {
      this.ctx.setStatus('请至少导入 2 期土方点云数据后再执行两期土方算量');
      return;
    }
    if (this.ctx.selectedEwBaseSlot === null || this.ctx.selectedEwTargetSlot === null) {
      this.ctx.setStatus('请在右侧面板选择基准期与对比期');
      return;
    }
    if (this.ctx.selectedEwBaseSlot === this.ctx.selectedEwTargetSlot) {
      this.ctx.setStatus('基准期与对比期不能相同，请选择两个不同期数');
      return;
    }

    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwBaseSlot);
    const targetPeriod = this.ctx.findPeriodBySlot(this.ctx.selectedEwTargetSlot);
    const pairLabel = `${basePeriod?.name ?? this.ctx.selectedEwBaseSlot} → ${targetPeriod?.name ?? this.ctx.selectedEwTargetSlot}`;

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

      this.updateEarthworkUi(report);
      this.ctx.setStatus(
        `[${pairLabel} | ${roiDesc}] 算量完成 (${(report.elapsedSeconds * 1000).toFixed(1)} ms, 积分微元: ${report.intersectedPrisms.toLocaleString()})`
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

  private async handleRunSlopeGrading(): Promise<void> {
    const basePeriod = this.ctx.findPeriodBySlot(this.ctx.selectedGradingBaseSlot);
    if (!basePeriod || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入至少一期原地面点云并选择放坡基准期后再执行多级放坡');
      return;
    }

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
    const autoDaylight = (document.getElementById('chk-grade-daylight') as HTMLInputElement)
      .checked;
    const extendLastStage =
      (document.getElementById('chk-grade-extend-last') as HTMLInputElement | null)?.checked ??
      true;
    const maxExtHeightRaw = Number.parseFloat(
      (document.getElementById('num-grade-max-ext-h') as HTMLInputElement | null)?.value ?? '500'
    );
    const stitchTerrain = (document.getElementById('chk-grade-stitch') as HTMLInputElement)
      .checked;

    if (!Number.isFinite(globalDesignElev)) {
      this.ctx.setStatus('设计平台高程输入非法，请输入有效数字');
      return;
    }
    if (!Number.isFinite(sampleStep) || sampleStep < 0.2) {
      this.ctx.setStatus('轮廓加密步长必须大于等于 0.2 米');
      return;
    }

    const localDesignZ = globalDesignElev - this.ctx.masterRtcOrigin[2];
    let basePoly = this.hooks.getActiveGradingPolygon();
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
      extendLastStageToTerrain: autoDaylight && extendLastStage,
      maxExtensionHeight:
        Number.isFinite(maxExtHeightRaw) && maxExtHeightRaw > 1.0 ? maxExtHeightRaw : 500.0,
      capInwardBottom: true,
      perimeterSampleStep: Math.max(0.25, sampleStep),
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
        stitchTerrain
      );

      const gradingMgr = this.ctx.viewport.getTinManager(SurfaceSlot.GradingDesignOnly);
      if (gradingMgr) {
        gradingMgr.clearAll();
        await gradingMgr.syncDirtyTiles();
        const chkGrad = document.getElementById('chk-layer-grading') as HTMLInputElement | null;
        if (chkGrad) chkGrad.checked = true;
        gradingMgr.setVisible(true);
      }

      if (stitchTerrain) {
        const mergedMgr = this.ctx.viewport.getTinManager(SurfaceSlot.GradingMergedTerrain);
        if (mergedMgr) {
          mergedMgr.clearAll();
          await mergedMgr.syncDirtyTiles();
        }
      }

      this.ctx.viewport.updateGradingOverlayLines(basePoly, res.daylightPolyline);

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
        stitchTerrain,
      });
    }
  }
}

