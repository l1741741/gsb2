// main.js — 各向异性高光校样页面。WebGL1，无外部资源。
import {
  shadeAniso, makeDirectionMap, sampleDirection, rotateDir2, directionToWorld,
  buildGeometry, raycast, orbitEye, pixelRay, v3, CYLINDER, DIR_MAP_DEFAULT_SIZE,
} from './aniso-math.js';

const $ = (id) => document.getElementById(id);
const glCanvas = $('gl');
const overlay = $('overlay');
const octx = overlay.getContext('2d');
const gl = glCanvas.getContext('webgl', { preserveDrawingBuffer: true, antialias: true });
if (!gl) {
  document.body.insertAdjacentHTML('beforeend', '<p style="color:#e06c75;padding:12px">当前浏览器不支持 WebGL，无法校样。</p>');
  throw new Error('WebGL unavailable');
}

// ---------- 着色器 ----------
const VERT = `
attribute vec3 aPos; attribute vec3 aNrm; attribute vec3 aTan; attribute vec2 aUV;
uniform mat4 uProj, uView;
varying vec3 vN; varying vec3 vT; varying vec3 vPos; varying vec2 vUV;
void main() {
  vN = aNrm; vT = aTan; vUV = aUV; vPos = aPos;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}`;

// 片元着色器与 aniso-math.js 的 shadeAniso 逐项对应；改动任意一侧需同步另一侧。
const FRAG = `
precision highp float;
varying vec3 vN; varying vec3 vT; varying vec3 vPos; varying vec2 vUV;
uniform sampler2D uDirMap;
uniform float uRot;        // 纹理附加旋转（弧度）
uniform float uRoughU;     // 沿纹理粗糙度
uniform float uRoughV;     // 垂直纹理粗糙度
uniform float uSpecScale;
uniform vec3 uLightDir;    // 指向灯的单位向量
uniform vec3 uEye;
uniform vec3 uAlbedo;

float lambdaAniso(vec3 w, vec3 N, vec3 T, vec3 B, float ax, float ay) {
  float ndw = max(dot(N, w), 1e-4);
  float a2 = ax*ax*pow(dot(T, w), 2.0) + ay*ay*pow(dot(B, w), 2.0);
  return 0.5 * (-1.0 + sqrt(1.0 + a2 / (ndw * ndw)));
}

void main() {
  vec3 N = normalize(vN);
  vec3 T = normalize(vT - N * dot(N, vT));
  vec3 B = cross(N, T);
  vec2 d = texture2D(uDirMap, vUV).rg * 2.0 - 1.0;
  if (dot(d, d) < 1e-6) d = vec2(1.0, 0.0);   // 零向量 → 默认沿 U
  d = normalize(d);
  float c = cos(uRot), s = sin(uRot);
  d = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
  vec3 Tt = normalize(T * d.x + B * d.y);
  vec3 Bt = cross(N, Tt);
  vec3 V = normalize(uEye - vPos);
  vec3 L = normalize(uLightDir);
  float ndl = dot(N, L);
  vec3 col = uAlbedo * 0.04;
  if (ndl > 0.0) {
    vec3 H = normalize(V + L);
    float ndv = max(dot(N, V), 1e-4);
    float ndh = max(dot(N, H), 0.0);
    float ax = max(uRoughU, 0.03); ax *= ax;
    float ay = max(uRoughV, 0.03); ay *= ay;
    float tdx = dot(Tt, H), tdy = dot(Bt, H);
    float dden = tdx*tdx/(ax*ax) + tdy*tdy/(ay*ay) + ndh*ndh;
    float D = 1.0 / (3.14159265 * ax * ay * dden * dden);
    float G = 1.0 / (1.0 + lambdaAniso(V, N, Tt, Bt, ax, ay) + lambdaAniso(L, N, Tt, Bt, ax, ay));
    vec3 F0 = mix(vec3(0.04), uAlbedo, 1.0);   // 拉丝面板按金属处理
    vec3 F = F0 + (1.0 - F0) * pow(1.0 - max(dot(H, V), 0.0), 5.0);
    vec3 spec = F * (D * G / (4.0 * ndv * ndl)) * uSpecScale;
    col += spec * vec3(1.0) * ndl;
  }
  col = col / (col + vec3(0.9));               // 简单色调映射
  col = pow(col, vec3(1.0 / 2.2));
  gl_FragColor = vec4(col, 1.0);
}`;

