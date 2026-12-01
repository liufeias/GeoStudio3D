/**
 * @file project_schema.ts
 * @brief GeoStudio 3D `.geoproj` 工程持久化契约、流程式 Ribbon / 检查器模型与运行时强校验器
 *
 * 企业级工程数据规范：
 *   1. `.geoproj` 采用可读、可版本演进的 UTF-8 JSON 格式（`schemaVersion: '1.0'`），
 *      完整保存多期测绘数据路径与显示配置、全部 CAD 矢量实体（高程点/PLINE/3DPOLY）、
 *      放坡设计参数、土方算量方案报告台账以及三维视口渲染配置；
 *   2. 内置严格的运行时结构校验函数 `parseAndValidateProjectFile`，对损坏、截断或手动误改的
 *      `.geoproj` 文件给出精准中文诊断并做合理默认值兜底，绝不因缺字段引发未捕获运行时异常；
 *   3. 统一定义 5 步流程式顶部标签页 (`RibbonTabId`) 与右侧上下文动态检查器目标 (`InspectorTarget`)，
 *      确保左侧工程资源树、顶部功能区与右侧属性面板严格解耦又高度协同。
 */

import { CadElevationMode, CadPolylineEntity } from '../cad/cad_types';
import {
  EarthworkSummary,
  PeriodSourceFormat,
  SlopeStageSpec,
  SlotId,
} from './geo_protocol';

export const GEOPROJ_SCHEMA_VERSION = '1.0';
export const GEOPROJ_APP_VERSION = '3.0.0';

/**
 * 顶部 5 步工程作业流水线标签页枚举
 *   - project   ：1. 工程与数据（新建/打开/保存工程、导入 .dat/.sjw、导出成果）
 *   - surface   ：2. 地形曲面（构网/抽稀/长边裁剪、7 大三角网拓扑修编工具）
 *   - cad       ：3. CAD 绘测（SELECT / ERASE / OOPS / POINT / PLINE / 3DPOLY / 转三维线）
 *   - grading   ：4. 场地与放坡（向内/向外多级放坡、最后一级自动延长求交、缝合原地面）
 *   - earthwork ：5. 土方算量（任意两期三棱柱精确算量、网格估算、算量方案台账管理）
 */
export type RibbonTabId = 'project' | 'surface' | 'cad' | 'grading' | 'earthwork';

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
  | { kind: 'earthwork_task'; taskId: string | null };

/**
 * 视口悬浮工具条共享三维渲染显示配置
 */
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

/**
 * 持久化保存在工程资源树中的单个土方算量方案与成果报告记录
 */
export interface EarthworkTaskRecord {
  id: string;
  name: string;
  method: 'exact' | 'grid';
  baseSlot: SlotId;
  baseName: string;
  targetSlot: SlotId;
  targetName: string;
  roiName: string;
  createdAt: number;
  summary: EarthworkSummary;
}

/**
 * 多级放坡持久化设计配置快照
 */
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

/**
 * `.geoproj` 文件中记录的单期测绘数据元数据（保存源路径、样式与构网参数，避免工程文件臃肿）
 */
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

/**
 * `.geoproj` 完整工程文件顶层结构
 */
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
  };
  gradingConfig: SavedGradingConfig;
  earthworkTasks: EarthworkTaskRecord[];
  displaySettings: ViewportDisplaySettings;
}

/**
 * 创建标准默认三维视口显示配置
 */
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

/**
 * 创建标准默认三级放坡配置
 */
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

function asFiniteNumber(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function asBoolean(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function asOptionalSlot(val: unknown): SlotId | null {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 ? val : null;
}

/**
 * 解析并严格校验 `.geoproj` JSON 字符串，兼容版本升级并对缺失的非关键字段做安全默认补齐
 */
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

  // 校验多期测绘数据清单
  const periods: SavedPeriodEntry[] = [];
  if (Array.isArray(obj.periods)) {
    for (const item of obj.periods) {
      if (typeof item !== 'object' || item === null) continue;
      const p = item as Record<string, unknown>;
      if (typeof p.filePath !== 'string' || p.filePath.trim().length === 0) continue;
      periods.push({
        savedSlot: asOptionalSlot(p.savedSlot) ?? periods.length,
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : `第${periods.length + 1}期`,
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

  // 校验 CAD 矢量实体列表（POINT / PLINE / 3DPOLY）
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
        name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : `${kind}-${cadEntities.length + 1}`,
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

  // 校验绘制高程采集默认配置
  const rawCadCfg =
    typeof obj.cadDrawConfig === 'object' && obj.cadDrawConfig !== null
      ? (obj.cadDrawConfig as Record<string, unknown>)
      : {};
  const elevMode: CadElevationMode =
    rawCadCfg.elevationMode === 'uniform' || rawCadCfg.elevationMode === 'manual_step'
      ? rawCadCfg.elevationMode
      : 'tin';

  // 校验槽位与 CAD 实体绑定
  const rawBind =
    typeof obj.bindings === 'object' && obj.bindings !== null
      ? (obj.bindings as Record<string, unknown>)
      : {};

  // 校验多级放坡配置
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

  // 校验历史土方算量任务记录
  const earthworkTasks: EarthworkTaskRecord[] = [];
  if (Array.isArray(obj.earthworkTasks)) {
    for (const tRaw of obj.earthworkTasks) {
      if (typeof tRaw !== 'object' || tRaw === null) continue;
      const t = tRaw as Record<string, unknown>;
      if (typeof t.id !== 'string' || typeof t.summary !== 'object' || t.summary === null) continue;
      earthworkTasks.push({
        id: t.id,
        name: typeof t.name === 'string' ? t.name : `算量方案-${earthworkTasks.length + 1}`,
        method: t.method === 'grid' ? 'grid' : 'exact',
        baseSlot: asOptionalSlot(t.baseSlot) ?? 0,
        baseName: typeof t.baseName === 'string' ? t.baseName : '基准期',
        targetSlot: asOptionalSlot(t.targetSlot) ?? 1,
        targetName: typeof t.targetName === 'string' ? t.targetName : '对比期',
        roiName: typeof t.roiName === 'string' ? t.roiName : '全部重叠区',
        createdAt: asFiniteNumber(t.createdAt, Date.now()),
        summary: t.summary as EarthworkSummary,
      });
    }
  }

  // 校验视口显示设置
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

