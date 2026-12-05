/**
 * 文本动作片段导入器。
 *
 * 片段文本格式（.clip.txt，UTF-8，行式）：
 *
 *   # 以 # 或 ; 开头的行为注释，空行忽略
 *   name = run_straight          # 片段名（可选，缺省用文件名）
 *   cycle = 1.0                  # 周期长度（秒，可选；缺省取最后一个采样时刻）
 *   # 采样块：每行 8 个数字
 *   # t(秒)  root_x  root_y  heading_deg  footL_x  footL_y  footR_x  footR_y
 *   samples
 *   0.00  0.00  0.00   0.0   -0.10  0.10   0.10 -0.10
 *   ...
 *   1.00  1.20  0.00   0.0   -0.10  0.10   0.10 -0.10
 *   end
 *
 *   # 着地区间：contact <L|R> <开始秒> <结束秒>
 *   # 结束时刻大于 cycle 表示跨越循环边界（如 0.80 -> 1.25，cycle=1.0）；
 *   # 结束时刻 <= 开始时刻时按跨环简写处理（结束自动加一个周期）。
 *   contact L 0.80 1.25
 *   contact R 0.30 0.75
 *
 * 约定：采样行按时间升序，首行 t=0、末行 t=cycle（末行是“下一周期同一相位”
 * 的端点：根位置/无界朝向承载一个周期的累积位移，双脚相对偏移回到周期初姿态）。
 * 采样间隔可以任意（相邻行 dt 不必相等，两个片段也可以不同）。
 * 朝向列为角度（度），允许写成 179 / -179 这类跨越 ±180 的原始值，
 * 解析时会按短方向展开为连续无界角。
 */

import { degreesToRadians, mod, type FootId, type Vec2 } from './math.ts';

export interface SampleRow {
  /** 采样时刻（秒），位于 [0, cycleLength]。 */
  t: number;
  /** 根节点平面位置（片段坐标系，米）。 */
  root: Vec2;
  /** 原始朝向（度，折回 (-180,180] 的 authored 值，仅用于展示/接缝检测）。 */
  headingDegRaw: number;
  /** 解析后的连续无界朝向（弧度）。 */
  heading: number;
  /** 双脚相对根节点的局部偏移 (前向, 侧向)，米。 */
  footLocal: Record<FootId, Vec2>;
}

export interface ContactInterval {
  foot: FootId;
  /** 周期时间轴上的开始秒 a（0 <= a < cycle）。 */
  start: number;
  /** 结束秒 b；b 可能 > cycle（跨循环），也可能由跨环简写加过一个周期。 */
  end: number;
  /** 接触时长（秒）。 */
  length: number;
  /** 是否跨越循环边界（end > cycle）。 */
  crossesBoundary: boolean;
}

export interface MotionClip {
  name: string;
  cycleLength: number;
  rows: SampleRow[];
  contacts: ContactInterval[];
  /** 各相邻采样间隔的中位数（秒），仅用于展示。 */
  sampleInterval: number;
  /** 解析警告（不致命，例如接触区间超长）。 */
  warnings: string[];
}

export class ClipFormatError extends Error {
  readonly line?: number;

  constructor(message: string, line?: number) {
    super(line === undefined ? message : `第 ${line} 行: ${message}`);
    this.name = 'ClipFormatError';
    this.line = line;
  }
}

function parseNumber(token: string, lineNo: number, what: string): number {
  const value = Number(token);
  if (!Number.isFinite(value)) {
    throw new ClipFormatError(`${what} 必须是有限数字，收到 "${token}"`, lineNo);
  }
  return value;
}

function splitTokens(line: string): string[] {
  return line.trim().split(/\s+/).filter(Boolean);
}

function isFootToken(token: string): token is FootId {
  return token === 'L' || token === 'R';
}

/**
 * 解析文本动作片段。
 * @param text 片段文本
 * @param fallbackName 缺少 name 字段时使用的名字（通常是文件名）
 */
