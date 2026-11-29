/**
 * @file terrain_tin_shader.ts
 * @brief 三角网 (TIN) 三维实体浮雕光照与独立等高线实时 WebGL2 着色器（标准 GLSL ES 3.00）
 *
 * 本次核心问题根治与功能升级：
 *   1. 【修复 GLSL ES 3.00 编译错误】：
 *      - 严格声明 `layout(location = 0) out vec4 outFragColor;` 替换原非法 `gl_FragColor`，
 *        瞬间恢复全部 4 种设色方案与三维实体地形的正常渲染与即时切换。
 *   2. 【彻底解耦“三维实体表面 / 等高线 / 三维立体光照 / 设色方案”】：
 *      - `uShowSurface` (0/1)：独立控制是否绘制三维实体三角面；
 *      - `uShowContours` (0/1)：独立控制是否绘制计曲线与首曲线等高线，可与任意设色方案叠加；
 *        当 `uShowSurface == 0` 且 `uShowContours == 1` 时，自动切换为**纯三维等高线透空渲染模式**
 *        （非等高线像素 `discard`），无需 CPU 追踪即可 60FPS 独立查看清晰锐利的三维等高线！
 *      - `uEnable3DShading` (0/1)：独立控制三维地形立体浮雕光照（开启=强立体浮雕效果；关闭=平面无影设色）；
 *      - `uRenderMode` (0/1/2/3)：
 *          * 0 = 高程分层设色（深蓝 -> 青绿 -> 嫩黄 -> 暖橙 -> 灰白，清晰展现高程起伏）
 *          * 1 = 地形坡度热力分析（0° 平地绿 -> 15° 缓坡黄 -> 30° 陡坡橙 -> >=50° 危岩深红）
 *          * 2 = 放坡工程分区设色（设计平台/马道天蓝、边坡斜面暖橙、原地面立体绿褐）
 *          * 3 = 多期主题单色实体光照（便于任意多期三角网同屏叠加透视对比）
 *   3. 【企业级三维立体感强化】：
 *      - 主方向太阳光 + 半球天光环境反射 + 柔和背阴补光 + 轻度地形轮廓高光 + 高程立体微调，
 *        并结合 `uZExaggeration` 动态修正视觉法线倾斜度，确保平缓场地也能呈现鲜明的三维山谷、
 *        边坡、马道与基坑立体层次；
 *      - `uRtcZ` 将等高线自动对齐到真实大地整数高程（如 H=100m, 105m, 110m）。
 */

import * as THREE from 'three';

export enum TinRenderMode {
  ElevationHypsometric = 0,
  SlopeGradient = 1,
  GradingRegionClass = 2,
  SolidShaded = 3,
}

export interface TinShaderOptions {
  minZ: number;
  maxZ: number;
  rtcZ?: number;
  renderMode?: TinRenderMode;
  tintColor?: THREE.Color;
  opacity?: number;
  isGradingSurface?: boolean;
  showSurface?: boolean;
  showContours?: boolean;
  enable3DShading?: boolean;
  contourInterval?: number;
  majorContourEvery?: number;
  zExaggeration?: number;
}

