// GLSL ES 3.00 sources, kept as plain strings so the renderer stays
// dependency-free. Three programs share one depth texture:
//
//   scene  - opaque single-color triangle meshes into a multisampled FBO
//   pick   - object-id encoding into a separate R32UI offscreen target
//   edge   - screen-space expanded edge quads with manual depth testing

export const SCENE_VERT = `#version 300 es
layout(location=0) in vec3 aPosition;
uniform mat4 uModel;
uniform mat4 uViewProj;
void main() {
  gl_Position = uViewProj * uModel * vec4(aPosition, 1.0);
}
`;

export const SCENE_FRAG = `#version 300 es
precision highp float;
uniform vec3 uColor;
out vec4 outColor;
void main() {
  outColor = vec4(uColor, 1.0);
}
`;

// Edge quad expansion. Each feature edge is four vertices carrying both
// endpoints, a side sign and a t parameter. Offsets are applied in clip
// space, so a CSS-pixel width survives zoom, resize and DPR changes.
export const EDGE_VERT = `#version 300 es
layout(location=0) in vec3 aPointA;
layout(location=1) in vec3 aPointB;
layout(location=2) in float aSide;
layout(location=3) in float aT;
uniform mat4 uModel;
uniform mat4 uViewProj;
uniform vec2 uViewport;   // physical pixels (CSS size * DPR)
uniform float uLineWidth; // CSS pixels
void main() {
  vec4 clipA = uViewProj * uModel * vec4(aPointA, 1.0);
  vec4 clipB = uViewProj * uModel * vec4(aPointB, 1.0);
  vec2 ndcA = clipA.xy / clipA.w;
  vec2 ndcB = clipB.xy / clipB.w;
  vec2 screenA = ndcA * uViewport * 0.5;
  vec2 screenB = ndcB * uViewport * 0.5;
  vec2 direction = normalize(screenB - screenA);
  vec2 normal = vec2(-direction.y, direction.x);
  float halfWidth = uLineWidth * 0.5;
  vec2 screenPos = mix(screenA, screenB, aT) + normal * (aSide * halfWidth);
  vec2 ndc = screenPos / (uViewport * 0.5);
  float w = mix(clipA.w, clipB.w, aT);
  gl_Position = vec4(ndc * w, mix(clipA.z, clipB.z, aT), w);
}
`;

export const EDGE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uDepth;
uniform vec2 uViewport;
uniform vec3 uVisibleColor;
uniform vec3 uHiddenColor;
uniform float uDepthBias;
uniform bool uShowHidden;
uniform bool uDashed;
uniform float uDashLength;   // CSS pixels
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uViewport;
  float sceneDepth = texture(uDepth, uv).r;
  // gl_FragCoord.z is the edge's own depth. A small bias keeps edges lying
  // exactly on a surface (including the shared seam of two touching parts)
  // from z-fighting against that surface.
  bool occluded = gl_FragCoord.z - uDepthBias > sceneDepth;

  if (occluded) {
    if (!uShowHidden) discard;
    if (uDashed) {
      // Dash in screen space so density is independent of edge world length.
      float phase = mod(floor(gl_FragCoord.x / uDashLength)
                      + floor(gl_FragCoord.y / uDashLength), 2.0);
      if (phase < 0.5) discard;
    }
    outColor = vec4(uHiddenColor, 1.0);
  } else {
    outColor = vec4(uVisibleColor, 1.0);
  }
}
`;