function compile(type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
  return sh;
}
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
gl.useProgram(prog);
const loc = {};
for (const n of ['aPos', 'aNrm', 'aTan', 'aUV']) loc[n] = gl.getAttribLocation(prog, n);
for (const n of ['uProj', 'uView', 'uDirMap', 'uRot', 'uRoughU', 'uRoughV', 'uSpecScale', 'uLightDir', 'uEye', 'uAlbedo'])
  loc[n] = gl.getUniformLocation(prog, n);

// ---------- mat4 ----------
function perspective(fovYDeg, aspect, near, far) {
  const t = 1 / Math.tan((fovYDeg * Math.PI) / 360);
  const m = new Float32Array(16);
  m[0] = t / aspect; m[5] = t;
  m[10] = (far + near) / (near - far); m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}
function lookAt(eye, target, up) {
  const z = v3.norm(v3.sub(eye, target));
  const x = v3.norm(v3.cross(up, z));
  const y = v3.cross(z, x);
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -v3.dot(x, eye), -v3.dot(y, eye), -v3.dot(z, eye), 1,
  ]);
}
function mul4(a, b) { // a*b，列主序
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
    for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function projectPoint(m, p) {
  const [x, y, z] = p;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ];
}

// ---------- 状态 ----------
const state = {
  shape: 'plane',
  dirSource: 'straight',
  straightAngle: 0,
  fixedAngle: 0,
  rot: 0,
  roughU: 0.15,
  roughV: 0.55,
  specScale: 1.5,
  lightAz: 40, lightEl: 55,
  camAz: 0, camEl: 12, camDist: 3,
  albedo: [0.72, 0.73, 0.76],
  pick: null, // { point, normal, tangent, uv }
};
const FOV = 40, UP = [0, 1, 0];

const SHAPE_NOTES = {
  plane: '平板：+U → 画面右（世界 +X），+V → 上（+Y），法线朝向 +Z。直纹 0° 即水平拉丝。',
  cylinder: '圆柱：+U → 环绕方向（从 +X 轴向 +Z 轴），+V → 沿高度向上。接缝在 u=0/1，即世界 +X 一侧（图中白线）。直纹 0° = 环向拉丝，90° = 竖向拉丝。',
  box: '方盒：每面独立 UV。正面 +U→+X、+V→+Y；右面 +U→-Z；顶面 +U→+X、+V→-Z；其余面镜像。用于观察高光跨过棱边的过渡。',
};

// ---------- 方向图 ----------
let dirMap = makeDirectionMap('straight', DIR_MAP_DEFAULT_SIZE, 0); // CPU 副本（拾取/检查用）
let dirMapLabel = '内置 · 直纹 0°';
const dirTex = gl.createTexture();

function uploadDirMap() {
  gl.bindTexture(gl.TEXTURE_2D, dirTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, dirMap.size, dirMap.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, dirMap.data);
  // u 方向 REPEAT（圆柱环绕连续），v 方向 CLAMP
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
}

function setNotice(msg) { $('notice').textContent = msg; }

