/**
 * @file kernel_bridge.ts
 * @brief 多平台解耦几何内核通信抽象层与前端高精度调试日志器 (v3.3.0)
 *
 * 第四阶段核心通信能力扩展：
 *   1. 原生文件对话框扩展：`pickOpenDxfFileDialog`（选择甲方 AutoCAD ASCII `.dxf` 矢量/红线图）；
 *   2. 深化工程分析接口：
 *      - `importDxfFile`          ：AutoCAD `.dxf` 双向无损导入与主 RTC 归化；
 *      - `computeStrataEarthwork` ：多地层土石方分层剥离计量与工程造价核算；
 *      - `analyzeHydrology`       ：Priority-Flood 积水坑检测与 D8 坡面流向分析；
 *      - `traceWaterDrop`         ：RK2 连续地表梯度落水点三维径流轨迹追踪；
 *      - `measurePolygonSurface`  ：任意凹凸闭合多边形 3D 贴地斜表面积精密量测。
 */

import {
  BalanceElevationParams,
  BalanceElevationSummary,
  CameraQueryInput,
  DatSummary,
  DecodedHeatmapMeshPacket,
  DecodedPointCloudPacket,
  DecodedTinMeshPacket,
  DxfCadEntityInput,
  DxfExportParams,
  DxfExportSummary,
  DxfImportParams,
  DxfImportResult,
  EarthworkSummary,
  ElevationQueryResult,
  ExcelExportRequest,
  ExcelExportSummary,
  GradingParams,
  GradingSummary,
  GridEarthworkParams,
  GridEarthworkResult,
  HeatmapParams,
  HeatmapSummary,
  HydrologyAnalysisResult,
  HydrologyParams,
  MultiPeriodProfileResult,
  OctreeSummary,
  ProfileSampleParams,
  RayHitResult,
  SectionEarthworkParams,
  SectionEarthworkResult,
  SjwExportSummary,
  SjwImportSummary,
  SlopeStageSpec,
  SlotId,
  StrataEarthworkParams,
  StrataEarthworkResult,
  StratumLayerInput,
  SurfaceMeasureSummary,
  TinSummary,
  VisibleOctreeNodesResult,
  WaterDropParams,
  WaterDropTraceResult,
  decodeHeatmapBinaryPacket,
  decodePointCloudPacket,
  decodeTinMeshPacket,
} from '../types/geo_protocol';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export type LazyLogMessage = string | (() => string);

interface PendingBootLog {
  level: LogLevel;
  module: string;
  message: string;
  timestamp: string;
}

