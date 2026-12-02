/**
 * @file verification_delivery_controller.ts
 * @brief 第三/四阶段成果核验与行业交付总控：2D 多期剖面窗 + 3D 红蓝热力图 + 分层 DXF + 五表审计 Excel 计算书 (v3.3.0)
 *
 * 第四阶段同步升级：
 *   - `getTaskMethodLabel` 完整支持第四阶段 `'strata'`（多地层土石方剥离计量）方案归档；
 *   - `handleExportXlsx` 支持勾选附带工作表 5《5_多地层土石方剥离计量》（含各岩土层挖方量、单价与
 *     分项估算造价实时复核公式），并在成果提示条回显写入的多地层行数。
 */

import { CadPolylineEntity, tessellateEntityToPoints } from '../cad/cad_types';
import {
  DxfCadEntityInput,
  DxfExportParams,
  ExcelExportRequest,
  ExcelProfileSheet,
  HeatmapParams,
  HeatmapSummary,
  MultiPeriodProfileResult,
  SlotId,
  SurfaceSlot,
} from '../types/geo_protocol';
import { EarthworkTaskMethod } from '../types/project_schema';
import { AppSharedContext, extractShortFileName } from './app_state';

export interface VerificationDeliveryHooks {
  getActiveRoiPolygon: () => {
    polygon?: Array<[number, number, number]>;
    label: string;
  };
  getCadEntities: () => readonly CadPolylineEntity[];
  getSelectedCadEntityId: () => string | null;
  onStartDrawProfileLine: () => void;
}

interface ProfileSeriesMetaDisplay {
  slotId: SlotId;
  name: string;
  colorHex: string;
}

interface ProfilePlotLayout {
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  plotW: number;
  plotH: number;
  maxDist: number;
  minZ: number;
  maxZ: number;
}

function getTaskMethodLabel(method: EarthworkTaskMethod): string {
  switch (method) {
    case 'exact':
      return '三角网精确三棱柱法';
    case 'grid':
      return '并行网格微分估算';
    case 'grid_cells':
      return '国标方格网法';
    case 'section':
      return '线性工程横断面法';
    case 'balance':
      return '零填挖平衡标高试算';
    case 'strata':
      return '多地层土石方剥离计量';
  }
}

export class VerificationDeliveryController {
  private readonly ctx: AppSharedContext;
  private readonly hooks: VerificationDeliveryHooks;

  private profileSeriesMeta: ProfileSeriesMetaDisplay[] = [];
  private profileHoverIndex: number | null = null;
  private lastPlotLayout: ProfilePlotLayout | null = null;
  private isExportBusy = false;

  constructor(ctx: AppSharedContext, hooks: VerificationDeliveryHooks) {
    this.ctx = ctx;
    this.hooks = hooks;
  }

  public bindEvents(): void {
    this.bindRibbonQuickActions();
    this.bindProfileDockEvents();
    this.bindHeatmapEvents();
    this.bindDxfExportEvents();
    this.bindXlsxExportEvents();

    this.syncHeatmapUniformUiState();
    this.refreshHeatmapLegendUi(null);
  }

