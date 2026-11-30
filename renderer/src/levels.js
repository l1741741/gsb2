// Two hand-tuned drills for the shared-signal maintenance game.
//
// Geometry notes:
// - `blocked` cells are pillars; a robot can never enter them, and a cable
//   can never pass through them.
// - Walls are segments on cell boundaries, named by their own orientation:
//   `{ axis: 'h', x, y }` lies between (x, y) and (x, y + 1);
//   `{ axis: 'v', x, y }` lies between (x, y) and (x + 1, y).
// - `terminals[0]` belongs to robot A, `terminals[1]` to robot B.
// - Every cable is anchored at the release pad where its robot coupled it, so
//   startA / startB must also appear in `releasePoints`.

export const LEVELS = Object.freeze([
  Object.freeze({
    id: 'pillar-weave',
    title: '绕柱布线',
    brief: '一排立柱把中段封住，只留两处缺口；共用线缆刚好等于两段最优路线，一步都不能浪费。',
    hint: '两台机器人分别从 x=2 和 x=4 的缺口穿过。走错一步就会超出线长，必须原路退回把线收回。',
    width: 7,
    height: 7,
    startA: Object.freeze({ x: 0, y: 6 }),
    startB: Object.freeze({ x: 6, y: 6 }),
    terminals: Object.freeze([
      Object.freeze({ x: 0, y: 0 }),
      Object.freeze({ x: 6, y: 0 }),
    ]),
    releasePoints: Object.freeze([
      Object.freeze({ x: 0, y: 6 }),
      Object.freeze({ x: 6, y: 6 }),
      Object.freeze({ x: 3, y: 6 }),
    ]),
    blocked: Object.freeze([
      Object.freeze({ x: 0, y: 3 }),
      Object.freeze({ x: 1, y: 3 }),
      Object.freeze({ x: 3, y: 3 }),
      Object.freeze({ x: 5, y: 3 }),
      Object.freeze({ x: 6, y: 3 }),
    ]),
    walls: Object.freeze([]),
    maxCableLength: 20,
  }),
  Object.freeze({
    id: 'reel-and-reconnect',
    title: '收线接驳',
    brief: '直接走到端子的线缆远超预算；必须在半途的接驳点释放、重新连接，才能把线收回卷盘。',
    hint: '两台都走到 y=2 的接驳点后先释放、再连接；最后一段各 4 格，恰好用满 8 格线缆。',
    width: 7,
    height: 6,
    startA: Object.freeze({ x: 1, y: 5 }),
    startB: Object.freeze({ x: 5, y: 5 }),
    terminals: Object.freeze([
      Object.freeze({ x: 1, y: 0 }),
      Object.freeze({ x: 5, y: 0 }),
    ]),
    releasePoints: Object.freeze([
      Object.freeze({ x: 1, y: 5 }),
      Object.freeze({ x: 5, y: 5 }),
      Object.freeze({ x: 1, y: 2 }),
      Object.freeze({ x: 5, y: 2 }),
    ]),
    blocked: Object.freeze([
      Object.freeze({ x: 3, y: 1 }),
      Object.freeze({ x: 3, y: 2 }),
      Object.freeze({ x: 3, y: 3 }),
    ]),
    walls: Object.freeze([
      // Horizontal walls directly above each mid-course pad: the final leg
      // cannot run straight up into a terminal, it must turn around the wall.
      Object.freeze({ axis: 'h', x: 1, y: 1 }),
      Object.freeze({ axis: 'h', x: 5, y: 1 }),
    ]),
    maxCableLength: 8,
  }),
]);

export function getLevel(id) {
  return LEVELS.find((level) => level.id === id) ?? null;
}

// Reference solutions. They are exercised by tests, used by the demo's
// "重放本关解法" button, and double as documentation of the intended route.
export const SOLUTIONS = Object.freeze({
  'pillar-weave': Object.freeze((() => {
    const a = ['up', 'up', 'right', 'right', 'up', 'up', 'left', 'left', 'up', 'up'];
    const b = ['up', 'up', 'left', 'left', 'up', 'up', 'right', 'right', 'up', 'up'];
    const commands = [];
    for (let index = 0; index < a.length; index += 1) {
      commands.push(Object.freeze({ robot: 'A', action: 'move', direction: a[index] }));
      commands.push(Object.freeze({ robot: 'B', action: 'move', direction: b[index] }));
    }
    return commands;
  })()),
  'reel-and-reconnect': Object.freeze([
    ['A', 'move', 'up'], ['B', 'move', 'up'],
    ['A', 'move', 'up'], ['B', 'move', 'up'],
    ['A', 'move', 'up'], ['B', 'move', 'up'],
    ['A', 'release', null], ['B', 'release', null],
    ['A', 'link', null], ['B', 'link', null],
    ['A', 'move', 'left'], ['B', 'move', 'right'],
    ['A', 'move', 'up'], ['B', 'move', 'up'],
    ['A', 'move', 'up'], ['B', 'move', 'up'],
    ['A', 'move', 'right'], ['B', 'move', 'left'],
  ].map(([robot, action, direction]) => Object.freeze(
    direction === null ? { robot, action } : { robot, action, direction },
  ))),
});
