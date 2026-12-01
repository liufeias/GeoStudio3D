/**
 * @file octree_lod_manager.ts
 * @brief 亿级测绘点云八叉树视锥体 SSE-LOD 流式调度与 GPU 显存 LRU 管理器 (v3.2.1)
 *
 * 企业级高性能架构与容错保障：
 *   1. 【视锥体裁剪与屏幕空间误差 (SSE) 动态 LOD】：
 *      - 每帧依据相机位姿、视口高度、FOV 与单期点云预算调用 C++20 内核
 *        `queryVisibleOctreeNodes`，仅激活视锥内满足屏幕空间误差阈值的八叉树节点；
 *      - 自动针对三维高程夸张系数 (`zExaggeration`) 对相机 Z 坐标与 6 个视锥裁剪平面执行
 *        逆缩放归一化校准，确保高程拉伸至 5.0x 时视锥体裁剪仍与屏幕显示 100% 精准重合。
 *   2. 【零背压查询节流 + 并发限流拉取队列】：
 *      - 相机静止且无参数变化时自动跳过重复 IPC 查询，零额外 CPU/IPC 开销；
 *      - 采用单在途查询锁 (`queryInFlight`) 与最大 6 路并发二进制数据包拉取队列，
 *        防止快速缩放旋转时堆积大量过期网络请求导致 WebView2 卡顿。
 *   3. 【代际隔离 (`generation`) + LRU 显存安全回收】：
 *      - 每次重载、清空或卸载期数时递增 `generation` 计数器，在途异步返回的历史数据包立即丢弃，
 *        杜绝竞态污染场景或显存泄漏；
 *      - 内置 LRU 节点缓存上限（512 个八叉树节点），超出上限自动释放最久未可见节点的 GPU `BufferGeometry`。
 */

import * as THREE from 'three';
import { IGeoKernelBridge, frontendLogger } from '../bridge/kernel_bridge';
import {
  CameraQueryInput,
  DecodedPointCloudPacket,
  SlotId,
} from '../types/geo_protocol';

interface CachedOctreeNode {
  nodeId: number;
  pointsObj: THREE.Points;
  pointCount: number;
  lastUsedFrame: number;
}

const MAX_CONCURRENT_NODE_FETCHES = 6;
const MAX_CACHED_OCTREE_NODES = 512;
const MIN_QUERY_INTERVAL_MS = 85;
const DEFAULT_SSE_THRESHOLD_PX = 2.2;

export class OctreeLodManager {
  private readonly bridge: IGeoKernelBridge;
  private readonly slot: SlotId;
  private readonly parentGroup: THREE.Group;
  private readonly rootGroup: THREE.Group;
  private readonly material: THREE.ShaderMaterial;

  // 节点缓存池与并发调度状态
  private readonly nodeCache = new Map<number, CachedOctreeNode>();
  private readonly inflightNodeIds = new Set<number>();
  private readonly pendingFetchQueue: number[] = [];
  private activeVisibleNodeIds = new Set<number>();

  // 生命周期、渲染参数与查询防抖状态
  private octreeBuilt = false;
  private totalOctreePoints = 0;
  private layerVisible = true;
  private disposed = false;
  private generation = 0;

  private pointBudget = 8_000_000;
  private viewportHeightPx = 900;
  private zExaggeration = 1.0;

  private frameCounter = 0;
  private visiblePointCount = 0;
  private queryInFlight = false;
  private forceQueryNextFrame = false;
  private lastQueryTimeMs = 0;
  private lastCameraSignature = '';

  // 复用临时数学对象，避免渲染主循环产生每帧 GC 抖动
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly frustum = new THREE.Frustum();

  constructor(
    bridge: IGeoKernelBridge,
    slot: SlotId,
    parentGroup: THREE.Group,
    material: THREE.ShaderMaterial
  ) {
    this.bridge = bridge;
    this.slot = slot;
    this.parentGroup = parentGroup;
    this.material = material;

    this.rootGroup = new THREE.Group();
    this.rootGroup.name = `OctreeSlot_${slot}`;
    this.rootGroup.visible = true;
    this.parentGroup.add(this.rootGroup);
  }

  /**
   * 标记当前期数槽位的后端八叉树已构建就绪，并立即触发首帧可见节点流式加载
   */
  public markOctreeReady(totalPoints = 0): void {
    this.setOctreeReady(true, totalPoints);
  }

