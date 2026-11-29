/**
 * @file tin_tile_manager.ts
 * @brief 空间分块三角网 (TIN) 脏瓦片增量 GPU 同步管理器与独立可视化通道控制器
 *
 * 企业级可视化与性能特性：
 *   1. 【三维实体表面 / 真实拓扑格网线 / 等高线三路完全解耦控制】：
 *      - `setSurfaceVisible(bool)`：控制三维实心三角面显隐；
 *      - `setContoursVisible(bool)`：控制等高线显隐（关闭实心面时自动触发纯等高线透空渲染）；
 *      - `setWireframeVisible(bool)`：控制无重复 Delaunay 真实拓扑边线显隐；
 *      - `set3DShadingEnabled(bool)`：控制三维地形浮雕光照开关。
 *   2. 【线框亮度自适应增强】：
 *      - 当“三维实体表面”开启时，格网线自动采用清晰深炭色叠加在彩色地形之上；
 *      - 当“三维实体表面”关闭（纯三角网骨架或等高线模式）时，格网线自动切换为明亮高对比的期数主题色
 *        （默认提亮 45% + 高不透明度 0.88），在暗色三维视口下清晰锐利，彻底解决此前几乎看不清的问题。
 *   3. 【高速 O(T) 无重复真实拓扑边提取 + 零拷贝共享顶点 VBO】：
 *      - 从每个三角形 `(i0, i1, i2)` 提取无向去重边缓冲供 `THREE.LineSegments` 绘制，
 *        与实体几何体共享同一底层 `InterleavedBuffer`，省显存且拓扑 100% 准确。
 */

import * as THREE from 'three';
import { IGeoKernelBridge, frontendLogger } from '../bridge/kernel_bridge';
import {
  DecodedTinMeshPacket,
  GPU_MESH_VERTEX_STRIDE,
  SlotId,
} from '../types/geo_protocol';
import { TinRenderMode } from '../shaders/terrain_tin_shader';

interface CachedTinTileGpu {
  tileIndex: number;
  revision: number;
  triangleCount: number;
  meshObj: THREE.Mesh;
  wireObj: THREE.LineSegments;
  meshGeometry: THREE.BufferGeometry;
  wireGeometry: THREE.BufferGeometry;
  boundingBox: THREE.Box3;
}

/**
 * 从三角形列表索引缓冲提取去重后的真实三角形边索引缓冲（供 GL_LINES 绘制）
 */
function buildDeduplicatedWireframeIndices(
  triIndices: Uint32Array,
  vertexCount: number
): Uint32Array {
  const triCount = Math.floor(triIndices.length / 3);
  if (triCount <= 0 || vertexCount <= 0) {
    return new Uint32Array(0);
  }

  const rawEdges = new Uint32Array(triCount * 6);
  const visitedEdges = new Set<number>();
  const keyStride = 67108864; // 2^26，满足单瓦片 6700 万顶点内无冲突精确编码
  let writeOffset = 0;

  const tryEmitEdge = (u: number, v: number): void => {
    if (u === v || u >= vertexCount || v >= vertexCount) {
      return;
    }
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const edgeKey = a * keyStride + b;
    if (!visitedEdges.has(edgeKey)) {
      visitedEdges.add(edgeKey);
      rawEdges[writeOffset++] = a;
      rawEdges[writeOffset++] = b;
    }
  };

  for (let t = 0; t < triCount; ++t) {
    const base = t * 3;
    const i0 = triIndices[base];
    const i1 = triIndices[base + 1];
    const i2 = triIndices[base + 2];
    tryEmitEdge(i0, i1);
    tryEmitEdge(i1, i2);
    tryEmitEdge(i2, i0);
  }

  return rawEdges.subarray(0, writeOffset);
}

export class TinTileManager {
  private readonly bridge: IGeoKernelBridge;
  private readonly slot: SlotId;
  private readonly parentContainer: THREE.Object3D;
  private readonly group: THREE.Group;
  private readonly material: THREE.ShaderMaterial;
  private readonly wireMaterial: THREE.LineBasicMaterial;
  private readonly tiles = new Map<number, CachedTinTileGpu>();

  private readonly periodThemeColor: THREE.Color;
  private readonly surfaceOverlayWireColor: THREE.Color;

