/**
 * @file cad_command_engine.ts
 * @brief 企业级 AutoCAD 全兼容命令状态机（SELECT / ERASE / OOPS / POINT / PLINE / 3DPOLY）(v3.0.0)
 *
 * 本次第一阶段工程化升级要点：
 *   1. 【`.geoproj` 工程无损序列化与还原支持】：
 *      - 新增 `exportEntitiesSnapshot()`：深拷贝导出全部持久化高程点、PLINE 与 3DPOLY；
 *      - 新增 `replaceAllEntities(entities)`：打开 `.geoproj` 工程时一键无损还原全部矢量对象、
 *        自动续接实体自增序号 `entitySeq`，并清空陈旧选择集与绘制会话，杜绝跨工程状态串扰。
 *   2. 【右侧上下文属性面板逐节点表内精准编辑】：
 *      - 新增 `updateEntityVertexLocal(entityId, vertexIndex, x, y, z)` 与
 *        `updateEntityVertexLocalZ(entityId, vertexIndex, z)`：
 *          * 修改 `PLINE` 任意节点高程时自动同步整条二维多段线的统一平面标高 `constantLocalZ`；
 *          * 修改 `POINT` 高程点高程时自动同步更新标准默认命名中的 `H=...` 标注值；
 *          * 修改 `3DPOLY` 节点坐标或高程时仅更新指定节点，实时刷新三维视口几何与长度/面积指标。
 *   3. 【严格单一字面量判别联合类型 + 无构造期重入副作用】：
 *      - 构造函数保持纯净无回调，由宿主完成成员变量赋值与事件监听绑定后调用 `initialize()`。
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
  CadScreenProjector,
  CadScreenRect,
  CadSelectionBoxMode,
  CadSelectionSet,
  CadSelectionSummary,
  CadSnapResult,
  CadStepElevationRequest,
  CadVertex,
  applyOrthoConstraint2D,
  cloneSelectionSet,
  computeArcExitTangent,
  computeBulgeFromTangentAndEnd,
  createEmptySelectionSet,
  densifyPointsForTerrain,
  findOsnapTarget,
  hitTestCadEntitiesOnScreen,
  parseAutoCadCoordInput,
  summarizeSelectionSet,
  tessellateBulgeArc,
  tessellateEntityToPoints,
  testCadEntityInScreenRect,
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
  selectTinTrianglesInScreenRect: (
    slot: SlotId,
    rect: CadScreenRect
  ) => Promise<number[]>;
  pickTinTriangleAtScreen: (
    slot: SlotId,
    screenX: number,
    screenY: number
  ) => Promise<number | null>;
  eraseTinTargets: (
    trianglesBySlot: Map<SlotId, number[]>,
    wholeTinSlots: SlotId[]
  ) => Promise<{ deletedTriangles: number; clearedTins: number }>;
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
    selectedId: string | null,
    isMutation: boolean
  ) => void;
  onSelectionChanged: (
    selection: CadSelectionSet,
    summary: CadSelectionSummary
  ) => void;
  onStepElevationPrompt: (req: CadStepElevationRequest | null) => void;
  onFocusVertexChanged: (localPos: [number, number, number] | null) => void;
  onModeFlagsChanged: (flags: {
    ortho: boolean;
    osnap: boolean;
    drawingActive: boolean;
    selectionCommandActive: boolean;
    forcedBoxMode: CadSelectionBoxMode | null;
  }) => void;
}

interface ActiveDrawSession {
  kind: CadEntityKind;
  vertices: CadVertex[];
  segmentMode: 'line' | 'arc';
  awaitingLengthInput: boolean;
  awaitingPlineElevInput: boolean;
  plineLocalZ: number;
  lastTangentDir: [number, number];
}

interface ActiveSelectSession {
  purpose: 'SELECT' | 'ERASE';
  subMode: 'add' | 'remove';
  forcedBoxMode: CadSelectionBoxMode | null;
  stepHistory: CadSelectionSet[];
}

interface PendingDraw3DPolyStepState {
  source: 'draw_3dpoly';
  localX: number;
  localY: number;
  sampledTinGlobalZ: number | null;
  sampledSlot: SlotId | null;
  suggestedGlobalZ: number;
}

interface PendingDrawPointStepState {
  source: 'draw_point';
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
  xyPoints: Array<[number, number]>;
  assignedLocalZ: Array<number | null>;
  currentIndex: number;
  tinSlot: SlotId | null;
  sampledTinGlobalZ: number | null;
  suggestedGlobalZ: number;
}

type StepElevationSession =
  | PendingDraw3DPolyStepState
  | PendingDrawPointStepState
  | PendingConvertStepState;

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
  private readonly deletedEntitiesUndoStack: CadPolylineEntity[][] = [];
  private selectedEntityId: string | null = null;
  private entitySeq = 1;

  private selectionSet: CadSelectionSet = createEmptySelectionSet();
  private previousSelectionSet: CadSelectionSet = createEmptySelectionSet();

  private orthoEnabled = false;
  private osnapEnabled = true;
  private lastExecutedCommand: 'POINT' | 'PLINE' | '3DPOLY' | 'SELECT' | 'ERASE' | null = null;

  private drawElevationMode: CadElevationMode = 'tin';
  private uniformGlobalZ = 100.0;
  private tinSampleSlot: SlotId | null = null;

  private drawSession: ActiveDrawSession | null = null;
  private selectSession: ActiveSelectSession | null = null;
  private stepSession: StepElevationSession | null = null;

  private lastCursorLocal: [number, number, number] = [0, 0, 0];
  private lastCursorHitTin = false;
  private currentSnap: CadSnapResult | null = null;
  private initialized = false;

  constructor(host: CadEngineHostCallbacks) {
    this.host = host;
  }

  public initialize(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.emitIdlePrompt();
    this.emitModeFlags();
    this.emitSelectionChanged();
  }

  // ============================================================================
  // 一、状态查询、全局绘图参数配置与 `.geoproj` 工程快照序列化
  // ============================================================================

  isDrawingActive(): boolean {
    return this.drawSession !== null;
  }

  isSelectionCommandActive(): boolean {
    return this.selectSession !== null;
  }

  isStepElevationActive(): boolean {
    return this.stepSession !== null;
  }

  getForcedBoxMode(): CadSelectionBoxMode | null {
    return this.selectSession ? this.selectSession.forcedBoxMode : null;
  }

  getSelectionSet(): CadSelectionSet {
    return this.selectionSet;
  }

  getSelectionSummary(): CadSelectionSummary {
    return summarizeSelectionSet(this.selectionSet, this.entities);
  }

  isOrthoEnabled(): boolean {
    return this.orthoEnabled;
  }

  isOsnapEnabled(): boolean {
    return this.osnapEnabled;
  }

  /**
   * 深拷贝导出当前工程全部持久化 CAD 实体快照（供 `.geoproj` 工程文件保存使用）
   */
  exportEntitiesSnapshot(): CadPolylineEntity[] {
    return this.entities.map((e) => ({
      ...e,
      vertices: e.vertices.map((v) => ({ ...v })),
    }));
  }

  /**
   * 从 `.geoproj` 工程文件无损恢复全部 CAD 矢量实体（自动清空旧态并续接自增编号）
   */
  replaceAllEntities(newEntities: readonly CadPolylineEntity[]): void {
    this.cancelActiveCommand(true);
    this.entities.length = 0;
    this.deletedEntitiesUndoStack.length = 0;
    this.selectionSet = createEmptySelectionSet();
    this.previousSelectionSet = createEmptySelectionSet();

    for (const ent of newEntities) {
      this.entities.push({
        ...ent,
        vertices: ent.vertices.map((v) => ({ ...v })),
      });
    }

    this.entitySeq = Math.max(this.entitySeq, this.entities.length + 1);
    this.selectedEntityId = this.entities.length > 0 ? this.entities[0].id : null;
    this.emitSelectionChanged();
    this.emitEntitiesChanged(false);
  }

  /**
   * 供右侧上下文属性面板“逐节点坐标高程表”直接更新单个控制顶点的局部三维坐标
   */
  updateEntityVertexLocal(
    entityId: string,
    vertexIndex: number,
    localX: number,
    localY: number,
    localZ: number
  ): boolean {
    const ent = this.entities.find((e) => e.id === entityId);
    if (!ent || vertexIndex < 0 || vertexIndex >= ent.vertices.length) {
      return false;
    }
    if (!Number.isFinite(localX) || !Number.isFinite(localY) || !Number.isFinite(localZ)) {
      return false;
    }

    const v = ent.vertices[vertexIndex];
    v.x = localX;
    v.y = localY;

    if (ent.kind === 'PLINE') {
      // 二维多段线严格维持全线统一平面标高
      ent.constantLocalZ = localZ;
      for (const vert of ent.vertices) {
        vert.z = localZ;
      }
    } else if (ent.kind === 'POINT') {
      v.z = localZ;
      ent.constantLocalZ = localZ;
      const rtc = this.host.getRtcOrigin();
      const globalH = rtc[2] + localZ;
      if (/^高程点-\d+ \(H=.*\)$/.test(ent.name)) {
        ent.name = ent.name.replace(/\(H=.*\)$/, `(H=${globalH.toFixed(2)})`);
      }
    } else {
      v.z = localZ;
    }

    this.emitEntitiesChanged(true);
    return true;
  }

  /**
   * 仅更新指定控制顶点的局部高程 Z（供表内一键“采三角网高程”按钮调用）
   */
  updateEntityVertexLocalZ(
    entityId: string,
    vertexIndex: number,
    localZ: number
  ): boolean {
    const ent = this.entities.find((e) => e.id === entityId);
    if (!ent || vertexIndex < 0 || vertexIndex >= ent.vertices.length) {
      return false;
    }
    const v = ent.vertices[vertexIndex];
    return this.updateEntityVertexLocal(entityId, vertexIndex, v.x, v.y, localZ);
  }

  toggleOrtho(): boolean {
    this.orthoEnabled = !this.orthoEnabled;
    this.log('info', `正交模式 (F8): ${this.orthoEnabled ? '<正交 开>' : '<正交 关>'}`);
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
    this.log('info', `对象捕捉 (F3): ${this.osnapEnabled ? '<对象捕捉 开>' : '<对象捕捉 关>'}`);
    this.emitModeFlags();
    this.rebuildAndEmitPreview();
    return this.osnapEnabled;
  }

  setDrawElevationMode(mode: CadElevationMode, silent = false): void {
    this.drawElevationMode = mode;
    if (!silent) {
      const labelMap: Record<CadElevationMode, string> = {
        tin: '从三角网数据自动采集高程',
        uniform: '指定统一高程',
        manual_step: '逐节点手动输入（支持单点采三角网高程）',
      };
      this.log('info', `高程采集模式已切换为: ${labelMap[mode]}`);
    }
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
  // 二、启动与取消 AutoCAD 标准命令 (POINT / PLINE / 3DPOLY / SELECT / ERASE / OOPS)
  // ============================================================================

  startPointCommand(): void {
    this.cancelActiveCommand(true);
    this.drawSession = {
      kind: 'POINT',
      vertices: [],
      segmentMode: 'line',
      awaitingLengthInput: false,
      awaitingPlineElevInput: false,
      plineLocalZ: this.host.getFallbackLocalZ(),
      lastTangentDir: [1.0, 0.0],
    };
    this.lastExecutedCommand = 'POINT';
    this.log('cmd', '命令: POINT (绘制三维高程点 — 左键连续落点，右键短按/Enter 结束)');
    this.emitModeFlags();
    this.refreshActivePrompt();
    this.rebuildAndEmitPreview();
  }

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

  startSelectCommand(): void {
    this.cancelActiveCommand(true);
    this.selectSession = {
      purpose: 'SELECT',
      subMode: 'add',
      forcedBoxMode: null,
      stepHistory: [cloneSelectionSet(this.selectionSet)],
    };
    this.lastExecutedCommand = 'SELECT';
    this.log(
      'cmd',
      '命令: SELECT (选择高程点/PLINE/3DPOLY/三角形/三角网；左→右蓝框窗选，右→左绿框窗交，Enter 确认)'
    );
    this.emitModeFlags();
    this.refreshActivePrompt();
  }

  async startEraseCommand(): Promise<void> {
    this.lastExecutedCommand = 'ERASE';
    const currentSum = this.getSelectionSummary();
    if (!this.drawSession && !this.selectSession && currentSum.totalCount > 0) {
      this.log('cmd', `命令: ERASE (发现预选集共 ${currentSum.totalCount} 个对象，立即执行删除)`);
      await this.executeEraseOnCurrentSelection();
      return;
    }

    this.cancelActiveCommand(true);
    this.selectSession = {
      purpose: 'ERASE',
      subMode: 'add',
      forcedBoxMode: null,
      stepHistory: [cloneSelectionSet(this.selectionSet)],
    };
    this.log('cmd', '命令: ERASE — 请选择要删除的对象（高程点/PLINE/3DPOLY/三角形/整网），Enter 确认删除');
    this.emitModeFlags();
    this.refreshActivePrompt();
  }

  executeOopsCommand(): void {
    if (this.deletedEntitiesUndoStack.length === 0) {
      this.log('warn', 'OOPS: 没有可恢复的已删除高程点或多段线对象');
      return;
    }
    const restored = this.deletedEntitiesUndoStack.pop();
    if (!restored || restored.length === 0) {
      return;
    }
    for (const ent of restored) {
      this.entities.push(ent);
    }
    this.selectedEntityId = restored[restored.length - 1].id;
    this.emitEntitiesChanged(true);
    this.log('info', `OOPS: 已恢复最近删除的 ${restored.length} 个 CAD 矢量对象`);
  }

  clearSelection(silent = false): void {
    const prevSum = this.getSelectionSummary();
    if (prevSum.totalCount > 0) {
      this.previousSelectionSet = cloneSelectionSet(this.selectionSet);
    }
    this.selectionSet = createEmptySelectionSet();
    this.emitSelectionChanged();
    if (!silent && prevSum.totalCount > 0) {
      this.log('info', '已清空当前选择集');
    }
  }

  cancelActiveCommand(silent = false): void {
    const hadSession =
      this.drawSession !== null || this.selectSession !== null || this.stepSession !== null;
    const hadSelection = this.getSelectionSummary().totalCount > 0;

    if (this.selectSession && this.selectSession.purpose === 'ERASE') {
      this.clearSelection(true);
    } else if (!hadSession && hadSelection && !silent) {
      this.clearSelection(false);
    }

    this.drawSession = null;
    this.selectSession = null;
    this.stepSession = null;
    this.currentSnap = null;

    this.host.onSnapChanged(null);
    this.host.onFocusVertexChanged(null);
    this.host.onStepElevationPrompt(null);
    this.emitEmptyPreview();
    this.emitModeFlags();
    this.emitIdlePrompt();

    if (hadSession && !silent) {
      this.log('warn', '*取消*');
    }
  }

  // ============================================================================
  // 三、AutoCAD 命令行文本解析与关键字执行
  // ============================================================================

  async executeCommandText(rawInput: string): Promise<void> {
    const trimmed = rawInput.trim();

    const activeStep = this.stepSession;
    if (activeStep !== null) {
      if (trimmed.length === 0) {
        await this.submitStepElevation(activeStep.suggestedGlobalZ);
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
        this.log('warn', `无效的高程输入 "${trimmed}"，请输入数字或按 T 采集三角网高程`);
      }
      return;
    }

    if (trimmed.length === 0) {
      await this.handleEnterOrSpace();
      return;
    }

    const upper = trimmed.toUpperCase();

    if (upper === 'PLINE' || upper === 'PL') {
      this.startPlineCommand();
      return;
    }
    if (upper === '3DPOLY' || upper === '3P') {
      this.start3DPolyCommand();
      return;
    }
    if (upper === 'POINT' || upper === 'PO' || upper === 'PT') {
      this.startPointCommand();
      return;
    }
    if (
      upper === 'SELECT' ||
      upper === 'SE' ||
      (upper === 'S' && !this.drawSession && !this.selectSession)
    ) {
      this.startSelectCommand();
      return;
    }
    if (
      upper === 'ERASE' ||
      upper === 'DEL' ||
      upper === 'DELETE' ||
      (upper === 'E' && !this.drawSession && !this.selectSession)
    ) {
      await this.startEraseCommand();
      return;
    }
    if (upper === 'OOPS') {
      this.executeOopsCommand();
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

    if (this.selectSession !== null) {
      await this.handleSelectSessionKeyword(upper);
      return;
    }

    if (!this.drawSession) {
      this.log(
        'warn',
        `未知命令 "${trimmed}"。可用命令: SELECT(S)、ERASE(E)、POINT(PO)、PLINE(PL)、3DPOLY(3P)、OOPS`
      );
      return;
    }

    const sess = this.drawSession;

    if (sess.awaitingPlineElevInput) {
      const h = Number.parseFloat(trimmed);
      if (!Number.isFinite(h)) {
        this.log('warn', `标高数值非法: "${trimmed}"`);
        return;
      }
      const rtc = this.host.getRtcOrigin();
      sess.plineLocalZ = h - rtc[2];
      this.uniformGlobalZ = h;
      for (const v of sess.vertices) v.z = sess.plineLocalZ;
      sess.awaitingPlineElevInput = false;
      this.log('info', `当前 PLINE 统一平面标高已设为 H = ${h.toFixed(3)} m`);
      this.refreshActivePrompt();
      this.rebuildAndEmitPreview();
      return;
    }

    if (sess.awaitingLengthInput) {
      const len = Number.parseFloat(trimmed);
      if (!Number.isFinite(len) || len <= 1e-6) {
        this.log('warn', `延伸长度必须为正实数，收到: "${trimmed}"`);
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

    if (upper === 'A' || upper === 'ARC') {
      if (sess.kind === 'PLINE') {
        if (sess.vertices.length === 0) {
          this.log('warn', '请先指定 PLINE 起点后再切换至圆弧模式');
        } else {
          sess.segmentMode = 'arc';
          this.log('cmd', '选项: 圆弧(A)');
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
          this.log('cmd', '选项: 直线(L)');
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
      if (sess.kind !== 'POINT') {
        this.finishDrawSession(true);
      }
      return;
    }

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
      if (!lastPt || sess.kind === 'POINT') {
        this.log('warn', '直接距离输入需要先指定多段线起点');
        return;
      }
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
      this.log('cmd', `直接距离: 延伸 ${parsed.distance.toFixed(3)} m`);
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
    if (this.selectSession !== null) {
      const purpose = this.selectSession.purpose;
      const sum = this.getSelectionSummary();
      this.selectSession = null;
      this.emitModeFlags();
      if (purpose === 'ERASE') {
        if (sum.totalCount > 0) {
          await this.executeEraseOnCurrentSelection();
        } else {
          this.log('warn', 'ERASE: 未选择任何对象，操作已结束');
        }
      } else {
        if (sum.totalCount > 0) {
          this.previousSelectionSet = cloneSelectionSet(this.selectionSet);
        }
        this.log('info', `SELECT 完成: 当前共选中 ${this.formatSelectionBrief(sum)}`);
      }
      this.emitIdlePrompt();
      return;
    }
    if (this.drawSession !== null) {
      if (this.drawSession.awaitingLengthInput || this.drawSession.awaitingPlineElevInput) {
        this.drawSession.awaitingLengthInput = false;
        this.drawSession.awaitingPlineElevInput = false;
        this.refreshActivePrompt();
        return;
      }
      if (this.drawSession.kind === 'POINT') {
        this.cancelActiveCommand(true);
        this.log('info', '高程点绘制命令已结束');
        return;
      }
      this.finishDrawSession(false);
      return;
    }

    if (this.lastExecutedCommand === 'PLINE') this.startPlineCommand();
    else if (this.lastExecutedCommand === '3DPOLY') this.start3DPolyCommand();
    else if (this.lastExecutedCommand === 'POINT') this.startPointCommand();
    else if (this.lastExecutedCommand === 'SELECT') this.startSelectCommand();
    else if (this.lastExecutedCommand === 'ERASE') await this.startEraseCommand();
  }

  // ============================================================================
  // 四、AutoCAD SELECT / ERASE 选择集交互核心
  // ============================================================================

  private async handleSelectSessionKeyword(upper: string): Promise<void> {
    const sel = this.selectSession;
    if (!sel) return;

    if (upper === 'W' || upper === 'WINDOW') {
      sel.forcedBoxMode = 'window';
      this.log('cmd', '选框模式锁定为: 窗口(W) — 蓝框完全包含对象');
      this.emitModeFlags();
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'C' || upper === 'CROSSING') {
      sel.forcedBoxMode = 'crossing';
      this.log('cmd', '选框模式锁定为: 窗交(C) — 绿框相交即选中');
      this.emitModeFlags();
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'R' || upper === 'REMOVE') {
      sel.subMode = 'remove';
      this.log('cmd', '切换为: 移出(R) 模式 — 点选或框选对象将从选择集中移出');
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'A' || upper === 'ADD') {
      sel.subMode = 'add';
      this.log('cmd', '切换为: 添加(A) 模式 — 点选或框选对象将加入选择集');
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'U' || upper === 'UNDO') {
      if (sel.stepHistory.length > 1) {
        sel.stepHistory.pop();
        this.selectionSet = cloneSelectionSet(sel.stepHistory[sel.stepHistory.length - 1]);
        this.emitSelectionChanged();
        const sum = this.getSelectionSummary();
        this.log('info', `已放弃上一次选择操作，当前选集: ${this.formatSelectionBrief(sum)}`);
        this.refreshActivePrompt();
      } else {
        this.log('warn', '本次选择会话没有可回退的上一步选择');
      }
      return;
    }
    if (upper === 'ALL') {
      this.pushSelectionHistorySnapshot();
      const removeMode = sel.subMode === 'remove';
      let changed = 0;
      for (const ent of this.entities) {
        if (!ent.visible) continue;
        if (removeMode) {
          if (this.selectionSet.entityIds.delete(ent.id)) ++changed;
        } else if (!this.selectionSet.entityIds.has(ent.id)) {
          this.selectionSet.entityIds.add(ent.id);
          ++changed;
        }
      }
      this.emitSelectionChanged();
      this.log(
        'info',
        `${removeMode ? '移出' : '全选'}可见矢量对象 ${changed} 个，总计: ${this.formatSelectionBrief(this.getSelectionSummary())}`
      );
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'L' || upper === 'LAST') {
      const lastVisible = [...this.entities].reverse().find((e) => e.visible);
      if (!lastVisible) {
        this.log('warn', '没有可选择的最新矢量对象 (Last)');
        return;
      }
      this.pushSelectionHistorySnapshot();
      if (sel.subMode === 'remove') {
        this.selectionSet.entityIds.delete(lastVisible.id);
      } else {
        this.selectionSet.entityIds.add(lastVisible.id);
        this.selectedEntityId = lastVisible.id;
      }
      this.emitSelectionChanged();
      this.emitEntitiesChanged(false);
      this.log('info', `已选择最新对象 [${lastVisible.name}]`);
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'P' || upper === 'PREVIOUS') {
      const prevSum = summarizeSelectionSet(this.previousSelectionSet, this.entities);
      if (prevSum.totalCount === 0) {
        this.log('warn', '没有可用的前一个选择集 (Previous)');
        return;
      }
      this.pushSelectionHistorySnapshot();
      const removeMode = sel.subMode === 'remove';
      this.mergeSelectionSet(this.previousSelectionSet, removeMode);
      this.emitSelectionChanged();
      this.log(
        'info',
        `已${removeMode ? '移出' : '恢复'}前一个选择集 (${prevSum.totalCount} 个对象)`
      );
      this.refreshActivePrompt();
      return;
    }
    if (upper === 'TIN' || upper === 'SURFACE') {
      const slot = this.host.getActiveTinSlot();
      if (slot === null) {
        this.log('warn', '当前没有激活的编辑期三角网可供选择');
        return;
      }
      this.pushSelectionHistorySnapshot();
      if (sel.subMode === 'remove') {
        this.selectionSet.wholeTinSlots.delete(slot);
        this.log('info', `已从选择集中移出整幅三角网 (槽位 ${slot})`);
      } else {
        this.selectionSet.wholeTinSlots.add(slot);
        this.selectionSet.tinTrianglesBySlot.delete(slot);
        this.log('info', `已选中当前编辑期整幅三角网 (槽位 ${slot})，按 Enter 执行 ERASE 可整网删除`);
      }
      this.emitSelectionChanged();
      this.refreshActivePrompt();
      return;
    }

    this.log(
      'warn',
      `无效的选择选项 "${upper}"。可用关键字: W(窗口)、C(窗交)、ALL(全部)、L(上一个)、P(前一次)、R(移出)、A(添加)、U(放弃)、TIN(整幅三角网)`
    );
  }

  async handleSelectionPointClick(
    screenX: number,
    screenY: number,
    project: CadScreenProjector,
    shiftPressed: boolean
  ): Promise<boolean> {
    const removeMode =
      this.selectSession !== null
        ? this.selectSession.subMode === 'remove' || shiftPressed
        : shiftPressed;

    const hitEntity = hitTestCadEntitiesOnScreen(screenX, screenY, this.entities, project, 11.0);
    if (hitEntity) {
      this.pushSelectionHistorySnapshot();
      if (removeMode) {
        this.selectionSet.entityIds.delete(hitEntity.id);
        this.log('info', `移出选择: [${hitEntity.name}] (${hitEntity.kind})`);
      } else {
        this.selectionSet.entityIds.add(hitEntity.id);
        this.selectedEntityId = hitEntity.id;
        this.log('info', `选中对象: [${hitEntity.name}] (${hitEntity.kind})`);
      }
      this.emitSelectionChanged();
      this.emitEntitiesChanged(false);
      this.refreshActivePrompt();
      return true;
    }

    const activeSlot = this.host.getActiveTinSlot();
    if (activeSlot !== null) {
      const triId = await this.host.pickTinTriangleAtScreen(activeSlot, screenX, screenY);
      if (triId !== null) {
        this.pushSelectionHistorySnapshot();
        let triSet = this.selectionSet.tinTrianglesBySlot.get(activeSlot);
        if (!triSet) {
          triSet = new Set<number>();
          this.selectionSet.tinTrianglesBySlot.set(activeSlot, triSet);
        }
        if (removeMode) {
          triSet.delete(triId);
          if (triSet.size === 0) this.selectionSet.tinTrianglesBySlot.delete(activeSlot);
          this.log('info', `移出选择: 槽位 ${activeSlot} 三角形 #${triId}`);
        } else {
          triSet.add(triId);
          this.log(
            'info',
            `选中三角形: 槽位 ${activeSlot} #${triId}（当前共选 ${this.formatSelectionBrief(this.getSelectionSummary())}）`
          );
        }
        this.emitSelectionChanged();
        this.refreshActivePrompt();
        return true;
      }
    }

    return false;
  }

  async handleSelectionBoxComplete(
    rawRect: CadScreenRect,
    project: CadScreenProjector,
    shiftPressed: boolean
  ): Promise<void> {
    const effectiveRect: CadScreenRect = {
      ...rawRect,
      mode: this.selectSession?.forcedBoxMode ?? rawRect.mode,
    };
    if (this.selectSession && this.selectSession.forcedBoxMode !== null) {
      this.selectSession.forcedBoxMode = null;
      this.emitModeFlags();
    }

    const removeMode =
      this.selectSession !== null
        ? this.selectSession.subMode === 'remove' || shiftPressed
        : shiftPressed;

    this.pushSelectionHistorySnapshot();

    let matchedCadCount = 0;
    for (const ent of this.entities) {
      if (testCadEntityInScreenRect(ent, effectiveRect, project)) {
        if (removeMode) {
          if (this.selectionSet.entityIds.delete(ent.id)) ++matchedCadCount;
        } else {
          if (!this.selectionSet.entityIds.has(ent.id)) ++matchedCadCount;
          this.selectionSet.entityIds.add(ent.id);
          this.selectedEntityId = ent.id;
        }
      }
    }

    let matchedTriCount = 0;
    const activeSlot = this.host.getActiveTinSlot();
    if (activeSlot !== null) {
      const triIds = await this.host.selectTinTrianglesInScreenRect(activeSlot, effectiveRect);
      if (triIds.length > 0) {
        let triSet = this.selectionSet.tinTrianglesBySlot.get(activeSlot);
        if (!triSet && !removeMode) {
          triSet = new Set<number>();
          this.selectionSet.tinTrianglesBySlot.set(activeSlot, triSet);
        }
        if (triSet) {
          for (const tid of triIds) {
            if (removeMode) {
              if (triSet.delete(tid)) ++matchedTriCount;
            } else {
              if (!triSet.has(tid)) ++matchedTriCount;
              triSet.add(tid);
            }
          }
          if (triSet.size === 0) {
            this.selectionSet.tinTrianglesBySlot.delete(activeSlot);
          }
        }
      }
    }

    this.emitSelectionChanged();
    this.emitEntitiesChanged(false);

    const modeName = effectiveRect.mode === 'window' ? '窗选(蓝框)' : '窗交(绿框)';
    const sum = this.getSelectionSummary();
    this.log(
      'info',
      `${modeName}${removeMode ? '移出' : '找到'} ${matchedCadCount} 个矢量对象、${matchedTriCount} 个三角形 | 当前选集: ${this.formatSelectionBrief(sum)}`
    );
    this.refreshActivePrompt();
  }

  async executeEraseOnCurrentSelection(): Promise<void> {
    const sum = this.getSelectionSummary();
    if (sum.totalCount === 0) {
      this.log('warn', 'ERASE: 当前没有选中的对象');
      return;
    }

    const deletedCadBatch: CadPolylineEntity[] = [];
    if (this.selectionSet.entityIds.size > 0) {
      for (let i = this.entities.length - 1; i >= 0; --i) {
        if (this.selectionSet.entityIds.has(this.entities[i].id)) {
          deletedCadBatch.push(this.entities[i]);
          this.entities.splice(i, 1);
        }
      }
      if (deletedCadBatch.length > 0) {
        deletedCadBatch.reverse();
        this.deletedEntitiesUndoStack.push(deletedCadBatch);
        if (this.deletedEntitiesUndoStack.length > 32) {
          this.deletedEntitiesUndoStack.shift();
        }
      }
      if (
        this.selectedEntityId &&
        !this.entities.some((e) => e.id === this.selectedEntityId)
      ) {
        this.selectedEntityId = this.entities.length > 0 ? this.entities[0].id : null;
      }
    }

    const triMap = new Map<SlotId, number[]>();
    for (const [slot, set] of this.selectionSet.tinTrianglesBySlot.entries()) {
      if (!this.selectionSet.wholeTinSlots.has(slot) && set.size > 0) {
        triMap.set(slot, Array.from(set));
      }
    }
    const wholeSlots = Array.from(this.selectionSet.wholeTinSlots);

    let tinRes = { deletedTriangles: 0, clearedTins: 0 };
    if (triMap.size > 0 || wholeSlots.length > 0) {
      tinRes = await this.host.eraseTinTargets(triMap, wholeSlots);
    }

    this.previousSelectionSet = createEmptySelectionSet();
    this.selectionSet = createEmptySelectionSet();
    this.emitSelectionChanged();
    this.emitEntitiesChanged(true);

    const parts: string[] = [];
    if (deletedCadBatch.length > 0) parts.push(`${deletedCadBatch.length} 个矢量对象 (可键入 OOPS 恢复)`);
    if (tinRes.deletedTriangles > 0) parts.push(`${tinRes.deletedTriangles} 个三角形 (可 Ctrl+Z 撤销)`);
    if (tinRes.clearedTins > 0) parts.push(`${tinRes.clearedTins} 幅完整三角网 (可 Ctrl+Z 撤销)`);
    this.log('info', `ERASE 删除完成: ${parts.join('、')}`);
  }

  private pushSelectionHistorySnapshot(): void {
    if (!this.selectSession) return;
    this.selectSession.stepHistory.push(cloneSelectionSet(this.selectionSet));
    if (this.selectSession.stepHistory.length > 32) {
      this.selectSession.stepHistory.shift();
    }
  }

  private mergeSelectionSet(other: CadSelectionSet, removeMode: boolean): void {
    for (const id of other.entityIds) {
      if (removeMode) this.selectionSet.entityIds.delete(id);
      else if (this.entities.some((e) => e.id === id)) this.selectionSet.entityIds.add(id);
    }
    for (const slot of other.wholeTinSlots) {
      if (removeMode) this.selectionSet.wholeTinSlots.delete(slot);
      else this.selectionSet.wholeTinSlots.add(slot);
    }
    for (const [slot, set] of other.tinTrianglesBySlot.entries()) {
      let dst = this.selectionSet.tinTrianglesBySlot.get(slot);
      if (!dst && !removeMode) {
        dst = new Set<number>();
        this.selectionSet.tinTrianglesBySlot.set(slot, dst);
      }
      if (dst) {
        for (const tid of set) {
          if (removeMode) dst.delete(tid);
          else dst.add(tid);
        }
        if (dst.size === 0) this.selectionSet.tinTrianglesBySlot.delete(slot);
      }
    }
  }

  private formatSelectionBrief(sum: CadSelectionSummary): string {
    if (sum.totalCount === 0) return '0 个对象';
    const items: string[] = [];
    if (sum.pointCount > 0) items.push(`${sum.pointCount}个高程点`);
    if (sum.plineCount > 0) items.push(`${sum.plineCount}条PLINE`);
    if (sum.poly3dCount > 0) items.push(`${sum.poly3dCount}条3DPOLY`);
    if (sum.triangleCount > 0) items.push(`${sum.triangleCount}个三角形`);
    if (sum.wholeTinCount > 0) items.push(`${sum.wholeTinCount}幅整网`);
    return `共 ${sum.totalCount} 项 (${items.join(', ')})`;
  }

  // ============================================================================
  // 五、绘图会话鼠标移动与点击交互（POINT / PLINE / 3DPOLY）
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
    this.rebuildAndEmitPreview();
  }

  async handlePointerClick(
    rawLocalPos: [number, number, number],
    hitTin: boolean,
    button: number
  ): Promise<void> {
    if (!this.drawSession) return;
    if (this.stepSession !== null) {
      this.log('warn', '请先完成当前节点的高程输入（或按 Esc 取消）');
      return;
    }

    if (button === 2) {
      await this.handleEnterOrSpace();
      return;
    }
    if (button !== 0) return;

    this.lastCursorLocal = [...rawLocalPos];
    this.lastCursorHitTin = hitTin;

    let finalPos: [number, number, number];
    let snappedHasZ = false;
    if (this.osnapEnabled && this.currentSnap) {
      finalPos = [...this.currentSnap.localPos];
      snappedHasZ = true;
    } else {
      finalPos = this.resolveConstrainedCursor(rawLocalPos);
    }

    const sess = this.drawSession;
    if (
      sess.kind !== 'POINT' &&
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
      this.drawSession.kind !== 'POINT' &&
      this.drawSession.vertices.length > 0 &&
      this.drawSession.segmentMode === 'line'
    ) {
      const last = this.drawSession.vertices[this.drawSession.vertices.length - 1];
      return applyOrthoConstraint2D([last.x, last.y, last.z], rawLocal);
    }
    return [...rawLocal];
  }

  private async commitNextPoint(
    localPos: [number, number, number],
    hasExplicitZ: boolean,
    hitTin: boolean
  ): Promise<void> {
    const sess = this.drawSession;
    if (!sess) return;
    const rtc = this.host.getRtcOrigin();

    if (sess.kind === 'POINT') {
      if (hasExplicitZ) {
        this.createElevationPointEntity(localPos[0], localPos[1], localPos[2]);
        return;
      }
      if (this.drawElevationMode === 'uniform') {
        this.createElevationPointEntity(localPos[0], localPos[1], this.uniformGlobalZ - rtc[2]);
        return;
      }
      if (this.drawElevationMode === 'tin') {
        const slot = this.resolveSampleSlot();
        let finalZ = localPos[2];
        if (slot !== null) {
          const q = await this.safeQueryTin(slot, localPos[0], localPos[1]);
          if (q) finalZ = q.localZ;
        }
        this.createElevationPointEntity(localPos[0], localPos[1], finalZ);
        return;
      }
      await this.launchStepElevationForDraw('draw_point', localPos, hitTin);
      return;
    }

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

    if (sess.kind === 'PLINE') {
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
          if (d > 1e-8) sess.lastTangentDir = [dx / d, dy / d];
        }
      }

      sess.vertices.push(newVert);
      this.refreshActivePrompt();
      this.rebuildAndEmitPreview();
      return;
    }

    if (hasExplicitZ) {
      this.append3DPolyVertex(localPos[0], localPos[1], localPos[2]);
      return;
    }
    if (this.drawElevationMode === 'uniform') {
      this.append3DPolyVertex(localPos[0], localPos[1], this.uniformGlobalZ - rtc[2]);
      return;
    }
    if (this.drawElevationMode === 'tin') {
      const sampleSlot = this.resolveSampleSlot();
      let finalLocalZ = localPos[2];
      if (sampleSlot !== null) {
        const q = await this.safeQueryTin(sampleSlot, localPos[0], localPos[1]);
        if (q) finalLocalZ = q.localZ;
      }
      this.append3DPolyVertex(localPos[0], localPos[1], finalLocalZ);
      return;
    }
    await this.launchStepElevationForDraw('draw_3dpoly', localPos, hitTin);
  }

  private async launchStepElevationForDraw(
    source: 'draw_3dpoly' | 'draw_point',
    localPos: [number, number, number],
    hitTin: boolean
  ): Promise<void> {
    const rtc = this.host.getRtcOrigin();
    const sampleSlot = this.resolveSampleSlot();
    let sampledGlobalZ: number | null = null;
    if (sampleSlot !== null) {
      const q = await this.safeQueryTin(sampleSlot, localPos[0], localPos[1]);
      if (q) sampledGlobalZ = q.globalZ;
    }
    if (!this.drawSession) return;

    if (sampledGlobalZ === null && hitTin) {
      sampledGlobalZ = rtc[2] + localPos[2];
    }

    const prevLocalZ =
      this.drawSession.vertices.length > 0
        ? this.drawSession.vertices[this.drawSession.vertices.length - 1].z
        : this.uniformGlobalZ - rtc[2];
    const suggestedGlobalZ = sampledGlobalZ !== null ? sampledGlobalZ : rtc[2] + prevLocalZ;

    if (source === 'draw_point') {
      this.stepSession = {
        source: 'draw_point',
        localX: localPos[0],
        localY: localPos[1],
        sampledTinGlobalZ: sampledGlobalZ,
        sampledSlot: sampleSlot,
        suggestedGlobalZ,
      };
    } else {
      this.stepSession = {
        source: 'draw_3dpoly',
        localX: localPos[0],
        localY: localPos[1],
        sampledTinGlobalZ: sampledGlobalZ,
        sampledSlot: sampleSlot,
        suggestedGlobalZ,
      };
    }

    this.host.onFocusVertexChanged([localPos[0], localPos[1], suggestedGlobalZ - rtc[2]]);
    this.emitStepElevationPrompt();
    this.refreshActivePrompt();
  }

  private createElevationPointEntity(x: number, y: number, z: number): void {
    const rtc = this.host.getRtcOrigin();
    const seq = this.entitySeq++;
    const globalH = rtc[2] + z;
    const entity: CadPolylineEntity = {
      id: `cad_pt_${Date.now()}_${seq}`,
      name: `高程点-${seq} (H=${globalH.toFixed(2)})`,
      kind: 'POINT',
      closed: false,
      constantLocalZ: z,
      vertices: [{ x, y, z, bulge: 0 }],
      colorHex: '#facc15',
      visible: true,
      role: 'general',
      createdAt: Date.now(),
    };
    this.entities.push(entity);
    this.selectedEntityId = entity.id;
    this.emitEntitiesChanged(true);
    this.log(
      'info',
      `已绘制高程点 [${entity.name}] | E=${(rtc[0] + x).toFixed(3)}, N=${(rtc[1] + y).toFixed(3)}, H=${globalH.toFixed(3)} m`
    );
  }

  private append3DPolyVertex(x: number, y: number, z: number): void {
    const sess = this.drawSession;
    if (!sess) return;
    if (sess.vertices.length > 0) {
      const prev = sess.vertices[sess.vertices.length - 1];
      const dx = x - prev.x;
      const dy = y - prev.y;
      const d = Math.hypot(dx, dy);
      if (d > 1e-8) sess.lastTangentDir = [dx / d, dy / d];
    }
    sess.vertices.push({ x, y, z, bulge: 0 });
    this.refreshActivePrompt();
    this.rebuildAndEmitPreview();
  }

  private undoLastDrawVertex(): void {
    const sess = this.drawSession;
    if (!sess || sess.vertices.length === 0) {
      this.log('warn', '当前尚无可放弃的顶点');
      return;
    }
    sess.vertices.pop();
    if (sess.vertices.length > 0) {
      sess.vertices[sess.vertices.length - 1].bulge = 0;
    }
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
      const minVerts = sess.kind === 'PLINE' && sess.segmentMode === 'arc' ? 2 : 3;
      if (sess.vertices.length < minVerts) {
        this.log('warn', `闭合至少需要 ${minVerts} 个顶点`);
        return;
      }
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
    this.emitEntitiesChanged(true);

    this.log(
      'info',
      `已创建 ${entity.kind} 实体 [${entity.name}]（${entity.vertices.length} 个顶点，${closed ? '闭合' : '开放'}）`
    );
    frontendLogger.info(
      'CAD',
      () => `创建矢量实体: id=${entity.id}, kind=${entity.kind}, vertices=${entity.vertices.length}`
    );
  }

  // ============================================================================
  // 六、逐节点高程采集控制 & PLINE -> 3DPOLY 转换引擎
  // ============================================================================

  async submitStepElevation(globalH: number): Promise<void> {
    const session = this.stepSession;
    if (!session || !Number.isFinite(globalH)) return;

    const rtc = this.host.getRtcOrigin();
    const localZ = globalH - rtc[2];

    if (session.source === 'draw_point') {
      const { localX, localY } = session;
      this.stepSession = null;
      this.host.onFocusVertexChanged(null);
      this.host.onStepElevationPrompt(null);
      this.createElevationPointEntity(localX, localY, localZ);
      this.refreshActivePrompt();
      return;
    }

    if (session.source === 'draw_3dpoly') {
      const { localX, localY } = session;
      this.stepSession = null;
      this.host.onFocusVertexChanged(null);
      this.host.onStepElevationPrompt(null);
      this.log('info', `3DPOLY 节点高程已确认: H = ${globalH.toFixed(3)} m`);
      this.append3DPolyVertex(localX, localY, localZ);
      return;
    }

    const conv: PendingConvertStepState = session;
    conv.assignedLocalZ[conv.currentIndex] = localZ;
    this.log(
      'info',
      `[${conv.sourceEntityName}] 节点 #${conv.currentIndex + 1}/${conv.xyPoints.length} 高程设为 H = ${globalH.toFixed(3)} m`
    );

    if (conv.currentIndex + 1 < conv.xyPoints.length) {
      conv.currentIndex += 1;
      await this.prepareConvertStepNode(conv);
    } else {
      this.finalizeConvertStepSession(conv);
    }
  }

  async sampleStepElevationFromTin(overrideSlot?: SlotId | null): Promise<number | null> {
    const session = this.stepSession;
    if (!session) return null;

    const targetSlot =
      typeof overrideSlot !== 'undefined'
        ? overrideSlot
        : session.source === 'convert_pline'
          ? (session.tinSlot ?? this.resolveSampleSlot())
          : (session.sampledSlot ?? this.resolveSampleSlot());

    if (targetSlot === null) {
      this.log('warn', '当前工程尚未加载可用三角网期数，无法从三角网采集高程');
      return null;
    }

    const localX =
      session.source === 'convert_pline'
        ? session.xyPoints[session.currentIndex][0]
        : session.localX;
    const localY =
      session.source === 'convert_pline'
        ? session.xyPoints[session.currentIndex][1]
        : session.localY;

    const res = await this.safeQueryTin(targetSlot, localX, localY);
    if (this.stepSession !== session) {
      return null;
    }
    if (!res) {
      this.log('warn', '当前节点平面位置位于所选三角网覆盖范围之外');
      return null;
    }

    if (session.source === 'convert_pline') {
      session.tinSlot = targetSlot;
      session.sampledTinGlobalZ = res.globalZ;
      session.suggestedGlobalZ = res.globalZ;
    } else {
      session.sampledSlot = targetSlot;
      session.sampledTinGlobalZ = res.globalZ;
      session.suggestedGlobalZ = res.globalZ;
    }

    this.host.onFocusVertexChanged([localX, localY, res.localZ]);
    this.emitStepElevationPrompt();
    this.log('info', `已从三角网采集当前节点高程: H = ${res.globalZ.toFixed(3)} m`);
    return res.globalZ;
  }

  async stepElevationGoPrevious(): Promise<void> {
    const session = this.stepSession;
    if (!session) return;
    if (session.source !== 'convert_pline') {
      this.cancelStepElevation();
      return;
    }
    if (session.currentIndex <= 0) {
      this.log('warn', '当前已经是第 1 个节点');
      return;
    }
    session.currentIndex -= 1;
    await this.prepareConvertStepNode(session);
  }

  async stepElevationFillRemainingFromTin(overrideSlot?: SlotId | null): Promise<void> {
    const session = this.stepSession;
    if (!session || session.source !== 'convert_pline') return;
    const conv: PendingConvertStepState = session;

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
      if (this.stepSession !== conv) return;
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
    const session = this.stepSession;
    if (!session) return;
    const isConvert = session.source === 'convert_pline';
    this.stepSession = null;
    this.host.onFocusVertexChanged(null);
    this.host.onStepElevationPrompt(null);
    if (!isConvert) {
      this.log('warn', '已取消当前节点高程输入，可继续点击下一个点');
      this.refreshActivePrompt();
    } else {
      this.log('warn', '已取消 PLINE 逐节点转 3DPOLY 向导');
      this.emitIdlePrompt();
    }
  }

  async convertPlineTo3DPoly(
    entityId: string,
    options: CadConvertTo3DOptions
  ): Promise<CadPolylineEntity | null> {
    const src = this.entities.find((e) => e.id === entityId);
    if (!src || src.kind !== 'PLINE' || src.vertices.length < 2) {
      this.log('error', '未找到有效的待转换 PLINE 实体');
      return null;
    }

    this.cancelActiveCommand(true);
    let pts = tessellateEntityToPoints(src, Math.max(0.1, options.arcTessellateStepM), false);
    if (pts.length < 2) {
      this.log('error', '多段线离散失败');
      return null;
    }

    if (options.elevationMode === 'tin' && options.terrainDensifyStepM > 0.05) {
      pts = densifyPointsForTerrain(pts, src.closed, options.terrainDensifyStepM);
    }

    const rtc = this.host.getRtcOrigin();

    if (options.elevationMode === 'uniform') {
      const localZ = options.uniformGlobalZ - rtc[2];
      const verts: CadVertex[] = pts.map((p) => ({ x: p[0], y: p[1], z: localZ, bulge: 0 }));
      return this.commitConverted3DPoly(
        src,
        verts,
        options.keepOriginal,
        `统一高程 H=${options.uniformGlobalZ.toFixed(2)}m`
      );
    }

    if (options.elevationMode === 'tin') {
      const sampleSlot = options.tinSlot ?? this.resolveSampleSlot();
      if (sampleSlot === null) {
        this.log('error', '尚未导入可用三角网期数，无法从三角网采集高程');
        return null;
      }

      const sampledLocalZs: Array<number | null> = new Array(pts.length).fill(null);
      let hitCount = 0;
      let sumZ = 0;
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
        this.log('error', '该多段线全部节点均位于所选三角网覆盖范围之外');
        return null;
      }

      let lastKnownZ = sumZ / hitCount;
      for (let i = 0; i < sampledLocalZs.length; ++i) {
        if (sampledLocalZs[i] !== null) lastKnownZ = sampledLocalZs[i] as number;
        else sampledLocalZs[i] = lastKnownZ;
      }

      const verts: CadVertex[] = pts.map((p, idx) => ({
        x: p[0],
        y: p[1],
        z: sampledLocalZs[idx] as number,
        bulge: 0,
      }));
      return this.commitConverted3DPoly(
        src,
        verts,
        options.keepOriginal,
        `三角网采样 (${hitCount}/${pts.length} 点命中)`
      );
    }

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
    await this.prepareConvertStepNode(convSession);
    return null;
  }

  private async prepareConvertStepNode(conv: PendingConvertStepState): Promise<void> {
    const rtc = this.host.getRtcOrigin();
    const [lx, ly] = conv.xyPoints[conv.currentIndex];
    let sampledGlobalZ: number | null = null;
    if (conv.tinSlot !== null) {
      const q = await this.safeQueryTin(conv.tinSlot, lx, ly);
      if (q) sampledGlobalZ = q.globalZ;
    }
    if (this.stepSession !== conv) return;

    conv.sampledTinGlobalZ = sampledGlobalZ;

    const existingLocalZ = conv.assignedLocalZ[conv.currentIndex];
    if (existingLocalZ !== null) conv.suggestedGlobalZ = rtc[2] + existingLocalZ;
    else if (sampledGlobalZ !== null) conv.suggestedGlobalZ = sampledGlobalZ;
    else if (conv.currentIndex > 0 && conv.assignedLocalZ[conv.currentIndex - 1] !== null) {
      conv.suggestedGlobalZ = rtc[2] + (conv.assignedLocalZ[conv.currentIndex - 1] as number);
    } else {
      conv.suggestedGlobalZ = this.uniformGlobalZ;
    }

    this.host.onFocusVertexChanged([lx, ly, conv.suggestedGlobalZ - rtc[2]]);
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
      this.commitConverted3DPoly(src, verts, conv.keepOriginal, `逐节点采集 (${verts.length} 点)`);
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
      if (idx >= 0) this.entities[idx] = converted;
      else this.entities.push(converted);
    }

    this.selectedEntityId = converted.id;
    this.emitEntitiesChanged(true);
    this.log('info', `PLINE [${src.name}] 已转换为 3DPOLY [${converted.name}]（${modeSummary}）`);
    return converted;
  }

  // ============================================================================
  // 七、持久化矢量实体管理接口
  // ============================================================================

  getEntities(): readonly CadPolylineEntity[] {
    return this.entities;
  }

  getSelectedEntityId(): string | null {
    return this.selectedEntityId;
  }

  getEntityById(id: string): CadPolylineEntity | undefined {
    return this.entities.find((e) => e.id === id);
  }

  selectEntity(id: string | null): void {
    this.selectedEntityId = id;
    this.emitEntitiesChanged(false);
  }

  renameEntity(id: string, newName: string): void {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent || newName.trim().length === 0) return;
    ent.name = newName.trim();
    this.emitEntitiesChanged(true);
  }

  setEntityVisible(id: string, visible: boolean): void {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent) return;
    ent.visible = visible;
    if (!visible) {
      this.selectionSet.entityIds.delete(id);
      this.emitSelectionChanged();
    }
    this.emitEntitiesChanged(true);
  }

  setEntityRole(id: string, role: CadEntityRole): void {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent) return;
    ent.role = role;
    this.emitEntitiesChanged(true);
  }

  deleteEntity(id: string): void {
    const idx = this.entities.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const [removed] = this.entities.splice(idx, 1);
    this.deletedEntitiesUndoStack.push([removed]);
    this.selectionSet.entityIds.delete(id);
    if (this.selectedEntityId === id) {
      this.selectedEntityId = this.entities.length > 0 ? this.entities[0].id : null;
    }
    this.emitSelectionChanged();
    this.emitEntitiesChanged(true);
    this.log('info', `已删除矢量对象 [${removed.name}]（可键入 OOPS 恢复）`);
  }

  clearAllEntities(silent = false): void {
    this.cancelActiveCommand(true);
    if (!silent && this.entities.length > 0) {
      this.deletedEntitiesUndoStack.push([...this.entities]);
    }
    this.entities.length = 0;
    if (silent) {
      this.deletedEntitiesUndoStack.length = 0;
    }
    this.selectedEntityId = null;
    this.selectionSet = createEmptySelectionSet();
    this.previousSelectionSet = createEmptySelectionSet();
    this.emitSelectionChanged();
    this.emitEntitiesChanged(!silent);
    if (!silent) {
      this.log('info', '已清空全部 CAD 高程点与多段线实体');
    }
  }

  getTessellatedEntityPoints(id: string, arcStepM = 1.0): Array<[number, number, number]> {
    const ent = this.entities.find((e) => e.id === id);
    if (!ent) return [];
    return tessellateEntityToPoints(ent, arcStepM, false);
  }

  // ============================================================================
  // 八、内部预览构建与命令行提示状态机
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
    const session = this.stepSession;
    if (!session) {
      this.host.onStepElevationPrompt(null);
      return;
    }
    const rtc = this.host.getRtcOrigin();
    if (session.source === 'convert_pline') {
      const [lx, ly] = session.xyPoints[session.currentIndex];
      this.host.onStepElevationPrompt({
        source: 'convert_pline',
        vertexIndex: session.currentIndex,
        totalVertices: session.xyPoints.length,
        localX: lx,
        localY: ly,
        geodeticE: rtc[0] + lx,
        geodeticN: rtc[1] + ly,
        sampledTinGlobalZ: session.sampledTinGlobalZ,
        sampledSlot: session.tinSlot,
        suggestedGlobalZ: session.suggestedGlobalZ,
        title: `PLINE 转 3DPOLY · ${session.sourceEntityName}`,
      });
    } else {
      const idx = this.drawSession ? this.drawSession.vertices.length : 0;
      const isPt = session.source === 'draw_point';
      this.host.onStepElevationPrompt({
        source: session.source,
        vertexIndex: idx,
        totalVertices: null,
        localX: session.localX,
        localY: session.localY,
        geodeticE: rtc[0] + session.localX,
        geodeticN: rtc[1] + session.localY,
        sampledTinGlobalZ: session.sampledTinGlobalZ,
        sampledSlot: session.sampledSlot,
        suggestedGlobalZ: session.suggestedGlobalZ,
        title: isPt ? '高程点 (POINT) 高程采集' : `3DPOLY 第 ${idx + 1} 节点高程采集`,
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

    if (sess.kind === 'POINT') {
      const hud = `高程点 | E=${(rtc[0] + effectiveCursor[0]).toFixed(2)}, N=${(rtc[1] + effectiveCursor[1]).toFixed(2)}, H=${(rtc[2] + effectiveCursor[2]).toFixed(2)}m${this.lastCursorHitTin ? ' (贴合TIN)' : ''}`;
      this.host.onPreviewChanged({
        active: true,
        kind: 'POINT',
        committedPoints: [],
        previewSegmentPoints: [],
        closeHintSegment: [],
        vertexMarkers: [effectiveCursor],
        cursorHudText: this.currentSnap ? `[捕捉:${this.currentSnap.label}] ${hud}` : hud,
      });
      return;
    }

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
      hudText = `${sess.kind} 起点 | E=${(rtc[0] + effectiveCursor[0]).toFixed(2)}, N=${(rtc[1] + effectiveCursor[1]).toFixed(2)}, H=${(rtc[2] + effectiveCursor[2]).toFixed(2)}m`;
    }

    if (this.currentSnap) hudText = `[捕捉:${this.currentSnap.label}] ${hudText}`;
    else if (this.orthoEnabled && sess.vertices.length > 0 && sess.segmentMode === 'line') {
      hudText = `[正交] ${hudText}`;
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
      { key: 'SELECT', label: 'SELECT (S)', hint: 'AutoCAD 对象选择命令（单点/窗选/窗交/整网）' },
      { key: 'ERASE', label: 'ERASE (E)', hint: '删除选中的高程点、PLINE、3DPOLY、三角形或整幅三角网' },
      { key: 'POINT', label: 'POINT (PO)', hint: '绘制三维高程点' },
      { key: 'PLINE', label: 'PLINE (PL)', hint: '绘制二维多段线（支持圆弧与闭合）' },
      { key: '3DPOLY', label: '3DPOLY (3P)', hint: '绘制三维多段线' },
    ];
    this.host.onPromptChanged(
      '命令: 键入 SELECT(S) / ERASE(E) / POINT(PO) / PLINE(PL) / 3DPOLY(3P) / OOPS',
      keywords,
      null
    );
  }

  private refreshActivePrompt(): void {
    const step = this.stepSession;
    if (step) {
      const tinTip =
        step.sampledTinGlobalZ !== null
          ? `三角网参考 H=${step.sampledTinGlobalZ.toFixed(3)}m`
          : '该点在三角网外';
      this.host.onPromptChanged(
        `[逐节点高程] 请输入大地高程 H (${tinTip}) 或按 T 采集三角网高程:`,
        [
          { key: 'T', label: '采三角网高程(T)', hint: '采用当前三角网高程' },
          { key: 'ENTER', label: '确认(Enter)', hint: '采用当前推荐值' },
          { key: 'ESC', label: '取消(Esc)', hint: '取消当前采集' },
        ],
        step.source === 'convert_pline' ? 'TO3DPOLY' : 'ELEV'
      );
      return;
    }

    if (this.selectSession) {
      const sel = this.selectSession;
      const sum = this.getSelectionSummary();
      const modeLabel = sel.subMode === 'remove' ? '移出对象' : '选择对象';
      const boxHint =
        sel.forcedBoxMode === 'window'
          ? ' [锁定蓝框W]'
          : sel.forcedBoxMode === 'crossing'
            ? ' [锁定绿框C]'
            : '';
      const keywords: CadCommandKeyword[] = [
        { key: 'W', label: '窗口(W)', hint: '强制蓝框完全包含选择' },
        { key: 'C', label: '窗交(C)', hint: '强制绿框相交即选' },
        { key: 'ALL', label: '全选矢量(ALL)', hint: '全选所有可见高程点与多段线' },
        { key: 'TIN', label: '选整幅三角网(TIN)', hint: '选中当前编辑期整幅三角网以便整网删除' },
        { key: 'P', label: '前次(P)', hint: '恢复上一次选择集' },
        { key: 'L', label: '最新(L)', hint: '选中最新创建的矢量对象' },
        {
          key: sel.subMode === 'remove' ? 'A' : 'R',
          label: sel.subMode === 'remove' ? '切回添加(A)' : '移出(R)',
          hint: '在添加选择与移出选择之间切换（也可按住 Shift）',
        },
        { key: 'U', label: '放弃(U)', hint: '撤销上一次选区增减' },
        {
          key: 'ENTER',
          label: sel.purpose === 'ERASE' ? '确认删除(Enter)' : '确认选集(Enter)',
          hint: sel.purpose === 'ERASE' ? '立即删除全部已选对象' : '完成选择集建立',
        },
        { key: 'ESC', label: '取消(Esc)', hint: '中止当前命令' },
      ];
      this.host.onPromptChanged(
        `${sel.purpose} ${modeLabel}${boxHint} (已选 ${this.formatSelectionBrief(sum)}):`,
        keywords,
        sel.purpose
      );
      return;
    }

    const sess = this.drawSession;
    if (!sess) {
      this.emitIdlePrompt();
      return;
    }

    if (sess.kind === 'POINT') {
      this.host.onPromptChanged(
        'POINT 指定高程点位置（鼠标点击或输入 E,N,H / E,N，右键短按/Enter 结束）:',
        [
          { key: 'ENTER', label: '结束(Enter)', hint: '结束高程点绘制' },
          { key: 'ESC', label: '取消(Esc)', hint: '退出 POINT 命令' },
        ],
        'POINT'
      );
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
        this.host.onPromptChanged(
          'PLINE [圆弧] 指定圆弧端点 或 [直线(L)/闭合(C)/放弃(U)] <完成>:',
          [
            { key: 'L', label: '直线(L)', hint: '切换回直线段' },
            { key: 'C', label: '闭合(C)', hint: '闭合回起点' },
            { key: 'U', label: '放弃(U)', hint: '撤销上一个顶点' },
            { key: 'ENTER', label: '完成(Enter)', hint: '结束绘制' },
            { key: 'ESC', label: '取消(Esc)', hint: '放弃整条多段线' },
          ],
          'PLINE'
        );
        return;
      }
      this.host.onPromptChanged(
        'PLINE 指定下一点 或 [圆弧(A)/长度(L)/闭合(C)/放弃(U)/标高(E)] <完成>:',
        [
          { key: 'A', label: '圆弧(A)', hint: '切换为光滑相切圆弧' },
          { key: 'L', label: '长度(L)', hint: '沿上一段方向延伸指定长度' },
          { key: 'C', label: '闭合(C)', hint: '闭合回起点' },
          { key: 'U', label: '放弃(U)', hint: '撤销上一个顶点' },
          { key: 'E', label: '标高(E)', hint: '修改统一标高' },
          { key: 'ENTER', label: '完成(Enter)', hint: '结束绘制' },
          { key: 'ESC', label: '取消(Esc)', hint: '放弃整条多段线' },
        ],
        'PLINE'
      );
      return;
    }

    if (sess.vertices.length === 0) {
      this.host.onPromptChanged(
        '3DPOLY 指定三维多段线起点 (支持鼠标点击或输入 E,N,H / E,N):',
        [{ key: 'ESC', label: '取消(Esc)', hint: '中止 3DPOLY 命令' }],
        '3DPOLY'
      );
      return;
    }
    this.host.onPromptChanged(
      '3DPOLY 指定直线端点 或 [闭合(C)/放弃(U)] (支持 @dE,dN,dH / @距离<角度 / 直接距离) <完成>:',
      [
        { key: 'C', label: '闭合(C)', hint: '连接回起点形成闭合三维多段线' },
        { key: 'U', label: '放弃(U)', hint: '撤销上一个三维顶点' },
        { key: 'ENTER', label: '完成(Enter)', hint: '结束当前 3DPOLY 绘制' },
        { key: 'ESC', label: '取消(Esc)', hint: '放弃整条三维多段线' },
      ],
      '3DPOLY'
    );
  }

  private emitEntitiesChanged(isMutation: boolean): void {
    this.host.onEntitiesChanged(this.entities, this.selectedEntityId, isMutation);
  }

  private emitSelectionChanged(): void {
    this.host.onSelectionChanged(this.selectionSet, this.getSelectionSummary());
  }

  private emitModeFlags(): void {
    this.host.onModeFlagsChanged({
      ortho: this.orthoEnabled,
      osnap: this.osnapEnabled,
      drawingActive: this.drawSession !== null,
      selectionCommandActive: this.selectSession !== null,
      forcedBoxMode: this.selectSession ? this.selectSession.forcedBoxMode : null,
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

