import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  validateProject, attachImages, buildPathSamples, normalizePath, layerFrameRect,
} from '../src/parallax/geometry.js';
import {
  renderFrame, analyzeCoverage, inspectPixel, GAP_OUTSIDE_BOTTOM, GAP_BOTTOM_EMPTY,
} from '../src/parallax/composite.js';
import { findFirstGap } from '../src/parallax/path.js';
import { encodePng, decodePng } from '../src/parallax/png-codec.js';

const here = dirname(fileURLToPath(import.meta.url));
const rendererRoot = join(here, '..');
const sampleDir = join(rendererRoot, 'samples', 'parallax');

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = typeof pixel === 'function' ? pixel(x, y) : pixel;
      const o = (y * width + x) * 4;
      data[o] = color[0]; data[o + 1] = color[1]; data[o + 2] = color[2]; data[o + 3] = color[3] ?? 255;
    }
  }
  return { width, height, data };
}

function projectFrom(layers, extra = {}) {
  return validateProject({
    version: 1,
    frame: { x: 0, y: 0, width: 20, height: 12 },
    backdrop: '#000000',
    ...extra,
    layers,
  });
}

const opaque = (r, g, b, a = 255) => () => [r, g, b, a];

test('几何：视差映射 = 静止位置 - 系数×视点，且按 1:1 像素', () => {
  const project = projectFrom([
    {
      id: 'far', src: 'f.png',
      position: { x: -2, y: -2 },
      canvas: { x: 0, y: 0, width: 24, height: 16 },
      parallax: { x: 0.25, y: 0.5 },
    },
  ]);
  const layer = project.layers[0];
  assert.deepEqual(layerFrameRect(layer, project.frame, { x: 0, y: 0 }),
    { x: -2, y: -2, width: 24, height: 16 });
  assert.deepEqual(layerFrameRect(layer, project.frame, { x: 10, y: 4 }),
    { x: -4.5, y: -4, width: 24, height: 16 });
});

test('路径采样：弧长等步长、包含起点与终点、浮点段插值正确', () => {
  const { samples, totalLength } = buildPathSamples([{ x: 0, y: 0 }, { x: 3, y: 4 }], 1);
  assert.equal(totalLength, 5);
  assert.equal(samples.length, 6); // 0,1,2,3,4 + 终点 5
  assert.equal(samples[0].distance, 0);
  assert.deepEqual({ x: samples[0].x, y: samples[0].y }, { x: 0, y: 0 });
  assert.deepEqual({ x: samples[5].x, y: samples[5].y }, { x: 3, y: 4 });
  // 距离 1 处：t=0.2 → (0.6, 0.8)
  assert.ok(Math.abs(samples[1].x - 0.6) < 1e-6);
  assert.ok(Math.abs(samples[1].y - 0.8) < 1e-6);
  assert.throws(() => buildPathSamples([{ x: 0, y: 0 }], 2), /至少需要两个点/);
  assert.throws(() => buildPathSamples([{ x: 0, y: 0 }, { x: 0, y: 0 }], 2), /长度为 0/);
});

test('清单校验：缺 frame / 重复 id / 负视差 / 坏步长都报错', () => {
  assert.throws(() => validateProject({ layers: [] }), /frame/);
  assert.throws(() => projectFrom([
    { id: 'a', src: 'a.png', position: { x: 0, y: 0 }, parallax: { x: 1, y: 1 } },
    { id: 'a', src: 'b.png', position: { x: 0, y: 0 }, parallax: { x: 1, y: 1 } },
  ]), /重复/);
  assert.throws(() => projectFrom([
    { id: 'a', src: 'a.png', position: { x: 0, y: 0 }, parallax: { x: -1, y: 1 } },
  ]), /parallax.x/);
  assert.throws(() => normalizePath({ points: [{ x: 0, y: 0 }, { x: 1, y: 0 }], step: 0 }), /step/);
});

test('露空分类：移出底层画布 → outside-bottom，坐标与计数精确', () => {
  // 底层 24×16 不透明，静止时以 (-2,-2) 覆盖 20×12 框（每边留 2px），p=1。
  const bottom = image(24, 16, opaque(20, 80, 160));
  const project = projectFrom([
    {
      id: 'bottom', src: 'b.png',
      position: { x: -2, y: -2 },
      canvas: { x: 0, y: 0, width: 24, height: 16 },
      parallax: { x: 1, y: 1 },
    },
  ]);
  const map = new Map([['bottom', bottom]]);
  attachImages(project, map);

  const rest = analyzeCoverage(project, map, { x: 0, y: 0 });
  assert.equal(rest.gapCount, 0);

  const at2 = analyzeCoverage(project, map, { x: 2, y: 0 });
  assert.equal(at2.gapCount, 0, 'vx=2 时最右列仍采样到底层源 x=23');

  const at3 = analyzeCoverage(project, map, { x: 3, y: 0 });
  assert.equal(at3.gapCount, 12, 'vx=3 时最右框列 x=19 落到底层画布外');
  assert.equal(at3.outsideCount, 12);
  assert.equal(at3.bottomEmptyCount, 0);
  assert.equal(at3.gapClass[0 * 20 + 19], GAP_OUTSIDE_BOTTOM);
  assert.deepEqual(at3.gapBounds, { minX: 19, minY: 0, maxX: 19, maxY: 11, width: 1, height: 12 });
});

