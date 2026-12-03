import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSrt, serializeSrt } from '../src/srt.js';

const SRT = [
  '1',
  '00:00:01,000 --> 00:00:04,000',
  '第一行中文 with spaces 混排',
  '第二行 Explicit  Break',
  '',
  '2',
  '00:00:04,500 --> 00:00:10,500',
  '单句字幕',
  '',
].join('\n');

test('解析保留序号、起止毫秒、原文与显式换行', () => {
  const cues = parseSrt(SRT);
  assert.equal(cues.length, 2);
  assert.deepEqual(cues[0], {
    index: 1,
    start: 1000,
    end: 4000,
    hardLines: ['第一行中文 with spaces 混排', '第二行 Explicit  Break'],
  });
  assert.equal(cues[1].hardLines.length, 1);
});

test('行内空格（含连续空格）逐字符保留', () => {
  const cues = parseSrt('1\n00:00:01,000 --> 00:00:02,000\nA  B   C');
  assert.equal(cues[0].hardLines[0], 'A  B   C');
});

test('支持 CRLF、CR 与 UTF-8 BOM', () => {
  const crlf = '﻿1\r\n00:00:01,000 --> 00:00:02,000\r\n你好\r\n';
  const cues = parseSrt(crlf);
  assert.equal(cues[0].hardLines[0], '你好');
});

test('显式换行始终是独立 hardLine，不会被合并', () => {
  const cues = parseSrt('1\n00:00:01,000 --> 00:00:02,000\n上句\n下句');
  assert.deepEqual(cues[0].hardLines, ['上句', '下句']);
});

test('序列化后重新解析得到等价结构', () => {
  const cues = parseSrt(SRT);
  const reparsed = parseSrt(serializeSrt(cues));
  assert.deepEqual(reparsed, cues);
});

test('错误输入被拒绝：序号非递增、时间倒置、缺文本', () => {
  assert.throws(
    () => parseSrt('2\n00:00:01,000 --> 00:00:02,000\nA\n\n1\n00:00:03,000 --> 00:00:04,000\nB'),
    /严格递增/,
  );
  assert.throws(
    () => parseSrt('1\n00:00:02,000 --> 00:00:01,000\n倒序'),
    /结束时间必须晚于开始时间/,
  );
  assert.throws(
    () => parseSrt('x\n00:00:01,000 --> 00:00:02,000\nA'),
    /序号必须是整数/,
  );
});
