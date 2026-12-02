/**
 * @file project_schema.ts
 * @brief GeoStudio 3D `.geoproj` 工程持久化契约、七步作业流水线与运行时强校验器 (v3.3.0)
 *
 * 第四阶段架构演进与向下兼容保障：
 *   1. 顶部工程作业流水线正式升级为完整的七步全过程生产闭环：
 *      `1. 工程与数据 → 2. 地形曲面 → 3. CAD 绘测 → 4. 场地与放坡 → 5. 土方算量 → 6. 深化分析 → 7. 核验与交付`；
 *   2. 新增第 6 步【深化分析 (`analysis`)】专属子模式 `AdvancedAnalysisSubMode`：
 *      - `strata`    ：多地层土石方分层剥离计量与工程造价核算；
 *      - `hydrology` ：场地水文坡面流向分析、Priority-Flood 积水坑检测与落水点三维径流追踪；
 *      - `measure`   ：三维精密空间量测（两点/多点空间斜距/高差/坡比与多边形贴地斜表面积）。
 *   3. `EarthworkTaskMethod` 新增 `'strata'`，多地层剥离计量成果同步归档至左侧工程资源树；
 *      `.geoproj` 100% 向下兼容 v1.0 / v1.1 历史存档。
 */

import { CadElevationMode, CadPolylineEntity } from '../cad/cad_types';
import {
  BalanceElevationSummary,
  EarthworkSummary,
  GridEarthworkSummary,
  PeriodSourceFormat,
  SectionEarthworkSummary,
  SectionVolumeMethod,
  SlopeStageSpec,
  SlotId,
  StrataEarthworkSummary,
  StratumLayerInput,
} from './geo_protocol';

export const GEOPROJ_SCHEMA_VERSION = '1.1';
export const GEOPROJ_APP_VERSION = '3.3.0';

/**
 * 顶部 7 步工程作业流水线标签页枚举
 */
export type RibbonTabId =
  | 'project'
  | 'surface'
  | 'cad'
  | 'grading'
  | 'earthwork'
  | 'analysis'
  | 'delivery';

/**
 * 右侧土方算量工作台子模式选项卡枚举
 */
export type EarthworkSubMode = 'tin' | 'grid_cells' | 'section' | 'balance';

/**
 * 右侧深化工程分析工作台子模式选项卡枚举（第四阶段新增）
 */
export type AdvancedAnalysisSubMode = 'strata' | 'hydrology' | 'measure';

/**
 * 算量方案归档方法标识（100% 兼容历史存档，新增 `'strata'` 多地层剥离计量）
 */
export type EarthworkTaskMethod =
  | 'exact'
  | 'grid'
  | 'grid_cells'
  | 'section'
  | 'balance'
  | 'strata';

/**
 * 右侧上下文动态属性与任务面板 (Context Inspector) 当前展示目标
 */
export type InspectorTarget =
  | { kind: 'overview' }
  | { kind: 'period'; slot: SlotId }
  | { kind: 'derived_surface'; slot: SlotId }
  | { kind: 'cad_entity'; entityId: string }
  | { kind: 'tin_edit_task' }
  | { kind: 'grading_task' }
  | { kind: 'earthwork_task'; taskId: string | null; subMode?: EarthworkSubMode }
  | { kind: 'analysis_task'; subMode?: AdvancedAnalysisSubMode }
  | { kind: 'delivery_task' };

export interface ViewportDisplaySettings {
  viewMode: '3d' | '2d';
  showSurface: boolean;
  showWireframe: boolean;
  showContours: boolean;
  enable3DShading: boolean;
  showPointCloud: boolean;
  enableEdl: boolean;
  showRefGrid: boolean;
  pointCloudPeriodTint: boolean;
  tinRenderMode: number;
  contourInterval: number;
  contourMajorEvery: number;
  zExaggeration: number;
  pointBudget: number;
}

export interface EarthworkTaskRecord {
  id: string;
  name: string;
  method: EarthworkTaskMethod;
  baseSlot: SlotId;
  baseName: string;
  targetSlot: SlotId;
  targetName: string;
  roiName: string;
  paramsNote?: string;
  createdAt: number;
  summary: EarthworkSummary;
  gridSummary?: GridEarthworkSummary;
  sectionSummary?: SectionEarthworkSummary;
  balanceSummary?: BalanceElevationSummary;
  strataSummary?: StrataEarthworkSummary;
}