export function parseClipText(text: string, fallbackName = 'clip'): MotionClip {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new ClipFormatError('片段文本为空');
  }

  const lines = text.split(/\r?\n/);
  let name = fallbackName;
  let declaredCycle: number | null = null;
  const rawRows: Array<{ line: number; values: number[] }> = [];
  const contacts: ContactInterval[] = [];
  const warnings: string[] = [];

  let inSamples = false;
  let sampleHeaderSeen = false;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const stripped = rawLine.replace(/#.*$/, '').replace(/;.*$/, '').trim();
    if (stripped.length === 0) continue;

    const tokens = splitTokens(stripped);
    // 兼容 `name = x`、`name: x`、`name x` 三种键值写法（冒号可能粘在键上）。
    const keyword = tokens[0].replace(/:$/, '').toLowerCase();

    // 采样块边界
    if (keyword === 'samples' || keyword === '@samples' || keyword === '[samples]') {
      inSamples = true;
      sampleHeaderSeen = true;
      continue;
    }
    if (inSamples && (keyword === 'end' || keyword === 'endsamples' || keyword === 'end_samples')) {
      inSamples = false;
      continue;
    }

    // 键值元数据：name / cycle / interval（支持 = 、: 或空格分隔）
    if (!inSamples && (keyword === 'name' || keyword === 'cycle' || keyword === 'cycle_length' || keyword === 'period' || keyword === 'interval' || keyword === 'sample_interval')) {
      const rest = stripped.slice(tokens[0].length).replace(/^[\s=:]+/, '').trim();
      if (keyword === 'name') {
        name = rest || fallbackName;
        continue;
      }
      const value = parseNumber(rest, lineNo, keyword);
      if (value <= 0) throw new ClipFormatError(`${keyword} 必须为正数`, lineNo);
      if (keyword === 'cycle' || keyword === 'cycle_length' || keyword === 'period') {
        declaredCycle = value;
      }
      // interval 仅作文档记录，实际间隔由采样行推导
      continue;
    }

    // 着地区间：contact L a b  或  L a b
    const contactLike =
      (keyword === 'contact' || keyword === 'contacts') && tokens.length >= 4 && isFootToken(tokens[1])
        ? { foot: tokens[1], aToken: tokens[2], bToken: tokens[3], line: lineNo }
        : !inSamples && tokens.length >= 3 && isFootToken(tokens[0])
          ? { foot: tokens[0], aToken: tokens[1], bToken: tokens[2], line: lineNo }
          : null;
    if (contactLike) {
      const a = parseNumber(contactLike.aToken, contactLike.line, '接触开始时间');
      const bRaw = parseNumber(contactLike.bToken, contactLike.line, '接触结束时间');
      if (a < 0) throw new ClipFormatError('接触开始时间不能为负', contactLike.line);
      let b = bRaw;
      if (b <= a) {
        // 跨环简写：结束时刻是下一周期的相位，补一个周期长度（稍后知道 T 后修正）。
        b += declaredCycle ?? 0;
        if (declaredCycle === null) {
          warnings.push(`第 ${lineNo} 行: 跨环接触简写 ${tokens.join(' ')} 未声明 cycle，暂按末采样时刻归一化`);
        }
      }
      contacts.push({
        foot: contactLike.foot,
        start: a,
        end: b,
        length: b - a,
        crossesBoundary: false, // 周期确定后回填
      });
      continue;
    }

    // 采样数据行：固定 8 列数字（采样块内外都接受）；逐列严格解析，
    // 像 NaN / Infinity / 非数字 token 会在这里给出带行号的明确错误。
    if (tokens.length === 8) {
      const values = tokens.map((token) => parseNumber(token, lineNo, '采样列'));
      rawRows.push({ line: lineNo, values });
      continue;
    }

    if (!inSamples && sampleHeaderSeen === false && tokens.length <= 3) {
      // 可能是无法识别的短行（如节标题），给出明确错误而不是静默吞掉
      throw new ClipFormatError(`无法识别的行 "${stripped}"（采样行需要 8 个数字，接触行形如 "contact L 0.8 1.25"）`, lineNo);
    }
    throw new ClipFormatError(`无法解析的行 "${stripped}"`, lineNo);
  }

  if (rawRows.length < 2) {
    throw new ClipFormatError('至少需要 2 行采样数据（首行 t=0、末行 t=周期端点）');
  }

  // 先按书写顺序校验时间升序（导入的文本是作者数据，不静默重排）
  for (let i = 1; i < rawRows.length; i += 1) {
    if (rawRows[i].values[0] <= rawRows[i - 1].values[0] + 1e-12) {
      throw new ClipFormatError(
        `采样时刻必须按时间升序（第 ${rawRows[i].line} 行 t=${rawRows[i].values[0]} 不大于上一行）`,
        rawRows[i].line,
      );
    }
  }

  // 排序并校验时间
  rawRows.sort((a, b) => a.values[0] - b.values[0]);
  const times = rawRows.map((r) => r.values[0]);
  if (times[0] > 1e-9) {
    throw new ClipFormatError(`首行采样时刻必须为 0，实际为 ${times[0]}（第 ${rawRows[0].line} 行）`);
  }
  for (let i = 1; i < times.length; i += 1) {
    if (times[i] <= times[i - 1] + 1e-12) {
      throw new ClipFormatError(`采样时刻必须严格递增（第 ${rawRows[i].line} 行 t=${times[i]}）`);
    }
  }

  const lastTime = times[times.length - 1];
  const cycleLength = declaredCycle ?? lastTime;
  if (cycleLength <= 0) throw new ClipFormatError('周期长度必须为正数');
  if (Math.abs(lastTime - cycleLength) > 1e-6 * Math.max(1, cycleLength)) {
    throw new ClipFormatError(
      `末行采样时刻 ${lastTime} 与 cycle=${cycleLength} 不一致；请让末行落在周期端点，或省略 cycle 声明`,
    );
  }

  // 展开朝向为连续无界弧度（按短方向）
  const headingRawDeg = rawRows.map((r) => r.values[3]);
  const headingUnwrappedRad: number[] = [];
  let prev = degreesToRadians(headingRawDeg[0]);
  headingUnwrappedRad.push(prev);
  for (let i = 1; i < headingRawDeg.length; i += 1) {
    const current = degreesToRadians(headingRawDeg[i]);
    // wrapRadians 取 [-PI, PI) 短增量
    const delta = mod(current - prev + Math.PI, Math.PI * 2) - Math.PI;
    prev += delta;
    headingUnwrappedRad.push(prev);
  }

  const rows: SampleRow[] = rawRows.map((r, i) => ({
    t: r.values[0],
    root: { x: r.values[1], y: r.values[2] },
    headingDegRaw: headingRawDeg[i],
    heading: headingUnwrappedRad[i],
    footLocal: {
      L: { x: r.values[4], y: r.values[5] },
      R: { x: r.values[6], y: r.values[7] },
    },
  }));

  // 归一化接触区间（处理未声明 cycle 的跨环简写 + 回填跨环标记）
  for (const c of contacts) {
    if (c.end <= c.start) {
      c.end += cycleLength;
      c.length = c.end - c.start;
    }
    if (c.start >= cycleLength - 1e-9) {
      throw new ClipFormatError(`接触开始时间 ${c.start} 必须小于周期 ${cycleLength}`);
    }
    if (c.length > cycleLength + 1e-6) {
      warnings.push(`脚 ${c.foot} 的接触时长 ${c.length.toFixed(3)}s 超过一个周期 ${cycleLength}s`);
    }
    c.crossesBoundary = c.end > cycleLength + 1e-9;
  }

  const intervals = times.slice(1).map((t, i) => t - times[i]);
  intervals.sort((a, b) => a - b);
  const sampleInterval = intervals[Math.floor(intervals.length / 2)];

  return { name, cycleLength, rows, contacts, sampleInterval, warnings };
}
