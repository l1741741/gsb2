// GLSL sources for the water proof scene (WebGL1 / GLSL ES 1.00).
//
// Flow advection uses the classic two-phase flow map: two noise samples are
// displaced along the local flow vector with a half-period offset and
// crossfaded, so the motion loops without a visible reset. The phase comes
// from SimClock and is a pure function of simulation time, which keeps every
// frame reproducible. Where the flow is zero both samples coincide, so still
// water never drifts.

export const VERTEX_SOURCE = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const FRAGMENT_SOURCE = `
precision highp float;
varying vec2 vUv;

uniform sampler2D uMaskTex;   // r: 1 water, 0 dry (islands and outer rim alike)
uniform sampler2D uDepthTex;  // r: depth / uDepthMax
uniform sampler2D uFlowTex;   // rg: (vx, vy) remapped to [0,1], grid frame (y down)
uniform sampler2D uNoiseTex;  // tileable value noise

uniform float uPhase;         // advection phase in [0,1)
uniform float uFlowScale;     // uv displacement per cycle at max speed
uniform float uDepthMax;      // depth normalization, metres
uniform float uDepthRef;      // depth where ripple amplitude saturates, metres
uniform float uFoamMin;       // foam full below this depth, metres
uniform float uFoamMax;       // foam gone above this depth, metres
uniform float uFoamEnabled;   // 0/1
uniform vec2 uNoiseTiles;     // noise repetitions across the scene

void main() {
  float mask = texture2D(uMaskTex, vUv).r;
  float water = smoothstep(0.45, 0.55, mask);
  float depth = texture2D(uDepthTex, vUv).r * uDepthMax;
  vec2 flow = texture2D(uFlowTex, vUv).rg * 2.0 - 1.0;
  // Grid frame has +y down; uv has +y up.
  vec2 adv = vec2(flow.x, -flow.y) * uFlowScale;

  float pA = fract(uPhase);
  float pB = fract(uPhase + 0.5);
  float blend = abs(2.0 * pA - 1.0);

  vec2 uvN = vUv * uNoiseTiles;
  float nA = texture2D(uNoiseTex, uvN - adv * pA).r;
  float nB = texture2D(uNoiseTex, uvN - adv * pB).r;
  float n = mix(nA, nB, blend);

  float n2A = texture2D(uNoiseTex, uvN * 2.7 - adv * pA * 1.7 + 0.31).r;
  float n2B = texture2D(uNoiseTex, uvN * 2.7 - adv * pB * 1.7 + 0.31).r;
  float n2 = mix(n2A, n2B, blend);

  // Depth attenuates ripple amplitude towards the shore.
  float amp = smoothstep(0.0, uDepthRef, depth);
  float ripple = ((n - 0.5) + 0.6 * (n2 - 0.5)) * amp;

  vec3 shallowCol = vec3(0.18, 0.38, 0.45);
  vec3 deepCol = vec3(0.04, 0.15, 0.24);
  float depthMix = clamp(depth / max(uDepthMax, 1e-4) * 1.4, 0.0, 1.0);
  vec3 waterCol = mix(shallowCol, deepCol, depthMix);
  waterCol += ripple * 0.22 * vec3(0.75, 0.9, 1.0);

  // Toggleable shoreline foam in the shallow band.
  float foamBand = 1.0 - smoothstep(uFoamMin, uFoamMax, depth);
  float foamTex = texture2D(uNoiseTex, uvN * 3.1 - adv * 0.35 + 0.63).r;
  float foam = uFoamEnabled * foamBand * smoothstep(0.58, 0.8, foamTex * 0.7 + foamBand * 0.45);
  waterCol = mix(waterCol, vec3(0.88, 0.93, 0.94), clamp(foam, 0.0, 1.0));

  // Dry pixels (land, islands, outer rim) never receive flow texture.
  vec3 landCol = vec3(0.34, 0.30, 0.23) + (n2 - 0.5) * 0.03;
  gl_FragColor = vec4(mix(landCol, waterCol, water), 1.0);
}
`;