function rebuildDirMap() {
  const s = state.dirSource;
  if (s === 'straight') {
    dirMap = makeDirectionMap('straight', DIR_MAP_DEFAULT_SIZE, state.straightAngle);
    dirMapLabel = `内置 · 直纹 ${state.straightAngle}°`;
    setNotice('');
  } else if (s === 'zones') {
    dirMap = makeDirectionMap('zones', DIR_MAP_DEFAULT_SIZE, 0);
    dirMapLabel = '内置 · 方向分区（u 向周期，接缝连续）';
    setNotice('');
  } else if (s === 'uniform') {
    dirMap = makeDirectionMap('uniform', DIR_MAP_DEFAULT_SIZE, 0);
    dirMapLabel = '内置 · 均匀 0°（沿 U）';
    setNotice('');
  } else if (s === 'fixed') {
    dirMap = makeDirectionMap('straight', DIR_MAP_DEFAULT_SIZE, state.fixedAngle);
    dirMapLabel = `固定角度 ${state.fixedAngle}°（无图）`;
    setNotice('');
  }
  // upload 模式由文件回调设置 dirMap
  uploadDirMap();
  render();
}

function isPOT(n) { return n > 0 && (n & (n - 1)) === 0; }

function handleUpload(file) {
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(img.src);
    const notes = [];
    let w = img.naturalWidth, h = img.naturalHeight;
    const c = document.createElement('canvas');
    if (!isPOT(w) || !isPOT(h) || w > 1024 || h > 1024 || w !== h) {
      notes.push(`尺寸 ${w}×${h} 不是 2 的幂方图 → 已按默认重采样到 ${DIR_MAP_DEFAULT_SIZE}×${DIR_MAP_DEFAULT_SIZE}`);
      w = h = DIR_MAP_DEFAULT_SIZE;
    }
    c.width = w; c.height = h;
    const cx = c.getContext('2d');
    cx.drawImage(img, 0, 0, w, h);
    const src = cx.getImageData(0, 0, w, h);
    // 缺项检查：若整图近似灰度（R≈G≈B），说明没有独立的方向编码通道
    let gray = true;
    for (let i = 0; i < src.data.length; i += 64) {
      const r = src.data[i], g = src.data[i + 1], b = src.data[i + 2];
      if (Math.abs(r - g) > 2 || Math.abs(g - b) > 2) { gray = false; break; }
    }
    if (gray) {
      dirMap = makeDirectionMap('uniform', DIR_MAP_DEFAULT_SIZE, 0);
      dirMapLabel = '上传图（缺方向通道）→ 默认均匀 0°';
      notes.push('图片缺少独立的方向通道（近似灰度图）→ 使用默认：均匀方向 0°（沿 U）');
    } else {
      dirMap = { kind: 'upload', size: w, data: src.data };
      dirMapLabel = `上传方向图 ${w}×${h}（R/G → U/V）`;
      notes.push('已读取 R/G 通道作为 UV 方向，B 通道忽略');
    }
    setNotice(notes.join('\n'));
    uploadDirMap();
    render();
  };
  img.onerror = () => {
    dirMap = makeDirectionMap('uniform', DIR_MAP_DEFAULT_SIZE, 0);
    dirMapLabel = '上传失败 → 默认均匀 0°';
    setNotice(`「${file.name}」加载失败 → 使用默认：均匀方向 0°（沿 U）`);
    uploadDirMap();
    render();
  };
  img.src = URL.createObjectURL(file);
}

// ---------- 几何缓冲 ----------
const gpu = { buf: {}, count: 0 };
function bindShape(shape) {
  const g = buildGeometry(shape);
  const interleave = new Float32Array((g.positions.length / 3) * 11);
  for (let i = 0, n = g.positions.length / 3; i < n; i++) {
    interleave.set(g.positions.slice(i * 3, i * 3 + 3), i * 11);
    interleave.set(g.normals.slice(i * 3, i * 3 + 3), i * 11 + 3);
    interleave.set(g.tangents.slice(i * 3, i * 3 + 3), i * 11 + 6);
    interleave.set(g.uvs.slice(i * 2, i * 2 + 2), i * 11 + 9);
  }
  if (!gpu.buf[shape]) {
    gpu.buf[shape] = { vbo: gl.createBuffer(), ibo: gl.createBuffer() };
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gpu.buf[shape].vbo);
  gl.bufferData(gl.ARRAY_BUFFER, interleave, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.buf[shape].ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(g.indices), gl.STATIC_DRAW);
  gpu.count = g.indices.length;
  const stride = 44;
  const en = (name, size, offset) => {
    gl.enableVertexAttribArray(loc[name]);
    gl.vertexAttribPointer(loc[name], size, gl.FLOAT, false, stride, offset);
  };
  en('aPos', 3, 0); en('aNrm', 3, 12); en('aTan', 3, 24); en('aUV', 2, 36);
}

