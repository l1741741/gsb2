import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { ItemMapFile, Maps, QuestMapFile } from './types.ts';

const mapsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'maps');

async function readJson<T>(fileName: string): Promise<T> {
  const text = await readFile(path.join(mapsDir, fileName), 'utf8');
  return JSON.parse(text) as T;
}

/** 从 src/maps/*.json 读取版本映射（离线、无网络、无第三方依赖）。 */
export async function loadMaps(): Promise<Maps> {
  const [item12, item23, quest23] = await Promise.all([
    readJson<ItemMapFile>('item-v1-to-v2.json'),
    readJson<ItemMapFile>('item-v2-to-v3.json'),
    readJson<QuestMapFile>('quest-v2-to-v3.json'),
  ]);
  return { item12, item23, quest23 };
}

/** 同步用途的地图加载（测试与脚本可直接 await；保留缓存避免重复读盘）。 */
let cached: Maps | null = null;
export async function getMaps(): Promise<Maps> {
  if (!cached) cached = await loadMaps();
  return cached;
}
