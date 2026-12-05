import test from 'node:test';
import assert from 'node:assert/strict';
import { drawGround, DEFAULT_GROUND_LAYERS, type GroundLayerVisibility } from '../src/drawGround.ts';
import { drawTimeline, buildTimelineInput, timelineX, timelineTimeAt, TIMELINE_CANVAS_HEIGHT } from '../src/drawTimeline.ts';
import { buildGroundModel, createCamera } from '../src/trajectory.ts';
import { defaultSession } from './helpers.ts';

/** 记录式 Canvas 2D 上下文：不做真实光栅化，只记录调用契约。 */
class RecordingContext {
  commands: Array<{ name: string; args: unknown[] }> = [];
  fillStyle = '#000';
  strokeStyle = '#000';
  lineWidth = 1;
  globalAlpha = 1;
  font = '10px sans-serif';
  textAlign = 'left';
  textBaseline = 'alphabetic';
  lineJoin = 'miter';
  lineCap = 'butt';

  #record(name: string, args: unknown[]): void {
    this.commands.push({ name, args });
  }
  save() { this.#record('save', []); }
  restore() { this.#record('restore', []); }
  clearRect(...args: number[]) { this.#record('clearRect', args); }
  fillRect(...args: number[]) { this.#record('fillRect', args); }
  strokeRect(...args: number[]) { this.#record('strokeRect', args); }
  rect(...args: number[]) { this.#record('rect', args); }
  beginPath() { this.#record('beginPath', []); }
  moveTo(...args: number[]) { this.#record('moveTo', args); }
  lineTo(...args: number[]) { this.#record('lineTo', args); }
  closePath() { this.#record('closePath', []); }
  arc(...args: number[]) { this.#record('arc', args); }
  fill() { this.#record('fill', []); }
  stroke() { this.#record('stroke', []); }
  setLineDash(args: number[]) { this.#record('setLineDash', args); }
  fillText(...args: unknown[]) { this.#record('fillText', args); }
  strokeText(...args: unknown[]) { this.#record('strokeText', args); }
  measureText(text: string) { return { width: text.length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }; }
}

function ctx(): RecordingContext {
  return new RecordingContext();
}

test('地面图在冲突时刻完整绘制轨迹、锚点、冲突几何与文字且不抛错', () => {
  const session = defaultSession();
  const recording = ctx();
  const model = buildGroundModel(session, 0.78, 1180, 640, 240);
  drawGround(recording as unknown as CanvasRenderingContext2D, model, DEFAULT_GROUND_LAYERS);

  const names = recording.commands.map((c) => c.name);
  assert.ok(names.includes('fillRect'), '绘制背景');
  assert.ok(names.filter((n) => n === 'moveTo').length >= 20, '网格与轨迹折线起点');
  assert.ok(names.filter((n) => n === 'lineTo').length > 500, '轨迹折线线段');
  assert.ok(names.includes('arc'), '根/脚/标记圆点');
  const texts = recording.commands.filter((c) => c.name === 'fillText').map((c) => String(c.args[0]));
  assert.ok(texts.some((t) => t.includes('切换前锚点')), '绘制锚点标签');
  assert.ok(texts.some((t) => t.includes('目标落点')), '绘制目标落点标签');
  assert.ok(texts.some((t) => t.includes('双脚约束冲突')), '绘制冲突标注');
  assert.ok(texts.some((t) => t.includes('x →')), '绘制坐标轴标注');
});

test('关闭全部轨迹图层后只保留背景与网格，不画任何姿态标记', () => {
  const session = defaultSession();
  const recording = ctx();
  const model = buildGroundModel(session, 0.78, 1180, 640, 120);
  const hidden: GroundLayerVisibility = { source: false, target: false, plain: false, locked: false, diagnostics: false };
  drawGround(recording as unknown as CanvasRenderingContext2D, model, hidden);
  const names = recording.commands.map((c) => c.name);
  assert.ok(names.includes('fillRect'));
  assert.equal(names.includes('arc'), false, '无当前标记/锚点圆点');
  const texts = recording.commands.filter((c) => c.name === 'fillText').map((c) => String(c.args[0]));
  assert.ok(!texts.some((t) => t.includes('锚点') || t.includes('冲突') || t.includes('落点')), '诊断文字不应绘制');
  // 网格坐标标签仍在
  assert.ok(texts.some((t) => /^-?\d/.test(t)));
});

test('地面相机把包围盒中心映射到画布中心且缩放为正', () => {
  const camera = createCamera({ minX: -2, minY: -2, maxX: 2, maxY: 2 }, 800, 400);
  const center = camera.toScreen({ x: 0, y: 0 });
  assert.ok(Math.abs(center.x - 400) < 1e-9 && Math.abs(center.y - 200) < 1e-9);
  assert.ok(camera.scale > 0);
  const round = camera.toWorld(...Object.values(camera.toScreen({ x: 0.7, y: -0.3 })) as [number, number]);
  assert.ok(Math.abs(round.x - 0.7) < 1e-9 && Math.abs(round.y + 0.3) < 1e-9);
});

test('时间轴绘制接触条带、冲突行与播放头，指针换算与 x 映射互逆', () => {
  const session = defaultSession();
  const diagnosis = session.diagnose();
  const recording = ctx();
  const width = 1180;
  drawTimeline(recording as unknown as CanvasRenderingContext2D, width, buildTimelineInput(session, diagnosis.conflicts, 0.78));

  const names = recording.commands.map((c) => c.name);
  assert.ok(names.includes('fillRect'), '条带/底色');
  assert.ok(names.includes('strokeRect'), '锚点/落点描边');
  const texts = recording.commands.filter((c) => c.name === 'fillText').map((c) => String(c.args[0]));
  assert.ok(texts.some((t) => t.includes('t=0.78')), '播放头时间 pill');
  assert.ok(texts.some((t) => t.includes('冲突')), '冲突行标签');
  assert.ok(TIMELINE_CANVAS_HEIGHT === 196);

  for (const t of [0, 0.37, 0.78, 1.5, session.span]) {
    const x = timelineX(t, session.span, width);
    assert.ok(Math.abs(timelineTimeAt(x, session.span, width) - t) < 1e-9);
  }
  assert.equal(timelineTimeAt(-100, session.span, width), 0);
  assert.equal(timelineTimeAt(width + 100, session.span, width), session.span);
});

test('视图模型包含四种模式的完整采样帧与有限包围盒', () => {
  const session = defaultSession();
  const model = buildGroundModel(session, 0.5, 1180, 640, 120);
  assert.equal(model.frames.length, 121);
  for (const f of model.frames) {
    for (const pose of [f.source, f.target, f.plain, f.locked]) {
      assert.ok(Number.isFinite(pose.root.x) && Number.isFinite(pose.root.y));
      assert.ok(Number.isFinite(pose.feet.L.x) && Number.isFinite(pose.feet.R.y));
    }
  }
  assert.ok(model.bounds.maxX > model.bounds.minX);
  assert.ok(model.bounds.maxY > model.bounds.minY);
});