export function formatLocalTimestamp(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}.${ms}`;
}

export function formatErrorDetails(err: unknown): string {
  if (err instanceof Error) {
    const parts: string[] = [`${err.name}: ${err.message}`];
    if (err.stack) parts.push(`堆栈信息:\n${err.stack}`);
    const errWithCause = err as Error & { cause?: unknown };
    if (typeof errWithCause.cause !== 'undefined') {
      parts.push(`底层原因(cause): ${formatErrorDetails(errWithCause.cause)}`);
    }
    return parts.join(' | ');
  }
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export class FrontendDebugLogger {
  private bridge: IGeoKernelBridge | null = null;
  private initialized = false;
  private debugEnabled = false;
  private isForwarding = false;
  private readonly bootQueue: PendingBootLog[] = [];
  private readonly maxBootQueueSize = 128;

  constructor() {
    const importMeta = import.meta as unknown as { env?: { DEV?: boolean } };
    this.debugEnabled = importMeta.env?.DEV === true;
  }

  isEnabled(): boolean {
    return this.debugEnabled;
  }

  async initWithBridge(bridge: IGeoKernelBridge): Promise<void> {
    this.bridge = bridge;
    try {
      this.debugEnabled = await bridge.isDebugMode();
    } catch {
      this.debugEnabled = false;
    }
    this.initialized = true;

    if (!this.debugEnabled) {
      this.bootQueue.length = 0;
      return;
    }

    while (this.bootQueue.length > 0) {
      const item = this.bootQueue.shift();
      if (item) {
        this.emitToConsole(item.timestamp, item.level, item.module, item.message);
        void this.forwardToBackend(
          item.level,
          item.module,
          `[启动缓冲 @ ${item.timestamp}] ${item.message}`
        );
      }
    }

    this.info(
      'LOGGER',
      () => `前端高精度调试日志器初始化完成 | 通信后端: ${bridge.backendName} | 调试模式: 已开启`
    );
  }

  debug(module: string, msgOrFn: LazyLogMessage): void {
    this.log('DEBUG', module, msgOrFn);
  }

  info(module: string, msgOrFn: LazyLogMessage): void {
    this.log('INFO', module, msgOrFn);
  }

  warn(module: string, msgOrFn: LazyLogMessage, err?: unknown): void {
    if (!this.shouldCapture()) return;
    const base = typeof msgOrFn === 'function' ? msgOrFn() : msgOrFn;
    const fullMsg =
      typeof err !== 'undefined' ? `${base} | 详情: ${formatErrorDetails(err)}` : base;
    this.dispatch('WARN', module, fullMsg);
  }

  error(module: string, msgOrFn: LazyLogMessage, err?: unknown): void {
    if (!this.shouldCapture()) return;
    const base = typeof msgOrFn === 'function' ? msgOrFn() : msgOrFn;
    const fullMsg =
      typeof err !== 'undefined' ? `${base} | 异常详情: ${formatErrorDetails(err)}` : base;
    this.dispatch('ERROR', module, fullMsg);
  }

  private log(level: LogLevel, module: string, msgOrFn: LazyLogMessage): void {
    if (!this.shouldCapture()) return;
    const message = typeof msgOrFn === 'function' ? msgOrFn() : msgOrFn;
    this.dispatch(level, module, message);
  }

  private shouldCapture(): boolean {
    return this.debugEnabled || !this.initialized;
  }

  private dispatch(level: LogLevel, module: string, message: string): void {
    const ts = formatLocalTimestamp();
    if (!this.initialized) {
      if (this.bootQueue.length < this.maxBootQueueSize) {
        this.bootQueue.push({ level, module, message, timestamp: ts });
      }
      if (this.debugEnabled) {
        this.emitToConsole(ts, level, module, message);
      }
      return;
    }
    if (!this.debugEnabled) return;
    this.emitToConsole(ts, level, module, message);
    void this.forwardToBackend(level, module, message);
  }

  private emitToConsole(
    ts: string,
    level: LogLevel,
    module: string,
    message: string
  ): void {
    const line = `[${ts}] [${level}] [FE:${module}] ${message}`;
    if (level === 'DEBUG') console.debug(line);
    else if (level === 'INFO') console.info(line);
    else if (level === 'WARN') console.warn(line);
    else console.error(line);
  }

  private async forwardToBackend(
    level: LogLevel,
    module: string,
    message: string
  ): Promise<void> {
    if (!this.bridge || !this.debugEnabled || this.isForwarding) return;
    this.isForwarding = true;
    try {
      await this.bridge.writeDebugLog(level, module, message);
    } catch {
      // 忽略日志通道次生错误
    } finally {
      this.isForwarding = false;
    }
  }
}

export const frontendLogger = new FrontendDebugLogger();

/**
 * 空间几何内核与工程文件系统跨平台异步通信契约接口 (v3.3.0)
 */
export interface IGeoKernelBridge {
  readonly backendName: string;

  isDebugMode(): Promise<boolean>;
  writeDebugLog(level: LogLevel, module: string, message: string): Promise<void>;

  pickOpenProjectDialog(title: string): Promise<string | null>;
  pickSaveProjectDialog(title: string, defaultFileName?: string): Promise<string | null>;
  saveProjectFile(filePath: string, content: string): Promise<number>;
  readProjectFile(filePath: string): Promise<string>;

  pickDatFilesDialog(title: string, allowMultiple?: boolean): Promise<string[]>;
  pickDatFileDialog(title: string): Promise<string | null>;
  pickSjwFilesDialog(title: string, allowMultiple?: boolean): Promise<string[]>;
  pickOpenDxfFileDialog(title: string): Promise<string | null>;
  pickSaveSjwFileDialog(title: string, defaultFileName?: string): Promise<string | null>;
  pickSaveDxfFileDialog(title: string, defaultFileName?: string): Promise<string | null>;
  pickSaveXlsxFileDialog(title: string, defaultFileName?: string): Promise<string | null>;

  createPeriodSlot(): Promise<SlotId>;
  removePeriodSlot(slot: SlotId): Promise<void>;
  clearAllPeriods(): Promise<void>;
  listPeriodSlots(): Promise<SlotId[]>;

  loadDatFile(slot: SlotId, filePath: string, coordOrder: 0 | 1): Promise<DatSummary>;
  loadSjwFile(slot: SlotId, filePath: string, tileSize?: number): Promise<SjwImportSummary>;
  exportSjwFile(slot: SlotId, filePath: string): Promise<SjwExportSummary>;
  buildOctree(slot: SlotId): Promise<OctreeSummary>;
  buildTin(
    slot: SlotId,
    decimationGridSize: number,
    tileSize: number,
    maxEdgeLength?: number
  ): Promise<TinSummary>;

  queryVisibleOctreeNodes(
    slot: SlotId,
    query: CameraQueryInput
  ): Promise<VisibleOctreeNodesResult>;
  fetchOctreeNodePacket(slot: SlotId, nodeId: number): Promise<DecodedPointCloudPacket>;
  getDirtyTinTiles(slot: SlotId): Promise<number[]>;
  fetchTinTilePacket(
    slot: SlotId,
    tileIndex: number,
    clearDirtyFlag: boolean
  ): Promise<DecodedTinMeshPacket>;

  queryElevationAt(
    slot: SlotId,
    localX: number,
    localY: number
  ): Promise<ElevationQueryResult | null>;
  pickTinByRay(
    slot: SlotId,
    rayOrigin: [number, number, number],
    rayDir: [number, number, number]
  ): Promise<RayHitResult>;
  selectTinTrianglesInFrustum(
    slot: SlotId,
    frustumPlanes: number[][],
    crossingMode: boolean,
    maxResults?: number
  ): Promise<number[]>;
  getTinTrianglesXyz(slot: SlotId, triangleIds: number[]): Promise<number[]>;

  flipTinEdge(
    slot: SlotId,
    triangleId: number,
    edgeSlot: number,
    forceFlip: boolean
  ): Promise<void>;
  modifyVertexElevation(slot: SlotId, vertexId: number, newLocalZ: number): Promise<void>;
  insertVertex(
    slot: SlotId,
    localXyz: [number, number, number],
    codeId: number
  ): Promise<number>;
  insertBreakline(
    slot: SlotId,
    polyline: Array<[number, number, number]>,
    codeId: number,
    interpolateZFromTin: boolean
  ): Promise<void>;
  deleteVertex(slot: SlotId, vertexId: number): Promise<void>;
  deleteTinTriangles(slot: SlotId, triangleIds: number[]): Promise<number>;
  clearTinSurface(slot: SlotId): Promise<void>;
  clipByPolygon(
    slot: SlotId,
    polygon: Array<[number, number, number]>,
    keepInside: boolean
  ): Promise<void>;
  undoTin(slot: SlotId): Promise<void>;
  redoTin(slot: SlotId): Promise<void>;
  getHistoryState(slot: SlotId): Promise<{ canUndo: boolean; canRedo: boolean }>;

  computeEarthworkExact(
    period1Slot: SlotId,
    period2Slot: SlotId,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<EarthworkSummary>;
  computeEarthworkGrid(
    period1Slot: SlotId,
    period2Slot: SlotId,
    gridStep: number,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<EarthworkSummary>;
  computeEarthworkGridCells(
    period1Slot: SlotId,
    period2Slot: SlotId,
    params: GridEarthworkParams,
    roiPolygon?: Array<[number, number, number]>,
    maxDetailCells?: number
  ): Promise<GridEarthworkResult>;
  computeEarthworkSections(
    period1Slot: SlotId,
    period2Slot: SlotId,
    alignmentPolyline: Array<[number, number, number]>,
    params: SectionEarthworkParams
  ): Promise<SectionEarthworkResult>;
  solveBalanceElevation(
    terrainSlot: SlotId,
    params: BalanceElevationParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<BalanceElevationSummary>;
  computeSlopeGrading(
    originalSlot: SlotId,
    basePolygon: Array<[number, number, number]>,
    stages: SlopeStageSpec[],
    params: GradingParams,
    generateMergedTerrain: boolean
  ): Promise<GradingSummary>;

  /** 第三阶段：核验与行业交付 */
  sampleMultiPeriodProfile(
    slotIds: SlotId[],
    polyline: Array<[number, number, number]>,
    params: ProfileSampleParams
  ): Promise<MultiPeriodProfileResult>;
  generateCutFillHeatmap(
    period1Slot: SlotId,
    period2Slot: SlotId,
    params: HeatmapParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<HeatmapSummary>;
  fetchLastHeatmapBinary(): Promise<DecodedHeatmapMeshPacket>;
  exportDxfFile(
    filePath: string,
    baseTinSlot: number,
    params: DxfExportParams,
    cadEntities: DxfCadEntityInput[]
  ): Promise<DxfExportSummary>;
  exportXlsxReport(filePath: string, request: ExcelExportRequest): Promise<ExcelExportSummary>;

  /** 第四阶段：DXF 双向导入、多地层土石方剥离、水文排水与 3D 表面积量测 */
  importDxfFile(filePath: string, params: DxfImportParams): Promise<DxfImportResult>;
  computeStrataEarthwork(
    period1Slot: SlotId,
    period2Slot: SlotId,
    layers: StratumLayerInput[],
    params: StrataEarthworkParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<StrataEarthworkResult>;
  analyzeHydrology(
    terrainSlot: SlotId,
    params: HydrologyParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<HydrologyAnalysisResult>;
  traceWaterDrop(
    terrainSlot: SlotId,
    startLocalXyz: [number, number, number],
    params: WaterDropParams
  ): Promise<WaterDropTraceResult>;
  measurePolygonSurface(
    terrainSlot: SlotId,
    polygon: Array<[number, number, number]>
  ): Promise<SurfaceMeasureSummary>;
}

// ==============================================================================
// 实现 1：Tauri v2 原生桌面桥接器 (v3.3.0)
// ==============================================================================
export class TauriNativeKernelBridge implements IGeoKernelBridge {
  readonly backendName = 'Tauri v2 Native C++20 Kernel v3.3';
  private fetchSeq = 0;

  private buildGeoTileUrl(path: string, queryParams?: Record<string, string | number>): string {
    const isWindows = /windows/i.test(navigator.userAgent);
    const origin = isWindows ? 'http://geotile.localhost' : 'geotile://localhost';
    const params = new URLSearchParams();
    if (queryParams) {
      for (const [k, v] of Object.entries(queryParams)) {
        params.set(k, String(v));
      }
    }
    params.set('_seq', String(++this.fetchSeq));
    return `${origin}${path}?${params.toString()}`;
  }

  private async invokeCmd<T>(
    cmd: string,
    args?: Record<string, unknown>,
    skipLog = false
  ): Promise<T> {
    const logOn = !skipLog && frontendLogger.isEnabled();
    const startMs = logOn ? performance.now() : 0;
    if (logOn) {
      frontendLogger.debug(
        'IPC',
        () => `调用原生命令 ${cmd} | 参数: ${JSON.stringify(args ?? {})}`
      );
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const res = await invoke<T>(cmd, args);
      if (logOn) {
        const costMs = (performance.now() - startMs).toFixed(2);
        frontendLogger.debug('IPC', () => `命令 ${cmd} 执行成功 (耗时 ${costMs} ms)`);
      }
      return res;
    } catch (err) {
      if (!skipLog) {
        const costMs = logOn ? (performance.now() - startMs).toFixed(2) : '0.00';
        frontendLogger.error('IPC', () => `原生命令 ${cmd} 执行失败 (耗时 ${costMs} ms)`, err);
      }
      throw err;
    }
  }

  async isDebugMode(): Promise<boolean> {
    try {
      return await this.invokeCmd<boolean>('cmd_is_debug_mode', undefined, true);
    } catch {
      return false;
    }
  }

  async writeDebugLog(level: LogLevel, module: string, message: string): Promise<void> {
    if (!frontendLogger.isEnabled()) return;
    await this.invokeCmd<void>('cmd_write_frontend_log', { level, module, message }, true);
  }

  async pickOpenProjectDialog(title: string): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      title,
      multiple: false,
      filters: [
        { name: 'GeoStudio 3D 工程文件 (*.geoproj)', extensions: ['geoproj'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    return typeof selected === 'string' && selected.trim().length > 0 ? selected.trim() : null;
  }

  async pickSaveProjectDialog(
    title: string,
    defaultFileName = '未命名土方工程.geoproj'
  ): Promise<string | null> {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const selected = await save({
      title,
      defaultPath: defaultFileName,
      filters: [{ name: 'GeoStudio 3D 工程文件 (*.geoproj)', extensions: ['geoproj'] }],
    });
    if (typeof selected === 'string' && selected.trim().length > 0) {
      const trimmed = selected.trim();
      return trimmed.toLowerCase().endsWith('.geoproj') ? trimmed : `${trimmed}.geoproj`;
    }
    return null;
  }

  async saveProjectFile(filePath: string, content: string): Promise<number> {
    return this.invokeCmd<number>('cmd_save_project_file', { filePath, content });
  }

  async readProjectFile(filePath: string): Promise<string> {
    return this.invokeCmd<string>('cmd_read_project_file', { filePath });
  }

  async pickDatFilesDialog(title: string, allowMultiple = true): Promise<string[]> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      title,
      multiple: allowMultiple,
      filters: [
        {
          name: '测绘点云与三角网 (*.dat, *.sjw, *.txt, *.csv)',
          extensions: ['dat', 'sjw', 'SJW', 'txt', 'csv'],
        },
        { name: '点云数据 (*.dat, *.txt, *.csv)', extensions: ['dat', 'txt', 'csv'] },
        { name: '三角网文件 (*.sjw)', extensions: ['sjw', 'SJW'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (Array.isArray(selected)) {
      return selected.filter((p): p is string => typeof p === 'string' && p.length > 0);
    }
    return typeof selected === 'string' && selected.length > 0 ? [selected] : [];
  }

  async pickDatFileDialog(title: string): Promise<string | null> {
    const files = await this.pickDatFilesDialog(title, false);
    return files.length > 0 ? files[0] : null;
  }

  async pickSjwFilesDialog(title: string, allowMultiple = true): Promise<string[]> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      title,
      multiple: allowMultiple,
      filters: [
        { name: '测绘三角网文件 (*.sjw)', extensions: ['sjw', 'SJW'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (Array.isArray(selected)) {
      return selected.filter((p): p is string => typeof p === 'string' && p.length > 0);
    }
    return typeof selected === 'string' && selected.length > 0 ? [selected] : [];
  }

  async pickOpenDxfFileDialog(title: string): Promise<string | null> {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      title,
      multiple: false,
      filters: [
        { name: 'AutoCAD ASCII 图纸 (*.dxf)', extensions: ['dxf', 'DXF'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    return typeof selected === 'string' && selected.trim().length > 0 ? selected.trim() : null;
  }

  async pickSaveSjwFileDialog(
    title: string,
    defaultFileName = '导出三角网.sjw'
  ): Promise<string | null> {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const selected = await save({
      title,
      defaultPath: defaultFileName,
      filters: [{ name: '测绘三角网文件 (*.sjw)', extensions: ['sjw', 'SJW'] }],
    });
    return typeof selected === 'string' && selected.trim().length > 0 ? selected.trim() : null;
  }

  async pickSaveDxfFileDialog(
    title: string,
    defaultFileName = '土方工程成果图.dxf'
  ): Promise<string | null> {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const selected = await save({
      title,
      defaultPath: defaultFileName,
      filters: [{ name: 'AutoCAD 分层图纸 (*.dxf)', extensions: ['dxf', 'DXF'] }],
    });
    if (typeof selected === 'string' && selected.trim().length > 0) {
      const trimmed = selected.trim();
      return trimmed.toLowerCase().endsWith('.dxf') ? trimmed : `${trimmed}.dxf`;
    }
    return null;
  }

  async pickSaveXlsxFileDialog(
    title: string,
    defaultFileName = '土方工程计算书.xlsx'
  ): Promise<string | null> {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const selected = await save({
      title,
      defaultPath: defaultFileName,
      filters: [{ name: 'Microsoft Excel 工作簿 (*.xlsx)', extensions: ['xlsx'] }],
    });
    if (typeof selected === 'string' && selected.trim().length > 0) {
      const trimmed = selected.trim();
      return trimmed.toLowerCase().endsWith('.xlsx') ? trimmed : `${trimmed}.xlsx`;
    }
    return null;
  }

  async createPeriodSlot(): Promise<SlotId> {
    return this.invokeCmd<SlotId>('cmd_create_period_slot');
  }
  async removePeriodSlot(slot: SlotId): Promise<void> {
    await this.invokeCmd<void>('cmd_remove_period_slot', { slot });
  }
  async clearAllPeriods(): Promise<void> {
    await this.invokeCmd<void>('cmd_clear_all_periods');
  }
  async listPeriodSlots(): Promise<SlotId[]> {
    return this.invokeCmd<SlotId[]>('cmd_list_period_slots');
  }
  async loadDatFile(slot: SlotId, filePath: string, coordOrder: 0 | 1): Promise<DatSummary> {
    return this.invokeCmd<DatSummary>('cmd_load_dat', { slot, filePath, coordOrder });
  }
  async loadSjwFile(slot: SlotId, filePath: string, tileSize = 128.0): Promise<SjwImportSummary> {
    return this.invokeCmd<SjwImportSummary>('cmd_load_sjw', { slot, filePath, tileSize });
  }
  async exportSjwFile(slot: SlotId, filePath: string): Promise<SjwExportSummary> {
    return this.invokeCmd<SjwExportSummary>('cmd_export_sjw', { slot, filePath });
  }
  async buildOctree(slot: SlotId): Promise<OctreeSummary> {
    return this.invokeCmd<OctreeSummary>('cmd_build_octree', { slot });
  }
  async buildTin(
    slot: SlotId,
    decimationGridSize: number,
    tileSize: number,
    maxEdgeLength = 0
  ): Promise<TinSummary> {
    return this.invokeCmd<TinSummary>('cmd_build_tin', {
      slot,
      decimationGridSize,
      tileSize,
      maxEdgeLength,
    });
  }
  async queryVisibleOctreeNodes(
    slot: SlotId,
    query: CameraQueryInput
  ): Promise<VisibleOctreeNodesResult> {
    return this.invokeCmd<VisibleOctreeNodesResult>(
      'cmd_query_visible_octree_nodes',
      { slot, query },
      true
    );
  }
  async fetchOctreeNodePacket(slot: SlotId, nodeId: number): Promise<DecodedPointCloudPacket> {
    const url = this.buildGeoTileUrl(`/octree/${slot}/${nodeId}`);
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`拉取八叉树节点 #${nodeId} 失败 (HTTP ${response.status}): ${await response.text()}`);
    }
    return decodePointCloudPacket(await response.arrayBuffer());
  }
  async getDirtyTinTiles(slot: SlotId): Promise<number[]> {
    return this.invokeCmd<number[]>('cmd_get_dirty_tin_tiles', { slot });
  }
  async fetchTinTilePacket(
    slot: SlotId,
    tileIndex: number,
    clearDirtyFlag: boolean
  ): Promise<DecodedTinMeshPacket> {
    const url = this.buildGeoTileUrl(`/tin/${slot}/${tileIndex}`, { clear: clearDirtyFlag ? 1 : 0 });
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`拉取三角网瓦片 #${tileIndex} 失败 (HTTP ${response.status}): ${await response.text()}`);
    }
    return decodeTinMeshPacket(await response.arrayBuffer());
  }
  async queryElevationAt(
    slot: SlotId,
    localX: number,
    localY: number
  ): Promise<ElevationQueryResult | null> {
    return this.invokeCmd<ElevationQueryResult | null>('cmd_query_elevation', {
      slot,
      localX,
      localY,
    });
  }
  async pickTinByRay(
    slot: SlotId,
    rayOrigin: [number, number, number],
    rayDir: [number, number, number]
  ): Promise<RayHitResult> {
    return this.invokeCmd<RayHitResult>('cmd_pick_tin_ray', { slot, rayOrigin, rayDir }, true);
  }
  async selectTinTrianglesInFrustum(
    slot: SlotId,
    frustumPlanes: number[][],
    crossingMode: boolean,
    maxResults = 100000
  ): Promise<number[]> {
    return this.invokeCmd<number[]>('cmd_select_tin_triangles_frustum', {
      slot,
      frustumPlanes,
      crossingMode,
      maxResults,
    });
  }
  async getTinTrianglesXyz(slot: SlotId, triangleIds: number[]): Promise<number[]> {
    return this.invokeCmd<number[]>('cmd_get_tin_triangles_xyz', { slot, triangleIds }, true);
  }
  async flipTinEdge(
    slot: SlotId,
    triangleId: number,
    edgeSlot: number,
    forceFlip: boolean
  ): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_flip_edge', { slot, triangleId, edgeSlot, forceFlip });
  }
  async modifyVertexElevation(slot: SlotId, vertexId: number, newLocalZ: number): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_modify_vertex_z', { slot, vertexId, newLocalZ });
  }
  async insertVertex(
    slot: SlotId,
    localXyz: [number, number, number],
    codeId: number
  ): Promise<number> {
    return this.invokeCmd<number>('cmd_tin_insert_vertex', { slot, localXyz, codeId });
  }
  async insertBreakline(
    slot: SlotId,
    polyline: Array<[number, number, number]>,
    codeId: number,
    interpolateZFromTin: boolean
  ): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_insert_breakline', {
      slot,
      polyline,
      codeId,
      interpolateZFromTin,
    });
  }
  async deleteVertex(slot: SlotId, vertexId: number): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_delete_vertex', { slot, vertexId });
  }
  async deleteTinTriangles(slot: SlotId, triangleIds: number[]): Promise<number> {
    return this.invokeCmd<number>('cmd_tin_delete_triangles', { slot, triangleIds });
  }
  async clearTinSurface(slot: SlotId): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_clear', { slot });
  }
  async clipByPolygon(
    slot: SlotId,
    polygon: Array<[number, number, number]>,
    keepInside: boolean
  ): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_clip_polygon', { slot, polygon, keepInside });
  }
  async undoTin(slot: SlotId): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_undo', { slot });
  }
  async redoTin(slot: SlotId): Promise<void> {
    await this.invokeCmd<void>('cmd_tin_redo', { slot });
  }
  async getHistoryState(slot: SlotId): Promise<{ canUndo: boolean; canRedo: boolean }> {
    return this.invokeCmd<{ canUndo: boolean; canRedo: boolean }>('cmd_tin_get_history_state', {
      slot,
    });
  }
  async computeEarthworkExact(
    period1Slot: SlotId,
    period2Slot: SlotId,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<EarthworkSummary> {
    return this.invokeCmd<EarthworkSummary>('cmd_compute_earthwork_exact', {
      period1Slot,
      period2Slot,
      roiPolygon: roiPolygon ?? [],
    });
  }
  async computeEarthworkGrid(
    period1Slot: SlotId,
    period2Slot: SlotId,
    gridStep: number,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<EarthworkSummary> {
    return this.invokeCmd<EarthworkSummary>('cmd_compute_earthwork_grid', {
      period1Slot,
      period2Slot,
      gridStep,
      roiPolygon: roiPolygon ?? [],
    });
  }
  async computeEarthworkGridCells(
    period1Slot: SlotId,
    period2Slot: SlotId,
    params: GridEarthworkParams,
    roiPolygon?: Array<[number, number, number]>,
    maxDetailCells = 20000
  ): Promise<GridEarthworkResult> {
    return this.invokeCmd<GridEarthworkResult>('cmd_compute_earthwork_grid_cells', {
      period1Slot,
      period2Slot,
      roiPolygon: roiPolygon ?? [],
      params: { ...params, threadCount: params.threadCount ?? 0 },
      maxDetailCells,
    });
  }
  async computeEarthworkSections(
    period1Slot: SlotId,
    period2Slot: SlotId,
    alignmentPolyline: Array<[number, number, number]>,
    params: SectionEarthworkParams
  ): Promise<SectionEarthworkResult> {
    return this.invokeCmd<SectionEarthworkResult>('cmd_compute_earthwork_sections', {
      period1Slot,
      period2Slot,
      alignmentPolyline,
      params: { ...params, threadCount: params.threadCount ?? 0 },
    });
  }
  async solveBalanceElevation(
    terrainSlot: SlotId,
    params: BalanceElevationParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<BalanceElevationSummary> {
    return this.invokeCmd<BalanceElevationSummary>('cmd_solve_balance_elevation', {
      terrainSlot,
      roiPolygon: roiPolygon ?? [],
      params: {
        cutToFillRatio: params.cutToFillRatio,
        targetNetVolumeM3: params.targetNetVolumeM3,
        elevationToleranceM: params.elevationToleranceM ?? 1e-4,
        maxIterations: params.maxIterations ?? 64,
        threadCount: params.threadCount ?? 0,
      },
    });
  }
  async computeSlopeGrading(
    originalSlot: SlotId,
    basePolygon: Array<[number, number, number]>,
    stages: SlopeStageSpec[],
    params: GradingParams,
    generateMergedTerrain: boolean
  ): Promise<GradingSummary> {
    return this.invokeCmd<GradingSummary>('cmd_compute_slope_grading', {
      originalSlot,
      basePolygon,
      stages,
      params,
      generateMergedTerrain,
    });
  }
  async sampleMultiPeriodProfile(
    slotIds: SlotId[],
    polyline: Array<[number, number, number]>,
    params: ProfileSampleParams
  ): Promise<MultiPeriodProfileResult> {
    return this.invokeCmd<MultiPeriodProfileResult>('cmd_sample_multi_period_profile', {
      slotIds,
      polyline,
      params: {
        sampleStepM: params.sampleStepM,
        includePolylineVertices: params.includePolylineVertices,
        maxSamples: params.maxSamples ?? 4096,
        threadCount: params.threadCount ?? 0,
      },
    });
  }
  async generateCutFillHeatmap(
    period1Slot: SlotId,
    period2Slot: SlotId,
    params: HeatmapParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<HeatmapSummary> {
    return this.invokeCmd<HeatmapSummary>('cmd_generate_cutfill_heatmap', {
      period1Slot,
      period2Slot,
      roiPolygon: roiPolygon ?? [],
      params: {
        gridStepM: params.gridStepM,
        maxGridCells: params.maxGridCells ?? 90000,
        zeroBandThresholdM: params.zeroBandThresholdM,
        zLiftM: params.zLiftM ?? 0.08,
        useUniformDesignElevation: params.useUniformDesignElevation,
        designElevationLocalZ: params.designElevationLocalZ,
        threadCount: params.threadCount ?? 0,
      },
    });
  }
  async fetchLastHeatmapBinary(): Promise<DecodedHeatmapMeshPacket> {
    const url = this.buildGeoTileUrl('/heatmap/latest');
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`拉取 3D 热力图失败 (HTTP ${response.status}): ${await response.text()}`);
    }
    return decodeHeatmapBinaryPacket(await response.arrayBuffer());
  }
  async exportDxfFile(
    filePath: string,
    baseTinSlot: number,
    params: DxfExportParams,
    cadEntities: DxfCadEntityInput[]
  ): Promise<DxfExportSummary> {
    return this.invokeCmd<DxfExportSummary>('cmd_export_dxf', {
      filePath,
      baseTinSlot,
      params,
      cadEntities,
    });
  }
  async exportXlsxReport(
    filePath: string,
    request: ExcelExportRequest
  ): Promise<ExcelExportSummary> {
    return this.invokeCmd<ExcelExportSummary>('cmd_export_xlsx_report', { filePath, request });
  }
  async importDxfFile(filePath: string, params: DxfImportParams): Promise<DxfImportResult> {
    return this.invokeCmd<DxfImportResult>('cmd_import_dxf', {
      filePath,
      params: {
        arcTessellateStepM: params.arcTessellateStepM,
        importPoints: params.importPoints,
        importPolylines: params.importPolylines,
        layerFilter: params.layerFilter,
        maxEntities: params.maxEntities ?? 50000,
      },
    });
  }
  async computeStrataEarthwork(
    period1Slot: SlotId,
    period2Slot: SlotId,
    layers: StratumLayerInput[],
    params: StrataEarthworkParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<StrataEarthworkResult> {
    return this.invokeCmd<StrataEarthworkResult>('cmd_compute_strata_earthwork', {
      period1Slot,
      period2Slot,
      roiPolygon: roiPolygon ?? [],
      layers,
      params: { ...params, threadCount: params.threadCount ?? 0 },
    });
  }
  async analyzeHydrology(
    terrainSlot: SlotId,
    params: HydrologyParams,
    roiPolygon?: Array<[number, number, number]>
  ): Promise<HydrologyAnalysisResult> {
    return this.invokeCmd<HydrologyAnalysisResult>('cmd_analyze_hydrology', {
      terrainSlot,
      roiPolygon: roiPolygon ?? [],
      params: {
        gridStepM: params.gridStepM,
        maxGridCells: params.maxGridCells ?? 90000,
        minPondDepthM: params.minPondDepthM,
        minPondAreaM2: params.minPondAreaM2,
        maxFlowArrows: params.maxFlowArrows ?? 3500,
        threadCount: params.threadCount ?? 0,
      },
    });
  }
  async traceWaterDrop(
    terrainSlot: SlotId,
    startLocalXyz: [number, number, number],
    params: WaterDropParams
  ): Promise<WaterDropTraceResult> {
    return this.invokeCmd<WaterDropTraceResult>('cmd_trace_water_drop', {
      terrainSlot,
      startLocalXyz,
      params: {
        stepLengthM: params.stepLengthM,
        maxSteps: params.maxSteps ?? 2000,
        minSlopeRatio: params.minSlopeRatio ?? 1e-4,
      },
    });
  }
  async measurePolygonSurface(
    terrainSlot: SlotId,
    polygon: Array<[number, number, number]>
  ): Promise<SurfaceMeasureSummary> {
    return this.invokeCmd<SurfaceMeasureSummary>('cmd_measure_polygon_surface', {
      terrainSlot,
      polygon,
    });
  }
}

// ==============================================================================
// 实现 2：Web HTTP/Binary 远程计算服务器桥接器 (v3.3.0)
// ==============================================================================
export class HttpBinaryKernelBridge implements IGeoKernelBridge {
  readonly backendName = 'Web Remote C++20 Compute Server v3.3';
  private readonly baseUrl: string;
  private readonly browserStoragePrefix = 'geostudio3d_project_';

  constructor(baseUrl = '/api/geokernel') {
    this.baseUrl = baseUrl;
  }

  async isDebugMode(): Promise<boolean> {
    const importMeta = import.meta as unknown as { env?: { DEV?: boolean } };
    return importMeta.env?.DEV === true;
  }
  async writeDebugLog(_level: LogLevel, _module: string, _message: string): Promise<void> {}

  private async postJson<T>(endpoint: string, body: unknown): Promise<T> {
    const resp = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error(await resp.text());
    return (await resp.json()) as T;
  }

  async pickOpenProjectDialog(title: string): Promise<string | null> {
    const raw = window.prompt(`${title} — 请输入工程标识名 (.geoproj):`);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }
  async pickSaveProjectDialog(title: string, defaultFileName = '未命名土方工程.geoproj'): Promise<string | null> {
    const raw = window.prompt(`${title} — 请输入保存工程名称:`, defaultFileName);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }
  async saveProjectFile(filePath: string, content: string): Promise<number> {
    window.localStorage.setItem(`${this.browserStoragePrefix}${filePath}`, content);
    return content.length;
  }
  async readProjectFile(filePath: string): Promise<string> {
    const saved = window.localStorage.getItem(`${this.browserStoragePrefix}${filePath}`);
    if (!saved) throw new Error(`未找到工程文件: ${filePath}`);
    return saved;
  }
  async pickDatFilesDialog(title: string, allowMultiple = true): Promise<string[]> {
    const raw = window.prompt(`${title}${allowMultiple ? '（多个路径用分号分隔）' : ''}:`);
    return raw ? raw.split(';').map((s) => s.trim()).filter(Boolean) : [];
  }
  async pickDatFileDialog(title: string): Promise<string | null> {
    const list = await this.pickDatFilesDialog(title, false);
    return list[0] ?? null;
  }
  async pickSjwFilesDialog(title: string, allowMultiple = true): Promise<string[]> {
    return this.pickDatFilesDialog(title, allowMultiple);
  }
  async pickOpenDxfFileDialog(title: string): Promise<string | null> {
    const raw = window.prompt(`${title} — 请输入服务器侧 .dxf 文件路径:`);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }
  async pickSaveSjwFileDialog(title: string, defaultFileName = '导出三角网.sjw'): Promise<string | null> {
    const raw = window.prompt(`${title}:`, defaultFileName);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }
  async pickSaveDxfFileDialog(title: string, defaultFileName = '土方工程成果图.dxf'): Promise<string | null> {
    const raw = window.prompt(`${title}:`, defaultFileName);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }
  async pickSaveXlsxFileDialog(title: string, defaultFileName = '土方工程计算书.xlsx'): Promise<string | null> {
    const raw = window.prompt(`${title}:`, defaultFileName);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  }
  async createPeriodSlot(): Promise<SlotId> { return this.postJson<SlotId>('/periods/create', {}); }
  async removePeriodSlot(slot: SlotId): Promise<void> { await this.postJson<void>('/periods/remove', { slot }); }
  async clearAllPeriods(): Promise<void> { await this.postJson<void>('/periods/clear', {}); }
  async listPeriodSlots(): Promise<SlotId[]> { return this.postJson<SlotId[]>('/periods/list', {}); }
  async loadDatFile(slot: SlotId, filePath: string, coordOrder: 0 | 1): Promise<DatSummary> {
    return this.postJson<DatSummary>('/load_dat', { slot, filePath, coordOrder });
  }
  async loadSjwFile(slot: SlotId, filePath: string, tileSize = 128.0): Promise<SjwImportSummary> {
    return this.postJson<SjwImportSummary>('/load_sjw', { slot, filePath, tileSize });
  }
  async exportSjwFile(slot: SlotId, filePath: string): Promise<SjwExportSummary> {
    return this.postJson<SjwExportSummary>('/export_sjw', { slot, filePath });
  }
  async buildOctree(slot: SlotId): Promise<OctreeSummary> {
    return this.postJson<OctreeSummary>('/build_octree', { slot });
  }
  async buildTin(slot: SlotId, decimationGridSize: number, tileSize: number, maxEdgeLength = 0): Promise<TinSummary> {
    return this.postJson<TinSummary>('/build_tin', { slot, decimationGridSize, tileSize, maxEdgeLength });
  }
  async queryVisibleOctreeNodes(slot: SlotId, query: CameraQueryInput): Promise<VisibleOctreeNodesResult> {
    return this.postJson<VisibleOctreeNodesResult>('/octree/visible', { slot, query });
  }
  async fetchOctreeNodePacket(slot: SlotId, nodeId: number): Promise<DecodedPointCloudPacket> {
    const resp = await fetch(`${this.baseUrl}/octree/packet/${slot}/${nodeId}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(await resp.text());
    return decodePointCloudPacket(await resp.arrayBuffer());
  }
  async getDirtyTinTiles(slot: SlotId): Promise<number[]> {
    return this.postJson<number[]>('/tin/dirty_tiles', { slot });
  }
  async fetchTinTilePacket(slot: SlotId, tileIndex: number, clearDirtyFlag: boolean): Promise<DecodedTinMeshPacket> {
    const resp = await fetch(`${this.baseUrl}/tin/packet/${slot}/${tileIndex}?clear=${clearDirtyFlag ? 1 : 0}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(await resp.text());
    return decodeTinMeshPacket(await resp.arrayBuffer());
  }
  async queryElevationAt(slot: SlotId, localX: number, localY: number): Promise<ElevationQueryResult | null> {
    return this.postJson<ElevationQueryResult | null>('/tin/elevation', { slot, localX, localY });
  }
  async pickTinByRay(slot: SlotId, rayOrigin: [number, number, number], rayDir: [number, number, number]): Promise<RayHitResult> {
    return this.postJson<RayHitResult>('/tin/pick', { slot, rayOrigin, rayDir });
  }
  async selectTinTrianglesInFrustum(slot: SlotId, frustumPlanes: number[][], crossingMode: boolean, maxResults = 100000): Promise<number[]> {
    return this.postJson<number[]>('/tin/select_frustum', { slot, frustumPlanes, crossingMode, maxResults });
  }
  async getTinTrianglesXyz(slot: SlotId, triangleIds: number[]): Promise<number[]> {
    return this.postJson<number[]>('/tin/triangles_xyz', { slot, triangleIds });
  }
  async flipTinEdge(slot: SlotId, triangleId: number, edgeSlot: number, forceFlip: boolean): Promise<void> {
    await this.postJson<void>('/tin/flip_edge', { slot, triangleId, edgeSlot, forceFlip });
  }
  async modifyVertexElevation(slot: SlotId, vertexId: number, newLocalZ: number): Promise<void> {
    await this.postJson<void>('/tin/modify_z', { slot, vertexId, newLocalZ });
  }
  async insertVertex(slot: SlotId, localXyz: [number, number, number], codeId: number): Promise<number> {
    return this.postJson<number>('/tin/insert_vertex', { slot, localXyz, codeId });
  }
  async insertBreakline(slot: SlotId, polyline: Array<[number, number, number]>, codeId: number, interpolateZFromTin: boolean): Promise<void> {
    await this.postJson<void>('/tin/insert_breakline', { slot, polyline, codeId, interpolateZFromTin });
  }
  async deleteVertex(slot: SlotId, vertexId: number): Promise<void> {
    await this.postJson<void>('/tin/delete_vertex', { slot, vertexId });
  }
  async deleteTinTriangles(slot: SlotId, triangleIds: number[]): Promise<number> {
    return this.postJson<number>('/tin/delete_triangles', { slot, triangleIds });
  }
  async clearTinSurface(slot: SlotId): Promise<void> {
    await this.postJson<void>('/tin/clear', { slot });
  }
  async clipByPolygon(slot: SlotId, polygon: Array<[number, number, number]>, keepInside: boolean): Promise<void> {
    await this.postJson<void>('/tin/clip_polygon', { slot, polygon, keepInside });
  }
  async undoTin(slot: SlotId): Promise<void> { await this.postJson<void>('/tin/undo', { slot }); }
  async redoTin(slot: SlotId): Promise<void> { await this.postJson<void>('/tin/redo', { slot }); }
  async getHistoryState(slot: SlotId): Promise<{ canUndo: boolean; canRedo: boolean }> {
    return this.postJson<{ canUndo: boolean; canRedo: boolean }>('/tin/history', { slot });
  }
  async computeEarthworkExact(period1Slot: SlotId, period2Slot: SlotId, roiPolygon?: Array<[number, number, number]>): Promise<EarthworkSummary> {
    return this.postJson<EarthworkSummary>('/earthwork/exact', { period1Slot, period2Slot, roiPolygon: roiPolygon ?? [] });
  }
  async computeEarthworkGrid(period1Slot: SlotId, period2Slot: SlotId, gridStep: number, roiPolygon?: Array<[number, number, number]>): Promise<EarthworkSummary> {
    return this.postJson<EarthworkSummary>('/earthwork/grid', { period1Slot, period2Slot, gridStep, roiPolygon: roiPolygon ?? [] });
  }
  async computeEarthworkGridCells(period1Slot: SlotId, period2Slot: SlotId, params: GridEarthworkParams, roiPolygon?: Array<[number, number, number]>, maxDetailCells = 20000): Promise<GridEarthworkResult> {
    return this.postJson<GridEarthworkResult>('/earthwork/grid_cells', { period1Slot, period2Slot, roiPolygon: roiPolygon ?? [], params, maxDetailCells });
  }
  async computeEarthworkSections(period1Slot: SlotId, period2Slot: SlotId, alignmentPolyline: Array<[number, number, number]>, params: SectionEarthworkParams): Promise<SectionEarthworkResult> {
    return this.postJson<SectionEarthworkResult>('/earthwork/sections', { period1Slot, period2Slot, alignmentPolyline, params });
  }
  async solveBalanceElevation(terrainSlot: SlotId, params: BalanceElevationParams, roiPolygon?: Array<[number, number, number]>): Promise<BalanceElevationSummary> {
    return this.postJson<BalanceElevationSummary>('/earthwork/balance_elevation', { terrainSlot, roiPolygon: roiPolygon ?? [], params });
  }
  async computeSlopeGrading(originalSlot: SlotId, basePolygon: Array<[number, number, number]>, stages: SlopeStageSpec[], params: GradingParams, generateMergedTerrain: boolean): Promise<GradingSummary> {
    return this.postJson<GradingSummary>('/grading/compute', { originalSlot, basePolygon, stages, params, generateMergedTerrain });
  }
  async sampleMultiPeriodProfile(slotIds: SlotId[], polyline: Array<[number, number, number]>, params: ProfileSampleParams): Promise<MultiPeriodProfileResult> {
    return this.postJson<MultiPeriodProfileResult>('/verification/profile', { slotIds, polyline, params });
  }
  async generateCutFillHeatmap(period1Slot: SlotId, period2Slot: SlotId, params: HeatmapParams, roiPolygon?: Array<[number, number, number]>): Promise<HeatmapSummary> {
    return this.postJson<HeatmapSummary>('/verification/heatmap', { period1Slot, period2Slot, roiPolygon: roiPolygon ?? [], params });
  }
  async fetchLastHeatmapBinary(): Promise<DecodedHeatmapMeshPacket> {
    const resp = await fetch(`${this.baseUrl}/verification/heatmap/binary`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(await resp.text());
    return decodeHeatmapBinaryPacket(await resp.arrayBuffer());
  }
  async exportDxfFile(filePath: string, baseTinSlot: number, params: DxfExportParams, cadEntities: DxfCadEntityInput[]): Promise<DxfExportSummary> {
    return this.postJson<DxfExportSummary>('/export/dxf', { filePath, baseTinSlot, params, cadEntities });
  }
  async exportXlsxReport(filePath: string, request: ExcelExportRequest): Promise<ExcelExportSummary> {
    return this.postJson<ExcelExportSummary>('/export/xlsx', { filePath, request });
  }
  async importDxfFile(filePath: string, params: DxfImportParams): Promise<DxfImportResult> {
    return this.postJson<DxfImportResult>('/import/dxf', { filePath, params });
  }
  async computeStrataEarthwork(period1Slot: SlotId, period2Slot: SlotId, layers: StratumLayerInput[], params: StrataEarthworkParams, roiPolygon?: Array<[number, number, number]>): Promise<StrataEarthworkResult> {
    return this.postJson<StrataEarthworkResult>('/analysis/strata', { period1Slot, period2Slot, roiPolygon: roiPolygon ?? [], layers, params });
  }
  async analyzeHydrology(terrainSlot: SlotId, params: HydrologyParams, roiPolygon?: Array<[number, number, number]>): Promise<HydrologyAnalysisResult> {
    return this.postJson<HydrologyAnalysisResult>('/analysis/hydrology', { terrainSlot, roiPolygon: roiPolygon ?? [], params });
  }
  async traceWaterDrop(terrainSlot: SlotId, startLocalXyz: [number, number, number], params: WaterDropParams): Promise<WaterDropTraceResult> {
    return this.postJson<WaterDropTraceResult>('/analysis/water_drop', { terrainSlot, startLocalXyz, params });
  }
  async measurePolygonSurface(terrainSlot: SlotId, polygon: Array<[number, number, number]>): Promise<SurfaceMeasureSummary> {
    return this.postJson<SurfaceMeasureSummary>('/analysis/measure_surface', { terrainSlot, polygon });
  }
}

export function createAutoKernelBridge(): IGeoKernelBridge {
  const win = window as unknown as Record<string, unknown>;
  if (
    typeof win.__TAURI_INTERNALS__ !== 'undefined' ||
    typeof win.__TAURI__ !== 'undefined'
  ) {
    return new TauriNativeKernelBridge();
  }
  return new HttpBinaryKernelBridge('/api/geokernel');
}

