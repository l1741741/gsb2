// 时间口径（全工程统一，禁止在别处另立约定）：
// - 内部时间一律为整数毫秒，相对片首 00:00:00,000。
// - 所有时间区间都是半开区间 [start, end)：start 时刻生效，end 时刻恰好失效。
//   因此两条区间在端点交接时（前者 end === 后者 start）不会共同占用任何一帧。
// - 帧映射（仅用于与后期核对，引擎本身不量化到帧）：第 n 帧覆盖
//   [n/fps*1000, (n+1)/fps*1000) 毫秒；frameIndexAt(t) = floor(t * fps / 1000)。

const TIMECODE = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$|^(\d{1,2}):(\d{2})[,.](\d{1,3})$/;

function pad(value, width) {
  return String(value).padStart(width, '0');
}

export function parseTimecode(input) {
  if (typeof input !== 'string') {
    throw new TypeError(`时间码必须是字符串，收到 ${typeof input}`);
  }
  const match = input.trim().match(TIMECODE);
  if (!match) {
    throw new RangeError(`无法识别的时间码：${input}`);
  }
  let hours;
  let minutes;
  let seconds;
  let millis;
  if (match[1] !== undefined) {
    [, hours, minutes, seconds, millis] = match;
  } else {
    hours = 0;
    minutes = match[5];
    seconds = match[6];
    millis = match[7];
  }
  const ms = Number(hours) * 3_600_000
    + Number(minutes) * 60_000
    + Number(seconds) * 1_000
    + Number(millis.padEnd(3, '0'));
  if (!Number.isInteger(ms) || ms < 0) {
    throw new RangeError(`时间码换算结果非法：${input}`);
  }
  return ms;
}

export function formatTimecode(ms) {
  if (!Number.isInteger(ms) || ms < 0) {
    throw new RangeError(`毫秒数必须是非负整数，收到 ${ms}`);
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  const millis = ms % 1_000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)},${pad(millis, 3)}`;
}

// 半开区间判定：t === end 时不算生效。
// end 为 null/undefined 表示持续到片尾（右端为 +Infinity）。
export function isActive(interval, t) {
  const end = interval.end === null || interval.end === undefined
    ? Number.POSITIVE_INFINITY
    : interval.end;
  return t >= interval.start && t < end;
}

export function frameIndexAt(ms, fps) {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError('fps 必须是正数');
  }
  return Math.floor((ms * fps) / 1000);
}

export function intervalsOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}
