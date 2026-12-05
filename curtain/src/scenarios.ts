import type { ClothSpec } from './types.ts';
import type { ReplayScript } from './replay.ts';
import { buildBreakChain, buildShortCurtain } from './scene.ts';

/**
 * 三套可重建的短帘固定回放，覆盖需求中指定的三种情形：
 * 1. 挂架横移，帘子绕过矩形/圆形障碍；
 * 2. 顶部两个挂点中的一个被松开；
 * 3. 拉伸恰好跨过断裂持续时间的边界。
 *
 * 所有数值都是常量，没有时钟或随机数参与；测试和浏览器演示
 * 通过同一个入口重建场景，保证演示所见即可被测试复现。
 */

const COMMON_GRID = {
  columns: 7,
  rows: 6,
  spacingX: 20,
  spacingY: 18,
  origin: { x: 120, y: 90 },
  hangerId: 'rack',
  mass: 1,
} as const;

const TUNING = {
  /** 断裂阈值放宽，普通摆动与横移不会误断；边界场景单独调小。 */
  stretchLimit: 1.6,
  breakAfter: 1,
};

/** 场景 A：挂架向右横移，帘子先碰到矩形箱再擦过圆形桶。 */
export function buildObstacleScenario(): { spec: ClothSpec; script: ReplayScript } {
  const spec = buildShortCurtain({
    ...COMMON_GRID,
    stretchLimit: TUNING.stretchLimit,
    breakAfter: TUNING.breakAfter,
    obstacles: [
      // 箱子放在挂架终点的右下方：帘子下摆与右棱接触后沿侧面让开，
      // 挂架本身始终不会把任何结点压向箱顶。
      { id: 'crate', kind: 'rect', x: 286, y: 214, width: 56, height: 90 },
      // 圆桶在更右侧，回程时帘角擦过圆弧。
      { id: 'barrel', kind: 'circle', x: 372, y: 262, radius: 26 },
    ],
    wind: [
      {
        start: 0.8,
        end: 2.0,
        base: { x: 60, y: 0 },
        gustAmplitude: 45,
        gustFrequency: 1.2,
      },
    ],
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 120, y: 90 } },
    { time: 1.2, pos: { x: 250, y: 90 } },
    // 只做小幅下沉，让帘子轻擦箱顶；大幅下压会把帘布按进箱体形成无解约束。
    { time: 2.4, pos: { x: 250, y: 104 } },
    { time: 3.2, pos: { x: 150, y: 96 } },
  ];
  const script: ReplayScript = {
    duration: 3.2,
    events: [],
  };
  return { spec, script };
}

/** 场景 B：横移途中在 t=1.0s 松开右侧挂点，帘子单侧下落并绕开箱子。 */
export function buildReleaseScenario(): { spec: ClothSpec; script: ReplayScript } {
  const rightPinNode = COMMON_GRID.columns - 1;
  const spec = buildShortCurtain({
    ...COMMON_GRID,
    stretchLimit: TUNING.stretchLimit,
    breakAfter: TUNING.breakAfter,
    // 宽箱子放在右侧帘角的下落路径上：松开封端后，右半边落到箱顶，
    // 由于挂点仍在左上方牵拉，帘角沿箱顶滑向侧棱再自然垂下。
    obstacles: [{ id: 'crate', kind: 'rect', x: 214, y: 226, width: 130, height: 80 }],
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 120, y: 90 } },
    { time: 1.4, pos: { x: 235, y: 90 } },
    { time: 2.8, pos: { x: 235, y: 90 } },
  ];
  const script: ReplayScript = {
    duration: 2.8,
    events: [{ type: 'releasePin', time: 1.0, nodeId: rightPinNode }],
  };
  return { spec, script };
}

/**
 * 场景 C：两挂点链条被左挂架瞬间拉开，连接进入持续过载。
 * breakAfter 取固定步的整数倍（36 步 = 0.15s），测试可以精确比对
 * 「差一步不断、到点断裂」以及只记录一次断裂事件。
 */
export function buildBreakBoundaryScenario(): { spec: ClothSpec; script: ReplayScript } {
  const dt = 1 / 240;
  const holdSteps = 36;
  const spec = buildBreakChain({
    segments: 1,
    linkLength: 24,
    origin: { x: 150, y: 150 },
    leftHangerId: 'left-rack',
    rightHangerId: 'right-rack',
    stretchLimit: 1.15,
    breakAfter: holdSteps * dt,
  });
  // 0.1s 内左挂点左移 18px：链节被拉到 42px（1.75 倍），过载且无法卸力。
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 150, y: 150 } },
    { time: 0.1, pos: { x: 132, y: 150 } },
    { time: 2.0, pos: { x: 132, y: 150 } },
  ];
  const script: ReplayScript = {
    duration: 2.0,
    events: [],
  };
  return { spec, script };
}

/**
 * 场景 D（稳定性失败）：挂架高速横移，挂点的扫掠路径整段穿过箱子。
 * 用于验证求解器报告时刻与障碍，而不是输出结点飞散。
 */
export function buildUnstableScenario(): { spec: ClothSpec; script: ReplayScript } {
  const spec = buildShortCurtain({
    ...COMMON_GRID,
    stretchLimit: 2.5,
    breakAfter: 10,
    obstacles: [{ id: 'crate', kind: 'rect', x: 200, y: 40, width: 90, height: 260 }],
    solver: { maxTravelPerStep: 120 },
  });
  spec.hangers[0]!.keyframes = [
    { time: 0, pos: { x: 120, y: 90 } },
    // 0.05s 内右移 200px（约 16.7px/步），挂点从箱外扫到箱的另一侧。
    { time: 0.05, pos: { x: 320, y: 90 } },
  ];
  const script: ReplayScript = {
    duration: 1.0,
    events: [],
  };
  return { spec, script };
}

export interface ScenarioDefinition {
  id: string;
  label: string;
  build: () => { spec: ClothSpec; script: ReplayScript };
}

export const SCENARIOS: ScenarioDefinition[] = [
  { id: 'obstacle', label: '横移遇障碍（箱 + 圆桶 + 风）', build: buildObstacleScenario },
  { id: 'release', label: '松开一个挂点', build: buildReleaseScenario },
  { id: 'break-boundary', label: '断裂持续时间边界', build: buildBreakBoundaryScenario },
  { id: 'unstable', label: '无法稳定求解（高速穿箱）', build: buildUnstableScenario },
];
