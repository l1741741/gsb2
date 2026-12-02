// Shipped puzzle levels. Each level is an ASCII map; see src/model.js for
// the tile legend. Solvability and the shortest-turn counts are verified by
// tests/levels.test.js with the breadth-first solver rather than trusted.

import { parseLevel } from '../src/model.js';

// Level 1 — straight slot, multi-step repulsion lesson.
// Cart starts pole N at the right end; the S part sits mid-slot and its
// marker is on the CART side. Attraction would pull the part away from the
// marker, so the player must flip to S and walk left behind the part,
// repelling it one cell per turn while never stepping onto its cell.
const levelOneRows = [
  '#########',
  '#.S..s@.#',
  '#########',
];
// S part at (2,1), 's' marker at (5,1), cart pole N at (6,1).
// BFS-verified shortest: 3 turns (attract, then two repel pushes).

// Level 2 — U-shaped corridor with one part per arm.
// The two S parts start on separate arms of a U; the only way between arms
// is the top bypass. Each marker is at the dead end of its own arm, so the
// cart must visit both arms, repelling one part at a time. When the cart
// stands on the bypass it shares a row with NEITHER part, but standing at a
// bypass mouth can align with both at once — the player sees both intents
// before committing.
const levelTwoRows = [
  '#########',
  '#.......#',
  '#.......#',
  '#.#...#.#',
  '#.#.s.#.#',
  '#.#S..#.#',
  '#.###.###',
  '#@.S..s.#',
  '#########',
];
// Bottom arm y=7: cart pole N at (1,7), S part at (3,7), marker at (6,7).
// Inner arm x=4 rows 4..6: S part at (4,6), marker at (4,4).
// Bypass rows 1..2 connects the two arm mouths (3,3) and (6,3).

export const levelOne = parseLevel('lesson-1 直槽反推', levelOneRows);
export const levelTwo = parseLevel('lesson-2 U 形双零件', levelTwoRows);

// Hand-derived expected shortest lengths; the tests assert BFS agrees.
export const LEVELS = [levelOne, levelTwo];
export const EXPECTED_SHORTEST_TURNS = Object.freeze({
  'lesson-1 直槽反推': 3,
  'lesson-2 U 形双零件': 11,
});
