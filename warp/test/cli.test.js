import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runCli } from '../cli.js';
import { decodePNG } from '../src/png.js';

const tmpRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'warp-cli-test-'));

test('cli samples 生成四种样例工程与 PNG', async () => {
  const out = path.join(tmpRoot, 'samples');
  const code = await runCli(['samples', '--out', out]);
  assert.equal(code, 0);
  for (const kind of ['straight', 'curved', 'sparse-h', 'conflict']) {
    const dir = path.join(out, kind);
    assert.ok(fs.existsSync(path.join(dir, 'input.png')), `${kind} input.png`);
    assert.ok(fs.existsSync(path.join(dir, 'poster-original.png')), `${kind} poster`);
    assert.ok(fs.existsSync(path.join(dir, 'project.json')), `${kind} project`);
    const png = decodePNG(fs.readFileSync(path.join(dir, 'input.png')));
    assert.equal(png.width, 960);
    assert.equal(png.height, 720);
    const project = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
    assert.ok(project.guides.length >= 5);
    // 标注坐标被原样保留为有限像素坐标
    for (const g of project.guides) {
      assert.ok(g.points.length >= 2);
      assert.ok(g.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
    }
  }
  assert.ok(fs.existsSync(path.join(out, 'manifest.json')));
});

test('cli correct 导出三件套，params.json 可逐字节复现', async () => {
  const samples = path.join(tmpRoot, 'samples');
  const out1 = path.join(tmpRoot, 'curved-out');
  const code1 = await runCli(['correct', path.join(samples, 'curved', 'project.json'), '--out', out1]);
  assert.equal(code1, 0);
  for (const file of ['corrected.png', 'valid-mask.png', 'params.json']) {
    assert.ok(fs.existsSync(path.join(out1, file)), file);
  }
  const corrected = decodePNG(fs.readFileSync(path.join(out1, 'corrected.png')));
  assert.equal(corrected.width, 840);
  assert.equal(corrected.height, 630);
  const mask = decodePNG(fs.readFileSync(path.join(out1, 'valid-mask.png')));
  assert.equal(mask.width, 840);
  const params = JSON.parse(fs.readFileSync(path.join(out1, 'params.json'), 'utf8'));
  assert.ok(params.mesh && params.mesh.nodes.length > 0);
  assert.ok(params.source.embedded.startsWith('data:image/png;base64,'));
  assert.equal(params.diagnostics.conflict.ok, true);

  const out2 = path.join(tmpRoot, 'repro-out');
  const code2 = await runCli(['correct', path.join(out1, 'params.json'), '--out', out2]);
  assert.equal(code2, 0);
  const h1 = crypto.createHash('sha256').update(fs.readFileSync(path.join(out1, 'corrected.png'))).digest('hex');
  const h2 = crypto.createHash('sha256').update(fs.readFileSync(path.join(out2, 'corrected.png'))).digest('hex');
  assert.equal(h1, h2, '同一参数文件复现结果应逐字节一致');
});

test('cli correct 对冲突样例在 --strict 下返回 3 且仍导出结果', async () => {
  const samples = path.join(tmpRoot, 'samples');
  const out = path.join(tmpRoot, 'conflict-out');
  const code = await runCli(['correct', path.join(samples, 'conflict', 'project.json'), '--out', out, '--strict']);
  assert.equal(code, 3);
  assert.ok(fs.existsSync(path.join(out, 'corrected.png')));
  assert.ok(fs.existsSync(path.join(out, 'valid-mask.png')));
  const params = JSON.parse(fs.readFileSync(path.join(out, 'params.json'), 'utf8'));
  assert.equal(params.diagnostics.conflict.ok, false);
});

test('cli correct 支持 frame 裁切工程并输出裁切后尺寸', async () => {
  const samples = path.join(tmpRoot, 'samples');
  const projectPath = path.join(tmpRoot, 'frame-project.json');
  const project = JSON.parse(fs.readFileSync(path.join(samples, 'sparse-h', 'project.json'), 'utf8'));
  project.crop = 'frame';
  project.source.path = path.join(samples, 'sparse-h', 'input.png');
  fs.writeFileSync(projectPath, JSON.stringify(project));
  const out = path.join(tmpRoot, 'frame-out');
  const code = await runCli(['correct', projectPath, '--out', out]);
  assert.equal(code, 0);
  const corrected = decodePNG(fs.readFileSync(path.join(out, 'corrected.png')));
  // frame v 范围 0.20..0.84 -> 高度约 403，宽度保持 840
  assert.equal(corrected.width, 840);
  assert.ok(Math.abs(corrected.height - 403) <= 2, `height=${corrected.height}`);
});

test('cli 未知命令返回 1', async () => {
  assert.equal(await runCli(['nope']), 1);
});
