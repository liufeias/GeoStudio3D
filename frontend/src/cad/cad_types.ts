/**
 * @file cad_types.ts
 * @brief 企业级 AutoCAD 兼容 POINT / PLINE / 3DPOLY 矢量模型、选择集契约与精确几何算法
 *
 * 本次扩展能力：
 *   1. 【高程点实体 (`POINT`) 完整建模】：
 *      - 与 `PLINE` / `3DPOLY` 统一采用 `CadPolylineEntity` 数据模型管理（`POINT` 实体拥有 1 个三维顶点
 *        及 `elevationLabel` 高程标识），可统一参与 AutoCAD 对象捕捉、SELECT 选择与 ERASE 删除；
 *   2. 【AutoCAD 标准选择集数据模型 (`CadSelectionSet`)】：
 *      - 同时容纳四类工程对象：高程点 (`POINT`)、二维多段线 (`PLINE`)、三维多段线 (`3DPOLY`)、
 *        任意期数三角网的单个/批量三角形 (`tinTrianglesBySlot`) 以及整幅三角网 (`wholeTinSlots`)；
 *   3. 【屏幕空间精确单点命中测试 + Liang-Barsky 窗选 (Window) / 窗交 (Crossing) 判定】：
 *      - 严格复刻 AutoCAD 选框规则：
 *          * 蓝框 Window (`window`)：实体的全部顶点均落入屏幕选框内才选中；
 *          * 绿框 Crossing (`crossing`)：实体任意顶点落入框内、或任意边段与屏幕选框存在交点即选中；
 *      - 线段与矩形的精确相交判定采用 O(1) Liang-Barsky 参数裁剪算法，无死角、零浮点退化。
 */

import { SlotId } from '../types/geo_protocol';

/**
 * CAD 矢量实体类型：
 * - `POINT`  ：三维测绘高程点（单点独立三维坐标，支持自动/手动/三角网采高程）
 * - `PLINE`  ：二维多段线（整条线共享统一平面高程，支持直线与 AutoCAD 凸度圆弧）
 * - `3DPOLY` ：三维多段线（每个节点拥有独立三维高程的空间折线）
 */
export type CadEntityKind = 'POINT' | 'PLINE' | '3DPOLY';

/**
 * 高程采集方式枚举
 */
export type CadElevationMode = 'tin' | 'uniform' | 'manual_step';

/**
 * 矢量实体在工程业务中的用途角色
 */
export type CadEntityRole = 'general' | 'roi' | 'breakline' | 'clip' | 'grading';

/**
 * AutoCAD 对象捕捉类型 (OSNAP)
 */
export type CadOsnapType = 'endpoint' | 'midpoint' | 'vertex' | 'node';

/**
 * AutoCAD 拉框选择模式：
 * - `window`   ：窗选（从左向右，蓝色实线框，完全包含对象）
 * - `crossing` ：窗交（从右向左，绿色虚线框，包含或相交即选中）
 */
export type CadSelectionBoxMode = 'window' | 'crossing';

/**
 * CAD 控制顶点（局部双精度坐标 + 可选 AutoCAD 凸度值）
 */
export interface CadVertex {
  x: number;
  y: number;
  z: number;
  bulge?: number;
}

/**
 * 持久化 CAD 矢量实体（统一表示高程点 POINT、二维多段线 PLINE 与三维多段线 3DPOLY）
 */
export interface CadPolylineEntity {
  id: string;
  name: string;
  kind: CadEntityKind;
  closed: boolean;
  constantLocalZ: number;
  vertices: CadVertex[];
  colorHex: string;
  visible: boolean;
  role: CadEntityRole;
  createdAt: number;
}

/**
 * AutoCAD 跨对象类型统一选择集（同时支持高程点、PLINE、3DPOLY、三角网单个三角形及整幅三角网）
 */
export interface CadSelectionSet {
  /** 已选中的 CAD 矢量实体 ID（含 POINT / PLINE / 3DPOLY） */
  entityIds: Set<string>;
  /** 按期数槽位分组的已选中三角形全局编号集合 */
  tinTrianglesBySlot: Map<SlotId, Set<number>>;
  /** 已选中的整幅三角网期数槽位集合（用于一键 ERASE 删除整幅三角网） */
  wholeTinSlots: Set<SlotId>;
}

