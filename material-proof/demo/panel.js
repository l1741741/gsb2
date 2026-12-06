// One proof panel: a canvas with its own WebGL2 context and a normal +
// roughness texture pair from one pyramid. Two panels render side by side
// with identical uniforms, so only the pyramid contents can differ.

import {
  compileProgram,
  createGlContext,
  deleteTexture,
  setAutomaticLevel,
  setFixedLevel,
  uploadPyramidTexture,
} from './glutil.js';
import { FRAGMENT_SHADER, VERTEX_SHADER } from './shaders.js';

export class ProofPanel {
  constructor(canvas, label) {
    this.canvas = canvas;
    this.label = label;
    this.gl = createGlContext(canvas);
    this.program = compileProgram(this.gl, VERTEX_SHADER, FRAGMENT_SHADER);
    // Per-panel byte caches keyed by level; the pyramid objects themselves are
    // shared between the two panels and stay free of GL/browser state.
    this.byteCache = new Map();
    this.locations = {
      position: this.gl.getAttribLocation(this.program, 'aPosition'),
      quadScale: this.gl.getUniformLocation(this.program, 'uQuadScale'),
      normalMap: this.gl.getUniformLocation(this.program, 'uNormalMap'),
      roughnessMap: this.gl.getUniformLocation(this.program, 'uRoughnessMap'),
      lightDir: this.gl.getUniformLocation(this.program, 'uLightDir'),
      viewDir: this.gl.getUniformLocation(this.program, 'uViewDir'),
      baseColor: this.gl.getUniformLocation(this.program, 'uBaseColor'),
      baseReflectivity: this.gl.getUniformLocation(this.program, 'uBaseReflectivity'),
      exposure: this.gl.getUniformLocation(this.program, 'uExposure'),
      mode: this.gl.getUniformLocation(this.program, 'uMode'),
      fixedLod: this.gl.getUniformLocation(this.program, 'uFixedLod'),
      maxLod: this.gl.getUniformLocation(this.program, 'uMaxLod'),
    };
    this.vao = this.gl.createVertexArray();
    this.gl.bindVertexArray(this.vao);
    const buffer = this.gl.createBuffer();
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, buffer);
    this.gl.bufferData(
      this.gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      this.gl.STATIC_DRAW,
    );
    this.gl.enableVertexAttribArray(this.locations.position);
    this.gl.vertexAttribPointer(this.locations.position, 2, this.gl.FLOAT, false, 0, 0);
    this.normalTexture = null;
    this.roughnessTexture = null;
    this.pyramid = null;
    this.mode = 'auto';
    this.fixedLod = 0;
  }

  setPyramid(pyramid) {
    const gl = this.gl;
    if (this.normalTexture) deleteTexture(gl, this.normalTexture);
    if (this.roughnessTexture) deleteTexture(gl, this.roughnessTexture);
    this.byteCache = new Map();
    this.pyramid = pyramid;
    this.normalTexture = uploadPyramidTexture(gl, pyramid, 'normal', this.byteCache);
    this.roughnessTexture = uploadPyramidTexture(gl, pyramid, 'roughness', this.byteCache);
    this.applySampling();
  }

  setMode(mode, fixedLod = 0) {
    this.mode = mode;
    this.fixedLod = fixedLod;
    this.applySampling();
  }

  applySampling() {
    if (!this.pyramid) return;
    const maxLevel = this.pyramid.levels.length - 1;
    for (const texture of [this.normalTexture, this.roughnessTexture]) {
      if (this.mode === 'fixed') {
        setFixedLevel(this.gl, texture, Math.min(this.fixedLod, maxLevel));
      } else {
        setAutomaticLevel(this.gl, texture, maxLevel);
      }
    }
  }

  // `zoom` scales the textured quad so both panels share one virtual camera.
  render(settings) {
    const gl = this.gl;
    if (!this.pyramid) return;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.normalTexture);
    gl.uniform1i(this.locations.normalMap, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.roughnessTexture);
    gl.uniform1i(this.locations.roughnessMap, 1);

    gl.uniform2f(this.locations.quadScale, settings.zoomX, settings.zoomY);
    gl.uniform3fv(this.locations.lightDir, settings.lightDir);
    gl.uniform3fv(this.locations.viewDir, settings.viewDir);
    gl.uniform3fv(this.locations.baseColor, settings.baseColor);
    gl.uniform1f(this.locations.baseReflectivity, settings.baseReflectivity);
    gl.uniform1f(this.locations.exposure, settings.exposure);
    gl.uniform1i(this.locations.mode, this.mode === 'fixed' ? 1 : 0);
    gl.uniform1f(this.locations.fixedLod, this.fixedLod);
    gl.uniform1f(this.locations.maxLod, this.pyramid.levels.length - 1);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  // Read back the currently displayed frame for the pixel-level diff view.
  readPixels() {
    const gl = this.gl;
    const pixels = new Uint8Array(this.canvas.width * this.canvas.height * 4);
    gl.readPixels(0, 0, this.canvas.width, this.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return pixels;
  }
}
