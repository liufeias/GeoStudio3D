/**
 * @file geo_viewport.ts
 * @brief Z-up 多期测绘三维交互主视口（统一 AutoCAD 导航 + 四大算量 + 3D 填挖红蓝热力图与剖面联动引擎 v3.2.0）
 *
 * 第三阶段核心三维可视化能力升级：
 *   1. 【GPU 着色器驱动的 3D 填挖高差红蓝热力图 (`setCutFillHeatmapMesh` / `updateCutFillHeatmapStyle`)】：
 *      - 接收经 `geotile://heatmap/latest` 零拷贝传输的 `GHTM` 二进制包，将 `position` 与 `aDeltaZ`
 *        一次性上传至 GPU；
 *      - 采用定制 GLSL 着色器实时按高差着色：挖方区（浅橙红→猩红→深crimson）、平衡带宽内（柔和翠绿）、
 *        填方区（浅天蓝→皇家蓝→深靛蓝），并叠加轻柔的高差等值参考线，极大提升工程异常区域判读效率；
 *      - 拖动色标满量程、零填挖带宽或透明度滑块时，纯 Shader Uniform 0ms 即时响应、零显存重传。
 *   2. 【3D 剖面切线叠加与 2D 剖面窗悬停联动定位球 (`updateProfileLineOverlay` / `setProfileCursorMarker`)】：
 *      - 在三维视口以高亮品红折线及起终点球体标记当前剖面切线；
 *      - 当工程师在 2D 剖面对比窗滑动鼠标核查异常高差或飞点时，三维视口同步以屏幕恒定尺寸的发光球体
 *        精准追踪对应三维坐标，真正实现 2D/3D 双视口毫秒级联动质检。
 *   3. 【完整保留第一、二阶段全套渲染通道、AutoCAD 导航规范与方格网/横断面/平衡平面叠加】。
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
  DecodedHeatmapMeshPacket,
  GridCellDetail,
  RayHitResult,
  SectionStationRecord,
  SlotId,
  SurfaceSlot,
  isSystemDerivedSlot,
} from '../types/geo_protocol';
import { ViewportDisplaySettings } from '../types/project_schema';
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
 * 彻底释放 Three.js Group 内全部子对象的几何体与材质 GPU 显存资源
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

/**
 * 创建填挖高差 3D 红蓝热力图定制 GLSL 着色器材质（纯 Uniform 动态调节色标/带宽/透明度，零 CPU 重算）
 */
