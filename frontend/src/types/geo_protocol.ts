/**
 * @file geo_protocol.ts
 * @brief 空间几何内核前后端二进制通信协议、多期槽位契约与四大土方算量数据结构 (v2.6.0)
 *
 * 严格逐字节对齐 C++20 端 `include/geo_kernel/core_types.hpp` / `geo_kernel_c_api.h` 与 Rust `kernel_ffi.rs`：
 *   - GpuTilePacketHeader: 固定 96 字节紧凑小端序包头 (Magic = 0x544F4547, "GEOT")
 *   - GpuPointVertex:      固定 16 字节 (float32 x, y, z + uint16 code_id + uint16 flags)
 *   - GpuMeshVertex:       固定 28 字节 (float32 x, y, z, nx, ny, nz + uint16 code_id + uint16 flags)
 *   - IndexBuffer:         紧跟顶点缓冲区之后的 Uint32Array（每 3 个索引组成 1 个 CCW 三角形）
 *   - 第二阶段扩展：方格网法算量 (`GridEarthworkResult`)、横断面法算量 (`SectionEarthworkResult`)、
 *     土方零填挖平衡标高自动试算 (`BalanceElevationSummary`) 及国标工程桩号格式化工具函数。
 */

export const GPU_PACKET_MAGIC = 0x544f4547; // 小端序 ASCII "GEOT"
export const GPU_PACKET_HEADER_BYTES = 96;
export const GPU_POINT_VERTEX_STRIDE = 16;
export const GPU_MESH_VERTEX_STRIDE = 28;

/**
 * 工程槽位编号类型（支持 0、1 及动态分配的 10、11、12……任意期数）
 */
export type SlotId = number;

/**
 * 地形模型预定义槽位常量（与 C ABI GeoSurfaceSlot 严格对齐）
 */
export enum SurfaceSlot {
  Period1Original = 0,
  Period2Target = 1,
  GradingDesignOnly = 2,
  GradingMergedTerrain = 3,
  UserPeriodStart = 10,
}

export function isSystemDerivedSlot(slot: SlotId): boolean {
  return (
    slot === SurfaceSlot.GradingDesignOnly ||
    slot === SurfaceSlot.GradingMergedTerrain
  );
}

export function isUserPeriodSlot(slot: SlotId): boolean {
  return Number.isInteger(slot) && slot >= 0 && !isSystemDerivedSlot(slot);
}

export enum GpuTilePayloadType {
  PointCloudOctreeNode = 1,
  TinSurfaceMesh = 2,
  GradingDesignMesh = 3,
}

