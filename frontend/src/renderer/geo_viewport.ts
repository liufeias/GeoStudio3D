/**
 * @file geo_viewport.ts
 * @brief Z-up 多期测绘三维交互主视口（独立多通道可视化 + AutoCAD 绘图/窗选/窗交/高程点高亮引擎）
 *
 * 本次 AutoCAD 选择模式与高程点可视化深度集成：
 *   1. 【高程点 (`POINT`) 与多段线 (`PLINE` / `3DPOLY`) 统一三维渲染与选择集高亮】：
 *      - 高程点以醒目三维十字星标 + 中心测点渲染，随高程夸张精确贴地；
 *      - 被纳入 AutoCAD 选择集的高程点、PLINE、3DPOLY 自动以高亮亮青/品红 + 经典蓝夹点突出显示；
 *   2. 【选中三角形与整幅三角网实时三维高亮叠加层】：
 *      - `setSelectedTinTrianglesHighlight(xyzFlat)`：将选中的任意数量三角形以半透明亮品红实心面 +
 *        亮黄轮廓边线精确叠加至 `terrainWorldGroup`，与高程夸张 100% 同步贴合；
 *      - `setWholeTinSelectedBounds(boxes)`：当通过 `TIN` 关键字选中整幅三角网时，以醒目红橙三维
 *        包围框环绕提示整网待操作状态。
 *   3. 【100% 对标 AutoCAD 的左键点选 + 两点拉框 / 拖拽拉框窗选 (蓝框) 与窗交 (绿框)】：
 *      - 进入 `SELECT` / `ERASE` 命令时，临时锁定左键旋转视角（保留中键/右键平移与滚轮缩放），
 *        完整支持：
 *          * 单击命中高程点 / PLINE / 3DPOLY / 三角形；
 *          * 左键拖拽直接拉框（左→右蓝色实线窗选 Window，右→左绿色虚线窗交 Crossing）；
 *          * AutoCAD 经典“单击空白处定第一角点 -> 移动鼠标拉框 -> 再次单击定第二角点”交互！
 *      - 空闲浏览模式下左键单击（非拖拽）支持 Pickfirst 预选 CAD 对象（高程点/多段线），
 *        随后可直接按 `Delete` 或键入 `ERASE` 删除，无缝贴合 AutoCAD 习惯。
 *   4. 【精确 4 平面选框视锥体反算 (`computeSelectionBoxFrustum4Planes`)】：
 *      - 将屏幕像素选框精确反投影至未夸张真实局部大地空间，生成 4 个严格内指法向的单位化裁剪平面，
 *        交由 C++20 空间瓦片引擎在毫秒级完成百万三角网窗选/窗交查询。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { IGeoKernelBridge, frontendLogger } from '../bridge/kernel_bridge';
import {
  CadPolylineEntity,
  CadRubberBandPreview,
  CadScreenProjector,
  CadScreenRect,
  CadSelectionBoxMode,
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

  // 三维工程基准参考网格与坐标轴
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

  private lastFocusMin: [number, number, number] = [-100, -100, -10];
  private lastFocusMax: [number, number, number] = [100, 100, 30];

  // 常规交互矢量叠加组与光标拾取球体
  private readonly vectorOverlayGroup: THREE.Group;
  private draftLineObj: THREE.Line | null = null;
  private daylightLineObj: THREE.Line | null = null;
  private gradingBaseLineObj: THREE.Line | null = null;
  private cursorMarkerObj: THREE.Mesh;

  // AutoCAD 矢量实体层、实时橡皮筋层、选中三角形高亮层、整网高亮框、对象捕捉框与焦点球
  private readonly cadEntitiesGroup: THREE.Group;
  private readonly cadPreviewGroup: THREE.Group;
  private readonly selectedTrianglesGroup: THREE.Group;
  private readonly wholeTinHighlightGroup: THREE.Group;
  private readonly cadSnapMarkerObj: THREE.LineLoop;
  private readonly cadFocusVertexObj: THREE.Mesh;

  // AutoCAD 命令交互态标志
  private cadDrawingActive = false;
  private cadSelectionCommandActive = false;
  private cadForcedBoxMode: CadSelectionBoxMode | null = null;
  private cadFallbackLocalZ = 0.0;
  private lastValidTerrainLocalZ = 0.0;
  private cadSnapWorldPos: [number, number, number] | null = null;
  private cadFocusWorldPos: [number, number, number] | null = null;

  // AutoCAD 窗选/窗交拉框状态（同时支持“拖拽拉框”与“单击第一角点->移动->单击第二角点”）
  private isPointerDownLeft = false;
  private pointerDownOffset = new THREE.Vector2();
  private selectionBoxDragActive = false;
  private selectionBoxTwoClickAnchor: { x: number; y: number } | null = null;
  private activeSelectionRect: CadScreenRect | null = null;

  // 对外回调事件总线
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
  public onCadSelectionPointClick?: (
    screenX: number,
    screenY: number,
    projector: CadScreenProjector,
    shiftPressed: boolean,
    isIdlePickfirst: boolean
  ) => Promise<boolean>;
  public onCadSelectionBoxComplete?: (
    rect: CadScreenRect,
    projector: CadScreenProjector,
    shiftPressed: boolean
  ) => Promise<void>;
  public onCadSelectionRightClick?: () => void;
  public onSelectionBoxOverlayChanged?: (rect: CadScreenRect | null) => void;

  private animFrameId = 0;
  private lastFpsTime = performance.now();
  private frameCountSinceLastFps = 0;
  private currentFps = 60;
  private pointerDownClientPos = new THREE.Vector2();
  private lastRayPickTime = 0;
  private lastLoggedMoveErrorTime = 0;
  private currentRtHeight = 900;

  constructor(canvas: HTMLCanvasElement, bridge: IGeoKernelBridge) {
    this.canvas = canvas;
    this.bridge = bridge;
    frontendLogger.info('VIEWPORT', '正在初始化 WebGL2 Z-up 多期三维与 AutoCAD 主视口...');

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.autoClear = false;
    this.renderer.setClearColor(0x0f1722, 1.0);

    this.camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.5, 50000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(0, -350, 280);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.target.set(0, 0, 0);

    this.pointCloudScene = new THREE.Scene();
    this.pointWorldGroup = new THREE.Group();
    this.pointWorldGroup.name = 'PointWorldGroup';
    this.pointCloudScene.add(this.pointWorldGroup);

    this.meshOverlayScene = new THREE.Scene();
    this.terrainWorldGroup = new THREE.Group();
    this.terrainWorldGroup.name = 'TerrainWorldGroup';
    this.meshOverlayScene.add(this.terrainWorldGroup);

    this.referenceHelperGroup = new THREE.Group();
    this.referenceHelperGroup.name = 'ReferenceGridAndAxes';
    this.terrainWorldGroup.add(this.referenceHelperGroup);
    this.rebuildReferenceGrid(this.lastFocusMin, this.lastFocusMax);

    const initW = Math.max(1, this.canvas.clientWidth);
    const initH = Math.max(1, this.canvas.clientHeight);
    this.edlRenderTarget = this.createEdlTarget(initW, initH);
    this.edlMaterial = createEdlPostProcessMaterial();
    this.edlQuadScene = new THREE.Scene();
    this.edlQuadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quadMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.edlMaterial);
    quadMesh.frustumCulled = false;
    this.edlQuadScene.add(quadMesh);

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

    this.vectorOverlayGroup = new THREE.Group();
    this.vectorOverlayGroup.name = 'InteractiveVectorOverlays';
    this.terrainWorldGroup.add(this.vectorOverlayGroup);

    const markerGeo = new THREE.SphereGeometry(0.8, 16, 12);
    const markerMat = new THREE.MeshBasicMaterial({ color: 0xffd43b, depthTest: false });
    this.cursorMarkerObj = new THREE.Mesh(markerGeo, markerMat);
    this.cursorMarkerObj.visible = false;
    this.cursorMarkerObj.renderOrder = 999;
    this.meshOverlayScene.add(this.cursorMarkerObj);

    this.cadEntitiesGroup = new THREE.Group();
    this.cadEntitiesGroup.name = 'CadPersistentEntities';
    this.terrainWorldGroup.add(this.cadEntitiesGroup);

    this.cadPreviewGroup = new THREE.Group();
    this.cadPreviewGroup.name = 'CadRubberBandPreview';
    this.terrainWorldGroup.add(this.cadPreviewGroup);

    this.selectedTrianglesGroup = new THREE.Group();
    this.selectedTrianglesGroup.name = 'SelectedTinTrianglesHighlight';
    this.terrainWorldGroup.add(this.selectedTrianglesGroup);

    this.wholeTinHighlightGroup = new THREE.Group();
    this.wholeTinHighlightGroup.name = 'WholeTinSelectionHighlight';
    this.terrainWorldGroup.add(this.wholeTinHighlightGroup);

    const snapSquareGeo = new THREE.BufferGeometry();
    snapSquareGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3)
    );
    const snapSquareMat = new THREE.LineBasicMaterial({ color: 0x22ff66, depthTest: false });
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
  // 一、AutoCAD 绘图态、选择命令态、精准屏幕投影与四平面选框视锥构造
  // ============================================================================

  setCadInteractionMode(
    drawingActive: boolean,
    selectionCommandActive: boolean,
    forcedBoxMode: CadSelectionBoxMode | null,
    fallbackLocalZ?: number
  ): void {
    this.cadDrawingActive = drawingActive;
    this.cadSelectionCommandActive = selectionCommandActive;
    this.cadForcedBoxMode = forcedBoxMode;

    if (typeof fallbackLocalZ === 'number' && Number.isFinite(fallbackLocalZ)) {
      this.cadFallbackLocalZ = fallbackLocalZ;
      this.lastValidTerrainLocalZ = fallbackLocalZ;
    }

    if (!drawingActive) {
      this.setCadSnapIndicator(null);
    }
    if (!selectionCommandActive) {
      this.cancelActiveSelectionBoxOverlay();
    }

    // 在 SELECT / ERASE 命令态下锁定左键旋转以便直接拉框（中键/右键平移与滚轮缩放仍完全可用）
    this.syncOrbitRotatePermission();
  }

  private syncOrbitRotatePermission(): void {
    const allowRotate = this.viewMode === '3d' && !this.cadSelectionCommandActive;
    this.controls.enableRotate = allowRotate;
  }

  public cancelActiveSelectionBoxOverlay(): void {
    this.selectionBoxDragActive = false;
    this.selectionBoxTwoClickAnchor = null;
    this.activeSelectionRect = null;
    this.onSelectionBoxOverlayChanged?.(null);
  }

  /**
   * 创建当前相机帧的屏幕投影器，将真实未夸张局部坐标投影为相对画布左上角的 CSS 像素坐标
   */
  public createScreenProjector(): CadScreenProjector {
    this.camera.updateMatrixWorld();
    const width = Math.max(1, this.canvas.clientWidth);
    const height = Math.max(1, this.canvas.clientHeight);
    const zScale = this.zExaggeration;
    const tempVec = new THREE.Vector3();

    return (localPos: [number, number, number]) => {
      tempVec.set(localPos[0], localPos[1], localPos[2] * zScale);
      tempVec.project(this.camera);
      const visible = tempVec.z >= -1.0 && tempVec.z <= 1.0;
      return {
        x: (tempVec.x * 0.5 + 0.5) * width,
        y: (-tempVec.y * 0.5 + 0.5) * height,
        visible,
      };
    };
  }

  /**
   * 将画布 CSS 像素选框精确转换为未夸张真实局部空间下的 4 个内指法向视锥体裁剪平面
   * （顺序：Left, Right, Bottom, Top；方程 ax + by + cz + d >= 0 表示位于选框内部）
   */
  public computeSelectionBoxFrustum4Planes(rect: CadScreenRect): number[][] {
    this.camera.updateMatrixWorld();
    const width = Math.max(1, this.canvas.clientWidth);
    const height = Math.max(1, this.canvas.clientHeight);

    const minPxX = Math.min(rect.x1, rect.x2);
    const maxPxX = Math.max(rect.x1, rect.x2);
    const minPxY = Math.min(rect.y1, rect.y2);
    const maxPxY = Math.max(rect.y1, rect.y2);

    const ndcLeft = (minPxX / width) * 2 - 1;
    const ndcRight = (maxPxX / width) * 2 - 1;
    const ndcTop = -(minPxY / height) * 2 + 1;
    const ndcBottom = -(maxPxY / height) * 2 + 1;

    const unproj = (nx: number, ny: number, nz: number): THREE.Vector3 =>
      new THREE.Vector3(nx, ny, nz).unproject(this.camera);

    // 计算选框 4 角点在近裁剪面与远裁剪面的世界坐标
    const nTL = unproj(ndcLeft, ndcTop, -1);
    const nTR = unproj(ndcRight, ndcTop, -1);
    const nBL = unproj(ndcLeft, ndcBottom, -1);
    const nBR = unproj(ndcRight, ndcBottom, -1);

    const fTL = unproj(ndcLeft, ndcTop, 1);
    const fTR = unproj(ndcRight, ndcTop, 1);
    const fBL = unproj(ndcLeft, ndcBottom, 1);
    const fBR = unproj(ndcRight, ndcBottom, 1);

    // 计算选框视锥体内部中心测试点，用来严格校准 4 个平面的法向指向内部 (+号)
    const centerPt = unproj(
      0.5 * (ndcLeft + ndcRight),
      0.5 * (ndcTop + ndcBottom),
      0.0
    );

    const zScale = this.zExaggeration;

    const buildInwardUnscaledPlane = (
      pA: THREE.Vector3,
      pB: THREE.Vector3,
      pC: THREE.Vector3
    ): number[] => {
      const plane = new THREE.Plane().setFromCoplanarPoints(pA, pB, pC);
      // 强制确保中心点在平面正侧（内指法向）
      if (plane.distanceToPoint(centerPt) < 0) {
        plane.negate();
      }
      // 逆变换至 C++20 内核的 1.0x 未夸张真实空间：a*x + b*y + (c*zScale)*z_true + d >= 0
      const a = plane.normal.x;
      const b = plane.normal.y;
      const c = plane.normal.z * zScale;
      const d = plane.constant;
      const len = Math.hypot(a, b, c);
      if (len > 1e-12) {
        const inv = 1.0 / len;
        return [a * inv, b * inv, c * inv, d * inv];
      }
      return [0, 0, 1, 0];
    };

    const leftPlane = buildInwardUnscaledPlane(nBL, nTL, fTL);
    const rightPlane = buildInwardUnscaledPlane(nTR, nBR, fBR);
    const bottomPlane = buildInwardUnscaledPlane(nBR, nBL, fBL);
    const topPlane = buildInwardUnscaledPlane(nTL, nTR, fTR);

    return [leftPlane, rightPlane, bottomPlane, topPlane];
  }

  /**
   * 按画布像素坐标拾取指定期数三角网命中的单个三角形编号（供 SELECT / ERASE 点选三角形）
   */
  public async pickTinTriangleAtOffset(
    slot: SlotId,
    offsetX: number,
    offsetY: number
  ): Promise<number | null> {
    const mgr = this.tinManagers.get(slot);
    if (!mgr || mgr.getLoadedTileCount() === 0 || !mgr.isLayerVisible()) {
      return null;
    }
    const ray = this.computeUnscaledLocalRayFromOffset(offsetX, offsetY);
    const hit = await this.bridge.pickTinByRay(slot, ray.origin, ray.dir);
    return hit.hit ? hit.triangleId : null;
  }

  public getWorldSnapRadius(): number {
    const dist = this.camera.position.distanceTo(this.controls.target);
    const viewportH = Math.max(1, this.canvas.clientHeight);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const worldHeightAtTarget = 2.0 * Math.max(1.0, dist) * Math.tan(fovRad * 0.5);
    const metersPerPixel = worldHeightAtTarget / viewportH;
    return Math.max(0.15, metersPerPixel * 14.0);
  }

  // ============================================================================
  // 二、CAD 持久化实体、高程点、选中三角形与整幅三角网三维高亮渲染
  // ============================================================================

  /**
   * 同步渲染全部持久化 CAD 矢量实体（高程点 POINT / 二维 PLINE / 三维 3DPOLY）及其选中高亮状态
   */
  public syncCadEntities(
    entities: readonly CadPolylineEntity[],
    focusedEntityId: string | null,
    selectedEntityIds: ReadonlySet<string>,
    activeRoiId: string | null,
    gradingContourId: string | null
  ): void {
    clearThreeGroupResources(this.cadEntitiesGroup);

    const crossHalf = Math.max(0.45, Math.min(2.2, this.getWorldSnapRadius() * 0.35));

    for (const ent of entities) {
      if (!ent.visible || ent.vertices.length === 0) continue;

      const isInSelection = selectedEntityIds.has(ent.id);
      const isFocused = ent.id === focusedEntityId;
      const isRoi = ent.id === activeRoiId;
      const isGrading = ent.id === gradingContourId;

      // 分支 A：高程点 (POINT) — 三维十字星标 + 中心测点 + 选中高亮外框
      if (ent.kind === 'POINT') {
        const v = ent.vertices[0];
        const pz = v.z + 0.16;
        const col = isInSelection
          ? new THREE.Color(0x00ffff)
          : isFocused
            ? new THREE.Color(0xfff04d)
            : new THREE.Color(ent.colorHex);

        const crossVerts = [
          v.x - crossHalf, v.y, pz,
          v.x + crossHalf, v.y, pz,
          v.x, v.y - crossHalf, pz,
          v.x, v.y + crossHalf, pz,
        ];
        const crossGeo = new THREE.BufferGeometry();
        crossGeo.setAttribute('position', new THREE.Float32BufferAttribute(crossVerts, 3));
        const crossMat = new THREE.LineBasicMaterial({ color: col, depthTest: false });
        const crossObj = new THREE.LineSegments(crossGeo, crossMat);
        crossObj.renderOrder = isInSelection ? 975 : 935;
        this.cadEntitiesGroup.add(crossObj);

        const ptGeo = new THREE.BufferGeometry();
        ptGeo.setAttribute('position', new THREE.Float32BufferAttribute([v.x, v.y, pz], 3));
        const ptMat = new THREE.PointsMaterial({
          color: isInSelection ? 0x38bdf8 : col,
          size: isInSelection ? 9.5 : 6.5,
          sizeAttenuation: false,
          depthTest: false,
        });
        const ptObj = new THREE.Points(ptGeo, ptMat);
        ptObj.renderOrder = isInSelection ? 978 : 938;
        this.cadEntitiesGroup.add(ptObj);
        continue;
      }

      // 分支 B：PLINE / 3DPOLY 多段线
      if (ent.vertices.length < 2) continue;
      const pts = tessellateEntityToPoints(ent, 0.8, ent.closed);
      if (pts.length < 2) continue;

      const zLift = isInSelection || isFocused ? 0.16 : 0.10;
      const positions: number[] = [];
      for (const p of pts) {
        positions.push(p[0], p[1], p[2] + zLift);
      }

      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));

      let lineColor = new THREE.Color(ent.colorHex);
      if (isInSelection) {
        lineColor = new THREE.Color(0x00f5ff); // AutoCAD 选中高亮青色
      } else if (isFocused) {
        lineColor = new THREE.Color(0xfff04d);
      } else if (isRoi) {
        lineColor = new THREE.Color(0x22d3ee);
      } else if (isGrading) {
        lineColor = new THREE.Color(0xf97316);
      }

      const lineMat = new THREE.LineBasicMaterial({
        color: lineColor,
        depthTest: !(isInSelection || isFocused),
        transparent: true,
        opacity: isInSelection || isFocused ? 1.0 : 0.94,
      });

      const lineObj = new THREE.Line(lineGeo, lineMat);
      lineObj.renderOrder = isInSelection ? 970 : isFocused ? 960 : 920;
      this.cadEntitiesGroup.add(lineObj);

      if (isInSelection || isFocused || ent.kind === '3DPOLY') {
        const vPositions: number[] = [];
        for (const v of ent.vertices) {
          const vz = ent.kind === 'PLINE' ? ent.constantLocalZ : v.z;
          vPositions.push(v.x, v.y, vz + zLift + 0.02);
        }
        const ptsGeo = new THREE.BufferGeometry();
        ptsGeo.setAttribute('position', new THREE.Float32BufferAttribute(vPositions, 3));
        const ptsMat = new THREE.PointsMaterial({
          color: isInSelection ? 0x38bdf8 : isFocused ? 0x60a5fa : lineColor,
          size: isInSelection ? 8.5 : isFocused ? 7.0 : 4.5,
          sizeAttenuation: false,
          depthTest: false,
        });
        const ptsObj = new THREE.Points(ptsGeo, ptsMat);
        ptsObj.renderOrder = 972;
        this.cadEntitiesGroup.add(ptsObj);
      }
    }
  }

  /**
   * 在三维视口中高亮叠加渲染当前 SELECT / ERASE 选中的三角网三角形集合
   * @param xyzFlat 扁平局部三维坐标数组（每 9 个数字代表 1 个三角形的 3 个顶点）
   */
  public setSelectedTinTrianglesHighlight(xyzFlat: number[]): void {
    clearThreeGroupResources(this.selectedTrianglesGroup);
    const triCount = Math.floor(xyzFlat.length / 9);
    if (triCount <= 0) return;

    // 1. 半透明亮品红实心高亮面片
    const faceVerts = new Float32Array(triCount * 9);
    const edgeVerts = new Float32Array(triCount * 18);

    for (let t = 0; t < triCount; ++t) {
      const s = t * 9;
      const x0 = xyzFlat[s];
      const y0 = xyzFlat[s + 1];
      const z0 = xyzFlat[s + 2] + 0.06;
      const x1 = xyzFlat[s + 3];
      const y1 = xyzFlat[s + 4];
      const z1 = xyzFlat[s + 5] + 0.06;
      const x2 = xyzFlat[s + 6];
      const y2 = xyzFlat[s + 7];
      const z2 = xyzFlat[s + 8] + 0.06;

      faceVerts[s] = x0;
      faceVerts[s + 1] = y0;
      faceVerts[s + 2] = z0;
      faceVerts[s + 3] = x1;
      faceVerts[s + 4] = y1;
      faceVerts[s + 5] = z1;
      faceVerts[s + 6] = x2;
      faceVerts[s + 7] = y2;
      faceVerts[s + 8] = z2;

      const e = t * 18;
      edgeVerts[e] = x0; edgeVerts[e + 1] = y0; edgeVerts[e + 2] = z0 + 0.03;
      edgeVerts[e + 3] = x1; edgeVerts[e + 4] = y1; edgeVerts[e + 5] = z1 + 0.03;
      edgeVerts[e + 6] = x1; edgeVerts[e + 7] = y1; edgeVerts[e + 8] = z1 + 0.03;
      edgeVerts[e + 9] = x2; edgeVerts[e + 10] = y2; edgeVerts[e + 11] = z2 + 0.03;
      edgeVerts[e + 12] = x2; edgeVerts[e + 13] = y2; edgeVerts[e + 14] = z2 + 0.03;
      edgeVerts[e + 15] = x0; edgeVerts[e + 16] = y0; edgeVerts[e + 17] = z0 + 0.03;
    }

    const faceGeo = new THREE.BufferGeometry();
    faceGeo.setAttribute('position', new THREE.BufferAttribute(faceVerts, 3));
    const faceMat = new THREE.MeshBasicMaterial({
      color: 0xf43f5e,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: false,
    });
    const faceMesh = new THREE.Mesh(faceGeo, faceMat);
    faceMesh.renderOrder = 950;
    this.selectedTrianglesGroup.add(faceMesh);

    // 2. 醒目亮黄边框高亮线，保证选中三角形边界在任意底色下清晰可辨
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.BufferAttribute(edgeVerts, 3));
    const edgeMat = new THREE.LineBasicMaterial({
      color: 0xffe066,
      depthTest: true,
      transparent: true,
      opacity: 0.95,
    });
    const edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
    edgeLines.renderOrder = 955;
    this.selectedTrianglesGroup.add(edgeLines);
  }

  /**
   * 为选中的整幅三角网渲染醒目的红橙色三维包围盒框线提示
   */
  public setWholeTinSelectedBounds(
    boxes: Array<{ min: [number, number, number]; max: [number, number, number] }>
  ): void {
    clearThreeGroupResources(this.wholeTinHighlightGroup);
    for (const b of boxes) {
      const box3 = new THREE.Box3(
        new THREE.Vector3(b.min[0], b.min[1], b.min[2]),
        new THREE.Vector3(b.max[0], b.max[1], b.max[2])
      );
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box3.getSize(size);
      box3.getCenter(center);

      const boxGeo = new THREE.BoxGeometry(
        Math.max(1, size.x),
        Math.max(1, size.y),
        Math.max(1, size.z)
      );
      const edgesGeo = new THREE.EdgesGeometry(boxGeo);
      boxGeo.dispose();

      const mat = new THREE.LineBasicMaterial({ color: 0xff4d6d, depthTest: false });
      const wire = new THREE.LineSegments(edgesGeo, mat);
      wire.position.copy(center);
      wire.renderOrder = 968;
      this.wholeTinHighlightGroup.add(wire);
    }
  }

  public setCadPreview(preview: CadRubberBandPreview): void {
    clearThreeGroupResources(this.cadPreviewGroup);
    if (!preview.active) return;

    if (preview.committedPoints.length >= 2) {
      const verts: number[] = [];
      for (const p of preview.committedPoints) verts.push(p[0], p[1], p[2] + 0.18);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false })
      );
      line.renderOrder = 975;
      this.cadPreviewGroup.add(line);
    }

    if (preview.previewSegmentPoints.length >= 2) {
      const verts: number[] = [];
      for (const p of preview.previewSegmentPoints) verts.push(p[0], p[1], p[2] + 0.19);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0xfacc15, depthTest: false })
      );
      line.renderOrder = 980;
      this.cadPreviewGroup.add(line);
    }

    if (preview.closeHintSegment.length >= 2) {
      const verts: number[] = [];
      for (const p of preview.closeHintSegment) verts.push(p[0], p[1], p[2] + 0.17);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({
          color: 0x94a3b8,
          transparent: true,
          opacity: 0.45,
          depthTest: false,
        })
      );
      line.renderOrder = 972;
      this.cadPreviewGroup.add(line);
    }

    if (preview.vertexMarkers.length > 0) {
      const verts: number[] = [];
      for (const p of preview.vertexMarkers) verts.push(p[0], p[1], p[2] + 0.21);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const ptsObj = new THREE.Points(
        geo,
        new THREE.PointsMaterial({
          color: preview.kind === 'POINT' ? 0xfacc15 : 0xffffff,
          size: preview.kind === 'POINT' ? 8.5 : 6.5,
          sizeAttenuation: false,
          depthTest: false,
        })
      );
      ptsObj.renderOrder = 985;
      this.cadPreviewGroup.add(ptsObj);
    }
  }

  public setCadSnapIndicator(snap: CadSnapResult | null): void {
    if (!snap || !snap.snapped) {
      this.cadSnapWorldPos = null;
      this.cadSnapMarkerObj.visible = false;
      return;
    }
    this.cadSnapWorldPos = [...snap.localPos];
    this.cadSnapMarkerObj.visible = true;
    this.updateOverlayBillboardMarkers();
  }

  public setCadFocusVertex(localPos: [number, number, number] | null): void {
    if (!localPos) {
      this.cadFocusWorldPos = null;
      this.cadFocusVertexObj.visible = false;
      return;
    }
    this.cadFocusWorldPos = [...localPos];
    this.cadFocusVertexObj.visible = true;
    this.updateOverlayBillboardMarkers();
  }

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
  // 三、多期渲染图层池与独立显示通道控制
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
    this.setSelectedTinTrianglesHighlight([]);
    this.setWholeTinSelectedBounds([]);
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
    for (const mgr of this.tinManagers.values()) mgr.setSurfaceVisible(show);
  }

  setAllTinWireframe(show: boolean): void {
    this.globalShowWireframe = show;
    for (const mgr of this.tinManagers.values()) mgr.setWireframeVisible(show);
  }

  setAllTinContoursVisible(show: boolean): void {
    this.globalShowContours = show;
    for (const mgr of this.tinManagers.values()) mgr.setContoursVisible(show);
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
    for (const mgr of this.tinManagers.values()) mgr.set3DShadingEnabled(enabled);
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
    for (const mgr of this.tinManagers.values()) mgr.setZExaggeration(safe);
    for (const oct of this.octreeManagers.values()) oct.setZExaggeration(safe);

    this.controls.target.z *= ratio;
    this.camera.position.z *= ratio;
    this.controls.update();
    this.updateOverlayBillboardMarkers();
  }

  setViewMode(mode: ViewportCameraMode): void {
    this.viewMode = mode;
    if (mode === '2d') {
      this.controls.minPolarAngle = 0.0001;
      this.controls.maxPolarAngle = 0.0001;
    } else {
      this.controls.minPolarAngle = 0.0;
      this.controls.maxPolarAngle = Math.PI * 0.495;
    }
    this.syncOrbitRotatePermission();
    this.focusOnLocalBounds(this.lastFocusMin, this.lastFocusMax);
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
    for (const p of points) verts.push(p[0], p[1], p[2] + 0.15);
    if (closeLoop && points.length >= 3) {
      verts.push(points[0][0], points[0][1], points[0][2] + 0.15);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    this.draftLineObj = new THREE.Line(
      geo,
      new THREE.LineBasicMaterial({ color: 0xffeb3b, depthTest: false })
    );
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
      this.gradingBaseLineObj = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0x38bdf8, depthTest: false })
      );
      this.gradingBaseLineObj.renderOrder = 940;
      this.vectorOverlayGroup.add(this.gradingBaseLineObj);
    }
    if (daylightPoly.length >= 2) {
      const verts: number[] = [];
      for (const p of daylightPoly) verts.push(p[0], p[1], p[2] + 0.12);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      this.daylightLineObj = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0xff5252, depthTest: false })
      );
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
  // 四、射线计算、AutoCAD 选框拖动/两点拉框与统一鼠标事件分发
  // ============================================================================

  private getCanvasOffset(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  }

  private computeUnscaledLocalRayFromOffset(offsetX: number, offsetY: number): {
    origin: [number, number, number];
    dir: [number, number, number];
  } {
    const w = Math.max(1, this.canvas.clientWidth);
    const h = Math.max(1, this.canvas.clientHeight);
    const ndcX = (offsetX / w) * 2 - 1;
    const ndcY = -(offsetY / h) * 2 + 1;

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

  private intersectWorkingPlane(
    rayOrigin: [number, number, number],
    rayDir: [number, number, number],
    planeLocalZ: number
  ): [number, number, number] | null {
    if (Math.abs(rayDir[2]) < 1e-6) return null;
    const t = (planeLocalZ - rayOrigin[2]) / rayDir[2];
    if (!Number.isFinite(t) || t <= 0) return null;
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

  private buildAutoCadSelectionRect(
    x1: number,
    y1: number,
    x2: number,
    y2: number
  ): CadScreenRect {
    const autoMode: CadSelectionBoxMode = x2 >= x1 ? 'window' : 'crossing';
    return {
      x1,
      y1,
      x2,
      y2,
      mode: this.cadForcedBoxMode ?? autoMode,
    };
  }

  private handlePointerDown = (e: PointerEvent): void => {
    this.pointerDownClientPos.set(e.clientX, e.clientY);
    const off = this.getCanvasOffset(e.clientX, e.clientY);
    this.pointerDownOffset.set(off.x, off.y);
    if (e.button === 0) {
      this.isPointerDownLeft = true;
    }
  };

  private handlePointerMove = (e: PointerEvent): void => {
    const off = this.getCanvasOffset(e.clientX, e.clientY);

    // 1. SELECT / ERASE 命令态：实时更新拖拽选框或两点选框（左→右蓝框窗选，右→左绿框窗交）
    if (this.cadSelectionCommandActive) {
      if (this.selectionBoxTwoClickAnchor) {
        this.activeSelectionRect = this.buildAutoCadSelectionRect(
          this.selectionBoxTwoClickAnchor.x,
          this.selectionBoxTwoClickAnchor.y,
          off.x,
          off.y
        );
        this.onSelectionBoxOverlayChanged?.(this.activeSelectionRect);
      } else if (this.isPointerDownLeft) {
        const dragDist = Math.hypot(
          off.x - this.pointerDownOffset.x,
          off.y - this.pointerDownOffset.y
        );
        if (dragDist > 5.0) {
          this.selectionBoxDragActive = true;
          this.activeSelectionRect = this.buildAutoCadSelectionRect(
            this.pointerDownOffset.x,
            this.pointerDownOffset.y,
            off.x,
            off.y
          );
          this.onSelectionBoxOverlayChanged?.(this.activeSelectionRect);
        }
      }
    }

    const ray = this.computeUnscaledLocalRayFromOffset(off.x, off.y);
    const targetSlot = this.resolvePickTargetSlot();

    // 2. CAD 绘图态：零延迟水平工作面求交驱动 60FPS 橡皮筋预览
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

    // 3. 30ms 节流向 C++ 内核查询精确三维地形交点与实时大地坐标读数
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
          frontendLogger.warn('PICK', () => `光标悬停拾取异常 (槽位 ${targetSlot})`, err);
        }
      });
  };

  private handlePointerUp = (e: PointerEvent): void => {
    const off = this.getCanvasOffset(e.clientX, e.clientY);
    const moveDist = Math.hypot(
      e.clientX - this.pointerDownClientPos.x,
      e.clientY - this.pointerDownClientPos.y
    );

    if (e.button === 0) {
      this.isPointerDownLeft = false;
    }

    // ------------------------------------------------------------------------
    // 分支 A：AutoCAD SELECT / ERASE 选择命令态
    // ------------------------------------------------------------------------
    if (this.cadSelectionCommandActive) {
      // 右键点击：若正在两点拉框则先取消选框，否则确认结束当前 SELECT / ERASE 命令
      if (e.button === 2 && moveDist <= 5.0) {
        if (this.selectionBoxTwoClickAnchor || this.selectionBoxDragActive) {
          this.cancelActiveSelectionBoxOverlay();
        } else {
          this.onCadSelectionRightClick?.();
        }
        return;
      }

      if (e.button !== 0) return;

      // 情况 A1：左键拖拽拉框松手 -> 立即完成窗选/窗交
      if (this.selectionBoxDragActive && this.activeSelectionRect) {
        const finishedRect = { ...this.activeSelectionRect };
        this.cancelActiveSelectionBoxOverlay();
        void this.onCadSelectionBoxComplete?.(
          finishedRect,
          this.createScreenProjector(),
          e.shiftKey
        );
        return;
      }

      if (moveDist > 5.0) return;

      // 情况 A2：正在两点拉框等待第二角点 -> 确认第二角点完成窗选/窗交
      if (this.selectionBoxTwoClickAnchor) {
        const finishedRect = this.buildAutoCadSelectionRect(
          this.selectionBoxTwoClickAnchor.x,
          this.selectionBoxTwoClickAnchor.y,
          off.x,
          off.y
        );
        this.cancelActiveSelectionBoxOverlay();
        void this.onCadSelectionBoxComplete?.(
          finishedRect,
          this.createScreenProjector(),
          e.shiftKey
        );
        return;
      }

      // 情况 A3：用户通过 W/C 强制锁定了选框模式 -> 直接将本次单击作为第一角点
      if (this.cadForcedBoxMode !== null) {
        this.selectionBoxTwoClickAnchor = { x: off.x, y: off.y };
        return;
      }

      // 情况 A4：先尝试精确点选对象；若点击在空白处未命中对象，自动转为 AutoCAD 两点拉框第一角点
      if (this.onCadSelectionPointClick) {
        void this.onCadSelectionPointClick(
          off.x,
          off.y,
          this.createScreenProjector(),
          e.shiftKey,
          false
        ).then((hitAnything) => {
          if (!hitAnything && this.cadSelectionCommandActive) {
            this.selectionBoxTwoClickAnchor = { x: off.x, y: off.y };
          }
        });
      }
      return;
    }

    if (moveDist > 4.0) return;

    const ray = this.computeUnscaledLocalRayFromOffset(off.x, off.y);
    const targetSlot = this.resolvePickTargetSlot();

    // ------------------------------------------------------------------------
    // 分支 B：AutoCAD POINT / PLINE / 3DPOLY 绘图命令态
    // ------------------------------------------------------------------------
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
              if (planePt) this.onCadPointerClick?.(planePt, false, e.button);
            }
          })
          .catch(() => {
            const planePt = this.intersectWorkingPlane(
              ray.origin,
              ray.dir,
              this.cadFallbackLocalZ
            );
            if (planePt) this.onCadPointerClick?.(planePt, false, e.button);
          });
      } else {
        const planePt = this.intersectWorkingPlane(ray.origin, ray.dir, this.cadFallbackLocalZ);
        if (planePt) this.onCadPointerClick?.(planePt, false, e.button);
      }
      return;
    }

    // ------------------------------------------------------------------------
    // 分支 C：空闲模式（先尝试 Pickfirst 预选 CAD 矢量对象，否则透传常规地形/拓扑编辑拾取）
    // ------------------------------------------------------------------------
    const dispatchTerrainPick = (): void => {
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

    if (e.button === 0 && this.onCadSelectionPointClick) {
      void this.onCadSelectionPointClick(
        off.x,
        off.y,
        this.createScreenProjector(),
        e.shiftKey,
        true
      ).then((pickedCadEntity) => {
        if (!pickedCadEntity) {
          dispatchTerrainPick();
        }
      });
      return;
    }

    dispatchTerrainPick();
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
    clearThreeGroupResources(this.selectedTrianglesGroup);
    clearThreeGroupResources(this.wholeTinHighlightGroup);

    this.cadSnapMarkerObj.geometry.dispose();
    (this.cadSnapMarkerObj.material as THREE.Material).dispose();
    this.cadFocusVertexObj.geometry.dispose();
    (this.cadFocusVertexObj.material as THREE.Material).dispose();

    for (const oct of this.octreeManagers.values()) oct.dispose();
    this.octreeManagers.clear();

    for (const mgr of this.tinManagers.values()) mgr.dispose();
    this.tinManagers.clear();

    this.edlRenderTarget.dispose();
    this.renderer.dispose();
  }
}

