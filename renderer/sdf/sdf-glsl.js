// Generates the WebGL1 fragment shader for a normalized scene. The generated
// map() mirrors sdf-cpu.js so CPU probes and GPU pixels agree.

const MAX_STEPS = 512; // constant loop bound required by GLSL ES 1.0

export const VERTEX_SHADER = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;

function f(x) {
  const s = String(x);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

function v3(a) {
  return `vec3(${f(a[0])}, ${f(a[1])}, ${f(a[2])})`;
}

// mat3 literal for rotT (world → local), column-major constructor.
function m3(rotT) {
  const cols = [0, 1, 2].map((c) => rotT.map((row) => f(row[c])).join(', '));
  return `mat3(${cols.join(', ')})`;
}

function buildMapBody(root) {
  const lines = [];
  let n = 0;
  const fresh = (prefix) => `${prefix}${n++}`;

  function emit(node) {
    if (node.kind === 'shape') {
      const pV = fresh('p');
      const dV = fresh('d');
      lines.push(`vec3 ${pV} = ${m3(node.rotT)} * (p - ${v3(node.translate)});`);
      const sdf = node.shape === 'sphere'
        ? `sdSphere(${pV}, ${f(node.radius)})`
        : `sdRoundBox(${pV}, ${v3(node.half)}, ${f(node.radius)})`;
      lines.push(`vec2 ${dV} = vec2(${sdf}, ${f(node.material)});`);
      return dV;
    }
    const childVars = node.children.map(emit);
    let acc = childVars[0];
    for (let i = 1; i < childVars.length; i += 1) {
      const rV = fresh('c');
      const fn = {
        union: 'opUnion',
        intersect: 'opIntersect',
        subtract: 'opSubtract',
        smoothUnion: 'opSmoothUnion',
      }[node.op];
      const args = node.op === 'smoothUnion'
        ? `${acc}, ${childVars[i]}, ${f(node.k)}`
        : `${acc}, ${childVars[i]}`;
      lines.push(`vec2 ${rV} = ${fn}(${args});`);
      acc = rV;
    }
    return acc;
  }

  const top = emit(root);
  lines.push(`return ${top};`);
  return lines;
}

export function buildFragmentShader(normalized) {
  const body = buildMapBody(normalized.root);
  return `
precision highp float;
#define MAX_STEPS ${MAX_STEPS}
#define MAT_COUNT ${normalized.materials.length}

uniform vec2 uRes;
uniform vec3 uCamPos;
uniform vec3 uCamFwd;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform float uFovScale;
uniform float uMaxDist;
uniform int uMaxIter;
uniform float uEps;
uniform vec3 uColors[MAT_COUNT];

float sdSphere(vec3 p, float r) { return length(p) - r; }

float sdRoundBox(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

vec2 opUnion(vec2 a, vec2 b) { return a.x <= b.x ? a : b; }
vec2 opIntersect(vec2 a, vec2 b) { return a.x >= b.x ? a : b; }

vec2 opSubtract(vec2 a, vec2 b) {
  float d = max(a.x, -b.x);
  float m = (-b.x > a.x) ? 0.0 : a.y;
  return vec2(d, m);
}

vec2 opSmoothUnion(vec2 a, vec2 b, float k) {
  if (k <= 0.0) return opUnion(a, b);
  float h = clamp(0.5 + 0.5 * (b.x - a.x) / k, 0.0, 1.0);
  float d = mix(b.x, a.x, h) - k * h * (1.0 - h);
  float m = a.x <= b.x ? a.y : b.y;
  return vec2(d, m);
}

vec2 map(vec3 p) {
  ${body.join('\n  ')}
}

vec3 calcNormal(vec3 p, float sgn) {
  vec2 e = vec2(uEps, 0.0);
  return normalize(sgn * vec3(
    map(p + e.xyy).x - map(p - e.xyy).x,
    map(p + e.yxy).x - map(p - e.yxy).x,
    map(p + e.yyx).x - map(p - e.yyx).x));
}

vec3 background(vec2 uv) {
  float g = clamp(0.5 + 0.5 * uv.y, 0.0, 1.0);
  return mix(vec3(0.10, 0.13, 0.17), vec3(0.16, 0.22, 0.29), g);
}

void main() {
  vec2 uv = (2.0 * gl_FragCoord.xy - uRes) / uRes.y;
  vec3 ro = uCamPos;
  vec3 rd = normalize(uCamFwd + uFovScale * (uv.x * uCamRight + uv.y * uCamUp));

  // If the eye is inside a solid, march the negated field so we see the
  // inner wall we exit through instead of a plane slapped on the near plane.
  float sgn = map(ro).x < 0.0 ? -1.0 : 1.0;

  float t = 0.0;
  float m = -1.0;
  bool hit = false;
  bool converged = false;
  for (int i = 0; i < MAX_STEPS; i++) {
    if (i >= uMaxIter) break;
    vec2 h = map(ro + rd * t);
    float d = h.x * sgn;
    if (d < uEps) { hit = true; converged = true; m = h.y; break; }
    t += d;
    if (t > uMaxDist) { converged = true; break; }
  }

  vec3 col;
  if (!converged) {
    // Iteration budget exhausted: unmistakable diagnostic, matches the
    // "未收敛" state reported by the CPU probe.
    col = vec3(1.0, 0.0, 1.0);
  } else if (!hit) {
    col = background(uv);
  } else {
    vec3 p = ro + rd * t;
    vec3 n = calcNormal(p, sgn);
    vec3 base = uColors[int(m + 0.5)];
    vec3 ld = normalize(vec3(0.55, 0.8, 0.6));
    float dif = clamp(dot(n, ld), 0.0, 1.0);
    float rim = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 3.0);
    col = base * (0.28 + 0.72 * dif) + vec3(0.06) * rim;
    if (sgn < 0.0) col *= 0.8; // inner wall, slightly dimmed
    float fog = 1.0 - exp(-0.012 * t);
    col = mix(col, background(uv), fog * 0.6);
  }
  gl_FragColor = vec4(col, 1.0);
}
`;
}
