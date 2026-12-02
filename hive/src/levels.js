// 关卡数据。所有坐标为轴坐标 (q, r)；方向编号见 hex.js。
// 用确定性的小工具铺规则地板，避免手工枚举几百个格子；
// 障碍、传送带、长件、底座仍逐格显式声明，便于阅读局面设计。

import { lineCells, normalizeDir } from './hex.js';

const cell = (q, r) => ({ q, r });

function rectangle(q0, r0, q1, r1) {
  const cells = [];
  for (let q = q0; q <= q1; q += 1) {
    for (let r = r0; r <= r1; r += 1) cells.push(cell(q, r));
  }
  return cells;
}

// 沿某方向从起点延伸 length 格（含起点）。
function ray(start, dir, length) {
  return lineCells(start, normalizeDir(dir), length);
}

const belt = (q, r, dir) => ({ q, r, dir: normalizeDir(dir) });

// ---------------------------------------------------------------------------
// 第一关《传送走廊》：教学平移 + 单向传送段 + 绕锚点端旋转落位。
//
// 长件 3 格东西向，锚点 (0,0)。东侧 (4,0)(5,0)(6,0) 是朝东传送带：
// 第二次东推时前端 (4,0) 入带，长件被链式带出三格（无需整体上带）。
// 底座在 (9,0) 且要求朝向 d1（东北）：位置对齐后由锚点持有者 A
// 绕锚点端逆时针转 60°，验证“位置与朝向同时符合”才胜利。
// (12,0) 封墙：继续东推会被挡住，用于失败路径测试。
// ---------------------------------------------------------------------------

const level1 = {
  id: 'L1',
  name: '第一关 · 传送走廊',
  brief: '两人合力把长件推过朝东的单向传送段（前端入带即被链式牵引），到位后绕锚点端转向，按底座朝向落位。',
  floor: rectangle(-2, -2, 12, 2),
  obstacles: [cell(12, 0)],
  conveyors: [belt(4, 0, 0), belt(5, 0, 0), belt(6, 0, 0)],
  beam: { anchor: cell(0, 0), dir: 0, length: 3 },
  carriers: [
    { id: 'A', cell: cell(0, 0), grip: 'anchor' },
    { id: 'B', cell: cell(2, 0), grip: 'tail' },
  ],
  target: { anchor: cell(9, 0), dir: 1 },
  turn: 'A',
};

// ---------------------------------------------------------------------------
// 第二关《转轴与卡位》：必须绕端点旋转的局面 + 两类传送卡位。
//
// 长件 3 格东西向，锚点 (0,0)，目标是锚点 (0,2)、朝向 d1。
// 绕锚点端的两个转向都走不通：逆时针终点格 (2,-2) 被墙封死（扫掠
// 检查同样会先撞到 (2,-1) 一带）；顺时针的终点格虽空，却落在与目标
// 不同的位置和朝向上（演示“位置对、朝向错不算赢”的反面）。
// 唯一通路是交接后由取得尾端的人绕尾端逆时针转 60°，
// 新锚点落在 (0,2)、朝向 d1，与底座重合。
// 西侧朝西传送带 (-1,0)(-2,0)(-3,0) 尽头是墙 (-4,0)：长件西推会被
// 链条带向墙，物件过长、远端被卡，整个动作回滚。
// 南侧走廊 (2,3)~(5,3) 朝东带尽头封墙 (6,3)：空手搬运者步行入带同样
// 触发链式滑动并在墙前整动作回滚。
// ---------------------------------------------------------------------------

const level2Floor = [
  ...rectangle(-4, -3, 8, 2),
  ...ray(cell(0, 2), 0, 7),
  ...ray(cell(0, 3), 0, 7),
];

const level2 = {
  id: 'L2',
  name: '第二关 · 转轴与卡位',
  brief: '锚点端旋转要么撞终点墙、要么朝向不对，先交接再绕尾端旋转；西、南两条传送带尽头封墙，入带即按完整动作回滚。',
  floor: level2Floor,
  obstacles: [
    cell(2, -2), // 锚点端逆时针旋转终点墙
    cell(-4, 0), // 西向传送链尽头
    cell(6, 3),  // 南侧传送链尽头
  ],
  conveyors: [
    belt(-1, 0, 3), belt(-2, 0, 3), belt(-3, 0, 3),
    belt(2, 3, 0), belt(3, 3, 0), belt(4, 3, 0), belt(5, 3, 0),
  ],
  beam: { anchor: cell(0, 0), dir: 0, length: 3 },
  carriers: [
    { id: 'A', cell: cell(0, 0), grip: 'anchor' },
    { id: 'B', cell: cell(2, 0), grip: 'tail' },
  ],
  target: { anchor: cell(0, 2), dir: 1 },
  turn: 'A',
};

export const LEVELS = Object.freeze([level1, level2]);

export function getLevel(id) {
  const found = LEVELS.find((level) => level.id === id);
  if (!found) throw new Error(`未知关卡：${id}`);
  return found;
}

// 解题脚本（确定性，供测试与“自动演示”使用）。
// 每一步都标注预期用途，测试会逐动作断言成功并校验终局胜利。
export const SOLUTIONS = Object.freeze({
  // 东推：第二次推动前端入带，被链式牵引三格；随后四步走到 (9,0)，
  // 最后由锚点持有者 A 绕锚点端逆时针转 60°，朝向 d1 落位。
  L1: [
    { type: 'translate', actor: 'A', dir: 0 },
    { type: 'translate', actor: 'B', dir: 0 },
    { type: 'translate', actor: 'A', dir: 0 },
    { type: 'translate', actor: 'B', dir: 0 },
    { type: 'translate', actor: 'A', dir: 0 },
    { type: 'translate', actor: 'B', dir: 0 },
    { type: 'rotate', actor: 'A', pivot: 'anchor', steps: 1 },
  ],
  // 交接后 A 持尾端，绕尾端逆时针转 60° 即与底座重合（朝向 d1）。
  L2: [
    { type: 'handoff', actor: 'A' },
    { type: 'rotate', actor: 'A', pivot: 'tail', steps: 1 },
  ],
});