  /**
   * 显式设置八叉树就绪状态（重建或清空时调用，自动隔离旧代际在途请求）
   */
  public setOctreeReady(ready: boolean, totalPoints = 0): void {
    if (this.disposed) return;
    this.clearAll();
    this.octreeBuilt = ready;
    this.totalOctreePoints =
      ready && Number.isFinite(totalPoints) && totalPoints > 0 ? Math.floor(totalPoints) : 0;
    this.forceQueryNextFrame = ready;
    this.lastCameraSignature = '';

    if (ready) {
      frontendLogger.info(
        'OCTREE',
        () => `槽位 ${this.slot} 八叉树 LOD 管理器已就绪 (总点数: ${this.totalOctreePoints.toLocaleString()})`
      );
    }
  }

  public isOctreeBuilt(): boolean {
    return this.octreeBuilt && !this.disposed;
  }

  public getTotalOctreePointCount(): number {
    return this.totalOctreePoints;
  }

  public setVisible(visible: boolean): void {
    this.layerVisible = visible;
    this.rootGroup.visible = visible;
    if (visible && this.octreeBuilt) {
      this.forceQueryNextFrame = true;
    }
  }

  public isLayerVisible(): boolean {
    return this.layerVisible;
  }

  public setPointBudget(budget: number): void {
    const safeBudget = Math.max(100_000, Math.floor(budget));
    if (safeBudget !== this.pointBudget) {
      this.pointBudget = safeBudget;
      if (this.octreeBuilt && this.layerVisible) {
        this.forceQueryNextFrame = true;
      }
    }
  }

  public updateViewportHeight(heightPx: number): void {
    const safeH = Math.max(1, Math.floor(heightPx));
    this.viewportHeightPx = safeH;
    if (this.material.uniforms.uViewportHeight) {
      this.material.uniforms.uViewportHeight.value = safeH;
    }
  }

  public updateElevationRange(minZ: number, maxZ: number): void {
    if (this.material.uniforms.uMinZ && Number.isFinite(minZ)) {
      this.material.uniforms.uMinZ.value = minZ;
    }
    if (this.material.uniforms.uMaxZ && Number.isFinite(maxZ)) {
      this.material.uniforms.uMaxZ.value = maxZ;
    }
  }

  public setTintColor(colorHex: string): void {
    if (this.material.uniforms.uTintColor) {
      (this.material.uniforms.uTintColor.value as THREE.Color).set(colorHex);
    }
  }

  public setTintMix(mix: number): void {
    if (this.material.uniforms.uTintMix) {
      this.material.uniforms.uTintMix.value = Math.max(0.0, Math.min(1.0, mix));
    }
  }

  public setZExaggeration(factor: number): void {
    const safe = Math.max(0.5, Math.min(10.0, factor));
    if (Math.abs(safe - this.zExaggeration) < 1e-4) return;
    this.zExaggeration = safe;
    if (this.material.uniforms.uZExaggeration) {
      this.material.uniforms.uZExaggeration.value = safe;
    }
    if (this.octreeBuilt && this.layerVisible) {
      this.forceQueryNextFrame = true;
    }
  }

  public getVisiblePointCount(): number {
    return this.layerVisible && this.octreeBuilt ? this.visiblePointCount : 0;
  }

  public getCachedTileCount(): number {
    return this.nodeCache.size;
  }

  /**
   * 渲染主循环逐帧入口：依据相机变化节流触发 C++20 视锥体 LOD 查询并刷新节点显隐
   */
  public update(camera: THREE.PerspectiveCamera, viewportHeightPx: number): void {
    if (this.disposed || !this.octreeBuilt || !this.layerVisible) {
      return;
    }

    ++this.frameCounter;
    if (Math.abs(viewportHeightPx - this.viewportHeightPx) >= 1) {
      this.updateViewportHeight(viewportHeightPx);
    }

    if (this.queryInFlight) {
      return;
    }

    const now = performance.now();
    const camSig = this.computeCameraSignature(camera);
    const cameraMoved = camSig !== this.lastCameraSignature;

    if (!this.forceQueryNextFrame && !cameraMoved) {
      return;
    }
    if (!this.forceQueryNextFrame && now - this.lastQueryTimeMs < MIN_QUERY_INTERVAL_MS) {
      return;
    }

    this.lastCameraSignature = camSig;
    this.lastQueryTimeMs = now;
    this.forceQueryNextFrame = false;

    const query = this.buildUnscaledCameraQuery(camera);
    const reqGen = this.generation;
    this.queryInFlight = true;

    void this.bridge
      .queryVisibleOctreeNodes(this.slot, query)
      .then((res) => {
        if (this.disposed || reqGen !== this.generation) return;
        this.applyVisibleNodeSet(res.nodeIds);
      })
      .catch((err) => {
        if (!this.disposed && reqGen === this.generation) {
          frontendLogger.warn(
            'OCTREE',
            () => `槽位 ${this.slot} 八叉树视锥体 LOD 查询异常`,
            err
          );
        }
      })
      .finally(() => {
        this.queryInFlight = false;
      });
  }

