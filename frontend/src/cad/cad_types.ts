/**
 * @file cad_types.ts
 * @brief 企业级 AutoCAD 兼容 PLINE / 3DPOLY 矢量数据模型、精确几何算法与坐标语法解析器
 *
 * 核心工程与数学规范：
 *   1. AutoCAD DXF 标准凸度（Bulge）圆弧表达：
 *      - 对二维多段线（PLINE）的任意相邻顶点 $P_i \to P_{i+1}$，凸度定义为
 *        $\text{bulge} = \tan(\theta / 4)$，其中 $\theta \in (-2\pi, 2\pi)$ 为有向圆心角
 *        （正值表示逆时针 CCW 圆弧，负值表示顺时针 CW 圆弧，0 表示直线段）。
 *      - 本模块提供严格的解析几何算法实现：
 *          * `computeBulgeFromTangentAndEnd`：按 AutoCAD 圆弧模式规则，由起点切向量与端点精确反求凸度；
 *          * `computeArcExitTangent`：精确推导圆弧终点切向量，用于连续绘制多段光滑相切圆弧；
 *          * `tessellateBulgeArc`：按弦长/角度自适应步长将任意凸度圆弧离散为高精度点列，
 *            直接支撑三维渲染、PLINE 转 3DPOLY、土方 ROI 裁剪与多级放坡轮廓计算。
 *   2. AutoCAD 全兼容坐标输入解析器 (`parseAutoCadCoordInput`)：
 *      - 绝对大地坐标：`E,N` 或 `E,N,H`（自动结合工程主 RTC 原点转换为内部毫米级局部坐标）；
 *      - 相对直角坐标：`@dE,dN` 或 `@dE,dN,dH`；
 *      - 相对极坐标：`@距离<角度`（角度采用标准数学/AutoCAD 逆时针东向为 0° 规范）；
 *      - 直接距离输入（Direct Distance Entry）：输入单个正数（如 `25.5`），自动沿当前光标射线方向
 *        （含正交 F8 锁定方向）精确延伸指定距离，完全复刻 AutoCAD 制图手感。
 *   3. 工程高程采集与地形加密：
 *      - 支持统一高程 (`uniform`)、三角网采集贴合 (`tin`)、逐节点手动/三角网混合输入 (`manual_step`)；
 *      - 提供 `densifyPointsForTerrain`，在按三角网采集高程时自动对超长边按步长加密节点，
 *        确保生成的 `3DPOLY` 三维多段线紧密贴合起伏地形，不悬空、不穿地。
 */

import { SlotId } from '../types/geo_protocol';

/**
 * CAD 多段线实体类型
 * - `PLINE`：二维多段线（整条线共享统一平面高程 `constantLocalZ`，支持直线段与凸度圆弧段）
 * - `3DPOLY`：三维多段线（每个顶点独立拥有三维高程 `z`，由三维空间折线段构成）
 */
export type CadEntityKind = 'PLINE' | '3DPOLY';

/**
 * 高程采集方式枚举（同时适用于 3DPOLY 绘制与 PLINE 转 3DPOLY）
 * - `tin`：自动从指定期数三角网数据采样当前节点高程
 * - `uniform`：为所有节点赋予指定的统一大地高程 H
 * - `manual_step`：逐节点手动输入高程（每个节点均支持手输数值或一键从三角网采集当前节点高程）
 */
export type CadElevationMode = 'tin' | 'uniform' | 'manual_step';

/**
 * 矢量线在土方工程业务中的角色标签
 */
export type CadEntityRole = 'general' | 'roi' | 'breakline' | 'clip' | 'grading';

/**
 * AutoCAD 对象捕捉类型 (OSNAP)
 */
export type CadOsnapType = 'endpoint' | 'midpoint' | 'vertex';

/**
 * CAD 多段线控制顶点（内部统一存储相对主 RTC 原点的局部双精度坐标）
 */
export interface CadVertex {
  x: number;
  y: number;
  z: number;
  /**
   * 仅 PLINE 有效：从当前顶点指向下一顶点的 AutoCAD 凸度值 tan(圆心角 / 4)。
   * 0 或 undefined 表示直线段；>0 表示逆时针圆弧；<0 表示顺时针圆弧。
   */
  bulge?: number;
}