/**
 * 选择集统计摘要（用于命令行反馈与界面胶囊显示）
 */
export interface CadSelectionSummary {
  pointCount: number;
  plineCount: number;
  poly3dCount: number;
  triangleCount: number;
  wholeTinCount: number;
  totalCount: number;
}

/**
 * 屏幕空间选框矩形（相对三维画布左上角的 CSS 像素坐标）
 */
export interface CadScreenRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  mode: CadSelectionBoxMode;
}

/**
 * 三维局部点到画布 CSS 像素坐标的投影回调（用于精确屏幕单点命中与窗选/窗交测试）
 */
export type CadScreenProjector = (
  localPos: [number, number, number]
) => { x: number; y: number; visible: boolean };

/**
 * 对象捕捉命中结果
 */
export interface CadSnapResult {
  snapped: boolean;
  type: CadOsnapType;
  localPos: [number, number, number];
  label: string;
  entityId: string;
}

/**
 * 命令行快捷关键字选项
 */
export interface CadCommandKeyword {
  key: string;
  label: string;
  hint: string;
}

/**
 * 三维视口实时橡皮筋动态预览数据包
 */
export interface CadRubberBandPreview {
  active: boolean;
  kind: CadEntityKind;
  committedPoints: Array<[number, number, number]>;
  previewSegmentPoints: Array<[number, number, number]>;
  closeHintSegment: Array<[number, number, number]>;
  vertexMarkers: Array<[number, number, number]>;
  cursorHudText: string;
}

/**
 * 逐节点高程交互采集请求上下文
 */
export interface CadStepElevationRequest {
  source: 'draw_3dpoly' | 'draw_point' | 'convert_pline';
  vertexIndex: number;
  totalVertices: number | null;
  localX: number;
  localY: number;
  geodeticE: number;
  geodeticN: number;
  sampledTinGlobalZ: number | null;
  sampledSlot: SlotId | null;
  suggestedGlobalZ: number;
  title: string;
}

/**
 * PLINE 转换为 3DPOLY 的完整参数配置
 */
export interface CadConvertTo3DOptions {
  elevationMode: CadElevationMode;
  uniformGlobalZ: number;
  tinSlot: SlotId | null;
  arcTessellateStepM: number;
  terrainDensifyStepM: number;
  keepOriginal: boolean;
}

/**
 * CAD 实体几何统计指标
 */
export interface CadEntityMetrics {
  vertexCount: number;
  segmentCount: number;
  length2D: number;
  length3D: number;
  area2D: number;
  minLocalZ: number;
  maxLocalZ: number;
}

export type ParsedCadCoordResult =
  | {
      kind: 'point';
      localPos: [number, number, number];
      hasExplicitZ: boolean;
      description: string;
    }
  | {
      kind: 'distance';
      distance: number;
      description: string;
    }
  | {
      kind: 'invalid';
      reason: string;
    };

export const CAD_ENTITY_COLOR_PALETTE: readonly string[] = [
  '#38bdf8',
  '#facc15',
  '#fb7185',
  '#34d399',
  '#c084fc',
  '#fb923c',
  '#22d3ee',
  '#f472b6',
] as const;

// ==============================================================================
// 一、选择集操作与统计工具函数
// ==============================================================================

export function createEmptySelectionSet(): CadSelectionSet {
  return {
    entityIds: new Set<string>(),
    tinTrianglesBySlot: new Map<SlotId, Set<number>>(),
    wholeTinSlots: new Set<SlotId>(),
  };
}

export function cloneSelectionSet(src: CadSelectionSet): CadSelectionSet {
  const tinMap = new Map<SlotId, Set<number>>();
  for (const [slot, triSet] of src.tinTrianglesBySlot.entries()) {
    if (triSet.size > 0) {
      tinMap.set(slot, new Set<number>(triSet));
    }
  }
  return {
    entityIds: new Set<string>(src.entityIds),
    tinTrianglesBySlot: tinMap,
    wholeTinSlots: new Set<SlotId>(src.wholeTinSlots),
  };
}