  private bindRibbonQuickActions(): void {
    document.getElementById('btn-ribbon-profile-draw')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'delivery_task' });
      this.hooks.onStartDrawProfileLine();
    });
    document.getElementById('btn-ribbon-profile-from-cad')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'delivery_task' });
      void this.handleRunProfileFromSelectedCad();
    });
    document.getElementById('btn-ribbon-gen-heatmap')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'delivery_task' });
      void this.handleGenerateHeatmap();
    });
    document.getElementById('btn-ribbon-export-dxf')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'delivery_task' });
      void this.handleExportDxf();
    });
    document.getElementById('btn-ribbon-export-xlsx')?.addEventListener('click', () => {
      this.ctx.setInspectorTarget({ kind: 'delivery_task' });
      void this.handleExportXlsx();
    });
  }

  // ============================================================================
  // 一、多期实时 2D 高程剖面对比窗（Canvas 绘图 + 3D 双向联动）
  // ============================================================================

  private bindProfileDockEvents(): void {
    document.getElementById('btn-deliv-draw-profile')?.addEventListener('click', () => {
      this.hooks.onStartDrawProfileLine();
    });
    document.getElementById('btn-deliv-profile-from-cad')?.addEventListener('click', () => {
      void this.handleRunProfileFromSelectedCad();
    });
    document.getElementById('btn-deliv-clear-profile')?.addEventListener('click', () => {
      this.closeProfileDock(true);
    });
    document.getElementById('btn-profile-dock-close')?.addEventListener('click', () => {
      this.closeProfileDock(false);
    });
    document.getElementById('btn-profile-dock-resample')?.addEventListener('click', () => {
      if (this.ctx.lastProfileLineLocal.length >= 2) {
        void this.runProfileComparison(this.ctx.lastProfileLineLocal);
      }
    });

    const canvas = document.getElementById('profile-compare-canvas') as HTMLCanvasElement | null;
    if (canvas) {
      canvas.addEventListener('pointermove', (e) => this.handleProfileCanvasPointerMove(e, canvas));
      canvas.addEventListener('pointerleave', () => {
        this.profileHoverIndex = null;
        this.ctx.viewport.setProfileCursorMarker(null);
        this.renderProfileCanvas();
        const readEl = document.getElementById('profile-hover-readout');
        if (readEl) {
          readEl.textContent = '在剖面图上移动鼠标可联动 3D 定位球核查高差，单击任意处可居中定位';
        }
      });
      canvas.addEventListener('click', () => {
        const res = this.ctx.lastProfileResult;
        if (!res || this.profileHoverIndex === null) return;
        const pt = res.planPoints[this.profileHoverIndex];
        if (!pt) return;
        this.ctx.viewport.focusOnLocalBounds(
          [pt[0] - 18, pt[1] - 18, pt[2] - 8],
          [pt[0] + 18, pt[1] + 18, pt[2] + 8]
        );
      });
    }

    window.addEventListener('resize', () => {
      const dock = document.getElementById('profile-compare-dock');
      if (dock && dock.style.display !== 'none' && this.ctx.lastProfileResult) {
        this.renderProfileCanvas();
      }
    });
  }

  public closeProfileDock(clearOverlay: boolean): void {
    const dock = document.getElementById('profile-compare-dock');
    if (dock) dock.style.display = 'none';
    this.profileHoverIndex = null;
    this.ctx.viewport.setProfileCursorMarker(null);
    if (clearOverlay) {
      this.ctx.lastProfileResult = null;
      this.ctx.lastProfileLineLocal = [];
      this.ctx.viewport.clearProfileOverlay();
      this.ctx.setStatus('已关闭 2D 剖面对比窗并清除 3D 剖面切线');
    }
  }

  public async handleRunProfileFromSelectedCad(): Promise<void> {
    const entities = this.hooks.getCadEntities();
    const selId = this.hooks.getSelectedCadEntityId() ?? this.ctx.activeAlignmentEntityId;
    let targetEnt = selId ? entities.find((e) => e.id === selId && e.kind !== 'POINT') : undefined;
    if (!targetEnt) {
      targetEnt = entities.find((e) => e.kind !== 'POINT' && e.vertices.length >= 2);
    }
    if (!targetEnt) {
      this.ctx.setStatus('当前工程尚无可用的 PLINE / 3DPOLY，请点击“3D 视口拉线剖切”直接绘制剖面线');
      return;
    }

    const pts = tessellateEntityToPoints(targetEnt, 1.0, false);
    if (targetEnt.closed && pts.length >= 3) {
      pts.push([...pts[0]]);
    }
    if (pts.length < 2) {
      this.ctx.setStatus('所选多段线有效顶点数不足 2 个，无法剖切');
      return;
    }
    await this.runProfileComparison(pts);
  }

  public async runProfileComparison(polyline: Array<[number, number, number]>): Promise<void> {
    if (polyline.length < 2) {
      this.ctx.setStatus('剖面切线至少需要 2 个顶点');
      return;
    }

    const slotIds: SlotId[] = [];
    const metaList: ProfileSeriesMetaDisplay[] = [];

    for (const p of this.ctx.periods) {
      if (p.tinSummary && p.tinSummary.tinTriangles > 0) {
        slotIds.push(p.slot);
        metaList.push({ slotId: p.slot, name: p.name, colorHex: p.colorHex });
      }
    }
    if (this.ctx.hasGradingDesignMesh) {
      slotIds.push(SurfaceSlot.GradingDesignOnly);
      metaList.push({
        slotId: SurfaceSlot.GradingDesignOnly,
        name: '多级放坡设计面',
        colorHex: '#f59e0b',
      });
    }

    if (slotIds.length === 0) {
      this.ctx.setStatus('请先导入至少一期包含有效三角网的地形数据后再执行剖面核验');
      return;
    }

    const stepVal = this.readNum('num-profile-step', 0.5);
    const safeStep = Math.max(0.05, Math.min(50.0, stepVal));

    try {
      this.ctx.setStatus(`正在对 ${slotIds.length} 期曲面执行实时高程剖面并发采样...`);
      const result = await this.ctx.bridge.sampleMultiPeriodProfile(slotIds, polyline, {
        sampleStepM: safeStep,
        includePolylineVertices: true,
        maxSamples: 4096,
        threadCount: 0,
      });

      this.ctx.lastProfileResult = result;
      this.ctx.lastProfileLineLocal = polyline.map((p) => [p[0], p[1], p[2]]);
      this.profileSeriesMeta = metaList;
      this.profileHoverIndex = null;

      this.ctx.viewport.updateProfileLineOverlay(result.planPoints, true);
      this.openAndRenderProfileDock(result);

      this.ctx.setStatus(
        `实时多期剖面采样完成 (${(result.summary.elapsedSeconds * 1000).toFixed(1)} ms) | 全长 ${result.summary.totalLengthM.toFixed(2)}m, ${result.summary.sampleCount} 采样点, 对比 ${result.summary.seriesCount} 期曲面`
      );
    } catch (err) {
      this.ctx.reportError('PROFILE', '实时多期高程剖面采样失败', err, {
        slotIds,
        pointCount: polyline.length,
        safeStep,
      });
    }
  }

  private openAndRenderProfileDock(result: MultiPeriodProfileResult): void {
    const dock = document.getElementById('profile-compare-dock');
    if (dock) dock.style.display = 'flex';

    const statsEl = document.getElementById('profile-dock-stats');
    if (statsEl) {
      const s = result.summary;
      if (s.hasPairComparison) {
        statsEl.textContent =
          `全长 ${s.totalLengthM.toFixed(2)}m | 步长 ${s.effectiveSampleStepM.toFixed(2)}m | ` +
          `挖面 ${s.pairCutAreaM2.toFixed(2)}m² (最大挖深 ${s.pairMaxCutDepthM.toFixed(2)}m) | ` +
          `填面 ${s.pairFillAreaM2.toFixed(2)}m² (最大填高 ${s.pairMaxFillHeightM.toFixed(2)}m)`;
      } else {
        statsEl.textContent = `全长 ${s.totalLengthM.toFixed(2)}m | 采样 ${s.sampleCount} 点 (步长 ${s.effectiveSampleStepM.toFixed(2)}m)`;
      }
    }

    const legendEl = document.getElementById('profile-dock-legend');
    if (legendEl) {
      legendEl.innerHTML = '';
      for (const s of result.series) {
        const meta = this.findSeriesMeta(s.slotId);
        const item = document.createElement('span');
        item.className = 'profile-legend-item';
        item.innerHTML = `<i style="background:${meta.colorHex};"></i>${this.escapeHtml(meta.name)} (${s.minGlobalZ.toFixed(2)}~${s.maxGlobalZ.toFixed(2)}m)`;
        legendEl.appendChild(item);
      }
    }

    window.requestAnimationFrame(() => this.renderProfileCanvas());
  }

  private renderProfileCanvas(): void {
    const canvas = document.getElementById('profile-compare-canvas') as HTMLCanvasElement | null;
    const result = this.ctx.lastProfileResult;
    if (!canvas || !result || result.distancesM.length < 2) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = Math.max(320, canvas.clientWidth);
    const cssH = Math.max(120, canvas.clientHeight);
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }

    const g = canvas.getContext('2d');
    if (!g) return;
    g.save();
    g.scale(dpr, dpr);

    let minZ = Number.POSITIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    for (const s of result.series) {
      for (const v of s.globalZ) {
        if (v !== null && Number.isFinite(v)) {
          if (v < minZ) minZ = v;
          if (v > maxZ) maxZ = v;
        }
      }
    }
    if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) {
      minZ = 0;
      maxZ = 10;
    }
    const rawSpan = Math.max(1.0, maxZ - minZ);
    minZ -= rawSpan * 0.08;
    maxZ += rawSpan * 0.08;

    const padLeft = 56;
    const padRight = 16;
    const padTop = 12;
    const padBottom = 24;
    const plotW = Math.max(20, cssW - padLeft - padRight);
    const plotH = Math.max(20, cssH - padTop - padBottom);
    const maxDist = Math.max(1e-3, result.summary.totalLengthM);

    this.lastPlotLayout = { padLeft, padRight, padTop, padBottom, plotW, plotH, maxDist, minZ, maxZ };

    const mapX = (dist: number): number => padLeft + (dist / maxDist) * plotW;
    const mapY = (gz: number): number => padTop + (1.0 - (gz - minZ) / (maxZ - minZ)) * plotH;

    g.fillStyle = '#0c131e';
    g.fillRect(0, 0, cssW, cssH);

    g.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    g.lineWidth = 1;
    g.font = '10px JetBrains Mono, Consolas, monospace';
    g.fillStyle = '#94a3b8';

    const yTicks = 4;
    for (let i = 0; i <= yTicks; ++i) {
      const frac = i / yTicks;
      const y = padTop + frac * plotH;
      const zVal = maxZ - frac * (maxZ - minZ);
      g.beginPath();
      g.moveTo(padLeft, y);
      g.lineTo(padLeft + plotW, y);
      g.stroke();
      g.textAlign = 'right';
      g.textBaseline = 'middle';
      g.fillText(zVal.toFixed(2), padLeft - 6, y);
    }

    const xTicks = Math.max(4, Math.min(10, Math.floor(plotW / 95)));
    for (let i = 0; i <= xTicks; ++i) {
      const frac = i / xTicks;
      const x = padLeft + frac * plotW;
      const dVal = frac * maxDist;
      g.beginPath();
      g.moveTo(x, padTop);
      g.lineTo(x, padTop + plotH);
      g.stroke();
      g.textAlign = 'center';
      g.textBaseline = 'top';
      g.fillText(`${dVal.toFixed(1)}m`, x, padTop + plotH + 5);
    }

    g.strokeStyle = 'rgba(56, 189, 248, 0.35)';
    g.strokeRect(padLeft, padTop, plotW, plotH);

    if (result.series.length >= 2) {
      const z0Arr = result.series[0].globalZ;
      const z1Arr = result.series[1].globalZ;
      const dists = result.distancesM;
      for (let i = 1; i < dists.length; ++i) {
        const a0 = z0Arr[i - 1], a1 = z1Arr[i - 1], b0 = z0Arr[i], b1 = z1Arr[i];
        if (a0 === null || a1 === null || b0 === null || b1 === null) continue;
        const xA = mapX(dists[i - 1]), xB = mapX(dists[i]);
        const dhAvg = 0.5 * (a1 - a0 + (b1 - b0));
        g.fillStyle = dhAvg >= 0 ? 'rgba(56, 189, 248, 0.24)' : 'rgba(248, 113, 113, 0.28)';
        g.beginPath();
        g.moveTo(xA, mapY(a0));
        g.lineTo(xB, mapY(b0));
        g.lineTo(xB, mapY(b1));
        g.lineTo(xA, mapY(a1));
        g.closePath();
        g.fill();
      }
    }

    for (const s of result.series) {
      const meta = this.findSeriesMeta(s.slotId);
      g.strokeStyle = meta.colorHex;
      g.lineWidth = 2.0;
      g.beginPath();
      let started = false;
      for (let i = 0; i < result.distancesM.length; ++i) {
        const z = s.globalZ[i];
        if (z === null) {
          started = false;
          continue;
        }
        const px = mapX(result.distancesM[i]);
        const py = mapY(z);
        if (!started) {
          g.moveTo(px, py);
          started = true;
        } else {
          g.lineTo(px, py);
        }
      }
      g.stroke();
    }

    if (
      this.profileHoverIndex !== null &&
      this.profileHoverIndex >= 0 &&
      this.profileHoverIndex < result.distancesM.length
    ) {
      const idx = this.profileHoverIndex;
      const cx = mapX(result.distancesM[idx]);
      g.strokeStyle = 'rgba(255, 255, 255, 0.72)';
      g.lineWidth = 1;
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(cx, padTop);
      g.lineTo(cx, padTop + plotH);
      g.stroke();
      g.setLineDash([]);

      for (const s of result.series) {
        const z = s.globalZ[idx];
        if (z === null) continue;
        const meta = this.findSeriesMeta(s.slotId);
        g.fillStyle = meta.colorHex;
        g.strokeStyle = '#ffffff';
        g.lineWidth = 1.5;
        g.beginPath();
        g.arc(cx, mapY(z), 4.0, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      }
    }

    g.restore();
  }

  private handleProfileCanvasPointerMove(e: PointerEvent, canvas: HTMLCanvasElement): void {
    const result = this.ctx.lastProfileResult;
    const lay = this.lastPlotLayout;
    if (!result || !lay || result.distancesM.length < 2) return;

    const rect = canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - lay.padLeft) / lay.plotW));
    const targetDist = frac * lay.maxDist;

    const dists = result.distancesM;
    let lo = 0;
    let hi = dists.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dists[mid] < targetDist) lo = mid + 1;
      else hi = mid;
    }
    let bestIdx = lo;
    if (lo > 0 && Math.abs(dists[lo - 1] - targetDist) < Math.abs(dists[lo] - targetDist)) {
      bestIdx = lo - 1;
    }

    this.profileHoverIndex = bestIdx;
    this.renderProfileCanvas();

    const pt = result.planPoints[bestIdx];
    const rtc = this.ctx.masterRtcOrigin ?? [0, 0, 0];
    if (pt) {
      let bestLocalZ = pt[2];
      for (const s of result.series) {
        const lz = s.localZ[bestIdx];
        if (lz !== null) {
          bestLocalZ = lz;
          break;
        }
      }
      this.ctx.viewport.setProfileCursorMarker([pt[0], pt[1], bestLocalZ]);

      const readEl = document.getElementById('profile-hover-readout');
      if (readEl) {
        const parts: string[] = [
          `里程 L=${dists[bestIdx].toFixed(2)}m`,
          `E=${(rtc[0] + pt[0]).toFixed(2)}, N=${(rtc[1] + pt[1]).toFixed(2)}`,
        ];
        for (const s of result.series) {
          const meta = this.findSeriesMeta(s.slotId);
          const gz = s.globalZ[bestIdx];
          parts.push(`${meta.name}: ${gz !== null ? `${gz.toFixed(3)}m` : '---'}`);
        }
        if (result.series.length >= 2) {
          const z0 = result.series[0].globalZ[bestIdx];
          const z1 = result.series[1].globalZ[bestIdx];
          if (z0 !== null && z1 !== null) {
            const dh = z1 - z0;
            parts.push(`高差 ΔH=${dh >= 0 ? '+' : ''}${dh.toFixed(3)}m (${dh >= 0 ? '填' : '挖'})`);
          }
        }
        readEl.textContent = parts.join('  |  ');
      }
    }
  }

  private findSeriesMeta(slotId: SlotId): ProfileSeriesMetaDisplay {
    const found = this.profileSeriesMeta.find((m) => m.slotId === slotId);
    if (found) return found;
    const p = this.ctx.findPeriodBySlot(slotId);
    if (p) return { slotId, name: p.name, colorHex: p.colorHex };
    return { slotId, name: `槽位 #${slotId}`, colorHex: '#38bdf8' };
  }

  // ============================================================================
  // 二、填挖高差 3D 红蓝热力图生成与动态色标调节
  // ============================================================================

  private bindHeatmapEvents(): void {
    document.getElementById('sel-hm-base-period')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedHmBaseSlot = Number.isInteger(v) ? v : null;
    });
    document.getElementById('sel-hm-target-period')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedHmTargetSlot = Number.isInteger(v) ? v : null;
    });
    document.getElementById('chk-hm-uniform')?.addEventListener('change', () => {
      this.syncHeatmapUniformUiState();
    });

    document.getElementById('btn-gen-heatmap')?.addEventListener('click', () => {
      void this.handleGenerateHeatmap();
    });
    document.getElementById('btn-clear-heatmap')?.addEventListener('click', () => {
      this.ctx.lastHeatmapSummary = null;
      this.ctx.viewport.clearCutFillHeatmapMesh();
      this.refreshHeatmapLegendUi(null);
      this.ctx.setStatus('已清除三维视口中的填挖高差红蓝热力图');
    });

    const syncLiveStyle = (): void => {
      const visible = this.readChk('chk-hm-visible', true);
      const scale = Math.max(0.2, this.readNum('rng-hm-scale', 5.0));
      const zeroBand = Math.max(0.0, this.readNum('num-hm-zero-band', 0.05));
      const opacity = Math.max(0.1, Math.min(1.0, this.readNum('rng-hm-opacity', 0.82)));

      this.setText('lbl-hm-scale', `±${scale.toFixed(1)} m`);
      this.setText('lbl-hm-opacity', `${Math.round(opacity * 100)}%`);
      this.ctx.viewport.updateCutFillHeatmapStyle(scale, zeroBand, opacity, visible);
      this.refreshHeatmapLegendUi(this.ctx.lastHeatmapSummary);
    };

    document.getElementById('chk-hm-visible')?.addEventListener('change', syncLiveStyle);
    document.getElementById('rng-hm-scale')?.addEventListener('input', syncLiveStyle);
    document.getElementById('num-hm-zero-band')?.addEventListener('change', syncLiveStyle);
    document.getElementById('rng-hm-opacity')?.addEventListener('input', syncLiveStyle);
  }

  private syncHeatmapUniformUiState(): void {
    const isUniform = this.readChk('chk-hm-uniform', false);
    const targetRow = document.getElementById('row-hm-target-period');
    const designRow = document.getElementById('row-hm-design-z');
    if (targetRow) targetRow.style.display = isUniform ? 'none' : 'block';
    if (designRow) designRow.style.display = isUniform ? 'block' : 'none';
  }

  public async handleGenerateHeatmap(): Promise<void> {
    const baseSlot = this.ctx.selectedHmBaseSlot ?? this.ctx.selectedEwBaseSlot;
    if (baseSlot === null || !this.ctx.masterRtcOrigin) {
      this.ctx.setStatus('请先导入至少一期地形数据后再生成 3D 填挖高差热力图');
      return;
    }

    const useUniform = this.readChk('chk-hm-uniform', false);
    const targetSlot = this.ctx.selectedHmTargetSlot ?? this.ctx.selectedEwTargetSlot;
    if (!useUniform) {
      if (this.ctx.periods.length < 2 || targetSlot === null) {
        this.ctx.setStatus('两期填挖热力图需要至少 2 期数据（或勾选“按统一平场设计标高”）');
        return;
      }
      if (baseSlot === targetSlot) {
        this.ctx.setStatus('热力图基准期与对比期不能选择同一期数');
        return;
      }
    }

    const gridStep = Math.max(0.0, this.readNum('num-hm-step', 0.0));
    const zeroBand = Math.max(0.0, this.readNum('num-hm-zero-band', 0.05));
    const designGlobalZ = this.readNum('num-hm-design-z', 100.0);
    const { polygon: roiPolygon, label: roiDesc } = this.hooks.getActiveRoiPolygon();

    const params: HeatmapParams = {
      gridStepM: gridStep,
      maxGridCells: 90000,
      zeroBandThresholdM: zeroBand,
      zLiftM: 0.08,
      useUniformDesignElevation: useUniform,
      designElevationLocalZ: designGlobalZ - this.ctx.masterRtcOrigin[2],
      threadCount: 0,
    };

    try {
      this.ctx.setStatus(`正在并行生成 3D 填挖高差红蓝热力网格 (${roiDesc})...`);
      const summary = await this.ctx.bridge.generateCutFillHeatmap(
        baseSlot,
        useUniform ? baseSlot : (targetSlot ?? baseSlot),
        params,
        roiPolygon
      );
      const packet = await this.ctx.bridge.fetchLastHeatmapBinary();

      const autoScale = Math.max(
        0.5,
        Math.min(
          50.0,
          Math.ceil(Math.max(Math.abs(summary.p05DeltaZM), Math.abs(summary.p95DeltaZM)) * 2.0) / 2.0
        )
      );
      const scaleSlider = document.getElementById('rng-hm-scale') as HTMLInputElement | null;
      if (scaleSlider) {
        scaleSlider.max = String(Math.max(20, Math.ceil(autoScale * 2.0)));
        scaleSlider.value = autoScale.toFixed(1);
      }
      this.setText('lbl-hm-scale', `±${autoScale.toFixed(1)} m`);

      const opacity = Math.max(0.1, Math.min(1.0, this.readNum('rng-hm-opacity', 0.82)));
      const visChk = document.getElementById('chk-hm-visible') as HTMLInputElement | null;
      if (visChk) visChk.checked = true;

      this.ctx.lastHeatmapSummary = summary;
      this.ctx.viewport.setCutFillHeatmapMesh(packet, autoScale, zeroBand, opacity, true);
      this.renderHeatmapSummaryUi(summary);
      this.refreshHeatmapLegendUi(summary);

      this.ctx.setStatus(
        `3D 填挖高差热力图已生成 (${(summary.elapsedSeconds * 1000).toFixed(1)} ms) | ${summary.triangleCount.toLocaleString()} 面片, ΔZ=[${summary.minDeltaZM.toFixed(2)}, +${summary.maxDeltaZM.toFixed(2)}] m`
      );
    } catch (err) {
      this.ctx.reportError('HEATMAP', '生成 3D 填挖高差热力图失败', err, {
        baseSlot,
        targetSlot,
        params,
      });
    }
  }

  private renderHeatmapSummaryUi(s: HeatmapSummary): void {
    this.setText('res-hm-range', `${s.minDeltaZM.toFixed(2)} ~ +${s.maxDeltaZM.toFixed(2)} m`);
    this.setText('res-hm-p95', `${s.p05DeltaZM.toFixed(2)} ~ +${s.p95DeltaZM.toFixed(2)} m`);
    this.setText('res-hm-cut-area', `${s.cutAreaM2.toFixed(1)} m²`);
    this.setText('res-hm-fill-area', `${s.fillAreaM2.toFixed(1)} m²`);
    this.setText('res-hm-zero-area', `${s.zeroAreaM2.toFixed(1)} m²`);
    this.setText('res-hm-step', `${s.effectiveGridStepM.toFixed(2)} m (${s.triangleCount.toLocaleString()}面)`);
  }

  private refreshHeatmapLegendUi(summary: HeatmapSummary | null): void {
    const legendEl = document.getElementById('hud-heatmap-legend');
    if (!legendEl) return;
    const visible = this.readChk('chk-hm-visible', true);
    if (!summary || !visible) {
      legendEl.style.display = 'none';
      return;
    }

    const scale = Math.max(0.2, this.readNum('rng-hm-scale', 5.0));
    const zeroBand = Math.max(0.0, this.readNum('num-hm-zero-band', 0.05));
    this.setText('hm-leg-min', `-${scale.toFixed(1)}m (深挖)`);
    this.setText('hm-leg-zero', `±${zeroBand.toFixed(2)}m 平衡`);
    this.setText('hm-leg-max', `+${scale.toFixed(1)}m (深填)`);
    legendEl.style.display = 'flex';
  }

  // ============================================================================
  // 三、AutoCAD 分层 `.dxf` 施工图纸导出与审计级五表 `.xlsx` 计算书导出
  // ============================================================================

  private bindDxfExportEvents(): void {
    document.getElementById('sel-dxf-base-tin')?.addEventListener('change', (e) => {
      const v = Number.parseInt((e.target as HTMLSelectElement).value, 10);
      this.ctx.selectedDxfBaseSlot = Number.isInteger(v) ? v : null;
    });
    document.getElementById('btn-export-dxf-run')?.addEventListener('click', () => {
      void this.handleExportDxf();
    });
  }

  public async handleExportDxf(): Promise<void> {
    if (this.isExportBusy) {
      this.ctx.setStatus('当前正在执行文件导出，请稍候...');
      return;
    }

    const defaultName = `${this.ctx.projectName.replace(/[\\/:*?"<>|]+/g, '_')}_土方成果图.dxf`;
    const savePath = await this.ctx.bridge.pickSaveDxfFileDialog(
      '导出 AutoCAD 分层土方工程成果图 (.dxf)',
      defaultName
    );
    if (!savePath) return;

    const params: DxfExportParams = {
      exportTin3dface: this.readChk('chk-dxf-tin', true),
      exportContours: this.readChk('chk-dxf-contours', true),
      contourIntervalM: Math.max(0.05, this.readNum('num-dxf-contour-int', 1.0)),
      contourMajorEvery: Math.max(1, Math.round(this.readNum('num-dxf-contour-major', 5))),
      exportGridEarthwork: this.readChk('chk-dxf-grid', true),
      exportGridAnnotations: this.readChk('chk-dxf-grid-text', true),
      exportSectionEarthwork: this.readChk('chk-dxf-sections', true),
      exportGradingSurface: this.readChk('chk-dxf-grading', true),
      exportCadVectors: this.readChk('chk-dxf-cad', true),
      textHeightM: Math.max(0.0, this.readNum('num-dxf-text-h', 0.0)),
    };

    const cadInputs: DxfCadEntityInput[] = [];
    if (params.exportCadVectors) {
      for (const ent of this.hooks.getCadEntities()) {
        if (!ent.visible || ent.vertices.length === 0) continue;
        if (ent.kind === 'POINT') {
          const v = ent.vertices[0];
          cadInputs.push({ kind: 0, closed: false, name: ent.name, localPoints: [[v.x, v.y, v.z]] });
        } else {
          const pts = tessellateEntityToPoints(ent, 1.0, false);
          if (pts.length >= 2) {
            cadInputs.push({
              kind: ent.kind === '3DPOLY' ? 2 : 1,
              closed: ent.closed,
              name: ent.name,
              localPoints: pts,
            });
          }
        }
      }
    }

    const baseTinSlot = this.ctx.selectedDxfBaseSlot ?? this.ctx.activeEditSlot ?? -1;

    this.isExportBusy = true;
    try {
      this.ctx.setStatus(`正在分层导出 AutoCAD 图纸至 ${extractShortFileName(savePath)}...`);
      const res = await this.ctx.bridge.exportDxfFile(savePath, baseTinSlot, params, cadInputs);
      this.setText(
        'lbl-export-dxf-result',
        `已导出 ${extractShortFileName(savePath)} (${(res.bytesWritten / 1024).toFixed(1)} KB) | ` +
          `总图元 ${res.totalEntitiesWritten.toLocaleString()} (三角面 ${res.tinFacesWritten.toLocaleString()} / ` +
          `等高线 ${res.contourSegmentsWritten.toLocaleString()} / 方格 ${res.gridCellsWritten} / ` +
          `断面图幅 ${res.sectionSheetsWritten})`
      );
      this.ctx.setStatus(
        `AutoCAD 分层 DXF 导出成功 (${(res.elapsedSeconds * 1000).toFixed(1)} ms) — 共写出 ${res.totalEntitiesWritten.toLocaleString()} 个图元`
      );
    } catch (err) {
      this.ctx.reportError('DXF_EXPORT', '导出 AutoCAD 分层 DXF 图纸失败', err, {
        savePath,
        baseTinSlot,
        params,
      });
    } finally {
      this.isExportBusy = false;
    }
  }

  private bindXlsxExportEvents(): void {
    document.getElementById('btn-export-xlsx-run')?.addEventListener('click', () => {
      void this.handleExportXlsx();
    });
  }

  public async handleExportXlsx(): Promise<void> {
    if (this.isExportBusy) {
      this.ctx.setStatus('当前正在执行文件导出，请稍候...');
      return;
    }

    const defaultName = `${this.ctx.projectName.replace(/[\\/:*?"<>|]+/g, '_')}_土方计算书.xlsx`;
    const savePath = await this.ctx.bridge.pickSaveXlsxFileDialog(
      '导出审计级 Excel 土方工程计算书 (.xlsx)',
      defaultName
    );
    if (!savePath) return;

    const rtc = this.ctx.masterRtcOrigin ?? [0, 0, 0];
    const includeGrid = this.readChk('chk-xlsx-grid', true);
    const includeSection = this.readChk('chk-xlsx-sections', true);
    const includeProfile = this.readChk('chk-xlsx-profile', true);
    const includeStrata = this.readChk('chk-xlsx-strata', true);

    let profileSheet: ExcelProfileSheet | null = null;
    if (includeProfile && this.ctx.lastProfileResult && this.ctx.lastProfileResult.distancesM.length > 0) {
      const pr = this.ctx.lastProfileResult;
      profileSheet = {
        totalLengthM: pr.summary.totalLengthM,
        distancesM: pr.distancesM,
        planEasting: pr.planPoints.map((p) => rtc[0] + p[0]),
        planNorthing: pr.planPoints.map((p) => rtc[1] + p[1]),
        series: pr.series.map((s) => ({
          name: this.findSeriesMeta(s.slotId).name,
          globalZ: s.globalZ,
        })),
      };
    }

    const request: ExcelExportRequest = {
      projectName: this.ctx.projectName,
      masterRtcOrigin: [rtc[0], rtc[1], rtc[2]],
      rtcInitialized: this.ctx.masterRtcOrigin !== null,
      periods: this.ctx.periods.map((p) => ({
        name: p.name,
        sourceFormat: p.sourceFormat,
        fileName: p.fileName,
        validPoints: p.datSummary.validPoints,
        triangleCount: p.tinSummary?.tinTriangles ?? 0,
        minGlobalZ: p.datSummary.globalMin[2],
        maxGlobalZ: p.datSummary.globalMax[2],
      })),
      tasks: this.ctx.earthworkTasks.map((t) => ({
        name: t.name,
        methodLabel: getTaskMethodLabel(t.method),
        baseName: t.baseName,
        targetName: t.targetName,
        roiName: t.roiName,
        cutVolumeM3: t.summary.cutVolumeM3,
        fillVolumeM3: t.summary.fillVolumeM3,
        netVolumeM3: t.summary.netVolumeM3,
        areaM2: t.summary.totalOverlapAreaM2,
        paramsNote: t.paramsNote ?? '',
        createdAtText: new Date(t.createdAt).toLocaleString('zh-CN', { hour12: false }),
      })),
      includeGridSheet: includeGrid,
      includeSectionSheet: includeSection,
      includeStrataSheet: includeStrata,
      profileSheet,
    };

    this.isExportBusy = true;
    try {
      this.ctx.setStatus(`正在生成审计级 Excel 计算书 ${extractShortFileName(savePath)}...`);
      const res = await this.ctx.bridge.exportXlsxReport(savePath, request);
      this.setText(
        'lbl-export-xlsx-result',
        `已导出 ${extractShortFileName(savePath)} (${(res.bytesWritten / 1024).toFixed(1)} KB) | ` +
          `共 ${res.sheetCount} 张工作表 (方格 ${res.gridRowsWritten} / 断面 ${res.sectionRowsWritten} / ` +
          `剖面 ${res.profileRowsWritten} / 地层 ${res.strataRowsWritten} 行)`
      );
      this.ctx.setStatus(
        `审计级 Excel 计算书导出成功 (${(res.elapsedSeconds * 1000).toFixed(1)} ms) — 共 ${res.sheetCount} 张工作表，已内置 SUM 审计公式`
      );
    } catch (err) {
      this.ctx.reportError('XLSX_EXPORT', '导出审计级 Excel 计算书失败', err, {
        savePath,
        includeGrid,
        includeSection,
        includeStrata,
      });
    } finally {
      this.isExportBusy = false;
    }
  }

  private readNum(id: string, fallback: number): number {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (!el) return fallback;
    const v = Number.parseFloat(el.value);
    return Number.isFinite(v) ? v : fallback;
  }

  private readChk(id: string, fallback: boolean): boolean {
    const el = document.getElementById(id) as HTMLInputElement | null;
    return el ? el.checked : fallback;
  }

  private setText(id: string, val: string): void {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

