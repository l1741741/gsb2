// 文本测量与软折行。
//
// 设计约束：
// 1. 只在 SRT 显式换行切出的 hardLine 内部折行；hardLine 之间永远独立，
//    不会被合并成同一句，也不会跨 hardLine 重新断句。
// 2. 任何字符都不能丢。wrapLine 的结果重新拼接（软换行处直接相连）必须
//    与原 hardLine 逐字符相等，空格也不例外。
// 3. 中文（含 CJK 表意文字与全角标点）逐字可断；英文按“词 + 尾随空格”
//    成组，词中间不断。混排时两种规则在同一条行内同时生效。
// 4. 不缩字号：单个词/单字超宽时标记 overflow，由排版层上报，
//    不允许把字幕压到读不清。

// 全角/宽字符：CJK 统一表意文字、扩展区、兼容表意、假名、谚文音节、
// 全角标点等。覆盖常用范围即可，未命中的按窄字符处理。
const WIDE = /[　-〿぀-ゟ゠-ヿ㈀-㏿豈-﫿\p{Ideographic}＀-￯]/u;

export function isWide(ch) {
  return WIDE.test(ch);
}

// 把一行拆成原子 token：
// - 连续 ASCII/拉丁词（含内部标点与连字符）连同其后的连续空格作为一个词 token；
// - 行首空格单独成组；
// - 每个宽字符单独一个 token。
// 每个 token 记录 { text, wide }，token 顺序拼接 === 原行。
export function tokenize(line) {
  const tokens = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ' || ch === ' ') {
      let j = i;
      while (j < line.length && (line[j] === ' ' || line[j] === ' ')) j += 1;
      tokens.push({ text: line.slice(i, j), wide: false });
      i = j;
    } else if (isWide(ch)) {
      tokens.push({ text: ch, wide: true });
      i += 1;
    } else {
      let j = i;
      while (j < line.length) {
        const c = line[j];
        if (c === ' ' || c === ' ' || isWide(c)) break;
        j += 1;
      }
      while (j < line.length && (line[j] === ' ' || line[j] === ' ')) j += 1;
      tokens.push({ text: line.slice(i, j), wide: false });
      i = j;
    }
  }
  return tokens;
}

export function textWidth(text, measure) {
  let width = 0;
  for (const ch of text) width += measure(ch);
  return width;
}

// 在 maxWidth 内贪心折行。返回 { lines: string[], overflow: boolean }。
// 宽字符逐字可断（行首第一个原子除外）；窄词整体移动，词内不断。
export function wrapLine(line, maxWidth, measure) {
  if (typeof line !== 'string') throw new TypeError('line 必须是字符串');
  if (!Number.isFinite(maxWidth) || maxWidth < 0) {
    throw new RangeError('maxWidth 必须是非负数');
  }
  const tokens = tokenize(line);
  const lines = [];
  let current = '';
  let currentWidth = 0;
  let overflow = false;

  const pushCurrent = () => {
    lines.push(current);
    current = '';
    currentWidth = 0;
  };

  for (const token of tokens) {
    const tokenWidth = textWidth(token.text, measure);
    if (tokenWidth > maxWidth) overflow = true;

    if (current.length === 0) {
      // 行首：即使超宽也先放进来，保证不丢字符；超宽由 overflow 上报。
      current = token.text;
      currentWidth = tokenWidth;
      continue;
    }
    if (currentWidth + tokenWidth <= maxWidth) {
      current += token.text;
      currentWidth += tokenWidth;
    } else {
      pushCurrent();
      current = token.text;
      currentWidth = tokenWidth;
    }
  }
  if (lines.length === 0 || current.length > 0) pushCurrent();

  // 不变量校验：软折行只切位置、不增删字符。
  if (lines.join('') !== line) {
    throw new Error('内部错误：折行结果无法还原原文');
  }
  return { lines, overflow };
}

// 对整条字幕的 hardLines 做软折行。
// 返回 { displayLines, overflow }，displayLines 是最终逐行文本，
// hardLine 边界在 displayLines 中天然分段（互不拼接）。
export function wrapCue(hardLines, maxWidth, measure) {
  if (!Array.isArray(hardLines) || hardLines.length === 0) {
    throw new TypeError('hardLines 必须是非空数组');
  }
  const displayLines = [];
  let overflow = false;
  for (const hardLine of hardLines) {
    const result = wrapLine(hardLine, maxWidth, measure);
    displayLines.push(...result.lines);
    overflow = overflow || result.overflow;
  }
  return { displayLines, overflow };
}