export function summarizeSelectionSet(
  sel: CadSelectionSet,
  entities: readonly CadPolylineEntity[]
): CadSelectionSummary {
  const byId = new Map<string, CadPolylineEntity>();
  for (const e of entities) {
    byId.set(e.id, e);
  }

  let pointCount = 0;
  let plineCount = 0;
  let poly3dCount = 0;
  for (const id of sel.entityIds) {
    const ent = byId.get(id);
    if (!ent) continue;
    if (ent.kind === 'POINT') ++pointCount;
    else if (ent.kind === 'PLINE') ++plineCount;
    else ++poly3dCount;
  }

  let triangleCount = 0;
  for (const triSet of sel.tinTrianglesBySlot.values()) {
    triangleCount += triSet.size;
  }
  const wholeTinCount = sel.wholeTinSlots.size;

  return {
    pointCount,
    plineCount,
    poly3dCount,
    triangleCount,
    wholeTinCount,
    totalCount: pointCount + plineCount + poly3dCount + triangleCount + wholeTinCount,
  };
}

// ==============================================================================
// 二、AutoCAD 凸度 (Bulge) 圆弧精确解析几何工具集
// ==============================================================================

export function tessellateBulgeArc(
  p1: CadVertex,
  p2: CadVertex,
  bulge: number,
  maxArcStepM = 1.0
): Array<[number, number, number]> {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chordLen = Math.hypot(dx, dy);

  if (Math.abs(bulge) < 1e-6 || chordLen < 1e-8) {
    return [
      [p1.x, p1.y, p1.z],
      [p2.x, p2.y, p2.z],
    ];
  }

  const clampedBulge = Math.max(-50.0, Math.min(50.0, bulge));
  const includedAngle = 4.0 * Math.atan(clampedBulge);
  const cotHalf = (1.0 - clampedBulge * clampedBulge) / (2.0 * clampedBulge);

  const midX = 0.5 * (p1.x + p2.x);
  const midY = 0.5 * (p1.y + p2.y);
  const cx = midX - 0.5 * dy * cotHalf;
  const cy = midY + 0.5 * dx * cotHalf;

  const radius = Math.hypot(p1.x - cx, p1.y - cy);
  if (!Number.isFinite(radius) || radius < 1e-6 || radius > 1e8) {
    return [
      [p1.x, p1.y, p1.z],
      [p2.x, p2.y, p2.z],
    ];
  }

  const startAngle = Math.atan2(p1.y - cy, p1.x - cx);
  const arcLen = Math.abs(includedAngle) * radius;
  const stepM = Math.max(0.1, maxArcStepM);
  const segByLen = Math.ceil(arcLen / stepM);
  const segByAngle = Math.ceil(Math.abs(includedAngle) / (Math.PI / 24));
  const segments = Math.max(4, Math.min(256, Math.max(segByLen, segByAngle)));

  const result: Array<[number, number, number]> = [];
  result.push([p1.x, p1.y, p1.z]);
  for (let i = 1; i < segments; ++i) {
    const t = i / segments;
    const ang = startAngle + includedAngle * t;
    result.push([
      cx + radius * Math.cos(ang),
      cy + radius * Math.sin(ang),
      p1.z + (p2.z - p1.z) * t,
    ]);
  }
  result.push([p2.x, p2.y, p2.z]);
  return result;
}

export function computeBulgeFromTangentAndEnd(
  start: [number, number],
  tangentDir: [number, number],
  end: [number, number]
): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const chordLen = Math.hypot(dx, dy);
  if (chordLen < 1e-7) return 0.0;

  const tLen = Math.hypot(tangentDir[0], tangentDir[1]);
  const tx = tLen > 1e-9 ? tangentDir[0] / tLen : 1.0;
  const ty = tLen > 1e-9 ? tangentDir[1] / tLen : 0.0;

  const cross = tx * dy - ty * dx;
  const dot = tx * dx + ty * dy;
  let alpha = Math.atan2(cross, dot);
  const maxAlpha = Math.PI * 0.96;
  if (alpha > maxAlpha) alpha = maxAlpha;
  if (alpha < -maxAlpha) alpha = -maxAlpha;
  return Math.tan(alpha * 0.5);
}

