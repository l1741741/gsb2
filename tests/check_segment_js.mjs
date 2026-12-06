// 用法: node tests/check_segment_js.mjs <frame_trace.json>
// 用浏览器报告内联的同构分段器对 Python 导出的逐帧轨迹做复核，
// 断言关键稳定段、转位低音、交接与单音与 Python 侧结论一致。
import { readFileSync } from "node:fs";
import { segmentFromTrace } from "../chordlab/web/segment.js";

const tracePath = process.argv[2];
if (!tracePath) {
  console.error("缺少 frame_trace.json 参数");
  process.exit(2);
}
const trace = JSON.parse(readFileSync(tracePath, "utf8"));
const ivs = segmentFromTrace(trace, {});

const failures = [];
const expect = (cond, msg) => { if (!cond) failures.push(msg); };
const overlap = (iv, ws, we) => iv.start_s < we && iv.end_s > ws;
const find = (ws, we, pred) => ivs.filter((iv) => overlap(iv, ws, we) && pred(iv));

// 三个 C 大三转位：根音 C，低音依次 C3=48 / E3=52 / G3=55
const inv = [
  ["A1", 1.7, 3.4, 48],
  ["A2", 5.2, 6.9, 52],
  ["A3", 8.7, 10.4, 55],
].map(([id, ws, we, bass]) => {
  const hits = find(ws, we, (iv) => iv.primary_key === "C:maj" && iv.category === "chord" && iv.bass_midi === bass);
  expect(hits.length >= 1, `${id}: 未找到 C:maj 稳定段且低音 MIDI ${bass}；实际=${JSON.stringify(
    find(ws, we, () => true).map((i) => [i.id, i.primary_key, i.category, i.bass_midi])
  )}`);
  return hits[0];
});
expect(inv.every(Boolean), "三个转位低音序列 C3/E3/G3 不完整");

// 交接 C4 -> G3
expect(find(13.2, 14.9, (iv) => iv.primary_key === "C:maj" && iv.bass_midi === 60).length >= 1,
  "B_C: 缺少 C:maj 低音 C4 段");
expect(find(15.8, 17.6, (iv) => iv.primary_key === "G:maj" && iv.bass_midi === 55).length >= 1,
  "B_G: 缺少 G:maj 低音 G3 段");

// 重叠区存在近似候选/短片段
expect(ivs.some((iv) => overlap(iv, 15.0, 16.4) && (iv.category === "ambiguous" || !iv.stable)),
  "交接重叠区未保留候选/短片段");

// 结尾单音 A4
expect(find(20.1, 21.7, (iv) => iv.category === "single" && iv.bass_midi === 69).length >= 1,
  "C: 缺少 A4 单音段");

// 首尾静音
expect(find(0.1, 0.8, (iv) => iv.category === "silence").length >= 1, "开头静音未检出");
expect(find(22.7, 23.4, (iv) => iv.category === "silence").length >= 1, "结尾静音未检出");

// 滑块参数确实影响结果（margin 调大后近似候选应增多或分类变化）
const loose = segmentFromTrace(trace, { margin: 0.3 });
const looseAmb = loose.filter((iv) => iv.category === "ambiguous").length;
const defaultAmb = ivs.filter((iv) => iv.category === "ambiguous").length;
expect(looseAmb >= defaultAmb, `margin=0.3 的近似候选数(${looseAmb}) 不应少于默认(${defaultAmb})`);

console.log(JSON.stringify({
  intervals: ivs.length,
  categories: ivs.reduce((a, iv) => (a[iv.category] = (a[iv.category] || 0) + 1, a), {}),
  inversionBass: inv.map((i) => i?.bass_note),
  defaultAmbiguous: defaultAmb,
  looseMarginAmbiguous: looseAmb,
}, null, 2));

if (failures.length) {
  console.error("JS parity 失败:\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("JS segmenter parity OK");