export interface ParsedGpuTileHeader {
  magic: number;
  version: number;
  payloadType: GpuTilePayloadType;
  flags: number;
  tileX: number;
  tileY: number;
  tileUid: bigint;
  revision: number;
  vertexCount: number;
  indexCount: number;
  vertexStride: number;
  rtcOrigin: [number, number, number];
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

export interface DecodedPointCloudPacket {
  header: ParsedGpuTileHeader;
  vertexBuffer: ArrayBuffer;
  floatView: Float32Array;
  uint32View: Uint32Array;
  uint16View: Uint16Array;
}

export interface DecodedTinMeshPacket {
  header: ParsedGpuTileHeader;
  vertexBuffer: ArrayBuffer;
  vertexFloatView: Float32Array;
  vertexUint32View: Uint32Array;
  vertexUint16View: Uint16Array;
  indices: Uint32Array;
}

/**
 * 解析 96 字节紧凑二进制包头并校验魔数与缓冲区边界
 */
export function parseGpuTileHeader(buffer: ArrayBuffer): ParsedGpuTileHeader {
  if (buffer.byteLength < GPU_PACKET_HEADER_BYTES) {
    throw new Error(
      `GPU 二进制数据包头长度不足 96 字节: 实际仅收到 ${buffer.byteLength} 字节`
    );
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== GPU_PACKET_MAGIC) {
    throw new Error(
      `非法 GPU 数据包魔数: 0x${magic.toString(16).toUpperCase()} (期望 0x544F4547 "GEOT")`
    );
  }
  return {
    magic,
    version: view.getUint32(4, true),
    payloadType: view.getUint32(8, true) as GpuTilePayloadType,
    flags: view.getUint32(12, true),
    tileX: view.getInt32(16, true),
    tileY: view.getInt32(20, true),
    tileUid: view.getBigUint64(24, true),
    revision: view.getUint32(32, true),
    vertexCount: view.getUint32(36, true),
    indexCount: view.getUint32(40, true),
    vertexStride: view.getUint32(44, true),
    rtcOrigin: [
      view.getFloat64(48, true),
      view.getFloat64(56, true),
      view.getFloat64(64, true),
    ],
    bboxMin: [
      view.getFloat32(72, true),
      view.getFloat32(76, true),
      view.getFloat32(80, true),
    ],
    bboxMax: [
      view.getFloat32(84, true),
      view.getFloat32(88, true),
      view.getFloat32(92, true),
    ],
  };
}

/**
 * 零拷贝解析点云八叉树节点 GPU 数据包
 */
export function decodePointCloudPacket(buffer: ArrayBuffer): DecodedPointCloudPacket {
  const header = parseGpuTileHeader(buffer);
  const vertexBytes = header.vertexCount * GPU_POINT_VERTEX_STRIDE;
  const expectedBytes = GPU_PACKET_HEADER_BYTES + vertexBytes;
  if (buffer.byteLength < expectedBytes) {
    throw new Error(
      `点云八叉树数据包被截断: 期望至少 ${expectedBytes} 字节, 实际收到 ${buffer.byteLength} 字节`
    );
  }
  const vertexBuffer = buffer.slice(
    GPU_PACKET_HEADER_BYTES,
    GPU_PACKET_HEADER_BYTES + vertexBytes
  );
  return {
    header,
    vertexBuffer,
    floatView: new Float32Array(vertexBuffer),
    uint32View: new Uint32Array(vertexBuffer),
    uint16View: new Uint16Array(vertexBuffer),
  };
}

/**
 * 零拷贝解析三角网空间瓦片 GPU 网格数据包
 */
export function decodeTinMeshPacket(buffer: ArrayBuffer): DecodedTinMeshPacket {
  const header = parseGpuTileHeader(buffer);
  const vertexBytes = header.vertexCount * GPU_MESH_VERTEX_STRIDE;
  const indexBytes = header.indexCount * 4;
  const expectedBytes = GPU_PACKET_HEADER_BYTES + vertexBytes + indexBytes;
  if (buffer.byteLength < expectedBytes) {
    throw new Error(
      `三角网瓦片数据包被截断: 期望至少 ${expectedBytes} 字节, 实际收到 ${buffer.byteLength} 字节`
    );
  }
  if (header.indexCount % 3 !== 0) {
    throw new Error(
      `三角网瓦片索引数量不是 3 的整数倍 (indexCount=${header.indexCount})，数据可能已损坏`
    );
  }
  const vertexBuffer = buffer.slice(
    GPU_PACKET_HEADER_BYTES,
    GPU_PACKET_HEADER_BYTES + vertexBytes
  );
  const indexBuffer = buffer.slice(
    GPU_PACKET_HEADER_BYTES + vertexBytes,
    GPU_PACKET_HEADER_BYTES + vertexBytes + indexBytes
  );
  return {
    header,
    vertexBuffer,
    vertexFloatView: new Float32Array(vertexBuffer),
    vertexUint32View: new Uint32Array(vertexBuffer),
    vertexUint16View: new Uint16Array(vertexBuffer),
    indices: new Uint32Array(indexBuffer),
  };
}

/**
 * 将工程里程数值（米）格式化为国内公路/水利标准桩号文本（如 125.5 -> "K0+125.50"）
 */
export function formatMileageStation(mileageM: number): string {
  if (!Number.isFinite(mileageM)) return 'K0+000.00';
  const sign = mileageM < 0 ? '-' : '';
  const absM = Math.abs(mileageM);
  const km = Math.floor(absM / 1000);
  const rem = absM - km * 1000;
  const remInt = Math.floor(rem);
  const remFrac = (rem - remInt).toFixed(2).slice(1); // ".xx"
  return `${sign}K${km}+${String(remInt).padStart(3, '0')}${remFrac}`;
}

// ==============================================================================
// 一、点云、SJW 三角网与基础交互摘要契约
// ==============================================================================

export interface DatSummary {
  fileBytes: number;
  totalLinesScanned: number;
  validPoints: number;
  skippedLines: number;
  malformedLines: number;
  filteredOutliers: number;
  elapsedSeconds: number;
  throughputMptsPerSec: number;
  rtcOrigin: [number, number, number];
  globalMin: [number, number, number];
  globalMax: [number, number, number];
  localMin: [number, number, number];
  localMax: [number, number, number];
}

export interface SjwImportSummary {
  fileBytes: number;
  rawTrianglesRead: number;
  validTriangles: number;
  skippedDegenerateTriangles: number;
  uniqueVertices: number;
  totalTiles: number;
  elapsedSeconds: number;
  rtcOrigin: [number, number, number];
  globalMin: [number, number, number];
  globalMax: [number, number, number];
  localMin: [number, number, number];
  localMax: [number, number, number];
}

export interface SjwExportSummary {
  exportedTriangles: number;
  exportedVertices: number;
  bytesWritten: number;
  elapsedSeconds: number;
}

export interface OctreeSummary {
  totalPoints: number;
  totalNodes: number;
  leafNodes: number;
  maxReachedDepth: number;
  elapsedSeconds: number;
}

export interface TinSummary {
  inputPoints: number;
  deduplicatedPoints: number;
  decimatedPoints: number;
  tinVertices: number;
  tinTriangles: number;
  totalTiles: number;
  elapsedSeconds: number;
}

export interface ElevationQueryResult {
  localZ: number;
  globalZ: number;
}

export interface CameraQueryInput {
  cameraLocalPos: [number, number, number];
  frustumPlanes: number[][];
  viewportHeightPx: number;
  fovYRadians: number;
  sseThresholdPx: number;
  maxPointBudget: number;
  enableFrustumCulling: boolean;
}

export interface VisibleOctreeNodesResult {
  nodeIds: number[];
  estimatedPoints: number;
}

export interface RayHitResult {
  hit: boolean;
  triangleId: number;
  nearestVertexId: number;
  nearestEdgeSlot: number;
  distance: number;
  hitLocalPos: [number, number, number];
}

// ==============================================================================
// 二、四大工程土方算量与多级放坡契约（与 Rust serde camelCase 严格一一对应）
// ==============================================================================

export interface EarthworkSummary {
  cutVolumeM3: number;
  fillVolumeM3: number;
  netVolumeM3: number;
  totalOverlapAreaM2: number;
  cutAreaM2: number;
  fillAreaM2: number;
  zeroAreaM2: number;
  maxCutDepthM: number;
  maxFillHeightM: number;
  intersectedPrisms: number;
  elapsedSeconds: number;
}

/**
 * 方格网法土方算量输入配置参数
 */
export interface GridEarthworkParams {
  cellSize: number;
  rotationDeg: number;
  useCustomOrigin: boolean;
  originLocalX: number;
  originLocalY: number;
  useUniformDesignElevation: boolean;
  designElevationLocalZ: number;
  threadCount?: number;
}

/**
 * 单个有效方格网单元格工程明细
 */
export interface GridCellDetail {
  col: number;
  row: number;
  centerLocalX: number;
  centerLocalY: number;
  cornerX: [number, number, number, number];
  cornerY: [number, number, number, number];
  origZ: [number, number, number, number];
  designZ: [number, number, number, number];
  deltaZ: [number, number, number, number];
  validCornerMask: number;
  isPartialCell: boolean;
  cutVolumeM3: number;
  fillVolumeM3: number;
  cutAreaM2: number;
  fillAreaM2: number;
}

/**
 * 方格网法土方算量汇总统计摘要
 */
export interface GridEarthworkSummary {
  cutVolumeM3: number;
  fillVolumeM3: number;
  netVolumeM3: number;
  totalAreaM2: number;
  cutAreaM2: number;
  fillAreaM2: number;
  zeroAreaM2: number;
  maxCutDepthM: number;
  maxFillHeightM: number;
  cellSize: number;
  rotationDeg: number;
  originLocalX: number;
  originLocalY: number;
  gridCols: number;
  gridRows: number;
  validCellCount: number;
  fullCellCount: number;
  partialCellCount: number;
  zeroContourSegmentCount: number;
  elapsedSeconds: number;
}

/**
 * 方格网法土方算量完整返回结果（汇总 + 逐格明细 + 零填挖三维分界线段）
 */
export interface GridEarthworkResult {
  summary: GridEarthworkSummary;
  cells: GridCellDetail[];
  cellsTruncated: boolean;
  zeroContours: Array<[number, number, number, number, number, number]>;
}

/**
 * 横断面法分段体积积分公式：0 = 平均断面法, 1 = 棱台体积法
 */
export type SectionVolumeMethod = 0 | 1;

/**
 * 横断面法土方算量输入配置参数
 */
export interface SectionEarthworkParams {
  startMileage: number;
  stationInterval: number;
  includeAlignmentVertices: boolean;
  leftWidth: number;
  rightWidth: number;
  sampleStep: number;
  useUniformDesignElevation: boolean;
  designElevationLocalZ: number;
  volumeMethod: SectionVolumeMethod;
  threadCount?: number;
}

/**
 * 单个里程桩号横断面完整明细（含原地面与设计面三维断面折线）
 */
export interface SectionStationRecord {
  stationIndex: number;
  mileageM: number;
  centerLocalPos: [number, number, number];
  dirRightX: number;
  dirRightY: number;
  centerOrigZ: number;
  centerDesignZ: number;
  centerValid: boolean;
  cutAreaM2: number;
  fillAreaM2: number;
  segmentCutVolumeM3: number;
  segmentFillVolumeM3: number;
  validWidthM: number;
  profilePointCount: number;
  origProfile3d: Array<[number, number, number]>;
  designProfile3d: Array<[number, number, number]>;
}

/**
 * 横断面法土方算量汇总摘要
 */
export interface SectionEarthworkSummary {
  cutVolumeM3: number;
  fillVolumeM3: number;
  netVolumeM3: number;
  totalAlignmentLengthM: number;
  stationCount: number;
  volumeMethod: SectionVolumeMethod;
  elapsedSeconds: number;
}

/**
 * 横断面法土方算量完整返回结果（汇总 + 按里程升序的逐桩号明细与三维断面线）
 */
export interface SectionEarthworkResult {
  summary: SectionEarthworkSummary;
  stations: SectionStationRecord[];
}

/**
 * 土方零填挖平衡标高自动试算输入参数
 */
export interface BalanceElevationParams {
  cutToFillRatio: number;
  targetNetVolumeM3: number;
  elevationToleranceM?: number;
  maxIterations?: number;
  threadCount?: number;
}

/**
 * 土方零填挖平衡标高自动试算完整报告
 */
export interface BalanceElevationSummary {
  balancedLocalZ: number;
  balancedGlobalZ: number;
  cutVolumeM3: number;
  fillVolumeM3: number;
  effectiveFillFromCutM3: number;
  residualVolumeM3: number;
  totalAreaM2: number;
  cutAreaM2: number;
  fillAreaM2: number;
  zeroAreaM2: number;
  minTerrainGlobalZ: number;
  maxTerrainGlobalZ: number;
  meanTerrainGlobalZ: number;
  iterations: number;
  converged: boolean;
  elapsedSeconds: number;
}

export interface SlopeStageSpec {
  stageHeight: number;
  slopeRatio: number;
  bermWidth: number;
  bermSlopeRatio: number;
}

export interface GradingParams {
  direction: 0 | 1;
  verticalMode: -1 | 0 | 1;
  useUniformBaseElevation: boolean;
  baseElevation: number;
  autoDaylightToTerrain: boolean;
  extendLastStageToTerrain: boolean;
  maxExtensionHeight: number;
  capInwardBottom: boolean;
  perimeterSampleStep: number;
  outputTileSize: number;
}

export interface GradingSummary {
  earthwork: EarthworkSummary;
  daylightPerimeterM: number;
  slopeSurfaceAreaM2: number;
  bermSurfaceAreaM2: number;
  basePadAreaM2: number;
  actualStagesUsed: number;
  daylightVertexCount: number;
  daylightConverged: boolean;
  elapsedSeconds: number;
  daylightPolyline: Array<[number, number, number]>;
}

// ==============================================================================
// 三、多期数据管理元数据与调色板
// ==============================================================================

export type PeriodSourceFormat = 'dat' | 'sjw';

export interface PeriodRecord {
  slot: SlotId;
  periodIndex: number;
  name: string;
  filePath: string;
  fileName: string;
  sourceFormat: PeriodSourceFormat;
  colorHex: string;
  showPointCloud: boolean;
  showTin: boolean;
  tinOpacity: number;
  decimationStep: number;
  maxEdgeLength: number;
  datSummary: DatSummary;
  octreeSummary: OctreeSummary | null;
  tinSummary: TinSummary | null;
}

export const PERIOD_COLOR_PALETTE: readonly string[] = [
  '#22c55e',
  '#38bdf8',
  '#f59e0b',
  '#a855f7',
  '#ec4899',
  '#14b8a6',
  '#eab308',
  '#6366f1',
  '#fb7185',
  '#84cc16',
  '#06b6d4',
  '#f97316',
] as const;

