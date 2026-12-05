/*!
 * ProofViewer —— 单 WebGL2 画布、左右两个 scissor 视口的 A/B 校样查看器。
 *
 * 左右共用同一套相机参数（距离/FOV）与同一阈值，区别只在绑定的纹理链：
 *   左 = 普通盒式缩小链，右 = 覆盖率校正链。
 *
 * 不依赖硬件自动 mipmap：每一级是独立纹理，由相机距离在 CPU 上按各级
 * 实际尺寸插值出连续 lodF，着色器在相邻两级间线性混合（等价 trilinear，
 * 且与我们非标准的 ceil 对半尺寸链精确对齐）。锁定级别时 lodF 固定为整数。
 *
 * 贴图行序：管线图像第 0 行是 PNG 顶部行；顶点 UV 做了上下反转，
 * 使第 0 行显示在卡片上方（与 Canvas/PNG 约定一致）。
 */
(function (global) {
  'use strict';

  const VERT_SRC = `#version 300 es
  in vec2 aPos;
  in vec2 aUv;
  uniform mat4 uMVP;
  out vec2 vUv;
  void main() {
    vUv = aUv;
    gl_Position = uMVP * vec4(aPos, 0.0, 1.0);
  }`;

  const FRAG_SRC = `#version 300 es
  precision highp float;
  in vec2 vUv;
  uniform sampler2D uTexA;
  uniform sampler2D uTexB;
  uniform float uMix;        // A->B 混合系数
  uniform float uThreshold;  // 0..1，alpha >= 阈值 视为通过
  uniform int uMode;         // 0=阈值裁切 1=Alpha混合 2=通过掩码
  uniform int uBg;           // 1=仅画棋盘背景
  uniform float uGrid;
  uniform vec2 uLevelSize;
  out vec4 outColor;

  vec3 checker(vec2 fc) {
    float cell = 16.0; // 设备像素
    float chk = mod(floor(fc.x / cell) + floor(fc.y / cell), 2.0);
    return mix(vec3(0.098, 0.108, 0.128), vec3(0.150, 0.162, 0.190), chk);
  }

  void main() {
    vec3 bg = checker(gl_FragCoord.xy);
    if (uBg == 1) {
      outColor = vec4(bg, 1.0);
      return;
    }

    vec4 ca = texture(uTexA, vUv);
    vec4 cb = texture(uTexB, vUv);
    vec4 tex = mix(ca, cb, uMix);
    float passed = step(uThreshold, tex.a);

    if (uMode == 2) {
      // 通过掩码：青=通过，暗蓝=未通过（与像素统计同阈值）
      vec3 col = mix(vec3(0.10, 0.115, 0.145), vec3(0.30, 0.92, 0.82), passed);
      outColor = vec4(col, 1.0);
      return;
    }

    if (uMode == 1) {
      // 直接按 alpha 合成到棋盘背景，观察原始半透明边缘
      outColor = vec4(mix(bg, tex.rgb, clamp(tex.a, 0.0, 1.0)), 1.0);
      return;
    }

    // 0：GPU alpha test 风格裁切——未通过片段直接露出棋盘
    if (passed < 0.5) {
      outColor = vec4(bg, 1.0);
      return;
    }
    vec3 col = tex.rgb;
    if (uGrid > 0.5) {
      vec2 g = fract(vUv * uLevelSize);
      float d = min(min(g.x, 1.0 - g.x), min(g.y, 1.0 - g.y));
      float line = 1.0 - smoothstep(0.0, 0.07, d);
      col = mix(col, vec3(1.0, 0.82, 0.25), line * 0.45);
    }
    outColor = vec4(col, 1.0);
  }`;

  // ---------- 极简列主序 mat4 ----------
  function mat4Perspective(out, fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    const nf = 1 / (near - far);
    out[0] = f / aspect; out[1] = 0; out[2] = 0; out[3] = 0;
    out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0;
    out[8] = 0; out[9] = 0; out[10] = (far + near) * nf; out[11] = -1;
    out[12] = 0; out[13] = 0; out[14] = 2 * far * near * nf; out[15] = 0;
    return out;
  }
  function mat4Translate(out, x, y, z) {
    out[0] = 1; out[1] = 0; out[2] = 0; out[3] = 0;
    out[4] = 0; out[5] = 1; out[6] = 0; out[7] = 0;
    out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
    out[12] = x; out[13] = y; out[14] = z; out[15] = 1;
    return out;
  }
  function mat4Multiply(out, a, b) {
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        out[c * 4 + r] =
          a[r] * b[c * 4] +
          a[4 + r] * b[c * 4 + 1] +
          a[8 + r] * b[c * 4 + 2] +
          a[12 + r] * b[c * 4 + 3];
      }
    }
    return out;
  }
  const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('着色器编译失败：' + log);
    }
    return sh;
  }

  class ProofViewer {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance'
      });
      if (!gl) throw new Error('当前浏览器/环境不支持 WebGL2');
      this.gl = gl;
      this.fov = (42 * Math.PI) / 180;
      this.filter = 'linear';
      this.plainTex = [];
      this.correctedTex = [];
      this.sizes = null;
      this.baseAspect = 1;
      this.quadAspect = -1;
      this.f = { dist: 3.2, lock: null, threshold: 128, mode: 'cutout', grid: false };
      this.onHud = null;
      this.onContextLost = null;
      this._lastHudKey = '';
      this._lost = false;

      this._initProgram();
      this._initBuffers();

      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this._lost = true;
        if (this.onContextLost) this.onContextLost();
      });

      this._frame = this.frame.bind(this);
      this._raf = requestAnimationFrame(this._frame);
    }

    _initProgram() {
      const gl = this.gl;
      const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('WebGL 程序链接失败：' + gl.getProgramInfoLog(prog));
      }
      this.program = prog;
      this.loc = {
        aPos: gl.getAttribLocation(prog, 'aPos'),
        aUv: gl.getAttribLocation(prog, 'aUv'),
        uMVP: gl.getUniformLocation(prog, 'uMVP'),
        uTexA: gl.getUniformLocation(prog, 'uTexA'),
        uTexB: gl.getUniformLocation(prog, 'uTexB'),
        uMix: gl.getUniformLocation(prog, 'uMix'),
        uThreshold: gl.getUniformLocation(prog, 'uThreshold'),
        uMode: gl.getUniformLocation(prog, 'uMode'),
        uBg: gl.getUniformLocation(prog, 'uBg'),
        uGrid: gl.getUniformLocation(prog, 'uGrid'),
        uLevelSize: gl.getUniformLocation(prog, 'uLevelSize')
      };
    }

    _makeVAO(vertices) {
      const gl = this.gl;
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
      const stride = 4 * 4;
      if (this.loc.aPos >= 0) {
        gl.enableVertexAttribArray(this.loc.aPos);
        gl.vertexAttribPointer(this.loc.aPos, 2, gl.FLOAT, false, stride, 0);
      }
      if (this.loc.aUv >= 0) {
        gl.enableVertexAttribArray(this.loc.aUv);
        gl.vertexAttribPointer(this.loc.aUv, 2, gl.FLOAT, false, stride, 8);
      }
      return { vao, buf };
    }

    _initBuffers() {
      // 全屏背景三角形（clip 坐标），UV 占位
      this.bg = this._makeVAO([
        -1, -1, 0, 0, 1, -1, 1, 0, 1, 1, 1, 1,
        -1, -1, 0, 0, 1, 1, 1, 1, -1, 1, 0, 1
      ]);
      this.card = this._makeVAO(this._cardVertices(1));
      this.cardVAO = this.card.vao;
      this.cardBuf = this.card.buf;
      this.bgVAO = this.bg.vao;
    }

    /** 卡片几何：高 1 世界单位、宽 aspect；UV 上下反转以匹配图像行序。 */
    _cardVertices(aspect) {
      const L = -aspect / 2, R = aspect / 2, B = -0.5, T = 0.5;
      return [
        L, B, 0, 1, // 左下 -> 最后一行
        R, B, 1, 1,
        R, T, 1, 0, // 右上 -> 第 0 行
        L, B, 0, 1,
        R, T, 1, 0,
        L, T, 0, 0  // 左上 -> 第 0 行
      ];
    }

    _uploadQuad(aspect) {
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cardBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(this._cardVertices(aspect)), gl.DYNAMIC_DRAW);
    }

    _uploadTexture(img) {
      const gl = this.gl;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const f = this.filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
      gl.texImage2D(
        gl.TEXTURE_2D, 0, gl.RGBA,
        img.width, img.height, 0,
        gl.RGBA, gl.UNSIGNED_BYTE, img.data
      );
      return { tex, width: img.width, height: img.height };
    }

    _setChain(side, images) {
      const gl = this.gl;
      const old = this[side + 'Tex'];
      for (const t of old) gl.deleteTexture(t.tex);
      this[side + 'Tex'] = images.map((img) => this._uploadTexture(img));
      if (side === 'plain') {
        this.sizes = images.map((i) => ({ width: i.width, height: i.height }));
        this.baseAspect = images[0].width / images[0].height;
        this.quadAspect = -1; // 强制下一帧重建几何
      }
    }

    setPlain(images) { this._setChain('plain', images); }
    setCorrected(images) { this._setChain('corrected', images); }

    setFilter(mode) {
      this.filter = mode === 'nearest' ? 'nearest' : 'linear';
      const gl = this.gl;
      const f = this.filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
      for (const arr of [this.plainTex, this.correctedTex]) {
        for (const t of arr) {
          gl.bindTexture(gl.TEXTURE_2D, t.tex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
        }
      }
    }

    setState(patch) { Object.assign(this.f, patch); }

    /**
     * 由“每个基像素对应多少设备像素 k”求连续级别坐标。
     * 用各级真实尺寸的 log2 缩减比做插值，避免 ceil 对半链的尺寸偏差。
     */
    _lodFromK(k) {
      const s = this.sizes;
      const last = s.length - 1;
      const logScale = s.map((q) =>
        0.5 * (Math.log2(s[0].width / q.width) + Math.log2(s[0].height / q.height))
      );
      const target = Math.log2(1 / Math.max(k, 1e-9));
      if (target <= logScale[0]) return 0;
      if (target >= logScale[last]) return last;
      for (let i = 0; i < last; i++) {
        if (target <= logScale[i + 1]) {
          const den = logScale[i + 1] - logScale[i];
          return i + (den > 1e-9 ? (target - logScale[i]) / den : 0);
        }
      }
      return last;
    }

    frame() {
      if (this._lost) return;
      const gl = this.gl;
      const canvas = this.canvas;
      const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
      const cw = Math.max(2, Math.round(canvas.clientWidth * dpr));
      const ch = Math.max(2, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      if (!this.sizes || this.plainTex.length === 0 || this.correctedTex.length === 0) {
        this._raf = requestAnimationFrame(this._frame);
        return;
      }

      const leftW = Math.floor(cw / 2);
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0.035, 0.045, 0.06, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const hud = this._drawPane(0, 0, leftW, ch, 'plain');
      this._drawPane(leftW, 0, cw - leftW, ch, 'corrected');

      if (this.onHud) {
        const key = [hud.locked, hud.level, hud.lodF.toFixed(3), hud.i0, hud.i1, hud.mix.toFixed(3), hud.k ? hud.k.toFixed(3) : '-'].join('|');
        if (key !== this._lastHudKey) {
          this._lastHudKey = key;
          this.onHud(hud);
        }
      }
      this._raf = requestAnimationFrame(this._frame);
    }

    _drawPane(x, y, w, h, side) {
      const gl = this.gl;
      const f = this.f;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x, y, w, h);
      gl.viewport(x, y, w, h);
      gl.useProgram(this.program);

      // 棋盘背景
      gl.uniform1i(this.loc.uBg, 1);
      gl.uniformMatrix4fv(this.loc.uMVP, false, IDENTITY);
      gl.bindVertexArray(this.bgVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      const arr = this[side + 'Tex'];
      let a;
      let b;
      let mix;
      let hud;
      const lock = f.lock;

      if (lock != null && lock >= 0) {
        const L = Math.min(lock, arr.length - 1);
        a = arr[L];
        b = arr[L];
        mix = 0;
        hud = { locked: true, level: L, lodF: L, i0: L, i1: L, mix: 0, k: null };
      } else {
        // 卡片几何高 = 1 世界单位；可见高 = 2*dist*tan(fov/2)
        const visH = 2 * f.dist * Math.tan(this.fov / 2);
        const k = h / visH / this.sizes[0].height; // 设备像素 / 基像素
        const lodF = this._lodFromK(k);
        const i0 = Math.min(arr.length - 1, Math.floor(lodF));
        const i1 = Math.min(arr.length - 1, i0 + 1);
        mix = lodF - i0;
        a = arr[i0];
        b = arr[i1];
        hud = { locked: false, level: null, lodF, i0, i1, mix, k };
      }

      const aspectIndex = lock != null && lock >= 0
        ? Math.min(lock, this.sizes.length - 1)
        : -1;
      const aspect = aspectIndex >= 0
        ? this.sizes[aspectIndex].width / this.sizes[aspectIndex].height
        : this.baseAspect;
      if (Math.abs(aspect - this.quadAspect) > 1e-4) {
        this._uploadQuad(aspect);
        this.quadAspect = aspect;
      }

      const proj = mat4Perspective(new Float32Array(16), this.fov, w / h, 0.1, 100);
      const view = mat4Translate(new Float32Array(16), 0, 0, -f.dist);
      const mvp = mat4Multiply(new Float32Array(16), proj, view);

      gl.uniform1i(this.loc.uBg, 0);
      gl.uniformMatrix4fv(this.loc.uMVP, false, mvp);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, a.tex);
      gl.uniform1i(this.loc.uTexA, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, b.tex);
      gl.uniform1i(this.loc.uTexB, 1);

      gl.uniform1f(this.loc.uMix, mix);
      gl.uniform1f(this.loc.uThreshold, f.threshold / 255);
      gl.uniform1i(this.loc.uMode, f.mode === 'blend' ? 1 : f.mode === 'mask' ? 2 : 0);
      gl.uniform1f(this.loc.uGrid, f.grid ? 1 : 0);
      gl.uniform2f(this.loc.uLevelSize, a.width, a.height);

      gl.bindVertexArray(this.cardVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      return hud;
    }
  }

  global.ProofViewer = ProofViewer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
