/**
 * @file geo_viewport.ts
 * @brief Z-up 多期测绘三维交互主视口（独立多通道可视化 + 3D/2D 视图 + 高程夸张 + 精确拾取）
 *
 * 本次重大升级与渲染管线修复：
 *   1. 【全通道独立可控渲染开关】：
 *      - 三维实体地形面 (`setAllTinSurfaceVisible`)
 *      - 三角网真实拓扑格网线 (`setAllTinWireframe`)
 *      - 独立抗锯齿等高线 (`setAllTinContoursVisible` + `setContourInterval`)
 *      - 三维立体浮雕光照 (`set3DShadingEnabled`)
 *      - 点云全局显示总开关 (`setGlobalPointCloudVisible`) + EDL 眼罩光照 (`setEdlEnabled`)
 *      - 三维工程基准网格底板与坐标轴指示 (`setReferenceGridVisible`)
 *   2. 【3D 自由立体透视 / 2D 正射平面俯视一键切换 (`setViewMode`)】：
 *      - 3D 模式：斜 45° 立体俯视，支持自由 360° 轨道旋转与缩放；
 *      - 2D 模式：严格垂直向下（北朝上 +Y），锁定水平旋转便于精确核对平面三角网、等高线及绘线。
 *   3. 【高程立体夸张倍率 (`setZExaggeration`, 1.0x ~ 5.0x) 与 100% 精确反算射线拾取】：
 *      - 将全部地形与点云装入专用 `scale.z = zExaggeration` 世界容器，平缓工地瞬间呈现强烈三维地形立体感；
 *      - 鼠标射线拾取自动将屏幕射线逆变换回 `1.0x` 真实大地局部空间交由 C++ 内核精确求交，
 *        确保编辑点高程、坐标读数、放坡与算量 100% 保持真实工程尺寸零误差。
 *   4. 【无点云零冗余离屏开销 + 有点云真实硬件深度混合】：
 *      - 无可见点云时跳过离屏 EDL 通道，直接向主帧缓冲输出清晰抗锯齿三维地形；
 *      - 有可见点云时利用 EDL `gl_FragDepth` 回写实现点云与三角网的真实三维前后遮挡。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { IGeoKernelBridge, frontendLogger } from '../bridge/kernel_bridge';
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

  // 三维工程基准参考网格与坐标轴辅助组（增强三维立体空间参照感）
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

  // 全局渲染与独立显示通道状态（新导入期数自动继承全部配置）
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

  // 交互矢量叠加组（放坡线、草图线置于 terrainWorldGroup 自动随高程夸张贴合；光标球单独放外层不拉伸）
  private readonly vectorOverlayGroup: THREE.Group;
  private draftLineObj: THREE.Line | null = null;
  private daylightLineObj: THREE.Line | null = null;
  private gradingBaseLineObj: THREE.Line | null = null;
  private cursorMarkerObj: THREE.Mesh;

  // 对外回调
  public onCursorTerrainMove?: (
    localPos: [number, number, number] | null,
    slot: SlotId | null
  ) => void;
  public onViewportClickPick?: (event: ViewportPickEvent) => void;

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
    frontendLogger.info('VIEWPORT', '正在初始化 WebGL2 Z-up 多期三维工程主视口...');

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

    // 7. 初始化交互矢量叠加组与独立未拉伸的光标拾取球体
    this.vectorOverlayGroup = new THREE.Group();
    this.vectorOverlayGroup.name = 'InteractiveVectorOverlays';
    this.terrainWorldGroup.add(this.vectorOverlayGroup);

    const markerGeo = new THREE.SphereGeometry(0.8, 16, 12);
    const markerMat = new THREE.MeshBasicMaterial({ color: 0xffd43b, depthTest: false });
    this.cursorMarkerObj = new THREE.Mesh(markerGeo, markerMat);
    this.cursorMarkerObj.visible = false;
    this.cursorMarkerObj.renderOrder = 999;
    this.meshOverlayScene.add(this.cursorMarkerObj);

    // 8. 绑定自适应、上下文恢复、右键拦截与射线拾取事件
    this.handleResize();
    window.addEventListener('resize', this.handleResize);
    this.canvas.addEventListener('contextmenu', this.handleCanvasContextMenu);
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestored);
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);

    frontendLogger.info(
      'VIEWPORT',
      () =>
        `WebGL2 多期主视口初始化完毕 | 尺寸: ${initW}x${initH}, DPR: ${this.renderer.getPixelRatio()}`
    );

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

  /**
   * 在测区底部自动构建 Z-up 工程基准参考网格与 X/Y/Z 坐标轴，增强三维空间透视参照
   */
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

    // Three.js GridHelper 默认位于 XZ 平面，绕 X 轴旋转 90° 精确对齐至测绘 XY 水平面
    const grid = new THREE.GridHelper(gridSize, divisions, 0x33506d, 0x1d2d3e);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(cx, cy, minPt[2] - 0.5);
    this.referenceHelperGroup.add(grid);
    this.referenceGridObj = grid;

    // 左下角原点三轴指示（红=东X，绿=北Y，蓝=高程Z）
    const axesLen = Math.max(12, Math.min(80, gridSize * 0.14));
    const axes = new THREE.AxesHelper(axesLen);
    axes.position.set(minPt[0], minPt[1], minPt[2]);
    this.referenceHelperGroup.add(axes);
    this.referenceAxesObj = axes;

    this.referenceHelperGroup.visible = this.globalShowRefGrid;
  }

  // ============================================================================
  // 1. 任意期数动态渲染图层池管理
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
  // 2. 独立显示通道、设色模式、3D/2D 视图与高程夸张控制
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

  /**
   * 独立开关：三维实体地形面
   */
  setAllTinSurfaceVisible(show: boolean): void {
    this.globalShowSurface = show;
    for (const mgr of this.tinManagers.values()) {
      mgr.setSurfaceVisible(show);
    }
  }

  /**
   * 独立开关：三角网真实拓扑格网线
   */
  setAllTinWireframe(show: boolean): void {
    this.globalShowWireframe = show;
    for (const mgr of this.tinManagers.values()) {
      mgr.setWireframeVisible(show);
    }
  }

  /**
   * 独立开关：等高线（支持叠加在实体面上或关闭实体面单独显示纯三维等高线）
   */
  setAllTinContoursVisible(show: boolean): void {
    this.globalShowContours = show;
    for (const mgr of this.tinManagers.values()) {
      mgr.setContoursVisible(show);
    }
  }

  /**
   * 动态设置等高线计曲线间距与首曲线倍距
   */
  setContourInterval(intervalM: number, majorEvery = 5.0): void {
    this.globalContourInterval = Math.max(0.05, intervalM);
    this.globalMajorContourEvery = Math.max(1.0, majorEvery);
    for (const mgr of this.tinManagers.values()) {
      mgr.setContourInterval(this.globalContourInterval, this.globalMajorContourEvery);
    }
  }

  /**
   * 独立开关：三维地形立体浮雕光照 (Hillshade)
   */
  set3DShadingEnabled(enabled: boolean): void {
    this.globalEnable3DShading = enabled;
    for (const mgr of this.tinManagers.values()) {
      mgr.set3DShadingEnabled(enabled);
    }
  }

  /**
   * 独立开关：三维工程参考网格与坐标轴
   */
  setReferenceGridVisible(visible: boolean): void {
    this.globalShowRefGrid = visible;
    this.referenceHelperGroup.visible = visible;
  }

  /**
   * 切换三角网设色方案（0=高程分层 / 1=坡度热力 / 2=放坡分区 / 3=多期单色）
   */
  setAllUserTinRenderMode(mode: TinRenderMode): void {
    this.globalTinRenderMode = mode;
    for (const [slot, mgr] of this.tinManagers.entries()) {
      if (slot !== SurfaceSlot.GradingDesignOnly) {
        mgr.setRenderMode(mode);
      }
    }
  }

  /**
   * 实时设置三维高程垂直夸张倍率 (1.0x ~ 5.0x)，让平缓测区立体效果清晰可见
   */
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

    // 保持当前相机注视中心高程同步缩放，避免地形跳出视野
    this.controls.target.z *= ratio;
    this.camera.position.z *= ratio;
    this.controls.update();
  }

  /**
   * 一键切换 3D 自由透视视角 / 2D 正射平面俯视视角
   */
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

  /**
   * 将相机平滑居中对齐到指定局部三维包围盒，并更新参考网格位置
   */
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
      // 严格垂直正上方俯视（微小 Y 偏移确保 Z-up 相机朝向稳定、北向 +Y 朝屏幕上方）
      this.camera.position.set(cx, cy - diag * 0.001, cz + diag * 1.15);
    } else {
      // 经典 3D 工程立体透视视角（斜 42° 俯角，充分展示三维地形纵深与坡面起伏）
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
  // 3. 鼠标三维射线逆变换与任意期数精确拾取
  // ============================================================================

  /**
   * 计算屏幕光标射线，并自动执行高程夸张逆缩放 (1 / zExaggeration)，
   * 确保无论夸张倍率为 1x 还是 5x，传入 C++ 内核的射线与返回的真实大地高程 100% 精确。
   */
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
    const now = performance.now();
    if (now - this.lastRayPickTime < 35) return;
    this.lastRayPickTime = now;

    const targetSlot = this.resolvePickTargetSlot();
    if (targetSlot === null) {
      this.cursorMarkerObj.visible = false;
      this.onCursorTerrainMove?.(null, null);
      return;
    }

    const ray = this.computeUnscaledLocalRay(e.clientX, e.clientY);
    void this.bridge
      .pickTinByRay(targetSlot, ray.origin, ray.dir)
      .then((hit) => {
        if (hit.hit) {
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
        } else {
          this.cursorMarkerObj.visible = false;
          this.onCursorTerrainMove?.(null, targetSlot);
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
  // 4. 60FPS 双通道深度混合主渲染循环
  // ============================================================================

  private startRenderLoop(): void {
    const tick = (): void => {
      this.animFrameId = requestAnimationFrame(tick);
      try {
        this.controls.update();
        const dpr = this.renderer.getPixelRatio();
        const viewportH = Math.max(1, this.canvas.clientHeight * dpr);

        let totalVisiblePts = 0;
        if (this.globalShowPointClouds) {
          for (const oct of this.octreeManagers.values()) {
            oct.update(this.camera, viewportH);
            totalVisiblePts += oct.getVisiblePointCount();
          }
        }

        // 清空主帧缓冲颜色与深度（清晰深蓝工程背景色）
        this.renderer.setRenderTarget(null);
        this.renderer.clear(true, true, true);

        // 通道 1（仅存在可见点云时执行）：离屏点云 + EDL 眼罩光照 + 真实硬件深度回写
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

        // 通道 2：在主帧缓冲上叠加渲染三维实体地形、独立等高线、真实拓扑格网线、参考网格与矢量标注
        // （不清空深度缓冲，确保与通道 1 点云保持真实三维前后深度遮挡关系）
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

