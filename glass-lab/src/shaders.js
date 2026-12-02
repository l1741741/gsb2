// GLSL ES 3.00 着色器集合。所有材质切换都走同一套管线，
// 玻璃效果集中在 GLASS_FS：覆盖掩码 + 深度门控 + 覆盖加权高斯采样。

export const MESH_VS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUV;
uniform mat4 uVP;
uniform mat4 uModel;
out vec3 vWorld;
out vec3 vNormal;
out vec2 vUV;
void main() {
  vec4 w = uModel * vec4(aPos, 1.0);
  vWorld = w.xyz;
  vNormal = mat3(uModel) * aNormal;
  vUV = aUV;
  gl_Position = uVP * w;
}`;

export const LIT_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
in vec3 vNormal;
in vec2 vUV;
uniform vec3 uColor;
uniform sampler2D uMap;
uniform int uUseMap;
uniform float uRough;
uniform float uGrid;
uniform vec4 uGlow;       // xy = 发光中心(世界)，z = 半径，w = 强度
uniform vec3 uGlowColor;
uniform vec3 uCamPos;
uniform vec3 uLightPos1;
uniform vec3 uLightColor1;
uniform vec3 uLightPos2;
uniform vec3 uLightColor2;
uniform vec3 uAmbient;
out vec4 outColor;

void main() {
  vec3 base = uColor;
  if (uUseMap == 1) base *= texture(uMap, vUV).rgb;
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(uCamPos - vWorld);

  vec3 col = base * uAmbient;
  col += base * mix(vec3(0.10, 0.12, 0.17), vec3(0.30, 0.34, 0.43), N.y * 0.5 + 0.5) * 0.55;

  vec3 L1 = normalize(uLightPos1 - vWorld);
  float d1 = max(dot(N, L1), 0.0);
  col += base * uLightColor1 * d1 * 1.05;
  vec3 H1 = normalize(L1 + V);
  float shin1 = mix(190.0, 14.0, uRough);
  col += uLightColor1 * pow(max(dot(N, H1), 0.0), shin1) * (1.0 - uRough * 0.85) * 0.9;

  vec3 L2 = normalize(uLightPos2 - vWorld);
  float d2 = max(dot(N, L2), 0.0);
  col += base * uLightColor2 * d2 * 0.5;
  vec3 H2 = normalize(L2 + V);
  float shin2 = mix(130.0, 10.0, uRough);
  col += uLightColor2 * pow(max(dot(N, H2), 0.0), shin2) * 0.25;

  if (uGrid > 0.5) {
    vec2 gp = vWorld.xz;
    vec2 g = abs(fract(gp - 0.5) - 0.5) / max(fwidth(gp), vec2(1e-5));
    float line = 1.0 - min(min(g.x, g.y), 1.0);
    col = mix(col, col * 0.5 + vec3(0.045, 0.06, 0.09), line * 0.55);
  }

  float gd = length(vWorld.xy - uGlow.xy);
  col += uGlowColor * exp(-(gd * gd) / (uGlow.z * uGlow.z)) * uGlow.w;

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

export const UNLIT_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uMap;
uniform vec3 uTint;
out vec4 outColor;
void main() {
  vec4 t = texture(uMap, vUV);
  outColor = vec4(clamp(t.rgb * uTint, 0.0, 1.0), 1.0);
}`;

export const MASK_FS = `#version 300 es
precision highp float;
out vec4 outColor;
void main() { outColor = vec4(1.0); }`;

export const FULLSCREEN_VS = `#version 300 es
layout(location=0) in vec2 aPos;
out vec2 vUV;
void main() {
  vUV = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

export const BLIT_FS = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uScene;
out vec4 outColor;
void main() { outColor = texture(uScene, vUV); }`;

// 玻璃合成：
//  1) 只在玻璃四边形光栅化范围内执行（几何覆盖 = 覆盖范围）；
//  2) 当前像素若被玻璃前方的不透明物体遮挡（sceneDepth 更近）则 discard；
//  3) 每个卷积 tap 都用「当帧玻璃覆盖掩码 + 玻璃深度」门控，
//     只采纳射线确实穿过玻璃覆盖区、且落点在玻璃之后的采样；
//  4) 所有 UV 先 clamp 到 [0,1]，纹理 CLAMP_TO_EDGE —— 不会 wrap 到画面另一边；
//  5) 权重按有效 tap 重新归一化，边缘处卷积被覆盖范围自然截断，不引入覆盖外内容。
export const GLASS_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
in vec3 vNormal;
in vec2 vUV;
out vec4 outColor;

