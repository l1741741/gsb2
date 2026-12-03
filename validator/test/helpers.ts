/** 测试用关卡构造辅助 */
import { SCHEMA_VERSION } from '../src/types.js';
import type { LevelFile } from '../src/types.js';

export function makeLevel(overrides: Partial<LevelFile> = {}): LevelFile {
  const base: LevelFile = {
    schemaVersion: SCHEMA_VERSION,
    id: 'test-level',
    name: '测试关卡',
    tick: { dt: 0.05 },
    timeLimit: 5,
    bounds: { width: 800, height: 600 },
    character: {
      width: 24,
      height: 32,
      moveSpeed: 160,
      jumpVelocity: 420,
      gravity: 1600,
      maxFallSpeed: 480,
    },
    entrance: { x: 60, y: 560 },
    exit: { x: 700, y: 528, w: 60, h: 32 },
    platforms: [{ id: 'ground', x: 0, y: 560, w: 800, h: 40 }],
    barriers: [],
    search: { maxNodes: 200000, cellPx: 0 },
  };
  return { ...base, ...overrides };
}
