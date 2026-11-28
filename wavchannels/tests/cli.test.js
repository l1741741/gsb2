import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseWavHeader } from '../src/wav.js';
import { syntheticSixChannel } from './helpers/synthetic.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'bin', 'wavchannels.js');
const SIX = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'];

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    ...options,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wavchannels-cli-'));
}

function writeSix(dir, name, { mask = null, frames = 4800 } = {}) {
  const spec = mask === null
    ? syntheticSixChannel({ frames })
    : syntheticSixChannel({ frames, layout: SIX, mask });
  const file = path.join(dir, name);
  fs.writeFileSync(file, spec.buffer);
  return { file, spec };
}

test('inspect reports an unlabeled six-channel file as unknown without writing anything', () => {
  const dir = tempDir();
  const { file, spec } = writeSix(dir, 'unlabeled.wav');
  const before = fs.readdirSync(dir).sort();
  const result = run(['inspect', file]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /布局: 未知/);
  assert.match(result.stdout, /不会按默认顺序猜测/);
  assert.match(result.stdout, /差|峰值 dBFS/);
  // No files were created by inspect.
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.equal(fs.readFileSync(file).length, spec.buffer.length);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('export refuses an unlabeled file without --mapping and writes nothing', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'unlabeled.wav');
  const out = path.join(dir, 'out.wav');
  const result = run(['export', file, '--out', out]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /布局未知/);
  assert.equal(fs.existsSync(out), false, 'no output may be written when the layout is unknown');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('export with an explicit mapping writes a labelled copy and leaves the source untouched', () => {
  const dir = tempDir();
  const { file, spec } = writeSix(dir, 'unlabeled.wav');
  const out = path.join(dir, 'out.wav');
  const sourceMd5 = md5Of(spec.buffer);
  const result = run(['export', file, '--out', out, '--mapping', '0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /自检: 通过/);
  assert.match(result.stdout, /源文件未改动: 是/);
  assert.equal(fs.existsSync(out), true);

  const written = parseWavHeader(fs.readFileSync(out));
  const source = parseWavHeader(fs.readFileSync(file));
  assert.deepEqual(written.format.layout, SIX);
  assert.equal(written.format.channels, 6);
  assert.equal(written.format.bitsPerSample, source.format.bitsPerSample);
  assert.equal(written.format.sampleRate, source.format.sampleRate);
  assert.equal(written.frames, source.frames);
  assert.equal(md5Of(fs.readFileSync(file)), sourceMd5);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('--force-md5 blocks a wrong source file before any write', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'unlabeled.wav');
  const out = path.join(dir, 'out.wav');
  const result = run(['export', file, '--out', out, '--mapping', 'FL,FR,FC,LFE,BL,BR', '--force-md5', '0000']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /MD5 不匹配/);
  assert.equal(fs.existsSync(out), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('duplicate, missing and out-of-range channels are rejected with clear errors', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'unlabeled.wav');
  const out = path.join(dir, 'out.wav');

  const duplicate = run(['export', file, '--out', out, '--mapping', '0:FL,1:FL,2:FC,3:LFE,4:BL,5:BR']);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /duplicate-target|unique/);

  const missing = run(['export', file, '--out', out, '--mapping', '0:FL,1:FR,2:FC,3:LFE,4:BL']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /assigns 5 channels but the file has 6/);

  const outOfRange = run(['export', file, '--out', out, '--mapping', '0:FL,1:FR,2:FC,3:LFE,4:BL,5:BR,6:BC']);
  assert.equal(outOfRange.status, 1);
  assert.match(outOfRange.stderr, /out of range/);

  assert.equal(fs.existsSync(out), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('export refuses to overwrite the source path', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'unlabeled.wav');
  const result = run(['export', file, '--out', file, '--mapping', 'FL,FR,FC,LFE,BL,BR']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /输出路径与输入路径相同/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inspect --json emits machine-readable layout status and per-channel measurements', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'unlabeled.wav');
  const result = run(['inspect', file, '--json']);
  assert.equal(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.plan.layoutStatus, 'unknown');
  assert.equal(payload.plan.exportable, false);
  assert.equal(payload.analysis.channels.length, 6);
  assert.equal(payload.hints.hintOnly, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('prelisten writes a separate artefact and never touches the source', () => {
  const dir = tempDir();
  const { file, spec } = writeSix(dir, 'unlabeled.wav');
  const out = path.join(dir, 'prelisten.wav');
  const before = md5Of(spec.buffer);
  const result = run(['prelisten', file, '--out', out, '--mapping', '0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR', '--duration', '0.2']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /声道 0 \(FL\): 1 声/);
  assert.match(result.stdout, /声道 5 \(BR\): 6 声/);
  assert.equal(fs.existsSync(out), true);
  assert.equal(md5Of(fs.readFileSync(file)), before);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('probe writes a labelled test-tone file with one more beep per channel', () => {
  const dir = tempDir();
  const out = path.join(dir, 'probe.wav');
  const result = run(['probe', '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const header = parseWavHeader(fs.readFileSync(out));
  assert.equal(header.format.channels, 6);
  assert.deepEqual(header.format.layout, SIX);
  assert.match(result.stdout, /声道 0 \(FL\): 1 声/);
  assert.match(result.stdout, /声道 5 \(BR\): 6 声/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a declared-layout file exports using its declared layout', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'labeled.wav', { mask: 0x3f });
  const out = path.join(dir, 'out.wav');
  const result = run(['export', file, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseWavHeader(fs.readFileSync(out)).format.layout, SIX);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a verified mapping that contradicts the declared layout is reported, not hidden', () => {
  const dir = tempDir();
  const { file } = writeSix(dir, 'labeled.wav', { mask: 0x3f });
  const result = run(['inspect', file, '--mapping', '0:FR,1:FL,2:FC,3:LFE,4:BL,5:BR']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /文件声明为 FL，核对后实际为 FR/);
  fs.rmSync(dir, { recursive: true, force: true });
});

function md5Of(buffer) {
  return cryptoHash(buffer);
}

import crypto from 'node:crypto';
function cryptoHash(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}
