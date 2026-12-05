import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseClipText, ClipFormatError } from '../src/format.ts';
import { samplesDir } from './helpers.ts';

const SAMPLE_HEADER = `# 注释行
name = inline_walk
cycle = 1.0
samples
0.00  0.00 0.00   0.0  -0.10  0.10  0.10 -0.10
0.25  0.30 0.00  10.0  -0.05  0.10  0.05 -0.10
0.50  0.60 0.00  20.0   0.05  0.10 -0.05 -0.10
0.75  0.90 0.00  30.0   0.10  0.10 -0.10 -0.10
1.00  1.20 0.00  40.0   0.10  0.10 -0.10 -0.10
end
contact L 0.90 0.10
contact R 0.30 0.70
`;

test('解析自带三个样张：不同周期长度与采样间隔、跨环接触', () => {
  const files = ['run_straight.clip.txt', 'turn_seam.clip.txt', 'turn_right.clip.txt'];
  const expected = [
    { name: 'run_straight', T: 1.0, rows: 21, dt: 0.05 },
    { name: 'turn_seam', T: 0.8, rows: 11, dt: 0.08 },
    { name: 'turn_right', T: 0.9, rows: 10, dt: 0.1 },
  ];
  files.forEach((file, i) => {
    const text = readFileSync(join(samplesDir, file), 'utf8');
    const clip = parseClipText(text, file);
    assert.equal(clip.name, expected[i].name, file);
    assert.equal(clip.cycleLength, expected[i].T, file);
    assert.equal(clip.rows.length, expected[i].rows, file);
    assert.ok(Math.abs(clip.sampleInterval - expected[i].dt) < 1e-9, `${file} dt=${clip.sampleInterval}`);
  });

  const straight = parseClipText(readFileSync(join(samplesDir, 'run_straight.clip.txt'), 'utf8'));
  const lContact = straight.contacts.find((c) => c.foot === 'L');
  assert.ok(lContact, '左脚接触区间存在');
  assert.equal(lContact.start, 0.8);
  assert.equal(lContact.end, 1.25);
  assert.equal(lContact.crossesBoundary, true);
  assert.ok(Math.abs(lContact.length - 0.45) < 1e-9);
});

test('解析内联片段：跨环简写 b<=a 自动补周期，朝向原始值保留', () => {
  const clip = parseClipText(SAMPLE_HEADER);
  assert.equal(clip.name, 'inline_walk');
  assert.equal(clip.cycleLength, 1.0);
  const l = clip.contacts.find((c) => c.foot === 'L')!;
  assert.equal(l.start, 0.9);
  assert.equal(l.end, 1.1);
  assert.equal(l.crossesBoundary, true);
  const r = clip.contacts.find((c) => c.foot === 'R')!;
  assert.equal(r.end, 0.7);
  assert.equal(r.crossesBoundary, false);
  assert.deepEqual(
    clip.rows.map((r) => r.headingDegRaw),
    [0, 10, 20, 30, 40],
  );
  // 根与双脚列被正确读入
  assert.deepEqual(clip.rows[0].root, { x: 0, y: 0 });
  assert.deepEqual(clip.rows[0].footLocal.L, { x: -0.1, y: 0.1 });
  assert.deepEqual(clip.rows[1].footLocal.R, { x: 0.05, y: -0.1 });
});

test('支持 contact 前缀与裸 L/R 两种接触行写法，以及 name: 键值', () => {
  const text = `name: weird
cycle: 0.5
samples
0 0 0 0 0 0 0 0
0.5 0.5 0 0 0 0 0 0
end
L 0.1 0.4
contact R 0.0 0.2
`;
  const clip = parseClipText(text);
  assert.equal(clip.name, 'weird');
  assert.equal(clip.cycleLength, 0.5);
  assert.equal(clip.contacts.length, 2);
  assert.equal(clip.contacts[0].foot, 'L');
  assert.equal(clip.contacts[1].foot, 'R');
});

test('拒绝空文本、少于两行、时间非递增、周期与末行不一致和非法数字', () => {
  assert.throws(() => parseClipText(''), ClipFormatError);
  assert.throws(() => parseClipText('# only comment\nname x\n'), /至少需要 2 行/);
  const badTime = `cycle 1
samples
0 0 0 0 0 0 0 0
0.5 0 0 0 0 0 0 0
0.4 0 0 0 0 0 0 0
end`;
  assert.throws(() => parseClipText(badTime), /升序|递增/);
  const badCycle = `cycle 2
samples
0 0 0 0 0 0 0 0
1 1 0 0 0 0 0 0
end`;
  assert.throws(() => parseClipText(badCycle), /cycle/);
  const badNumber = `cycle 1
samples
0 0 0 0 0 0 0 0
1 NaN 0 0 0 0 0 0
end`;
  assert.throws(() => parseClipText(badNumber), /有限数字/);
  const badLine = `cycle 1
samples
0 0 0 0 0 0 0 0
1 1 0 0 0 0 0 0
end
这是一行无法识别的内容
`;
  assert.throws(() => parseClipText(badLine), /无法解析/);
});
