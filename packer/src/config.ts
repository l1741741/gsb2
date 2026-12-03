import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** respack.config.json：给若干命名配置各自指定启用包顺序。 */
export interface RespackConfigFile {
  /** 配置名 -> 启用包 ID 有序列表（后者覆盖前者）。 */
  configs: Record<string, string[]>;
}

export interface LoadedConfig {
  path: string;
  configs: Record<string, string[]>;
}

export async function loadConfig(configPath: string): Promise<LoadedConfig> {
  const path = resolve(configPath);
  const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
  if (typeof raw !== 'object' || raw === null || typeof (raw as { configs?: unknown }).configs !== 'object') {
    throw new Error(`配置文件 ${path} 格式非法：需要顶层 "configs" 对象`);
  }
  const configs = (raw as { configs: Record<string, unknown> }).configs;
  const normalized: Record<string, string[]> = {};
  for (const [name, order] of Object.entries(configs)) {
    if (!Array.isArray(order) || order.some((p) => typeof p !== 'string')) {
      throw new Error(`配置 "${name}" 的值必须是字符串数组（启用包 ID 的有序列表）`);
    }
    normalized[name] = order as string[];
  }
  return { path, configs: normalized };
}
