/**
 * 内置校样样例（确定性数据，无随机数）。
 *
 * 文档原始尺寸 800x600（「上百像素宽的原尺寸」），所有点以归一化坐标存储，
 * 时间为跨笔的全局毫秒轴，笔与笔之间留抬笔空隙。布局分四个区域：
 *
 *  左上 stroke-turn   ：直行 → 慢速 180° 掉头（Hairpin），含顶点停顿、
 *                       连续重复点、两个零压力点，以及一段 38px 的稀疏跨顶段；
 *  右上 stroke-loop   ：入笔直线穿过圆心，绕圆一周回到交点并继续出线，
 *                       同一笔内产生多处真实自交（原始线段级可检测）；
 *  左下 stroke-a/b    ：两条独立笔画在 (380,490) 端点相接，第二笔先回描
 *                       第一笔末端再岔开，形成跨笔叠墨区；
 *  右下 stroke-sparse ：只有 3 个采样点的极稀疏大转弯；
 *  底部左 stroke-tap   ：单点按压（圆斑稳定性）。
 *
 * 该样例同时写入 samples/sample-ink.json（见 scripts/gen-sample.mjs），
 * 也由应用「载入样例」按钮直接使用同一份构造结果。
 */

import { DEFAULT_BRUSH, INK_FORMAT, type InkFile, type InkPoint, type InkStroke } from './types.js';

export const SAMPLE_CANVAS = { width: 800, height: 600 } as const;

type DocPointInput = [x: number, y: number, pressure: number, dtMs: number];

/** 以全局起始时间构建一笔；add 的 dtMs 是相对上一点的增量 */
class SampleStrokeBuilder {
  private points: InkPoint[] = [];
  constructor(
    private readonly id: string,
    private readonly startT: number,
  ) {}

  add(xDoc: number, yDoc: number, pressure: number, dtMs: number): this {
    const t =
      this.points.length === 0
        ? this.startT
        : (this.points[this.points.length - 1]?.t ?? this.startT) + dtMs;
    this.points.push({
      x: xDoc / SAMPLE_CANVAS.width,
      y: yDoc / SAMPLE_CANVAS.height,
      t: Math.round(t),
      p: pressure,
    });
    return this;
  }

  /** 连续添加一组 [x,y,p,dt] */
  addAll(items: DocPointInput[]): this {
    for (const [x, y, p, dt] of items) this.add(x, y, p, dt);
    return this;
  }

  build(): InkStroke {
    return { id: this.id, points: this.points };
  }
}

function buildTurnStroke(startT: number): InkStroke {
  const b = new SampleStrokeBuilder('turn-hairpin', startT);
  // 快速直行接近掉头区：(110,150) → (330,150)，11 点
  const straight: DocPointInput[] = [];
  for (let i = 0; i <= 10; i++) {
    straight.push([110 + i * 22, 150, 0.55 + i * 0.04, i === 0 ? 0 : 18]);
  }
  b.addAll(straight);

  // 半圆掉头（圆心 (330,200)，半径 50），θ 从 -90° 到 0° 密集慢采样
  const cx = 330;
  const cy = 200;
  const r = 50;
  const arcPoint = (deg: number): [number, number] => [
    cx + r * Math.cos((deg * Math.PI) / 180),
    cy + r * Math.sin((deg * Math.PI) / 180),
  ];
  for (const deg of [-70, -50, -30, -10]) {
    const [x, y] = arcPoint(deg);
    b.add(Math.round(x * 10) / 10, Math.round(y * 10) / 10, 0.72, 90);
  }
  // 顶点 APEX=(380,200)：到达压力 0.6
  b.add(380, 200, 0.6, 90);
  // 停顿：两个连续重合点，压力归零（停顿 + 重复点 + 零压）
  b.add(380, 200, 0.0, 220);
  b.add(380, 200, 0.0, 460);
  // 极稀疏跨顶段：顶点 → θ=45°（约 38px 的大步，方向剧变）
  const [q45x, q45y] = arcPoint(45);
  b.add(Math.round(q45x * 10) / 10, Math.round(q45y * 10) / 10, 0.5, 150);
  // 出弯密集采样
  for (const [deg, p] of [
    [60, 0.7],
    [75, 0.85],
    [90, 0.95],
  ] as const) {
    const [x, y] = arcPoint(deg);
    b.add(Math.round(x * 10) / 10, Math.round(y * 10) / 10, p, 80);
  }
  // 慢速回到左侧：(330,250) → (120,250)
  for (let i = 1; i <= 10; i++) {
    b.add(330 - i * 21, 250, 0.95 - i * 0.015, 20);
  }
  // 末端重复点（抬笔前抖动）
  b.add(120, 250, 0.8, 120);
  return b.build();
}