// ---------- 渲染 ----------
function camera() {
  const eye = orbitEye(state.camAz, state.camEl, state.camDist);
  const proj = perspective(FOV, glCanvas.width / glCanvas.height, 0.1, 50);
  const view = lookAt(eye, [0, 0, 0], UP);
  return { eye, proj, view, vp: mul4(proj, view) };
}

function render(rotOverride) {
  const { eye, proj, view } = camera();
  gl.viewport(0, 0, glCanvas.width, glCanvas.height);
  gl.clearColor(0.07, 0.09, 0.11, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  bindShape(state.shape);
  gl.uniformMatrix4fv(loc.uProj, false, proj);
  gl.uniformMatrix4fv(loc.uView, false, view);
  gl.uniform1i(loc.uDirMap, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, dirTex);
  const rot = rotOverride !== undefined ? rotOverride : state.rot;
  gl.uniform1f(loc.uRot, (rot * Math.PI) / 180);
  gl.uniform1f(loc.uRoughU, state.roughU);
  gl.uniform1f(loc.uRoughV, state.roughV);
  gl.uniform1f(loc.uSpecScale, state.specScale);
  gl.uniform3fv(loc.uLightDir, orbitEye(state.lightAz, state.lightEl, 1));
  gl.uniform3fv(loc.uEye, eye);
  gl.uniform3fv(loc.uAlbedo, state.albedo);
  gl.drawElements(gl.TRIANGLES, gpu.count, gl.UNSIGNED_SHORT, 0);
  drawOverlay();
  updateInspect();
}

// ---------- 覆盖层：采样点方向箭头 + 圆柱接缝 ----------
function toScreen(p) {
  const { vp } = camera();
  const [nx, ny] = projectPoint(vp, p);
  return [(nx * 0.5 + 0.5) * overlay.width, (1 - (ny * 0.5 + 0.5)) * overlay.height];
}

function drawOverlay() {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  // 圆柱接缝（u=0/1，世界 +X）
  if (state.shape === 'cylinder') {
    const { radius: r, height: h } = CYLINDER;
    const a = toScreen([r, -h / 2, 0]), b = toScreen([r, h / 2, 0]);
    octx.strokeStyle = 'rgba(255,255,255,0.55)';
    octx.setLineDash([5, 4]);
    octx.beginPath(); octx.moveTo(...a); octx.lineTo(...b); octx.stroke();
    octx.setLineDash([]);
    octx.fillStyle = 'rgba(255,255,255,0.7)';
    octx.font = '12px ui-monospace, monospace';
    octx.fillText('接缝 u=0/1', b[0] + 6, b[1] + 4);
  }
  // 采样点：十字 + 局部纹理方向箭头
  if (state.pick) {
    const info = pickInfo();
    const p0 = toScreen(state.pick.point);
    const p1 = toScreen(v3.add(state.pick.point, v3.scale(info.worldDir, 0.35)));
    octx.strokeStyle = '#ffd166';
    octx.lineWidth = 2;
    octx.beginPath(); octx.moveTo(...p0); octx.lineTo(...p1); octx.stroke();
    // 箭头头部
    const ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
    octx.beginPath();
    octx.moveTo(...p1);
    octx.lineTo(p1[0] - 9 * Math.cos(ang - 0.4), p1[1] - 9 * Math.sin(ang - 0.4));
    octx.lineTo(p1[0] - 9 * Math.cos(ang + 0.4), p1[1] - 9 * Math.sin(ang + 0.4));
    octx.closePath(); octx.fillStyle = '#ffd166'; octx.fill();
    octx.strokeStyle = '#ffd166'; octx.lineWidth = 1;
    octx.beginPath(); octx.arc(p0[0], p0[1], 5, 0, Math.PI * 2); octx.stroke();
    octx.fillStyle = '#ffd166';
    octx.font = '12px ui-monospace, monospace';
    octx.fillText('纹理方向', p1[0] + 6, p1[1] - 4);
    octx.lineWidth = 1;
  }
}

// ---------- 采样点信息 ----------
function pickInfo() {
  const { point, normal, tangent, uv } = state.pick;
  const d = rotateDir2(sampleDirection(dirMap, uv[0], uv[1]), state.rot);
  const worldDir = directionToWorld(tangent, normal, d);
  const eye = camera().eye;
  const V = v3.norm(v3.sub(eye, point));
  const L = orbitEye(state.lightAz, state.lightEl, 1);
  const { spec } = shadeAniso({
    N: normal, Tt: worldDir, V, L,
    roughU: state.roughU, roughV: state.roughV,
    albedo: state.albedo, specScale: state.specScale,
  });
  const uvAngle = (Math.atan2(d[1], d[0]) * 180) / Math.PI;
  return { worldDir, spec, uvAngle, dir2: d };
}

function fmtV(v, n = 3) { return `(${v.map((x) => x.toFixed(n)).join(', ')})`; }

function updateInspect() {
  const el = $('inspect');
  if (!state.pick) {
    el.textContent = '尚未拾取。点击画面任意位置查看该点的局部纹理方向、法线与高光强度。';
    return;
  }
  const { point, normal, uv } = state.pick;
  const info = pickInfo();
  const lum = 0.2126 * info.spec[0] + 0.7152 * info.spec[1] + 0.0722 * info.spec[2];
  el.innerHTML =
    `<b>采样点</b> 位置 ${fmtV(point)}  UV (${uv[0].toFixed(3)}, ${uv[1].toFixed(3)})\n` +
    `<b>纹理方向</b> UV 空间 ${info.uvAngle.toFixed(1)}°（含旋转 ${state.rot}°） 世界 ${fmtV(info.worldDir)}\n` +
    `<b>法线</b> ${fmtV(normal)}\n` +
    `<b>高光强度</b> 亮度 ${lum.toFixed(4)}  RGB ${fmtV(info.spec, 4)}\n` +
    `<span style="color:#8fa3b3">方向来源 ${dirMapLabel} · 粗糙度 沿${state.roughU.toFixed(2)}/垂${state.roughV.toFixed(2)} · 灯(${state.lightAz}°, ${state.lightEl}°) 相机(${state.camAz}°, ${state.camEl}°)</span>`;
}

// ---------- 拾取 ----------
glCanvas.addEventListener('click', (e) => {
  const rect = glCanvas.getBoundingClientRect();
  const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = 1 - ((e.clientY - rect.top) / rect.height) * 2;
  const { eye } = camera();
  const rd = pixelRay(eye, [0, 0, 0], UP, FOV, glCanvas.width / glCanvas.height, ndcX, ndcY);
  const hitP = raycast(state.shape, eye, rd);
  state.pick = hitP ? { point: hitP.point, normal: hitP.normal, tangent: hitP.tangent, uv: hitP.uv } : null;
  if (!hitP) $('inspect').textContent = '未命中形体，请点击表面。';
  updateInspect();
  render();
});

// ---------- 对照图 ----------
function paramSummary(rot) {
  return `旋转 ${rot}° · 粗糙度 沿${state.roughU.toFixed(2)}/垂${state.roughV.toFixed(2)}\n` +
    `方向来源 ${dirMapLabel}\n` +
    `灯 方位${state.lightAz}° 仰角${state.lightEl}° · 相机 方位${state.camAz}° 仰角${state.camEl}° 距离${state.camDist.toFixed(2)}`;
}

$('saveCompare').addEventListener('click', () => {
  const shots = [
    { label: `当前（旋转 ${state.rot}°）`, rot: state.rot },
    { label: '预设A · 旋转 0°', rot: 0 },
    { label: '预设B · 旋转 90°', rot: 90 },
  ];
  const w = glCanvas.width, h = glCanvas.height;
  const pad = 16, labelH = 64, footH = state.pick ? 56 : 8;
  const out = document.createElement('canvas');
  out.width = w * 3 + pad * 4;
  out.height = h + labelH + footH + pad * 2;
  const cx = out.getContext('2d');
  cx.fillStyle = '#14181d';
  cx.fillRect(0, 0, out.width, out.height);
  cx.fillStyle = '#dfe6ec';
  cx.font = '14px ui-sans-serif, system-ui, sans-serif';
  cx.fillText(`各向异性对照 · 同一灯光/机位 · 形体 ${state.shape} · ${new Date().toLocaleString('zh-CN')}`, pad, pad + 4);
  // 圆柱接缝与采样点标记画在合成图上（WebGL 画布拉不到覆盖层）
  const mark = (ox, oy) => {
    if (state.shape === 'cylinder') {
      const { radius: r, height: hh } = CYLINDER;
      const a = toScreen([r, -hh / 2, 0]), b = toScreen([r, hh / 2, 0]);
      cx.strokeStyle = 'rgba(255,255,255,0.55)';
      cx.setLineDash([5, 4]);
      cx.beginPath(); cx.moveTo(a[0] + ox, a[1] + oy); cx.lineTo(b[0] + ox, b[1] + oy); cx.stroke();
      cx.setLineDash([]);
    }
    if (state.pick) {
      const p = toScreen(state.pick.point);
      cx.strokeStyle = '#ffd166';
      cx.beginPath(); cx.arc(p[0] + ox, p[1] + oy, 6, 0, Math.PI * 2); cx.stroke();
    }
  };
  shots.forEach((s, i) => {
    render(s.rot); // 同步渲染后立即读回
    const x = pad + i * (w + pad), y = pad + labelH;
    cx.drawImage(glCanvas, x, y);
    mark(x, y);
    cx.fillStyle = '#ffd166';
    cx.font = '14px ui-sans-serif, system-ui, sans-serif';
    cx.fillText(s.label, x, y - 40);
    cx.fillStyle = '#9fb2c0';
    cx.font = '12px ui-sans-serif, system-ui, sans-serif';
    paramSummary(s.rot).split('\n').forEach((line, j) => cx.fillText(line, x, y - 24 + j * 14));
  });
  if (state.pick) {
    const info = pickInfo();
    const lum = 0.2126 * info.spec[0] + 0.7152 * info.spec[1] + 0.0722 * info.spec[2];
    cx.fillStyle = '#c8d6e0';
    cx.font = '13px ui-monospace, monospace';
    const { point, normal, uv } = state.pick;
    cx.fillText(`采样点 位置 ${fmtV(point)}  UV (${uv[0].toFixed(3)}, ${uv[1].toFixed(3)})  法线 ${fmtV(normal)}`, pad, h + labelH + pad + 18);
    cx.fillText(`纹理方向 UV ${info.uvAngle.toFixed(1)}°（含旋转 ${state.rot}°）  高光强度（当前旋转）亮度 ${lum.toFixed(4)}`, pad, h + labelH + pad + 38);
  }
  render(); // 恢复当前参数
  const a = document.createElement('a');
  a.download = `aniso-对照-${state.shape}-rot${state.rot}.png`;
  a.href = out.toDataURL('image/png');
  a.click();
});

// ---------- 预设 ----------
const PRESETS = {
  front: { note: '正面顶光：核对旋转方向', camAz: 0, camEl: 10, camDist: 3, lightAz: 30, lightEl: 60 },
  graze: { note: '掠射侧光：核对高光伸展方向', camAz: 0, camEl: 5, camDist: 3, lightAz: 85, lightEl: 12 },
  seam: { note: '圆柱接缝特写：形体切到圆柱，正对接缝（世界 +X，方位角 90°）', shape: 'cylinder', camAz: 90, camEl: 0, camDist: 2.2, lightAz: 25, lightEl: 18 },
  iso: { note: '均匀极限：均匀方向图 + 两粗糙度拉平，旋转不应改变高光', dirSource: 'uniform', roughU: 0.3, roughV: 0.3, camAz: 20, camEl: 20, camDist: 3, lightAz: 60, lightEl: 45 },
};

// ---------- UI 绑定 ----------
function bindSlider(id, key, fmt, after) {
  const input = $(id), out = input.nextElementSibling;
  const apply = () => {
    state[key] = parseFloat(input.value);
    out.textContent = fmt(state[key]);
    if (after) after();
    render();
  };
  input.addEventListener('input', apply);
  return () => { input.value = state[key]; out.textContent = fmt(state[key]); };
}
const deg = (v) => `${v}°`;
const f2 = (v) => v.toFixed(2);

const syncers = [];
syncers.push(bindSlider('rot', 'rot', deg));
syncers.push(bindSlider('roughU', 'roughU', f2));
syncers.push(bindSlider('roughV', 'roughV', f2));
syncers.push(bindSlider('specScale', 'specScale', f2));
syncers.push(bindSlider('lightAz', 'lightAz', deg));
syncers.push(bindSlider('lightEl', 'lightEl', deg));
syncers.push(bindSlider('camAz', 'camAz', deg));
syncers.push(bindSlider('camEl', 'camEl', deg));
syncers.push(bindSlider('camDist', 'camDist', f2));
syncers.push(bindSlider('straightAngle', 'straightAngle', deg, () => { if (state.dirSource === 'straight') rebuildDirMap(); }));
syncers.push(bindSlider('fixedAngle', 'fixedAngle', deg, () => { if (state.dirSource === 'fixed') rebuildDirMap(); }));

function syncAll() {
  $('dirSource').value = state.dirSource;
  $('fixedRow').hidden = state.dirSource !== 'fixed';
  $('straightRow').hidden = state.dirSource !== 'straight';
  $('upload').hidden = state.dirSource !== 'upload';
  $('shapeNote').textContent = SHAPE_NOTES[state.shape];
  for (const s of syncers) s();
  for (const b of $('shapeRow').children)
    b.style.borderColor = b.dataset.shape === state.shape ? '#ffd166' : '';
}

$('shapeRow').addEventListener('click', (e) => {
  if (!e.target.dataset.shape) return;
  state.shape = e.target.dataset.shape;
  state.pick = null;
  syncAll(); updateInspect(); render();
});

$('dirSource').addEventListener('change', (e) => {
  state.dirSource = e.target.value;
  if (state.dirSource === 'upload') $('upload').click();
  else rebuildDirMap();
  syncAll();
});

$('upload').addEventListener('change', (e) => {
  if (e.target.files[0]) handleUpload(e.target.files[0]);
});

$('rot0').addEventListener('click', () => { state.rot = 0; syncAll(); render(); });
$('rot90').addEventListener('click', () => { state.rot = 90; syncAll(); render(); });
$('isoBtn').addEventListener('click', () => {
  const v = (state.roughU + state.roughV) / 2;
  state.roughU = state.roughV = Math.round(v * 100) / 100;
  syncAll(); render();
});
$('clearPick').addEventListener('click', () => { state.pick = null; updateInspect(); render(); });

$('presetRow').addEventListener('click', (e) => {
  const p = PRESETS[e.target.dataset.preset];
  if (!p) return;
  Object.assign(state, p);
  delete state.note;
  if (p.dirSource) rebuildDirMap();
  state.pick = null;
  syncAll(); updateInspect(); render();
});

// render() 内部已调用 updateInspect()，参数变化时采样点读数跟着刷新。
syncAll();
rebuildDirMap();
render();
