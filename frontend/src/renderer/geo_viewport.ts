/**
 * @file geo_viewport.ts
 * @brief Z-up 多期测绘三维交互主视口（独立多通道可视化 + AutoCAD 矢量实体与动态橡皮筋渲染引擎）
 *
 * 本次 CAD 绘图渲染深度集成特性：
 *   1. 【全场景无死角 CAD 射线拾取】：
 *      - 当处于 `PLINE` / `3DPOLY` 绘图模式时，鼠标实时移动采用 60FPS 零延迟水平工作平面交点
 *        驱动橡皮筋，同时异步以 30ms 节流向 C++ 内核请求三角网精确三维交点刷新高程；
 *      - 当用户左键点击落点时，自动优先执行 C++ 内核精确三角网射线求交（毫米级贴合地形），
 *        若测区尚未加载三角网或光标位于三角网之外，无缝回退至工作基准平面 `Z = cadFallbackLocalZ`，
 *        保证用户随时随地都能流畅绘制 `PLINE` 与 `3DPOLY`。
 *   2. 【持久化 CAD 矢量实体图层与工程角色可视化】：
 *      - 在 `terrainWorldGroup` 中独立维护 `cadEntitiesGroup`，自动随高程立体夸张倍率精准贴合地形；
 *      - 自动高亮当前选中的矢量线及其全部控制顶点夹点，并为设为“土方计算范围线 (ROI)”或“放坡轮廓”
 *        的闭合线叠加醒目标识色，直观区分不同用途的工程边界线。
 *   3. 【AutoCAD 风格实时动态预览与捕捉指示器】：
 *      - 独立 `cadPreviewGroup` 实时绘制已确认路径、亮黄直线/光滑圆弧橡皮筋及闭合参考虚线；
 *      - 独立 `cadSnapMarkerObj`（屏幕像素恒定大小的 AutoCAD 亮绿捕捉框）与 `cadFocusVertexObj`
 *        （逐节点高程采集时的品红聚焦球体），在高程夸张倍率下依然保持几何圆润不变形。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { IGeoKernelBridge, frontendLogger } from '../bridge/kernel_bridge';
import {
  CadPolylineEntity,
  CadRubberBandPreview,
  CadSnapResult,
  tessellateEntityToPoints,
} from '../cad/cad_types';
import {
  RayHitResult,
  SlotId,
  SurfaceSlot,
  isSystemDerivedSlot,
} from '../types/geo_protocol';
import {
  createEdlPostProcessMaterial,
  createPointCloudMaterial,
} from '../shaders/point_cloud_edl';
import {
  TinRenderMode,
  createTerrainTinMaterial,
} from '../shaders/terrain_tin_shader';
import { OctreeLodManager } from './octree_lod_manager';
import { TinTileManager } from './tin_tile_manager';

export type ViewportCameraMode = '3d' | '2d';

export interface ViewportPickEvent {
  slot: SlotId;
  button: number;
  rayOrigin: [number, number, number];
  rayDir: [number, number, number];
  hit: RayHitResult;
}

export interface ViewportStatsSummary {
  fps: number;
  visiblePoints: number;
  tinTriangles: number;
  cachedTiles: number;
}

/**
 * 释放 Three.js Group 下全部子对象的几何体与材质资源（防显存泄漏）
 */
function clearThreeGroupResources(group: THREE.Group): void {
  while (group.children.length > 0) {
    const child = group.children[group.children.length - 1];
    group.remove(child);
    if (
      child instanceof THREE.Mesh ||
      child instanceof THREE.Line ||
      child instanceof THREE.LineSegments ||
      child instanceof THREE.Points
    ) {
      child.geometry.dispose();
      if (Array.isArray(child.material)) {
        for (const m of child.material) m.dispose();
      } else {
        child.material.dispose();
      }
    }
  }
}

export class GeoViewport3D {
  private readonly canvas: HTMLCanvasElement;
  private readonly bridge: IGeoKernelBridge;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;

  // 双通道场景与高程夸张世界容器
  private readonly pointCloudScene: THREE.Scene;
  private readonly pointWorldGroup: THREE.Group;
  private readonly meshOverlayScene: THREE.Scene;
  private readonly terrainWorldGroup: THREE.Group;

  // 三维工程基准参考网格与坐标轴辅助组
  private readonly referenceHelperGroup: THREE.Group;
  private referenceGridObj: THREE.GridHelper | null = null;
  private referenceAxesObj: THREE.AxesHelper | null = null;

  // EDL 离屏渲染目标与全屏合成 Quad
  private edlRenderTarget: THREE.WebGLRenderTarget;
  private readonly edlQuadScene: THREE.Scene;
  private readonly edlQuadCamera: THREE.OrthographicCamera;
  private readonly edlMaterial: THREE.ShaderMaterial;

  // 任意期数动态点云八叉树管理器池 & 全量三角网管理器池
  private readonly octreeManagers = new Map<SlotId, OctreeLodManager>();
  private readonly tinManagers = new Map<SlotId, TinTileManager>();

  // 全局渲染与独立显示通道状态
  private globalMinZ = -20.0;
  private globalMaxZ = 120.0;
  private globalRtcZ = 0.0;
  private globalPointBudget = 8_000_000;
  private globalPointTintMix = 0.0;
  private globalShowPointClouds = true;
  private globalTinRenderMode: TinRenderMode = TinRenderMode.ElevationHypsometric;
  private globalShowSurface = true;
  private globalShowWireframe = false;
  private globalShowContours = true;
  private globalEnable3DShading = true;
  private globalContourInterval = 1.0;
  private globalMajorContourEvery = 5.0;
  private globalShowRefGrid = true;
  private zExaggeration = 1.0;
  private viewMode: ViewportCameraMode = '3d';
  private activeInteractionSlot: SlotId | null = null;

  // 记录最近聚焦包围盒，便于 3D/2D 切换与参考网格定位
  private lastFocusMin: [number, number, number] = [-100, -100, -10];
  private lastFocusMax: [number, number, number] = [100, 100, 30];

  // 常规交互矢量叠加组（特征线草图、放坡线）
  private readonly vectorOverlayGroup: THREE.Group;
  private draftLineObj: THREE.Line | null = null;
  private daylightLineObj: THREE.Line | null = null;
  private gradingBaseLineObj: THREE.Line | null = null;
  private cursorMarkerObj: THREE.Mesh;

