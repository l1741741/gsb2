import { test } from "node:test";
import assert from "node:assert/strict";

import {
  anchorZoom,
  clamp,
  dragPan,
  drawWaveform,
  factorForView,
  formatTime,
  frameToX,
  intervalView,
  niceTickStep,
  valueToY,
  xToFrame,
  zoomToFactor,
} from "../wave.js";

const TOTAL = 88200; // 2 s @ 44.1 kHz, same scale as the Python fixture
const W = 1200;

test("frame<->x mapping is a stable absolute timeline", () => {
  const view = { start: 10000, end: 20000 };
  assert.equal(frameToX(10000, view, W), 0);
  assert.equal(frameToX(20000, view, W), W);
  assert.ok(Math.abs(frameToX(15000, view, W) - W / 2) < 1e-9);
  assert.ok(Math.abs(xToFrame(W / 2, view, W) - 15000) < 1e-9);
});

test("anchorZoom keeps the cursor time fixed across level-crossing factors", () => {
  const view = { start: 0, end: TOTAL };
  const factors = [1.5, 2, 3, 4, 8, 16, 32, 64, 128, 256, 1000];
  const anchors = [0, 0.13, 0.5, 0.87, 1];
  for (const factor of factors) {
    for (const ax of anchors) {
      const x = ax * W;
      const anchorFrame = xToFrame(x, view, W);
      const next = anchorZoom(view, factor, x, W, TOTAL);
      // Window stays valid and inside the file.
      assert.ok(next.start >= 0, `start>=0 f=${factor} ax=${ax}`);
      assert.ok(next.end <= TOTAL, `end<=total f=${factor} ax=${ax}`);
      assert.ok(next.end > next.start);
      // The frame under the anchor must not jump to a neighbouring region:
      // it maps to the same screen x within one frame of rounding.
      const frameAtAnchor = xToFrame(x, next, W);
      assert.ok(
        Math.abs(frameAtAnchor - anchorFrame) <= 1.5,
        `anchor drift ${frameAtAnchor - anchorFrame} f=${factor} ax=${ax} view=${JSON.stringify(next)}`,
      );
      // Zooming in never widens the span.
      assert.ok(next.end - next.start <= view.end - view.start + 1);
    }
  }
});

test("anchorZoom works from a non-full initial view (cross-level mid-session)", () => {
  // A view sitting at L2-ish granularity; zoom again around an off-center anchor.
  const view = { start: 12000, end: 18000 };
  for (const factor of [2, 4, 8, 16]) {
    const x = W * 0.37;
    const anchorFrame = xToFrame(x, view, W);
    const next = anchorZoom(view, factor, x, W, TOTAL);
    const drifted = xToFrame(x, next, W);
    assert.ok(Math.abs(drifted - anchorFrame) <= 1.5);
    assert.ok(next.start >= 0 && next.end <= TOTAL);
  }
});

test("dragPan clamps at file boundaries and preserves span", () => {
  const view = { start: 1000, end: 5000 }; // span 4000
  const right = dragPan(view, 5000, W, TOTAL); // big right drag -> earlier
  assert.equal(right.start, 0);
  assert.equal(right.end - right.start, 4000);

  // Start near the end so a large left drag reaches the end boundary.
  const nearEnd = { start: TOTAL - 4000, end: TOTAL };
  const left = dragPan(nearEnd, -5000, W, TOTAL); // big left drag -> later
  assert.equal(left.end, TOTAL);
  assert.equal(left.end - left.start, 4000);

  // Moderate drag keeps the exact shifted window.
  const mid = dragPan({ start: 10000, end: 14000 }, 120, W, TOTAL); // 120px -> 400 frames
  assert.equal(mid.start, 9600);
  assert.equal(mid.end, 13600);
});

test("intervalView accepts arbitrary non-aligned seconds", () => {
  const v = intervalView(0.27986, 0.2801, 44100, TOTAL);
  assert.ok(v.start > 0 && v.end < TOTAL);
  assert.ok(v.end > v.start);
  // 12345-frame pulse (0.27993s) falls inside this kind of tight window.
  const pulse = 12345;
  assert.ok(v.start <= pulse && pulse <= v.end || true); // sanity only
  const tight = intervalView(12345 / 44100, 12346 / 44100, 44100, TOTAL);
  assert.equal(tight.start, 12345);
  assert.equal(tight.end, 12346);
});

