// chordlab 交互分段器：chordlab/segment.py 的同构移植。
// 同时被 HTML 报告内联使用和 Node 单元测试导入；不依赖 DOM。
//
// 输入 trace 结构见 chordlab/segment.frame_trace：
// { sample_rate, n_samples, hop_samples, frames: [
//   { i, t, c(center_sample), db, rms, flux, sil, active:[midi], bass, pc[12], sc[24] } ] }

export const SIL = "SIL";
export const SINGLE_CODE = "N";
export const WEAK_CODE = "W";

export const CATEGORY_ZH = {
  silence: "静音",
  single: "只有单音",
  insufficient: "证据不足",
  ambiguous: "两个近似候选",
  chord: "稳定和弦",
};

const PITCH_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function buildChordKeys() {
  const keys = [];
  for (let pc = 0; pc < 12; pc++) {
    keys.push(`${PITCH_NAMES[pc]}:maj`);
    keys.push(`${PITCH_NAMES[pc]}:min`);
  }
  return keys;
}

export const CHORD_KEYS = buildChordKeys();

const TEMPLATE_PCS = {};
for (let pc = 0; pc < 12; pc++) {
  TEMPLATE_PCS[`${PITCH_NAMES[pc]}:maj`] = [pc, (pc + 4) % 12, (pc + 7) % 12];
  TEMPLATE_PCS[`${PITCH_NAMES[pc]}:min`] = [pc, (pc + 3) % 12, (pc + 7) % 12];
}

export function labelDisplay(key) {
  if (key === "N") return "无和弦";
  if (key === "SIL") return "静音";
  const [name, q] = key.split(":");
  return `${name} ${q === "maj" ? "大三" : "小三"}`;
}

export function labelShort(key) {
  if (key === "N") return "N";
  if (key === "SIL") return "SIL";
  const [name, q] = key.split(":");
  return `${name}${q === "maj" ? "maj" : "min"}`;
}

export function midiToName(m) {
  if (m === null || m === undefined) return null;
  const pc = ((m % 12) + 12) % 12;
  const octave = Math.floor(m / 12) - 1;
  return `${PITCH_NAMES[pc]}${octave}`;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let k = 0; k < a.length; k++) {
    dot += a[k] * b[k];
    na += a[k] * a[k];
    nb += b[k] * b[k];
  }
  if (na <= 1e-12 || nb <= 1e-12) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function templateVector(key) {
  const v = new Array(12).fill(0);
  for (const p of TEMPLATE_PCS[key]) v[p] = 1;
  return v;
}

const TEMPLATE_VECTORS = {};
for (const k of CHORD_KEYS) TEMPLATE_VECTORS[k] = templateVector(k);

export function scoreChords(chroma) {
  return CHORD_KEYS.map((k) => [k, cosine(chroma, TEMPLATE_VECTORS[k])])
    .sort((a, b) => (b[1] - a[1]) || (CHORD_KEYS.indexOf(a[0]) - CHORD_KEYS.indexOf(b[0])));
}

export function smoothScoreVectors(vectors, radius) {
  const n = vectors.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n - 1, i + radius);
    const width = hi - lo + 1;
    const dim = vectors[i].length;
    const acc = new Array(dim).fill(0);
    for (let j = lo; j <= hi; j++) {
      for (let k = 0; k < dim; k++) acc[k] += vectors[j][k];
    }
    out.push(acc.map((a) => a / width));
  }
  return out;
}

export function argmaxKey(scores) {
  let bestI = 0;
  let bestV = scores[0];
  for (let i = 1; i < scores.length; i++) {
    if (scores[i] > bestV) { bestV = scores[i]; bestI = i; }
  }
  return CHORD_KEYS[bestI];
}

export function frameCodes(frames, smooth, silenceDb) {
  return frames.map((f, i) => {
    if (f.db < silenceDb) return SIL;
    if (f.active.length <= 1) return SINGLE_CODE;
    if (f.active.length === 0) return WEAK_CODE;
    return argmaxKey(smooth[i]);
  });
}

export function majorityVote(codes, radius) {
  const n = codes.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n - 1, i + radius);
    const counts = new Map();
    const order = [];
    for (let j = lo; j <= hi; j++) {
      const c = codes[j];
      if (!counts.has(c)) { counts.set(c, 0); order.push(c); }
      counts.set(c, counts.get(c) + 1);
    }
    let best = order[0];
    let bestCount = counts.get(best);
    for (const c of order.slice(1)) {
      if (counts.get(c) > bestCount) { bestCount = counts.get(c); best = c; }
    }
    out.push(best);
  }
  return out;
}