function createCutFillHeatmapMaterial(
  maxAbsScaleM: number,
  zeroBandM: number,
  opacity: number
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMaxAbsScale: { value: Math.max(0.2, maxAbsScaleM) },
      uZeroBand: { value: Math.max(0.0, zeroBandM) },
      uOpacity: { value: Math.max(0.1, Math.min(1.0, opacity)) },
    },
    vertexShader: `
      attribute float aDeltaZ;
      varying float vDeltaZ;
      void main() {
        vDeltaZ = aDeltaZ;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      precision highp float;
      uniform float uMaxAbsScale;
      uniform float uZeroBand;
      uniform float uOpacity;
      varying float vDeltaZ;

      void main() {
        float dz = vDeltaZ;
        float absDz = abs(dz);
        float maxRange = max(uMaxAbsScale, uZeroBand + 0.1);

        // 平衡零填挖区：柔和翠绿；挖方区：浅橙红 -> 猩红 -> 深暗红；填方区：浅天蓝 -> 皇家蓝 -> 深靛蓝
        vec3 colZero = vec3(0.16, 0.78, 0.48);
        vec3 colCutLow = vec3(0.99, 0.65, 0.35);
        vec3 colCutMid = vec3(0.94, 0.27, 0.27);
        vec3 colCutDeep = vec3(0.55, 0.06, 0.12);

        vec3 colFillLow = vec3(0.42, 0.84, 0.98);
        vec3 colFillMid = vec3(0.16, 0.45, 0.94);
        vec3 colFillDeep = vec3(0.09, 0.18, 0.56);

        vec3 finalColor = colZero;
        if (absDz > uZeroBand) {
          float t = clamp((absDz - uZeroBand) / max(0.05, maxRange - uZeroBand), 0.0, 1.0);
          if (dz < 0.0) {
            finalColor = (t < 0.5)
              ? mix(colCutLow, colCutMid, t * 2.0)
              : mix(colCutMid, colCutDeep, (t - 0.5) * 2.0);
          } else {
            finalColor = (t < 0.5)
              ? mix(colFillLow, colFillMid, t * 2.0)
              : mix(colFillMid, colFillDeep, (t - 0.5) * 2.0);
          }
        }

        // 叠加柔和的高差分级等值暗纹（每 1/5 色标步距一条微细参考线）
        float stepVal = max(0.25, maxRange * 0.2);
        float frac = abs(fract(dz / stepVal + 0.5) - 0.5);
        float bandLine = 1.0 - smoothstep(0.0, 0.025, frac);
        finalColor = mix(finalColor, vec3(0.98, 0.99, 1.0), bandLine * 0.18);

        gl_FragColor = vec4(finalColor, uOpacity);
      }
    `,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
  });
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

  // EDL 离屏渲染目标与全屏深度合成 Quad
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

  // AutoCAD 矢量实体层、实时橡皮筋层、选中三角形高亮层、整网高亮框、捕捉框与焦点球
  private readonly cadEntitiesGroup: THREE.Group;
  private readonly cadPreviewGroup: THREE.Group;
  private readonly selectedTrianglesGroup: THREE.Group;
  private readonly wholeTinHighlightGroup: THREE.Group;
  private readonly cadSnapMarkerObj: THREE.LineLoop;
  private readonly cadFocusVertexObj: THREE.Mesh;

  // 第二阶段：方格网法、横断面法（含单桩高亮）与平衡标高三维参考平面叠加组
  private readonly gridEarthworkOverlayGroup: THREE.Group;
  private readonly sectionEarthworkOverlayGroup: THREE.Group;
  private readonly sectionHighlightGroup: THREE.Group;
  private readonly balancePlaneOverlayGroup: THREE.Group;

  // 第三阶段：填挖高差 3D 红蓝热力网格层、3D 实时剖面切线层与 2D/3D 联动定位球
  private readonly cutFillHeatmapGroup: THREE.Group;
  private heatmapShaderMat: THREE.ShaderMaterial | null = null;
  private readonly profileLineOverlayGroup: THREE.Group;
  private readonly profileCursorMarkerObj: THREE.Mesh;
  private profileCursorWorldPos: [number, number, number] | null = null;

  // AutoCAD 命令交互态标志
  private cadDrawingActive = false;
  private cadSelectionCommandActive = false;
  private idlePickfirstBoxEnabled = true;
  private cadForcedBoxMode: CadSelectionBoxMode | null = null;
  private cadFallbackLocalZ = 0.0;
  private lastValidTerrainLocalZ = 0.0;
  private cadSnapWorldPos: [number, number, number] | null = null;
  private cadFocusWorldPos: [number, number, number] | null = null;

  // AutoCAD 窗选/窗交拉框状态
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
    frontendLogger.info('VIEWPORT', '正在初始化 WebGL2 Z-up 核验与交付增强型三维主视口 (v3.2)...');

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
    this.controls.mouseButtons = {
      LEFT: null,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.ROTATE,
    };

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

    this.gridEarthworkOverlayGroup = new THREE.Group();
    this.gridEarthworkOverlayGroup.name = 'GridEarthworkOverlay';
    this.terrainWorldGroup.add(this.gridEarthworkOverlayGroup);

    this.sectionEarthworkOverlayGroup = new THREE.Group();
    this.sectionEarthworkOverlayGroup.name = 'SectionEarthworkOverlay';
    this.terrainWorldGroup.add(this.sectionEarthworkOverlayGroup);

    this.sectionHighlightGroup = new THREE.Group();
    this.sectionHighlightGroup.name = 'SectionStationHighlight';
    this.terrainWorldGroup.add(this.sectionHighlightGroup);

    this.balancePlaneOverlayGroup = new THREE.Group();
    this.balancePlaneOverlayGroup.name = 'BalanceElevationPlaneOverlay';
    this.terrainWorldGroup.add(this.balancePlaneOverlayGroup);

    // 第三阶段：填挖高差 3D 红蓝热力网格容器与实时剖面切线容器
    this.cutFillHeatmapGroup = new THREE.Group();
    this.cutFillHeatmapGroup.name = 'CutFillHeatmapOverlay';
    this.terrainWorldGroup.add(this.cutFillHeatmapGroup);

    this.profileLineOverlayGroup = new THREE.Group();
    this.profileLineOverlayGroup.name = 'ProfileCutLineOverlay';
    this.terrainWorldGroup.add(this.profileLineOverlayGroup);

    const profCursorGeo = new THREE.SphereGeometry(1.15, 18, 14);
    const profCursorMat = new THREE.MeshBasicMaterial({ color: 0xff2e93, depthTest: false });
    this.profileCursorMarkerObj = new THREE.Mesh(profCursorGeo, profCursorMat);
    this.profileCursorMarkerObj.visible = false;
    this.profileCursorMarkerObj.renderOrder = 1012;
    this.meshOverlayScene.add(this.profileCursorMarkerObj);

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
    this.canvas.addEventListener('pointerdown', this.handlePointerDownCapture, { capture: true });
    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointermove', this.handlePointerMove);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);

    this.startRenderLoop();
  }

  private handlePointerDownCapture = (e: PointerEvent): void => {
    if (e.button === 1) {
      this.controls.mouseButtons.MIDDLE =
        e.shiftKey && this.viewMode === '3d' ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN;
    } else if (e.button === 2) {
      this.controls.mouseButtons.RIGHT =
        this.viewMode === '3d' ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN;
    }
  };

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

  public handleResize = (): void => {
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
  // 一、第三阶段：3D 填挖高差红蓝热力图与 2D/3D 实时剖面联动可视化
  // ============================================================================

  /**
   * 将零拷贝二进制解码的 `GHTM` 热力网格直接上传 GPU 并以红-绿-蓝高差着色器渲染
   */
  public setCutFillHeatmapMesh(
    packet: DecodedHeatmapMeshPacket,
    maxAbsScaleM: number,
    zeroBandM: number,
    opacity: number,
    visible = true
  ): void {
    this.clearCutFillHeatmapMesh();
    if (packet.vertexCount === 0 || packet.indexCount === 0) return;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(packet.positions, 3));
    geo.setAttribute('aDeltaZ', new THREE.BufferAttribute(packet.deltaZ, 1));
    geo.setIndex(new THREE.BufferAttribute(packet.indices, 1));
    geo.computeBoundingSphere();

    const mat = createCutFillHeatmapMaterial(maxAbsScaleM, zeroBandM, opacity);
    this.heatmapShaderMat = mat;

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'CutFillHeatmapMesh';
    mesh.renderOrder = 918;
    this.cutFillHeatmapGroup.add(mesh);
    this.cutFillHeatmapGroup.visible = visible;
  }

  /**
   * 实时更新 3D 热力图色标满量程、零填挖带宽、不透明度与可见性（纯 GPU Uniform，0ms 响应）
   */
  public updateCutFillHeatmapStyle(
    maxAbsScaleM: number,
    zeroBandM: number,
    opacity: number,
    visible: boolean
  ): void {
    this.cutFillHeatmapGroup.visible = visible;
    if (this.heatmapShaderMat) {
      this.heatmapShaderMat.uniforms.uMaxAbsScale.value = Math.max(0.2, maxAbsScaleM);
      this.heatmapShaderMat.uniforms.uZeroBand.value = Math.max(0.0, zeroBandM);
      this.heatmapShaderMat.uniforms.uOpacity.value = Math.max(0.1, Math.min(1.0, opacity));
    }
  }

  /**
   * 释放 3D 填挖高差热力图全部显存缓冲
   */
  public clearCutFillHeatmapMesh(): void {
    clearThreeGroupResources(this.cutFillHeatmapGroup);
    this.heatmapShaderMat = null;
  }

  /**
   * 在 3D 视口叠加当前实时剖面切线折线及起终点高亮标记
   */
  public updateProfileLineOverlay(
    planPoints: ReadonlyArray<[number, number, number]>,
    visible = true
  ): void {
    clearThreeGroupResources(this.profileLineOverlayGroup);
    if (planPoints.length < 2) return;

    const verts: number[] = [];
    for (const p of planPoints) {
      verts.push(p[0], p[1], p[2] + 0.32);
    }
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const lineObj = new THREE.Line(
      lineGeo,
      new THREE.LineBasicMaterial({ color: 0xff2e93, depthTest: false })
    );
    lineObj.renderOrder = 988;
    this.profileLineOverlayGroup.add(lineObj);

    // 起终点（A 点绿色、B 点品红）醒目标记
    const first = planPoints[0];
    const last = planPoints[planPoints.length - 1];
    const endPtsGeo = new THREE.BufferGeometry();
    endPtsGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [first[0], first[1], first[2] + 0.36, last[0], last[1], last[2] + 0.36],
        3
      )
    );
    const endCols = new Float32Array([0.13, 0.9, 0.45, 1.0, 0.18, 0.58]);
    endPtsGeo.setAttribute('color', new THREE.BufferAttribute(endCols, 3));
    const endPts = new THREE.Points(
      endPtsGeo,
      new THREE.PointsMaterial({
        vertexColors: true,
        size: 10.5,
        sizeAttenuation: false,
        depthTest: false,
      })
    );
    endPts.renderOrder = 990;
    this.profileLineOverlayGroup.add(endPts);

    this.profileLineOverlayGroup.visible = visible;
  }

  /**
   * 同步移动 2D 剖面窗悬停游标对应的 3D 发光定位球体
   */
  public setProfileCursorMarker(localPos: [number, number, number] | null): void {
    if (!localPos) {
      this.profileCursorWorldPos = null;
      this.profileCursorMarkerObj.visible = false;
      return;
    }
    this.profileCursorWorldPos = [...localPos];
    this.profileCursorMarkerObj.visible = true;
    this.updateOverlayBillboardMarkers();
  }

  /**
   * 清除 3D 剖面切线与 2D/3D 联动定位球
   */
  public clearProfileOverlay(): void {
    clearThreeGroupResources(this.profileLineOverlayGroup);
    this.setProfileCursorMarker(null);
  }

  // ============================================================================
  // 二、第二阶段三大土方算量三维叠加可视化引擎（方格网 / 横断面 / 平衡标高面）
  // ============================================================================

  public updateGridEarthworkOverlay(
    cells: readonly GridCellDetail[],
    zeroContours: ReadonlyArray<[number, number, number, number, number, number]>,
    showGrid: boolean,
    showZeroContours: boolean
  ): void {
    clearThreeGroupResources(this.gridEarthworkOverlayGroup);

    const cellCount = cells.length;
    if (cellCount > 0) {
      const posArr = new Float32Array(cellCount * 24);
      const colArr = new Float32Array(cellCount * 24);
      const cCut = new THREE.Color(0xf87171);
      const cFill = new THREE.Color(0x38bdf8);
      const cMix = new THREE.Color(0xfbbf24);
      const cNeutral = new THREE.Color(0x94a3b8);

      let pOff = 0;
      let cOff = 0;

      for (let i = 0; i < cellCount; ++i) {
        const cell = cells[i];
        let color = cNeutral;
        if (cell.cutVolumeM3 > 1e-4 && cell.fillVolumeM3 > 1e-4) {
          color = cMix;
        } else if (cell.cutVolumeM3 > 1e-4) {
          color = cCut;
        } else if (cell.fillVolumeM3 > 1e-4) {
          color = cFill;
        }

        let sumValidZ = 0;
        let validCnt = 0;
        for (let k = 0; k < 4; ++k) {
          if ((cell.validCornerMask & (1 << k)) !== 0) {
            sumValidZ += Math.max(cell.origZ[k], cell.designZ[k]);
            ++validCnt;
          }
        }
        const fallbackZ =
          validCnt > 0 ? sumValidZ / validCnt : 0.5 * (this.globalMinZ + this.globalMaxZ);

        const cz: [number, number, number, number] = [0, 0, 0, 0];
        for (let k = 0; k < 4; ++k) {
          const zBase =
            (cell.validCornerMask & (1 << k)) !== 0
              ? Math.max(cell.origZ[k], cell.designZ[k])
              : fallbackZ;
          cz[k] = zBase + 0.14;
        }

        for (let e = 0; e < 4; ++e) {
          const a = e;
          const b = (e + 1) & 3;
          posArr[pOff++] = cell.cornerX[a];
          posArr[pOff++] = cell.cornerY[a];
          posArr[pOff++] = cz[a];
          posArr[pOff++] = cell.cornerX[b];
          posArr[pOff++] = cell.cornerY[b];
          posArr[pOff++] = cz[b];

          colArr[cOff++] = color.r;
          colArr[cOff++] = color.g;
          colArr[cOff++] = color.b;
          colArr[cOff++] = color.r;
          colArr[cOff++] = color.g;
          colArr[cOff++] = color.b;
        }
      }

      const gridGeo = new THREE.BufferGeometry();
      gridGeo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
      gridGeo.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
      const gridMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.78,
        depthTest: true,
      });
      const gridLines = new THREE.LineSegments(gridGeo, gridMat);
      gridLines.name = 'GridCellsWire';
      gridLines.visible = showGrid;
      gridLines.renderOrder = 930;
      this.gridEarthworkOverlayGroup.add(gridLines);
    }

    const segCount = zeroContours.length;
    if (segCount > 0) {
      const zeroArr = new Float32Array(segCount * 6);
      for (let i = 0; i < segCount; ++i) {
        const s = zeroContours[i];
        const b = i * 6;
        zeroArr[b + 0] = s[0];
        zeroArr[b + 1] = s[1];
        zeroArr[b + 2] = s[2] + 0.24;
        zeroArr[b + 3] = s[3];
        zeroArr[b + 4] = s[4];
        zeroArr[b + 5] = s[5] + 0.24;
      }
      const zeroGeo = new THREE.BufferGeometry();
      zeroGeo.setAttribute('position', new THREE.BufferAttribute(zeroArr, 3));
      const zeroMat = new THREE.LineBasicMaterial({
        color: 0xff2e93,
        depthTest: false,
        transparent: true,
        opacity: 0.96,
      });
      const zeroLines = new THREE.LineSegments(zeroGeo, zeroMat);
      zeroLines.name = 'GridZeroContours';
      zeroLines.visible = showZeroContours;
      zeroLines.renderOrder = 965;
      this.gridEarthworkOverlayGroup.add(zeroLines);
    }
  }

  public setGridEarthworkOverlayVisible(showGrid: boolean, showZeroContours: boolean): void {
    const gridObj = this.gridEarthworkOverlayGroup.getObjectByName('GridCellsWire');
    if (gridObj) gridObj.visible = showGrid;
    const zeroObj = this.gridEarthworkOverlayGroup.getObjectByName('GridZeroContours');
    if (zeroObj) zeroObj.visible = showZeroContours;
  }

  public updateSectionEarthworkOverlay(
    stations: readonly SectionStationRecord[],
    alignmentPts: ReadonlyArray<[number, number, number]>,
    showOverlay: boolean
  ): void {
    clearThreeGroupResources(this.sectionEarthworkOverlayGroup);
    clearThreeGroupResources(this.sectionHighlightGroup);

    if (alignmentPts.length >= 2) {
      const aVerts: number[] = [];
      for (const p of alignmentPts) {
        aVerts.push(p[0], p[1], p[2] + 0.26);
      }
      const aGeo = new THREE.BufferGeometry();
      aGeo.setAttribute('position', new THREE.Float32BufferAttribute(aVerts, 3));
      const aLine = new THREE.Line(
        aGeo,
        new THREE.LineBasicMaterial({ color: 0x10b981, depthTest: false })
      );
      aLine.renderOrder = 962;
      this.sectionEarthworkOverlayGroup.add(aLine);
    }

    const origSegs: number[] = [];
    const designSegs: number[] = [];
    const stakePts: number[] = [];

    for (const st of stations) {
      if (st.centerValid) {
        stakePts.push(
          st.centerLocalPos[0],
          st.centerLocalPos[1],
          Math.max(st.centerOrigZ, st.centerDesignZ) + 0.28
        );
      }

      const op = st.origProfile3d;
      for (let i = 1; i < op.length; ++i) {
        origSegs.push(
          op[i - 1][0], op[i - 1][1], op[i - 1][2] + 0.16,
          op[i][0], op[i][1], op[i][2] + 0.16
        );
      }

      const dp = st.designProfile3d;
      for (let i = 1; i < dp.length; ++i) {
        designSegs.push(
          dp[i - 1][0], dp[i - 1][1], dp[i - 1][2] + 0.19,
          dp[i][0], dp[i][1], dp[i][2] + 0.19
        );
      }
    }

    if (origSegs.length >= 6) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(origSegs, 3));
      const lines = new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({
          color: 0xf97316,
          transparent: true,
          opacity: 0.9,
        })
      );
      lines.renderOrder = 942;
      this.sectionEarthworkOverlayGroup.add(lines);
    }

    if (designSegs.length >= 6) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(designSegs, 3));
      const lines = new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.92,
        })
      );
      lines.renderOrder = 944;
      this.sectionEarthworkOverlayGroup.add(lines);
    }

    if (stakePts.length >= 3) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(stakePts, 3));
      const pts = new THREE.Points(
        geo,
        new THREE.PointsMaterial({
          color: 0xfde047,
          size: 5.5,
          sizeAttenuation: false,
          depthTest: false,
        })
      );
      pts.renderOrder = 964;
      this.sectionEarthworkOverlayGroup.add(pts);
    }

    this.sectionEarthworkOverlayGroup.visible = showOverlay;
    this.sectionHighlightGroup.visible = showOverlay;
  }

  public setSectionEarthworkOverlayVisible(visible: boolean): void {
    this.sectionEarthworkOverlayGroup.visible = visible;
    this.sectionHighlightGroup.visible = visible;
  }

  public highlightSectionStation(station: SectionStationRecord | null): void {
    clearThreeGroupResources(this.sectionHighlightGroup);
    if (!station) return;

    if (station.origProfile3d.length >= 2) {
      const verts: number[] = [];
      for (const p of station.origProfile3d) verts.push(p[0], p[1], p[2] + 0.30);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0xfef08a, depthTest: false })
      );
      line.renderOrder = 982;
      this.sectionHighlightGroup.add(line);
    }

    if (station.designProfile3d.length >= 2) {
      const verts: number[] = [];
      for (const p of station.designProfile3d) verts.push(p[0], p[1], p[2] + 0.34);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false })
      );
      line.renderOrder = 984;
      this.sectionHighlightGroup.add(line);
    }

    const ptGeo = new THREE.BufferGeometry();
    ptGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [
          station.centerLocalPos[0],
          station.centerLocalPos[1],
          Math.max(station.centerOrigZ, station.centerDesignZ) + 0.36,
        ],
        3
      )
    );
    const pt = new THREE.Points(
      ptGeo,
      new THREE.PointsMaterial({
        color: 0xf43f5e,
        size: 10.0,
        sizeAttenuation: false,
        depthTest: false,
      })
    );
    pt.renderOrder = 986;
    this.sectionHighlightGroup.add(pt);
  }

  public updateBalanceElevationPlane(
    localZ: number | null,
    boundsMin: [number, number, number],
    boundsMax: [number, number, number],
    roiPolygon?: ReadonlyArray<[number, number, number]>,
    visible = true
  ): void {
    clearThreeGroupResources(this.balancePlaneOverlayGroup);
    if (localZ === null || !Number.isFinite(localZ)) return;

    const contour2D: THREE.Vector2[] = [];
    if (roiPolygon && roiPolygon.length >= 3) {
      for (const p of roiPolygon) {
        if (
          contour2D.length === 0 ||
          Math.hypot(
            p[0] - contour2D[contour2D.length - 1].x,
            p[1] - contour2D[contour2D.length - 1].y
          ) > 1e-4
        ) {
          contour2D.push(new THREE.Vector2(p[0], p[1]));
        }
      }
      if (
        contour2D.length >= 2 &&
        contour2D[0].distanceTo(contour2D[contour2D.length - 1]) < 1e-4
      ) {
        contour2D.pop();
      }
    }

    if (contour2D.length < 3) {
      contour2D.length = 0;
      contour2D.push(
        new THREE.Vector2(boundsMin[0], boundsMin[1]),
        new THREE.Vector2(boundsMax[0], boundsMin[1]),
        new THREE.Vector2(boundsMax[0], boundsMax[1]),
        new THREE.Vector2(boundsMin[0], boundsMax[1])
      );
    }

    const faces = THREE.ShapeUtils.triangulateShape(contour2D, []);
    if (faces.length > 0) {
      const meshVerts: number[] = [];
      for (const [i0, i1, i2] of faces) {
        const a = contour2D[i0];
        const b = contour2D[i1];
        const c = contour2D[i2];
        meshVerts.push(a.x, a.y, localZ, b.x, b.y, localZ, c.x, c.y, localZ);
      }
      const planeGeo = new THREE.BufferGeometry();
      planeGeo.setAttribute('position', new THREE.Float32BufferAttribute(meshVerts, 3));
      const planeMat = new THREE.MeshBasicMaterial({
        color: 0x10b981,
        transparent: true,
        opacity: 0.34,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const planeMesh = new THREE.Mesh(planeGeo, planeMat);
      planeMesh.renderOrder = 925;
      this.balancePlaneOverlayGroup.add(planeMesh);
    }

    const borderVerts: number[] = [];
    for (const p of contour2D) borderVerts.push(p.x, p.y, localZ + 0.04);
    borderVerts.push(contour2D[0].x, contour2D[0].y, localZ + 0.04);
    const borderGeo = new THREE.BufferGeometry();
    borderGeo.setAttribute('position', new THREE.Float32BufferAttribute(borderVerts, 3));
    const borderLine = new THREE.Line(
      borderGeo,
      new THREE.LineBasicMaterial({ color: 0x34d399, depthTest: false })
    );
    borderLine.renderOrder = 960;
    this.balancePlaneOverlayGroup.add(borderLine);

    this.balancePlaneOverlayGroup.visible = visible;
  }

  public setBalancePlaneOverlayVisible(visible: boolean): void {
    this.balancePlaneOverlayGroup.visible = visible;
  }

  public clearAllEarthworkAnalysisOverlays(): void {
    clearThreeGroupResources(this.gridEarthworkOverlayGroup);
    clearThreeGroupResources(this.sectionEarthworkOverlayGroup);
    clearThreeGroupResources(this.sectionHighlightGroup);
    clearThreeGroupResources(this.balancePlaneOverlayGroup);
  }

  // ============================================================================
  // 三、统一显示配置同步 & AutoCAD 交互模式管理
  // ============================================================================

  public applyDisplaySettings(settings: ViewportDisplaySettings): void {
    this.setAllTinSurfaceVisible(settings.showSurface);
    this.setAllTinWireframe(settings.showWireframe);
    this.setAllTinContoursVisible(settings.showContours);
    this.set3DShadingEnabled(settings.enable3DShading);
    this.setGlobalPointCloudVisible(settings.showPointCloud);
    this.setEdlEnabled(settings.enableEdl);
    this.setReferenceGridVisible(settings.showRefGrid);
    this.setPointCloudTintMix(settings.pointCloudPeriodTint ? 0.85 : 0.0);
    this.setAllUserTinRenderMode(settings.tinRenderMode as TinRenderMode);
    this.setContourInterval(settings.contourInterval, settings.contourMajorEvery);
    this.setZExaggeration(settings.zExaggeration);
    this.setGlobalPointBudget(settings.pointBudget);
    if (this.viewMode !== settings.viewMode) {
      this.setViewMode(settings.viewMode);
    }
  }

  public setIdlePickfirstBoxEnabled(enabled: boolean): void {
    this.idlePickfirstBoxEnabled = enabled;
    if (!enabled && !this.cadSelectionCommandActive) {
      this.cancelActiveSelectionBoxOverlay();
    }
  }

  public setCadInteractionMode(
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
  }

  public cancelActiveSelectionBoxOverlay(): void {
    this.selectionBoxDragActive = false;
    this.selectionBoxTwoClickAnchor = null;
    this.activeSelectionRect = null;
    this.onSelectionBoxOverlayChanged?.(null);
  }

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

    const nTL = unproj(ndcLeft, ndcTop, -1);
    const nTR = unproj(ndcRight, ndcTop, -1);
    const nBL = unproj(ndcLeft, ndcBottom, -1);
    const nBR = unproj(ndcRight, ndcBottom, -1);

    const fTL = unproj(ndcLeft, ndcTop, 1);
    const fTR = unproj(ndcRight, ndcTop, 1);
    const fBL = unproj(ndcLeft, ndcBottom, 1);
    const fBR = unproj(ndcRight, ndcBottom, 1);

    const centerPt = unproj(0.5 * (ndcLeft + ndcRight), 0.5 * (ndcTop + ndcBottom), 0.0);
    const zScale = this.zExaggeration;

    const buildInwardUnscaledPlane = (
      pA: THREE.Vector3,
      pB: THREE.Vector3,
      pC: THREE.Vector3
    ): number[] => {
      const plane = new THREE.Plane().setFromCoplanarPoints(pA, pB, pC);
      if (plane.distanceToPoint(centerPt) < 0) {
        plane.negate();
      }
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

    return [
      buildInwardUnscaledPlane(nBL, nTL, fTL),
      buildInwardUnscaledPlane(nTR, nBR, fBR),
      buildInwardUnscaledPlane(nBR, nBL, fBL),
      buildInwardUnscaledPlane(nTL, nTR, fTR),
    ];
  }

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
  // 四、CAD 持久化实体、高程点、选中三角形与整幅三角网三维高亮渲染
  // ============================================================================

  public syncCadEntities(
    entities: readonly CadPolylineEntity[],
    focusedEntityId: string | null,
    selectedEntityIds: ReadonlySet<string>,
    activeRoiId: string | null,
    gradingContourId: string | null,
    activeAlignmentId: string | null = null
  ): void {
    clearThreeGroupResources(this.cadEntitiesGroup);
    const crossHalf = Math.max(0.45, Math.min(2.2, this.getWorldSnapRadius() * 0.35));

    for (const ent of entities) {
      if (!ent.visible || ent.vertices.length === 0) continue;

      const isInSelection = selectedEntityIds.has(ent.id);
      const isFocused = ent.id === focusedEntityId;
      const isRoi = ent.id === activeRoiId;
      const isGrading = ent.id === gradingContourId;
      const isAlignment = ent.id === activeAlignmentId;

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
        const crossObj = new THREE.LineSegments(
          crossGeo,
          new THREE.LineBasicMaterial({ color: col, depthTest: false })
        );
        crossObj.renderOrder = isInSelection ? 975 : 935;
        this.cadEntitiesGroup.add(crossObj);

        const ptGeo = new THREE.BufferGeometry();
        ptGeo.setAttribute('position', new THREE.Float32BufferAttribute([v.x, v.y, pz], 3));
        const ptObj = new THREE.Points(
          ptGeo,
          new THREE.PointsMaterial({
            color: isInSelection ? 0x38bdf8 : col,
            size: isInSelection ? 9.5 : 6.5,
            sizeAttenuation: false,
            depthTest: false,
          })
        );
        ptObj.renderOrder = isInSelection ? 978 : 938;
        this.cadEntitiesGroup.add(ptObj);
        continue;
      }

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
      if (isInSelection) lineColor = new THREE.Color(0x00f5ff);
      else if (isFocused) lineColor = new THREE.Color(0xfff04d);
      else if (isAlignment) lineColor = new THREE.Color(0x10b981);
      else if (isRoi) lineColor = new THREE.Color(0x22d3ee);
      else if (isGrading) lineColor = new THREE.Color(0xf97316);

      const lineObj = new THREE.Line(
        lineGeo,
        new THREE.LineBasicMaterial({
          color: lineColor,
          depthTest: !(isInSelection || isFocused || isAlignment),
          transparent: true,
          opacity: isInSelection || isFocused || isAlignment ? 1.0 : 0.94,
        })
      );
      lineObj.renderOrder = isInSelection ? 970 : isFocused ? 960 : 920;
      this.cadEntitiesGroup.add(lineObj);

      if (isInSelection || isFocused || isAlignment || ent.kind === '3DPOLY') {
        const vPositions: number[] = [];
        for (const v of ent.vertices) {
          const vz = ent.kind === 'PLINE' ? ent.constantLocalZ : v.z;
          vPositions.push(v.x, v.y, vz + zLift + 0.02);
        }
        const ptsGeo = new THREE.BufferGeometry();
        ptsGeo.setAttribute('position', new THREE.Float32BufferAttribute(vPositions, 3));
        const ptsObj = new THREE.Points(
          ptsGeo,
          new THREE.PointsMaterial({
            color: isInSelection ? 0x38bdf8 : isFocused ? 0x60a5fa : lineColor,
            size: isInSelection ? 8.5 : isFocused ? 7.0 : 4.5,
            sizeAttenuation: false,
            depthTest: false,
          })
        );
        ptsObj.renderOrder = 972;
        this.cadEntitiesGroup.add(ptsObj);
      }
    }
  }

  public setSelectedTinTrianglesHighlight(xyzFlat: number[]): void {
    clearThreeGroupResources(this.selectedTrianglesGroup);
    const triCount = Math.floor(xyzFlat.length / 9);
    if (triCount <= 0) return;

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

      faceVerts[s] = x0; faceVerts[s + 1] = y0; faceVerts[s + 2] = z0;
      faceVerts[s + 3] = x1; faceVerts[s + 4] = y1; faceVerts[s + 5] = z1;
      faceVerts[s + 6] = x2; faceVerts[s + 7] = y2; faceVerts[s + 8] = z2;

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
    const faceMesh = new THREE.Mesh(
      faceGeo,
      new THREE.MeshBasicMaterial({
        color: 0xf43f5e,
        transparent: true,
        opacity: 0.42,
        side: THREE.DoubleSide,
        depthTest: true,
        depthWrite: false,
      })
    );
    faceMesh.renderOrder = 950;
    this.selectedTrianglesGroup.add(faceMesh);

    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.BufferAttribute(edgeVerts, 3));
    const edgeLines = new THREE.LineSegments(
      edgeGeo,
      new THREE.LineBasicMaterial({
        color: 0xffe066,
        depthTest: true,
        transparent: true,
        opacity: 0.95,
      })
    );
    edgeLines.renderOrder = 955;
    this.selectedTrianglesGroup.add(edgeLines);
  }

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

      const wire = new THREE.LineSegments(
        edgesGeo,
        new THREE.LineBasicMaterial({ color: 0xff4d6d, depthTest: false })
      );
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

    if (this.profileCursorWorldPos && this.profileCursorMarkerObj.visible) {
      this.profileCursorMarkerObj.position.set(
        this.profileCursorWorldPos[0],
        this.profileCursorWorldPos[1],
        this.profileCursorWorldPos[2] * this.zExaggeration
      );
      const dist = this.camera.position.distanceTo(this.profileCursorMarkerObj.position);
      const s = Math.max(0.5, dist * 0.0095);
      this.profileCursorMarkerObj.scale.set(s, s, s);
    }
  }

  // ============================================================================
  // 五、多期渲染图层池与独立显示通道控制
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
    this.clearAllEarthworkAnalysisOverlays();
    this.clearCutFillHeatmapMesh();
    this.clearProfileOverlay();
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
      this.controls.enableRotate = false;
      this.controls.minPolarAngle = 0.0001;
      this.controls.maxPolarAngle = 0.0001;
      this.controls.mouseButtons.RIGHT = THREE.MOUSE.PAN;
    } else {
      this.controls.enableRotate = true;
      this.controls.minPolarAngle = 0.0;
      this.controls.maxPolarAngle = Math.PI * 0.495;
      this.controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
    }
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
  // 六、射线计算、AutoCAD 选框与统一鼠标事件路由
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

  private isLeftBoxSelectionPermitted(): boolean {
    if (this.cadDrawingActive) return false;
    return this.cadSelectionCommandActive || this.idlePickfirstBoxEnabled;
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

    if (this.isLeftBoxSelectionPermitted()) {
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

    if (e.button === 0 && this.selectionBoxDragActive && this.activeSelectionRect) {
      const finishedRect = { ...this.activeSelectionRect };
      this.cancelActiveSelectionBoxOverlay();
      void this.onCadSelectionBoxComplete?.(
        finishedRect,
        this.createScreenProjector(),
        e.shiftKey
      );
      return;
    }

    if (this.cadSelectionCommandActive) {
      if (e.button === 2 && moveDist <= 5.0) {
        if (this.selectionBoxTwoClickAnchor) {
          this.cancelActiveSelectionBoxOverlay();
        } else {
          this.onCadSelectionRightClick?.();
        }
        return;
      }

      if (e.button !== 0 || moveDist > 5.0) return;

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

      if (this.cadForcedBoxMode !== null) {
        this.selectionBoxTwoClickAnchor = { x: off.x, y: off.y };
        return;
      }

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

    if (moveDist > 5.0) return;

    const ray = this.computeUnscaledLocalRayFromOffset(off.x, off.y);
    const targetSlot = this.resolvePickTargetSlot();

    if (this.cadDrawingActive) {
      if (e.button === 2) {
        this.onCadPointerClick?.([0, 0, this.cadFallbackLocalZ], false, 2);
        return;
      }
      if (e.button !== 0) return;

      if (targetSlot !== null) {
        void this.bridge
          .pickTinByRay(targetSlot, ray.origin, ray.dir)
          .then((hit) => {
            if (hit.hit) {
              this.lastValidTerrainLocalZ = hit.hitLocalPos[2];
              this.onCadPointerClick?.(hit.hitLocalPos, true, 0);
            } else {
              const planePt = this.intersectWorkingPlane(
                ray.origin,
                ray.dir,
                this.lastValidTerrainLocalZ
              );
              if (planePt) this.onCadPointerClick?.(planePt, false, 0);
            }
          })
          .catch(() => {
            const planePt = this.intersectWorkingPlane(
              ray.origin,
              ray.dir,
              this.cadFallbackLocalZ
            );
            if (planePt) this.onCadPointerClick?.(planePt, false, 0);
          });
      } else {
        const planePt = this.intersectWorkingPlane(ray.origin, ray.dir, this.cadFallbackLocalZ);
        if (planePt) this.onCadPointerClick?.(planePt, false, 0);
      }
      return;
    }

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

    if (e.button === 0 || e.button === 2) {
      dispatchTerrainPick();
    }
  };

  // ============================================================================
  // 七、60FPS 双通道深度混合主渲染循环与显存资源销毁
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
    this.canvas.removeEventListener('pointerdown', this.handlePointerDownCapture, {
      capture: true,
    });
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointermove', this.handlePointerMove);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);

    clearThreeGroupResources(this.cadEntitiesGroup);
    clearThreeGroupResources(this.cadPreviewGroup);
    clearThreeGroupResources(this.selectedTrianglesGroup);
    clearThreeGroupResources(this.wholeTinHighlightGroup);
    clearThreeGroupResources(this.gridEarthworkOverlayGroup);
    clearThreeGroupResources(this.sectionEarthworkOverlayGroup);
    clearThreeGroupResources(this.sectionHighlightGroup);
    clearThreeGroupResources(this.balancePlaneOverlayGroup);
    this.clearCutFillHeatmapMesh();
    this.clearProfileOverlay();

    this.cadSnapMarkerObj.geometry.dispose();
    (this.cadSnapMarkerObj.material as THREE.Material).dispose();
    this.cadFocusVertexObj.geometry.dispose();
    (this.cadFocusVertexObj.material as THREE.Material).dispose();
    this.profileCursorMarkerObj.geometry.dispose();
    (this.profileCursorMarkerObj.material as THREE.Material).dispose();

    for (const oct of this.octreeManagers.values()) oct.dispose();
    this.octreeManagers.clear();

    for (const mgr of this.tinManagers.values()) mgr.dispose();
    this.tinManagers.clear();

    this.edlRenderTarget.dispose();
    this.renderer.dispose();
  }
}

