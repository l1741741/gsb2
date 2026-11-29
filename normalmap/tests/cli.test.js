import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from '../src/png-codec.js';
import { deflate, inflate } from '../src/node-zlib.js';
import { wavePattern } from '../src/patterns.js';

const cliPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

function runCli(args, cwd) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`CLI 退出码 ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
  return result;
}

test('patterns 子命令产出验证图形且自检通过', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'normalmap-patterns-'));
  const result = runCli(['patterns', '--out', dir], dir);
  assert.match(result.stdout, /梯度最大误差/);
  assert.match(result.stdout, /法线长度最大偏差/);
  const files = await readdir(path.join(dir, 'patterns'));
  for (const expected of [
    'plane.height.png',
    'ramp.normal-gl.tile.png',
    'wave.lit.clamp.png',
    'wave.seams-3x3-tile.png',
    'wave.seams-3x3-clamp.png',
    'plane.roundtrip-gray.png',
  ]) {
    assert.ok(files.includes(expected), `缺少输出文件 ${expected}`);
  }
  // 输出必须是能被自己解码器读回的合法 PNG。
  const decoded = await decodePng(
    await readFile(path.join(dir, 'patterns', 'wave.normal-gl.tile.png')),
    inflate,
  );
  assert.equal(decoded.width, 64);
  assert.equal(decoded.height, 32);
});

test('generate 子命令导出 GL/DX 法线与灯光预览，DX 仅 G 通道反相', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'normalmap-generate-'));
  const pattern = wavePattern();
  const heightPng = await encodePng(
    { width: pattern.width, height: pattern.height, rgba: pattern.rgba },
    deflate,
  );
  const input = path.join(dir, 'tile.png');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(input, heightPng);

  const result = runCli([
    'generate', input,
    '--size', `${pattern.physicalSize.width}x${pattern.physicalSize.height}`,
    '--range', `${pattern.heightRange[0]}:${pattern.heightRange[1]}`,
    '--light', '270:60',
    '--out', dir,
  ], dir);
  assert.match(result.stdout, /像素间距/);

  const gl = await decodePng(await readFile(path.join(dir, 'tile.normal-gl.png')), inflate);
  const dx = await decodePng(await readFile(path.join(dir, 'tile.normal-dx.png')), inflate);
  const lit = await decodePng(await readFile(path.join(dir, 'tile.lit-tile.png')), inflate);
  for (let i = 0; i < gl.width * gl.height; i += 1) {
    const p = i * 4;
    assert.equal(gl.rgba[p], dx.rgba[p]);
    // G 反相：舍入后两字节之和为 255（恰为 .5）或 256。
    assert.ok(gl.rgba[p + 1] + dx.rgba[p + 1] === 255
      || gl.rgba[p + 1] + dx.rgba[p + 1] === 256);
    assert.equal(gl.rgba[p + 2], dx.rgba[p + 2]);
    assert.equal(lit.rgba[p + 3], 255);
  }
});

test('compare 子命令给出接缝统计并输出两种边界模式的 3x3 铺贴预览', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'normalmap-compare-'));
  const pattern = wavePattern();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(dir, 'wave.png'), await encodePng(
    { width: pattern.width, height: pattern.height, rgba: pattern.rgba },
    deflate,
  ));

  const result = runCli([
    'compare', path.join(dir, 'wave.png'),
    '--size', `${pattern.physicalSize.width}x${pattern.physicalSize.height}`,
    '--range', `${pattern.heightRange[0]}:${pattern.heightRange[1]}`,
    '--out', dir,
  ], dir);
  assert.match(result.stdout, /接缝法线差异/);
  assert.match(result.stdout, /left/);
  const tiled = await decodePng(await readFile(path.join(dir, 'wave.seams-3x3-tile.png')), inflate);
  assert.equal(tiled.width, pattern.width * 3);
  assert.equal(tiled.height, pattern.height * 3);
});

test('CLI 对缺失参数与非法取值返回非零退出码', () => {
  const result = spawnSync(process.execPath, [cliPath, 'generate'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /高度图/);

  const badSize = spawnSync(process.execPath, [
    cliPath, 'generate', 'x.png', '--size', 'abc', '--range', '0:1',
  ], { encoding: 'utf8' });
  assert.notEqual(badSize.status, 0);
  assert.match(badSize.stderr, /--size/);
});

test('help 子命令列出两种纵向约定及适用坐标', () => {
  const result = runCli(['--help'], process.cwd());
  assert.match(result.stdout, /GL 风格/);
  assert.match(result.stdout, /DX 风格/);
  assert.match(result.stdout, /three\.js/);
});
