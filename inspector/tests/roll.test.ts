import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSampleChart } from '../src/sample.ts';
import { validateChart } from '../src/validate.ts';
import { createTimeline } from '../src/timeline.ts';
import { checkChart } from '../src/rules.ts';
import { computeLayout, hitTestNote, renderRoll, ROLL_GUTTER, ROLL_RULER_H } from '../src/ui/roll.ts';
import type { RollView } from '../src/ui/roll.ts';

/** 记录调用的最小 Canvas 2D mock（roll 只用到这些成员）。 */
class RecordingContext {
  calls: Array<[string, ...unknown[]]> = [];
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  font = '10px sans-serif';
  textAlign = 'start';
  textBaseline = 'alphabetic';
  shadowColor = 'transparent';
  shadowBlur = 0;
  measureText(text: string) {
    return { width: text.length * 7 };
  }
  save() { this.calls.push(['save']); }
  restore() { this.calls.push(['restore']); }
  clearRect(...args: unknown[]) { this.calls.push(['clearRect', ...args]); }
  fillRect(...args: unknown[]) { this.calls.push(['fillRect', ...args]); }
  strokeRect(...args: unknown[]) { this.calls.push(['strokeRect', ...args]); }
  beginPath() { this.calls.push(['beginPath']); }
  moveTo(...args: unknown[]) { this.calls.push(['moveTo', ...args]); }
  lineTo(...args: unknown[]) { this.calls.push(['lineTo', ...args]); }
  arcTo(...args: unknown[]) { this.calls.push(['arcTo', ...args]); }
  arc(...args: unknown[]) { this.calls.push(['arc', ...args]); }
  closePath() { this.calls.push(['closePath']); }
  fill() { this.calls.push(['fill']); }
  stroke() { this.calls.push(['stroke']); }
  clip() { this.calls.push(['clip']); }
  rect(...args: unknown[]) { this.calls.push(['rect', ...args]); }
  fillText(...args: unknown[]) { this.calls.push(['fillText', ...args]); }
  setLineDash(...args: unknown[]) { this.calls.push(['setLineDash', ...args]); }
}

function makeView(overrides: Partial<RollView> = {}): { view: RollView; ctx: RecordingContext } {
  const chart = validateChart(buildSampleChart());
  const timeline = createTimeline(chart);
  const result = checkChart(chart, timeline, 80);
  const plotW = 1000 - ROLL_GUTTER - 8;
  const pxPerMs = plotW / (timeline.durationMs + 240);
  const view: RollView = {
    chart,
    timeline,
    width: 1000,
    height: 600,
    startMs: 0,
    pxPerMs,
    visibleTrackIds: chart.tracks.map((t) => t.id),
    playheadMs: 0,
    highlightedNoteIds: [],
    issues: result.issues,
    unisons: result.unisons,
    ...overrides,
  };
  return { view, ctx: new RecordingContext() };
}

test('renderRoll 用记录上下文完整绘制且不抛错（含选中问题标注）', () => {
  const { view, ctx } = makeView({ selectedIssueId: 'judge-gap:lane-D:n13|n14', selectedNoteId: 'n14' });
  const layout = renderRoll(ctx as unknown as CanvasRenderingContext2D, view);
  assert.ok(ctx.calls.some(([name]) => name === 'fillRect'));
  assert.ok(ctx.calls.some(([name]) => name === 'fillText'));
  assert.ok(ctx.calls.some(([name]) => name === 'setLineDash'));
  // 播放头在 0ms：x = GUTTER
  assert.ok(Math.abs(layout.xOfTime(0) - ROLL_GUTTER) < 1e-9);
  assert.ok(layout.plotWidth > 800);
});

test('坐标映射与时间换算同源：n14@4795ms 的点击命中 n14', () => {
  const { view } = makeView();
  const layout = computeLayout(view);
  const n14Time = view.timeline.timeAtTick(69);
  assert.equal(n14Time, 4795);
  const x = layout.xOfTime(n14Time);
  const dIndex = view.visibleTrackIds.indexOf('lane-D');
  const y = layout.laneCenterY(dIndex);
  const hit = hitTestNote(view, x, y);
  assert.ok(hit, `应在 (${x.toFixed(1)}, ${y}) 命中 D 轨音符`);
  assert.equal(hit?.id, 'n14');
});

test('长按命中区域覆盖跨过停拍的 n08（停拍平台时间 3000ms 仍在长按条内）', () => {
  const { view } = makeView();
  const layout = computeLayout(view);
  const x = layout.xOfTime(3000); // 停拍 [2720,3220) 内
  const bIndex = view.visibleTrackIds.indexOf('lane-B');
  const y = layout.laneCenterY(bIndex);
  const hit = hitTestNote(view, x, y);
  assert.ok(hit);
  assert.equal(hit?.id, 'n08');
});

test('轨道标签 gutter 与空白区域不命中音符', () => {
  const { view } = makeView();
  assert.equal(hitTestNote(view, 20, 200), null); // gutter
  const layout = computeLayout(view);
  const aIndex = view.visibleTrackIds.indexOf('lane-A');
  const y = layout.laneCenterY(aIndex);
  // A 轨在 6000ms 附近没有音符（n07 最后在 1080ms）
  const x = layout.xOfTime(6000);
  assert.equal(hitTestNote(view, x, y), null);
});

test('每个问题被选中时对应的证据标注分支都能完整渲染', () => {
  const baseline = makeView();
  for (const issue of baseline.view.issues) {
    const { view: v, ctx: c } = makeView({
      selectedIssueId: issue.id,
      selectedNoteId: issue.noteIds[0],
      highlightedNoteIds: issue.noteIds,
    });
    assert.doesNotThrow(() => renderRoll(c as unknown as CanvasRenderingContext2D, v), `渲染 ${issue.id}`);
    assert.ok(c.calls.length > 20, `${issue.id} 应有实际绘制调用`);
  }
});

test('缩放与窄视口下停拍胶囊的宽 / 窄分支与整体渲染均不抛错', () => {
  // 放大：停拍带 500ms × 0.8 = 400px，走宽胶囊分支
  const zoomed = makeView({ pxPerMs: 0.8, startMs: 2400 });
  assert.doesNotThrow(() => renderRoll(zoomed.ctx as unknown as CanvasRenderingContext2D, zoomed.view));
  // 窄画布 + 全轨道：布局压缩，走窄胶囊 / 标签裁剪分支
  const narrow = makeView({ width: 360, height: 480 });
  assert.doesNotThrow(() => renderRoll(narrow.ctx as unknown as CanvasRenderingContext2D, narrow.view));
  // 只显示一条轨道
  const oneTrack = makeView({ visibleTrackIds: ['lane-B'] });
  assert.doesNotThrow(() => renderRoll(oneTrack.ctx as unknown as CanvasRenderingContext2D, oneTrack.view));
});

test('隐藏轨道后其音符不再参与命中', () => {
  const { view } = makeView({ visibleTrackIds: ['lane-A', 'lane-B', 'lane-C'] }); // 去掉 lane-D
  const layout = computeLayout(view);
  const x = layout.xOfTime(4795);
  const dY = ROLL_RULER_H + 3 * layout.laneHeight + layout.laneHeight / 2; // D 行位置已不存在
  // y 落在第三行（C）区域，而 n14 在 D：按可见行布局命中不到 n14
  const cY = layout.laneCenterY(2);
  const hit = hitTestNote(view, x, cY);
  assert.notEqual(hit?.id, 'n14');
  assert.equal(hitTestNote(view, x, dY), null);
});
