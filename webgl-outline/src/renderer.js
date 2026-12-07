// WebGL2 outline proofing renderer.
//
// Frame structure:
//   1. Opaque scene pass into a multisampled FBO (color + depth).
//   2. Resolve the depth into a sampled texture the edge shader can read.
//   3. Edge quads for selected parts; each fragment compares its depth with
//      the scene depth and draws visible / occluded styles accordingly.
//
// All buffers are created once per part; resizing only reallocates the FBO.

import { buildEdgeGeometry } from './geometry.js';
import { normalizeColor } from './color.js';
import { SCENE_VERT, SCENE_FRAG, EDGE_VERT, EDGE_FRAG } from './shaders.js';

const DEPTH_BIAS = 0.0008;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

function createProgram(gl, vertexSource, fragmentSource) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`program link failed: ${log}`);
  }
  return program;
}

function uniformLocations(gl, program, names) {
  const locations = {};
  for (const name of names) locations[name] = gl.getUniformLocation(program, name);
  return locations;
}

export class OutlineRenderer {
  constructor(canvas, options = {}) {
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
    });
    if (!gl) throw new Error('WebGL2 is required for the outline proof page');
    this.gl = gl;
    this.canvas = canvas;
    this.samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
    this.parts = [];
    this.selection = new Set();
    this.settings = {
      visibleColor: normalizeColor('#4cc9f0'),
      hiddenColor: normalizeColor('#ff5d5d'),
      lineWidth: 3,
      showHidden: true,
      hiddenDashed: true,
      dashLength: 8,
    };
    // Optional per-part override for the visible-edge color; absent entries
    // fall back to settings.visibleColor.
    this.visibleColorByPart = new Map();
    this.#createPrograms();
    this.#createFramebuffers();
  }

  setParts(parts) {
    this.parts = parts.map((part) => this.#uploadPart(part));
  }

  setSelection(ids) {
    this.selection = new Set(ids);
  }

  updateSettings(patch) {
    for (const key of Object.keys(patch)) {
      if (key in this.settings) this.settings[key] = patch[key];
    }
  }

  // CSS pixel dimensions plus the current device pixel ratio.
  resize(cssWidth, cssHeight, devicePixelRatio) {
    const dpr = Math.max(1, devicePixelRatio || 1);
    const width = Math.max(1, Math.round(cssWidth * dpr));
    const height = Math.max(1, Math.round(cssHeight * dpr));
    if (this.canvas.width === width && this.canvas.height === height) return;
    this.canvas.width = width;
    this.canvas.height = height;
    this.#createFramebuffers();
  }

  render(viewProj) {
    const gl = this.gl;
    const { width, height } = this.canvas;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);
    gl.clearColor(0.075, 0.11, 0.15, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.sceneProgram);
    gl.uniformMatrix4fv(this.sceneUniforms.uViewProj, false, viewProj);
    for (const part of this.parts) {
      gl.bindVertexArray(part.vao);
      gl.uniformMatrix4fv(this.sceneUniforms.uModel, false, part.model);
      gl.uniform3fv(this.sceneUniforms.uColor, part.colorRgb);
      gl.drawElements(gl.TRIANGLES, part.indexCount, gl.UNSIGNED_INT, 0);
    }

    // Resolve multisampled depth into the sampled texture, and color into
    // the default framebuffer so the page shows the antialiased scene.
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.sceneFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.depthFbo);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height,
      gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.sceneFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height,
      gl.COLOR_BUFFER_BIT, gl.LINEAR);

    this.#renderEdges(viewProj, width, height);
  }

  #renderEdges(viewProj, width, height) {
    const gl = this.gl;
    if (this.selection.size === 0) return;
    const {
      visibleColor, hiddenColor, lineWidth, showHidden, hiddenDashed, dashLength,
    } = this.settings;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.edgeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.depthTexture);
    gl.uniform1i(this.edgeUniforms.uDepth, 0);
    gl.uniformMatrix4fv(this.edgeUniforms.uViewProj, false, viewProj);
    gl.uniform2f(this.edgeUniforms.uViewport, width, height);
    // The shader offsets in physical pixels; multiply the CSS width by DPR
    // here so the on-screen width always matches the UI control.
    const dpr = width / (this.canvas.clientWidth || width);
    gl.uniform1f(this.edgeUniforms.uLineWidth, lineWidth * dpr);
    gl.uniform3fv(this.edgeUniforms.uVisibleColor, visibleColor);
    gl.uniform3fv(this.edgeUniforms.uHiddenColor, hiddenColor);
    gl.uniform1f(this.edgeUniforms.uDepthBias, DEPTH_BIAS);
    gl.uniform1i(this.edgeUniforms.uShowHidden, showHidden ? 1 : 0);
    gl.uniform1i(this.edgeUniforms.uDashed, hiddenDashed ? 1 : 0);
    gl.uniform1f(this.edgeUniforms.uDashLength, dashLength * dpr);
    // The default framebuffer has no depth attachment; occlusion is decided
    // per fragment against the resolved depth texture in the shader.
    gl.disable(gl.DEPTH_TEST);

    // Edge quads are drawn without depth testing: the framebuffer has no
    // depth attachment and occlusion is resolved in-shader. Parts draw in
    // scene order, so a coincident seam of two touching selected parts is
    // colored by the later part deterministically instead of z-fighting.
    const selected = this.parts.filter((part) => this.selection.has(part.id));
    for (const part of selected) {
      gl.bindVertexArray(part.edgeVao);
      gl.uniformMatrix4fv(this.edgeUniforms.uModel, false, part.model);
      const override = this.visibleColorByPart.get(part.id);
      gl.uniform3fv(this.edgeUniforms.uVisibleColor, override ?? visibleColor);
      gl.drawElements(gl.TRIANGLES, part.edgeIndexCount, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);
  }

  #uploadPart(part) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, part.mesh.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    const indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, part.mesh.indices, gl.STATIC_DRAW);

    const edge = buildEdgeGeometry(part.mesh);
    const edgeVao = gl.createVertexArray();
    gl.bindVertexArray(edgeVao);
    const edgeBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, edge.vertices, gl.STATIC_DRAW);
    const stride = edge.stride * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 6 * 4);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 7 * 4);
    const edgeIndexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, edgeIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, edge.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    return {
      ...part,
      colorRgb: normalizeColor(part.color),
      vao,
      indexCount: part.mesh.indices.length,
      edgeVao,
      edgeIndexCount: edge.indices.length,
    };
  }

  #createPrograms() {
    const gl = this.gl;
    this.sceneProgram = createProgram(gl, SCENE_VERT, SCENE_FRAG);
    this.sceneUniforms = uniformLocations(gl, this.sceneProgram,
      ['uModel', 'uViewProj', 'uColor']);
    this.edgeProgram = createProgram(gl, EDGE_VERT, EDGE_FRAG);
    this.edgeUniforms = uniformLocations(gl, this.edgeProgram, [
      'uModel', 'uViewProj', 'uViewport', 'uLineWidth', 'uDepth',
      'uVisibleColor', 'uHiddenColor', 'uDepthBias',
      'uShowHidden', 'uDashed', 'uDashLength',
    ]);
  }

  #createFramebuffers() {
    const gl = this.gl;
    const { width, height } = this.canvas;

    if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
    if (this.colorTexture) gl.deleteRenderbuffer(this.colorTexture);
    if (this.depthRenderbuffer) gl.deleteRenderbuffer(this.depthRenderbuffer);
    if (this.depthFbo) gl.deleteFramebuffer(this.depthFbo);
    if (this.depthTexture) gl.deleteTexture(this.depthTexture);

    this.sceneFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    this.colorTexture = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.colorTexture);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples,
      gl.RGBA8, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
      gl.RENDERBUFFER, this.colorTexture);
    this.depthRenderbuffer = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthRenderbuffer);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER,
      this.samples, gl.DEPTH_COMPONENT24, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT,
      gl.RENDERBUFFER, this.depthRenderbuffer);

    this.depthTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.depthTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, width, height, 0,
      gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.depthFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.depthFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT,
      gl.TEXTURE_2D, this.depthTexture, 0);

    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`framebuffer incomplete: 0x${status.toString(16)}`);
    }
  }
}
