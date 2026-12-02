/**
 * @file geo_protocol.ts
 * @brief 空间几何内核前后端二进制通信协议、四大土方算量、核验交付与第四阶段深化分析数据结构 (v2.8.0)
 *
 * 严格逐字节对齐 C++20 端 `include/geo_kernel/geo_kernel_c_api.h` (v2.8.0) 与 Rust `kernel_ffi_types.rs` / `xlsx_exporter.rs`：
 *   1. GPU 瓦片二进制包协议 (`GEOT`, Magic = 0x544F4547)：96 字节包头 + 点云/三角网紧排缓冲；
 *   2. 3D 填挖高差热力网格二进制协议 (`GHTM`, Magic = 0x4D544847)：16 字节包头 + 零拷贝顶点/高差/索引视图；
 *   3. 第四阶段全量深化分析契约（字段命名严格匹配 Rust `serde(rename_all = "camelCase")`）：
 *      - AutoCAD `.dxf` 双向无损导入 (`DxfImportParams` / `DxfImportResult`)；
 *      - 多地层土石方分层剥离计量与工程造价核算 (`StratumLayerInput` / `StrataEarthworkResult`)；
 *      - 场地水文坡面流向、Priority-Flood 积水坑检测与 RK2 落水径流追踪 (`HydrologyAnalysisResult` / `WaterDropTraceResult`)；
 *      - 三维多边形贴地斜表面积精密量测 (`SurfaceMeasureSummary`)。
 */

export const GPU_PACKET_MAGIC = 0x544f4547; // 小端序 ASCII "GEOT"
export const GPU_PACKET_HEADER_BYTES = 96;
export const GPU_POINT_VERTEX_STRIDE = 16;
export const GPU_MESH_VERTEX_STRIDE = 28;

export const HEATMAP_BINARY_MAGIC = 0x4d544847; // 小端序 ASCII "GHTM"
export const HEATMAP_BINARY_HEADER_BYTES = 16;

export type SlotId = number;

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

export interface DecodedHeatmapMeshPacket {
  vertexCount: number;
  indexCount: number;
  version: number;
  positions: Float32Array;
  deltaZ: Float32Array;
  indices: Uint32Array;
}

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

export function decodeHeatmapBinaryPacket(buffer: ArrayBuffer): DecodedHeatmapMeshPacket {
  if (buffer.byteLength < HEATMAP_BINARY_HEADER_BYTES) {
    throw new Error(
      `3D 热力图二进制数据包头长度不足 16 字节: 实际收到 ${buffer.byteLength} 字节`
    );
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== HEATMAP_BINARY_MAGIC) {
    throw new Error(
      `非法 3D 热力图二进制魔数: 0x${magic.toString(16).toUpperCase()} (期望 0x4D544847 "GHTM")`
    );
  }
  const vertexCount = view.getUint32(4, true);
  const indexCount = view.getUint32(8, true);
  const version = view.getUint32(12, true);
  if (indexCount % 3 !== 0) {
    throw new Error(`3D 热力图索引数量非 3 的整数倍 (indexCount=${indexCount})`);
  }

  const posBytes = vertexCount * 3 * 4;
  const dzBytes = vertexCount * 4;
  const idxBytes = indexCount * 4;
  const expectedTotal = HEATMAP_BINARY_HEADER_BYTES + posBytes + dzBytes + idxBytes;
  if (buffer.byteLength < expectedTotal) {
    throw new Error(
      `3D 热力图二进制数据包被截断: 期望 ${expectedTotal} 字节, 实际仅收到 ${buffer.byteLength} 字节`
    );
  }

  const posOffset = HEATMAP_BINARY_HEADER_BYTES;
  const dzOffset = posOffset + posBytes;
  const idxOffset = dzOffset + dzBytes;

  return {
    vertexCount,
    indexCount,
    version,
    positions: new Float32Array(buffer.slice(posOffset, dzOffset)),
    deltaZ: new Float32Array(buffer.slice(dzOffset, idxOffset)),
    indices: new Uint32Array(buffer.slice(idxOffset, idxOffset + idxBytes)),
  };
}

export function formatMileageStation(mileageM: number): string {
  if (!Number.isFinite(mileageM)) return 'K0+000.00';
  const sign = mileageM < 0 ? '-' : '';
  const absM = Math.abs(mileageM);
  const km = Math.floor(absM / 1000);
  const rem = absM - km * 1000;
  const remInt = Math.floor(rem);
  const remFrac = (rem - remInt).toFixed(2).slice(1);
  return `${sign}K${km}+${String(remInt).padStart(3, '0')}${remFrac}`;
}

// ==============================================================================
// 一、基础点云、SJW 三角网与交互摘要契约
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
// 二、四大土方算量与多级放坡契约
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

export interface GridEarthworkResult {
  summary: GridEarthworkSummary;
  cells: GridCellDetail[];
  cellsTruncated: boolean;
  zeroContours: Array<[number, number, number, number, number, number]>;
}