export function createTerrainTinMaterial(opts: TinShaderOptions): THREE.ShaderMaterial {
  const opacity = opts.opacity ?? 1.0;
  const isTranslucent = opacity < 0.999;

  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uMinZ: { value: opts.minZ },
      uMaxZ: { value: opts.maxZ },
      uRtcZ: { value: opts.rtcZ ?? 0.0 },
      uRenderMode: { value: opts.renderMode ?? TinRenderMode.ElevationHypsometric },
      uTintColor: { value: (opts.tintColor ?? new THREE.Color('#22c55e')).clone() },
      uOpacity: { value: opacity },
      uShowSurface: { value: (opts.showSurface ?? true) ? 1 : 0 },
      uShowContours: { value: (opts.showContours ?? true) ? 1 : 0 },
      uEnable3DShading: { value: (opts.enable3DShading ?? true) ? 1 : 0 },
      uContourInterval: { value: opts.contourInterval ?? 1.0 },
      uMajorContourEvery: { value: opts.majorContourEvery ?? 5.0 },
      uZExaggeration: { value: opts.zExaggeration ?? 1.0 },
      uIsGradingSurface: { value: opts.isGradingSurface ? 1 : 0 },
      // 主太阳斜射光（西北偏上 38° 俯角，最符合测绘地形晕渲阅读习惯）
      uSunDirection: { value: new THREE.Vector3(-0.52, 0.48, 0.70).normalize() },
      // 柔和反方向补光，防止背阴坡发黑丢失坡面细节
      uFillLightDirection: { value: new THREE.Vector3(0.58, -0.45, 0.45).normalize() },
    },
    vertexShader: /* glsl */ `
      // 硬件 UNSIGNED_SHORT 零拷贝解包：x = code_id (0..65535), y = flags
      in vec2 aAttrPair;

      out vec3 vWorldLocalPos;
      out vec3 vRenderWorldPos;
      out vec3 vSmoothNormal;
      flat out vec2 vAttrPair;

      void main() {
        // 保留未夸张的真实局部大地坐标，用于精确计算高程色带、等高线与真实物理坡度
        vWorldLocalPos = position;
        vSmoothNormal = normal;
        vAttrPair = aAttrPair;

        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vRenderWorldPos = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uMinZ;
      uniform float uMaxZ;
      uniform float uRtcZ;
      uniform int uRenderMode;
      uniform vec3 uTintColor;
      uniform float uOpacity;
      uniform int uShowSurface;
      uniform int uShowContours;
      uniform int uEnable3DShading;
      uniform float uContourInterval;
      uniform float uMajorContourEvery;
      uniform float uZExaggeration;
      uniform int uIsGradingSurface;
      uniform vec3 uSunDirection;
      uniform vec3 uFillLightDirection;

      in vec3 vWorldLocalPos;
      in vec3 vRenderWorldPos;
      in vec3 vSmoothNormal;
      flat in vec2 vAttrPair;

      layout(location = 0) out vec4 outFragColor;

      // 五段式工程高程分层色带（色彩饱满清晰，兼顾高低起伏辨识度）
      vec3 elevationPalette(float t) {
        t = clamp(t, 0.0, 1.0);
        vec3 c0 = vec3(0.13, 0.43, 0.72);
        vec3 c1 = vec3(0.20, 0.68, 0.50);
        vec3 c2 = vec3(0.75, 0.85, 0.38);
        vec3 c3 = vec3(0.88, 0.54, 0.24);
        vec3 c4 = vec3(0.93, 0.90, 0.86);
        if (t < 0.25) return mix(c0, c1, t * 4.0);
        if (t < 0.50) return mix(c1, c2, (t - 0.25) * 4.0);
        if (t < 0.75) return mix(c2, c3, (t - 0.50) * 4.0);
        return mix(c3, c4, (t - 0.75) * 4.0);
      }

      // 四段式工程地形坡度热力色带（0° 绿 -> 15° 黄 -> 30° 橙 -> >=50° 深红）
      vec3 slopePalette(float slopeDeg) {
        float t = clamp(slopeDeg / 50.0, 0.0, 1.0);
        vec3 s0 = vec3(0.15, 0.70, 0.40);
        vec3 s1 = vec3(0.94, 0.84, 0.20);
        vec3 s2 = vec3(0.94, 0.44, 0.14);
        vec3 s3 = vec3(0.78, 0.12, 0.16);
        if (t < 0.33) return mix(s0, s1, t * 3.0);
        if (t < 0.66) return mix(s1, s2, (t - 0.33) * 3.0);
        return mix(s2, s3, (t - 0.66) * 3.0);
      }

      // 计算屏幕空间抗锯齿计曲线 (minor) 与首曲线 (major) 权重 [0..1]
      vec2 computeContourWeights(float geodeticZ, float interval, float majorEvery) {
        float safeInt = max(interval, 0.05);
        float dz = max(fwidth(geodeticZ), 1e-5);

        // 计曲线（细等高线）
        float minorDist = abs(fract(geodeticZ / safeInt + 0.5) - 0.5) * safeInt;
        float minorLine = 1.0 - smoothstep(dz * 0.45, dz * 1.45, minorDist);

        // 首曲线（每 N 条加粗等高线）
        float majorStep = safeInt * max(majorEvery, 1.0);
        float majorDist = abs(fract(geodeticZ / majorStep + 0.5) - 0.5) * majorStep;
        float majorLine = 1.0 - smoothstep(dz * 0.85, dz * 2.35, majorDist);

        return vec2(minorLine, majorLine);
      }

      void main() {
        // 1. 计算真实大地高程与高程归一化值 [0..1]
        float geodeticZ = vWorldLocalPos.z + uRtcZ;
        float span = max(uMaxZ - uMinZ, 0.1);
        float normZ = clamp((vWorldLocalPos.z - uMinZ) / span, 0.0, 1.0);

        // 2. 计算抗锯齿等高线因子（独立于设色方案与三维实体表面）
        vec2 contourW = (uShowContours == 1)
          ? computeContourWeights(geodeticZ, uContourInterval, uMajorContourEvery)
          : vec2(0.0);

        // 3. 纯等高线透空模式：当用户关闭“三维实体表面”仅开启“等高线”时，丢弃非等高线像素
        if (uShowSurface == 0) {
          if (uShowContours == 0) {
            discard;
          }
          float lineStrength = max(contourW.x * 0.88, contourW.y);
          if (lineStrength < 0.12) {
            discard;
          }
          // 纯等高线模式下采用高对比亮青计曲线 + 亮金首曲线，叠加轻微高程色彩提示
          vec3 minorCol = mix(vec3(0.42, 0.84, 0.98), elevationPalette(normZ), 0.35);
          vec3 majorCol = vec3(1.0, 0.84, 0.28);
          vec3 lineCol = mix(minorCol, majorCol, smoothstep(0.15, 0.65, contourW.y));
          outFragColor = vec4(lineCol, clamp(lineStrength * uOpacity, 0.0, 1.0));
          return;
        }

        // 4. 计算未夸张真实物理面片法线（用于精确坡度分析与放坡分区判定）
        vec3 physDpdx = dFdx(vWorldLocalPos);
        vec3 physDpdy = dFdy(vWorldLocalPos);
        vec3 physCross = cross(physDpdx, physDpdy);
        float physLen = length(physCross);
        vec3 physFaceNormal = (physLen > 1e-8) ? (physCross / physLen) : vec3(0.0, 0.0, 1.0);
        if (physFaceNormal.z < 0.0) {
          physFaceNormal = -physFaceNormal;
        }
        float slopeDeg = degrees(acos(clamp(abs(physFaceNormal.z), 0.0, 1.0)));

        // 5. 计算三维视觉光照法线（基于夸张后的实际渲染几何，融合平滑法线与面片折线立体感）
        vec3 visDpdx = dFdx(vRenderWorldPos);
        vec3 visDpdy = dFdy(vRenderWorldPos);
        vec3 visCross = cross(visDpdx, visDpdy);
        float visLen = length(visCross);
        vec3 visFaceNormal = (visLen > 1e-8) ? (visCross / visLen) : vec3(0.0, 0.0, 1.0);
        if (visFaceNormal.z < 0.0) {
          visFaceNormal = -visFaceNormal;
        }

        // 将顶点平滑法线同步转换至当前高程夸张比例下的视觉法线空间
        vec3 scaledSmooth = vec3(
          vSmoothNormal.x * uZExaggeration,
          vSmoothNormal.y * uZExaggeration,
          vSmoothNormal.z
        );
        float smoothLen = length(scaledSmooth);
        vec3 visSmoothNormal = (smoothLen > 1e-5) ? (scaledSmooth / smoothLen) : visFaceNormal;
        if (visSmoothNormal.z < 0.0) {
          visSmoothNormal = -visSmoothNormal;
        }

        // 融合 65% 平滑法线 + 35% 精确面片法线，确保山脊/坎线/三角面三维转折清晰锐利
        vec3 n = normalize(mix(visSmoothNormal, visFaceNormal, 0.35));
        if (!gl_FrontFacing) {
          n = -n;
        }

        // 6. 按所选设色方案计算基础反照率 (Albedo)
        int codeId = int(vAttrPair.x + 0.5);
        vec3 albedo = uTintColor;

        if (uRenderMode == 0) {
          // 方案 0：高程分层设色
          albedo = elevationPalette(normZ);
        } else if (uRenderMode == 1) {
          // 方案 1：真实物理坡度热力分析
          albedo = slopePalette(slopeDeg);
        } else if (uRenderMode == 2) {
          // 方案 2：放坡工程分区设色（平台/马道 vs 边坡斜面 vs 原地面）
          if (uIsGradingSurface == 1 || codeId >= 100) {
            if (slopeDeg < 2.5) {
              albedo = vec3(0.24, 0.64, 0.92);
            } else {
              albedo = vec3(0.94, 0.50, 0.20);
            }
          } else {
            albedo = mix(vec3(0.22, 0.48, 0.38), vec3(0.46, 0.64, 0.44), normZ);
          }
        } else {
          // 方案 3：多期主题单色实体（叠加轻度高程明暗便于观察起伏）
          albedo = uTintColor * mix(0.80, 1.16, normZ);
        }

        // 7. 计算三维浮雕晕渲光照（支持独立开关 uEnable3DShading）
        vec3 shadedRgb = albedo;
        if (uEnable3DShading == 1) {
          vec3 sunDir = normalize(uSunDirection);
          vec3 fillDir = normalize(uFillLightDirection);
          vec3 viewDir = normalize(cameraPosition - vRenderWorldPos);

          // 主太阳光漫反射（强化地形迎光坡与背光坡对比）
          float keyDiff = clamp(dot(n, sunDir), 0.0, 1.0);
          // 柔和侧背补光
          float fillDiff = clamp(dot(n, fillDir), 0.0, 1.0);
          // 天光半球环境光（坡顶/平地更明亮，陡壁与深沟略沉暗形成自然立体遮蔽）
          float hemiAmbient = mix(0.24, 0.42, clamp(n.z * 0.5 + 0.5, 0.0, 1.0));
          // 轻度 Blinn-Phong 地形高光，突出三维坡折棱角
          vec3 halfVec = normalize(sunDir + viewDir);
          float spec = pow(clamp(dot(n, halfVec), 0.0, 1.0), 28.0) * 0.14;

          float lighting = hemiAmbient + 0.68 * keyDiff + 0.16 * fillDiff;
          shadedRgb = albedo * lighting + vec3(spec);
        }

        // 8. 若开启等高线开关，在任意设色与光照结果之上叠加高对比抗锯齿等高线
        if (uShowContours == 1) {
          shadedRgb = mix(shadedRgb, vec3(0.08, 0.11, 0.15), contourW.x * 0.48);
          shadedRgb = mix(shadedRgb, vec3(0.03, 0.04, 0.06), contourW.y * 0.86);
        }

        outFragColor = vec4(clamp(shadedRgb, 0.0, 1.0), uOpacity);
      }
    `,
    transparent: isTranslucent,
    side: THREE.DoubleSide,
    depthTest: true,
    // 地形表面保持深度写入，彻底杜绝山体起伏区域出现前后自穿透混乱
    depthWrite: true,
    // 硬件多边形深度偏移，确保叠加渲染的真实三角网拓扑格网线始终锐利连续无闪烁
    polygonOffset: true,
    polygonOffsetFactor: 1.5,
    polygonOffsetUnits: 2.0,
  });
}