export interface SavedGradingConfig {
  direction: 0 | 1;
  verticalMode: -1 | 0 | 1;
  globalDesignElev: number;
  sampleStep: number;
  usePolyOwnZ: boolean;
  autoDaylight: boolean;
  extendLastStage: boolean;
  maxExtensionHeight: number;
  stitchTerrain: boolean;
  stages: SlopeStageSpec[];
}

export interface SavedGridEarthworkConfig {
  cellSize: number;
  rotationDeg: number;
  useUniformDesignElevation: boolean;
  designGlobalZ: number;
  showGridOverlay: boolean;
  showZeroContours: boolean;
}

export interface SavedSectionEarthworkConfig {
  startMileage: number;
  stationInterval: number;
  includeAlignmentVertices: boolean;
  leftWidth: number;
  rightWidth: number;
  sampleStep: number;
  useUniformDesignElevation: boolean;
  designGlobalZ: number;
  volumeMethod: SectionVolumeMethod;
  showProfileOverlay: boolean;
}

export interface SavedBalanceElevationConfig {
  cutToFillRatio: number;
  targetNetVolumeM3: number;
  elevationToleranceM: number;
  showBalancePlaneOverlay: boolean;
}

export interface SavedPeriodEntry {
  savedSlot: SlotId;
  name: string;
  filePath: string;
  sourceFormat: PeriodSourceFormat;
  colorHex: string;
  showPointCloud: boolean;
  showTin: boolean;
  tinOpacity: number;
  decimationStep: number;
  maxEdgeLength: number;
}

export interface GeoProjectFileData {
  schemaVersion: string;
  appVersion: string;
  projectName: string;
  savedAt: string;
  masterRtcOrigin: [number, number, number] | null;
  periods: SavedPeriodEntry[];
  cadEntities: CadPolylineEntity[];
  cadDrawConfig: {
    elevationMode: CadElevationMode;
    uniformGlobalZ: number;
  };
  bindings: {
    activeEditSlot: SlotId | null;
    selectedEwBaseSlot: SlotId | null;
    selectedEwTargetSlot: SlotId | null;
    selectedGradingBaseSlot: SlotId | null;
    selectedCadTinSlot: SlotId | null;
    activeRoiEntityId: string | null;
    activeGradingEntityId: string | null;
    activeAlignmentEntityId: string | null;
  };
  gradingConfig: SavedGradingConfig;
  gridEarthworkConfig: SavedGridEarthworkConfig;
  sectionEarthworkConfig: SavedSectionEarthworkConfig;
  balanceElevationConfig: SavedBalanceElevationConfig;
  earthworkTasks: EarthworkTaskRecord[];
  displaySettings: ViewportDisplaySettings;
}

export function createDefaultDisplaySettings(): ViewportDisplaySettings {
  return {
    viewMode: '3d',
    showSurface: true,
    showWireframe: false,
    showContours: true,
    enable3DShading: true,
    showPointCloud: true,
    enableEdl: true,
    showRefGrid: true,
    pointCloudPeriodTint: false,
    tinRenderMode: 0,
    contourInterval: 1.0,
    contourMajorEvery: 5,
    zExaggeration: 1.0,
    pointBudget: 8_000_000,
  };
}

export function createDefaultGradingConfig(): SavedGradingConfig {
  return {
    direction: 0,
    verticalMode: 0,
    globalDesignElev: 115.0,
    sampleStep: 1.5,
    usePolyOwnZ: false,
    autoDaylight: true,
    extendLastStage: true,
    maxExtensionHeight: 500.0,
    stitchTerrain: true,
    stages: [
      { stageHeight: 6.0, slopeRatio: 1.5, bermWidth: 2.0, bermSlopeRatio: -0.02 },
      { stageHeight: 6.0, slopeRatio: 1.75, bermWidth: 2.0, bermSlopeRatio: -0.02 },
      { stageHeight: 10.0, slopeRatio: 2.0, bermWidth: 0.0, bermSlopeRatio: 0.0 },
    ],
  };
}

export function createDefaultGridEarthworkConfig(): SavedGridEarthworkConfig {
  return {
    cellSize: 10.0,
    rotationDeg: 0.0,
    useUniformDesignElevation: false,
    designGlobalZ: 100.0,
    showGridOverlay: true,
    showZeroContours: true,
  };
}

