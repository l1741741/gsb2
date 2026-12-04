import { CHART_FORMAT, CHART_VERSION } from './types.js';
             
            
            
            
                  
           
              
                    

export class ChartValidationError extends Error {
           problems          ;

  constructor(problems          ) {
    super(`谱面 JSON 校验失败：\n- ${problems.join('\n- ')}`);
    this.name = 'ChartValidationError';
    this.problems = problems;
  }
}

function isPlainObject(value         )                                   {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value         )                  {
  return typeof value === 'number' && Number.isFinite(value);
}

function isIntegerTick(value         )                  {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function uniqueStrings(values          )          {
  return new Set(values).size === values.length;
}

/** 解析 JSON 文本并校验。失败时抛出 ChartValidationError（含全部问题）。 */
export function parseChartJson(text        )                  {
  let raw         ;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ChartValidationError([
      `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return validateChart(raw);
}

/** 校验一个已解析的 JSON 值，返回归一化谱面。 */
export function validateChart(raw         )                  {
  const problems           = [];
  if (!isPlainObject(raw)) {
    throw new ChartValidationError(['根节点必须是 JSON 对象']);
  }

  const divisions = raw.divisions;
  if (!Number.isInteger(divisions) || (divisions          ) < 1 || (divisions          ) > 64) {
    problems.push('divisions 必须是 1–64 之间的正整数（一拍内的整数格数）');
  }
  const div = Number.isInteger(divisions) && (divisions          ) > 0 ? (divisions          ) : 4;

  const initialBpm = raw.initialBpm;
  if (!isFiniteNumber(initialBpm) || initialBpm <= 0 || initialBpm > 1000) {
    problems.push('initialBpm 必须是 0–1000 之间的有限正数（速度大于零）');
  }

  // ---- tracks ----
  const rawTracks = raw.tracks;
  const tracks                            = [];
  const trackIds = new Set        ();
  if (!Array.isArray(rawTracks) || rawTracks.length === 0) {
    problems.push('tracks 必须是非空数组（至少一条轨道）');
  } else {
    rawTracks.forEach((item, index) => {
      const where = `tracks[${index}]`;
      if (!isPlainObject(item)) {
        problems.push(`${where} 必须是对象`);
        return;
      }
      const id = item.id;
      const name = item.name;
      if (typeof id !== 'string' || id.trim() === '') {
        problems.push(`${where}.id 必须是非空字符串`);
      } else if (trackIds.has(id)) {
        problems.push(`轨道 id 重复："${id}"`);
      } else {
        trackIds.add(id);
      }
      if (typeof name !== 'string' || name.trim() === '') {
        problems.push(`${where}.name 必须是非空字符串`);
      }
      if (item.color !== undefined && (typeof item.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(item.color))) {
        problems.push(`${where}.color 必须是 "#rrggbb" 形式的颜色字符串`);
      }
      if (typeof id === 'string' && typeof name === 'string') {
        tracks.push({ id, name, ...(typeof item.color === 'string' ? { color: item.color } : {}) });
      }
    });
  }

  // ---- beatPoints ----
  const beatPoints              = [];
  const beatTicks = new Set        ();
  if (raw.beatPoints !== undefined) {
    if (!Array.isArray(raw.beatPoints)) {
      problems.push('beatPoints 必须是数组');
    } else {
      raw.beatPoints.forEach((item, index) => {
        const where = `beatPoints[${index}]`;
        if (!isPlainObject(item) || !isIntegerTick(item.tick)) {
          problems.push(`${where}.tick 必须是非负整数格`);
          return;
        }
        const tick = item.tick;
        if (tick % div !== 0) {
          problems.push(`${where}.tick=${tick} 不在整拍网格上（应为 divisions=${div} 的倍数）`);
        }
        if (beatTicks.has(tick)) {
          problems.push(`拍点 tick=${tick} 重复`);
        }
        beatTicks.add(tick);
        beatPoints.push({
          tick,
          ...(typeof item.label === 'string' && item.label !== '' ? { label: item.label } : {}),
        });
      });
    }
  }

  // ---- tempoChanges ----
  const tempoChanges                = [];
  const tempoTicks = new Set        ();
  if (raw.tempoChanges !== undefined) {
    if (!Array.isArray(raw.tempoChanges)) {
      problems.push('tempoChanges 必须是数组');
    } else {
      raw.tempoChanges.forEach((item, index) => {
        const where = `tempoChanges[${index}]`;
        if (!isPlainObject(item) || !isIntegerTick(item.tick)) {
          problems.push(`${where}.tick 必须是非负整数格`);
          return;
        }
        if (item.tick === 0) {
          problems.push(`${where} 不能锚定 tick=0；起始速度请使用 initialBpm`);
        }
        if (!isFiniteNumber(item.bpm) || item.bpm <= 0 || item.bpm > 1000) {
          problems.push(`${where}.bpm 必须是 0–1000 之间的有限正数`);
        }
        if (tempoTicks.has(item.tick)) {
          problems.push(`速度变化在 tick=${item.tick} 重复（同一拍点只允许一个速度变化）`);
        }
        tempoTicks.add(item.tick);
        if (isFiniteNumber(item.bpm) && item.bpm > 0) {
          tempoChanges.push({ tick: item.tick, bpm: item.bpm });
        }
      });
    }
  }

  // ---- stops ----
  const stops             = [];
  const stopTicks = new Set        ();
  if (raw.stops !== undefined) {
    if (!Array.isArray(raw.stops)) {
      problems.push('stops 必须是数组');
    } else {
      raw.stops.forEach((item, index) => {
        const where = `stops[${index}]`;
        if (!isPlainObject(item) || !isIntegerTick(item.tick)) {
          problems.push(`${where}.tick 必须是非负整数格`);
          return;
        }
        if (!isFiniteNumber(item.durationMs) || item.durationMs <= 0 || item.durationMs > 600_000) {
          problems.push(`${where}.durationMs 必须是 0–600000 之间的有限正数（毫秒）`);
        }
        if (stopTicks.has(item.tick)) {
          problems.push(`停拍在 tick=${item.tick} 重复（同一拍点只允许一个停拍）`);
        }
        stopTicks.add(item.tick);
        const side = item.triggerSide;
        if (side !== undefined && side !== 'entry') {
          problems.push(`${where}.triggerSide 目前只支持 "entry"（停拍入口侧触发）`);
        }
        if (isFiniteNumber(item.durationMs) && item.durationMs > 0) {
          stops.push({
            tick: item.tick,
            durationMs: item.durationMs,
            ...(side === 'entry' ? { triggerSide: 'entry'          } : {}),
          });
        }
      });
    }
  }

  // ---- notes ----
  const notes              = [];
  const noteIds = new Set        ();
  if (!Array.isArray(raw.notes)) {
    problems.push('notes 必须是数组');
  } else {
    raw.notes.forEach((item, index) => {
      const where = `notes[${index}]`;
      if (!isPlainObject(item)) {
        problems.push(`${where} 必须是对象`);
        return;
      }
      const id = item.id;
      if (typeof id !== 'string' || id.trim() === '') {
        problems.push(`${where}.id 必须是非空字符串`);
      } else if (noteIds.has(id)) {
        problems.push(`音符编号重复："${id}"`);
      } else {
        noteIds.add(id);
      }
      if (typeof item.trackId !== 'string' || !trackIds.has(item.trackId)) {
        problems.push(`${where}.trackId="${String(item.trackId)}" 不在 tracks 中`);
      }
      if (item.type !== 'tap' && item.type !== 'hold') {
        problems.push(`${where}.type 必须是 "tap" 或 "hold"`);
      }
      if (!isIntegerTick(item.tick)) {
        problems.push(`${where}.tick 必须是非负整数格`);
      }
      if (item.type === 'hold') {
        if (!isIntegerTick(item.endTick)) {
          problems.push(`${where}.endTick 必须是非负整数格`);
        } else if (isIntegerTick(item.tick) && item.endTick <= item.tick) {
          problems.push(`${where}（${String(id)}）：长按 endTick 必须严格大于 tick`);
        }
      } else if (item.endTick !== undefined) {
        problems.push(`${where}（${String(id)}）：tap 点按不允许 endTick`);
      }
      if (
        typeof id === 'string' &&
        typeof item.trackId === 'string' &&
        (item.type === 'tap' || item.type === 'hold') &&
        isIntegerTick(item.tick) &&
        (item.type === 'tap' || (isIntegerTick(item.endTick) && item.endTick > item.tick))
      ) {
        notes.push({
          id,
          trackId: item.trackId,
          type: item.type,
          tick: item.tick,
          ...(item.type === 'hold' ? { endTick: item.endTick           } : {}),
        });
      }
    });
  }

  // ---- settings ----
  let minJudgeGapMs = 80;
  if (isPlainObject(raw.settings) && raw.settings.minJudgeGapMs !== undefined) {
    const gap = raw.settings.minJudgeGapMs;
    if (!isFiniteNumber(gap) || gap < 0 || gap > 10_000) {
      problems.push('settings.minJudgeGapMs 必须是 0–10000 之间的有限非负数');
    } else {
      minJudgeGapMs = gap;
    }
  }

  if (problems.length > 0) {
    throw new ChartValidationError(problems);
  }

  const sortedTempo = [...tempoChanges].sort((a, b) => a.tick - b.tick);
  const sortedStops = [...stops].sort((a, b) => a.tick - b.tick);
  const sortedBeatPoints = [...beatPoints].sort((a, b) => a.tick - b.tick);

  const maxNoteTick = notes.reduce((max, note) => Math.max(max, note.tick, note.endTick ?? note.tick), 0);
  const maxBeatTick = sortedBeatPoints.reduce((max, bp) => Math.max(max, bp.tick), 0);
  const endTick = Math.max(maxNoteTick, maxBeatTick, div);

  // 拍点缺省时补全整拍网格；若显式拍点未覆盖末尾，也补齐到 endTick 内的整拍。
  const beatSet = new Set(sortedBeatPoints.map((bp) => bp.tick));
  for (let tick = 0; tick <= endTick; tick += div) {
    if (!beatSet.has(tick)) sortedBeatPoints.push({ tick });
  }
  sortedBeatPoints.sort((a, b) => a.tick - b.tick);

  const chart                  = {
    format: CHART_FORMAT,
    version: CHART_VERSION,
    title: typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title : '未命名谱面',
    divisions: div,
    initialBpm: initialBpm          ,
    beatPoints: sortedBeatPoints,
    tempoChanges: sortedTempo,
    stops: sortedStops,
    tracks,
    notes,
    settings: { minJudgeGapMs },
    endTick,
  };
  return chart;
}

/** 供 UI / 报告使用：轨道 id → 轨道。 */
export function trackIndex(chart           , trackId        )         {
  return chart.tracks.findIndex((track) => track.id === trackId);
}

export { uniqueStrings };