  /**
   * 清空当前槽位全部已缓存的八叉树节点 GPU 显存并使在途异步拉取失效
   */
  public clearAll(): void {
    ++this.generation;
    this.pendingFetchQueue.length = 0;
    this.inflightNodeIds.clear();
    this.activeVisibleNodeIds.clear();
    this.visiblePointCount = 0;
    this.queryInFlight = false;

    for (const entry of this.nodeCache.values()) {
      this.rootGroup.remove(entry.pointsObj);
      entry.pointsObj.geometry.dispose();
    }
    this.nodeCache.clear();
  }

  /**
   * 彻底销毁该期点云八叉树管理器及共享着色器材质
   */
  public dispose(): void {
    if (this.disposed) return;
    this.clearAll();
    this.disposed = true;
    this.octreeBuilt = false;
    this.parentGroup.remove(this.rootGroup);
    this.material.dispose();
  }

  // ============================================================================
  // 内部核心算法：高程逆缩放视锥平面构造、节点调度与 LRU 显存回收
  // ============================================================================

  private computeCameraSignature(camera: THREE.PerspectiveCamera): string {
    const e = camera.matrixWorld.elements;
    return (
      `${e[0].toFixed(3)},${e[1].toFixed(3)},${e[2].toFixed(3)},` +
      `${e[4].toFixed(3)},${e[5].toFixed(3)},${e[6].toFixed(3)},` +
      `${e[12].toFixed(2)},${e[13].toFixed(2)},${e[14].toFixed(2)},` +
      `${camera.fov.toFixed(1)},${this.viewportHeightPx},${this.pointBudget},${this.zExaggeration.toFixed(2)}`
    );
  }

  /**
   * 将当前相机位置与 6 个视锥体裁剪平面换算至未夸张的原始局部坐标系，确保高程拉伸时零误裁
   */
  private buildUnscaledCameraQuery(camera: THREE.PerspectiveCamera): CameraQueryInput {
    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse
    );
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    const zScale = this.zExaggeration;
    const invZ = 1.0 / zScale;
    const frustumPlanes: number[][] = [];

    for (const plane of this.frustum.planes) {
      // 屏幕渲染点为 (x, y, z * zScale)，代入平面方程 a*x + b*y + (c*zScale)*z + d >= 0
      const a = plane.normal.x;
      const b = plane.normal.y;
      const c = plane.normal.z * zScale;
      const d = plane.constant;
      const len = Math.hypot(a, b, c);
      if (len > 1e-12) {
        const inv = 1.0 / len;
        frustumPlanes.push([a * inv, b * inv, c * inv, d * inv]);
      } else {
        frustumPlanes.push([0, 0, 1, 0]);
      }
    }