/**
 * 持久化存储的 CAD 多段线实体模型
 */
export interface CadPolylineEntity {
  id: string;
  name: string;
  kind: CadEntityKind;
  closed: boolean;
  /** PLINE 专用：二维多段线的统一局部高程 Z（3DPOLY 可忽略此字段） */
  constantLocalZ: number;
  vertices: CadVertex[];
  colorHex: string;
  visible: boolean;
  role: CadEntityRole;
  createdAt: number;
}

/**
 * 对象捕捉 (OSNAP) 命中结果
 */
export interface CadSnapResult {
  snapped: boolean;
  type: CadOsnapType;
  localPos: [number, number, number];
  label: string;
  entityId: string;
}

/**
 * AutoCAD 命令行快捷关键字选项（既支持键盘敲字母，也支持鼠标点击快捷胶囊）
 */
export interface CadCommandKeyword {
  /** 快捷键字母（如 'A', 'L', 'C', 'U', 'E', 'ENTER', 'ESC'） */
  key: string;
  /** 中文+快捷键显示标签（如 '圆弧(A)'） */
  label: string;
  /** 鼠标悬停提示说明 */
  hint: string;
}

/**
 * 三维视口实时橡皮筋动态预览数据包
 */
export interface CadRubberBandPreview {
  active: boolean;
  kind: CadEntityKind;
  /** 已确认的多段线折点序列（圆弧已离散为平滑点列） */
  committedPoints: Array<[number, number, number]>;
  /** 从最后一个顶点到当前光标的动态橡皮筋线段或圆弧点列 */
  previewSegmentPoints: Array<[number, number, number]>;
  /** 若当前已满足闭合条件，显示指向起点的微弱闭合参考虚线 */
  closeHintSegment: Array<[number, number, number]>;
  /** 控制顶点标记位置列表 */
  vertexMarkers: Array<[number, number, number]>;
  /** 实时浮动提示文本（显示距离、方位角、高差、捕捉状态） */
  cursorHudText: string;
}

/**
 * 逐节点高程交互采集请求上下文（驱动前端浮动采集条，支持手动输入或一键采三角网高程）
 */
export interface CadStepElevationRequest {
  /** 来源场景：绘制 3DPOLY 时逐点采高程，或 PLINE 转 3DPOLY 时逐节点采高程 */
  source: 'draw_3dpoly' | 'convert_pline';
  /** 当前正在处理的节点编号（从 0 开始） */
  vertexIndex: number;
  /** 总节点数（转换模式下为确定值；实时绘制 3DPOLY 时为 null） */
  totalVertices: number | null;
  /** 当前节点局部 X/Y 坐标 */
  localX: number;
  localY: number;
  /** 当前节点对应的大地坐标 E / N（用于清晰展示给测量人员） */
  geodeticE: number;
  geodeticN: number;
  /** 自动从当前选定三角网采样到的参考大地高程（若点在三角网外则为 null） */
  sampledTinGlobalZ: number | null;
  /** 当前执行采样的三角网期数槽位 */
  sampledSlot: SlotId | null;
  /** 推荐默认大地高程（优先取三角网高程，其次取上一节点或统一默认高程） */
  suggestedGlobalZ: number;
  /** 目标实体名称或命令标题 */
  title: string;
}

/**
 * PLINE 转换为 3DPOLY 的完整参数配置
 */
export interface CadConvertTo3DOptions {
  /** 高程采集方式：统一高程 / 三角网自动采集 / 逐节点手动与三角网混合采集 */
  elevationMode: CadElevationMode;
  /** 统一高程模式下的大地高程 H（米） */
  uniformGlobalZ: number;
  /** 从三角网采集高程时使用的期数槽位 */
  tinSlot: SlotId | null;
  /** 圆弧段离散步长（米，默认 1.0m，越小圆弧越光滑） */
  arcTessellateStepM: number;
  /** 按三角网采集时是否对直线长边进行地形贴合加密（米，0 表示仅保留原节点不加密） */
  terrainDensifyStepM: number;
  /** 转换后是否保留原 PLINE 二维多段线（false 则直接替换为 3DPOLY） */
  keepOriginal: boolean;
}

