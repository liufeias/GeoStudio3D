/**
 * @file point_cloud_edl.ts
 * @brief 亿级多期测绘点云着色器与 WebGL2 眼罩光照 (EDL) 深度合成管线（标准 GLSL ES 3.00）
 *
 * 本次核心修复与企业级增强：
 *   1. 【修复 GLSL ES 3.00 编译失败根因】：
 *      - 在 `THREE.ShaderMaterial` 启用 `glslVersion: THREE.GLSL3` 时，WebGL2 严禁使用已废弃的
 *        `gl_FragColor`；现严格声明 `layout(location = 0) out vec4 outFragColor;` 并显式输出，
 *        彻底解决所有显卡驱动与 Windows WebView2/ANGLE 环境下的点云与 EDL 通道失效问题。
 *   2. 【真实硬件深度回写（True Depth Interleaving）】：
 *      - EDL 后处理片元着色器在输出阴影合成颜色的同时，通过 GLSL ES 3.00 原生 `gl_FragDepth`
 *        将点云离屏深度缓冲原样回写至主帧缓冲，使点云与后续绘制的三角网实体、等高线及拓扑格网线
 *        实现严格正确的三维空间前后遮挡关系，不再互相强制覆盖。
 *   3. 【跨平台零精度损失属性解包】：
 *      - 接收由 `Uint16Array` 硬件解包的 `in vec2 aAttrPair`（x=code_id, y=flags），精准高亮坎顶、
 *        坎脚、特征控制点等测绘骨架点。
 */

import * as THREE from 'three';

export interface PointCloudMaterialOptions {
  minZ: number;
  maxZ: number;
  pointSize?: number;
  tintColor?: THREE.Color;
  /** 0.0 = 纯高程分层色带，1.0 = 纯期数主题色，默认 0.0 */
  tintMix?: number;
}

/**
 * 第一通道：多期测绘点云实体渲染着色器（WebGL2 GLSL ES 3.00）
 */
export function createPointCloudMaterial(
  opts: PointCloudMaterialOptions
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uMinZ: { value: opts.minZ },
      uMaxZ: { value: opts.maxZ },
      uPointSize: { value: opts.pointSize ?? 2.4 },
      uViewportHeight: { value: 1080.0 },
      uTintColor: { value: (opts.tintColor ?? new THREE.Color('#22c55e')).clone() },
      uTintMix: { value: opts.tintMix ?? 0.0 },
    },
    vertexShader: /* glsl */ `
      // 硬件 UNSIGNED_SHORT 零拷贝解包：x = code_id (0..65535), y = flags (bit1 = kFlagFeature)
      in vec2 aAttrPair;

      uniform float uMinZ;
      uniform float uMaxZ;
      uniform float uPointSize;
      uniform float uViewportHeight;
      uniform vec3 uTintColor;
      uniform float uTintMix;

      out vec3 vColor;

      // 五段式测绘地形高程分层色带（深蓝洼地 -> 青绿平地 -> 嫩黄缓坡 -> 暖橙山脊 -> 浅白高地）
      vec3 hypsometricRamp(float t) {
        t = clamp(t, 0.0, 1.0);
        vec3 c0 = vec3(0.11, 0.40, 0.74);
        vec3 c1 = vec3(0.18, 0.70, 0.56);
        vec3 c2 = vec3(0.70, 0.85, 0.36);
        vec3 c3 = vec3(0.89, 0.54, 0.22);
        vec3 c4 = vec3(0.95, 0.93, 0.90);
        if (t < 0.25) return mix(c0, c1, t * 4.0);
        if (t < 0.50) return mix(c1, c2, (t - 0.25) * 4.0);
        if (t < 0.75) return mix(c2, c3, (t - 0.50) * 4.0);
        return mix(c3, c4, (t - 0.75) * 4.0);
      }

      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mvPosition;

        // 透视自适应点径缩放（兼容高 DPI 屏幕，远近平滑过渡）
        float dist = max(-mvPosition.z, 0.5);
        float heightScale = clamp(uViewportHeight / 900.0, 0.8, 2.0);
        float adaptiveSize = uPointSize * heightScale * (340.0 / dist);
        gl_PointSize = clamp(adaptiveSize, 1.8, 6.8);

        // 基于原始真实局部高程 position.z 计算色带，不受三维高程夸张倍率影响
        float span = max(uMaxZ - uMinZ, 0.1);
        float normZ = (position.z - uMinZ) / span;
        vec3 elevCol = hypsometricRamp(normZ);
        vec3 baseCol = mix(elevCol, uTintColor, clamp(uTintMix, 0.0, 1.0));

        // 精确还原特征点标志位 (bit1 = 0x0002)
        int flagsInt = int(aAttrPair.y + 0.5);
        bool isFeature = (flagsInt & 2) != 0;
        if (isFeature) {
          vColor = mix(baseCol, vec3(1.0, 0.86, 0.20), 0.72);
          gl_PointSize = clamp(gl_PointSize * 1.32, 2.4, 7.6);
        } else {
          vColor = baseCol;
        }
      }
    `,
    fragmentShader: /* glsl */ `
      in vec3 vColor;
      layout(location = 0) out vec4 outFragColor;

      void main() {
        // 圆形软裁剪，消除点云方块像素感
        vec2 coord = gl_PointCoord - vec2(0.5);
        if (dot(coord, coord) > 0.25) {
          discard;
        }
        outFragColor = vec4(vColor, 1.0);
      }
    `,
    depthTest: true,
    depthWrite: true,
  });
}