  private isLayerEnabled = true;
  private showSurface = true;
  private showContours = true;
  private showWireframe = false;
  private totalTriangles = 0;
  private zBias = 0.0;
  private disposed = false;

  constructor(
    bridge: IGeoKernelBridge,
    slot: SlotId,
    parentContainer: THREE.Object3D,
    material: THREE.ShaderMaterial,
    themeColorHex: string | number = '#38bdf8',
    initialZBias = 0.0
  ) {
    this.bridge = bridge;
    this.slot = slot;
    this.parentContainer = parentContainer;
    this.material = material;
    this.zBias = initialZBias;

    this.periodThemeColor = new THREE.Color(themeColorHex);
    this.surfaceOverlayWireColor = new THREE.Color(0x0c1722);

    this.showSurface = (this.material.uniforms.uShowSurface?.value ?? 1) === 1;
    this.showContours = (this.material.uniforms.uShowContours?.value ?? 1) === 1;

    this.wireMaterial = new THREE.LineBasicMaterial({
      color: this.surfaceOverlayWireColor.clone(),
      transparent: true,
      opacity: 0.52,
      depthTest: true,
      depthWrite: false,
    });
    this.refreshWireframeStyle();

    this.group = new THREE.Group();
    this.group.name = `TinSurface_Slot_${slot}`;
    this.parentContainer.add(this.group);

    frontendLogger.debug('TIN_GPU', () => `初始化三角网瓦片渲染管理器 (槽位 ${slot})`);
  }

  getSlot(): SlotId {
    return this.slot;
  }

  /**
   * 整层显隐开关（对应左侧多期卡片上的“三角网”勾选框）
   */
  setVisible(visible: boolean): void {
    this.isLayerEnabled = visible;
    this.group.visible = visible;
  }

  isLayerVisible(): boolean {
    return this.isLayerEnabled;
  }

  /**
   * 独立控制三维实体三角面是否显示
   */
  setSurfaceVisible(show: boolean): void {
    this.showSurface = show;
    if (this.material.uniforms.uShowSurface) {
      this.material.uniforms.uShowSurface.value = show ? 1 : 0;
    }
    this.syncTileSubVisibility();
    this.refreshWireframeStyle();
  }

  /**
   * 独立控制等高线是否显示（关闭实体面时自动透空仅绘等高线）
   */
  setContoursVisible(show: boolean): void {
    this.showContours = show;
    if (this.material.uniforms.uShowContours) {
      this.material.uniforms.uShowContours.value = show ? 1 : 0;
    }
    this.syncTileSubVisibility();
  }

  /**
   * 设置等高线计曲线间距（米）与首曲线倍距
   */
  setContourInterval(intervalM: number, majorEvery = 5.0): void {
    const safeInt = Math.max(0.05, intervalM);
    if (this.material.uniforms.uContourInterval) {
      this.material.uniforms.uContourInterval.value = safeInt;
    }
    if (this.material.uniforms.uMajorContourEvery) {
      this.material.uniforms.uMajorContourEvery.value = Math.max(1.0, majorEvery);
    }
  }

  /**
   * 独立控制三角网真实拓扑格网线是否显示
   */
  setWireframeVisible(show: boolean): void {
    this.showWireframe = show;
    this.syncTileSubVisibility();
  }

  /**
   * 独立控制三维地形立体浮雕光照 (Hillshade) 是否开启
   */
  set3DShadingEnabled(enabled: boolean): void {
    if (this.material.uniforms.uEnable3DShading) {
      this.material.uniforms.uEnable3DShading.value = enabled ? 1 : 0;
    }
  }

  /**
   * 同步当前三维高程夸张倍率至光照法线着色器
   */
  setZExaggeration(factor: number): void {
    if (this.material.uniforms.uZExaggeration) {
      this.material.uniforms.uZExaggeration.value = Math.max(0.1, factor);
    }
  }

  /**
   * 同步工程主 RTC 原点高程 Z，使等高线严格对齐真实大地整米高程
   */
  setRtcOriginZ(rtcZ: number): void {
    if (this.material.uniforms.uRtcZ) {
      this.material.uniforms.uRtcZ.value = rtcZ;
    }
  }

