// UTF-8 SRT 读写。解析时保留：
// - 字幕原文（每一个字符，包括空格、混排的中英文与标点）；
// - 显式换行（SRT 文本块内部的换行），结构化为 hardLines；
// - 审定的起止时间与序号。
// 换行模块只能在 hardLines 内部做软折行，永远不允许把两条显式换行合并。

import { formatTimecode, parseTimecode } from './time.js';

const ARROW = /\s*-->\s*/;

function normalizeInput(text) {
  // 去 BOM；统一 CRLF/CR 为 LF。
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

export function parseSrt(input) {
  if (typeof input !== 'string') {
    throw new TypeError('SRT 内容必须是字符串（请先以 UTF-8 读取文件）');
  }
  const body = normalizeInput(input).trim();
  if (body.length === 0) return [];

  const blocks = body.split(/\n\s*\n/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length < 2) {
      throw new SyntaxError(`无法解析的 SRT 块（缺少时间行或文本）：\n${block}`);
    }

    const indexToken = lines[0].trim();
    if (!/^\d+$/.test(indexToken)) {
      throw new SyntaxError(`SRT 序号必须是整数，收到：${lines[0]}`);
    }
    const index = Number(indexToken);
    if (cues.length > 0 && index <= cues[cues.length - 1].index) {
      throw new SyntaxError(`SRT 序号必须严格递增，第 ${index} 条违规`);
    }

    const timeParts = lines[1].split(ARROW);
    if (timeParts.length !== 2) {
      throw new SyntaxError(`第 ${index} 条时间行格式错误，应为 00:00:00,000 --> 00:00:00,000`);
    }
    const start = parseTimecode(timeParts[0]);
    const end = parseTimecode(timeParts[1]);
    if (end <= start) {
      throw new RangeError(`第 ${index} 条字幕结束时间必须晚于开始时间`);
    }

    // 文本行不做 trim：行首行尾空格属于原文的一部分。
    const hardLines = lines.slice(2);
    if (hardLines.length === 0) {
      throw new SyntaxError(`第 ${index} 条字幕缺少文本`);
    }

    cues.push({ index, start, end, hardLines });
  }
  return cues;
}

export function serializeSrt(cues) {
  if (!Array.isArray(cues)) throw new TypeError('cues 必须是数组');
  return cues.map((cue) => {
    if (!Array.isArray(cue.hardLines) || cue.hardLines.length === 0) {
      throw new Error(`第 ${cue.index} 条字幕没有可写出的文本`);
    }
    return [
      String(cue.index),
      `${formatTimecode(cue.start)} --> ${formatTimecode(cue.end)}`,
      ...cue.hardLines,
    ].join('\n');
  }).join('\n\n') + '\n';
}
