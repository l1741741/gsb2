// 展厅场景：同一组几何/灯光服务于所有材质档位。
// 玻璃本身不进不透明场景 pass —— 它由 pipeline 的玻璃合成 pass 单独绘制。

import {
  planeGeometry, boxGeometry, sphereGeometry, cylinderGeometry, coneGeometry, torusGeometry,
  uploadGeometry, uploadCanvasTexture,
} from './gl-utils.js';
import { mat4Compose, mat4Identity } from './math.js';
import { PATTERN, OCCLUSION_CARD, BOARD, GLASS, PLINTH_TOP, LIGHTS, MEASURE_BOARD, MEASURE_GLASS } from './spec.js';
import { renderPatternPixels, renderOcclusionCardPixels } from './pattern-data.js';

// 用纯像素图案生成 2D canvas（再上传为纹理），保证与 Node 生成的 PNG 同源
export function patternToCanvas(pixels) {
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  const ctx = canvas.getContext('2d');
  const img = new ImageData(new Uint8ClampedArray(pixels.data), pixels.width, pixels.height);
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// 高度标尺：0–190 cm，每 1 cm 小刻线、5 cm 中刻线、10 cm 数字
export function createRulerCanvas() {
  const W = 180, H = 1536;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const bg = ctx.createLinearGradient(0, 0, W, 0);
  bg.addColorStop(0, '#e9e2d0');
  bg.addColorStop(0.5, '#f7f2e4');
  bg.addColorStop(1, '#ddd4bd');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#202634';
  ctx.fillStyle = '#202634';
  ctx.lineWidth = 3;
  ctx.strokeRect(4, 4, W - 8, H - 8);

  const CM_MAX = 190;
  const yOf = (cm) => H - 14 - (cm / CM_MAX) * (H - 28);
  ctx.font = 'bold 30px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let cm = 0; cm <= CM_MAX; cm++) {
    const y = yOf(cm);
    let len = 26, lw = 2;
    if (cm % 10 === 0) { len = 74; lw = 5; }
    else if (cm % 5 === 0) { len = 52; lw = 3; }
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(W - 10, y);
    ctx.lineTo(W - 10 - len, y);
    ctx.stroke();
    if (cm % 10 === 0) {
      ctx.fillText(String(cm), W - 88, y);
    }
  }
  ctx.save();
  ctx.translate(34, H / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.font = 'bold 34px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('高度 / cm', 0, 0);
  ctx.restore();
  return canvas;
}

function mesh(gl, geo, opts) {
  return {
    gpu: uploadGeometry(gl, geo),
    program: opts.program ?? 'lit',
    model: opts.model ?? mat4Compose({}),
    color: opts.color ?? [1, 1, 1],
    map: opts.map ?? null,
    tint: opts.tint ?? [1, 1, 1],
    rough: opts.rough ?? 0.6,
    grid: opts.grid ?? 0,
    glow: opts.glow ?? [0, 1.5, 2.6, 0],
    glowColor: opts.glowColor ?? [0.32, 0.45, 0.68],
  };
}

export function buildShowroom(gl) {
  const patternCanvas = patternToCanvas(renderPatternPixels());
  const occlusionCanvas = patternToCanvas(renderOcclusionCardPixels());
  const rulerCanvas = createRulerCanvas();
  const patternTex = uploadCanvasTexture(gl, patternCanvas);
  const occlusionTex = uploadCanvasTexture(gl, occlusionCanvas);
  const rulerTex = uploadCanvasTexture(gl, rulerCanvas, { mipmap: true });

  const meshes = [];
  const add = (geo, opts) => { const m = mesh(gl, geo, opts); meshes.push(m); return m; };

  // --- 环境：地面 / 后墙 ---------------------------------------------------
  add(planeGeometry(26, 26), {
    model: mat4Compose({ rx: -Math.PI / 2 }),
    color: [0.125, 0.155, 0.215], rough: 0.92, grid: 1,
  });
  add(planeGeometry(20, 9), {
    model: mat4Compose({ ty: 3.2, tz: -1.75 }),
    color: [0.105, 0.145, 0.215], rough: 1,
    glow: [0, 1.6, 3.0, 0.55], glowColor: [0.30, 0.44, 0.70],
  });

  // --- 展柜地台 -------------------------------------------------------------
  add(boxGeometry(3.9, 0.5, 1.5), {
    model: mat4Compose({ ty: 0.25, tz: -0.25 }),
    color: [0.22, 0.27, 0.36], rough: 0.62,
  });
  add(boxGeometry(4.0, 0.05, 1.6), {
    model: mat4Compose({ ty: 0.515, tz: -0.25 }),
    color: [0.29, 0.35, 0.46], rough: 0.45,
  });

  // --- 标准测试板（自发光贴图，颜色不受灯光影响，保证测量稳定） -------------
  add(planeGeometry(BOARD.w, BOARD.h), {
    program: 'unlit',
    model: mat4Compose({ tx: BOARD.cx, ty: BOARD.cy, tz: BOARD.cz }),
    map: patternTex,
  });
  // 测试板背板（薄盒，给侧面/边缘一点厚度）
  add(boxGeometry(BOARD.w + 0.08, BOARD.h + 0.08, 0.05), {
    model: mat4Compose({ tx: BOARD.cx, ty: BOARD.cy, tz: BOARD.cz - 0.04 }),
    color: [0.08, 0.1, 0.15], rough: 0.8,
  });

  // --- 高度标尺 -------------------------------------------------------------
  add(planeGeometry(0.26, 1.92), {
    program: 'unlit',
    model: mat4Compose({ tx: -1.46, ty: PLINTH_TOP + 0.96, tz: -0.6 }),
    map: rulerTex,
  });

  // --- 玻璃金属框（不透明，在场景 pass 中；会通过深度门控遮挡玻璃片） ------
  const frameColor = [0.55, 0.62, 0.72];
  const frameRough = 0.32;
  add(boxGeometry(GLASS.w + 0.16, 0.12, 0.1), {
    model: mat4Compose({ tx: 0, ty: GLASS.cy + GLASS.h / 2 - 0.06, tz: GLASS.cz }),
    color: frameColor, rough: frameRough,
  });
  add(boxGeometry(GLASS.w + 0.16, 0.12, 0.1), {
    model: mat4Compose({ tx: 0, ty: GLASS.cy - GLASS.h / 2 + 0.06, tz: GLASS.cz }),
    color: frameColor, rough: frameRough,
  });
  add(boxGeometry(0.12, GLASS.h + 0.12, 0.1), {
    model: mat4Compose({ tx: GLASS.w / 2 - 0.06, ty: GLASS.cy, tz: GLASS.cz }),
    color: frameColor, rough: frameRough,
  });
  add(boxGeometry(0.12, GLASS.h + 0.12, 0.1), {
    model: mat4Compose({ tx: -GLASS.w / 2 + 0.06, ty: GLASS.cy, tz: GLASS.cz }),
    color: frameColor, rough: frameRough,
  });

  // --- 玻璃背后的彩色 3D 物体（同一灯光） ------------------------------------
  const y0 = PLINTH_TOP + 0.025; // 地台顶面 0.54
  add(sphereGeometry(0.21), {
    model: mat4Compose({ tx: -0.92, ty: y0 + 0.21, tz: -0.16 }),
    color: [0.9, 0.28, 0.3], rough: 0.22,
  });
  add(boxGeometry(0.38, 0.38, 0.38), {
    model: mat4Compose({ tx: -0.38, ty: y0 + 0.19, tz: -0.1 }),
    color: [0.25, 0.62, 0.36], rough: 0.55,
  });
  add(cylinderGeometry(0.15, 0.15, 0.55), {
    model: mat4Compose({ tx: 0.18, ty: y0 + 0.275, tz: -0.2 }),
    color: [0.23, 0.51, 0.96], rough: 0.3,
  });
  add(coneGeometry(0.19, 0.52), {
    model: mat4Compose({ tx: 0.7, ty: y0 + 0.26, tz: -0.12 }),
    color: [0.96, 0.7, 0.04], rough: 0.35,
  });
  add(torusGeometry(0.15, 0.055), {
    model: mat4Compose({ tx: 1.12, ty: y0 + 0.205, tz: -0.22 }),
    color: [0.69, 0.38, 0.88], rough: 0.28,
  });

  // --- 遮挡示例 rig：小测试卡 + 前方不透明遮挡片（玻璃覆盖范围内） -----------
  add(boxGeometry(0.05, 0.14, 0.05), {
    model: mat4Compose({ tx: 1.5, ty: PLINTH_TOP + 0.07, tz: -0.52 }),
    color: [0.12, 0.15, 0.22], rough: 0.7,
  });
  add(planeGeometry(0.56, 0.56), {
    program: 'unlit',
    model: mat4Compose({ tx: 1.5, ty: PLINTH_TOP + 0.28, tz: -0.52 }),
    map: occlusionTex,
  });
  add(boxGeometry(0.28, 0.44, 0.06), {
    model: mat4Compose({ tx: 1.5, ty: PLINTH_TOP + 0.22, tz: -0.3 }),
    color: [0.075, 0.09, 0.15], rough: 0.85,
  });

  // --- 玻璃前方的前景立柱（用于验证前遮挡与深度门控；在玻璃覆盖外/重叠时） --
  add(boxGeometry(0.32, 3.0, 0.32), {
    model: mat4Compose({ tx: -2.12, ty: 1.5, tz: 0.95 }),
    color: [0.135, 0.17, 0.24], rough: 0.85,
  });
  add(boxGeometry(0.5, 0.08, 0.5), {
    model: mat4Compose({ tx: -2.12, ty: 0.04, tz: 0.95 }),
    color: [0.1, 0.13, 0.19], rough: 0.8,
  });

  // --- 玻璃四边形（单独 pass；位置即覆盖范围） ------------------------------
  const glassGeo = uploadGeometry(gl, planeGeometry(GLASS.w, GLASS.h));
  const glassModel = mat4Compose({ tx: GLASS.cx, ty: GLASS.cy, tz: GLASS.cz });
  // 覆盖边界调试线（LineLoop 四个角）
  const edgePositions = new Float32Array([
    -GLASS.w / 2, -GLASS.h / 2, 0,
    GLASS.w / 2, -GLASS.h / 2, 0,
    GLASS.w / 2, GLASS.h / 2, 0,
    -GLASS.w / 2, GLASS.h / 2, 0,
  ]);
  const edgeVao = gl.createVertexArray();
  gl.bindVertexArray(edgeVao);
  const edgeBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuf);
  gl.bufferData(gl.ARRAY_BUFFER, edgePositions, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  return {
    meshes,
    glass: { gpu: glassGeo, model: glassModel, edgeVao },
    textures: { patternTex, occlusionTex, rulerTex, patternCanvas, occlusionCanvas, rulerCanvas },
    lights: LIGHTS,
    patternSpec: PATTERN,
    occlusionSpec: OCCLUSION_CARD,
  };
}

// 独立测光 rig：只有标准图案板 + 背景 + 玻璃，供分辨率扫描使用。
// 与主展厅共用同一图案纹理来源、同一玻璃 shader 与 MATERIALS 参数；
// 不含展台上的彩色物体/遮挡片，保证取样区不被三维几何污染。
export function buildMeasurementScene(gl, patternTex) {
  const meshes = [];
  meshes.push(mesh(gl, planeGeometry(30, 30), {
    model: mat4Compose({ tz: -1.2 }),
    color: [PATTERN.background[0] / 255, PATTERN.background[1] / 255, PATTERN.background[2] / 255],
    rough: 1,
  }));
  meshes.push(mesh(gl, planeGeometry(MEASURE_BOARD.w, MEASURE_BOARD.h), {
    program: 'unlit',
    model: mat4Identity(),
    map: patternTex,
  }));
  const glassGpu = uploadGeometry(gl, planeGeometry(MEASURE_GLASS.w, MEASURE_GLASS.h));
  const glassModel = mat4Compose({ tz: MEASURE_GLASS.z });
  return {
    meshes,
    glass: { gpu: glassGpu, model: glassModel, edgeVao: null },
    lights: LIGHTS,
    measurement: true,
  };
}