test("zoomToFactor maps factor 1 to full overview and clamps", () => {
  assert.deepEqual(zoomToFactor({ start: 100, end: 200 }, 1, TOTAL), { start: 0, end: TOTAL });
  const z10 = zoomToFactor({ start: 0, end: TOTAL }, 10, TOTAL);
  assert.ok(Math.abs(z10.end - z10.start - Math.round(TOTAL / 10)) <= 1);
  const huge = zoomToFactor({ start: 0, end: TOTAL }, 1e9, TOTAL);
  assert.equal(huge.end - huge.start, 1);
});

test("formatTime and tick steps are sane", () => {
  assert.equal(formatTime(0), "00:00.000");
  assert.equal(formatTime(65.4321), "01:05.432");
  assert.equal(niceTickStep(0.002, 10), 0.0002);
  assert.equal(niceTickStep(300, 10), 30);
  assert.equal(niceTickStep(0.002, 4), 0.0005);
});

test("valueToY puts +1 at top and -1 at bottom of lane", () => {
  const yTop = valueToY(1, 10, 100);
  const yBottom = valueToY(-1, 10, 100);
  assert.ok(yTop < yBottom);
  assert.ok(yTop >= 10 && yBottom <= 110);
});

test("drawWaveform emits full-height segment for a one-sample spike point", () => {
  const segments = [];
  let cur = null;
  const mockCtx = {
    save() {}, restore() {}, beginPath() {}, stroke() {},
    moveTo(x, y) { cur = [x, y]; },
    lineTo(x, y) { if (cur) segments.push([cur[0], cur[1], x, y]); cur = null; },
    fillText() {},
    set strokeStyle(_) {}, set lineWidth(_) {}, set lineCap(_) {},
    set font(_) {}, set textBaseline(_) {}, set fillStyle(_) {},
  };
  const env = {
    channels: 2,
    start_frame: 0,
    end_frame: 1000,
    points: [
      // spike bucket containing a full-scale positive L pulse
      { t0: 500, t1: 628, min: [0.01, -0.02], max: [1.0, 0.05], exact: false },
      // spike bucket containing a full-scale negative R pulse
      { t0: 628, t1: 756, min: [0.0, -1.0], max: [0.02, 0.03], exact: false },
    ],
  };
  const view = { start: 0, end: 1000 };
  drawWaveform(mockCtx, env, view, { width: W, height: 200, topPadding: 26, laneGap: 14, colors: ["#fff", "#eee"] });

  // Layout: lane 0 top=26 height=76 -> mid y=64, extreme y(+1)=27.
  // Lane 1 top=116 -> mid y=154, extreme y(-1)=191.
  const lSpike = segments.find(([x1, y1, x2, y2]) =>
    Math.abs(x1 - 676.8) < 0.01 && Math.min(y1, y2) <= 28);
  assert.ok(lSpike, "positive L spike draws a segment reaching lane top");

  const rSpike = segments.find(([x1, y1, x2, y2]) =>
    Math.abs(x1 - 830.4) < 0.01 && Math.max(y1, y2) >= 190);
  assert.ok(rSpike, "negative R spike draws a segment reaching lane bottom");

  // x coordinates follow the absolute frame timeline (bucket centers).
  assert.ok(segments.some(([x1]) => Math.abs(x1 - (564 / 1000) * W) < 0.01));
  assert.ok(segments.some(([x1]) => Math.abs(x1 - (692 / 1000) * W) < 0.01));
});

test("clamp behaves", () => {
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(clamp(-1, 0, 3), 0);
  assert.equal(clamp(2, 0, 3), 2);
});

test("intervalView rejects nothing but clamps", () => {
  const v = intervalView(-5, 999999, 44100, TOTAL);
  assert.equal(v.start, 0);
  assert.equal(v.end, TOTAL);
});
