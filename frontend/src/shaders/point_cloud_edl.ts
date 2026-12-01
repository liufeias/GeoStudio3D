/**
 * @file point_cloud_edl.ts
 * @brief 亿级测绘点云 GPU 着色器与 Eye-Dome Lighting (EDL) 屏幕空间轮廓增强后处理着色器 (v3.2.1)
 *
 * 企业级三维测绘视觉设计规范：
 *   1. 【点云高程分层与多期主题混色着色器 (`createPointCloudMaterial`)】：
 *      - 直接基于未夸张的真实局部高程 `position.z` 计算五段式工程高程色带（深蓝 → 翠绿 → 金黄 → 暖橙 → 浅白），
 *        高程夸张统一由场景根节点 `pointWorldGroup.scale.z` 驱动，彻底避免双重缩放错位；
 *      - 支持通过 `uTintMix`（0.0 ~ 1.0）与 `uTintColor` 在“高程分层设色”与“多期主题单色区分”间平滑切换；
 *      - 针对携带特征点标志位 (`aFlags` 的 Bit 1) 的测点自动微幅放大并提亮，便于质检坎线、陡坎与特征测点；
 *      - 片元阶段裁切圆形柔边点精灵，消除传统方形点云锯齿感。
 *   2. 【Eye-Dome Lighting 屏幕空间深度阴影增强 (`createEdlPostProcessMaterial`)】：
 *      - 在 8 邻域采样离屏深度缓冲并反算线性视距，依据对数深度差实时增强地表微地形（坎坡、沟谷、阶梯）
 *        的立体层次感，即使原始 `.dat` 点云不含 RGB 与法向量，也能呈现接近激光雷达实景的清晰度；
 *      - 对空背景像素 (`depth >= 0.99995`) 执行 `discard`，并关闭深度写入，确保后续 `meshOverlayScene`
 *        中的三角网曲面、等高线、热力图与 CAD 矢量无任何深度平面遮挡异常。
 */

import * as THREE from 'three';

export interface PointCloudMaterialOptions {
  minZ?: number;
  maxZ?: number;
  pointSize?: number;
  viewportHeight?: number;
  zExaggeration?: number;
  tintColor?: THREE.Color;
  tintMix?: number;
}

/**
 * 创建亿级测绘点云 WebGL2 ShaderMaterial
 */
export function createPointCloudMaterial(
  options: PointCloudMaterialOptions = {}
): THREE.ShaderMaterial {
  const minZ = typeof options.minZ === 'number' && Number.isFinite(options.minZ) ? options.minZ : -20.0;
  const maxZ = typeof options.maxZ === 'number' && Number.isFinite(options.maxZ) ? options.maxZ : 120.0;
  const pointSize =
    typeof options.pointSize === 'number' && Number.isFinite(options.pointSize)
      ? Math.max(1.0, options.pointSize)
      : 2.4;
  const viewportHeight =
    typeof options.viewportHeight === 'number' && Number.isFinite(options.viewportHeight)
      ? Math.max(1.0, options.viewportHeight)
      : 900.0;
  const zExaggeration =
    typeof options.zExaggeration === 'number' && Number.isFinite(options.zExaggeration)
      ? Math.max(0.5, options.zExaggeration)
      : 1.0;
  const tintColor = options.tintColor ? options.tintColor.clone() : new THREE.Color(0x22c55e);
  const tintMix =
    typeof options.tintMix === 'number' && Number.isFinite(options.tintMix)
      ? Math.max(0.0, Math.min(1.0, options.tintMix))
      : 0.0;

  return new THREE.ShaderMaterial({
    uniforms: {
      uMinZ: { value: minZ },
      uMaxZ: { value: maxZ },
      uPointSize: { value: pointSize },
      uViewportHeight: { value: viewportHeight },
      uZExaggeration: { value: zExaggeration },
      uTintColor: { value: tintColor },
      uTintMix: { value: tintMix },
    },
    vertexShader: `
      attribute float aFlags;

      uniform float uMinZ;
      uniform float uMaxZ;
      uniform float uPointSize;
      uniform float uViewportHeight;
      uniform float uZExaggeration;
      uniform vec3 uTintColor;
      uniform float uTintMix;

      varying vec3 vColor;
      varying float vIsFeature;

      vec3 evaluateHypsometricColor(float t) {
        vec3 c0 = vec3(0.11, 0.34, 0.72); // 低洼深蓝
        vec3 c1 = vec3(0.14, 0.70, 0.56); // 缓坡青绿
        vec3 c2 = vec3(0.84, 0.86, 0.30); // 中高暖黄
        vec3 c3 = vec3(0.90, 0.48, 0.18); // 高地橘橙
        vec3 c4 = vec3(0.94, 0.96, 0.98); // 山脊浅白

        if (t < 0.25) return mix(c0, c1, t * 4.0);
        if (t < 0.50) return mix(c1, c2, (t - 0.25) * 4.0);
        if (t < 0.75) return mix(c2, c3, (t - 0.50) * 4.0);
        return mix(c3, c4, (t - 0.75) * 4.0);
      }

      void main() {
        float span = max(0.5, uMaxZ - uMinZ);
        float normZ = clamp((position.z - uMinZ) / span, 0.0, 1.0);
        vec3 elevCol = evaluateHypsometricColor(normZ);

        // 特征点标志位检测（SurveyPoint::kFlagFeature = 1 << 1 = 2）
        float isFeat = step(1.5, mod(aFlags, 4.0));
        vIsFeature = isFeat;

        // 按多期混色权重在“高程设色”与“期数主题色”间混合，特征点适度提亮
        vec3 baseCol = mix(elevCol, uTintColor, clamp(uTintMix, 0.0, 1.0));
        vColor = mix(baseCol, min(baseCol * 1.25 + vec3(0.12), vec3(1.0)), isFeat * 0.65);

        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;

        // 结合视口高度、相机距离与轻微透视缩放自适应控制像素点径，避免远景噪点或近景过巨
        float dist = max(1.0, -mvPosition.z);
        float dprScale = clamp(uViewportHeight / 900.0, 0.75, 2.0);
        float zBoost = 1.0 + clamp((uZExaggeration - 1.0) * 0.04, 0.0, 0.25);
        float perspSize = uPointSize * dprScale * zBoost * clamp(240.0 / dist, 0.75, 2.35);
        gl_PointSize = clamp(perspSize + isFeat * 1.1, 1.4, 9.0);
      }
    `,
    fragmentShader: `
      precision highp float;

      varying vec3 vColor;
      varying float vIsFeature;

      void main() {
        vec2 centered = gl_PointCoord - vec2(0.5);
        float r2 = dot(centered, centered);
        if (r2 > 0.25) {
          discard;
        }
        // 轻微径向微暗化增强单点立体感，特征点保持高亮锐利
        float edgeShade = mix(1.0 - r2 * 0.65, 1.0, vIsFeature * 0.6);
        gl_FragColor = vec4(vColor * edgeShade, 1.0);
      }
    `,
    transparent: false,
    depthTest: true,
    depthWrite: true,
  });
}

