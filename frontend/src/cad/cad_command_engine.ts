/**
 * @file cad_command_engine.ts
 * @brief 企业级 AutoCAD 兼容 PLINE / 3DPOLY 命令引擎、高程采集向导与矢量实体管理器
 *
 * 完整对标 AutoCAD 工程绘图工作流：
 *   1. `PLINE`（别名 `PL`）二维多段线命令：
 *      - 指定起点 -> 循环指定下一点，支持直线模式与圆弧模式无缝切换：
 *          * `A`：切换至圆弧模式（自动沿上一段终点切方向光滑相切生成实时预览圆弧）
 *          * `L`：在圆弧模式下切回直线模式；在直线模式下触发 AutoCAD“长度(L)”子选项，
 *                 沿上一段方向精确延伸指定长度
 *          * `C`：闭合多段线并结束命令
 *          * `U`：撤销上一个顶点（支持连续回退并恢复前一段切方向）
 *          * `E`：实时修改当前 PLINE 的统一平面大地标高 H
 *          * `Enter / 空格 / 右键`：结束绘制并保存为持久化矢量实体
 *          * `Esc`：随时安全取消当前绘制
 *   2. `3DPOLY`（别名 `3P`）三维多段线命令：
 *      - 指定起点 -> 逐点构建空间三维折线，全面支持三种高程采集策略：
 *          * `tin`（三角网自动采集）：点击任意位置自动贴合指定期数三角网高程
 *          * `uniform`（指定统一高程）：全部节点采用指定大地高程 H
 *          * `manual_step`（逐节点手动/三角网混合采集）：每点击一个平面位置或输入 E,N 后，
 *            自动异步读取该点三角网高程并呼出逐节点采集交互条，用户可直接手输高程，或按 `T` /
 *            点击“采三角网高程”瞬间采用当前三角网高程（亦可现场切换采集源期数）！
 *      - 支持 `C`（闭合）、`U`（放弃）、`E,N,H` 直接三维坐标、`@dE,dN,dH`、`@距离<角度` 与直接距离输入。
 *   3. `PLINE` -> `3DPOLY` 三模式转换引擎 (`convertPlineTo3DPoly`)：
 *      - 自动将 PLINE 中的全部圆弧段按设定步长精确离散为平滑折点；
 *      - 模式 A（统一高程）：一次性赋予统一大地高程 H；
 *      - 模式 B（从三角网数据采集）：支持先按加密步长细分长边，再并行批量调用内核
 *        `queryElevationAt` 精准采样每个节点高程，使转换后的 3DPOLY 紧密贴合三维地形；
 *      - 模式 C（逐节点手动与三角网混合采集）：启动交互式逐节点向导，三维视口同步以高亮球体
 *        指示当前节点，用户可逐点手输高程、单点一键采三角网、回退上一节点或将剩余节点一键全采三角网！
 *   4. AutoCAD 习惯细节全覆盖：
 *      - 空闲时按 `Enter` / `空格` 自动重复执行上一次绘图命令；
 *      - `F8` 实时切换正交锁定，`F3` 实时切换端点/节点/中点对象捕捉 (OSNAP)。
 */

import { frontendLogger } from '../bridge/kernel_bridge';
import { ElevationQueryResult, SlotId } from '../types/geo_protocol';
import {
  CAD_ENTITY_COLOR_PALETTE,
  CadCommandKeyword,
  CadConvertTo3DOptions,
  CadElevationMode,
  CadEntityKind,
  CadEntityRole,
  CadPolylineEntity,
  CadRubberBandPreview,
  CadSnapResult,
  CadStepElevationRequest,
  CadVertex,
  applyOrthoConstraint2D,
  computeArcExitTangent,
  computeBulgeFromTangentAndEnd,
  densifyPointsForTerrain,
  findOsnapTarget,
  parseAutoCadCoordInput,
  tessellateBulgeArc,
  tessellateEntityToPoints,
} from './cad_types';

export interface CadCommandLogEntry {
  timestamp: string;
  type: 'cmd' | 'info' | 'warn' | 'error';
  text: string;
}

export interface CadEngineHostCallbacks {
  getRtcOrigin: () => [number, number, number];
  getActiveTinSlot: () => SlotId | null;
  getFallbackLocalZ: () => number;
  getSnapRadiusWorld: () => number;
  queryTinElevation: (
    slot: SlotId,
    localX: number,
    localY: number
  ) => Promise<ElevationQueryResult | null>;
  onLog: (entry: CadCommandLogEntry) => void;
  onPromptChanged: (
    promptText: string,
    keywords: CadCommandKeyword[],
    activeCommandName: string | null
  ) => void;
  onPreviewChanged: (preview: CadRubberBandPreview) => void;
  onSnapChanged: (snap: CadSnapResult | null) => void;
  onEntitiesChanged: (
    entities: readonly CadPolylineEntity[],
    selectedId: string | null
  ) => void;
  onStepElevationPrompt: (req: CadStepElevationRequest | null) => void;
  onFocusVertexChanged: (localPos: [number, number, number] | null) => void;
  onModeFlagsChanged: (flags: {
    ortho: boolean;
    osnap: boolean;
    drawingActive: boolean;
  }) => void;
}

interface ActiveDrawSession {
  kind: CadEntityKind;
  vertices: CadVertex[];
  /** PLINE 专用：当前处于直线模式还是圆弧模式 */
  segmentMode: 'line' | 'arc';
  /** PLINE 直线模式按下 L 后等待用户输入延伸长度 */
  awaitingLengthInput: boolean;
  /** PLINE 按下 E 后等待用户输入新的统一大地高程 H */
  awaitingPlineElevInput: boolean;
  /** PLINE 固定局部高程 Z */
  plineLocalZ: number;
  /** 上一段终点单位切方向（用于圆弧模式相切预览与长度延伸） */
  lastTangentDir: [number, number];
}

interface PendingDraw3DStepState {
  source: 'draw_3dpoly';
  localX: number;
  localY: number;
  sampledTinGlobalZ: number | null;
  sampledSlot: SlotId | null;
  suggestedGlobalZ: number;
}

interface PendingConvertStepState {
  source: 'convert_pline';
  sourceEntityId: string;
  sourceEntityName: string;
  closed: boolean;
  keepOriginal: boolean;
  colorHex: string;
  role: CadEntityRole;
  /** 离散后的所有二维控制点列表 */
  xyPoints: Array<[number, number]>;
  /** 已确认的局部高程数组（与 xyPoints 等长） */
  assignedLocalZ: Array<number | null>;
  /** 当前正在采集高程的节点索引 */
  currentIndex: number;
  /** 当前节点实时参考采样槽位与结果 */
  tinSlot: SlotId | null;
  sampledTinGlobalZ: number | null;
  suggestedGlobalZ: number;
}

type StepElevationSession = PendingDraw3DStepState | PendingConvertStepState;