  // AutoCAD 持久化多段线实体层、实时橡皮筋预览层、对象捕捉标记与逐节点焦点球体
  private readonly cadEntitiesGroup: THREE.Group;
  private readonly cadPreviewGroup: THREE.Group;
  private readonly cadSnapMarkerObj: THREE.LineLoop;
  private readonly cadFocusVertexObj: THREE.Mesh;
  private cadDrawingActive = false;
  private cadFallbackLocalZ = 0.0;
  private lastValidTerrainLocalZ = 0.0;
  private cadSnapWorldPos: [number, number, number] | null = null;
  private cadFocusWorldPos: [number, number, number] | null = null;

  // 对外回调
  public onCursorTerrainMove?: (
    localPos: [number, number, number] | null,
    slot: SlotId | null
  ) => void;
  public onViewportClickPick?: (event: ViewportPickEvent) => void;
  public onCadPointerMove?: (
    localPos: [number, number, number],
    hitTin: boolean,
    clientX: number,
    clientY: number
  ) => void;
  public onCadPointerClick?: (
    localPos: [number, number, number],
    hitTin: boolean,
    button: number
  ) => void;

  private animFrameId = 0;
  private lastFpsTime = performance.now();
  private frameCountSinceLastFps = 0;
  private currentFps = 60;
  private pointerDownPos = new THREE.Vector2();
  private lastRayPickTime = 0;
  private lastLoggedMoveErrorTime = 0;
  private currentRtHeight = 900;