export function computeArcExitTangent(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  bulge: number
): [number, number] {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chordLen = Math.hypot(dx, dy);
  if (chordLen < 1e-9) return [1.0, 0.0];
  const chordAngle = Math.atan2(dy, dx);
  const halfTheta = 2.0 * Math.atan(bulge);
  const exitAngle = chordAngle + halfTheta;
  return [Math.cos(exitAngle), Math.sin(exitAngle)];
}

export function tessellateEntityToPoints(
  entity: CadPolylineEntity,
  arcStepM = 1.0,
  includeClosingRepeat = false
): Array<[number, number, number]> {
  const verts = entity.vertices;
  if (verts.length === 0) return [];

  if (entity.kind === 'POINT') {
    const v0 = verts[0];
    return [[v0.x, v0.y, v0.z]];
  }

  const getVert = (idx: number): CadVertex => {
    const v = verts[idx];
    return entity.kind === 'PLINE'
      ? { x: v.x, y: v.y, z: entity.constantLocalZ, bulge: v.bulge ?? 0 }
      : { x: v.x, y: v.y, z: v.z, bulge: 0 };
  };

  if (verts.length === 1) {
    const v0 = getVert(0);
    return [[v0.x, v0.y, v0.z]];
  }

  const out: Array<[number, number, number]> = [];
  const segCount = entity.closed ? verts.length : verts.length - 1;

  for (let i = 0; i < segCount; ++i) {
    const vA = getVert(i);
    const vB = getVert((i + 1) % verts.length);
    const bulge = entity.kind === 'PLINE' ? (vA.bulge ?? 0) : 0;

    if (Math.abs(bulge) > 1e-6) {
      const arcPts = tessellateBulgeArc(vA, vB, bulge, arcStepM);
      if (i === 0) {
        out.push(...arcPts);
      } else {
        for (let k = 1; k < arcPts.length; ++k) {
          out.push(arcPts[k]);
        }
      }
    } else {
      if (i === 0) {
        out.push([vA.x, vA.y, vA.z]);
      }
      out.push([vB.x, vB.y, vB.z]);
    }
  }

  if (entity.closed && !includeClosingRepeat && out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-7) {
      out.pop();
    }
  }

  return out;
}

export function densifyPointsForTerrain(
  points: Array<[number, number, number]>,
  closed: boolean,
  maxStepM: number
): Array<[number, number, number]> {
  if (points.length < 2 || maxStepM <= 0.05) {
    return points.map((p) => [p[0], p[1], p[2]]);
  }

  const out: Array<[number, number, number]> = [];
  const segCount = closed ? points.length : points.length - 1;

  for (let i = 0; i < segCount; ++i) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const dist2d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.min(500, Math.ceil(dist2d / maxStepM)));

    if (i === 0) out.push([a[0], a[1], a[2]]);
    for (let s = 1; s < steps; ++s) {
      const t = s / steps;
      out.push([
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ]);
    }
    if (!closed || i < segCount - 1) {
      out.push([b[0], b[1], b[2]]);
    }
  }

  return out;
}

export function computeEntityMetrics(
  entity: CadPolylineEntity,
  arcStepM = 1.0
): CadEntityMetrics {
  const pts = tessellateEntityToPoints(entity, arcStepM, entity.closed);
  if (pts.length === 0) {
    return {
      vertexCount: 0,
      segmentCount: 0,
      length2D: 0,
      length3D: 0,
      area2D: 0,
      minLocalZ: 0,
      maxLocalZ: 0,
    };
  }

  let length2D = 0;
  let length3D = 0;
  let minZ = pts[0][2];
  let maxZ = pts[0][2];

  for (let i = 0; i < pts.length; ++i) {
    const z = pts[i][2];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
    if (i > 0) {
      const dx = pts[i][0] - pts[i - 1][0];
      const dy = pts[i][1] - pts[i - 1][1];
      const dz = pts[i][2] - pts[i - 1][2];
      length2D += Math.hypot(dx, dy);
      length3D += Math.hypot(dx, dy, dz);
    }
  }

  let area2D = 0;
  if (entity.kind !== 'POINT' && entity.closed && pts.length >= 4) {
    let sum = 0;
    const n = pts.length - 1;
    for (let i = 0; i < n; ++i) {
      sum += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
    }
    area2D = Math.abs(sum) * 0.5;
  }

  const segmentCount =
    entity.kind === 'POINT'
      ? 0
      : entity.closed
        ? entity.vertices.length
        : Math.max(0, entity.vertices.length - 1);

  return {
    vertexCount: entity.vertices.length,
    segmentCount,
    length2D,
    length3D,
    area2D,
    minLocalZ: minZ,
    maxLocalZ: maxZ,
  };
}