/**
 * CAD 实体实时几何统计指标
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

/**
 * AutoCAD 坐标输入字符串解析结果
 */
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

/**
 * CAD 矢量线高对比度工程配色色板（适配暗色三维地形视口）
 */
export const CAD_ENTITY_COLOR_PALETTE: readonly string[] = [
  '#38bdf8', // 工程天蓝
  '#facc15', // 醒目亮黄
  '#fb7185', // 珊瑚红
  '#34d399', // 翡翠绿
  '#c084fc', // 亮紫
  '#fb923c', // 工程橙
  '#22d3ee', // 亮青
  '#f472b6', // 玫红
] as const;

// ==============================================================================
// 一、AutoCAD 凸度 (Bulge) 圆弧精确解析几何工具集
// ==============================================================================

/**
 * 将 AutoCAD 凸度圆弧段 (p1 -> p2, bulge) 按最大弧长步长精确离散为三维点列（含 p1 与 p2）
 *
 * 数学推导：
 *   - 弦向量 $\vec{D} = P_2 - P_1 = (dx, dy)$，弦长 $c = \|\vec{D}\|$，中点 $M = (P_1 + P_2)/2$；
 *   - 圆心角 $\theta = 4 \arctan(b)$，由三角恒等式 $\cot(\theta/2) = \frac{1 - b^2}{2b}$；
 *   - 圆心坐标 $C = (M_x - \frac{dy}{2}\cot(\theta/2),\; M_y + \frac{dx}{2}\cot(\theta/2))$；
 *   - 半径 $R = \|P_1 - C\|$，沿起点角向终点角均匀插值 $\theta$ 即可获得严格无漂移圆弧点列。
 */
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
  const segByAngle = Math.ceil(Math.abs(includedAngle) / (Math.PI / 24)); // 至少每 7.5° 一个插值点
  const segments = Math.max(4, Math.min(256, Math.max(segByLen, segByAngle)));

  const result: Array<[number, number, number]> = [];
  result.push([p1.x, p1.y, p1.z]);
  for (let i = 1; i < segments; ++i) {
    const t = i / segments;
    const ang = startAngle + includedAngle * t;
    const x = cx + radius * Math.cos(ang);
    const y = cy + radius * Math.sin(ang);
    const z = p1.z + (p2.z - p1.z) * t;
    result.push([x, y, z]);
  }
  result.push([p2.x, p2.y, p2.z]);
  return result;
}

/**
 * 根据 AutoCAD 圆弧模式规则：由起点切方向 `tangentDir` 与圆弧终点 `end` 精确反求凸度 `bulge`
 */
export function computeBulgeFromTangentAndEnd(
  start: [number, number],
  tangentDir: [number, number],
  end: [number, number]
): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const chordLen = Math.hypot(dx, dy);
  if (chordLen < 1e-7) {
    return 0.0;
  }

  const tLen = Math.hypot(tangentDir[0], tangentDir[1]);
  const tx = tLen > 1e-9 ? tangentDir[0] / tLen : 1.0;
  const ty = tLen > 1e-9 ? tangentDir[1] / tLen : 0.0;

  // 起点切向量 T 到弦向量 D 的有向夹角 alpha ∈ [-pi, pi]
  const cross = tx * dy - ty * dx;
  const dot = tx * dx + ty * dy;
  let alpha = Math.atan2(cross, dot);

  // 防止光标正对切线反方向 (|alpha| ≈ pi) 导致 tan(alpha/2) 趋于无穷大
  const maxAlpha = Math.PI * 0.96;
  if (alpha > maxAlpha) alpha = maxAlpha;
  if (alpha < -maxAlpha) alpha = -maxAlpha;

  return Math.tan(alpha * 0.5);
}

/**
 * 计算线段或凸度圆弧在终点 `p2` 处的单位切向量（供下一段相切圆弧或长度命令延续使用）
 */
