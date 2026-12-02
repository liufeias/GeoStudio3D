/**
 * @file hydrology_measure_overlay.ts
 * @brief 第四阶段专属三维叠加渲染子模块：水文坡面流向场、积水盆地、落水径流路径与三维精密量测标绘 (v3.3.0)
 *
 * 模块化拆分与 GPU 性能优化设计：
 *   1. 【单批次高吞吐 3D 坡面流向带箭头矢量场 (`updateHydrologyOverlay`)】：
 *      - 将数千支流向箭头的主干与双侧 V 形箭翼合批为单一 `THREE.LineSegments`（仅 1 次 DrawCall），
 *        并依据上游对数汇水累积量 $\ln(\text{accum})$ 自动实施色带渐变（坡面浅青 → 主汇水沟亮金 → 强汇流品红），
 *        让排水主走廊与分水岭一目了然；
 *   2. 【低洼积水坑精确水岸轮廓与坑底风险标记】：
 *      - 以高亮水蓝色线段围合全部检测出的低洼积水盆地，并在各坑最低点放置高对比醒目标记；
 *      - 支持在表格点击任意积水坑时高亮闪烁该盆地最低点及溢流高度标尺线 (`highlightPondBasin`)；
 *   3. 【RK2 连续落水径流路径可视化 (`updateWaterDropPaths`)】：
 *      - 自动区分水流最终状态：顺利排出测区边界显示**亮天蓝色**径流线，陷入局部封闭积水坑则以
 *        **醒目橙红色**轨迹与终点告警标记突出提示；
 *   4. 【三维空间精密量测标绘 (`updateMeasurementOverlay`)】：
 *      - 统一承载两点/多点空间测距折线与闭合多边形表面积量测区（含半透明填充面片与节点标识）。
 */

import * as THREE from 'three';
import { FlowArrowSegment, PondingBasinSummary } from '../types/geo_protocol';

export interface WaterDropRenderPath {
  points: ReadonlyArray<[number, number, number]>;
  terminatedAtSink: boolean;
}

function disposeGroupChildren(group: THREE.Group): void {
  while (group.children.length > 0) {
    const child = group.children[group.children.length - 1];
    group.remove(child);
    if (
      child instanceof THREE.Mesh ||
      child instanceof THREE.Line ||
      child instanceof THREE.LineSegments ||
      child instanceof THREE.Points
    ) {
      child.geometry.dispose();
      if (Array.isArray(child.material)) {
        for (const m of child.material) m.dispose();
      } else {
        child.material.dispose();
      }
    }
  }
}

export class HydrologyMeasureOverlayManager {
  private readonly parentGroup: THREE.Group;
  private readonly rootGroup: THREE.Group;

  private readonly flowArrowsGroup: THREE.Group;
  private readonly pondOutlinesGroup: THREE.Group;
  private readonly pondHighlightGroup: THREE.Group;
  private readonly waterDropGroup: THREE.Group;
  private readonly measureGroup: THREE.Group;

  constructor(parentGroup: THREE.Group) {
    this.parentGroup = parentGroup;
    this.rootGroup = new THREE.Group();
    this.rootGroup.name = 'HydrologyAndMeasureOverlays';
    this.parentGroup.add(this.rootGroup);

    this.flowArrowsGroup = new THREE.Group();
    this.flowArrowsGroup.name = 'HydrologyFlowArrows';
    this.rootGroup.add(this.flowArrowsGroup);

    this.pondOutlinesGroup = new THREE.Group();
    this.pondOutlinesGroup.name = 'HydrologyPondOutlines';
    this.rootGroup.add(this.pondOutlinesGroup);

    this.pondHighlightGroup = new THREE.Group();
    this.pondHighlightGroup.name = 'HydrologyPondHighlight';
    this.rootGroup.add(this.pondHighlightGroup);

    this.waterDropGroup = new THREE.Group();
    this.waterDropGroup.name = 'WaterDropPaths';
    this.rootGroup.add(this.waterDropGroup);

    this.measureGroup = new THREE.Group();
    this.measureGroup.name = 'SpatialMeasureOverlay';
    this.rootGroup.add(this.measureGroup);
  }