function buildLoopStroke(startT: number): InkStroke {
  const b = new SampleStrokeBuilder('self-cross-loop', startT);
  const O = { x: 660, y: 260 };
  const C = { x: 720, y: 200 }; // 圆上 45° 点；R = |C-O|
  const R = Math.hypot(C.x - O.x, C.y - O.y);
  const theta0 = Math.atan2(C.y - O.y, C.x - O.x);

  // 入笔直线 A(500,420) → C(720,200)，直线方程 x+y=920 恰好过圆心，
  // 因此与圆交于 C 和对径点 C'=(600,320)（自交位置，且 C' 是采样点）
  const stem: DocPointInput[] = [
    [500, 420, 0.7, 0],
    [555, 365, 0.78, 26],
    [600, 320, 0.6, 26], // C'：与圆弧相交
    [655, 265, 0.88, 26],
    [720, 200, 0.95, 26], // C：圆起点
  ];
  b.addAll(stem);

  // 绕圆一周：k=1..12，每步 30°，k=12 回到 C（闭合）
  for (let k = 1; k <= 12; k++) {
    const theta = theta0 + (k * 30 * Math.PI) / 180;
    const x = O.x + R * Math.cos(theta);
    const y = O.y + R * Math.sin(theta);
    const pressure = k === 6 ? 0.55 : 0.82 + 0.12 * Math.sin(k / 12 * Math.PI);
    b.add(Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(pressure * 100) / 100, 55);
  }

  // 出线 C → D(560,420)，再次横穿圆（额外自交）
  const exit: DocPointInput[] = [
    [680, 255, 0.92, 30],
    [640, 310, 0.85, 30],
    [600, 365, 0.75, 30],
    [560, 420, 0.65, 30],
  ];
  b.addAll(exit);
  return b.build();
}

function buildJunctionStrokes(): [InkStroke, InkStroke] {
  // 第一笔：左下横曲线，终点 E=(380,490)
  const a = new SampleStrokeBuilder('junction-base', 4000);
  a.addAll([
    [90, 508, 0.8, 0],
    [170, 500, 0.82, 46],
    [250, 494, 0.88, 46],
    [330, 490, 0.95, 46],
    [380, 490, 1.0, 46],
  ]);

  // 第二笔：在 E 点起笔（与第一笔端点重合），先回描第一笔末端，再岔向右下
  const b = new SampleStrokeBuilder('junction-top', 4880);
  b.addAll([
    [380, 490, 0.98, 0],
    [350, 491, 0.92, 40],
    [320, 492, 0.9, 46],
    [420, 520, 0.88, 70],
    [470, 545, 0.8, 60],
    [520, 560, 0.72, 60],
    [560, 565, 0.6, 70],
  ]);
  return [a.build(), b.build()];
}

function buildSparseStroke(startT: number): InkStroke {
  const b = new SampleStrokeBuilder('sparse-tail', startT);
  // 仅 3 个采样点、两段近 95px 的长距、中间 80° 剧变、压力 extremes
  b.addAll([
    [610, 500, 0.75, 0],
    [700, 470, 0.25, 350],
    [745, 555, 0.95, 420],
  ]);
  return b.build();
}

function buildTapStroke(startT: number): InkStroke {
  const b = new SampleStrokeBuilder('tap-dot', startT);
  b.add(120, 380, 0.85, 0);
  return b.build();
}

/** 构造完整样例文件（每次调用得到独立对象，时间数据固定） */
export function buildSampleFile(): InkFile {
  const turn = buildTurnStroke(0);
  const turnEnd = turn.points[turn.points.length - 1]!.t; // ~1920

  const loop = buildLoopStroke(turnEnd + 500);

  const [junctionA, junctionB] = buildJunctionStrokes();
  // 相接两笔使用固定全局时间（4000 / 4880），与前面的动态时长解耦。

  const sparse = buildSparseStroke(5750);
  const sparseEnd = sparse.points[sparse.points.length - 1]!.t;
  const tap = buildTapStroke(sparseEnd + 300);

  const brush = {
    ...DEFAULT_BRUSH,
    maxWidth: 7,
    minWidth: 0.8,
    pressureGamma: 0.9,
    speedResponse: 0.6,
    inkAlpha: 0.9,
    pipeline: 'ribbon' as const,
  };

  return {
    format: INK_FORMAT,
    canvas: { ...SAMPLE_CANVAS },
    strokes: [turn, loop, junctionA, junctionB, sparse, tap],
    brush,
    source: 'built-in-sample',
  };
}
