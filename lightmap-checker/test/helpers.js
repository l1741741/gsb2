// 测试共用辅助：加载示例输入并运行检查。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runCheck } from '../src/checker.js';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(HERE, '..');
export const SAMPLE_INPUT = resolve(PACKAGE_ROOT, 'examples', 'sample-input.json');

export async function loadSampleRaw() {
  return JSON.parse(await readFile(SAMPLE_INPUT, 'utf8'));
}

export async function runSample() {
  const raw = await loadSampleRaw();
  return runCheck(raw, { now: '2026-01-01T00:00:00.000Z', inputName: 'sample-input.json' });
}

/** 构造最小合法输入的工具。 */
export function makeRaw(overrides = {}) {
  return {
    format: 'lightmap-check-input/v1',
    config: {
      texelsPerMeter: 64,
      atlasWidth: 256,
      atlasHeight: 256,
      maxSheets: 1,
      paddingTexels: 4,
      integerAlign: true,
      allowRotation: true,
      densityTolerance: 0.05,
    },
    modules: [
      {
        id: 'm1',
        name: '测试方块 1m',
        sizeMeters: { width: 1, height: 1 },
        outline: [
          { vertex: 'v0', p: [0, 0] },
          { vertex: 'v1', p: [1, 0] },
          { vertex: 'v2', p: [1, 1] },
          { vertex: 'v3', p: [0, 1] },
        ],
        vertices: [
          { id: 'v0', uv: [0, 0] },
          { id: 'v1', uv: [1, 0] },
          { id: 'v2', uv: [1, 1] },
          { id: 'v3', uv: [0, 1] },
        ],
      },
    ],
    instances: [
      { id: 'i1', moduleId: 'm1', label: '实例 1' },
    ],
    ...overrides,
  };
}
