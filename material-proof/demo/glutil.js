// WebGL2 helpers shared by the two proof panels. Everything runs offline:
// no external scripts, fonts or textures.

import { encodeNormalBytes, encodeRoughnessBytes } from '../src/encode.js';

export function createGlContext(canvas) {
  const gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true });
  if (!gl) {
    throw new Error('WebGL2 is required for the material proof page');
  }
  gl.clearColor(0.05, 0.05, 0.06, 1);
  return gl;
}

export function compileProgram(gl, vertexSource, fragmentSource) {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`program link failed: ${log}`);
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  return program;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}\n${source}`);
  }
  return shader;
}

// Upload one pyramid (all mip levels) as a single WebGL2 texture. Each level
// is supplied explicitly so the GPU stores exactly the CPU pyramid instead of
// regenerating its own box-filtered chain. `byteCache` is a per-panel Map that
// memoises the encoded bytes so a normal and roughness upload of one level
// shares the encoding work without mutating the shared pyramid objects.
export function uploadPyramidTexture(gl, pyramid, kind, byteCache) {
  const level0 = pyramid.levels[0];
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  const internalFormat = kind === 'normal' ? gl.RGB8 : gl.R8;
  const format = kind === 'normal' ? gl.RGB : gl.RED;
  for (const level of pyramid.levels) {
    let bytes = byteCache.get(level);
    if (!bytes) {
      bytes = {
        normal: encodeNormalBytes(level),
        roughness: encodeRoughnessBytes(level),
      };
      byteCache.set(level, bytes);
    }
    const data = kind === 'normal' ? bytes.normal : bytes.roughness;
    gl.texImage2D(
      gl.TEXTURE_2D,
      level.level,
      internalFormat,
      level.width,
      level.height,
      0,
      format,
      gl.UNSIGNED_BYTE,
      data,
    );
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return texture;
}

// Fixed-level view forces one explicit mip, magnified with nearest filtering
// so individual coarse texels stay readable.
export function setFixedLevel(gl, texture, level) {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, level);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, level);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_LOD, level);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, level);
}

// Automatic view lets the hardware choose the level from screen-space
// derivatives, matching what a real material sampler would do.
export function setAutomaticLevel(gl, texture, maxLevel) {
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, maxLevel);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_LOD, 0);
  gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, maxLevel);
}

export function deleteTexture(gl, texture) {
  gl.deleteTexture(texture);
}