  /**
   * 批量构建 3D 坡面流向带箭头矢量场、低洼积水坑水岸线与坑底最低点标绘
   */
  public updateHydrologyOverlay(
    arrows: readonly FlowArrowSegment[],
    pondOutlines: ReadonlyArray<[number, number, number, number, number, number]>,
    ponds: readonly PondingBasinSummary[],
    showArrows: boolean,
    showPonds: boolean
  ): void {
    disposeGroupChildren(this.flowArrowsGroup);
    disposeGroupChildren(this.pondOutlinesGroup);
    disposeGroupChildren(this.pondHighlightGroup);

    // 1. 单批次构建所有带双翼箭头的坡面流向矢量（每支箭头 = 1 杆 + 2 箭翼 = 3 条线段 = 6 顶点）
    if (arrows.length > 0) {
      let maxLogAccum = 1.0;
      for (const a of arrows) {
        const lg = Math.log1p(Math.max(1, a.flowAccumCells));
        if (lg > maxLogAccum) maxLogAccum = lg;
      }

      const posArr = new Float32Array(arrows.length * 18);
      const colArr = new Float32Array(arrows.length * 18);
      const colSheet = new THREE.Color(0x38bdf8); // 坡面漫流：浅天蓝
      const colRill = new THREE.Color(0xfacc15); // 汇水细沟：亮金黄
      const colChannel = new THREE.Color(0xf43f5e); // 主排水走廊：玫红
      const tmpCol = new THREE.Color();

      let pOff = 0;
      let cOff = 0;

      for (let i = 0; i < arrows.length; ++i) {
        const a = arrows[i];
        const sx = a.startXyz[0];
        const sy = a.startXyz[1];
        const sz = a.startXyz[2];
        const ex = a.endXyz[0];
        const ey = a.endXyz[1];
        const ez = a.endXyz[2];

        const dx = ex - sx;
        const dy = ey - sy;
        const len2d = Math.hypot(dx, dy);
        if (len2d < 1e-4) continue;

        // 依据对数汇水权重插值主色
        const t = Math.min(1.0, Math.log1p(Math.max(1, a.flowAccumCells)) / maxLogAccum);
        if (t < 0.55) {
          tmpCol.copy(colSheet).lerp(colRill, t / 0.55);
        } else {
          tmpCol.copy(colRill).lerp(colChannel, (t - 0.55) / 0.45);
        }

        const ux = dx / len2d;
        const uy = dy / len2d;
        const px = -uy;
        const py = ux;
        const headLen = len2d * 0.34;
        const headHalfW = len2d * 0.18;
        const wingZ = ez + 0.02;

        const w1x = ex - ux * headLen + px * headHalfW;
        const w1y = ey - uy * headLen + py * headHalfW;
        const w2x = ex - ux * headLen - px * headHalfW;
        const w2y = ey - uy * headLen - py * headHalfW;

        // 主干线段
        posArr[pOff++] = sx; posArr[pOff++] = sy; posArr[pOff++] = sz;
        posArr[pOff++] = ex; posArr[pOff++] = ey; posArr[pOff++] = ez;
        // 左侧箭翼
        posArr[pOff++] = ex; posArr[pOff++] = ey; posArr[pOff++] = ez;
        posArr[pOff++] = w1x; posArr[pOff++] = w1y; posArr[pOff++] = wingZ;
        // 右侧箭翼
        posArr[pOff++] = ex; posArr[pOff++] = ey; posArr[pOff++] = ez;
        posArr[pOff++] = w2x; posArr[pOff++] = w2y; posArr[pOff++] = wingZ;

        for (let k = 0; k < 6; ++k) {
          colArr[cOff++] = tmpCol.r;
          colArr[cOff++] = tmpCol.g;
          colArr[cOff++] = tmpCol.b;
        }
      }

      if (pOff > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(posArr.subarray(0, pOff), 3));
        geo.setAttribute('color', new THREE.BufferAttribute(colArr.subarray(0, cOff), 3));
        const lines = new THREE.LineSegments(
          geo,
          new THREE.LineBasicMaterial({
            vertexColors: true,
            transparent: true,
            opacity: 0.9,
            depthTest: true,
          })
        );
        lines.renderOrder = 946;
        this.flowArrowsGroup.add(lines);
      }
    }