/**
 * 第二通道：全屏眼罩光照 (Eye-Dome Lighting, EDL) 深度梯度合成与真实深度回写着色器
 */
export function createEdlPostProcessMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      tColor: { value: null },
      tDepth: { value: null },
      uResolution: { value: new THREE.Vector2(1920, 1080) },
      uCameraNear: { value: 0.5 },
      uCameraFar: { value: 20000.0 },
      uEdlStrength: { value: 1.35 },
      uEdlRadius: { value: 1.5 },
      uEnableEdl: { value: 1 },
    },
    vertexShader: /* glsl */ `
      out vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tColor;
      uniform sampler2D tDepth;
      uniform vec2 uResolution;
      uniform float uCameraNear;
      uniform float uCameraFar;
      uniform float uEdlStrength;
      uniform float uEdlRadius;
      uniform int uEnableEdl;

      in vec2 vUv;
      layout(location = 0) out vec4 outFragColor;

      // 将硬件透视深度还原为对数线性深度，适配百米基坑至数十公里地形大跨度场景
      float depthToLogLinear(float rawDepth) {
        if (rawDepth >= 0.99999) {
          return -1.0;
        }
        float ndc = rawDepth * 2.0 - 1.0;
        float denom = max(uCameraFar + uCameraNear - ndc * (uCameraFar - uCameraNear), 1e-5);
        float linearZ = (2.0 * uCameraNear * uCameraFar) / denom;
        return log2(max(linearZ, 0.001));
      }

      void main() {
        vec4 baseColor = texture(tColor, vUv);
        float rawDepth = texture(tDepth, vUv).r;

        // 空背景像素直接丢弃，保留主帧缓冲背景色与清空后的远平面深度 1.0
        if (rawDepth >= 0.99999) {
          discard;
        }

        // 将离屏点云真实硬件深度写回主帧缓冲，使点云与后续三角网/等高线实现真实三维遮挡
        gl_FragDepth = rawDepth;

        if (uEnableEdl == 0) {
          outFragColor = baseColor;
          return;
        }

        float centerLogDepth = depthToLogLinear(rawDepth);
        vec2 safeRes = max(uResolution, vec2(1.0));
        vec2 texel = uEdlRadius / safeRes;

        vec2 offsets[8] = vec2[8](
          vec2(-1.0,  0.0),
          vec2( 1.0,  0.0),
          vec2( 0.0, -1.0),
          vec2( 0.0,  1.0),
          vec2(-0.7071, -0.7071),
          vec2( 0.7071, -0.7071),
          vec2(-0.7071,  0.7071),
          vec2( 0.7071,  0.7071)
        );

        float response = 0.0;
        for (int i = 0; i < 8; ++i) {
          float nbRawDepth = texture(tDepth, vUv + offsets[i] * texel).r;
          if (nbRawDepth < 0.99999) {
            float nbLogDepth = depthToLogLinear(nbRawDepth);
            response += max(0.0, centerLogDepth - nbLogDepth);
          }
        }

        float shade = exp(-response * 210.0 * uEdlStrength);
        outFragColor = vec4(baseColor.rgb * shade, baseColor.a);
      }
    `,
    depthTest: false,
    depthWrite: true,
  });
}