uniform sampler2D uScene;
uniform sampler2D uSceneDepth;
uniform sampler2D uMask;
uniform sampler2D uGlassDepth;
uniform mat4 uVP;
uniform vec2 uRes;
uniform vec3 uCamPos;
uniform vec3 uLightPos1;
uniform vec3 uLightColor1;
uniform vec3 uLightPos2;
uniform vec3 uLightColor2;
uniform float uRadiusPx;
uniform float uSigmaPx;
uniform int uTaps;
uniform float uScatter;
uniform vec3 uTint;
uniform vec3 uMilk;
uniform float uRefr;
uniform float uRough;
uniform float uReflect;
uniform float uEdgeAmt;

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;

  float cov = texture(uMask, uv).r;
  if (cov < 0.5) discard;
  float gz = texture(uGlassDepth, uv).r;
  float sz = texture(uSceneDepth, uv).r;
  // 场景最近表面比玻璃更靠近相机 → 玻璃被前方物体遮挡，保留场景原色
  if (sz < gz - 0.00005) discard;

  vec3 N = normalize(vNormal);
  vec3 toCam = normalize(uCamPos - vWorld);
  float cosi = clamp(dot(N, toCam), 0.0, 1.0);

  // 平面平行板折射的屏幕空间近似：把折射方向投到屏幕得到采样偏移方向，
  // 强度由材质 uRefr 与入射角（掠射更强）、边缘带共同调制。
  vec3 incident = normalize(vWorld - uCamPos);
  vec3 refrDir = refract(incident, N, 1.0 / 1.52);
  vec4 c0 = uVP * vec4(vWorld, 1.0);
  vec4 c1 = uVP * vec4(vWorld + refrDir * 1.2, 1.0);
  vec2 nd0 = c0.xy / c0.w;
  vec2 nd1 = c1.xy / c1.w;
  vec2 bendUV = (nd1 - nd0) * 0.5;
  float edgeBand = smoothstep(0.62, 1.0, max(abs(vUV.x - 0.5), abs(vUV.y - 0.5)) * 2.0);
  float grazing = 1.0 - cosi;
  vec2 refrUV = bendUV * uRefr * (0.35 + 1.6 * grazing) * (1.0 + uEdgeAmt * edgeBand * 1.2);
  vec2 center = clamp(uv + refrUV, vec2(0.002), vec2(0.998));

  float sigma = max(uSigmaPx, 0.75);
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = 0; i < 32; i++) {
    if (i >= uTaps) break;
    float fi = float(i);
    float angle = fi * 2.399963229728653;          // 黄金角
    float rr = sqrt((fi + 0.5) / float(uTaps));     // 圆盘均匀分布
    vec2 disk = vec2(cos(angle), sin(angle)) * rr;
    float d = rr * uRadiusPx;
    vec2 tuv = clamp(center + disk * (uRadiusPx / uRes), vec2(0.0), vec2(1.0));

    float mc = texture(uMask, tuv).r;
    float mgz = texture(uGlassDepth, tuv).r;
    float msz = texture(uSceneDepth, tuv).r;
    float valid = step(0.5, mc) * step(mgz - 0.0002, msz);
    float w = exp(-(d * d) / (2.0 * sigma * sigma)) * valid;

    acc += texture(uScene, tuv).rgb * w;
    wsum += w;
  }

  vec3 transmitted;
  if (wsum > 1e-4) {
    transmitted = acc / wsum;
  } else {
    transmitted = texture(uScene, uv).rgb;
  }
  transmitted *= uTint;
  vec3 col = mix(transmitted, uMilk, uScatter);

  // 解析 studio 反射（与场景 pass 相同的两盏灯）+ Fresnel + 边缘 rim
  vec3 V = toCam;
  vec3 L1 = normalize(uLightPos1 - vWorld);
  vec3 H1 = normalize(L1 + V);
  float shin1 = mix(260.0, 18.0, uRough);
  float sp1 = pow(max(dot(N, H1), 0.0), shin1);
  vec3 L2 = normalize(uLightPos2 - vWorld);
  vec3 H2 = normalize(L2 + V);
  float sp2 = pow(max(dot(N, H2), 0.0), mix(180.0, 12.0, uRough));
  float fres = 0.04 + 0.96 * pow(1.0 - cosi, 5.0);
  vec3 spec = uLightColor1 * sp1 * 1.35 + uLightColor2 * sp2 * 0.55;
  col += spec * uReflect * (0.35 + 0.65 * fres);

  float sheen = pow(max(dot(N, normalize(vec3(-0.25, 0.55, 0.8))), 0.0), 6.0);
  col += vec3(0.55, 0.68, 0.85) * sheen * 0.10 * uReflect;
  col += vec3(0.62, 0.8, 1.0) * edgeBand * 0.22 * (0.25 + 0.75 * fres) * uReflect;

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

export const LINE_VS = `#version 300 es
layout(location=0) in vec3 aPos;
uniform mat4 uVP;
uniform mat4 uModel;
void main() { gl_Position = uVP * uModel * vec4(aPos, 1.0); }`;

export const LINE_FS = `#version 300 es
precision highp float;
uniform vec4 uColor;
out vec4 outColor;
void main() { outColor = uColor; }`;