  setRenderMode(mode: TinRenderMode): void {
    if (this.material.uniforms.uRenderMode) {
      this.material.uniforms.uRenderMode.value = mode;
    }
  }

  setTintColor(colorHex: string | number): void {
    this.periodThemeColor.set(colorHex);
    if (this.material.uniforms.uTintColor) {
      (this.material.uniforms.uTintColor.value as THREE.Color).set(colorHex);
    }
    this.refreshWireframeStyle();
  }

  setOpacity(opacity: number): void {
    const clamped = Math.max(0.1, Math.min(1.0, opacity));
    const isTranslucent = clamped < 0.999;
    if (this.material.uniforms.uOpacity) {
      this.material.uniforms.uOpacity.value = clamped;
    }
    if (this.material.transparent !== isTranslucent) {
      this.material.transparent = isTranslucent;
      // 始终保持 depthWrite=true，确保山脊与基坑前后遮挡正确不穿模
      this.material.depthWrite = true;
      this.material.needsUpdate = true;
    }
  }

  setZBias(bias: number): void {
    this.zBias = bias;
    for (const entry of this.tiles.values()) {
      entry.meshObj.position.z = bias;
      entry.wireObj.position.z = bias;
    }
  }

  updateElevationRange(minZ: number, maxZ: number): void {
    if (this.material.uniforms.uMinZ) {
      this.material.uniforms.uMinZ.value = minZ;
    }
    if (this.material.uniforms.uMaxZ) {
      this.material.uniforms.uMaxZ.value = maxZ;
    }
  }

  getTotalTriangleCount(): number {
    return this.isLayerEnabled ? this.totalTriangles : 0;
  }

  getLoadedTileCount(): number {
    return this.tiles.size;
  }

  /**
   * 当三维实体表面开启时，采用清晰深色叠加格网；
   * 当三维实体表面关闭（纯三角网线框模式）时，自动提亮为主题高亮青/彩线，彻底解决暗背景看不清问题。
   */
  private refreshWireframeStyle(): void {
    if (this.showSurface) {
      this.wireMaterial.color.copy(this.surfaceOverlayWireColor);
      this.wireMaterial.opacity = 0.56;
    } else {
      const brightWire = this.periodThemeColor.clone().lerp(new THREE.Color(0xffffff), 0.35);
      this.wireMaterial.color.copy(brightWire);
      this.wireMaterial.opacity = 0.88;
    }
    this.wireMaterial.needsUpdate = true;
  }

  private syncTileSubVisibility(): void {
    const needMeshPass = this.showSurface || this.showContours;
    for (const entry of this.tiles.values()) {
      entry.meshObj.visible = needMeshPass;
      entry.wireObj.visible = this.showWireframe;
    }
  }

  clearAll(): void {
    for (const entry of this.tiles.values()) {
      this.group.remove(entry.meshObj);
      this.group.remove(entry.wireObj);
      entry.meshGeometry.dispose();
      entry.wireGeometry.dispose();
    }
    this.tiles.clear();
    this.totalTriangles = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearAll();
    this.parentContainer.remove(this.group);
    this.material.dispose();
    this.wireMaterial.dispose();
  }

  async syncDirtyTiles(): Promise<number> {
    if (this.disposed) return 0;
    const startMs = frontendLogger.isEnabled() ? performance.now() : 0;

    try {
      const dirtyIndices = await this.bridge.getDirtyTinTiles(this.slot);
      if (this.disposed) return 0;
      if (dirtyIndices.length === 0) {
        return 0;
      }

      const batchSize = 16;
      for (let i = 0; i < dirtyIndices.length; i += batchSize) {
        if (this.disposed) return 0;
        const batch = dirtyIndices.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (tileIdx) => {
            const pkt = await this.bridge.fetchTinTilePacket(this.slot, tileIdx, true);
            if (!this.disposed) {
              this.uploadOrReplaceTile(tileIdx, pkt);
            }
          })
        );
      }