export type SectionVolumeMethod = 0 | 1;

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

export interface SectionEarthworkSummary {
  cutVolumeM3: number;
  fillVolumeM3: number;
  netVolumeM3: number;
  totalAlignmentLengthM: number;
  stationCount: number;
  volumeMethod: SectionVolumeMethod;
  elapsedSeconds: number;
}

export interface SectionEarthworkResult {
  summary: SectionEarthworkSummary;
  stations: SectionStationRecord[];
}

export interface BalanceElevationParams {
  cutToFillRatio: number;
  targetNetVolumeM3: number;
  elevationToleranceM?: number;
  maxIterations?: number;
  threadCount?: number;
}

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
// 三、第三阶段：核验分析与行业交付契约
// ==============================================================================

export interface ProfileSampleParams {
  sampleStepM: number;
  includePolylineVertices: boolean;
  maxSamples?: number;
  threadCount?: number;
}

export interface ProfileSummary {
  totalLengthM: number;
  effectiveSampleStepM: number;
  sampleCount: number;
  seriesCount: number;
  hasPairComparison: boolean;
  pairCutAreaM2: number;
  pairFillAreaM2: number;
  pairMaxCutDepthM: number;
  pairMaxFillHeightM: number;
  elapsedSeconds: number;
}

export interface ProfileSeriesRecord {
  slotId: SlotId;
  validCount: number;
  minGlobalZ: number;
  maxGlobalZ: number;
  localZ: Array<number | null>;
  globalZ: Array<number | null>;
}

export interface MultiPeriodProfileResult {
  summary: ProfileSummary;
  distancesM: number[];
  planPoints: Array<[number, number, number]>;
  series: ProfileSeriesRecord[];
}

export interface HeatmapParams {
  gridStepM: number;
  maxGridCells?: number;
  zeroBandThresholdM: number;
  zLiftM?: number;
  useUniformDesignElevation: boolean;
  designElevationLocalZ: number;
  threadCount?: number;
}

export interface HeatmapSummary {
  vertexCount: number;
  triangleCount: number;
  gridCols: number;
  gridRows: number;
  effectiveGridStepM: number;
  minDeltaZM: number;
  maxDeltaZM: number;
  p05DeltaZM: number;
  p95DeltaZM: number;
  meanDeltaZM: number;
  cutAreaM2: number;
  fillAreaM2: number;
  zeroAreaM2: number;
  elapsedSeconds: number;
}

export interface DxfCadEntityInput {
  kind: 0 | 1 | 2;
  closed: boolean;
  name: string;
  localPoints: Array<[number, number, number]>;
}

export interface DxfExportParams {
  exportTin3dface: boolean;
  exportContours: boolean;
  contourIntervalM: number;
  contourMajorEvery: number;
  exportGridEarthwork: boolean;
  exportGridAnnotations: boolean;
  exportSectionEarthwork: boolean;
  exportGradingSurface: boolean;
  exportCadVectors: boolean;
  textHeightM: number;
}

export interface DxfExportSummary {
  totalEntitiesWritten: number;
  tinFacesWritten: number;
  contourSegmentsWritten: number;
  gridCellsWritten: number;
  sectionSheetsWritten: number;
  cadEntitiesWritten: number;
  bytesWritten: number;
  elapsedSeconds: number;
}

export interface ExcelPeriodSummary {
  name: string;
  sourceFormat: string;
  fileName: string;
  validPoints: number;
  triangleCount: number;
  minGlobalZ: number;
  maxGlobalZ: number;
}

export interface ExcelEarthworkTask {
  name: string;
  methodLabel: string;
  baseName: string;
  targetName: string;
  roiName: string;
  cutVolumeM3: number;
  fillVolumeM3: number;
  netVolumeM3: number;
  areaM2: number;
  paramsNote: string;
  createdAtText: string;
}

export interface ExcelProfileSeries {
  name: string;
  globalZ: Array<number | null>;
}

export interface ExcelProfileSheet {
  totalLengthM: number;
  distancesM: number[];
  planEasting: number[];
  planNorthing: number[];
  series: ExcelProfileSeries[];
}

export interface ExcelExportRequest {
  projectName: string;
  masterRtcOrigin: [number, number, number];
  rtcInitialized: boolean;
  periods: ExcelPeriodSummary[];
  tasks: ExcelEarthworkTask[];
  includeGridSheet: boolean;
  includeSectionSheet: boolean;
  includeStrataSheet: boolean;
  profileSheet?: ExcelProfileSheet | null;
}

export interface ExcelExportSummary {
  sheetCount: number;
  gridRowsWritten: number;
  sectionRowsWritten: number;
  profileRowsWritten: number;
  strataRowsWritten: number;
  bytesWritten: number;
  elapsedSeconds: number;
}