/**
 * 创建全屏 Eye-Dome Lighting (EDL) 屏幕空间深度阴影后处理材质
 */
export function createEdlPostProcessMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      tColor: { value: null },
      tDepth: { value: null },
      uResolution: { value: new THREE.Vector2(1280, 720) },
      uCameraNear: { value: 0.5 },
      uCameraFar: { value: 50000.0 },
      uEnableEdl: { value: 1 },
      uEdlStrength: { value: 1.45 },
      uEdlRadius: { value: 1.35 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      precision highp float;

      uniform sampler2D tColor;
      uniform sampler2D tDepth;
      uniform vec2 uResolution;
      uniform float uCameraNear;
      uniform float uCameraFar;
      uniform int uEnableEdl;
      uniform float uEdlStrength;
      uniform float uEdlRadius;

      varying vec2 vUv;

      float linearizeDepth(float d) {
        float zNdc = d * 2.0 - 1.0;
        float denom = max(1e-5, uCameraFar + uCameraNear - zNdc * (uCameraFar - uCameraNear));
        return (2.0 * uCameraNear * uCameraFar) / denom;
      }

      void main() {
        float centerDepth = texture2D(tDepth, vUv).r;
        // 丢弃无点云覆盖的远裁剪面背景像素，保证主场景底色与后续曲面完整呈现
        if (centerDepth >= 0.99995) {
          discard;
        }

        vec4 baseColor = texture2D(tColor, vUv);
        if (uEnableEdl == 0) {
          gl_FragColor = baseColor;
          return;
        }

        float centerLin = max(1e-4, linearizeDepth(centerDepth));
        float centerLog = log2(centerLin);
        vec2 texel = uEdlRadius / max(vec2(1.0), uResolution);

        // 8 方向圆周采样计算邻域平均正深度差响应
        float response = 0.0;
        float validSamples = 0.0;

        vec2 offsets[8];
        offsets[0] = vec2( 1.0,  0.0);
        offsets[1] = vec2(-1.0,  0.0);
        offsets[2] = vec2( 0.0,  1.0);
        offsets[3] = vec2( 0.0, -1.0);
        offsets[4] = vec2( 0.7071,  0.7071);
        offsets[5] = vec2(-0.7071,  0.7071);
        offsets[6] = vec2( 0.7071, -0.7071);
        offsets[7] = vec2(-0.7071, -0.7071);

        for (int i = 0; i < 8; ++i) {
          vec2 sampleUv = clamp(vUv + offsets[i] * texel, vec2(0.001), vec2(0.999));
          float nDepth = texture2D(tDepth, sampleUv).r;
          if (nDepth < 0.99995) {
            float nLin = max(1e-4, linearizeDepth(nDepth));
            float nLog = log2(nLin);
            response += max(0.0, centerLog - nLog);
            validSamples += 1.0;
          }
        }

        float avgResp = (validSamples > 0.0) ? (response / validSamples) : 0.0;
        float shade = exp(-avgResp * 32.0 * uEdlStrength);
        shade = clamp(shade, 0.28, 1.0);

        gl_FragColor = vec4(baseColor.rgb * shade, 1.0);
      }
    `,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
}

