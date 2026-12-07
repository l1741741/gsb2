// Minimal WebGL2 stub for headless verification of the renderer's call
// contract: programs compile, every selected part issues an edge draw call
// with the right model matrix, and resizing reallocates the framebuffer.
// It does not rasterize; browser verification still needs the demo page.

export function createStubGL() {
  const calls = [];
  const textures = new Set();
  const renderbuffers = new Set();
  const framebuffers = new Set();
  const buffers = new Set();
  const vaos = new Set();
  const programs = new Set();
  const current = { program: null, vao: null, fbo: null, textureUnit: 0 };
  const uniformStore = new Map();
  let nextId = 1;
  const canvasSize = { width: 100, height: 100 };

  const constants = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 10, ELEMENT_ARRAY_BUFFER: 11, STATIC_DRAW: 12,
    FLOAT: 13, UNSIGNED_INT: 14, TRIANGLES: 15, DEPTH_TEST: 16, BLEND: 17,
    LEQUAL: 18, COLOR_BUFFER_BIT: 64, DEPTH_BUFFER_BIT: 128,
    FRAMEBUFFER: 256, READ_FRAMEBUFFER: 257, DRAW_FRAMEBUFFER: 258,
    RENDERBUFFER: 300, RGBA8: 301, DEPTH_COMPONENT24: 302,
    DEPTH_ATTACHMENT: 303, COLOR_ATTACHMENT0: 304,
    TEXTURE_2D: 400, TEXTURE0: 410, NEAREST: 420, LINEAR: 421,
    CLAMP_TO_EDGE: 430, TEXTURE_MIN_FILTER: 440, TEXTURE_MAG_FILTER: 441,
    TEXTURE_WRAP_S: 450, TEXTURE_WRAP_T: 451,
    MULTISAMPLE: 500, MAX_SAMPLES: 501, FRAMEBUFFER_COMPLETE: 510,
    DEPTH_COMPONENT: 520,
  };

  const gl = {
    ...constants,
    calls,
    uniformStore,
    canvas: {
      get width() { return canvasSize.width; },
      set width(value) { canvasSize.width = value; },
      get height() { return canvasSize.height; },
      set height(value) { canvasSize.height = value; },
      clientWidth: 100,
      clientHeight: 100,
    },
    getParameter: (name) => (name === constants.MAX_SAMPLES ? 4 : 0),

    createShader: () => ({ id: nextId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => {
      const program = { id: nextId++, uniforms: new Map() };
      programs.add(program);
      return program;
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: (program, name) => {
      const loc = { program: program.id, name };
      program.uniforms.set(name, loc);
      return loc;
    },
    useProgram: (program) => { current.program = program; calls.push(['useProgram', program?.id]); },

    createBuffer: () => { const b = { id: nextId++ }; buffers.add(b); return b; },
    bindBuffer: (target, buffer) => calls.push(['bindBuffer', target, buffer?.id]),
    bufferData: (target, data) => calls.push(['bufferData', target, data.length ?? data.byteLength]),
    createVertexArray: () => { const v = { id: nextId++ }; vaos.add(v); return v; },
    bindVertexArray: (vao) => { current.vao = vao; calls.push(['bindVertexArray', vao?.id]); },
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},

    createTexture: () => { const t = { id: nextId++ }; textures.add(t); return t; },
    deleteTexture: (t) => textures.delete(t),
    bindTexture: (target, texture) => calls.push(['bindTexture', target, texture?.id]),
    activeTexture: (unit) => { current.textureUnit = unit; },
    texImage2D: (...args) => calls.push(['texImage2D', args.length]),
    texParameteri: () => {},
    createRenderbuffer: () => { const r = { id: nextId++ }; renderbuffers.add(r); return r; },
    deleteRenderbuffer: (r) => renderbuffers.delete(r),
    bindRenderbuffer: () => {},
    renderbufferStorageMultisample: () => {},
    framebufferRenderbuffer: () => {},
    createFramebuffer: () => { const f = { id: nextId++ }; framebuffers.add(f); return f; },
    deleteFramebuffer: (f) => framebuffers.delete(f),
    bindFramebuffer: (target, fbo) => { current.fbo = fbo; calls.push(['bindFramebuffer', target, fbo?.id]); },
    framebufferTexture2D: () => {},
    checkFramebufferStatus: () => constants.FRAMEBUFFER_COMPLETE,
    blitFramebuffer: (...args) => calls.push(['blitFramebuffer', args[6]]),

    viewport: () => {},
    enable: () => {},
    disable: () => {},
    depthFunc: () => {},
    clearColor: () => {},
    clearDepth: () => {},
    clear: (mask) => calls.push(['clear', mask]),
    drawElements: (mode, count) => calls.push(['drawElements', current.vao?.id, count]),

    uniformMatrix4fv: (loc, transpose, value) => {
      uniformStore.set(`${loc.program}.${loc.name}`, Float32Array.from(value));
    },
    uniform3fv: (loc, value) => uniformStore.set(`${loc.program}.${loc.name}`, Float32Array.from(value)),
    uniform1i: (loc, value) => uniformStore.set(`${loc.program}.${loc.name}`, value),
    uniform1f: (loc, value) => uniformStore.set(`${loc.program}.${loc.name}`, value),
    uniform2f: (loc, x, y) => uniformStore.set(`${loc.program}.${loc.name}`, [x, y]),

    resourceCounts() {
      return {
        textures: textures.size, renderbuffers: renderbuffers.size,
        framebuffers: framebuffers.size, buffers: buffers.size, vaos: vaos.size,
      };
    },
  };
  return gl;
}