// ==============================================================================
// 三、屏幕空间精确点选命中测试 & Liang-Barsky 窗选/窗交算法
// ==============================================================================

function pointToSegmentDistSq2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) {
    return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return (px - projX) * (px - projX) + (py - projY) * (py - projY);
}

/**
 * Liang-Barsky 算法精确判定二维线段 AB 与轴对齐矩形 [minX, maxX] x [minY, maxY] 是否相交或包含
 */
function segmentIntersectsRect2D(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0.0;
  let t1 = 1.0;

  const clipTest = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) {
      return q >= 0;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  return (
    clipTest(-dx, x0 - minX) &&
    clipTest(dx, maxX - x0) &&
    clipTest(-dy, y0 - minY) &&
    clipTest(dy, maxY - y0) &&
    t0 <= t1
  );
}

/**
 * 在屏幕像素空间中测试点击位置 (screenX, screenY) 是否命中某个可见 CAD 实体（高程点优先于多段线）
 */
export function hitTestCadEntitiesOnScreen(
  screenX: number,
  screenY: number,
  entities: readonly CadPolylineEntity[],
  project: CadScreenProjector,
  hitTolerancePx = 10.0
): CadPolylineEntity | null {
  const tolSq = hitTolerancePx * hitTolerancePx;
  let bestEntity: CadPolylineEntity | null = null;
  let bestScoreSq = tolSq;

  for (const ent of entities) {
    if (!ent.visible || ent.vertices.length === 0) continue;

    if (ent.kind === 'POINT') {
      const v = ent.vertices[0];
      const sp = project([v.x, v.y, v.z]);
      if (!sp.visible) continue;
      const d2 = (screenX - sp.x) * (screenX - sp.x) + (screenY - sp.y) * (screenY - sp.y);
      // 高程点赋予微小优先权重，便于精准拾取压在多段线上的高程点
      const score = d2 * 0.75;
      if (d2 <= tolSq && score < bestScoreSq) {
        bestScoreSq = score;
        bestEntity = ent;
      }
      continue;
    }

    const pts = tessellateEntityToPoints(ent, 1.0, ent.closed);
    if (pts.length < 2) continue;

    let minEntityDistSq = Number.POSITIVE_INFINITY;
    let prev = project(pts[0]);
    for (let i = 1; i < pts.length; ++i) {
      const curr = project(pts[i]);
      if (prev.visible && curr.visible) {
        const d2 = pointToSegmentDistSq2D(screenX, screenY, prev.x, prev.y, curr.x, curr.y);
        if (d2 < minEntityDistSq) {
          minEntityDistSq = d2;
        }
      }
      prev = curr;
    }

    if (minEntityDistSq <= tolSq && minEntityDistSq < bestScoreSq) {
      bestScoreSq = minEntityDistSq;
      bestEntity = ent;
    }
  }

  return bestEntity;
}

/**
 * AutoCAD 屏幕选框判定：测试单个 CAD 实体是否符合蓝框 Window（全包含）或绿框 Crossing（相交即中）
 */
export function testCadEntityInScreenRect(
  entity: CadPolylineEntity,
  rect: CadScreenRect,
  project: CadScreenProjector
): boolean {
  if (!entity.visible || entity.vertices.length === 0) return false;

  const minX = Math.min(rect.x1, rect.x2);
  const maxX = Math.max(rect.x1, rect.x2);
  const minY = Math.min(rect.y1, rect.y2);
  const maxY = Math.max(rect.y1, rect.y2);

  const isInsideRect = (x: number, y: number): boolean =>
    x >= minX && x <= maxX && y >= minY && y <= maxY;

  if (entity.kind === 'POINT') {
    const v = entity.vertices[0];
    const sp = project([v.x, v.y, v.z]);
    return sp.visible && isInsideRect(sp.x, sp.y);
  }

  const pts = tessellateEntityToPoints(entity, 1.0, entity.closed);
  if (pts.length === 0) return false;

  const projected = pts.map((p) => project(p));

  if (rect.mode === 'window') {
    // 蓝框 Window：全部离散顶点均可见且落入选框内才选中
    for (const sp of projected) {
      if (!sp.visible || !isInsideRect(sp.x, sp.y)) {
        return false;
      }
    }
    return true;
  }

  // 绿框 Crossing：任意顶点落入框内或任意边段穿过选框即命中
  for (const sp of projected) {
    if (sp.visible && isInsideRect(sp.x, sp.y)) {
      return true;
    }
  }
  for (let i = 1; i < projected.length; ++i) {
    const a = projected[i - 1];
    const b = projected[i];
    if (a.visible && b.visible) {
      if (segmentIntersectsRect2D(a.x, a.y, b.x, b.y, minX, minY, maxX, maxY)) {
        return true;
      }
    }
  }
  return false;
}