// ==============================================================================
// 四、第四阶段：DXF 双向导入、多地层剥离计量、水文排水与 3D 表面积精密量测契约
// ==============================================================================

export interface DxfImportParams {
  arcTessellateStepM: number;
  importPoints: boolean;
  importPolylines: boolean;
  layerFilter: string;
  maxEntities?: number;
}

export interface DxfImportedVertex {
  x: number;
  y: number;
  z: number;
  bulge: number;
}

export interface DxfImportedEntityRecord {
  kind: 0 | 1 | 2;
  closed: boolean;
  constantLocalZ: number;
  layerName: string;
  displayName: string;
  vertices: DxfImportedVertex[];
}

export interface DxfImportSummary {
  fileBytes: number;
  totalEntities: number;
  totalVertices: number;
  pointCount: number;
  plineCount: number;
  poly3dCount: number;
  skippedEntities: number;
  truncatedByLimit: boolean;
  rtcOrigin: [number, number, number];
  localMin: [number, number, number];
  localMax: [number, number, number];
  elapsedSeconds: number;
}

export interface DxfImportResult {
  summary: DxfImportSummary;
  entities: DxfImportedEntityRecord[];
}

export interface StratumLayerInput {
  name: string;
  bottomTinSlot: number; // < 0 表示按厚度偏移定义，>= 0 表示绑定该槽位地质底界面 TIN
  thicknessM: number; // > 0 固定厚度（米），<= 0 表示无限深底层基岩
  unitPriceCny: number; // 综合挖运单价（元/m³）
}

export interface StrataEarthworkParams {
  gridStepM: number;
  useUniformDesignElevation: boolean;
  designElevationLocalZ: number;
  threadCount?: number;
}

export interface StratumLayerRecord {
  layerIndex: number;
  name: string;
  cutVolumeM3: number;
  cutAreaM2: number;
  avgCutThicknessM: number;
  maxCutThicknessM: number;
  volumeRatioPct: number;
  unitPriceCny: number;
  estimatedCostCny: number;
}

export interface StrataEarthworkSummary {
  totalCutVolumeM3: number;
  totalFillVolumeM3: number;
  totalNetVolumeM3: number;
  totalOverlapAreaM2: number;
  totalEstimatedCostCny: number;
  effectiveGridStepM: number;
  sampledCells: number;
  layerCount: number;
  elapsedSeconds: number;
}

export interface StrataEarthworkResult {
  summary: StrataEarthworkSummary;
  layers: StratumLayerRecord[];
}

export interface HydrologyParams {
  gridStepM: number;
  maxGridCells?: number;
  minPondDepthM: number;
  minPondAreaM2: number;
  maxFlowArrows?: number;
  threadCount?: number;
}

export interface PondingBasinSummary {
  basinId: number;
  lowestLocalPos: [number, number, number];
  centroidLocalPos: [number, number, number];
  spillElevationLocalZ: number;
  maxDepthM: number;
  avgDepthM: number;
  areaM2: number;
  storageVolumeM3: number;
  cellCount: number;
}

export interface FlowArrowSegment {
  startXyz: [number, number, number];
  endXyz: [number, number, number];
  slopePct: number;
  flowAccumCells: number;
}

export interface HydrologySummary {
  gridCols: number;
  gridRows: number;
  effectiveGridStepM: number;
  validCellCount: number;
  pondingBasinCount: number;
  flowArrowCount: number;
  pondOutlineSegmentCount: number;
  totalPondingAreaM2: number;
  totalPondingVolumeM3: number;
  maxPondingDepthM: number;
  meanSlopePct: number;
  flatAreaRatioPct: number;
  elapsedSeconds: number;
}

export interface HydrologyAnalysisResult {
  summary: HydrologySummary;
  ponds: PondingBasinSummary[];
  flowArrows: FlowArrowSegment[];
  pondOutlines: Array<[number, number, number, number, number, number]>;
}

export interface WaterDropParams {
  stepLengthM: number;
  maxSteps?: number;
  minSlopeRatio?: number;
}

export interface WaterDropSummary {
  pointCount: number;
  totalLength2dM: number;
  totalLength3dM: number;
  totalDropM: number;
  avgSlopePct: number;
  maxSlopePct: number;
  terminatedAtSink: boolean;
  terminatedAtBoundary: boolean;
  elapsedSeconds: number;
}

export interface WaterDropTraceResult {
  summary: WaterDropSummary;
  pathPoints: Array<[number, number, number]>;
}

export interface SurfaceMeasureSummary {
  area2dM2: number;
  surfaceArea3dM2: number;
  perimeter2dM: number;
  perimeter3dM: number;
  minGlobalZM: number;
  maxGlobalZM: number;
  meanGlobalZM: number;
  meanSlopeDeg: number;
  maxSlopeDeg: number;
  coveredTriangles: number;
  elapsedSeconds: number;
}

// ==============================================================================
// 五、多期数据管理元数据与调色板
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