export function createDefaultSectionEarthworkConfig(): SavedSectionEarthworkConfig {
  return {
    startMileage: 0.0,
    stationInterval: 20.0,
    includeAlignmentVertices: true,
    leftWidth: 30.0,
    rightWidth: 30.0,
    sampleStep: 1.0,
    useUniformDesignElevation: false,
    designGlobalZ: 100.0,
    volumeMethod: 0,
    showProfileOverlay: true,
  };
}

export function createDefaultBalanceElevationConfig(): SavedBalanceElevationConfig {
  return {
    cutToFillRatio: 1.0,
    targetNetVolumeM3: 0.0,
    elevationToleranceM: 0.0001,
    showBalancePlaneOverlay: true,
  };
}

/**
 * 默认土木工程四层典型岩土剥离模板（表土 / 普通土方 / 强风化软岩 / 爆破坚石）
 */
export function createDefaultStrataLayers(): StratumLayerInput[] {
  return [
    { name: '表土清表层', bottomTinSlot: -1, thicknessM: 0.3, unitPriceCny: 18.0 },
    { name: '一般土方 (一~三类土)', bottomTinSlot: -1, thicknessM: 3.0, unitPriceCny: 28.0 },
    { name: '强风化软岩 (机械开挖)', bottomTinSlot: -1, thicknessM: 4.0, unitPriceCny: 55.0 },
    { name: '中微风化坚石 (爆破)', bottomTinSlot: -1, thicknessM: 0.0, unitPriceCny: 128.0 },
  ];
}

