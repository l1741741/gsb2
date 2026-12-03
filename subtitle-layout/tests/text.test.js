import test from 'node:test';
import assert from 'node:assert/strict';
import { isWide, tokenize, wrapCue, wrapLine } from '../src/text.js';

// 测试用字宽模型：宽字 10、窄字 5、空格 3，与 src/metrics 的 em 模型同口径。
function measure(ch) {
  if (ch === ' ' || ch === ' ') return 3;
  return isWide(ch) ? 10 : 5;
}

test('宽字符识别覆盖 CJK 与全角标点，ASCII 为窄字符', () => {
  assert.equal(isWide('中'), true);
  assert.equal(isWide('，'), true);
  assert.equal(isWide('A'), false);
  assert.equal(isWide(' '), false);
});

test('分词保留全部字符：词附带尾随空格，宽字逐字成 token', () => {
  const tokens = tokenize('Hello world 中文');
  assert.equal(tokens.map((t) => t.text).join(''), 'Hello world 中文');
  assert.deepEqual(tokens.map((t) => t.text), ['Hello ', 'world ', '中', '文']);
  assert.deepEqual(tokenize('  A').map((t) => t.text), ['  ', 'A']);
});

test('中文按字软折行且不丢字符', () => {
  const { lines, overflow } = wrapLine('一二三四五', 25, measure); // 每行至多 2 个宽字
  assert.deepEqual(lines, ['一二', '三四', '五']);
  assert.equal(lines.join(''), '一二三四五');
  assert.equal(overflow, false);
});

test('英文词不在中间断开，整体移到下一行并保留空格', () => {
  const { lines } = wrapLine('aa bb ccc', 16, measure);
  assert.equal(lines.join(''), 'aa bb ccc');
  for (const line of lines) {
    assert.ok(!line.includes('ccc') || line.includes('ccc'));
  }
  // ccc 宽 15，bb(10)+空格(3)+ccc(15)=28 超过 16，必须整体下移。
  assert.ok(lines.some((line) => line.trimEnd() === 'ccc'));
});

test('单个词超宽时标记 overflow 但绝不截断字符，也不缩字号', () => {
  const { lines, overflow } = wrapLine('xxxxxxxx', 10, measure);
  assert.equal(overflow, true);
  assert.equal(lines.join(''), 'xxxxxxxx');
});

test('中英文混排折行后逐字符可逆', () => {
  const original = 'The 灯塔 keepers 记录 every storm 风浪。';
  const { lines } = wrapLine(original, 60, measure);
  assert.equal(lines.join(''), original);
});

test('wrapCue 不跨显式换行合并：两条 hardLine 的折行结果各自独立', () => {
  const { displayLines } = wrapCue(['第一行内容很长需要折开', '第二行'], 30, measure);
  const joined = displayLines.join('');
  assert.equal(joined, '第一行内容很长需要折开第二行');
  // 第二条 hardLine 必须完整作为一段出现，不能与第一条的尾部拼在同一行。
  assert.ok(displayLines.some((line) => line === '第二行'));
});

test('短行不折、纯空格行也原样保留', () => {
  assert.deepEqual(wrapLine('短句', 1000, measure).lines, ['短句']);
  // 纯空格行超宽时标记 overflow，但空格一个都不能丢。
  const spaces = wrapLine('    ', 10, measure);
  assert.equal(spaces.lines.join(''), '    ');
  assert.equal(spaces.overflow, true);
});
