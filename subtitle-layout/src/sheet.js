// 位置单：交给后期排版的结构化产物，也是预览回读重画的唯一依据。
//
// 隔离规则：横屏（landscape）与竖屏（portrait）是位置单里两个独立顶层键，
// 读改写各自的键，横屏的重新计算永远不会覆盖竖屏结果。

import { validateRect } from './geometry.js';
import { formatTimecode, parseTimecode } from './time.js';

export const SHEET_SCHEMA_VERSION = 1;

function intervalOut(placement) {
  return {
    start: placement.start,
    end: placement.end,
    startTc: formatTimecode(placement.start),
    endTc: formatTimecode(placement.end),
    rect: placement.rect,
    ...(placement.conflicts ? { conflicts: placement.conflicts } : {}),
  };
}

function resultOut(result) {
  return {
    cueIndex: result.index,
    start: result.start,
    end: result.end,
    startTc: formatTimecode(result.start),
    endTc: formatTimecode(result.end),
    stable: result.stable,
    overflow: result.overflow,
    box: result.box,
    displayLines: result.displayLines,
    placements: result.placements.map(intervalOut),
  };
}

export function buildSheet({ source, config, layouts }) {
  const aspects = {};
  for (const [name, data] of Object.entries(layouts)) {
    aspects[name] = {
      canvas: { width: data.aspect.width, height: data.aspect.height },
      safe: data.aspect.safe,
      font: data.aspect.font,
      metrics: {
        boxPaddingX: data.aspect.boxPaddingX,
        boxPaddingY: data.aspect.boxPaddingY,
        lineGap: data.aspect.lineGap,
        cueGap: data.aspect.cueGap,
      },
      zones: data.aspect.zones,
      entries: data.layout.results.map(resultOut),
    };
  }
  return {
    schemaVersion: SHEET_SCHEMA_VERSION,
    generatedAt: optionsTimestamp(source),
    source: {
      srt: source.srtFile,
      config: source.configFile,
    },
    coordinateSystem: {
      origin: 'top-left',
      units: 'pixels',
      rectCoverage: 'half-open [x, x+width) x [y, y+height)',
      timeCoverage: 'half-open [start, end) in integer milliseconds',
      endpointHandoff: 'adjacent intervals never share a frame at touching endpoints',
    },
    aspects,
  };
}

function optionsTimestamp(source) {
  return source.generatedAt ?? null;
}

export function serializeSheet(sheet) {
  return `${JSON.stringify(sheet, null, 2)}\n`;
}

// 读回位置单：做结构校验，返回可直接用于重画的形态。
export function parseSheet(text) {
  let sheet;
  try {
    sheet = JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`位置单不是合法 JSON：${error.message}`);
  }
  if (sheet.schemaVersion !== SHEET_SCHEMA_VERSION) {
    throw new RangeError(`位置单 schemaVersion 不支持：${sheet.schemaVersion}`);
  }
  if (!sheet.aspects || typeof sheet.aspects !== 'object') {
    throw new SyntaxError('位置单缺少 aspects');
  }
  for (const [name, aspect] of Object.entries(sheet.aspects)) {
    validateRect(aspect.safe, `aspects.${name}.safe`);
    if (!Array.isArray(aspect.entries) || aspect.entries.length === 0) {
      throw new SyntaxError(`aspects.${name}.entries 为空`);
    }
    for (const entry of aspect.entries) {
      if (!Number.isInteger(entry.cueIndex)) {
        throw new SyntaxError(`aspects.${name} 存在缺少 cueIndex 的条目`);
      }
      if (!Array.isArray(entry.displayLines) || entry.displayLines.length === 0) {
        throw new SyntaxError(`条目 ${entry.cueIndex} 缺少 displayLines`);
      }
      for (const placement of entry.placements) {
        if (placement.rect !== null) validateRect(placement.rect, `条目 ${entry.cueIndex} 的 rect`);
        if (parseTimecode(placement.startTc) !== placement.start
          || parseTimecode(placement.endTc) !== placement.end) {
          throw new SyntaxError(`条目 ${entry.cueIndex} 的时间码与毫秒值不一致`);
        }
      }
    }
  }
  return sheet;
}

// 只替换一个画幅的结果，保留另一个画幅原样（横屏改动不覆盖竖屏）。
export function mergeAspect(sheet, aspectName, aspectBlock) {
  const next = structuredClone(sheet);
  next.aspects[aspectName] = aspectBlock;
  return next;
}

// 回读重画查询：与 layout.frameAt 同构，输入来自位置单而非内存排版结果。
export function frameFromSheet(sheet, aspectName, t) {
  const aspect = sheet.aspects[aspectName];
  if (!aspect) throw new RangeError(`位置单中没有画幅：${aspectName}`);
  const activeZones = aspect.zones.filter((zone) => t >= zone.start
    && (zone.end === null || t < zone.end));
  const visible = [];
  for (const entry of aspect.entries) {
    if (t < entry.start || t >= entry.end) continue;
    const placement = entry.placements.find((item) => t >= item.start && t < item.end) ?? null;
    visible.push({
      index: entry.cueIndex,
      displayLines: entry.displayLines,
      lineHeight: Math.round(aspect.font.fontPx * (aspect.font.lineHeight ?? 1.3)),
      rect: placement ? placement.rect : null,
      conflicts: placement ? placement.conflicts ?? [] : [],
    });
  }
  return { t, activeZones, visible, safe: aspect.safe, canvas: aspect.canvas };
}