    return {
      cameraLocalPos: [camera.position.x, camera.position.y, camera.position.z * invZ],
      frustumPlanes,
      viewportHeightPx: this.viewportHeightPx,
      fovYRadians: THREE.MathUtils.degToRad(camera.fov),
      sseThresholdPx: DEFAULT_SSE_THRESHOLD_PX,
      maxPointBudget: this.pointBudget,
      enableFrustumCulling: true,
    };
  }

  private applyVisibleNodeSet(visibleIds: readonly number[]): void {
    const nextVisible = new Set<number>(visibleIds);
    this.activeVisibleNodeIds = nextVisible;

    // 1. 切换已缓存节点的显隐并刷新最近使用帧号
    let visPts = 0;
    for (const [nodeId, cached] of this.nodeCache.entries()) {
      const show = nextVisible.has(nodeId);
      cached.pointsObj.visible = show;
      if (show) {
        cached.lastUsedFrame = this.frameCounter;
        visPts += cached.pointCount;
      }
    }
    this.visiblePointCount = visPts;

    // 2. 重置待拉取队列，仅保留仍处于当前视锥内且尚未缓存/在途的节点
    this.pendingFetchQueue.length = 0;
    for (const nodeId of visibleIds) {
      if (!this.nodeCache.has(nodeId) && !this.inflightNodeIds.has(nodeId)) {
        this.pendingFetchQueue.push(nodeId);
      }
    }

    this.pumpFetchQueue();
    this.evictLruNodesIfNeeded();
  }

  private pumpFetchQueue(): void {
    if (this.disposed || !this.octreeBuilt) return;

    while (
      this.inflightNodeIds.size < MAX_CONCURRENT_NODE_FETCHES &&
      this.pendingFetchQueue.length > 0
    ) {
      const nodeId = this.pendingFetchQueue.shift();
      if (nodeId === undefined) break;
      if (this.nodeCache.has(nodeId) || this.inflightNodeIds.has(nodeId)) {
        continue;
      }
      if (!this.activeVisibleNodeIds.has(nodeId)) {
        continue;
      }

      const reqGen = this.generation;
      this.inflightNodeIds.add(nodeId);

      void this.bridge
        .fetchOctreeNodePacket(this.slot, nodeId)
        .then((packet) => {
          if (this.disposed || reqGen !== this.generation) return;
          this.mountDecodedOctreeNode(nodeId, packet);
        })
        .catch((err) => {
          if (!this.disposed && reqGen === this.generation) {
            frontendLogger.warn(
              'OCTREE',
              () => `拉取八叉树节点 #${nodeId} (槽位 ${this.slot}) 失败`,
              err
            );
          }
        })
        .finally(() => {
          this.inflightNodeIds.delete(nodeId);
          if (!this.disposed && reqGen === this.generation) {
            this.pumpFetchQueue();
          }
        });
    }
  }

  private mountDecodedOctreeNode(
    nodeId: number,
    packet: DecodedPointCloudPacket
  ): void {
    const vCount = packet.header.vertexCount;
    if (vCount === 0) return;

    // 从 16 字节紧排顶点流解包 XYZ 浮点坐标与 flags 标志位（[x,y,z, code_id|flags]）
    const positions = new Float32Array(vCount * 3);
    const flagsAttr = new Float32Array(vCount);
    const srcFloat = packet.floatView;
    const srcUint16 = packet.uint16View;

    for (let i = 0; i < vCount; ++i) {
      const fBase = i * 4;
      const pBase = i * 3;
      positions[pBase] = srcFloat[fBase];
      positions[pBase + 1] = srcFloat[fBase + 1];
      positions[pBase + 2] = srcFloat[fBase + 2];
      // 每个顶点 16 字节 = 8 个 uint16，索引 6 为 code_id，索引 7 为 flags
      flagsAttr[i] = srcUint16[i * 8 + 7];
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aFlags', new THREE.BufferAttribute(flagsAttr, 1));
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(
        packet.header.bboxMin[0],
        packet.header.bboxMin[1],
        packet.header.bboxMin[2]
      ),
      new THREE.Vector3(
        packet.header.bboxMax[0],
        packet.header.bboxMax[1],
        packet.header.bboxMax[2]
      )
    );
    geometry.boundingSphere = new THREE.Sphere();
    geometry.boundingBox.getBoundingSphere(geometry.boundingSphere);

    const pointsObj = new THREE.Points(geometry, this.material);
    pointsObj.frustumCulled = false; // 视锥裁剪已由 C++20 精确完成，避免 Three.js 重复粗检
    const isNowVisible = this.activeVisibleNodeIds.has(nodeId);
    pointsObj.visible = isNowVisible;

    const existing = this.nodeCache.get(nodeId);
    if (existing) {
      this.rootGroup.remove(existing.pointsObj);
      existing.pointsObj.geometry.dispose();
    }

    this.rootGroup.add(pointsObj);
    this.nodeCache.set(nodeId, {
      nodeId,
      pointsObj,
      pointCount: vCount,
      lastUsedFrame: this.frameCounter,
    });

    if (isNowVisible) {
      this.recomputeVisiblePointCount();
    }
    this.evictLruNodesIfNeeded();
  }

  private recomputeVisiblePointCount(): void {
    let total = 0;
    for (const entry of this.nodeCache.values()) {
      if (entry.pointsObj.visible) {
        total += entry.pointCount;
      }
    }
    this.visiblePointCount = total;
  }

  private evictLruNodesIfNeeded(): void {
    if (this.nodeCache.size <= MAX_CACHED_OCTREE_NODES) return;

    const candidates: CachedOctreeNode[] = [];
    for (const entry of this.nodeCache.values()) {
      if (!entry.pointsObj.visible) {
        candidates.push(entry);
      }
    }
    if (candidates.length === 0) return;

    candidates.sort((a, b) => a.lastUsedFrame - b.lastUsedFrame);
    const toRemove = Math.min(candidates.length, this.nodeCache.size - MAX_CACHED_OCTREE_NODES);
    for (let i = 0; i < toRemove; ++i) {
      const victim = candidates[i];
      this.rootGroup.remove(victim.pointsObj);
      victim.pointsObj.geometry.dispose();
      this.nodeCache.delete(victim.nodeId);
    }
  }
}

