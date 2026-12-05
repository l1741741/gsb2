import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DialogueGraph } from '../src/types.js';

const here = dirname(fileURLToPath(import.meta.url));

// 源码态：tests/ -> ../samples；编译态：dist-test/tests/ -> ../../samples。
function candidateSampleDirs(): string[] {
  return [join(here, '..', 'samples'), join(here, '..', '..', 'samples')];
}

export async function loadSample(name: string): Promise<DialogueGraph> {
  let lastError: unknown;
  for (const dir of candidateSampleDirs()) {
    try {
      return JSON.parse(await readFile(join(dir, name), 'utf8')) as DialogueGraph;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`找不到样本 ${name}：${String(lastError)}`);
}