// ==============================================================================
// 四、正交锁定 (F8)、对象捕捉 (F3) 与 AutoCAD 坐标语法解析器
// ==============================================================================

export function applyOrthoConstraint2D(
  basePt: [number, number, number],
  targetPt: [number, number, number]
): [number, number, number] {
  const dx = targetPt[0] - basePt[0];
  const dy = targetPt[1] - basePt[1];
  if (Math.abs(dx) >= Math.abs(dy)) {
    return [targetPt[0], basePt[1], targetPt[2]];
  }
  return [basePt[0], targetPt[1], targetPt[2]];
}

export function findOsnapTarget(
  cursorLocal: [number, number, number],
  entities: readonly CadPolylineEntity[],
  snapRadiusM: number,
  extraDraftVertices?: readonly CadVertex[]
): CadSnapResult | null {
  const radiusSq = snapRadiusM * snapRadiusM;
  let bestDistSq = radiusSq;
  let bestSnap: CadSnapResult | null = null;

  const tryCandidate = (
    x: number,
    y: number,
    z: number,
    type: CadOsnapType,
    label: string,
    entityId: string
  ): void => {
    const dx = x - cursorLocal[0];
    const dy = y - cursorLocal[1];
    const d2 = dx * dx + dy * dy;
    const weighted = type === 'midpoint' ? d2 * 1.15 : d2;
    if (weighted < bestDistSq) {
      bestDistSq = weighted;
      bestSnap = {
        snapped: true,
        type,
        localPos: [x, y, z],
        label,
        entityId,
      };
    }
  };

  if (extraDraftVertices && extraDraftVertices.length > 0) {
    for (let i = 0; i < extraDraftVertices.length; ++i) {
      const v = extraDraftVertices[i];
      tryCandidate(
        v.x,
        v.y,
        v.z,
        i === 0 ? 'endpoint' : 'vertex',
        i === 0 ? '端点 (当前起点)' : `节点 #${i + 1}`,
        '__draft__'
      );
    }
  }

  for (const ent of entities) {
    if (!ent.visible || ent.vertices.length === 0) continue;
    const verts = ent.vertices;

    if (ent.kind === 'POINT') {
      const v = verts[0];
      tryCandidate(v.x, v.y, v.z, 'node', `高程点 (${ent.name})`, ent.id);
      continue;
    }

    const getZ = (v: CadVertex): number => (ent.kind === 'PLINE' ? ent.constantLocalZ : v.z);

    for (let i = 0; i < verts.length; ++i) {
      const v = verts[i];
      const isEnd = !ent.closed && (i === 0 || i === verts.length - 1);
      tryCandidate(
        v.x,
        v.y,
        getZ(v),
        isEnd ? 'endpoint' : 'vertex',
        isEnd ? `端点 (${ent.name})` : `节点 (${ent.name})`,
        ent.id
      );

      const nextIdx = i + 1;
      if (nextIdx < verts.length || (ent.closed && verts.length >= 2)) {
        const v2 = verts[nextIdx % verts.length];
        if (Math.abs(v.bulge ?? 0) < 1e-6) {
          tryCandidate(
            0.5 * (v.x + v2.x),
            0.5 * (v.y + v2.y),
            0.5 * (getZ(v) + getZ(v2)),
            'midpoint',
            `中点 (${ent.name})`,
            ent.id
          );
        }
      }
    }
  }

  return bestSnap;
}

