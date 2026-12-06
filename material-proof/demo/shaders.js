// GLSL for both proof samples. The vertex shader places one textured quad;
// the fragment shader evaluates the same Cook-Torrance/GGX style lighting in
// both panels so any difference comes from the mip chain alone.

export const VERTEX_SHADER = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
uniform vec2 uQuadScale;
void main() {
  vUv = vec2((aPosition.x + 1.0) * 0.5, 1.0 - (aPosition.y + 1.0) * 0.5);
  gl_Position = vec4(aPosition * uQuadScale, 0.0, 1.0);
}`;

export const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 outColor;

uniform sampler2D uNormalMap;
uniform sampler2D uRoughnessMap;
uniform vec3 uLightDir;      // view space, pointing toward the light
uniform vec3 uViewDir;       // view space, camera toward fragment
uniform vec3 uBaseColor;
uniform float uBaseReflectivity;
uniform float uExposure;
uniform int uMode;           // 0 = automatic LOD, 1 = fixed level
uniform float uFixedLod;
uniform float uMaxLod;

vec3 sampleNormal(vec2 uv, float lod) {
  vec3 encoded = textureLod(uNormalMap, uv, lod).rgb;
  return encoded * 2.0 - 1.0;
}

float distributionGGX(float noh, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float d = noh * noh * (a2 - 1.0) + 1.0;
  return a2 / max(d * d * 3.14159265, 1e-7);
}

void main() {
  float lod;
  if (uMode == 1) {
    lod = clamp(uFixedLod, 0.0, uMaxLod);
  } else {
    // Screen-space LOD the same way a normal texture sampler would pick it.
    vec2 texel = vec2(textureSize(uNormalMap, 0).xy);
    vec2 dx = dFdx(vUv * texel);
    vec2 dy = dFdy(vUv * texel);
    float rho = max(dot(dx, dx), dot(dy, dy));
    lod = 0.5 * log2(max(rho, 1e-8));
    lod = clamp(lod, 0.0, uMaxLod);
  }

  vec3 localNormal = sampleNormal(vUv, lod);
  float normalLength = length(localNormal);
  // The naive chain stores sub-unit vectors. Normalise for lighting but keep
  // its shrunken length as a darkening factor so the sparkle stays visible.
  vec3 n = normalLength > 1e-6 ? localNormal / normalLength : vec3(0.0, 0.0, 1.0);
  float roughness = clamp(textureLod(uRoughnessMap, vUv, lod).r, 0.02, 1.0);

  vec3 v = normalize(uViewDir);
  vec3 l = normalize(uLightDir);
  vec3 h = normalize(v + l);
  float nol = clamp(dot(n, l), 0.0, 1.0);
  float noh = clamp(dot(n, h), 0.0, 1.0);
  float nov = clamp(dot(n, v), 0.0, 1.0);

  float ndf = distributionGGX(noh, roughness);
  vec3 f0 = mix(vec3(uBaseReflectivity), uBaseColor, 0.04);
  vec3 fresnel = f0 + (1.0 - f0) * pow(1.0 - nov, 5.0);
  vec3 specular = (ndf * fresnel * nol) * uExposure;

  vec3 diffuse = uBaseColor * (0.18 + 0.55 * nol) * (1.0 - fresnel);
  vec3 color = diffuse + specular * normalLength;

  outColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;
