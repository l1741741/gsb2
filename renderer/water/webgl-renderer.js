import { VERTEX_SOURCE, FRAGMENT_SOURCE } from './shaders.js';
import { encodeFlow, encodeScalar } from './flowfield.js';

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`shader compile failed: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

function createProgram(gl, vertexSource, fragmentSource) {
  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
}

// WebGL renderer for the water proof scene. Top-down fixed camera: one
// full-screen quad, grids bound as textures. Grid row 0 is uploaded to the
// top of the texture (UNPACK_FLIP_Y), matching the on-screen layout.
export class WaterRenderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, antialias: true });
    if (!gl) throw new Error('WebGL is not available in this browser');
    this.gl = gl;
    this.program = createProgram(gl, VERTEX_SOURCE, FRAGMENT_SOURCE);
    gl.useProgram(this.program);

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(this.program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    this.uniforms = {};
    for (const name of [
      'uMaskTex', 'uDepthTex', 'uFlowTex', 'uNoiseTex',
      'uPhase', 'uFlowScale', 'uDepthMax', 'uDepthRef',
      'uFoamMin', 'uFoamMax', 'uFoamEnabled', 'uNoiseTiles',
    ]) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }
    this.textures = {};
  }

  #makeTexture(unit, uniformName, { width, height, data, format, repeat }) {
    const { gl } = this;
    const previous = this.textures[uniformName];
    if (previous) gl.deleteTexture(previous);
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, gl.UNSIGNED_BYTE, data);
    const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.uniform1i(this.uniforms[uniformName], unit);
    this.textures[uniformName] = texture;
  }

  // grids: { mask, depth, flow, depthMax, maxSpeed, noise: {data, size} }
  setGrids({ mask, depth, flow, depthMax, maxSpeed, noise }) {
    const { gl } = this;
    this.#makeTexture(0, 'uMaskTex', {
      width: mask.width, height: mask.height,
      data: encodeScalar(mask, 1), format: gl.LUMINANCE, repeat: false,
    });
    this.#makeTexture(1, 'uDepthTex', {
      width: depth.width, height: depth.height,
      data: encodeScalar(depth, depthMax), format: gl.LUMINANCE, repeat: false,
    });
    this.#makeTexture(2, 'uFlowTex', {
      width: flow.width, height: flow.height,
      data: encodeFlow(flow, maxSpeed), format: gl.RGB, repeat: false,
    });
    this.#makeTexture(3, 'uNoiseTex', {
      width: noise.size, height: noise.size,
      data: noise.data, format: gl.LUMINANCE, repeat: true,
    });
  }

  // params: { phase, flowScale, depthMax, depthRef, foamMin, foamMax,
  //           foamEnabled, noiseTiles: [x, y] }
  render(params) {
    const { gl, uniforms } = this;
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    gl.uniform1f(uniforms.uPhase, params.phase);
    gl.uniform1f(uniforms.uFlowScale, params.flowScale);
    gl.uniform1f(uniforms.uDepthMax, params.depthMax);
    gl.uniform1f(uniforms.uDepthRef, params.depthRef);
    gl.uniform1f(uniforms.uFoamMin, params.foamMin);
    gl.uniform1f(uniforms.uFoamMax, params.foamMax);
    gl.uniform1f(uniforms.uFoamEnabled, params.foamEnabled ? 1 : 0);
    gl.uniform2f(uniforms.uNoiseTiles, params.noiseTiles[0], params.noiseTiles[1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
