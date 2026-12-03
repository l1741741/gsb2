// 禁放区配置读取与校验。配置文件是可重建的纯 JSON，结构见 samples/zones.config.json。

import { validateRect } from './geometry.js';
import { parseTimecode } from './time.js';

function resolveZone(zone, aspectName, index) {
  validateRect(zone.rect, `${aspectName}.zones[${index}].rect`);
  const start = typeof zone.start === 'string' ? parseTimecode(zone.start) : zone.start;
  let end = zone.end;
  if (typeof end === 'string') end = parseTimecode(end);
  if (end === undefined) end = null;
  if (!Number.isInteger(start) || start < 0) {
    throw new RangeError(`${aspectName}.zones[${index}].start 非法`);
  }
  if (end !== null && (!Number.isInteger(end) || end <= start)) {
    throw new RangeError(`${aspectName}.zones[${index}].end 必须晚于 start（或为 null 表示持续到片尾）`);
  }
  return {
    id: zone.id ?? `${aspectName}-zone-${index + 1}`,
    label: zone.label,
    start,
    end,
    rect: zone.rect,
  };
}

function resolveAspect(raw, name) {
  if (!raw || typeof raw !== 'object') throw new TypeError(`配置缺少 ${name}`);
  const font = {
    family: raw.font?.family ?? 'sans-serif',
    weight: raw.font?.weight ?? 400,
    fontPx: raw.font?.fontPx,
    lineHeight: raw.font?.lineHeight ?? 1.3,
  };
  const aspect = {
    width: raw.width,
    height: raw.height,
    safe: raw.safe,
    font,
    boxPaddingX: raw.boxPaddingX ?? 24,
    boxPaddingY: raw.boxPaddingY ?? 12,
    lineGap: raw.lineGap ?? 4,
    cueGap: raw.cueGap ?? 16,
    zones: (raw.zones ?? []).map((zone, i) => resolveZone(zone, name, i)),
  };
  validateRect(aspect.safe, `${name}.safe`);
  if (!Number.isInteger(aspect.width) || !Number.isInteger(aspect.height)) {
    throw new TypeError(`${name}.width/height 必须是整数`);
  }
  if (!Number.isFinite(font.fontPx) || font.fontPx <= 0) {
    throw new RangeError(`${name}.font.fontPx 必须是正数`);
  }
  return aspect;
}

export function loadConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('配置根节点必须是对象');
  const config = {
    duration: raw.duration ?? null,
    aspects: {},
  };
  if (config.duration !== null) {
    config.duration = typeof raw.duration === 'string' ? parseTimecode(raw.duration) : raw.duration;
    if (!Number.isInteger(config.duration) || config.duration <= 0) {
      throw new RangeError('duration 必须是正整数毫秒或 SRT 时间码');
    }
  }
  for (const name of ['landscape', 'portrait']) {
    if (raw.aspects?.[name]) {
      config.aspects[name] = resolveAspect(raw.aspects[name], name);
    }
  }
  if (Object.keys(config.aspects).length === 0) {
    throw new TypeError('配置至少需要 aspects.landscape 或 aspects.portrait 之一');
  }
  return config;
}
