import type { PhysicsConfig, Scenario } from './types.ts';

/**
 * Shared physics for the three preview trajectories. A 60 Hz fixed step keeps
 * contact times predictable, and gravity/jump are sized so each scenario's
 * collision ordering is easy to read off the event log.
 */
const config: PhysicsConfig = {
  fixedStep: 1 / 60,
  gravity: 900,
  moveSpeed: 110,
  jumpSpeed: 350,
};

/**
 * Trajectory 1 — a rising lift meets a jumping character.
 *
 * The character jumps from the floor holding right, passes up through the
 * static `bar` (which must not catch it), then falls while the lift is still
 * rising. The lift's own upward motion closes the gap inside a single fixed
 * step, so the landing time has to be solved from both edges moving, not read
 * off the step ends. After landing, the character rides the lift back down.
 */
export const riseMeetsJump: Scenario = {
  id: 'rise-meets-jump',
  title: '上升平台与起跳角色交会',
  description:
    '角色从地面起跳并向右移动，先由下往上穿过静态横杆（不锁定），'
    + '随后上升中的升降台在同一步内追上角色并接住；落地后随平台下行。',
  body: { x: 200, y: 442, width: 20, height: 28 },
  initialGroundedOn: 'ground',
  config,
  platforms: [
    { id: 'ground', x: 0, y: 470, width: 960, height: 20 },
    { id: 'bar', x: 170, y: 410, width: 70, height: 8 },
    {
      id: 'lift',
      x: 150,
      y: 470,
      width: 150,
      height: 12,
      motion: [
        { duration: 0.35, toX: 150, toY: 470 },
        { duration: 0.5, toX: 150, toY: 425 },
        { duration: 1.0, toX: 150, toY: 450 },
      ],
    },
  ],
  commands: [
    { step: 21, moveX: 1, jump: true },
    { step: 60, moveX: 0 },
  ],
  totalSteps: 150,
};

/**
 * Trajectory 2 — leaving the edge of a fast cart.
 *
 * The character walks right off a cart moving at 360 px/s. The edge is crossed
 * part-way through a fixed step, so the release time is interpolated; the
 * character stops following the cart and keeps the velocity it had at the
 * moment of release, then lands on the deck below.
 */
export const fastCartEdge: Scenario = {
  id: 'fast-cart-edge',
  title: '从快车边缘离开',
  description:
    '角色在 360 px/s 的快车上向右走，从车头边缘离开；离开时刻落在固定步中间，'
    + '解除跟随并保留离开瞬间的合成速度，最后落到下方承接台。',
  body: { x: 210, y: 332, width: 20, height: 28 },
  initialGroundedOn: 'cart',
  config: { ...config, moveSpeed: 80 },
  platforms: [
    { id: 'floor', x: 0, y: 470, width: 960, height: 20 },
    { id: 'deck', x: 380, y: 430, width: 420, height: 14 },
    {
      id: 'cart',
      x: 40,
      y: 360,
      width: 200,
      height: 14,
      motion: [
        { duration: 1.0, toX: 400, toY: 360 },
        { duration: 0.8, toX: 400, toY: 360 },
      ],
    },
  ],
  commands: [
    { step: 0, moveX: 1 },
    { step: 60, moveX: 0 },
  ],
  totalSteps: 120,
};

/**
 * Trajectory 3 — two boards very close together.
 *
 * The character stands on `top-left`, drops through it onto `lower` only 16 px
 * below, then jumps from `lower` back up through the seam between the two
 * adjacent upper boards. On the way down both upper boards are valid landing
 * candidates at the same time and same top edge; the stable tie-break picks
 * `top-left` by id. The trajectory checks that the drop only ignores the
 * departed board, that the lower board still catches, and that the seam order
 * is deterministic.
 */
export const closeBoards: Scenario = {
  id: 'close-boards',
  title: '上下两块板很近',
  description:
    '角色从上板主动下穿，只临时忽略上板并被 16 px 下方的下板接住；'
    + '再从左下起跳由上板缝隙穿过，落回时两块上板同刻接触，按编号稳定选择。',
  body: { x: 220, y: 312, width: 24, height: 28 },
  initialGroundedOn: 'top-left',
  config: { ...config, moveSpeed: 100, jumpSpeed: 330 },
  platforms: [
    { id: 'floor', x: 0, y: 470, width: 960, height: 20 },
    { id: 'lower', x: 220, y: 356, width: 180, height: 10 },
    { id: 'top-left', x: 180, y: 340, width: 120, height: 8 },
    { id: 'top-right', x: 300, y: 340, width: 120, height: 8 },
  ],
  commands: [
    { step: 8, drop: true },
    { step: 30, moveX: 1, jump: true },
    { step: 75, moveX: 0 },
  ],
  totalSteps: 120,
};

export const scenarios: readonly Scenario[] = [riseMeetsJump, fastCartEdge, closeBoards];

export function scenarioById(id: string): Scenario {
  const found = scenarios.find((scenario) => scenario.id === id);
  if (!found) throw new Error(`unknown scenario: ${id}`);
  return found;
}