    // 2. 绘制全部积水盆地水岸边界轮廓线
    if (pondOutlines.length > 0) {
      const segArr = new Float32Array(pondOutlines.length * 6);
      for (let i = 0; i < pondOutlines.length; ++i) {
        const s = pondOutlines[i];
        const b = i * 6;
        segArr[b + 0] = s[0];
        segArr[b + 1] = s[1];
        segArr[b + 2] = s[2] + 0.1;
        segArr[b + 3] = s[3];
        segArr[b + 4] = s[4];
        segArr[b + 5] = s[5] + 0.1;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(segArr, 3));
      const outlineObj = new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({
          color: 0x00f5ff,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
        })
      );
      outlineObj.renderOrder = 966;
      this.pondOutlinesGroup.add(outlineObj);
    }

    // 3. 在各积水盆地最低点放置醒目内涝风险点标
    if (ponds.length > 0) {
      const ptArr = new Float32Array(ponds.length * 3);
      for (let i = 0; i < ponds.length; ++i) {
        const lp = ponds[i].lowestLocalPos;
        ptArr[i * 3 + 0] = lp[0];
        ptArr[i * 3 + 1] = lp[1];
        ptArr[i * 3 + 2] = ponds[i].spillElevationLocalZ + 0.28;
      }
      const ptGeo = new THREE.BufferGeometry();
      ptGeo.setAttribute('position', new THREE.BufferAttribute(ptArr, 3));
      const ptsObj = new THREE.Points(
        ptGeo,
        new THREE.PointsMaterial({
          color: 0xf43f5e,
          size: 8.5,
          sizeAttenuation: false,
          depthTest: false,
        })
      );
      ptsObj.renderOrder = 968;
      this.pondOutlinesGroup.add(ptsObj);
    }

    this.setHydrologyOverlayVisible(showArrows, showPonds);
  }

  public setHydrologyOverlayVisible(showArrows: boolean, showPonds: boolean): void {
    this.flowArrowsGroup.visible = showArrows;
    this.pondOutlinesGroup.visible = showPonds;
    this.pondHighlightGroup.visible = showPonds;
  }

  /**
   * 高亮单个积水盆地最低点及其水位深度标尺柱
   */
  public highlightPondBasin(pond: PondingBasinSummary | null): void {
    disposeGroupChildren(this.pondHighlightGroup);
    if (!pond) return;

    const lp = pond.lowestLocalPos;
    const topZ = pond.spillElevationLocalZ + 0.5;
    // 竖向水深定位标尺柱
    const stickGeo = new THREE.BufferGeometry();
    stickGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([lp[0], lp[1], lp[2], lp[0], lp[1], topZ + 3.0], 3)
    );
    const stick = new THREE.Line(
      stickGeo,
      new THREE.LineBasicMaterial({ color: 0xfef08a, depthTest: false })
    );
    stick.renderOrder = 992;
    this.pondHighlightGroup.add(stick);

    // 溢流水面高亮指示环
    const radius = Math.max(1.5, Math.sqrt(pond.areaM2 / Math.PI));
    const ringVerts: number[] = [];
    const segs = 36;
    for (let i = 0; i <= segs; ++i) {
      const ang = (i / segs) * Math.PI * 2;
      ringVerts.push(
        pond.centroidLocalPos[0] + Math.cos(ang) * radius,
        pond.centroidLocalPos[1] + Math.sin(ang) * radius,
        pond.spillElevationLocalZ + 0.22
      );
    }
    const ringGeo = new THREE.BufferGeometry();
    ringGeo.setAttribute('position', new THREE.Float32BufferAttribute(ringVerts, 3));
    const ring = new THREE.Line(
      ringGeo,
      new THREE.LineBasicMaterial({ color: 0xfef08a, depthTest: false })
    );
    ring.renderOrder = 993;
    this.pondHighlightGroup.add(ring);
  }

  /**
   * 渲染一条或多条 RK2 连续落水径流追踪曲线（排出场界为亮天蓝，陷入洼地积水坑为橙红告警）
   */
  public updateWaterDropPaths(paths: readonly WaterDropRenderPath[]): void {
    disposeGroupChildren(this.waterDropGroup);
    if (paths.length === 0) return;

    const startPts: number[] = [];
    const endSinkPts: number[] = [];
    const endOutPts: number[] = [];

    for (const item of paths) {
      if (item.points.length < 2) continue;
      const verts: number[] = [];
      for (const p of item.points) {
        verts.push(p[0], p[1], p[2] + 0.25);
      }
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const lineColor = item.terminatedAtSink ? 0xf97316 : 0x38bdf8;
      const lineObj = new THREE.Line(
        lineGeo,
        new THREE.LineBasicMaterial({ color: lineColor, depthTest: false })
      );
      lineObj.renderOrder = 985;
      this.waterDropGroup.add(lineObj);

      const first = item.points[0];
      const last = item.points[item.points.length - 1];
      startPts.push(first[0], first[1], first[2] + 0.28);
      if (item.terminatedAtSink) {
        endSinkPts.push(last[0], last[1], last[2] + 0.28);
      } else {
        endOutPts.push(last[0], last[1], last[2] + 0.28);
      }
    }

    const emitPoints = (arr: number[], colorHex: number, size: number): void => {
      if (arr.length < 3) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const obj = new THREE.Points(
        geo,
        new THREE.PointsMaterial({
          color: colorHex,
          size,
          sizeAttenuation: false,
          depthTest: false,
        })
      );
      obj.renderOrder = 987;
      this.waterDropGroup.add(obj);
    };

    emitPoints(startPts, 0x4ade80, 9.0);
    emitPoints(endSinkPts, 0xef4444, 11.0);
    emitPoints(endOutPts, 0x7dd3fc, 9.5);
  }

  public clearWaterDropPaths(): void {
    disposeGroupChildren(this.waterDropGroup);
  }

  /**
   * 渲染三维空间精密量测标绘（测距折线或闭合多边形贴地表面积量测区）
   */
  public updateMeasurementOverlay(
    points: ReadonlyArray<[number, number, number]>,
    closed: boolean
  ): void {
    disposeGroupChildren(this.measureGroup);
    if (points.length === 0) return;

    const ptVerts: number[] = [];
    for (const p of points) {
      ptVerts.push(p[0], p[1], p[2] + 0.24);
    }

    // 节点圆点
    const ptGeo = new THREE.BufferGeometry();
    ptGeo.setAttribute('position', new THREE.Float32BufferAttribute(ptVerts, 3));
    const ptObj = new THREE.Points(
      ptGeo,
      new THREE.PointsMaterial({
        color: 0xfde047,
        size: 9.0,
        sizeAttenuation: false,
        depthTest: false,
      })
    );
    ptObj.renderOrder = 995;
    this.measureGroup.add(ptObj);

    if (points.length >= 2) {
      const lineVerts = [...ptVerts];
      if (closed && points.length >= 3) {
        lineVerts.push(points[0][0], points[0][1], points[0][2] + 0.24);
      }
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(lineVerts, 3));
      const lineObj = new THREE.Line(
        lineGeo,
        new THREE.LineBasicMaterial({ color: 0xfacc15, depthTest: false })
      );
      lineObj.renderOrder = 994;
      this.measureGroup.add(lineObj);
    }

    // 若为闭合面积量测多边形，渲染半透明明黄阴影指示域
    if (closed && points.length >= 3) {
      const contour2D = points.map((p) => new THREE.Vector2(p[0], p[1]));
      const faces = THREE.ShapeUtils.triangulateShape(contour2D, []);
      if (faces.length > 0) {
        const meshVerts: number[] = [];
        for (const [i0, i1, i2] of faces) {
          const p0 = points[i0];
          const p1 = points[i1];
          const p2 = points[i2];
          meshVerts.push(
            p0[0], p0[1], p0[2] + 0.14,
            p1[0], p1[1], p1[2] + 0.14,
            p2[0], p2[1], p2[2] + 0.14
          );
        }
        const fillGeo = new THREE.BufferGeometry();
        fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(meshVerts, 3));
        const fillMesh = new THREE.Mesh(
          fillGeo,
          new THREE.MeshBasicMaterial({
            color: 0xfacc15,
            transparent: true,
            opacity: 0.22,
            side: THREE.DoubleSide,
            depthWrite: false,
          })
        );
        fillMesh.renderOrder = 922;
        this.measureGroup.add(fillMesh);
      }
    }
  }

  public clearMeasurementOverlay(): void {
    disposeGroupChildren(this.measureGroup);
  }

  public clearAll(): void {
    disposeGroupChildren(this.flowArrowsGroup);
    disposeGroupChildren(this.pondOutlinesGroup);
    disposeGroupChildren(this.pondHighlightGroup);
    disposeGroupChildren(this.waterDropGroup);
    disposeGroupChildren(this.measureGroup);
  }

  public dispose(): void {
    this.clearAll();
    this.parentGroup.remove(this.rootGroup);
  }
}