function asFiniteNumber(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function asBoolean(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function asOptionalSlot(val: unknown): SlotId | null {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : null;
}

function parseTaskMethod(val: unknown): EarthworkTaskMethod {
  if (
    val === 'exact' ||
    val === 'grid' ||
    val === 'grid_cells' ||
    val === 'section' ||
    val === 'balance' ||
    val === 'strata'
  ) {
    return val;
  }
  return 'exact';
}

export function parseAndValidateProjectFile(jsonText: string): GeoProjectFileData {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(
      `工程文件 JSON 语法损坏，无法解析: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('工程文件格式非法：顶层结构必须是 JSON 对象');
  }

  const obj = raw as Record<string, unknown>;
  const schemaVer = typeof obj.schemaVersion === 'string' ? obj.schemaVersion : '';
  if (!schemaVer) {
    throw new Error('该文件不是有效的 GeoStudio 3D 工程文件（缺少 schemaVersion 标识）');
  }

  const projectName =
    typeof obj.projectName === 'string' && obj.projectName.trim().length > 0
      ? obj.projectName.trim()
      : '未命名土方工程';

  let masterRtcOrigin: [number, number, number] | null = null;
  if (
    Array.isArray(obj.masterRtcOrigin) &&
    obj.masterRtcOrigin.length === 3 &&
    obj.masterRtcOrigin.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    masterRtcOrigin = [
      obj.masterRtcOrigin[0] as number,
      obj.masterRtcOrigin[1] as number,
      obj.masterRtcOrigin[2] as number,
    ];
  }

  const periods: SavedPeriodEntry[] = [];
  if (Array.isArray(obj.periods)) {
    for (const item of obj.periods) {
      if (typeof item !== 'object' || item === null) continue;
      const p = item as Record<string, unknown>;
      if (typeof p.filePath !== 'string' || p.filePath.trim().length === 0) continue;
      periods.push({
        savedSlot: asOptionalSlot(p.savedSlot) ?? periods.length,
        name:
          typeof p.name === 'string' && p.name.trim()
            ? p.name.trim()
            : `第${periods.length + 1}期`,
        filePath: p.filePath.trim(),
        sourceFormat: p.sourceFormat === 'sjw' ? 'sjw' : 'dat',
        colorHex: typeof p.colorHex === 'string' ? p.colorHex : '#22c55e',
        showPointCloud: asBoolean(p.showPointCloud, false),
        showTin: asBoolean(p.showTin, true),
        tinOpacity: Math.max(0.15, Math.min(1.0, asFiniteNumber(p.tinOpacity, 1.0))),
        decimationStep: Math.max(0, asFiniteNumber(p.decimationStep, 0.5)),
        maxEdgeLength: Math.max(0, asFiniteNumber(p.maxEdgeLength, 0)),
      });
    }
  }

  const cadEntities: CadPolylineEntity[] = [];
  if (Array.isArray(obj.cadEntities)) {
    for (const item of obj.cadEntities) {
      if (typeof item !== 'object' || item === null) continue;
      const e = item as Record<string, unknown>;
      const kind =
        e.kind === 'POINT' || e.kind === 'PLINE' || e.kind === '3DPOLY' ? e.kind : null;
      if (!kind || typeof e.id !== 'string' || !Array.isArray(e.vertices)) continue;

      const cleanVerts = [];
      for (const vRaw of e.vertices) {
        if (typeof vRaw !== 'object' || vRaw === null) continue;
        const v = vRaw as Record<string, unknown>;
        if (
          typeof v.x === 'number' &&
          Number.isFinite(v.x) &&
          typeof v.y === 'number' &&
          Number.isFinite(v.y) &&
          typeof v.z === 'number' &&
          Number.isFinite(v.z)
        ) {
          cleanVerts.push({
            x: v.x,
            y: v.y,
            z: v.z,
            bulge: typeof v.bulge === 'number' && Number.isFinite(v.bulge) ? v.bulge : 0,
          });
        }
      }
      if (cleanVerts.length === 0) continue;

      cadEntities.push({
        id: e.id,
        name:
          typeof e.name === 'string' && e.name.trim()
            ? e.name.trim()
            : `${kind}-${cadEntities.length + 1}`,
        kind,
        closed: kind !== 'POINT' && asBoolean(e.closed, false),
        constantLocalZ: asFiniteNumber(e.constantLocalZ, cleanVerts[0].z),
        vertices: cleanVerts,
        colorHex: typeof e.colorHex === 'string' ? e.colorHex : '#38bdf8',
        visible: asBoolean(e.visible, true),
        role:
          e.role === 'roi' ||
          e.role === 'breakline' ||
          e.role === 'clip' ||
          e.role === 'grading'
            ? e.role
            : 'general',
        createdAt: asFiniteNumber(e.createdAt, Date.now()),
      });
    }
  }

  const rawCadCfg =
    typeof obj.cadDrawConfig === 'object' && obj.cadDrawConfig !== null
      ? (obj.cadDrawConfig as Record<string, unknown>)
      : {};
  const elevMode: CadElevationMode =
    rawCadCfg.elevationMode === 'uniform' || rawCadCfg.elevationMode === 'manual_step'
      ? rawCadCfg.elevationMode
      : 'tin';

  const rawBind =
    typeof obj.bindings === 'object' && obj.bindings !== null
      ? (obj.bindings as Record<string, unknown>)
      : {};

  const defGrad = createDefaultGradingConfig();
  const rawGrad =
    typeof obj.gradingConfig === 'object' && obj.gradingConfig !== null
      ? (obj.gradingConfig as Record<string, unknown>)
      : {};
  const stages: SlopeStageSpec[] = [];
  if (Array.isArray(rawGrad.stages)) {
    for (const sRaw of rawGrad.stages) {
      if (typeof sRaw !== 'object' || sRaw === null) continue;
      const s = sRaw as Record<string, unknown>;
      stages.push({
        stageHeight: Math.max(0, asFiniteNumber(s.stageHeight, 6.0)),
        slopeRatio: Math.max(0, asFiniteNumber(s.slopeRatio, 1.5)),
        bermWidth: Math.max(0, asFiniteNumber(s.bermWidth, 2.0)),
        bermSlopeRatio: asFiniteNumber(s.bermSlopeRatio, 0.0),
      });
    }
  }

  const defGridEw = createDefaultGridEarthworkConfig();
  const rawGridEw =
    typeof obj.gridEarthworkConfig === 'object' && obj.gridEarthworkConfig !== null
      ? (obj.gridEarthworkConfig as Record<string, unknown>)
      : {};

  const defSecEw = createDefaultSectionEarthworkConfig();
  const rawSecEw =
    typeof obj.sectionEarthworkConfig === 'object' && obj.sectionEarthworkConfig !== null
      ? (obj.sectionEarthworkConfig as Record<string, unknown>)
      : {};

  const defBal = createDefaultBalanceElevationConfig();
  const rawBal =
    typeof obj.balanceElevationConfig === 'object' && obj.balanceElevationConfig !== null
      ? (obj.balanceElevationConfig as Record<string, unknown>)
      : {};

  const earthworkTasks: EarthworkTaskRecord[] = [];
  if (Array.isArray(obj.earthworkTasks)) {
    for (const tRaw of obj.earthworkTasks) {
      if (typeof tRaw !== 'object' || tRaw === null) continue;
      const t = tRaw as Record<string, unknown>;
      if (typeof t.id !== 'string' || typeof t.summary !== 'object' || t.summary === null) continue;
      earthworkTasks.push({
        id: t.id,
        name: typeof t.name === 'string' ? t.name : `算量方案-${earthworkTasks.length + 1}`,
        method: parseTaskMethod(t.method),
        baseSlot: asOptionalSlot(t.baseSlot) ?? 0,
        baseName: typeof t.baseName === 'string' ? t.baseName : '基准期',
        targetSlot: asOptionalSlot(t.targetSlot) ?? 1,
        targetName: typeof t.targetName === 'string' ? t.targetName : '对比期',
        roiName: typeof t.roiName === 'string' ? t.roiName : '全部重叠区',
        paramsNote: typeof t.paramsNote === 'string' ? t.paramsNote : undefined,
        createdAt: asFiniteNumber(t.createdAt, Date.now()),
        summary: t.summary as EarthworkSummary,
        gridSummary:
          typeof t.gridSummary === 'object' && t.gridSummary !== null
            ? (t.gridSummary as GridEarthworkSummary)
            : undefined,
        sectionSummary:
          typeof t.sectionSummary === 'object' && t.sectionSummary !== null
            ? (t.sectionSummary as SectionEarthworkSummary)
            : undefined,
        balanceSummary:
          typeof t.balanceSummary === 'object' && t.balanceSummary !== null
            ? (t.balanceSummary as BalanceElevationSummary)
            : undefined,
        strataSummary:
          typeof t.strataSummary === 'object' && t.strataSummary !== null
            ? (t.strataSummary as StrataEarthworkSummary)
            : undefined,
      });
    }
  }

  const defView = createDefaultDisplaySettings();
  const rawView =
    typeof obj.displaySettings === 'object' && obj.displaySettings !== null
      ? (obj.displaySettings as Record<string, unknown>)
      : {};

  return {
    schemaVersion: schemaVer,
    appVersion: typeof obj.appVersion === 'string' ? obj.appVersion : GEOPROJ_APP_VERSION,
    projectName,
    savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : new Date().toISOString(),
    masterRtcOrigin,
    periods,
    cadEntities,
    cadDrawConfig: {
      elevationMode: elevMode,
      uniformGlobalZ: asFiniteNumber(rawCadCfg.uniformGlobalZ, 100.0),
    },
    bindings: {
      activeEditSlot: asOptionalSlot(rawBind.activeEditSlot),
      selectedEwBaseSlot: asOptionalSlot(rawBind.selectedEwBaseSlot),
      selectedEwTargetSlot: asOptionalSlot(rawBind.selectedEwTargetSlot),
      selectedGradingBaseSlot: asOptionalSlot(rawBind.selectedGradingBaseSlot),
      selectedCadTinSlot: asOptionalSlot(rawBind.selectedCadTinSlot),
      activeRoiEntityId:
        typeof rawBind.activeRoiEntityId === 'string' ? rawBind.activeRoiEntityId : null,
      activeGradingEntityId:
        typeof rawBind.activeGradingEntityId === 'string' ? rawBind.activeGradingEntityId : null,
      activeAlignmentEntityId:
        typeof rawBind.activeAlignmentEntityId === 'string'
          ? rawBind.activeAlignmentEntityId
          : null,
    },
    gradingConfig: {
      direction: rawGrad.direction === 1 ? 1 : 0,
      verticalMode:
        rawGrad.verticalMode === -1 || rawGrad.verticalMode === 1 ? rawGrad.verticalMode : 0,
      globalDesignElev: asFiniteNumber(rawGrad.globalDesignElev, defGrad.globalDesignElev),
      sampleStep: Math.max(0.2, asFiniteNumber(rawGrad.sampleStep, defGrad.sampleStep)),
      usePolyOwnZ: asBoolean(rawGrad.usePolyOwnZ, defGrad.usePolyOwnZ),
      autoDaylight: asBoolean(rawGrad.autoDaylight, defGrad.autoDaylight),
      extendLastStage: asBoolean(rawGrad.extendLastStage, defGrad.extendLastStage),
      maxExtensionHeight: Math.max(
        5,
        asFiniteNumber(rawGrad.maxExtensionHeight, defGrad.maxExtensionHeight)
      ),
      stitchTerrain: asBoolean(rawGrad.stitchTerrain, defGrad.stitchTerrain),
      stages: stages.length > 0 ? stages : defGrad.stages,
    },
    gridEarthworkConfig: {
      cellSize: Math.max(
        0.5,
        Math.min(500.0, asFiniteNumber(rawGridEw.cellSize, defGridEw.cellSize))
      ),
      rotationDeg: asFiniteNumber(rawGridEw.rotationDeg, defGridEw.rotationDeg),
      useUniformDesignElevation: asBoolean(
        rawGridEw.useUniformDesignElevation,
        defGridEw.useUniformDesignElevation
      ),
      designGlobalZ: asFiniteNumber(rawGridEw.designGlobalZ, defGridEw.designGlobalZ),
      showGridOverlay: asBoolean(rawGridEw.showGridOverlay, defGridEw.showGridOverlay),
      showZeroContours: asBoolean(rawGridEw.showZeroContours, defGridEw.showZeroContours),
    },
    sectionEarthworkConfig: {
      startMileage: asFiniteNumber(rawSecEw.startMileage, defSecEw.startMileage),
      stationInterval: Math.max(
        0.5,
        asFiniteNumber(rawSecEw.stationInterval, defSecEw.stationInterval)
      ),
      includeAlignmentVertices: asBoolean(
        rawSecEw.includeAlignmentVertices,
        defSecEw.includeAlignmentVertices
      ),
      leftWidth: Math.max(0, asFiniteNumber(rawSecEw.leftWidth, defSecEw.leftWidth)),
      rightWidth: Math.max(0, asFiniteNumber(rawSecEw.rightWidth, defSecEw.rightWidth)),
      sampleStep: Math.max(0.1, asFiniteNumber(rawSecEw.sampleStep, defSecEw.sampleStep)),
      useUniformDesignElevation: asBoolean(
        rawSecEw.useUniformDesignElevation,
        defSecEw.useUniformDesignElevation
      ),
      designGlobalZ: asFiniteNumber(rawSecEw.designGlobalZ, defSecEw.designGlobalZ),
      volumeMethod: rawSecEw.volumeMethod === 1 ? 1 : 0,
      showProfileOverlay: asBoolean(rawSecEw.showProfileOverlay, defSecEw.showProfileOverlay),
    },
    balanceElevationConfig: {
      cutToFillRatio: Math.max(
        0.05,
        Math.min(10.0, asFiniteNumber(rawBal.cutToFillRatio, defBal.cutToFillRatio))
      ),
      targetNetVolumeM3: asFiniteNumber(rawBal.targetNetVolumeM3, defBal.targetNetVolumeM3),
      elevationToleranceM: Math.max(
        1e-6,
        asFiniteNumber(rawBal.elevationToleranceM, defBal.elevationToleranceM)
      ),
      showBalancePlaneOverlay: asBoolean(
        rawBal.showBalancePlaneOverlay,
        defBal.showBalancePlaneOverlay
      ),
    },
    earthworkTasks,
    displaySettings: {
      viewMode: rawView.viewMode === '2d' ? '2d' : '3d',
      showSurface: asBoolean(rawView.showSurface, defView.showSurface),
      showWireframe: asBoolean(rawView.showWireframe, defView.showWireframe),
      showContours: asBoolean(rawView.showContours, defView.showContours),
      enable3DShading: asBoolean(rawView.enable3DShading, defView.enable3DShading),
      showPointCloud: asBoolean(rawView.showPointCloud, defView.showPointCloud),
      enableEdl: asBoolean(rawView.enableEdl, defView.enableEdl),
      showRefGrid: asBoolean(rawView.showRefGrid, defView.showRefGrid),
      pointCloudPeriodTint: asBoolean(rawView.pointCloudPeriodTint, defView.pointCloudPeriodTint),
      tinRenderMode: Math.max(0, Math.min(3, Math.round(asFiniteNumber(rawView.tinRenderMode, 0)))),
      contourInterval: Math.max(0.05, asFiniteNumber(rawView.contourInterval, 1.0)),
      contourMajorEvery: Math.max(1, Math.round(asFiniteNumber(rawView.contourMajorEvery, 5))),
      zExaggeration: Math.max(1.0, Math.min(5.0, asFiniteNumber(rawView.zExaggeration, 1.0))),
      pointBudget: Math.max(
        1_000_000,
        Math.min(20_000_000, Math.round(asFiniteNumber(rawView.pointBudget, 8_000_000)))
      ),
    },
  };
}