export function parseAutoCadCoordInput(
  rawText: string,
  lastLocalPt: [number, number, number] | null,
  rtcOrigin: [number, number, number],
  fallbackLocalZ: number
): ParsedCadCoordResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { kind: 'invalid', reason: '输入为空' };
  }

  if (trimmed.startsWith('@') && trimmed.includes('<')) {
    if (!lastLocalPt) {
      return { kind: 'invalid', reason: '请先指定起点，再使用相对极坐标 (@距离<角度)' };
    }
    const body = trimmed.slice(1);
    const parts = body.split('<');
    if (parts.length !== 2) {
      return { kind: 'invalid', reason: '极坐标格式应为 @距离<角度，例如 @50<45' };
    }
    const dist = Number.parseFloat(parts[0].trim());
    const deg = Number.parseFloat(parts[1].trim());
    if (!Number.isFinite(dist) || !Number.isFinite(deg)) {
      return { kind: 'invalid', reason: '极坐标距离或角度数值无效' };
    }
    const rad = (deg * Math.PI) / 180.0;
    return {
      kind: 'point',
      localPos: [
        lastLocalPt[0] + dist * Math.cos(rad),
        lastLocalPt[1] + dist * Math.sin(rad),
        lastLocalPt[2],
      ],
      hasExplicitZ: false,
      description: `相对极坐标 @${dist.toFixed(3)}<${deg.toFixed(2)}°`,
    };
  }

  if (trimmed.startsWith('@')) {
    if (!lastLocalPt) {
      return { kind: 'invalid', reason: '请先指定起点，再使用相对坐标 (@dE,dN)' };
    }
    const parts = trimmed
      .slice(1)
      .split(/[,，\s]+/)
      .filter((s) => s.length > 0);
    if (parts.length < 2 || parts.length > 3) {
      return { kind: 'invalid', reason: '相对坐标格式应为 @dE,dN 或 @dE,dN,dH' };
    }
    const dx = Number.parseFloat(parts[0]);
    const dy = Number.parseFloat(parts[1]);
    const hasZ = parts.length === 3;
    const dz = hasZ ? Number.parseFloat(parts[2]) : 0.0;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) {
      return { kind: 'invalid', reason: '相对坐标数值格式非法' };
    }
    return {
      kind: 'point',
      localPos: [lastLocalPt[0] + dx, lastLocalPt[1] + dy, lastLocalPt[2] + dz],
      hasExplicitZ: hasZ,
      description: hasZ
        ? `相对三维坐标 @(${dx.toFixed(3)}, ${dy.toFixed(3)}, ${dz.toFixed(3)})`
        : `相对平面坐标 @(${dx.toFixed(3)}, ${dy.toFixed(3)})`,
    };
  }

  if (trimmed.includes(',') || trimmed.includes('，')) {
    const parts = trimmed
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length < 2 || parts.length > 3) {
      return { kind: 'invalid', reason: '绝对坐标格式应为 E,N 或 E,N,H' };
    }
    const e = Number.parseFloat(parts[0]);
    const n = Number.parseFloat(parts[1]);
    const hasZ = parts.length === 3;
    const h = hasZ ? Number.parseFloat(parts[2]) : rtcOrigin[2] + fallbackLocalZ;
    if (!Number.isFinite(e) || !Number.isFinite(n) || !Number.isFinite(h)) {
      return { kind: 'invalid', reason: '绝对大地坐标数值格式非法' };
    }
    return {
      kind: 'point',
      localPos: [e - rtcOrigin[0], n - rtcOrigin[1], h - rtcOrigin[2]],
      hasExplicitZ: hasZ,
      description: hasZ
        ? `绝对大地坐标 (${e.toFixed(3)}, ${n.toFixed(3)}, ${h.toFixed(3)})`
        : `绝对大地坐标 (${e.toFixed(3)}, ${n.toFixed(3)})`,
    };
  }

  if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    const dist = Number.parseFloat(trimmed);
    if (Number.isFinite(dist) && dist > 1e-6) {
      return {
        kind: 'distance',
        distance: dist,
        description: `直接距离输入 ${dist.toFixed(3)} m`,
      };
    }
  }

  return { kind: 'invalid', reason: `无法识别的坐标或关键字输入: "${trimmed}"` };
}

