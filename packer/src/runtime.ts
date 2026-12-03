import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { OUTPUT_MANIFEST_NAME } from './build.ts';
import type { OutputManifest, OutputManifestEntry } from './types.ts';

/**
 * 游戏侧包读取器：运行时只认资源的稳定 ID，
 * 资源文件在哪个包目录、是否被语言包替换，都由输出清单决定。
 */
export class PackReader {
  private readonly byId: Map<string, OutputManifestEntry>;
  private readonly rootDir: string;
  readonly manifest: OutputManifest;

  private constructor(rootDir: string, manifest: OutputManifest) {
    this.rootDir = rootDir;
    this.manifest = manifest;
    this.byId = new Map(manifest.resources.map((entry) => [entry.id, entry]));
  }

  /** 从构建输出目录（含 manifest.json）加载。 */
  static async load(outputDir: string): Promise<PackReader> {
    const rootDir = resolve(outputDir);
    const manifest = JSON.parse(
      await readFile(join(rootDir, OUTPUT_MANIFEST_NAME), 'utf8'),
    ) as OutputManifest;
    return new PackReader(rootDir, manifest);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  entry(id: string): OutputManifestEntry {
    const entry = this.byId.get(id);
    if (entry === undefined) {
      throw new Error(`资源 ID "${id}" 不在当前包的加载映射中（启用列表: [${this.manifest.enabledPacks.join(', ')}]）`);
    }
    return entry;
  }

  /** ID -> 输出目录内的绝对文件路径。 */
  absolutePath(id: string): string {
    return join(this.rootDir, this.entry(id).path);
  }

  /** 按 ID 读取实际字节；两个配置即使文件名相同，也会各自读到正确的那一份。 */
  async readBytes(id: string): Promise<Uint8Array> {
    return readFile(this.absolutePath(id));
  }
}
