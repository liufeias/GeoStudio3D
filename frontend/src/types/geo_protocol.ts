/**
 * @file geo_protocol.ts
 * @brief 空间几何内核前后端二进制通信协议、多期槽位契约与零拷贝解包工具 (v2.5.0)
 *
 * 严格逐字节对齐 C++20 端 `include/geo_kernel/core_types.hpp` 与 `geo_kernel_c_api.h`：
 *   - GpuTilePacketHeader: 固定 96 字节紧凑小端序包头 (Magic = 0x544F4547, "GEOT")
 *   - GpuPointVertex:      固定 16 字节 (float32 x, y, z + uint16 code_id + uint16 flags)
 *   - GpuMeshVertex:       固定 28 字节 (float32 x, y, z, nx, ny, nz + uint16 code_id + uint16 flags)
 *   - IndexBuffer:         紧跟顶点缓冲区之后的 Uint32Array（每 3 个索引组成 1 个 CCW 三角形）
 *   - 新增 `.sjw` 三角网双向无损导入导出摘要接口 `SjwImportSummary` / `SjwExportSummary`。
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

// ==============================================================================
// 业务摘要与多期工程元数据契约（与 C ABI / Rust DTO 字段严格一一对应）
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

/**
 * `.sjw` 测绘三角网无损导入结果摘要
 */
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

/**
 * `.sjw` 测绘三角网无损导出结果摘要
 */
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

/**
 * 期数原始数据来源类型：`.dat` 测绘点云 或 `.sjw` 无损三角网
 */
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