test('露空分类：底层画布内的透明像素 → bottom-transparent', () => {
  // 底层与框同尺寸 20×12，p=0 不动；(5,5) 是自身透明孔。
  const bottom = image(20, 12, (x, y) => (x === 5 && y === 5) ? [0, 0, 0, 0] : [10, 120, 90, 255]);
  const project = projectFrom([
    {
      id: 'bottom', src: 'b.png',
      position: { x: 0, y: 0 },
      canvas: { x: 0, y: 0, width: 20, height: 12 },
      parallax: { x: 0, y: 0 },
    },
  ]);
  const map = new Map([['bottom', bottom]]);
  attachImages(project, map);

  const result = analyzeCoverage(project, map, { x: 0, y: 0 });
  assert.equal(result.gapCount, 1);
  assert.equal(result.bottomEmptyCount, 1);
  assert.equal(result.outsideCount, 0);
  assert.equal(result.gapClass[5 * 20 + 5], GAP_BOTTOM_EMPTY);

  const inspection = inspectPixel(project, map, { x: 0, y: 0 }, 5, 5);
  assert.equal(inspection.isGap, true);
  assert.equal(inspection.gapClass, GAP_BOTTOM_EMPTY);
  assert.deepEqual(inspection.bottomSource, { x: 5, y: 5 });
});

test('前景透明孔下有不透明底图时不算露空，且合成透出底色', () => {
  const bottom = image(24, 16, opaque(20, 80, 160)); // 蓝，带留边
  // 顶层 20×12 红，仅 (10,6) 透明（孔），p=0 与框对齐
  const top = image(20, 12, (x, y) => (x === 10 && y === 6) ? [0, 0, 0, 0] : [200, 40, 40, 255]);
  const project = projectFrom([
    {
      id: 'bottom', src: 'b.png', position: { x: -2, y: -2 },
      canvas: { x: 0, y: 0, width: 24, height: 16 }, parallax: { x: 1, y: 1 },
    },
    {
      id: 'top', src: 't.png', position: { x: 0, y: 0 },
      canvas: { x: 0, y: 0, width: 20, height: 12 }, parallax: { x: 0, y: 0 },
    },
  ]);
  const map = new Map([['bottom', bottom], ['top', top]]);
  attachImages(project, map);

  const frame = renderFrame(project, map, { x: 0, y: 0 });
  assert.equal(frame.gapCount, 0, '孔下有底层 → 不是露空');
  const pixel = (buffer, x, y) => {
    const o = (y * 20 + x) * 4;
    return [buffer.data[o], buffer.data[o + 1], buffer.data[o + 2], buffer.data[o + 3]];
  };
  assert.deepEqual(pixel(frame.composite, 10, 6), [20, 80, 160, 255], '孔中透出底层蓝色');
  assert.deepEqual(pixel(frame.composite, 0, 0), [200, 40, 40, 255], '顶层不透明处覆盖底层');
  // 诊断缓冲在无露空时不应有红/橙着色
  assert.deepEqual(pixel(frame.diagnostic, 10, 6), [20, 80, 160, 255]);
});