function formatShortTime(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export class CadCommandEngine {
  private readonly host: CadEngineHostCallbacks;

  private readonly entities: CadPolylineEntity[] = [];
  private selectedEntityId: string | null = null;
  private entitySeq = 1;

  // AutoCAD 经典状态标志
  private orthoEnabled = false;
  private osnapEnabled = true;
  private lastExecutedCommand: 'PLINE' | '3DPOLY' | null = null;

  // 高程采集默认配置（供 3DPOLY 绘制与 PLINE 标高参考）
  private drawElevationMode: CadElevationMode = 'tin';
  private uniformGlobalZ = 100.0;
  private tinSampleSlot: SlotId | null = null;

  // 当前交互会话状态
  private drawSession: ActiveDrawSession | null = null;
  private stepSession: StepElevationSession | null = null;
  private lastCursorLocal: [number, number, number] = [0, 0, 0];
  private lastCursorHitTin = false;
  private currentSnap: CadSnapResult | null = null;

  constructor(host: CadEngineHostCallbacks) {
    this.host = host;
    this.emitIdlePrompt();
    this.emitModeFlags();
  }

  // ============================================================================
  // 一、状态查询与全局配置（正交 F8 / 对象捕捉 F3 / 高程采集模式）
  // ============================================================================

  isDrawingActive(): boolean {
    return this.drawSession !== null;
  }

  isStepElevationActive(): boolean {
    return this.stepSession !== null;
  }

  isOrthoEnabled(): boolean {
    return this.orthoEnabled;
  }

  isOsnapEnabled(): boolean {
    return this.osnapEnabled;
  }

  toggleOrtho(): boolean {
    this.orthoEnabled = !this.orthoEnabled;
    this.log('info', `正交模式 (F8): ${this.orthoEnabled ? '已开启 <正交 开>' : '已关闭 <正交 关>'}`);
    this.emitModeFlags();
    this.rebuildAndEmitPreview();
    return this.orthoEnabled;
  }

  toggleOsnap(): boolean {
    this.osnapEnabled = !this.osnapEnabled;
    if (!this.osnapEnabled) {
      this.currentSnap = null;
      this.host.onSnapChanged(null);
    }
    this.log('info', `对象捕捉 (F3): ${this.osnapEnabled ? '已开启 <对象捕捉 开>' : '已关闭 <对象捕捉 关>'}`);
    this.emitModeFlags();
    this.rebuildAndEmitPreview();
    return this.osnapEnabled;
  }

  setDrawElevationMode(mode: CadElevationMode): void {
    this.drawElevationMode = mode;
    const labelMap: Record<CadElevationMode, string> = {
      tin: '从三角网数据自动采集高程',
      uniform: '指定统一高程',
      manual_step: '逐节点手动输入（支持单点采三角网高程）',
    };
    this.log('info', `3DPOLY 高程采集模式已切换为: ${labelMap[mode]}`);
    this.refreshActivePrompt();
  }

  setUniformGlobalElevation(globalH: number): void {
    if (!Number.isFinite(globalH)) return;
    this.uniformGlobalZ = globalH;
    if (this.drawSession && this.drawSession.kind === 'PLINE') {
      const rtc = this.host.getRtcOrigin();
      this.drawSession.plineLocalZ = globalH - rtc[2];
      for (const v of this.drawSession.vertices) {
        v.z = this.drawSession.plineLocalZ;
      }
      this.rebuildAndEmitPreview();
    }
  }

  setTinSampleSlot(slot: SlotId | null): void {
    this.tinSampleSlot = slot;
  }

  getDrawElevationConfig(): {
    mode: CadElevationMode;
    uniformGlobalZ: number;
    tinSampleSlot: SlotId | null;
  } {
    return {
      mode: this.drawElevationMode,
      uniformGlobalZ: this.uniformGlobalZ,
      tinSampleSlot: this.tinSampleSlot,
    };
  }

  // ============================================================================
  // 二、启动与中止 AutoCAD 命令 (PLINE / 3DPOLY)
  // ============================================================================

  startPlineCommand(): void {
    this.cancelActiveCommand(true);
    const rtc = this.host.getRtcOrigin();
    const fallbackZ = this.host.getFallbackLocalZ();
    const initialLocalZ =
      this.drawElevationMode === 'uniform' ? this.uniformGlobalZ - rtc[2] : fallbackZ;

    this.drawSession = {
      kind: 'PLINE',
      vertices: [],
      segmentMode: 'line',
      awaitingLengthInput: false,
      awaitingPlineElevInput: false,
      plineLocalZ: initialLocalZ,
      lastTangentDir: [1.0, 0.0],
    };
    this.lastExecutedCommand = 'PLINE';

    const globalH = (rtc[2] + initialLocalZ).toFixed(3);
    this.log('cmd', `命令: PLINE (二维多段线 | 当前平面标高 H = ${globalH} m)`);
    this.emitModeFlags();
    this.refreshActivePrompt();
    this.rebuildAndEmitPreview();
  }

  start3DPolyCommand(): void {
    this.cancelActiveCommand(true);
    this.drawSession = {
      kind: '3DPOLY',
      vertices: [],
      segmentMode: 'line',
      awaitingLengthInput: false,
      awaitingPlineElevInput: false,
      plineLocalZ: this.host.getFallbackLocalZ(),
      lastTangentDir: [1.0, 0.0],
    };
    this.lastExecutedCommand = '3DPOLY';

    const modeDesc =
      this.drawElevationMode === 'tin'
        ? '三角网自动采集'
        : this.drawElevationMode === 'uniform'
          ? `统一高程 H=${this.uniformGlobalZ.toFixed(2)}m`
          : '逐节点手动输入/采三角网';
    this.log('cmd', `命令: 3DPOLY (三维多段线 | 高程模式: ${modeDesc})`);
    this.emitModeFlags();
    this.refreshActivePrompt();
    this.rebuildAndEmitPreview();
  }

  cancelActiveCommand(silent = false): void {
    const hadAnything = this.drawSession !== null || this.stepSession !== null;
    this.drawSession = null;
    this.stepSession = null;
    this.currentSnap = null;

    this.host.onSnapChanged(null);
    this.host.onFocusVertexChanged(null);
    this.host.onStepElevationPrompt(null);
    this.emitEmptyPreview();
    this.emitModeFlags();
    this.emitIdlePrompt();

    if (hadAnything && !silent) {
      this.log('warn', '*取消*');
    }
  }

  // ============================================================================
  // 三、AutoCAD 命令行文本解析与关键字执行
  // ============================================================================

  async executeCommandText(rawInput: string): Promise<void> {
    const trimmed = rawInput.trim();

    // 1. 若当前正在等待逐节点手动输入高程（支持直接在命令行敲数值或敲 T 采三角网）
    if (this.stepSession !== null) {
      if (trimmed.length === 0) {
        await this.submitStepElevation(this.stepSession.suggestedGlobalZ);
        return;
      }
      const upper = trimmed.toUpperCase();
      if (upper === 'T' || upper === 'TIN') {
        const sampled = await this.sampleStepElevationFromTin();
        if (sampled !== null) {
          await this.submitStepElevation(sampled);
        }
        return;
      }
      if (upper === 'U' || upper === 'PREV') {
        await this.stepElevationGoPrevious();
        return;
      }
      if (upper === 'ESC' || upper === 'CANCEL') {
        this.cancelStepElevation();
        return;
      }
      const parsedVal = Number.parseFloat(trimmed);
      if (Number.isFinite(parsedVal)) {
        await this.submitStepElevation(parsedVal);
      } else {
        this.log('warn', `无效的高程输入 "${trimmed}"，请输入数字或输入 T 采集三角网高程`);
      }
      return;
    }

    // 2. 空输入（回车或空格）：空闲时重复上次命令；绘制中结束并提交实体
    if (trimmed.length === 0) {
      await this.handleEnterOrSpace();
      return;
    }

    const upper = trimmed.toUpperCase();

    // 3. 全局命令识别（任何时刻均可直接键入新命令或状态开关）
    if (upper === 'PLINE' || upper === 'PL') {
      this.startPlineCommand();
      return;
    }
    if (upper === '3DPOLY' || upper === '3P') {
      this.start3DPolyCommand();
      return;
    }
    if (upper === 'ORTHO' || upper === 'F8') {
      this.toggleOrtho();
      return;
    }
    if (upper === 'OSNAP' || upper === 'F3') {
      this.toggleOsnap();
      return;
    }
    if (upper === 'ESC' || upper === 'CANCEL') {
      this.cancelActiveCommand();
      return;
    }

    // 4. 若当前未启动绘图命令
    if (!this.drawSession) {
      this.log(
        'warn',
        `未知命令 "${trimmed}"。可用命令: PLINE (PL)、3DPOLY (3P)、ORTHO (F8)、OSNAP (F3)`
      );
      return;
    }

    const sess = this.drawSession;

    // 5. 处理 PLINE 子状态：等待输入标高 E
    if (sess.awaitingPlineElevInput) {
      const h = Number.parseFloat(trimmed);
      if (!Number.isFinite(h)) {
        this.log('warn', `标高数值非法: "${trimmed}"，请重新输入有效大地高程 H`);
        return;
      }
      const rtc = this.host.getRtcOrigin();
      sess.plineLocalZ = h - rtc[2];
      this.uniformGlobalZ = h;
      for (const v of sess.vertices) {
        v.z = sess.plineLocalZ;
      }
      sess.awaitingPlineElevInput = false;
      this.log('info', `已将当前 PLINE 统一平面标高设为 H = ${h.toFixed(3)} m`);
      this.refreshActivePrompt();
      this.rebuildAndEmitPreview();
      return;
    }

    // 6. 处理 PLINE 子状态：直线模式下等待输入延伸长度 L
    if (sess.awaitingLengthInput) {
      const len = Number.parseFloat(trimmed);
      if (!Number.isFinite(len) || len <= 1e-6) {
        this.log('warn', `长度必须为大于 0 的实数，收到: "${trimmed}"`);
        return;
      }
      sess.awaitingLengthInput = false;
      if (sess.vertices.length > 0) {
        const last = sess.vertices[sess.vertices.length - 1];
        const nx = last.x + sess.lastTangentDir[0] * len;
        const ny = last.y + sess.lastTangentDir[1] * len;
        this.log('cmd', `长度(L): ${len.toFixed(3)} m`);
        await this.commitNextPoint([nx, ny, sess.plineLocalZ], true, false);
      }
      return;
    }

    // 7. 处理绘图会话内的 AutoCAD 经典关键字选项
    if (upper === 'A' || upper === 'ARC') {
      if (sess.kind === 'PLINE') {
        if (sess.vertices.length === 0) {
          this.log('warn', '请先指定 PLINE 起点后再切换至圆弧模式');
        } else {
          sess.segmentMode = 'arc';
          this.log('cmd', '选项: 圆弧(A) — 自动沿上一段切线方向绘制圆弧');
          this.refreshActivePrompt();
          this.rebuildAndEmitPreview();
        }
        return;
      }
    }

    if (upper === 'L' || upper === 'LINE' || upper === 'LENGTH') {
      if (sess.kind === 'PLINE') {
        if (sess.segmentMode === 'arc') {
          sess.segmentMode = 'line';
          this.log('cmd', '选项: 直线(L) — 已切换回直线段绘制模式');
          this.refreshActivePrompt();
          this.rebuildAndEmitPreview();
          return;
        }
        if (sess.vertices.length >= 1) {
          sess.awaitingLengthInput = true;
          this.log('cmd', '选项: 长度(L)');
          this.refreshActivePrompt();
          return;
        }
      }
    }

    if (upper === 'E' || upper === 'ELEV') {
      if (sess.kind === 'PLINE') {
        sess.awaitingPlineElevInput = true;
        this.log('cmd', '选项: 标高(E)');
        this.refreshActivePrompt();
        return;
      }
    }

    if (upper === 'U' || upper === 'UNDO') {
      this.undoLastDrawVertex();
      return;
    }

    if (upper === 'C' || upper === 'CLOSE') {
      this.finishDrawSession(true);
      return;
    }

    // 8. 尝试按 AutoCAD 坐标/距离语法解析输入
    const rtc = this.host.getRtcOrigin();
    const lastVert =
      sess.vertices.length > 0 ? sess.vertices[sess.vertices.length - 1] : null;
    const lastPt: [number, number, number] | null = lastVert
      ? [lastVert.x, lastVert.y, lastVert.z]
      : null;
    const fallbackZ =
      sess.kind === 'PLINE' ? sess.plineLocalZ : lastPt ? lastPt[2] : this.host.getFallbackLocalZ();

    const parsed = parseAutoCadCoordInput(trimmed, lastPt, rtc, fallbackZ);
    if (parsed.kind === 'point') {
      this.log('cmd', `输入坐标: ${parsed.description}`);
      await this.commitNextPoint(parsed.localPos, parsed.hasExplicitZ, false);
      return;
    }

    if (parsed.kind === 'distance') {
      if (!lastPt) {
        this.log('warn', '直接距离输入需要先指定至少一个起点');
        return;
      }
      // 计算当前光标方向（已自动结合 F8 正交约束）
      const constrainedCursor = this.resolveConstrainedCursor(this.lastCursorLocal);
      const dx = constrainedCursor[0] - lastPt[0];
      const dy = constrainedCursor[1] - lastPt[1];
      const len2d = Math.hypot(dx, dy);
      const dirX = len2d > 1e-6 ? dx / len2d : sess.lastTangentDir[0];
      const dirY = len2d > 1e-6 ? dy / len2d : sess.lastTangentDir[1];
      const targetPt: [number, number, number] = [
        lastPt[0] + dirX * parsed.distance,
        lastPt[1] + dirY * parsed.distance,
        sess.kind === 'PLINE' ? sess.plineLocalZ : lastPt[2],
      ];
      this.log('cmd', `直接距离: 沿当前光标方向延伸 ${parsed.distance.toFixed(3)} m`);
      await this.commitNextPoint(targetPt, false, false);
      return;
    }

    this.log('warn', parsed.reason);
  }

  async triggerKeyword(key: string): Promise<void> {
    const upper = key.toUpperCase();
    if (upper === 'ENTER') {
      await this.handleEnterOrSpace();
      return;
    }
    if (upper === 'ESC') {
      this.cancelActiveCommand();
      return;
    }
    await this.executeCommandText(upper);
  }

  async handleEnterOrSpace(): Promise<void> {
    if (this.stepSession !== null) {
      await this.submitStepElevation(this.stepSession.suggestedGlobalZ);
      return;
    }
    if (this.drawSession !== null) {
      if (this.drawSession.awaitingLengthInput || this.drawSession.awaitingPlineElevInput) {
        this.drawSession.awaitingLengthInput = false;
        this.drawSession.awaitingPlineElevInput = false;
        this.refreshActivePrompt();
        return;
      }
      this.finishDrawSession(false);
      return;
    }
    // 空闲状态按 Enter / Space：像 AutoCAD 一样自动重复上次命令
    if (this.lastExecutedCommand === 'PLINE') {
      this.startPlineCommand();
    } else if (this.lastExecutedCommand === '3DPOLY') {
      this.start3DPolyCommand();
    }
  }

  // ============================================================================
  // 四、三维视口鼠标实时移动（橡皮筋与对象捕捉）与左/右键点击交互
  // ============================================================================

  handlePointerMove(rawLocalPos: [number, number, number], hitTin: boolean): void {
    this.lastCursorLocal = [...rawLocalPos];
    this.lastCursorHitTin = hitTin;

    if (!this.drawSession || this.stepSession !== null) {
      if (this.currentSnap) {
        this.currentSnap = null;
        this.host.onSnapChanged(null);
      }
      return;
    }

    // 1. 执行对象捕捉 (OSNAP, F3)
    if (this.osnapEnabled) {
      const snapRadius = Math.max(0.25, this.host.getSnapRadiusWorld());
      this.currentSnap = findOsnapTarget(
        rawLocalPos,
        this.entities,
        snapRadius,
        this.drawSession.vertices
      );
    } else {
      this.currentSnap = null;
    }
    this.host.onSnapChanged(this.currentSnap);

    // 2. 刷新 60FPS 橡皮筋动态预览
    this.rebuildAndEmitPreview();
  }

  async handlePointerClick(
    rawLocalPos: [number, number, number],
    hitTin: boolean,
    button: number
  ): Promise<void> {
    if (!this.drawSession) return;

    // 若当前正处于逐节点高程等待状态，忽略画布点击，防止误插点
    if (this.stepSession !== null) {
      this.log('warn', '请先完成当前节点的高程输入（或按 Esc 取消当前节点）');
      return;
    }

    // AutoCAD 规范：右键快捷确认/结束当前绘图命令
    if (button === 2) {
      await this.handleEnterOrSpace();
      return;
    }
    if (button !== 0) return;

    this.lastCursorLocal = [...rawLocalPos];
    this.lastCursorHitTin = hitTin;

    // 应用对象捕捉或正交锁定得到最终点击坐标
    let finalPos: [number, number, number];
    let snappedHasZ = false;
    if (this.osnapEnabled && this.currentSnap) {
      finalPos = [...this.currentSnap.localPos];
      snappedHasZ = true;
    } else {
      finalPos = this.resolveConstrainedCursor(rawLocalPos);
    }

    // PLINE 自动首尾重合检测：若用户直接捕捉点击回起点且已有至少 2 个点，智能提示并闭合
    const sess = this.drawSession;
    if (
      sess.vertices.length >= 2 &&
      Math.hypot(finalPos[0] - sess.vertices[0].x, finalPos[1] - sess.vertices[0].y) < 1e-4
    ) {
      this.finishDrawSession(true);
      return;
    }

    await this.commitNextPoint(finalPos, snappedHasZ, hitTin);
  }

  private resolveConstrainedCursor(
    rawLocal: [number, number, number]
  ): [number, number, number] {
    if (this.osnapEnabled && this.currentSnap) {
      return [...this.currentSnap.localPos];
    }
    if (
      this.orthoEnabled &&
      this.drawSession &&
      this.drawSession.vertices.length > 0 &&
      this.drawSession.segmentMode === 'line'
    ) {
      const last = this.drawSession.vertices[this.drawSession.vertices.length - 1];
      return applyOrthoConstraint2D([last.x, last.y, last.z], rawLocal);
    }
    return [...rawLocal];
  }

  /**
   * 提交下一个控制顶点（自动处理 PLINE 凸度计算、3DPOLY 三种高程采集策略与实时预览更新）
   */
  private async commitNextPoint(
    localPos: [number, number, number],
    hasExplicitZ: boolean,
    hitTin: boolean
  ): Promise<void> {
    const sess = this.drawSession;
    if (!sess) return;

    const rtc = this.host.getRtcOrigin();

    // 过滤与上一顶点平面极近的重复误触点
    if (sess.vertices.length > 0) {
      const prev = sess.vertices[sess.vertices.length - 1];
      const dist2d = Math.hypot(localPos[0] - prev.x, localPos[1] - prev.y);
      const dist3d = Math.hypot(
        localPos[0] - prev.x,
        localPos[1] - prev.y,
        localPos[2] - prev.z
      );
      if ((sess.kind === 'PLINE' && dist2d < 1e-5) || dist3d < 1e-5) {
        this.log('warn', '忽略与上一节点重合的重复点');
        return;
      }
    }

    // ------------------------------------------------------------------------
    // 分支 A：PLINE（二维多段线，整条线共享统一平面高程，支持直线与凸度圆弧）
    // ------------------------------------------------------------------------
    if (sess.kind === 'PLINE') {
      // 若为首点且用户选择三角网模式并命中地形，自动将首点地形高程作为该 PLINE 的初始标高
      if (sess.vertices.length === 0 && this.drawElevationMode === 'tin' && hitTin) {
        sess.plineLocalZ = localPos[2];
      } else if (sess.vertices.length === 0 && hasExplicitZ) {
        sess.plineLocalZ = localPos[2];
      }

      const newVert: CadVertex = {
        x: localPos[0],
        y: localPos[1],
        z: sess.plineLocalZ,
        bulge: 0,
      };

      if (sess.vertices.length > 0) {
        const prev = sess.vertices[sess.vertices.length - 1];
        if (sess.segmentMode === 'arc') {
          const bulge = computeBulgeFromTangentAndEnd(
            [prev.x, prev.y],
            sess.lastTangentDir,
            [newVert.x, newVert.y]
          );
          prev.bulge = bulge;
          sess.lastTangentDir = computeArcExitTangent(prev, newVert, bulge);
        } else {
          prev.bulge = 0;
          const dx = newVert.x - prev.x;
          const dy = newVert.y - prev.y;
          const d = Math.hypot(dx, dy);
          if (d > 1e-8) {
            sess.lastTangentDir = [dx / d, dy / d];
          }
        }
      }

      sess.vertices.push(newVert);
      this.refreshActivePrompt();
      this.rebuildAndEmitPreview();
      return;
    }

    // ------------------------------------------------------------------------
    // 分支 B：3DPOLY（三维多段线，按用户选定的高程采集模式确定每个节点的精确 Z）
    // ------------------------------------------------------------------------
    if (hasExplicitZ) {
      // 用户在命令行输入了显式三维坐标 E,N,H / @dE,dN,dH 或精确捕捉到了已有三维顶点
      this.append3DPolyVertex(localPos[0], localPos[1], localPos[2]);
      return;
    }

    if (this.drawElevationMode === 'uniform') {
      const localZ = this.uniformGlobalZ - rtc[2];
      this.append3DPolyVertex(localPos[0], localPos[1], localZ);
      return;
    }

    if (this.drawElevationMode === 'tin') {
      const sampleSlot = this.resolveSampleSlot();
      let finalLocalZ = localPos[2];
      if (sampleSlot !== null) {
        const q = await this.safeQueryTin(sampleSlot, localPos[0], localPos[1]);
        if (q) {
          finalLocalZ = q.localZ;
        } else if (!hitTin) {
          this.log(
            'warn',
            `节点 #${sess.vertices.length + 1} 位于三角网范围外，已沿用参考高程 H = ${(rtc[2] + finalLocalZ).toFixed(3)} m`
          );
        }
      }
      this.append3DPolyVertex(localPos[0], localPos[1], finalLocalZ);
      return;
    }

    // 分支 B-3：逐节点手动输入高程模式 (manual_step)
    // 先异步查询当前点在三角网上的精确参考高程，随后呼出浮动采集条供用户手输或一键采三角网
    const sampleSlot = this.resolveSampleSlot();
    let sampledGlobalZ: number | null = null;
    if (sampleSlot !== null) {
      const q = await this.safeQueryTin(sampleSlot, localPos[0], localPos[1]);
      if (q) {
        sampledGlobalZ = q.globalZ;
      }
    }
    if (sampledGlobalZ === null && hitTin) {
      sampledGlobalZ = rtc[2] + localPos[2];
    }

    const prevLocalZ =
      sess.vertices.length > 0
        ? sess.vertices[sess.vertices.length - 1].z
        : this.uniformGlobalZ - rtc[2];
    const suggestedGlobalZ =
      sampledGlobalZ !== null ? sampledGlobalZ : rtc[2] + prevLocalZ;

    this.stepSession = {
      source: 'draw_3dpoly',
      localX: localPos[0],
      localY: localPos[1],
      sampledTinGlobalZ: sampledGlobalZ,
      sampledSlot: sampleSlot,
      suggestedGlobalZ,
    };

    const focusLocalZ = suggestedGlobalZ - rtc[2];
    this.host.onFocusVertexChanged([localPos[0], localPos[1], focusLocalZ]);
    this.emitStepElevationPrompt();
    this.refreshActivePrompt();
  }

  private append3DPolyVertex(x: number, y: number, z: number): void {
    const sess = this.drawSession;
    if (!sess) return;

    if (sess.vertices.length > 0) {
      const prev = sess.vertices[sess.vertices.length - 1];
      const dx = x - prev.x;
      const dy = y - prev.y;
      const d = Math.hypot(dx, dy);
      if (d > 1e-8) {
        sess.lastTangentDir = [dx / d, dy / d];
      }
    }

    sess.vertices.push({ x, y, z, bulge: 0 });
    this.refreshActivePrompt();
    this.rebuildAndEmitPreview();
  }

  private undoLastDrawVertex(): void {
    const sess = this.drawSession;
    if (!sess) return;
    if (sess.vertices.length === 0) {
      this.log('warn', '当前尚无可放弃的顶点');
      return;
    }

    sess.vertices.pop();
    if (sess.vertices.length > 0) {
      sess.vertices[sess.vertices.length - 1].bulge = 0;
    }

    // 同步重新推导最新末段切方向，保证放弃后继续画圆弧依然完全光滑
    if (sess.vertices.length >= 2) {
      const pPrev = sess.vertices[sess.vertices.length - 2];
      const pLast = sess.vertices[sess.vertices.length - 1];
      sess.lastTangentDir = computeArcExitTangent(pPrev, pLast, pPrev.bulge ?? 0);
    } else {
      sess.lastTangentDir = [1.0, 0.0];
    }

    this.log('info', `已放弃上一节点（剩余 ${sess.vertices.length} 个顶点）`);
    this.refreshActivePrompt();
    this.rebuildAndEmitPreview();
  }

  private finishDrawSession(closed: boolean): void {
    const sess = this.drawSession;
    if (!sess) return;

    if (closed) {
      const minVertsForClose = sess.kind === 'PLINE' && sess.segmentMode === 'arc' ? 2 : 3;
      if (sess.vertices.length < minVertsForClose) {
        this.log(
          'warn',
          `闭合至少需要 ${minVertsForClose} 个顶点（当前仅 ${sess.vertices.length} 个）`
        );
        return;
      }
      // 若 PLINE 在圆弧模式下执行闭合，自动以切线圆弧闭合回起点
      if (sess.kind === 'PLINE' && sess.segmentMode === 'arc') {
        const last = sess.vertices[sess.vertices.length - 1];
        const first = sess.vertices[0];
        last.bulge = computeBulgeFromTangentAndEnd(
          [last.x, last.y],
          sess.lastTangentDir,
          [first.x, first.y]
        );
      }
    } else if (sess.vertices.length < 2) {
      this.cancelActiveCommand();
      return;
    }

    const seq = this.entitySeq++;
    const colorHex = CAD_ENTITY_COLOR_PALETTE[(seq - 1) % CAD_ENTITY_COLOR_PALETTE.length];
    const entity: CadPolylineEntity = {
      id: `cad_${Date.now()}_${seq}`,
      name:
        sess.kind === 'PLINE'
          ? `PLINE-${seq}${closed ? ' (闭合)' : ''}`
          : `3DPOLY-${seq}${closed ? ' (闭合)' : ''}`,
      kind: sess.kind,
      closed,
      constantLocalZ: sess.plineLocalZ,
      vertices: sess.vertices.map((v) => ({ ...v })),
      colorHex,
      visible: true,
      role: 'general',
      createdAt: Date.now(),
    };

    this.entities.push(entity);
    this.selectedEntityId = entity.id;

    this.drawSession = null;
    this.currentSnap = null;
    this.host.onSnapChanged(null);
    this.emitEmptyPreview();
    this.emitModeFlags();
    this.emitIdlePrompt();
    this.emitEntitiesChanged();

    this.log(
      'info',
      `已创建 ${entity.kind} 实体 [${entity.name}]（${entity.vertices.length} 个顶点，${closed ? '闭合' : '开放'}）`
    );
    frontendLogger.info(
      'CAD',
      () => `创建矢量实体: id=${entity.id}, kind=${entity.kind}, vertices=${entity.vertices.length}, closed=${closed}`
    );
  }

  // ============================================================================
  // 五、逐节点高程交互采集控制（同时支持 3DPOLY 逐点绘制 与 PLINE 转 3DPOLY 向导）
  // ============================================================================

  async submitStepElevation(globalH: number): Promise<void> {
    if (!this.stepSession || !Number.isFinite(globalH)) return;
    const rtc = this.host.getRtcOrigin();
    const localZ = globalH - rtc[2];

    if (this.stepSession.source === 'draw_3dpoly') {
      const { localX, localY } = this.stepSession;
      this.stepSession = null;
      this.host.onFocusVertexChanged(null);
      this.host.onStepElevationPrompt(null);
      this.log(
        'info',
        `3DPOLY 节点高程已确认: H = ${globalH.toFixed(3)} m`
      );
      this.append3DPolyVertex(localX, localY, localZ);
      return;
    }

    // 分支：PLINE 转 3DPOLY 逐节点采集
    const conv = this.stepSession;
    conv.assignedLocalZ[conv.currentIndex] = localZ;
    this.log(
      'info',
      `[${conv.sourceEntityName}] 节点 #${conv.currentIndex + 1}/${conv.xyPoints.length} 高程已设为 H = ${globalH.toFixed(3)} m`
    );

    if (conv.currentIndex + 1 < conv.xyPoints.length) {
      conv.currentIndex += 1;
      await this.prepareConvertStepNode(conv);
    } else {
      this.finalizeConvertStepSession(conv);
    }
  }

  /**
   * 便捷从指定（或默认）三角网采集当前焦点的精确高程并刷新提示条
   */
  async sampleStepElevationFromTin(overrideSlot?: SlotId | null): Promise<number | null> {
    if (!this.stepSession) return null;

    const targetSlot =
      typeof overrideSlot !== 'undefined'
        ? overrideSlot
        : this.stepSession.source === 'convert_pline'
          ? (this.stepSession.tinSlot ?? this.resolveSampleSlot())
          : (this.stepSession.sampledSlot ?? this.resolveSampleSlot());

    if (targetSlot === null) {
      this.log('warn', '当前工程尚未加载可用三角网期数，无法从三角网采集高程');
      return null;
    }

    const localX =
      this.stepSession.source === 'draw_3dpoly'
        ? this.stepSession.localX
        : this.stepSession.xyPoints[this.stepSession.currentIndex][0];
    const localY =
      this.stepSession.source === 'draw_3dpoly'
        ? this.stepSession.localY
        : this.stepSession.xyPoints[this.stepSession.currentIndex][1];

    const res = await this.safeQueryTin(targetSlot, localX, localY);
    if (!res) {
      this.log('warn', '当前节点平面位置位于所选三角网覆盖范围之外，无法采样高程');
      return null;
    }

    if (this.stepSession.source === 'draw_3dpoly') {
      this.stepSession.sampledSlot = targetSlot;
      this.stepSession.sampledTinGlobalZ = res.globalZ;
      this.stepSession.suggestedGlobalZ = res.globalZ;
    } else {
      this.stepSession.tinSlot = targetSlot;
      this.stepSession.sampledTinGlobalZ = res.globalZ;
      this.stepSession.suggestedGlobalZ = res.globalZ;
    }

    this.host.onFocusVertexChanged([localX, localY, res.localZ]);
    this.emitStepElevationPrompt();
    this.log('info', `已从三角网采集当前节点高程: H = ${res.globalZ.toFixed(3)} m`);
    return res.globalZ;
  }

  /**
   * 逐节点转换向导：回退至上一节点重新指定高程
   */
  async stepElevationGoPrevious(): Promise<void> {
    if (!this.stepSession) return;
    if (this.stepSession.source === 'draw_3dpoly') {
      this.cancelStepElevation();
      return;
    }
    if (this.stepSession.currentIndex <= 0) {
      this.log('warn', '当前已经是第 1 个节点');
      return;
    }
    this.stepSession.currentIndex -= 1;
    await this.prepareConvertStepNode(this.stepSession);
  }

  /**
   * 逐节点转换向导：一键将当前及所有剩余节点全部从三角网自动采集高程并完成转换
   */
  async stepElevationFillRemainingFromTin(overrideSlot?: SlotId | null): Promise<void> {
    if (!this.stepSession || this.stepSession.source !== 'convert_pline') return;
    const conv = this.stepSession;
    const slot =
      typeof overrideSlot !== 'undefined' && overrideSlot !== null
        ? overrideSlot
        : (conv.tinSlot ?? this.resolveSampleSlot());

    if (slot === null) {
      this.log('warn', '没有可用的三角网期数，无法批量采样剩余节点');
      return;
    }

    const rtc = this.host.getRtcOrigin();
    let lastValidZ =
      conv.currentIndex > 0 && conv.assignedLocalZ[conv.currentIndex - 1] !== null
        ? (conv.assignedLocalZ[conv.currentIndex - 1] as number)
        : this.uniformGlobalZ - rtc[2];
    let missed = 0;

    for (let i = conv.currentIndex; i < conv.xyPoints.length; ++i) {
      const [lx, ly] = conv.xyPoints[i];
      const q = await this.safeQueryTin(slot, lx, ly);
      if (q) {
        conv.assignedLocalZ[i] = q.localZ;
        lastValidZ = q.localZ;
      } else {
        conv.assignedLocalZ[i] = lastValidZ;
        ++missed;
      }
    }

    if (missed > 0) {
      this.log('warn', `批量采样完成，其中 ${missed} 个越界节点已平滑沿用邻近节点高程`);
    }
    this.finalizeConvertStepSession(conv);
  }

  cancelStepElevation(): void {
    if (!this.stepSession) return;
    const wasDraw = this.stepSession.source === 'draw_3dpoly';
    this.stepSession = null;
    this.host.onFocusVertexChanged(null);
    this.host.onStepElevationPrompt(null);
    if (wasDraw) {
      this.log('warn', '已取消当前待定节点的高程输入，可继续点击下一个点');
      this.refreshActivePrompt();
    } else {
      this.log('warn', '已取消 PLINE 逐节点转 3DPOLY 向导');
      this.emitIdlePrompt();
    }
  }

  // ============================================================================
  // 六、PLINE 二维多段线转换为 3DPOLY 三维多段线（支持全部三种高程采集方式）
  // ============================================================================

  async convertPlineTo3DPoly(
    entityId: string,
    options: CadConvertTo3DOptions
  ): Promise<CadPolylineEntity | null> {
    const src = this.entities.find((e) => e.id === entityId);
    if (!src) {
      this.log('error', '未找到待转换的 PLINE 实体');
      return null;
    }
    if (src.vertices.length < 2) {
      this.log('warn', '多段线顶点数不足 2 个，无法转换');
      return null;
    }

    // 先取消可能进行中的其它绘制或向导任务
    this.cancelActiveCommand(true);

    // 1. 将 PLINE 中的圆弧段精确离散为平滑三维点列（不重复闭合尾点）
    let pts = tessellateEntityToPoints(src, Math.max(0.1, options.arcTessellateStepM), false);
    if (pts.length < 2) {
      this.log('error', '多段线离散失败，无法生成有效三维节点');
      return null;
    }

    // 2. 若选择从三角网采集且配置了地形加密步长，先沿长边自动插点贴合地形起伏
    if (options.elevationMode === 'tin' && options.terrainDensifyStepM > 0.05) {
      pts = densifyPointsForTerrain(pts, src.closed, options.terrainDensifyStepM);
    }

    const rtc = this.host.getRtcOrigin();

    // 模式 1：指定统一高程转换
    if (options.elevationMode === 'uniform') {
      const localZ = options.uniformGlobalZ - rtc[2];
      const verts: CadVertex[] = pts.map((p) => ({
        x: p[0],
        y: p[1],
        z: localZ,
        bulge: 0,
      }));
      return this.commitConverted3DPoly(
        src,
        verts,
        options.keepOriginal,
        `统一高程 H=${options.uniformGlobalZ.toFixed(2)}m`
      );
    }

    // 模式 2：从指定三角网自动采集高程转换
    if (options.elevationMode === 'tin') {
      const sampleSlot = options.tinSlot ?? this.resolveSampleSlot();
      if (sampleSlot === null) {
        this.log('error', '尚未导入可用三角网期数，无法从三角网采集高程');
        return null;
      }

      const sampledLocalZs: Array<number | null> = new Array(pts.length).fill(null);
      let hitCount = 0;
      let sumZ = 0;

      // 分批并发查询内核高程，兼顾上千加密节点的极速响应与稳定性
      const batchSize = 32;
      for (let i = 0; i < pts.length; i += batchSize) {
        const end = Math.min(pts.length, i + batchSize);
        const batchPromises: Array<Promise<void>> = [];
        for (let k = i; k < end; ++k) {
          const [lx, ly] = pts[k];
          batchPromises.push(
            this.safeQueryTin(sampleSlot, lx, ly).then((res) => {
              if (res) {
                sampledLocalZs[k] = res.localZ;
                sumZ += res.localZ;
                ++hitCount;
              }
            })
          );
        }
        await Promise.all(batchPromises);
      }

      if (hitCount === 0) {
        this.log('error', '该多段线全部节点均位于所选三角网覆盖范围之外，无法采样高程');
        return null;
      }

      // 对少量越界边缘点采用线性插值或邻近有效高程平滑填充，保证 3DPOLY 连续无突跳
      const avgLocalZ = sumZ / hitCount;
      let lastKnownZ = avgLocalZ;
      for (let i = 0; i < sampledLocalZs.length; ++i) {
        if (sampledLocalZs[i] !== null) {
          lastKnownZ = sampledLocalZs[i] as number;
        } else {
          sampledLocalZs[i] = lastKnownZ;
        }
      }

      const verts: CadVertex[] = pts.map((p, idx) => ({
        x: p[0],
        y: p[1],
        z: sampledLocalZs[idx] as number,
        bulge: 0,
      }));

      const missed = pts.length - hitCount;
      const note =
        missed > 0
          ? `三角网采集 (${hitCount}/${pts.length} 点命中，${missed} 个越界点平滑过渡)`
          : `三角网精确采集 (${pts.length} 节点全部贴合地形)`;
      return this.commitConverted3DPoly(src, verts, options.keepOriginal, note);
    }

    // 模式 3：逐节点手动输入（并支持单点便捷采集三角网高程）交互向导
    const convSession: PendingConvertStepState = {
      source: 'convert_pline',
      sourceEntityId: src.id,
      sourceEntityName: src.name,
      closed: src.closed,
      keepOriginal: options.keepOriginal,
      colorHex: src.colorHex,
      role: src.role,
      xyPoints: pts.map((p) => [p[0], p[1]]),
      assignedLocalZ: new Array(pts.length).fill(null),
      currentIndex: 0,
      tinSlot: options.tinSlot ?? this.resolveSampleSlot(),
      sampledTinGlobalZ: null,
      suggestedGlobalZ: rtc[2] + src.constantLocalZ,
    };

    this.stepSession = convSession;
    this.log(
      'cmd',
      `启动逐节点高程转换向导: [${src.name}] 共 ${pts.length} 个节点（可手动输入或按 T 采集三角网高程）`
    );
    await this.prepareConvertStepNode(convSession);
    return null;
  }

  private async prepareConvertStepNode(conv: PendingConvertStepState): Promise<void> {
    const rtc = this.host.getRtcOrigin();
    const [lx, ly] = conv.xyPoints[conv.currentIndex];
    let sampledGlobalZ: number | null = null;

    if (conv.tinSlot !== null) {
      const q = await this.safeQueryTin(conv.tinSlot, lx, ly);
      if (q) {
        sampledGlobalZ = q.globalZ;
      }
    }

    conv.sampledTinGlobalZ = sampledGlobalZ;

    // 推荐默认值优先级：当前节点已有赋值 -> 三角网采样高程 -> 上一节点高程 -> 原 PLINE 标高
    const existingLocalZ = conv.assignedLocalZ[conv.currentIndex];
    if (existingLocalZ !== null) {
      conv.suggestedGlobalZ = rtc[2] + existingLocalZ;
    } else if (sampledGlobalZ !== null) {
      conv.suggestedGlobalZ = sampledGlobalZ;
    } else if (
      conv.currentIndex > 0 &&
      conv.assignedLocalZ[conv.currentIndex - 1] !== null
    ) {
      conv.suggestedGlobalZ = rtc[2] + (conv.assignedLocalZ[conv.currentIndex - 1] as number);
    } else {
      conv.suggestedGlobalZ = this.uniformGlobalZ;
    }

    const focusLocalZ = conv.suggestedGlobalZ - rtc[2];
    this.host.onFocusVertexChanged([lx, ly, focusLocalZ]);
    this.emitStepElevationPrompt();
    this.refreshActivePrompt();
  }

  private finalizeConvertStepSession(conv: PendingConvertStepState): void {
    const src = this.entities.find((e) => e.id === conv.sourceEntityId);
    const rtc = this.host.getRtcOrigin();
    const fallbackZ = this.uniformGlobalZ - rtc[2];

    const verts: CadVertex[] = conv.xyPoints.map(([lx, ly], idx) => ({
      x: lx,
      y: ly,
      z: conv.assignedLocalZ[idx] !== null ? (conv.assignedLocalZ[idx] as number) : fallbackZ,
      bulge: 0,
    }));

    this.stepSession = null;
    this.host.onFocusVertexChanged(null);
    this.host.onStepElevationPrompt(null);

    if (src) {
      this.commitConverted3DPoly(src, verts, conv.keepOriginal, `逐节点高程采集 (${verts.length} 节点)`);
    }
    this.emitIdlePrompt();
  }

  private commitConverted3DPoly(
    src: CadPolylineEntity,
    verts: CadVertex[],
    keepOriginal: boolean,
    modeSummary: string
  ): CadPolylineEntity {
    const seq = this.entitySeq++;
    const baseName = src.name.replace(/^PLINE/i, '3DPOLY');
    const newName = keepOriginal ? `${baseName}_3D` : baseName;

    const converted: CadPolylineEntity = {
      id: keepOriginal ? `cad_${Date.now()}_${seq}` : src.id,
      name: newName,
      kind: '3DPOLY',
      closed: src.closed,
      constantLocalZ: verts[0]?.z ?? 0,
      vertices: verts,
      colorHex: keepOriginal
        ? CAD_ENTITY_COLOR_PALETTE[(seq - 1) % CAD_ENTITY_COLOR_PALETTE.length]
        : src.colorHex,
      visible: true,
      role: src.role,
      createdAt: Date.now(),
    };

    if (keepOriginal) {
      this.entities.push(converted);
    } else {
      const idx = this.entities.findIndex((e) => e.id === src.id);
      if (idx >= 0) {
        this.entities[idx] = converted;
      } else {
        this.entities.push(converted);
      }
    }

    this.selectedEntityId = converted.id;
    this.emitEntitiesChanged();
    this.log(
      'info',
      `PLINE [${src.name}] 已成功转换为 3DPOLY [${converted.name}]（${modeSummary}）`
    );
    return converted;
  }

  // ============================================================================
  // 七、持久化矢量实体管理与离散导出
  // ============================================================================

  getEntities(): readonly CadPolylineEntity[] {
    return this.entities;
  }

  getSelectedEntityId(): string | null {
    return this.selectedEntityId;
  }

  getSelectedEntity(): CadPolylineEntity | null {
    if (!this.selectedEntityId) return null;
    return this.entities.find((e) => e.id === this.selectedEntityId) ?? null;
  }

  getEntityById(id: string): CadPolylineEntity | undefined {
    return this.entities.find((e) => e.id === id);
  }

  selectEntity(id: string | null): void {
    this.selectedEntityId = id;
    this.emitEntitiesChanged();
  }

  renameEntity(id: string, newName: string): void {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent || newName.trim().length === 0) return;
    ent.name = newName.trim();
    this.emitEntitiesChanged();
  }

  setEntityVisible(id: string, visible: boolean): void {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent) return;
    ent.visible = visible;
    this.emitEntitiesChanged();
  }

  setEntityRole(id: string, role: CadEntityRole): void {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent) return;
    ent.role = role;
    this.emitEntitiesChanged();
  }

  deleteEntity(id: string): void {
    const idx = this.entities.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const [removed] = this.entities.splice(idx, 1);
    if (this.selectedEntityId === id) {
      this.selectedEntityId = this.entities.length > 0 ? this.entities[0].id : null;
    }
    this.emitEntitiesChanged();
    this.log('info', `已删除矢量实体 [${removed.name}]`);
  }

  clearAllEntities(): void {
    this.cancelActiveCommand(true);
    this.entities.length = 0;
    this.selectedEntityId = null;
    this.emitEntitiesChanged();
    this.log('info', '已清空全部 CAD 矢量多段线实体');
  }

  getTessellatedEntityPoints(id: string, arcStepM = 1.0): Array<[number, number, number]> {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent) return [];
    return tessellateEntityToPoints(ent, arcStepM, false);
  }

  // ============================================================================
  // 八、内部预览构建、提示刷新与安全采样辅助函数
  // ============================================================================

  private resolveSampleSlot(): SlotId | null {
    return this.tinSampleSlot !== null ? this.tinSampleSlot : this.host.getActiveTinSlot();
  }

  private async safeQueryTin(
    slot: SlotId,
    localX: number,
    localY: number
  ): Promise<ElevationQueryResult | null> {
    try {
      return await this.host.queryTinElevation(slot, localX, localY);
    } catch {
      return null;
    }
  }

  private emitStepElevationPrompt(): void {
    if (!this.stepSession) {
      this.host.onStepElevationPrompt(null);
      return;
    }
    const rtc = this.host.getRtcOrigin();
    if (this.stepSession.source === 'draw_3dpoly') {
      const idx = this.drawSession ? this.drawSession.vertices.length : 0;
      this.host.onStepElevationPrompt({
        source: 'draw_3dpoly',
        vertexIndex: idx,
        totalVertices: null,
        localX: this.stepSession.localX,
        localY: this.stepSession.localY,
        geodeticE: rtc[0] + this.stepSession.localX,
        geodeticN: rtc[1] + this.stepSession.localY,
        sampledTinGlobalZ: this.stepSession.sampledTinGlobalZ,
        sampledSlot: this.stepSession.sampledSlot,
        suggestedGlobalZ: this.stepSession.suggestedGlobalZ,
        title: `3DPOLY 第 ${idx + 1} 节点高程采集`,
      });
    } else {
      const [lx, ly] = this.stepSession.xyPoints[this.stepSession.currentIndex];
      this.host.onStepElevationPrompt({
        source: 'convert_pline',
        vertexIndex: this.stepSession.currentIndex,
        totalVertices: this.stepSession.xyPoints.length,
        localX: lx,
        localY: ly,
        geodeticE: rtc[0] + lx,
        geodeticN: rtc[1] + ly,
        sampledTinGlobalZ: this.stepSession.sampledTinGlobalZ,
        sampledSlot: this.stepSession.tinSlot,
        suggestedGlobalZ: this.stepSession.suggestedGlobalZ,
        title: `PLINE 转 3DPOLY · ${this.stepSession.sourceEntityName}`,
      });
    }
  }

  private rebuildAndEmitPreview(): void {
    const sess = this.drawSession;
    if (!sess) {
      this.emitEmptyPreview();
      return;
    }

    const rtc = this.host.getRtcOrigin();
    const cursorPos = this.resolveConstrainedCursor(this.lastCursorLocal);
    const previewZ =
      sess.kind === 'PLINE'
        ? sess.plineLocalZ
        : this.drawElevationMode === 'uniform'
          ? this.uniformGlobalZ - rtc[2]
          : cursorPos[2];
    const effectiveCursor: [number, number, number] = [cursorPos[0], cursorPos[1], previewZ];

    // 1. 构建已确认部分的连续点列
    const tempEntity: CadPolylineEntity = {
      id: '__preview__',
      name: '',
      kind: sess.kind,
      closed: false,
      constantLocalZ: sess.plineLocalZ,
      vertices: sess.vertices,
      colorHex: '#38bdf8',
      visible: true,
      role: 'general',
      createdAt: 0,
    };
    const committedPoints = tessellateEntityToPoints(tempEntity, 0.8, false);
    const vertexMarkers: Array<[number, number, number]> = sess.vertices.map((v) => [
      v.x,
      v.y,
      sess.kind === 'PLINE' ? sess.plineLocalZ : v.z,
    ]);

    // 2. 构建当前活动橡皮筋（直线段或光滑相切圆弧）
    let previewSegmentPoints: Array<[number, number, number]> = [];
    let closeHintSegment: Array<[number, number, number]> = [];
    let hudText = '';

    if (sess.vertices.length > 0) {
      const last = sess.vertices[sess.vertices.length - 1];
      const lastZ = sess.kind === 'PLINE' ? sess.plineLocalZ : last.z;
      const dx = effectiveCursor[0] - last.x;
      const dy = effectiveCursor[1] - last.y;
      const dz = effectiveCursor[2] - lastZ;
      const dist2d = Math.hypot(dx, dy);
      const dist3d = Math.hypot(dx, dy, dz);
      const deg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;

      if (sess.kind === 'PLINE' && sess.segmentMode === 'arc' && dist2d > 1e-4) {
        const bulge = computeBulgeFromTangentAndEnd(
          [last.x, last.y],
          sess.lastTangentDir,
          [effectiveCursor[0], effectiveCursor[1]]
        );
        previewSegmentPoints = tessellateBulgeArc(
          { x: last.x, y: last.y, z: lastZ },
          { x: effectiveCursor[0], y: effectiveCursor[1], z: lastZ },
          bulge,
          0.6
        );
        const angleDeg = Math.abs((4.0 * Math.atan(bulge) * 180) / Math.PI);
        hudText = `圆弧弦长 ${dist2d.toFixed(2)}m | 弧角 ${angleDeg.toFixed(1)}° | H=${(rtc[2] + lastZ).toFixed(2)}m`;
      } else {
        previewSegmentPoints = [
          [last.x, last.y, lastZ],
          [effectiveCursor[0], effectiveCursor[1], effectiveCursor[2]],
        ];
        hudText =
          sess.kind === '3DPOLY'
            ? `平距 ${dist2d.toFixed(2)}m | 斜距 ${dist3d.toFixed(2)}m | ∠${deg.toFixed(1)}° | ΔH=${dz >= 0 ? '+' : ''}${dz.toFixed(2)}m`
            : `长度 ${dist2d.toFixed(2)}m | ∠${deg.toFixed(1)}° | 标高 H=${(rtc[2] + lastZ).toFixed(2)}m`;
      }

      if (sess.vertices.length >= 2) {
        const first = sess.vertices[0];
        const firstZ = sess.kind === 'PLINE' ? sess.plineLocalZ : first.z;
        closeHintSegment = [
          [effectiveCursor[0], effectiveCursor[1], effectiveCursor[2]],
          [first.x, first.y, firstZ],
        ];
      }
    } else {
      const geodE = rtc[0] + effectiveCursor[0];
      const geodN = rtc[1] + effectiveCursor[1];
      const geodH = rtc[2] + effectiveCursor[2];
      hudText = `${sess.kind} 起点 | E=${geodE.toFixed(2)}, N=${geodN.toFixed(2)}, H=${geodH.toFixed(2)}m${this.lastCursorHitTin ? ' (贴合TIN)' : ''}`;
    }

    if (this.currentSnap) {
      hudText = `[捕捉:${this.currentSnap.label}] ` + hudText;
    } else if (this.orthoEnabled && sess.vertices.length > 0 && sess.segmentMode === 'line') {
      hudText = '[正交] ' + hudText;
    }

    this.host.onPreviewChanged({
      active: true,
      kind: sess.kind,
      committedPoints,
      previewSegmentPoints,
      closeHintSegment,
      vertexMarkers,
      cursorHudText: hudText,
    });
  }

  private emitEmptyPreview(): void {
    this.host.onPreviewChanged({
      active: false,
      kind: 'PLINE',
      committedPoints: [],
      previewSegmentPoints: [],
      closeHintSegment: [],
      vertexMarkers: [],
      cursorHudText: '',
    });
  }

  private emitIdlePrompt(): void {
    const keywords: CadCommandKeyword[] = [
      { key: 'PLINE', label: 'PLINE (PL)', hint: '绘制 AutoCAD 二维多段线（支持直线/圆弧与闭合）' },
      { key: '3DPOLY', label: '3DPOLY (3P)', hint: '绘制三维空间多段线（支持三角网/统一/逐点高程）' },
    ];
    this.host.onPromptChanged(
      '命令: 键入 PLINE (PL) 或 3DPOLY (3P) 开始绘图（空闲按回车/空格重复上一次命令）',
      keywords,
      null
    );
  }

  private refreshActivePrompt(): void {
    if (this.stepSession) {
      const tinTip =
        this.stepSession.sampledTinGlobalZ !== null
          ? `三角网参考 H=${this.stepSession.sampledTinGlobalZ.toFixed(3)}m`
          : '该点在三角网外';
      const keywords: CadCommandKeyword[] = [
        { key: 'T', label: '采三角网高程(T)', hint: '从当前选定三角网采集此节点高程' },
        { key: 'ENTER', label: '确认默认(Enter)', hint: '采用当前默认/输入框高程' },
        { key: 'ESC', label: '取消(Esc)', hint: '取消当前节点高程采集' },
      ];
      this.host.onPromptChanged(
        `[逐节点高程] 请输入大地高程 H (${tinTip}) 或按 T 采集三角网高程:`,
        keywords,
        this.stepSession.source === 'convert_pline' ? 'TO3DPOLY' : '3DPOLY'
      );
      return;
    }

    const sess = this.drawSession;
    if (!sess) {
      this.emitIdlePrompt();
      return;
    }

    if (sess.kind === 'PLINE') {
      if (sess.awaitingPlineElevInput) {
        this.host.onPromptChanged(
          'PLINE 指定新的统一平面大地标高 H (米):',
          [{ key: 'ESC', label: '返回', hint: '取消标高修改' }],
          'PLINE'
        );
        return;
      }
      if (sess.awaitingLengthInput) {
        this.host.onPromptChanged(
          'PLINE 指定直线延伸长度 (米):',
          [{ key: 'ESC', label: '返回', hint: '返回正常选点' }],
          'PLINE'
        );
        return;
      }
      if (sess.vertices.length === 0) {
        this.host.onPromptChanged(
          'PLINE 指定起点 (或输入 E,N 坐标 / 标高 E):',
          [
            { key: 'E', label: '标高(E)', hint: '设置二维多段线的统一大地高程' },
            { key: 'ESC', label: '取消(Esc)', hint: '中止 PLINE 命令' },
          ],
          'PLINE'
        );
        return;
      }
      if (sess.segmentMode === 'arc') {
        const keywords: CadCommandKeyword[] = [
          { key: 'L', label: '直线(L)', hint: '切换回直线段绘制模式' },
          { key: 'C', label: '闭合(C)', hint: '闭合回起点并完成绘制' },
          { key: 'U', label: '放弃(U)', hint: '撤销上一个顶点' },
          { key: 'ENTER', label: '完成(Enter)', hint: '结束当前 PLINE 绘制' },
          { key: 'ESC', label: '取消(Esc)', hint: '放弃整条多段线' },
        ];
        this.host.onPromptChanged(
          'PLINE [圆弧] 指定圆弧端点 或 [直线(L)/闭合(C)/放弃(U)] <完成>:',
          keywords,
          'PLINE'
        );
        return;
      }

      const keywords: CadCommandKeyword[] = [
        { key: 'A', label: '圆弧(A)', hint: '切换为光滑相切圆弧段绘制' },
        { key: 'L', label: '长度(L)', hint: '沿上一段方向精确延伸指定长度' },
        { key: 'C', label: '闭合(C)', hint: '闭合回起点并完成绘制' },
        { key: 'U', label: '放弃(U)', hint: '撤销上一个顶点' },
        { key: 'E', label: '标高(E)', hint: '修改本条 PLINE 统一标高' },
        { key: 'ENTER', label: '完成(Enter)', hint: '结束当前 PLINE 绘制' },
        { key: 'ESC', label: '取消(Esc)', hint: '放弃整条多段线' },
      ];
      this.host.onPromptChanged(
        'PLINE 指定下一点 或 [圆弧(A)/长度(L)/闭合(C)/放弃(U)/标高(E)] <完成>:',
        keywords,
        'PLINE'
      );
      return;
    }

    // 3DPOLY 命令行提示
    if (sess.vertices.length === 0) {
      this.host.onPromptChanged(
        '3DPOLY 指定三维多段线起点 (支持鼠标点击或输入 E,N,H / E,N):',
        [{ key: 'ESC', label: '取消(Esc)', hint: '中止 3DPOLY 命令' }],
        '3DPOLY'
      );
      return;
    }

    const keywords: CadCommandKeyword[] = [
      { key: 'C', label: '闭合(C)', hint: '连接回起点形成闭合三维多段线' },
      { key: 'U', label: '放弃(U)', hint: '撤销上一个三维顶点' },
      { key: 'ENTER', label: '完成(Enter)', hint: '结束当前 3DPOLY 绘制' },
      { key: 'ESC', label: '取消(Esc)', hint: '放弃整条三维多段线' },
    ];
    this.host.onPromptChanged(
      '3DPOLY 指定直线端点 或 [闭合(C)/放弃(U)] (支持 @dE,dN,dH / @距离<角度 / 直接距离) <完成>:',
      keywords,
      '3DPOLY'
    );
  }

  private emitEntitiesChanged(): void {
    this.host.onEntitiesChanged(this.entities, this.selectedEntityId);
  }

  private emitModeFlags(): void {
    this.host.onModeFlagsChanged({
      ortho: this.orthoEnabled,
      osnap: this.osnapEnabled,
      drawingActive: this.drawSession !== null,
    });
  }

  private log(type: CadCommandLogEntry['type'], text: string): void {
    this.host.onLog({
      timestamp: formatShortTime(),
      type,
      text,
    });
  }
}

