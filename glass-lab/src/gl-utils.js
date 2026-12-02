// WebGL2 基础设施：程序、几何上传、纹理、FBO。全部零依赖。

import {
  MESH_VS, LIT_FS, UNLIT_FS, MASK_FS, FULLSCREEN_VS, BLIT_FS, GLASS_FS, LINE_VS, LINE_FS,
} from './shaders.js';

export function createProgram(gl, vsSource, fsSource) {
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`Shader compile error:\n${log}\n--- source ---\n${src}`);
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSource);
  const fs = compile(gl.FRAGMENT_SHADER, fsSource);
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`Program link error: ${gl.getProgramInfoLog(p)}`);
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  const locs = new Map();
  return {
    program: p,
    use() { gl.useProgram(p); },
    loc(name) {
      if (!locs.has(name)) locs.set(name, gl.getUniformLocation(p, name));
      return locs.get(name);
    },
  };
}

export function createPrograms(gl) {
  return {
    lit: createProgram(gl, MESH_VS, LIT_FS),
    unlit: createProgram(gl, MESH_VS, UNLIT_FS),
    mask: createProgram(gl, MESH_VS, MASK_FS),
    blit: createProgram(gl, FULLSCREEN_VS, BLIT_FS),
    glass: createProgram(gl, MESH_VS, GLASS_FS),
    line: createProgram(gl, LINE_VS, LINE_FS),
  };
}

// ---------------------------------------------------------------------------
// 几何：{ positions:number[], normals:number[], uvs:number[], indices?:number[] }
// ---------------------------------------------------------------------------

export function planeGeometry(w, h) {
  const hw = w / 2, hh = h / 2;
  return {
    positions: [-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    indices: [0, 1, 2, 0, 2, 3],
  };
}

export function boxGeometry(w, h, d) {
  const x = w / 2, y = h / 2, z = d / 2;
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  // 每个面 4 顶点（独立法线），UV 0..1
  const faces = [
    { n: [0, 0, 1], v: [[-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]] },
    { n: [0, 0, -1], v: [[x, -y, -z], [-x, -y, -z], [-x, y, -z], [x, y, -z]] },
    { n: [1, 0, 0], v: [[x, -y, z], [x, -y, -z], [x, y, -z], [x, y, z]] },
    { n: [-1, 0, 0], v: [[-x, -y, -z], [-x, -y, z], [-x, y, z], [-x, y, -z]] },
    { n: [0, 1, 0], v: [[-x, y, z], [x, y, z], [x, y, -z], [-x, y, -z]] },
    { n: [0, -1, 0], v: [[-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]] },
  ];
  for (const f of faces) {
    const base = positions.length / 3;
    for (let i = 0; i < 4; i++) {
      positions.push(...f.v[i]);
      normals.push(...f.n);
      uvs.push(i === 0 || i === 3 ? 0 : 1, i < 2 ? 0 : 1);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, uvs, indices };
}

export function sphereGeometry(radius, segU = 28, segV = 18) {
  const positions = [], normals = [], uvs = [], indices = [];
  for (let iv = 0; iv <= segV; iv++) {
    const v = iv / segV;
    const phi = v * Math.PI; // 0..π
    for (let iu = 0; iu <= segU; iu++) {
      const u = iu / segU;
      const theta = u * Math.PI * 2;
      const nx = Math.sin(phi) * Math.cos(theta);
      const ny = Math.cos(phi);
      const nz = Math.sin(phi) * Math.sin(theta);
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(u, 1 - v);
    }
  }
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const a = iv * (segU + 1) + iu;
      const b = a + segU + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions, normals, uvs, indices };
}

export function cylinderGeometry(rTop, rBottom, height, seg = 28, caps = true) {
  const positions = [], normals = [], uvs = [], indices = [];
  const hh = height / 2;
  for (let i = 0; i <= seg; i++) {
    const u = i / seg;
    const a = u * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    // 侧面法线（按锥度修正）
    const ny = (rBottom - rTop) / height;
    const nl = Math.hypot(ca, ny, sa) || 1;
    const nx = ca / nl, nyn = ny / nl, nz = sa / nl;
    positions.push(rBottom * ca, -hh, rBottom * sa);
    normals.push(nx, nyn, nz); uvs.push(u, 0);
    positions.push(rTop * ca, hh, rTop * sa);
    normals.push(nx, nyn, nz); uvs.push(u, 1);
  }
  for (let i = 0; i < seg; i++) {
    const a = i * 2;
    indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  if (caps) {
    // 顶盖
    let center = positions.length / 3;
    positions.push(0, hh, 0); normals.push(0, 1, 0); uvs.push(0.5, 0.5);
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      positions.push(rTop * Math.cos(a), hh, rTop * Math.sin(a));
      normals.push(0, 1, 0);
      uvs.push(0.5 + 0.5 * Math.cos(a), 0.5 + 0.5 * Math.sin(a));
    }
    for (let i = 0; i < seg; i++) indices.push(center, center + i + 2, center + i + 1);
    // 底盖
    center = positions.length / 3;
    positions.push(0, -hh, 0); normals.push(0, -1, 0); uvs.push(0.5, 0.5);
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      positions.push(rBottom * Math.cos(a), -hh, rBottom * Math.sin(a));
      normals.push(0, -1, 0);
      uvs.push(0.5 + 0.5 * Math.cos(a), 0.5 + 0.5 * Math.sin(a));
    }
    for (let i = 0; i < seg; i++) indices.push(center, center + i + 1, center + i + 2);
  }
  return { positions, normals, uvs, indices };
}