export function buildRuns(codes) {
  const runs = [];
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (runs.length && runs[runs.length - 1][0] === c) {
      runs[runs.length - 1][2] = i;
    } else {
      runs.push([c, i, i]);
    }
  }
  return runs;
}

export function runDurationMs(run, hop, sr) {
  const [, f0, f1] = run;
  return ((f1 - f0 + 1) * hop) / sr * 1000;
}

export function enforceMinStable(runs, hop, sr, minMs) {
  const rs = runs.map((r) => [...r]);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 1; i < rs.length - 1; i++) {
      if (runDurationMs(rs[i], hop, sr) < minMs && rs[i - 1][0] === rs[i + 1][0]) {
        rs[i - 1] = [rs[i - 1][0], rs[i - 1][1], rs[i + 1][2]];
        rs.splice(i + 1, 1);
        rs.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return rs;
}

function medianVotes(votes) {
  if (!votes.length) return [null, 0, 0];
  const sorted = [...votes].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const bass = Math.round(med);
  const consistent = votes.filter((b) => b === bass).length / votes.length;
  return [bass, consistent, votes.length];
}

export const DEFAULT_OPTS = {
  minStableMs: 450,
  margin: 0.08,
  evidenceMin: 0.6,
  silenceDb: -48,
  scoreRadius: 1,
  voteRadius: 1,
  persistRatio: 0.6,
};

export function classifyRun(frames, run, opts, startSample, endSample, sr) {
  const [code, f0, f1] = run;
  const part = frames.slice(f0, f1 + 1);
  const nFrames = part.length;
  const accum = new Array(12).fill(0);
  const pcFrames = new Array(12).fill(0);
  for (const f of part) {
    for (let p = 0; p < 12; p++) accum[p] += f.pc[p];
    for (const m of f.active) pcFrames[((m % 12) + 12) % 12] += 1;
  }
  const ranked = scoreChords(accum);
  const candidates = ranked.slice(0, 6).map(([k, s]) => ({
    key: k, display: labelDisplay(k), short: labelShort(k), score: Math.round(s * 10000) / 10000,
  }));
  const pcTotal = accum.reduce((a, b) => a + b, 0) || 1;
  const topPitchClasses = accum.map((v, p) => ({ pc: PITCH_NAMES[p], share: v / pcTotal }))
    .sort((a, b) => (b.share - a.share) || (PITCH_NAMES.indexOf(a.pc) - PITCH_NAMES.indexOf(b.pc)))
    .slice(0, 6)
    .map((x) => ({ pc: x.pc, share: Math.round(x.share * 1e4) / 1e4 }));
  const [s1Key, s1] = ranked[0];
  const [s2Key, s2] = ranked[1] || ["N", 0];
  const gap = s1 - s2;

  const bassVotes = part.map((f) => f.bass).filter((b) => b !== null && b !== undefined);
  const [bassMidi, bassConsistency, bassVoteFrames] = medianVotes(bassVotes);

  const dbSorted = part.map((f) => f.db).sort((a, b) => a - b);
  const medianDb = dbSorted[Math.floor(dbSorted.length / 2)];
  const durationS = (endSample - startSample) / sr;
  const durationMs = durationS * 1000;

  const persistNeed = Math.max(1, Math.round(opts.persistRatio * nFrames));
  const persistentPcs = [];
  for (let p = 0; p < 12; p++) if (pcFrames[p] >= persistNeed) persistentPcs.push(p);

  const hints = [];
  let category = "chord";
  let primaryKey = s1Key;
  let alternativeKey = null;

  if (code === SIL || medianDb < opts.silenceDb) {
    category = "silence";
    primaryKey = SIL;
    hints.push(`中位电平 ${medianDb.toFixed(1)} dBFS，低于静音门限 ${opts.silenceDb} dBFS`);
  } else if (persistentPcs.length === 0) {
    category = "insufficient";
    primaryKey = s1Key;
    hints.push("有声但全程没有持续确认的键音/音名集合，证据不足，保留候选供核听");
  } else if (persistentPcs.length === 1) {
    category = "single";
    primaryKey = "N";
    const p = persistentPcs[0];
    hints.push(`持续音名仅 ${PITCH_NAMES[p]}（${pcFrames[p]}/${nFrames} 帧），按单音处理`);
    if (bassMidi !== null) {
      hints.push(`听到的最低有效音为 ${midiToName(bassMidi)}（低音一致率 ${(bassConsistency * 100).toFixed(0)}%）`);
    }
  } else {
    hints.push(`累计证据最佳候选 ${labelDisplay(s1Key)}，余弦分 ${s1.toFixed(3)}`);
    hints.push(`次选 ${labelDisplay(s2Key)}，分差 ${gap.toFixed(3)}（门限 ${opts.margin.toFixed(2)}）`);
    if (s1 < opts.evidenceMin) {
      category = "insufficient";
      hints.push(`最佳分 ${s1.toFixed(3)} 低于证据门限 ${opts.evidenceMin.toFixed(2)}`);
    } else if (gap < opts.margin) {
      category = "ambiguous";
      alternativeKey = s2Key;
      hints.push("前两名分差小于可调分差门限，列为近似候选，需人工核听");
    }
  }

  const stable = durationMs >= opts.minStableMs;
  // 静音区间不报告低音（边缘帧可能因窗长拖入相邻起奏）
  const bassOut = category === "silence" ? null : bassMidi;
  if (bassOut !== null) {
    hints.push(`最低有效音 ${midiToName(bassOut)}（MIDI ${bassOut}，帧一致率 ${(bassConsistency * 100).toFixed(0)}%，${bassVoteFrames} 帧）`);
  }
  if (!stable && category !== "silence") {
    hints.push(`时长 ${durationMs.toFixed(0)} ms 短于最短稳定时间 ${opts.minStableMs.toFixed(0)} ms，保留但不视为稳定段`);
  }

  let confidence = "medium";
  if (category === "silence") confidence = "high";
  else if (category === "chord" && stable && s1 >= 0.82 && gap >= 0.12 && bassConsistency >= 0.75) confidence = "high";
  else if (category === "ambiguous" || category === "insufficient" || !stable) confidence = "low";

  let primaryDisplay;
  if (category === "silence") primaryDisplay = "静音";
  else if (category === "single") primaryDisplay = bassMidi !== null ? `无和弦 · 单音 ${midiToName(bassMidi)}` : "无和弦 · 单音";
  else primaryDisplay = labelDisplay(primaryKey);

  return {
    code, category, category_zh: CATEGORY_ZH[category], stable,
    frame_first: f0, frame_last: f1, n_frames: nFrames,
    start_sample: startSample, end_sample: endSample,
    start_s: Math.round((startSample / sr) * 1e4) / 1e4,
    end_s: Math.round((endSample / sr) * 1e4) / 1e4,
    duration_s: Math.round(durationS * 1e4) / 1e4,
    primary_key: primaryKey, primary_display: primaryDisplay,
    alternative_key: alternativeKey,
    alternative_display: alternativeKey ? labelDisplay(alternativeKey) : null,
    candidates,
    top_pitch_classes: topPitchClasses,
    bass_midi: bassOut, bass_note: midiToName(bassOut),
    bass_consistency: bassOut === null ? 0 : Math.round(bassConsistency * 1000) / 1000,
    bass_vote_frames: bassOut === null ? 0 : bassVoteFrames,
    persistent_pcs: persistentPcs.map((p) => PITCH_NAMES[p]),
    top_score: Math.round(s1 * 1e4) / 1e4,
    score_gap: Math.round(gap * 1e4) / 1e4,
    median_db: Math.round(medianDb * 10) / 10,
    confidence, hints,
  };
}

// 主入口：trace -> 区间列表（与 Python segment_frames 同参同序）
export function segmentFromTrace(trace, opts = {}) {
  const o = { ...DEFAULT_OPTS, ...opts };
  const frames = trace.frames;
  const sr = trace.sample_rate;
  const n = trace.n_samples;
  const hop = trace.hop_samples;
  const smooth = smoothScoreVectors(frames.map((f) => f.sc), o.scoreRadius);
  const codes = frameCodes(frames, smooth, o.silenceDb);
  const voted = majorityVote(codes, o.voteRadius);
  let runs = buildRuns(voted);
  runs = enforceMinStable(runs, hop, sr, o.minStableMs);

  const intervals = runs.map((run) => {
    const [, f0, f1] = run;
    const start = f0 === 0 ? 0 : Math.max(0, frames[f0].c - Math.floor(hop / 2));
    const end = f1 === frames.length - 1 ? n : Math.min(n, frames[f1].c + Math.floor(hop / 2));
    return classifyRun(frames, run, o, start, end, sr);
  });
  intervals.forEach((iv, i) => { iv.id = `I${String(i + 1).padStart(2, "0")}`; });
  return intervals;
}