export function computeArcExitTangent(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  bulge: number
): [number, number] {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chordLen = Math.hypot(dx, dy);
  if (chordLen < 1e-9) {
    return [1.0, 0.0];
  }
  const chordAngle = Math.atan2(dy, dx);
  const halfTheta = 2.0 * Math.atan(bulge);
  const exitAngle = chordAngle + halfTheta;
  return [Math.cos(exitAngle), Math.sin(exitAngle)];
}

/**
 * 将任意 CAD 多段线实体（PLINE 或 3DPOLY，含圆弧段与闭合边）离散为连续三维局部点列
 *
 * @param entity 目标 CAD 实体
 * @param arcStepM 圆弧最大离散步长（米，默认 1.0m）
 * @param includeClosingRepeat 若为 true 且实体闭合，则在数组末尾追加首点以供 THREE.Line 闭环绘制；
 *                             若为 false（如传给多边形裁剪/土方 ROI/放坡轮廓），不重复尾点。
 */
export function tessellateEntityToPoints(
  entity: CadPolylineEntity,
  arcStepM = 1.0,
  includeClosingRepeat = false
): Array<[number, number, number]> {
  const verts = entity.vertices;
  if (verts.length === 0) {
    return [];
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

/**
 * 地形贴合加密算法：对长度超过 `maxStepM` 的直线段均匀插入中间节点（供 PLINE 转 3DPOLY 采三角网使用）
 */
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

    if (i === 0) {
      out.push([a[0], a[1], a[2]]);
    }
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

/**
 * 计算 CAD 多段线实体的完整平面/空间长度、闭合投影面积与高程极值
 */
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
  if (entity.closed && pts.length >= 4) {
    // 鞋带公式 (Shoelace Formula) 精确计算闭合投影多边形面积
    let sum = 0;
    const n = pts.length - 1;
    for (let i = 0; i < n; ++i) {
      sum += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
    }
    area2D = Math.abs(sum) * 0.5;
  }

  const segmentCount = entity.closed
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
// 二、AutoCAD 正交锁定 (F8)、对象捕捉 (F3) 与坐标语法解析器
// ==============================================================================

/**
 * AutoCAD 正交模式 (F8)：将目标点约束至相对基准点的正东/正西/正北/正南轴向
 */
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

/**
 * AutoCAD 对象捕捉 (OSNAP, F3)：在可见矢量实体中搜索最近的端点、顶点与线段中点
 */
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
    // 端点优先于中点（微小权重倾斜，与 AutoCAD 捕捉优先级保持一致）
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

  // 1. 支持捕捉正在绘制中的当前多段线起点/历史节点（方便精准闭合回起点）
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

  // 2. 搜索全部可见的持久化 CAD 矢量实体
  for (const ent of entities) {
    if (!ent.visible || ent.vertices.length === 0) continue;
    const verts = ent.vertices;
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

      // 计算直线段中点捕捉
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

/**
 * 解析 AutoCAD 标准坐标与距离输入语法：
 *   - `@dE,dN` / `@dE,dN,dH` ：相对直角坐标
 *   - `@距离<角度`           ：相对极坐标（角度单位：度，正东 0°，逆时针为正）
 *   - `E,N` / `E,N,H`       ：绝对大地坐标（自动减去主 RTC 原点归算至局部坐标）
 *   - `25.5`                ：单一正实数，解释为直接距离输入 (Direct Distance Entry)
 */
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

  // 1. 相对极坐标：@距离<角度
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
    const nx = lastLocalPt[0] + dist * Math.cos(rad);
    const ny = lastLocalPt[1] + dist * Math.sin(rad);
    return {
      kind: 'point',
      localPos: [nx, ny, lastLocalPt[2]],
      hasExplicitZ: false,
      description: `相对极坐标 @${dist.toFixed(3)}<${deg.toFixed(2)}°`,
    };
  }

  // 2. 相对直角坐标：@dx,dy 或 @dx,dy,dz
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

  // 3. 绝对大地坐标：E,N 或 E,N,H（兼容英文/中文逗号）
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

  // 4. 直接距离输入（单个有效正数，例如输入 30 按回车，沿当前光标方向前进 30 米）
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