export function coneGeometry(radius, height, seg = 28) {
  return cylinderGeometry(0, radius, height, seg, true);
}

export function torusGeometry(R, r, segU = 36, segV = 16) {
  const positions = [], normals = [], uvs = [], indices = [];
  for (let iv = 0; iv <= segV; iv++) {
    const v = iv / segV;
    const pv = v * Math.PI * 2;
    const cp = Math.cos(pv), sp = Math.sin(pv);
    for (let iu = 0; iu <= segU; iu++) {
      const u = iu / segU;
      const tu = u * Math.PI * 2;
      const ct = Math.cos(tu), st = Math.sin(tu);
      const nx = cp * ct, ny = sp, nz = cp * st;
      positions.push((R + r * cp) * ct, r * sp, (R + r * cp) * st);
      normals.push(nx, ny, nz);
      uvs.push(u, v);
    }
  }
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const a = iv * (segU + 1) + iu;
      const b = a + segU + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions, normals, uvs, indices };
}

// 上传几何为 VAO；返回可绘制句柄
export function uploadGeometry(gl, geo) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const mkBuffer = (data, location, size) => {
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    return buf;
  };
  mkBuffer(geo.positions, 0, 3);
  mkBuffer(geo.normals, 1, 3);
  mkBuffer(geo.uvs, 2, 2);
  let indexed = false;
  let indexType = gl.UNSIGNED_SHORT;
  let count = geo.positions.length / 3;
  if (geo.indices) {
    indexed = true;
    const use32 = geo.indices.some((i) => i > 65535);
    indexType = use32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    const idxData = use32 ? new Uint32Array(geo.indices) : new Uint16Array(geo.indices);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxData, gl.STATIC_DRAW);
    count = geo.indices.length;
  }
  gl.bindVertexArray(null);
  return { vao, count, indexed, indexType };
}

export function createFullscreenTriangle(gl) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  return { vao, count: 3 };
}

// 2D canvas（已 putImageData 或绘制文字）→ 纹理；自动生成 mipmap
export function uploadCanvasTexture(gl, canvas, { mipmap = true, flipY = true } = {}) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (mipmap) gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

export function createColorTexture(gl, w, h) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export function createDepthTexture(gl, w, h) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export function createFBO(gl, { color = null, depth = null } = {}) {
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  if (color) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
  if (depth) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error(`Framebuffer incomplete: 0x${status.toString(16)}`);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return fbo;
}