      this.recomputeTotalTriangles();
      if (frontendLogger.isEnabled()) {
        const costMs = (performance.now() - startMs).toFixed(2);
        frontendLogger.info(
          'TIN_GPU',
          () =>
            `槽位 ${this.slot} 脏瓦片同步完成: 更新 ${dirtyIndices.length} 个瓦片, 总三角形 ${this.totalTriangles}, 耗时 ${costMs} ms`
        );
      }
      return dirtyIndices.length;
    } catch (err) {
      frontendLogger.error('TIN_GPU', () => `同步槽位 ${this.slot} 脏瓦片异常`, err);
      throw err;
    }
  }

  private uploadOrReplaceTile(tileIndex: number, pkt: DecodedTinMeshPacket): void {
    const existing = this.tiles.get(tileIndex);
    if (existing) {
      this.group.remove(existing.meshObj);
      this.group.remove(existing.wireObj);
      existing.meshGeometry.dispose();
      existing.wireGeometry.dispose();
      this.tiles.delete(tileIndex);
    }

    if (pkt.header.vertexCount === 0 || pkt.header.indexCount < 3) {
      return;
    }

    // 同步当前瓦片包头携带的大地参考高程 RTC_Z，使等高线对齐真实大地整米数
    this.setRtcOriginZ(pkt.header.rtcOrigin[2]);

    const floatInterleaved = new THREE.InterleavedBuffer(
      pkt.vertexFloatView,
      GPU_MESH_VERTEX_STRIDE / 4
    );
    const attrUint16Interleaved = new THREE.InterleavedBuffer(
      pkt.vertexUint16View,
      GPU_MESH_VERTEX_STRIDE / 2
    );

    const posAttr = new THREE.InterleavedBufferAttribute(floatInterleaved, 3, 0, false);
    const normalAttr = new THREE.InterleavedBufferAttribute(floatInterleaved, 3, 3, false);
    const attrPair = new THREE.InterleavedBufferAttribute(attrUint16Interleaved, 2, 12, false);

    const bbox = new THREE.Box3(
      new THREE.Vector3(...pkt.header.bboxMin),
      new THREE.Vector3(...pkt.header.bboxMax)
    );
    const bsphere = new THREE.Sphere();
    bbox.getBoundingSphere(bsphere);

    // 1. 实体与等高线主渲染通道
    const meshGeometry = new THREE.BufferGeometry();
    meshGeometry.setAttribute('position', posAttr);
    meshGeometry.setAttribute('normal', normalAttr);
    meshGeometry.setAttribute('aAttrPair', attrPair);
    meshGeometry.setIndex(new THREE.BufferAttribute(pkt.indices, 1));
    meshGeometry.boundingBox = bbox.clone();
    meshGeometry.boundingSphere = bsphere.clone();

    const meshObj = new THREE.Mesh(meshGeometry, this.material);
    meshObj.frustumCulled = true;
    meshObj.visible = this.showSurface || this.showContours;
    meshObj.position.z = this.zBias;
    meshObj.renderOrder = 1;

    // 2. 无重复真实三角网拓扑格网线通道（零拷贝共享 posAttr 顶点）
    const wireEdgeIndices = buildDeduplicatedWireframeIndices(
      pkt.indices,
      pkt.header.vertexCount
    );
    const wireGeometry = new THREE.BufferGeometry();
    wireGeometry.setAttribute('position', posAttr);
    wireGeometry.setIndex(new THREE.BufferAttribute(wireEdgeIndices, 1));
    wireGeometry.boundingBox = bbox.clone();
    wireGeometry.boundingSphere = bsphere.clone();

    const wireObj = new THREE.LineSegments(wireGeometry, this.wireMaterial);
    wireObj.frustumCulled = true;
    wireObj.visible = this.showWireframe;
    wireObj.position.z = this.zBias;
    wireObj.renderOrder = 2;

    this.group.add(meshObj);
    this.group.add(wireObj);

    const triCount = Math.floor(pkt.header.indexCount / 3);
    this.tiles.set(tileIndex, {
      tileIndex,
      revision: pkt.header.revision,
      triangleCount: triCount,
      meshObj,
      wireObj,
      meshGeometry,
      wireGeometry,
      boundingBox: bbox,
    });
  }

  private recomputeTotalTriangles(): void {
    let sum = 0;
    for (const entry of this.tiles.values()) {
      sum += entry.triangleCount;
    }
    this.totalTriangles = sum;
  }
}

