// 渲染管线：
//   pass 1  不透明场景（不含玻璃）→ sceneColor + sceneDepth
//   pass 2  玻璃四边形 → coverage 掩码 + glassDepth（同相机/同视口）
//   pass 3  blit 场景到目标，再用 GLASS_FS 合成玻璃（掩码/深度门控卷积）
// 目标可以是屏幕 canvas（output:'canvas'）或离屏 composite FBO（测量/导出）。

import { createPrograms, createColorTexture, createDepthTexture, createFBO, createFullscreenTriangle } from './gl-utils.js';
import { LIGHTS } from './spec.js';

export class Pipeline {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: true,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('当前浏览器/环境不支持 WebGL2');
    this.canvas = canvas;
    this.gl = gl;
    this.programs = createPrograms(gl);
    this.fsTri = createFullscreenTriangle(gl);
    this.scene = null;
    this.w = 0;
    this.h = 0;
    this.targets = null;
  }

  setScene(scene) { this.scene = scene; }

  ensureSize(w, h) {
    if (this.w === w && this.h === h && this.targets) return;
    const gl = this.gl;
    if (this.targets) {
      for (const t of [this.targets.sceneColor, this.targets.sceneDepth, this.targets.maskColor, this.targets.maskDepth, this.targets.outColor]) {
        gl.deleteTexture(t);
      }
      for (const f of [this.targets.sceneFBO, this.targets.maskFBO, this.targets.outFBO]) {
        gl.deleteFramebuffer(f);
      }
    }
    const sceneColor = createColorTexture(gl, w, h);
    const sceneDepth = createDepthTexture(gl, w, h);
    const maskColor = createColorTexture(gl, w, h);
    const maskDepth = createDepthTexture(gl, w, h);
    const outColor = createColorTexture(gl, w, h);
    this.targets = {
      sceneColor, sceneDepth,
      sceneFBO: createFBO(gl, { color: sceneColor, depth: sceneDepth }),
      maskColor, maskDepth,
      maskFBO: createFBO(gl, { color: maskColor, depth: maskDepth }),
      outColor,
      outFBO: createFBO(gl, { color: outColor }),
    };
    this.w = w; this.h = h;
  }

  _setLights(p) {
    const gl = this.gl;
    gl.uniform3fv(p.loc('uLightPos1'), LIGHTS.key.pos);
    gl.uniform3fv(p.loc('uLightColor1'), LIGHTS.key.color.map((c, i) => c * LIGHTS.key.intensity * (i === 0 ? 1 : 1)));
    gl.uniform3fv(p.loc('uLightPos2'), LIGHTS.fill.pos);
    gl.uniform3fv(p.loc('uLightColor2'), LIGHTS.fill.color.map((c) => c * LIGHTS.fill.intensity));
    gl.uniform3fv(p.loc('uAmbient'), LIGHTS.ambient);
    gl.uniform3fv(p.loc('uCamPos'), this._camEye);
  }

  _drawMesh(m, vp) {
    const gl = this.gl;
    const p = this.programs[m.program] ?? this.programs.lit;
    p.use();
    gl.uniformMatrix4fv(p.loc('uVP'), false, vp);
    gl.uniformMatrix4fv(p.loc('uModel'), false, m.model);
    gl.bindVertexArray(m.gpu.vao);
    if (m.program === 'unlit') {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, m.map);
      gl.uniform1i(p.loc('uMap'), 0);
      gl.uniform3fv(p.loc('uTint'), m.tint);
    } else {
      gl.uniform3fv(p.loc('uColor'), m.color);
      gl.uniform1f(p.loc('uRough'), m.rough);
      gl.uniform1f(p.loc('uGrid'), m.grid);
      gl.uniform4fv(p.loc('uGlow'), m.glow);
      gl.uniform3fv(p.loc('uGlowColor'), m.glowColor);
      this._setLights(p);
      if (m.map) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, m.map);
        gl.uniform1i(p.loc('uMap'), 0);
        gl.uniform1i(p.loc('uUseMap'), 1);
      } else {
        gl.uniform1i(p.loc('uUseMap'), 0);
      }
    }
    if (m.gpu.indexed) {
      gl.drawElements(gl.TRIANGLES, m.gpu.count, m.gpu.indexType, 0);
    } else {
      gl.drawArrays(gl.TRIANGLES, 0, m.gpu.count);
    }
  }

  render({ camera, material, width, height, output = 'canvas', scale = 1, showOutline = false }) {
    if (!this.scene) throw new Error('scene not set');
    this.ensureSize(width, height);
    const gl = this.gl;
    const T = this.targets;
    this._camEye = camera.eye;
    const vp = camera.vp;

    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);

    // ---- pass 1：不透明场景（无玻璃） -------------------------------------
    gl.bindFramebuffer(gl.FRAMEBUFFER, T.sceneFBO);
    gl.viewport(0, 0, width, height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.clearColor(0.051, 0.078, 0.125, 1); // #0d1420
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    for (const m of this.scene.meshes) this._drawMesh(m, vp);

    // ---- pass 2：玻璃覆盖掩码 + 玻璃深度 ----------------------------------
    const isGlass = material.kind === 'glass';
    if (isGlass) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, T.maskFBO);
      gl.viewport(0, 0, width, height);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const mp = this.programs.mask;
      mp.use();
      gl.uniformMatrix4fv(mp.loc('uVP'), false, vp);
      gl.uniformMatrix4fv(mp.loc('uModel'), false, this.scene.glass.model);
      gl.bindVertexArray(this.scene.glass.gpu.vao);
      gl.drawElements(gl.TRIANGLES, this.scene.glass.gpu.count, this.scene.glass.gpu.indexType, 0);
    }

    // ---- pass 3：合成到目标 ------------------------------------------------
    if (output === 'canvas') {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, T.outFBO);
    }
    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    const bp = this.programs.blit;
    bp.use();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, T.sceneColor);
    gl.uniform1i(bp.loc('uScene'), 0);
    gl.bindVertexArray(this.fsTri.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (isGlass) {
      const gp = this.programs.glass;
      gp.use();
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, T.sceneColor);
      gl.uniform1i(gp.loc('uScene'), 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, T.sceneDepth);
      gl.uniform1i(gp.loc('uSceneDepth'), 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, T.maskColor);
      gl.uniform1i(gp.loc('uMask'), 2);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, T.maskDepth);
      gl.uniform1i(gp.loc('uGlassDepth'), 3);

      gl.uniformMatrix4fv(gp.loc('uVP'), false, vp);
      gl.uniform2f(gp.loc('uRes'), width, height);
      gl.uniform3fv(gp.loc('uCamPos'), camera.eye);
      gl.uniform3fv(gp.loc('uLightPos1'), LIGHTS.key.pos);
      gl.uniform3fv(gp.loc('uLightColor1'), LIGHTS.key.color.map((c) => c * LIGHTS.key.intensity));
      gl.uniform3fv(gp.loc('uLightPos2'), LIGHTS.fill.pos);
      gl.uniform3fv(gp.loc('uLightColor2'), LIGHTS.fill.color.map((c) => c * LIGHTS.fill.intensity));

      const radiusPx = material.radiusCss * scale;
      gl.uniform1f(gp.loc('uRadiusPx'), radiusPx);
      gl.uniform1f(gp.loc('uSigmaPx'), Math.max(radiusPx * material.sigmaFactor, 0.75));
      gl.uniform1i(gp.loc('uTaps'), material.taps);
      gl.uniform1f(gp.loc('uScatter'), material.scatter);
      gl.uniform3fv(gp.loc('uTint'), material.tint);
      gl.uniform3fv(gp.loc('uMilk'), material.milk);
      gl.uniform1f(gp.loc('uRefr'), material.refr);
      gl.uniform1f(gp.loc('uRough'), material.rough);
      gl.uniform1f(gp.loc('uReflect'), material.reflect);
      gl.uniform1f(gp.loc('uEdgeAmt'), material.edge);

      gl.bindVertexArray(this.scene.glass.gpu.vao);
      gl.drawElements(gl.TRIANGLES, this.scene.glass.gpu.count, this.scene.glass.gpu.indexType, 0);
    }

    // ---- 调试：玻璃覆盖边界（仅屏幕输出，导出/测量不带） -------------------
    if (showOutline && output === 'canvas') {
      const lp = this.programs.line;
      lp.use();
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniformMatrix4fv(lp.loc('uVP'), false, vp);
      gl.uniformMatrix4fv(lp.loc('uModel'), false, this.scene.glass.model);
      gl.uniform4f(lp.loc('uColor'), 0.35, 0.92, 1.0, 0.95);
      gl.bindVertexArray(this.scene.glass.edgeVao);
      gl.drawArrays(gl.LINE_LOOP, 0, 4);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(null);
    return { width, height };
  }

  // 回读离屏合成结果（行序：左下原点，与 readPixels 一致）
  readComposite() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.targets.outFBO);
    const buf = new Uint8Array(this.w * this.h * 4);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  }

  readRect(x, y, w, h) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.targets.outFBO);
    const buf = new Uint8Array(w * h * 4);
    gl.readPixels(Math.round(x), Math.round(y), Math.round(w), Math.round(h), gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  }

  readMask() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.targets.maskFBO);
    const buf = new Uint8Array(this.w * this.h * 4);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  }
}