test('路径首漏：返回采样序号/坐标/计数，且导出缓冲与同视点 renderFrame 完全一致', () => {
  const bottom = image(24, 16, opaque(20, 80, 160));
  const project = projectFrom([
    {
      id: 'bottom', src: 'b.png', position: { x: -2, y: -2 },
      canvas: { x: 0, y: 0, width: 24, height: 16 }, parallax: { x: 1, y: 1 },
    },
  ], {
    path: { name: '水平试探', step: 1, points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
  });
  const map = new Map([['bottom', bottom]]);
  attachImages(project, map);

  const result = findFirstGap(project, map);
  assert.equal(result.found, true);
  assert.equal(result.first.index, 3);
  assert.equal(result.first.x, 3);
  assert.equal(result.first.y, 0);
  assert.equal(result.first.distance, 3);
  assert.equal(result.first.gapCount, 12);
  assert.equal(result.trace.length, 11);
  assert.equal(result.trace[2].gapCount, 0);
  assert.equal(result.trace[3].gapCount, 12);

  // 预览/导出同坐标：首漏渲染缓冲必须等于直接在该视点渲染的结果
  const direct = renderFrame(project, map, { x: result.first.x, y: result.first.y });
  assert.ok(Buffer.from(result.render.composite.data).equals(Buffer.from(direct.composite.data)));
  assert.ok(Buffer.from(result.render.diagnostic.data).equals(Buffer.from(direct.diagnostic.data)));
  // 诊断图右缘列被着成红色（255,59,48）；取 y=10 避开左上角十字标记
  const o = (10 * 20 + 19) * 4;
  assert.deepEqual(
    [result.render.diagnostic.data[o], result.render.diagnostic.data[o + 1], result.render.diagnostic.data[o + 2]],
    [255, 59, 48],
  );
});

test('路径全程安全时 found=false 且 trace 完整', () => {
  const bottom = image(24, 16, opaque(20, 80, 160));
  const project = projectFrom([
    {
      id: 'bottom', src: 'b.png', position: { x: -2, y: -2 },
      canvas: { x: 0, y: 0, width: 24, height: 16 }, parallax: { x: 1, y: 1 },
    },
  ], {
    path: { step: 1, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] },
  });
  const map = new Map([['bottom', bottom]]);
  attachImages(project, map);
  const result = findFirstGap(project, map);
  assert.equal(result.found, false);
  assert.equal(result.first, null);
  assert.equal(result.trace.length, 2);
});

test('PNG 编解码往返：RGBA 含半透明像素不丢值', () => {
  const width = 5; const height = 3;
  const src = image(width, height, (x, y) => [(x * 50) % 256, (y * 80) % 256, (x + y) * 40 % 256, (x * 40 + y * 30) % 256]);
  const png = encodePng(width, height, src.data);
  const decoded = decodePng(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.data), Array.from(src.data));
});

test('内置样片 PNG 可被解码器读回且尺寸符合清单', { skip: !existsSync(sampleDir) }, () => {
  const project = validateProject(JSON.parse(readFileSync(join(sampleDir, 'project.json'), 'utf8')));
  for (const layer of project.layers) {
    const decoded = decodePng(readFileSync(join(sampleDir, layer.src)));
    assert.equal(decoded.width, layer.canvas.width ?? decoded.width);
    assert.equal(decoded.height, layer.canvas.height ?? decoded.height);
    assert.equal(decoded.colorType, 6);
  }
});

test('CLI 端到端：样片路径首漏坐标/计数锁定，两张 PNG 产物有效', { skip: !existsSync(sampleDir) }, () => {
  const outDir = mkdtempSync(join(tmpdir(), 'proof-cli-'));
  const cli = join(rendererRoot, 'tools', 'proof-cli.mjs');
  const run = spawnSync(process.execPath, [cli, 'analyze', '--project', join(sampleDir, 'project.json'), '--out', outDir], {
    cwd: rendererRoot, encoding: 'utf8',
  });
  assert.equal(run.status, 0, `CLI 退出码 ${run.status}\n${run.stderr}\n${run.stdout}`);

  const report = JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.found, true);
  assert.equal(report.firstGap.sampleIndex, 149);
  assert.ok(Math.abs(report.firstGap.view.x - 244.7238) < 0.01);
  assert.ok(Math.abs(report.firstGap.view.y - 108.9306) < 0.01);
  assert.equal(report.firstGap.gapPixelCount, 720);
  assert.equal(report.firstGap.outsideBottomCanvas, 720);
  assert.equal(report.firstGap.bottomTransparentPixels, 0);

  const composite = decodePng(readFileSync(join(outDir, 'first-gap-composite.png')));
  const diagnostic = decodePng(readFileSync(join(outDir, 'first-gap-diagnostic.png')));
  assert.equal(composite.width, 1280);
  assert.equal(composite.height, 720);
  assert.equal(diagnostic.width, 1280);
  assert.equal(diagnostic.height, 720);
  // 诊断图右缘中部必须是红色露空标记
  const o = (400 * 1280 + 1279) * 4;
  assert.deepEqual([diagnostic.data[o], diagnostic.data[o + 1], diagnostic.data[o + 2]], [255, 59, 48]);
  assert.ok(existsSync(join(outDir, 'trace.csv')));

  // render 子命令：静止位置零露空
  const rest = spawnSync(process.execPath, [cli, 'render', '--project', join(sampleDir, 'project.json'), '--vx', '0', '--vy', '0', '--out', join(outDir, 'rest')], {
    cwd: rendererRoot, encoding: 'utf8',
  });
  assert.equal(rest.status, 0, rest.stderr);
  const restReport = JSON.parse(readFileSync(join(outDir, 'rest.report.json'), 'utf8'));
  assert.equal(restReport.gapPixelCount, 0);
});