  constructor(canvas: HTMLCanvasElement, bridge: IGeoKernelBridge) {
    this.canvas = canvas;
    this.bridge = bridge;
    frontendLogger.info('VIEWPORT', '正在初始化 WebGL2 Z-up 多期三维工程与 CAD 主视口...');

    // 1. 初始化 WebGL2 渲染器
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.autoClear = false;
    this.renderer.setClearColor(0x0f1722, 1.0);

    // 2. 初始化测绘工程标准 Z-up 透视相机与轨道控制器
    this.camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.5, 50000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(0, -350, 280);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.target.set(0, 0, 0);

    // 3. 初始化双渲染场景与可动态缩放 Z 轴的地形世界容器
    this.pointCloudScene = new THREE.Scene();
    this.pointWorldGroup = new THREE.Group();
    this.pointWorldGroup.name = 'PointWorldGroup';
    this.pointCloudScene.add(this.pointWorldGroup);

    this.meshOverlayScene = new THREE.Scene();
    this.terrainWorldGroup = new THREE.Group();
    this.terrainWorldGroup.name = 'TerrainWorldGroup';
    this.meshOverlayScene.add(this.terrainWorldGroup);

    // 4. 初始化三维工程基准参考网格组
    this.referenceHelperGroup = new THREE.Group();
    this.referenceHelperGroup.name = 'ReferenceGridAndAxes';
    this.terrainWorldGroup.add(this.referenceHelperGroup);
    this.rebuildReferenceGrid(this.lastFocusMin, this.lastFocusMax);

    // 5. 初始化 EDL 离屏渲染目标与全屏深度合成 Quad
    const initW = Math.max(1, this.canvas.clientWidth);
    const initH = Math.max(1, this.canvas.clientHeight);
    this.edlRenderTarget = this.createEdlTarget(initW, initH);
    this.edlMaterial = createEdlPostProcessMaterial();
    this.edlQuadScene = new THREE.Scene();
    this.edlQuadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quadGeo = new THREE.PlaneGeometry(2, 2);
    const quadMesh = new THREE.Mesh(quadGeo, this.edlMaterial);
    quadMesh.frustumCulled = false;
    this.edlQuadScene.add(quadMesh);

    // 6. 初始化系统保留的 2 个多级放坡派生三角网槽位（槽位 2 = 放坡设计面，槽位 3 = 缝合地形）
    this.tinManagers.set(
      SurfaceSlot.GradingDesignOnly,
      new TinTileManager(
        this.bridge,
        SurfaceSlot.GradingDesignOnly,
        this.terrainWorldGroup,
        createTerrainTinMaterial({
          minZ: this.globalMinZ,
          maxZ: this.globalMaxZ,
          rtcZ: this.globalRtcZ,
          renderMode: TinRenderMode.GradingRegionClass,
          isGradingSurface: true,
          opacity: 0.94,
          showSurface: this.globalShowSurface,
          showContours: this.globalShowContours,
          enable3DShading: this.globalEnable3DShading,
          contourInterval: this.globalContourInterval,
          majorContourEvery: this.globalMajorContourEvery,
          zExaggeration: this.zExaggeration,
        }),
        '#f59e0b',
        0.02
      )
    );

    const mergedMgr = new TinTileManager(
      this.bridge,
      SurfaceSlot.GradingMergedTerrain,
      this.terrainWorldGroup,
      createTerrainTinMaterial({
        minZ: this.globalMinZ,
        maxZ: this.globalMaxZ,
        rtcZ: this.globalRtcZ,
        renderMode: this.globalTinRenderMode,
        isGradingSurface: true,
        opacity: 1.0,
        showSurface: this.globalShowSurface,
        showContours: this.globalShowContours,
        enable3DShading: this.globalEnable3DShading,
        contourInterval: this.globalContourInterval,
        majorContourEvery: this.globalMajorContourEvery,
        zExaggeration: this.zExaggeration,
      }),
      '#22c55e',
      0.0
    );
    mergedMgr.setVisible(false);
    this.tinManagers.set(SurfaceSlot.GradingMergedTerrain, mergedMgr);

    // 7. 初始化常规交互矢量叠加组与独立光标拾取球体
    this.vectorOverlayGroup = new THREE.Group();
    this.vectorOverlayGroup.name = 'InteractiveVectorOverlays';
    this.terrainWorldGroup.add(this.vectorOverlayGroup);

    const markerGeo = new THREE.SphereGeometry(0.8, 16, 12);
    const markerMat = new THREE.MeshBasicMaterial({ color: 0xffd43b, depthTest: false });
    this.cursorMarkerObj = new THREE.Mesh(markerGeo, markerMat);
    this.cursorMarkerObj.visible = false;
    this.cursorMarkerObj.renderOrder = 999;
    this.meshOverlayScene.add(this.cursorMarkerObj);

    // 8. 初始化 AutoCAD 持久化矢量实体层、实时橡皮筋层、对象捕捉绿框与逐节点聚焦球体
    this.cadEntitiesGroup = new THREE.Group();
    this.cadEntitiesGroup.name = 'CadPersistentEntities';
    this.terrainWorldGroup.add(this.cadEntitiesGroup);

    this.cadPreviewGroup = new THREE.Group();
    this.cadPreviewGroup.name = 'CadRubberBandPreview';
    this.terrainWorldGroup.add(this.cadPreviewGroup);

    const snapSquareGeo = new THREE.BufferGeometry();
    snapSquareGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
        3
      )
    );
    const snapSquareMat = new THREE.LineBasicMaterial({
      color: 0x22ff66,
      depthTest: false,
    });
    this.cadSnapMarkerObj = new THREE.LineLoop(snapSquareGeo, snapSquareMat);
    this.cadSnapMarkerObj.visible = false;
    this.cadSnapMarkerObj.renderOrder = 1005;
    this.meshOverlayScene.add(this.cadSnapMarkerObj);

    const focusGeo = new THREE.SphereGeometry(1.1, 18, 14);
    const focusMat = new THREE.MeshBasicMaterial({ color: 0xf43f5e, depthTest: false });
    this.cadFocusVertexObj = new THREE.Mesh(focusGeo, focusMat);
    this.cadFocusVertexObj.visible = false;
    this.cadFocusVertexObj.renderOrder = 1010;
    this.meshOverlayScene.add(this.cadFocusVertexObj);

    // 9. 绑定自适应、上下文恢复、右键拦截与射线拾取事件
    this.handleResize();
    window.addEventListener('resize', this.handleResize);
    this.canvas.addEventListener('contextmenu', this.handleCanvasContextMenu);
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestored);
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);

    this.startRenderLoop();
  }

  private handleCanvasContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private handleContextLost = (e: Event): void => {
    e.preventDefault();
    frontendLogger.error('VIEWPORT', '检测到 WebGL 上下文丢失 (webglcontextlost)');
  };

  private handleContextRestored = (): void => {
    frontendLogger.info('VIEWPORT', 'WebGL 上下文已自动恢复');
  };

  private createEdlTarget(width: number, height: number): THREE.WebGLRenderTarget {
    const target = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
    });
    target.depthTexture = new THREE.DepthTexture(width, height);
    target.depthTexture.type = THREE.UnsignedIntType;
    return target;
  }

  private handleResize = (): void => {
    const parent = this.canvas.parentElement;
    const width = Math.max(1, parent ? parent.clientWidth : window.innerWidth);
    const height = Math.max(1, parent ? parent.clientHeight : window.innerHeight);

    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);

    const dpr = this.renderer.getPixelRatio();
    const rtW = Math.max(1, Math.floor(width * dpr));
    const rtH = Math.max(1, Math.floor(height * dpr));
    this.currentRtHeight = rtH;

    this.edlRenderTarget.dispose();
    this.edlRenderTarget = this.createEdlTarget(rtW, rtH);
    this.edlMaterial.uniforms.uResolution.value.set(rtW, rtH);

    for (const oct of this.octreeManagers.values()) {
      oct.updateViewportHeight(rtH);
    }
  };

  private rebuildReferenceGrid(
    minPt: [number, number, number],
    maxPt: [number, number, number]
  ): void {
    if (this.referenceGridObj) {
      this.referenceHelperGroup.remove(this.referenceGridObj);
      this.referenceGridObj.geometry.dispose();
      this.referenceGridObj = null;
    }
    if (this.referenceAxesObj) {
      this.referenceHelperGroup.remove(this.referenceAxesObj);
      this.referenceAxesObj.geometry.dispose();
      this.referenceAxesObj = null;
    }

    const cx = 0.5 * (minPt[0] + maxPt[0]);
    const cy = 0.5 * (minPt[1] + maxPt[1]);
    const spanX = Math.max(20, maxPt[0] - minPt[0]);
    const spanY = Math.max(20, maxPt[1] - minPt[1]);
    const gridSize = Math.ceil(Math.max(spanX, spanY) * 1.35);
    const divisions = Math.max(10, Math.min(40, Math.round(gridSize / 25)));

    const grid = new THREE.GridHelper(gridSize, divisions, 0x33506d, 0x1d2d3e);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(cx, cy, minPt[2] - 0.5);
    this.referenceHelperGroup.add(grid);
    this.referenceGridObj = grid;

    const axesLen = Math.max(12, Math.min(80, gridSize * 0.14));
    const axes = new THREE.AxesHelper(axesLen);
    axes.position.set(minPt[0], minPt[1], minPt[2]);
    this.referenceHelperGroup.add(axes);
    this.referenceAxesObj = axes;

    this.referenceHelperGroup.visible = this.globalShowRefGrid;
  }

  // ============================================================================
  // 一、AutoCAD 矢量实体渲染、动态橡皮筋、对象捕捉与逐节点焦点渲染接口
  // ============================================================================

  setCadDrawingActive(active: boolean, fallbackLocalZ?: number): void {
    this.cadDrawingActive = active;
    if (typeof fallbackLocalZ === 'number' && Number.isFinite(fallbackLocalZ)) {
      this.cadFallbackLocalZ = fallbackLocalZ;
      this.lastValidTerrainLocalZ = fallbackLocalZ;
    }
    if (!active) {
      this.setCadSnapIndicator(null);
    }
  }

  /**
   * 计算当前相机距离下对应约 14 屏幕像素的世界空间捕捉半径（米），保证远近缩放手感一致
   */
  getWorldSnapRadius(): number {
    const dist = this.camera.position.distanceTo(this.controls.target);
    const viewportH = Math.max(1, this.canvas.clientHeight);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const worldHeightAtTarget = 2.0 * Math.max(1.0, dist) * Math.tan(fovRad * 0.5);
    const metersPerPixel = worldHeightAtTarget / viewportH;
    return Math.max(0.15, metersPerPixel * 14.0);
  }

  /**
   * 同步渲染全部持久化 CAD 多段线实体（PLINE 与 3DPOLY），自动突出显示选中线、ROI 线与放坡轮廓线
   */
  syncCadEntities(
    entities: readonly CadPolylineEntity[],
    selectedId: string | null,
    activeRoiId: string | null,
    gradingContourId: string | null
  ): void {
    clearThreeGroupResources(this.cadEntitiesGroup);

    for (const ent of entities) {
      if (!ent.visible || ent.vertices.length < 2) continue;
      const pts = tessellateEntityToPoints(ent, 0.8, ent.closed);
      if (pts.length < 2) continue;

      const isSelected = ent.id === selectedId;
      const isRoi = ent.id === activeRoiId;
      const isGrading = ent.id === gradingContourId;

      const zLift = isSelected ? 0.16 : 0.10;
      const positions: number[] = [];
      for (const p of pts) {
        positions.push(p[0], p[1], p[2] + zLift);
      }

      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));

      let lineColor = new THREE.Color(ent.colorHex);
      if (isSelected) {
        lineColor = new THREE.Color(0xfff04d);
      } else if (isRoi) {
        lineColor = new THREE.Color(0x22d3ee);
      } else if (isGrading) {
        lineColor = new THREE.Color(0xf97316);
      }

      const lineMat = new THREE.LineBasicMaterial({
        color: lineColor,
        depthTest: !isSelected,
        transparent: true,
        opacity: isSelected ? 1.0 : 0.94,
      });

      const lineObj = new THREE.Line(lineGeo, lineMat);
      lineObj.renderOrder = isSelected ? 960 : 920;
      this.cadEntitiesGroup.add(lineObj);

      // 选中实体或 3DPOLY 实体叠加显示控制顶点夹点（AutoCAD 经典蓝/黄夹点风格）
      if (isSelected || ent.kind === '3DPOLY') {
        const vPositions: number[] = [];
        for (const v of ent.vertices) {
          const vz = ent.kind === 'PLINE' ? ent.constantLocalZ : v.z;
          vPositions.push(v.x, v.y, vz + zLift + 0.02);
        }
        const ptsGeo = new THREE.BufferGeometry();
        ptsGeo.setAttribute('position', new THREE.Float32BufferAttribute(vPositions, 3));
        const ptsMat = new THREE.PointsMaterial({
          color: isSelected ? 0x38bdf8 : lineColor,
          size: isSelected ? 7.5 : 4.5,
          sizeAttenuation: false,
          depthTest: false,
        });
        const ptsObj = new THREE.Points(ptsGeo, ptsMat);
        ptsObj.renderOrder = 965;
        this.cadEntitiesGroup.add(ptsObj);
      }
    }
  }

  /**
   * 实时渲染 AutoCAD PLINE / 3DPOLY 动态橡皮筋预览（已绘路径 + 光标直线/圆弧 + 闭合虚线 + 顶点）
   */
  setCadPreview(preview: CadRubberBandPreview): void {
    clearThreeGroupResources(this.cadPreviewGroup);
    if (!preview.active) return;

    // 1. 已确定段落（亮青色实线）
    if (preview.committedPoints.length >= 2) {
      const verts: number[] = [];
      for (const p of preview.committedPoints) {
        verts.push(p[0], p[1], p[2] + 0.18);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
      const line = new THREE.Line(geo, mat);
      line.renderOrder = 975;
      this.cadPreviewGroup.add(line);
    }

    // 2. 动态橡皮筋段（亮黄直线或实时相切圆弧）
    if (preview.previewSegmentPoints.length >= 2) {
      const verts: number[] = [];
      for (const p of preview.previewSegmentPoints) {
        verts.push(p[0], p[1], p[2] + 0.19);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mat = new THREE.LineBasicMaterial({ color: 0xfacc15, depthTest: false });
      const line = new THREE.Line(geo, mat);
      line.renderOrder = 980;
      this.cadPreviewGroup.add(line);
    }

    // 3. 闭合参考虚线（浅白半透明）
    if (preview.closeHintSegment.length >= 2) {
      const verts: number[] = [];
      for (const p of preview.closeHintSegment) {
        verts.push(p[0], p[1], p[2] + 0.17);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mat = new THREE.LineBasicMaterial({
        color: 0x94a3b8,
        transparent: true,
        opacity: 0.45,
        depthTest: false,
      });
      const line = new THREE.Line(geo, mat);
      line.renderOrder = 972;
      this.cadPreviewGroup.add(line);
    }

    // 4. 控制顶点标记
    if (preview.vertexMarkers.length > 0) {
      const verts: number[] = [];
      for (const p of preview.vertexMarkers) {
        verts.push(p[0], p[1], p[2] + 0.21);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mat = new THREE.PointsMaterial({
        color: 0xffffff,
        size: 6.5,
        sizeAttenuation: false,
        depthTest: false,
      });
      const ptsObj = new THREE.Points(geo, mat);
      ptsObj.renderOrder = 985;
      this.cadPreviewGroup.add(ptsObj);
    }
  }

  /**
   * 更新 AutoCAD 对象捕捉 (OSNAP) 绿色方框指示器位置
   */
  setCadSnapIndicator(snap: CadSnapResult | null): void {
    if (!snap || !snap.snapped) {
      this.cadSnapWorldPos = null;
      this.cadSnapMarkerObj.visible = false;
      return;
    }
    this.cadSnapWorldPos = [...snap.localPos];
    this.cadSnapMarkerObj.visible = true;
    this.updateOverlayBillboardMarkers();
  }

  /**
   * 更新逐节点高程采集时的当前聚焦顶点球体（醒目品红色指示当前正编辑哪个节点）
   */
  setCadFocusVertex(localPos: [number, number, number] | null): void {
    if (!localPos) {
      this.cadFocusWorldPos = null;
      this.cadFocusVertexObj.visible = false;
      return;
    }
    this.cadFocusWorldPos = [...localPos];
    this.cadFocusVertexObj.visible = true;
    this.updateOverlayBillboardMarkers();
  }

  /**
   * 每帧维持捕捉绿框与聚焦球体的屏幕恒定尺寸并始终面向相机
   */
  private updateOverlayBillboardMarkers(): void {
    if (this.cadSnapWorldPos && this.cadSnapMarkerObj.visible) {
      this.cadSnapMarkerObj.position.set(
        this.cadSnapWorldPos[0],
        this.cadSnapWorldPos[1],
        this.cadSnapWorldPos[2] * this.zExaggeration
      );
      this.cadSnapMarkerObj.quaternion.copy(this.camera.quaternion);
      const dist = this.camera.position.distanceTo(this.cadSnapMarkerObj.position);
      const s = Math.max(0.35, dist * 0.0085);
      this.cadSnapMarkerObj.scale.set(s, s, s);
    }

    if (this.cadFocusWorldPos && this.cadFocusVertexObj.visible) {
      this.cadFocusVertexObj.position.set(
        this.cadFocusWorldPos[0],
        this.cadFocusWorldPos[1],
        this.cadFocusWorldPos[2] * this.zExaggeration
      );
      const dist = this.camera.position.distanceTo(this.cadFocusVertexObj.position);
      const s = Math.max(0.45, dist * 0.009);
      this.cadFocusVertexObj.scale.set(s, s, s);
    }
  }

  // ============================================================================
  // 二、任意期数动态渲染图层池管理
  // ============================================================================

  registerPeriodLayer(
    slot: SlotId,
    colorHex: string,
    tinOpacity = 1.0,
    zBias = 0.0
  ): { octree: OctreeLodManager; tin: TinTileManager } {
    let octree = this.octreeManagers.get(slot);
    if (!octree) {
      const pcMat = createPointCloudMaterial({
        minZ: this.globalMinZ,
        maxZ: this.globalMaxZ,
        pointSize: 2.4,
        tintColor: new THREE.Color(colorHex),
        tintMix: this.globalPointTintMix,
      });
      octree = new OctreeLodManager(this.bridge, slot, this.pointWorldGroup, pcMat);
      octree.updateViewportHeight(this.currentRtHeight);
      octree.setZExaggeration(this.zExaggeration);
      this.octreeManagers.set(slot, octree);
    } else {
      octree.setTintColor(colorHex);
      octree.setTintMix(this.globalPointTintMix);
    }

    let tin = this.tinManagers.get(slot);
    if (!tin) {
      const tinMat = createTerrainTinMaterial({
        minZ: this.globalMinZ,
        maxZ: this.globalMaxZ,
        rtcZ: this.globalRtcZ,
        renderMode: this.globalTinRenderMode,
        tintColor: new THREE.Color(colorHex),
        opacity: tinOpacity,
        showSurface: this.globalShowSurface,
        showContours: this.globalShowContours,
        enable3DShading: this.globalEnable3DShading,
        contourInterval: this.globalContourInterval,
        majorContourEvery: this.globalMajorContourEvery,
        zExaggeration: this.zExaggeration,
      });
      tin = new TinTileManager(
        this.bridge,
        slot,
        this.terrainWorldGroup,
        tinMat,
        colorHex,
        zBias
      );
      tin.setWireframeVisible(this.globalShowWireframe);
      this.tinManagers.set(slot, tin);
    } else {
      tin.setTintColor(colorHex);
      tin.setOpacity(tinOpacity);
      tin.setZBias(zBias);
    }

    this.rebalancePointBudgets();
    return { octree, tin };
  }

  removePeriodLayer(slot: SlotId): void {
    if (isSystemDerivedSlot(slot)) {
      this.tinManagers.get(slot)?.clearAll();
      return;
    }

    const oct = this.octreeManagers.get(slot);
    if (oct) {
      oct.dispose();
      this.octreeManagers.delete(slot);
    }

    const tin = this.tinManagers.get(slot);
    if (tin) {
      tin.dispose();
      this.tinManagers.delete(slot);
    }

    if (this.activeInteractionSlot === slot) {
      this.activeInteractionSlot = null;
      this.cursorMarkerObj.visible = false;
    }

    this.rebalancePointBudgets();
  }

  clearAllUserPeriodLayers(): void {
    for (const [slot, oct] of this.octreeManagers.entries()) {
      oct.dispose();
      this.octreeManagers.delete(slot);
    }
    for (const [slot, tin] of this.tinManagers.entries()) {
      if (isSystemDerivedSlot(slot)) {
        tin.clearAll();
      } else {
        tin.dispose();
        this.tinManagers.delete(slot);
      }
    }
    this.activeInteractionSlot = null;
    this.cursorMarkerObj.visible = false;
    this.updateDraftPolyline([], false);
    this.updateGradingOverlayLines([], []);
  }

  getOctreeManager(slot: SlotId): OctreeLodManager | undefined {
    return this.octreeManagers.get(slot);
  }

  getTinManager(slot: SlotId): TinTileManager | undefined {
    return this.tinManagers.get(slot);
  }

  setActiveInteractionSlot(slot: SlotId | null): void {
    this.activeInteractionSlot = slot;
    if (slot === null) {
      this.cursorMarkerObj.visible = false;
    }
  }

  // ============================================================================
  // 三、独立显示通道、设色模式、3D/2D 视图与高程夸张控制
  // ============================================================================

  setGlobalPointCloudVisible(visible: boolean): void {
    this.globalShowPointClouds = visible;
    this.pointWorldGroup.visible = visible;
  }

  setGlobalPointBudget(totalBudget: number): void {
    this.globalPointBudget = Math.max(500_000, Math.floor(totalBudget));
    this.rebalancePointBudgets();
  }

  rebalancePointBudgets(): void {
    const activeOctrees: OctreeLodManager[] = [];
    for (const oct of this.octreeManagers.values()) {
      if (oct.isLayerVisible() && oct.isOctreeBuilt()) {
        activeOctrees.push(oct);
      }
    }
    const activeCount = Math.max(1, activeOctrees.length);
    const perSlotBudget = Math.max(250_000, Math.floor(this.globalPointBudget / activeCount));
    for (const oct of this.octreeManagers.values()) {
      oct.setPointBudget(perSlotBudget);
    }
  }

  setPointCloudTintMix(mix: number): void {
    this.globalPointTintMix = Math.max(0.0, Math.min(1.0, mix));
    for (const oct of this.octreeManagers.values()) {
      oct.setTintMix(this.globalPointTintMix);
    }
  }

  setEdlEnabled(enabled: boolean): void {
    this.edlMaterial.uniforms.uEnableEdl.value = enabled ? 1 : 0;
  }

  updateGlobalElevationBounds(minZ: number, maxZ: number, rtcZ?: number): void {
    this.globalMinZ = minZ;
    this.globalMaxZ = maxZ;
    if (typeof rtcZ === 'number' && Number.isFinite(rtcZ)) {
      this.globalRtcZ = rtcZ;
    }
    for (const oct of this.octreeManagers.values()) {
      oct.updateElevationRange(minZ, maxZ);
    }
    for (const mgr of this.tinManagers.values()) {
      mgr.updateElevationRange(minZ, maxZ);
      mgr.setRtcOriginZ(this.globalRtcZ);
    }
  }

  setAllTinSurfaceVisible(show: boolean): void {
    this.globalShowSurface = show;
    for (const mgr of this.tinManagers.values()) {
      mgr.setSurfaceVisible(show);
    }
  }

  setAllTinWireframe(show: boolean): void {
    this.globalShowWireframe = show;
    for (const mgr of this.tinManagers.values()) {
      mgr.setWireframeVisible(show);
    }
  }

  setAllTinContoursVisible(show: boolean): void {
    this.globalShowContours = show;
    for (const mgr of this.tinManagers.values()) {
      mgr.setContoursVisible(show);
    }
  }

  setContourInterval(intervalM: number, majorEvery = 5.0): void {
    this.globalContourInterval = Math.max(0.05, intervalM);
    this.globalMajorContourEvery = Math.max(1.0, majorEvery);
    for (const mgr of this.tinManagers.values()) {
      mgr.setContourInterval(this.globalContourInterval, this.globalMajorContourEvery);
    }
  }

  set3DShadingEnabled(enabled: boolean): void {
    this.globalEnable3DShading = enabled;
    for (const mgr of this.tinManagers.values()) {
      mgr.set3DShadingEnabled(enabled);
    }
  }

  setReferenceGridVisible(visible: boolean): void {
    this.globalShowRefGrid = visible;
    this.referenceHelperGroup.visible = visible;
  }

  setAllUserTinRenderMode(mode: TinRenderMode): void {
    this.globalTinRenderMode = mode;
    for (const [slot, mgr] of this.tinManagers.entries()) {
      if (slot !== SurfaceSlot.GradingDesignOnly) {
        mgr.setRenderMode(mode);
      }
    }
  }

  setZExaggeration(factor: number): void {
    const safe = Math.max(0.5, Math.min(10.0, factor));
    if (Math.abs(safe - this.zExaggeration) < 1e-4) return;

    const ratio = safe / this.zExaggeration;
    this.zExaggeration = safe;

    this.pointWorldGroup.scale.set(1, 1, safe);
    this.terrainWorldGroup.scale.set(1, 1, safe);

    for (const mgr of this.tinManagers.values()) {
      mgr.setZExaggeration(safe);
    }
    for (const oct of this.octreeManagers.values()) {
      oct.setZExaggeration(safe);
    }

    this.controls.target.z *= ratio;
    this.camera.position.z *= ratio;
    this.controls.update();
    this.updateOverlayBillboardMarkers();
  }

  setViewMode(mode: ViewportCameraMode): void {
    this.viewMode = mode;
    if (mode === '2d') {
      this.controls.enableRotate = false;
      this.controls.minPolarAngle = 0.0001;
      this.controls.maxPolarAngle = 0.0001;
      this.focusOnLocalBounds(this.lastFocusMin, this.lastFocusMax);
    } else {
      this.controls.enableRotate = true;
      this.controls.minPolarAngle = 0.0;
      this.controls.maxPolarAngle = Math.PI * 0.495;
      this.focusOnLocalBounds(this.lastFocusMin, this.lastFocusMax);
    }
  }

  getViewMode(): ViewportCameraMode {
    return this.viewMode;
  }

  focusOnLocalBounds(
    minPt: [number, number, number],
    maxPt: [number, number, number]
  ): void {
    this.lastFocusMin = [...minPt];
    this.lastFocusMax = [...maxPt];
    this.rebuildReferenceGrid(minPt, maxPt);

    const cx = 0.5 * (minPt[0] + maxPt[0]);
    const cy = 0.5 * (minPt[1] + maxPt[1]);
    const cz = 0.5 * (minPt[2] + maxPt[2]) * this.zExaggeration;
    const spanX = Math.max(10, maxPt[0] - minPt[0]);
    const spanY = Math.max(10, maxPt[1] - minPt[1]);
    const spanZ = Math.max(5, (maxPt[2] - minPt[2]) * this.zExaggeration);
    const diag = Math.hypot(spanX, spanY, spanZ);

    this.controls.target.set(cx, cy, cz);

    if (this.viewMode === '2d') {
      this.camera.position.set(cx, cy - diag * 0.001, cz + diag * 1.15);
    } else {
      this.camera.position.set(cx - diag * 0.25, cy - diag * 0.68, cz + diag * 0.58);
    }

    this.camera.near = Math.max(0.2, diag * 0.0005);
    this.camera.far = Math.max(20000, diag * 28.0);
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  updateDraftPolyline(points: Array<[number, number, number]>, closeLoop: boolean): void {
    if (this.draftLineObj) {
      this.vectorOverlayGroup.remove(this.draftLineObj);
      this.draftLineObj.geometry.dispose();
      this.draftLineObj = null;
    }
    if (points.length === 0) return;

    const verts: number[] = [];
    for (const p of points) {
      verts.push(p[0], p[1], p[2] + 0.15);
    }
    if (closeLoop && points.length >= 3) {
      verts.push(points[0][0], points[0][1], points[0][2] + 0.15);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const mat = new THREE.LineBasicMaterial({ color: 0xffeb3b, depthTest: false });
    this.draftLineObj = new THREE.Line(geo, mat);
    this.draftLineObj.renderOrder = 950;
    this.vectorOverlayGroup.add(this.draftLineObj);
  }

  updateGradingOverlayLines(
    basePoly: Array<[number, number, number]>,
    daylightPoly: Array<[number, number, number]>
  ): void {
    if (this.gradingBaseLineObj) {
      this.vectorOverlayGroup.remove(this.gradingBaseLineObj);
      this.gradingBaseLineObj.geometry.dispose();
      this.gradingBaseLineObj = null;
    }
    if (this.daylightLineObj) {
      this.vectorOverlayGroup.remove(this.daylightLineObj);
      this.daylightLineObj.geometry.dispose();
      this.daylightLineObj = null;
    }

    if (basePoly.length >= 3) {
      const verts: number[] = [];
      for (const p of basePoly) verts.push(p[0], p[1], p[2] + 0.12);
      verts.push(basePoly[0][0], basePoly[0][1], basePoly[0][2] + 0.12);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mat = new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false });
      this.gradingBaseLineObj = new THREE.Line(geo, mat);
      this.gradingBaseLineObj.renderOrder = 940;
      this.vectorOverlayGroup.add(this.gradingBaseLineObj);
    }

    if (daylightPoly.length >= 2) {
      const verts: number[] = [];
      for (const p of daylightPoly) verts.push(p[0], p[1], p[2] + 0.12);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mat = new THREE.LineBasicMaterial({ color: 0xff5252, depthTest: false });
      this.daylightLineObj = new THREE.Line(geo, mat);
      this.daylightLineObj.renderOrder = 945;
      this.vectorOverlayGroup.add(this.daylightLineObj);
    }
  }

  getStatsSummary(): ViewportStatsSummary {
    let totalVisPts = 0;
    let totalTiles = 0;
    if (this.globalShowPointClouds) {
      for (const oct of this.octreeManagers.values()) {
        totalVisPts += oct.getVisiblePointCount();
        totalTiles += oct.getCachedTileCount();
      }
    }

    let totalTris = 0;
    for (const mgr of this.tinManagers.values()) {
      totalTris += mgr.getTotalTriangleCount();
      totalTiles += mgr.getLoadedTileCount();
    }

    return {
      fps: this.currentFps,
      visiblePoints: totalVisPts,
      tinTriangles: totalTris,
      cachedTiles: totalTiles,
    };
  }

  // ============================================================================
  // 四、鼠标三维射线逆变换、工作平面兜底求交与 CAD/地形统一交互拾取
  // ============================================================================

  private computeUnscaledLocalRay(clientX: number, clientY: number): {
    origin: [number, number, number];
    dir: [number, number, number];
  } {
    const rect = this.canvas.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ndcY = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);

    const invZ = 1.0 / this.zExaggeration;
    const o = raycaster.ray.origin;
    const d = raycaster.ray.direction;

    const unscaledDir = new THREE.Vector3(d.x, d.y, d.z * invZ).normalize();
    return {
      origin: [o.x, o.y, o.z * invZ],
      dir: [unscaledDir.x, unscaledDir.y, unscaledDir.z],
    };
  }

  /**
   * 射线与水平工作基准平面 `Z = planeLocalZ` 的精确解析求交（支持无三角网或测区外绘制 CAD 线）
   */
  private intersectWorkingPlane(
    rayOrigin: [number, number, number],
    rayDir: [number, number, number],
    planeLocalZ: number
  ): [number, number, number] | null {
    if (Math.abs(rayDir[2]) < 1e-6) {
      return null;
    }
    const t = (planeLocalZ - rayOrigin[2]) / rayDir[2];
    if (!Number.isFinite(t) || t <= 0) {
      return null;
    }
    return [
      rayOrigin[0] + t * rayDir[0],
      rayOrigin[1] + t * rayDir[1],
      planeLocalZ,
    ];
  }

  private resolvePickTargetSlot(): SlotId | null {
    if (this.activeInteractionSlot !== null) {
      const activeMgr = this.tinManagers.get(this.activeInteractionSlot);
      if (activeMgr && activeMgr.getLoadedTileCount() > 0) {
        return this.activeInteractionSlot;
      }
    }
    for (const [slot, mgr] of this.tinManagers.entries()) {
      if (!isSystemDerivedSlot(slot) && mgr.isLayerVisible() && mgr.getLoadedTileCount() > 0) {
        return slot;
      }
    }
    return null;
  }

  private handlePointerDown = (e: PointerEvent): void => {
    this.pointerDownPos.set(e.clientX, e.clientY);
  };

  private handlePointerMove = (e: PointerEvent): void => {
    const ray = this.computeUnscaledLocalRay(e.clientX, e.clientY);
    const targetSlot = this.resolvePickTargetSlot();

    // 1. CAD 绘图模式下先以零延迟基准面求交实时刷新 60FPS 橡皮筋与捕捉框
    if (this.cadDrawingActive) {
      const planePt = this.intersectWorkingPlane(
        ray.origin,
        ray.dir,
        this.lastValidTerrainLocalZ
      );
      if (planePt) {
        this.onCadPointerMove?.(planePt, false, e.clientX, e.clientY);
        if (targetSlot === null) {
          this.onCursorTerrainMove?.(planePt, null);
        }
      }
    }

    const now = performance.now();
    if (now - this.lastRayPickTime < 30) return;
    this.lastRayPickTime = now;

    if (targetSlot === null) {
      this.cursorMarkerObj.visible = false;
      if (!this.cadDrawingActive) {
        this.onCursorTerrainMove?.(null, null);
      }
      return;
    }

    void this.bridge
      .pickTinByRay(targetSlot, ray.origin, ray.dir)
      .then((hit) => {
        if (hit.hit) {
          this.lastValidTerrainLocalZ = hit.hitLocalPos[2];
          this.cursorMarkerObj.visible = true;
          this.cursorMarkerObj.position.set(
            hit.hitLocalPos[0],
            hit.hitLocalPos[1],
            hit.hitLocalPos[2] * this.zExaggeration
          );
          const dist = this.camera.position.distanceTo(this.cursorMarkerObj.position);
          const s = Math.max(0.25, dist * 0.0055);
          this.cursorMarkerObj.scale.set(s, s, s);
          this.onCursorTerrainMove?.(hit.hitLocalPos, targetSlot);

          if (this.cadDrawingActive) {
            this.onCadPointerMove?.(hit.hitLocalPos, true, e.clientX, e.clientY);
          }
        } else {
          this.cursorMarkerObj.visible = false;
          if (!this.cadDrawingActive) {
            this.onCursorTerrainMove?.(null, targetSlot);
          }
        }
      })
      .catch((err) => {
        if (frontendLogger.isEnabled() && now - this.lastLoggedMoveErrorTime > 1000) {
          this.lastLoggedMoveErrorTime = now;
          frontendLogger.warn('PICK', () => `光标实时悬停拾取异常 (槽位 ${targetSlot})`, err);
        }
      });
  };

  private handlePointerUp = (e: PointerEvent): void => {
    const moveDist = Math.hypot(
      e.clientX - this.pointerDownPos.x,
      e.clientY - this.pointerDownPos.y
    );
    if (moveDist > 4.0) return;

    const ray = this.computeUnscaledLocalRay(e.clientX, e.clientY);
    const targetSlot = this.resolvePickTargetSlot();

    // 分支 A：当前正处于 AutoCAD PLINE / 3DPOLY 绘图模式
    if (this.cadDrawingActive) {
      if (e.button === 2) {
        this.onCadPointerClick?.([0, 0, this.cadFallbackLocalZ], false, 2);
        return;
      }
      if (targetSlot !== null) {
        void this.bridge
          .pickTinByRay(targetSlot, ray.origin, ray.dir)
          .then((hit) => {
            if (hit.hit) {
              this.lastValidTerrainLocalZ = hit.hitLocalPos[2];
              this.onCadPointerClick?.(hit.hitLocalPos, true, e.button);
            } else {
              const planePt = this.intersectWorkingPlane(
                ray.origin,
                ray.dir,
                this.lastValidTerrainLocalZ
              );
              if (planePt) {
                this.onCadPointerClick?.(planePt, false, e.button);
              }
            }
          })
          .catch(() => {
            const planePt = this.intersectWorkingPlane(
              ray.origin,
              ray.dir,
              this.cadFallbackLocalZ
            );
            if (planePt) {
              this.onCadPointerClick?.(planePt, false, e.button);
            }
          });
      } else {
        const planePt = this.intersectWorkingPlane(
          ray.origin,
          ray.dir,
          this.cadFallbackLocalZ
        );
        if (planePt) {
          this.onCadPointerClick?.(planePt, false, e.button);
        }
      }
      return;
    }

    // 分支 B：常规地形浏览与三角网拓扑编辑模式
    if (targetSlot === null) {
      this.onViewportClickPick?.({
        slot: this.activeInteractionSlot ?? SurfaceSlot.Period1Original,
        button: e.button,
        rayOrigin: ray.origin,
        rayDir: ray.dir,
        hit: {
          hit: false,
          triangleId: 0xffffffff,
          nearestVertexId: 0xffffffff,
          nearestEdgeSlot: -1,
          distance: 0,
          hitLocalPos: [0, 0, 0],
        },
      });
      return;
    }

    void this.bridge
      .pickTinByRay(targetSlot, ray.origin, ray.dir)
      .then((hit) => {
        this.onViewportClickPick?.({
          slot: targetSlot,
          button: e.button,
          rayOrigin: ray.origin,
          rayDir: ray.dir,
          hit,
        });
      })
      .catch((err) => {
        frontendLogger.error(
          'PICK',
          () => `点击射线拾取失败 (slot=${targetSlot}, button=${e.button})`,
          err
        );
      });
  };

  // ============================================================================
  // 五、60FPS 双通道深度混合主渲染循环
  // ============================================================================

  private startRenderLoop(): void {
    const tick = (): void => {
      this.animFrameId = requestAnimationFrame(tick);
      try {
        this.controls.update();
        this.updateOverlayBillboardMarkers();

        const dpr = this.renderer.getPixelRatio();
        const viewportH = Math.max(1, this.canvas.clientHeight * dpr);

        let totalVisiblePts = 0;
        if (this.globalShowPointClouds) {
          for (const oct of this.octreeManagers.values()) {
            oct.update(this.camera, viewportH);
            totalVisiblePts += oct.getVisiblePointCount();
          }
        }

        this.renderer.setRenderTarget(null);
        this.renderer.clear(true, true, true);

        // 通道 1：离屏点云 + EDL 眼罩光照 + 真实硬件深度回写
        if (this.globalShowPointClouds && totalVisiblePts > 0) {
          this.renderer.setRenderTarget(this.edlRenderTarget);
          this.renderer.clear(true, true, true);
          this.renderer.render(this.pointCloudScene, this.camera);

          this.renderer.setRenderTarget(null);
          this.edlMaterial.uniforms.tColor.value = this.edlRenderTarget.texture;
          this.edlMaterial.uniforms.tDepth.value = this.edlRenderTarget.depthTexture;
          this.edlMaterial.uniforms.uCameraNear.value = this.camera.near;
          this.edlMaterial.uniforms.uCameraFar.value = this.camera.far;
          this.renderer.render(this.edlQuadScene, this.edlQuadCamera);
        }

        // 通道 2：三维实体地形、独立等高线、真实拓扑格网线、CAD 矢量实体与动态橡皮筋
        this.renderer.render(this.meshOverlayScene, this.camera);

        ++this.frameCountSinceLastFps;
        const now = performance.now();
        if (now - this.lastFpsTime >= 500) {
          this.currentFps = Math.round(
            (this.frameCountSinceLastFps * 1000) / (now - this.lastFpsTime)
          );
          this.frameCountSinceLastFps = 0;
          this.lastFpsTime = now;
        }
      } catch (err) {
        frontendLogger.error('RENDER', '主渲染循环单帧执行发生未预期异常', err);
      }
    };
    tick();
  }

  dispose(): void {
    cancelAnimationFrame(this.animFrameId);
    window.removeEventListener('resize', this.handleResize);
    this.canvas.removeEventListener('contextmenu', this.handleCanvasContextMenu);
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored);
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);

    clearThreeGroupResources(this.cadEntitiesGroup);
    clearThreeGroupResources(this.cadPreviewGroup);
    this.cadSnapMarkerObj.geometry.dispose();
    (this.cadSnapMarkerObj.material as THREE.Material).dispose();
    this.cadFocusVertexObj.geometry.dispose();
    (this.cadFocusVertexObj.material as THREE.Material).dispose();

    for (const oct of this.octreeManagers.values()) {
      oct.dispose();
    }
    this.octreeManagers.clear();

    for (const mgr of this.tinManagers.values()) {
      mgr.dispose();
    }
    this.tinManagers.clear();

    this.edlRenderTarget.dispose();
    this.renderer.dispose();
  }
}

