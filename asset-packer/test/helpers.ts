/**
 * 测试用临时项目夹具：在 $TMPDIR 下搭建最小资源项目，
 * 让每个用例都能声明包清单、源文件与 profile，而不依赖仓库里的样例。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadProject } from '../src/project.ts';
import { resolveProfileById } from '../src/resolve.ts';
import type { LoadedProject, ResolvedProfile } from '../src/types.ts';

export interface RawResource {
  id: string;
  type?: string;
  source?: string;
  references?: string[];
  [key: string]: unknown;
}

export interface AddPackageOptions {
  /** 直接给原始 manifest 对象（用于构造重复 ID、类型错误等非法清单）；默认按 resources 生成。 */
  manifest?: unknown;
  resources?: RawResource[];
  /** 包内源文件：相对包目录路径 -> 内容（字符串或 Buffer）。缺省的资源 source 会自动写入确定性字节。 */
  files?: Record<string, string | Buffer>;
  /** 清单相对项目根的路径，默认 packages/<id>/manifest.json。 */
  manifestRel?: string;
  /** 不写入默认 asset-project 登记时仍可自定义登记键（默认用 id）。 */
  registryId?: string;
  /** 为未显式提供文件的资源 source 自动补写小文件；默认 true，测 SOURCE_MISSING 时设 false。 */
  ensureSources?: boolean;
}

export class Fixture {
  readonly root: string;
  private readonly registry: Record<string, { manifest: string }> = {};

  constructor(prefix = 'asset-packer-test-') {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }

  abs(rel: string): string {
    return path.join(this.root, ...rel.split('/'));
  }

  write(rel: string, content: string | Buffer): string {
    const abs = this.abs(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return abs;
  }

  writeJson(rel: string, value: unknown): void {
    this.write(rel, `${JSON.stringify(value, null, 2)}\n`);
  }

  addPackage(id: string, opts: AddPackageOptions = {}): void {
    const manifestRel = opts.manifestRel ?? `packages/${id}/manifest.json`;
    const packageDirRel = path.posix.dirname(manifestRel); // 相对项目根的包目录
    const registryId = opts.registryId ?? id;

    // 写源文件。
    const files = opts.files ?? {};
    for (const [rel, content] of Object.entries(files)) {
      this.write(path.posix.join(packageDirRel, rel), content);
    }

    // 为未显式提供文件的资源 source 补写确定性小文件，除非用例故意要 SOURCE_MISSING。
    const resources = opts.resources ?? [];
    if (opts.ensureSources !== false) {
      for (const r of resources) {
        if (!r.source) continue;
        const sourceAbsRel = path.posix.join(packageDirRel, r.source);
        if (!fs.existsSync(this.abs(sourceAbsRel))) {
          this.write(sourceAbsRel, Buffer.from(`FIXTURE-BYTES ${registryId} ${r.id} ${r.source}\n`, 'utf8'));
        }
      }
    }

    const manifest =
      opts.manifest ??
      ({
        schemaVersion: 1,
        id,
        resources: resources.map((r) => ({
          type: 'texture',
          source: `${r.id}.bin`,
          ...r,
        })),
      } as unknown);
    this.writeJson(manifestRel, manifest);
    this.registry[registryId] = { manifest: manifestRel };
  }

  addProfile(id: string, packages: string[] | { packages: string[]; description?: string }): void {
    const value = Array.isArray(packages) ? { packages } : packages;
    this.writeJson(`profiles/${id}.json`, value);
  }

  /** 写入 asset-project.json（默认 basePackage=base；若未登记 base 也允许，用于测 BASE_NOT_ENABLED）。 */
  writeProjectConfig(overrides: Record<string, unknown> = {}): void {
    this.writeJson('asset-project.json', {
      schemaVersion: 1,
      id: 'fixture-project',
      basePackage: 'base',
      profilesDir: 'profiles',
      outDir: 'dist',
      packages: this.registry,
      ...overrides,
    });
  }

  /** 一步到位：登记包 + profile + 项目配置。 */
  setup(spec: {
    packages: Record<string, AddPackageOptions>;
    profiles: Record<string, string[] | { packages: string[]; description?: string }>;
    config?: Record<string, unknown>;
  }): void {
    for (const [id, opts] of Object.entries(spec.packages)) this.addPackage(id, opts);
    this.writeProjectConfig(spec.config);
    for (const [id, pkgs] of Object.entries(spec.profiles)) this.addProfile(id, pkgs);
  }

  load(): LoadedProject {
    return loadProject(this.root);
  }

  resolve(profileId: string): ResolvedProfile {
    return resolveProfileById(this.load(), profileId);
  }

  /** 重新写某个包的清单（用于移动文件后改 source 等场景）。 */
  rewritePackageManifest(id: string, manifest: unknown, manifestRel?: string): void {
    const rel = manifestRel ?? `packages/${id}/manifest.json`;
    this.writeJson(rel, manifest);
  }

  cleanup(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** 递归收集目录下文件相对路径 -> sha256，用于确定性/内容比对。 */
export function snapshotTree(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string, prefix: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) walk(abs, rel);
      else if (stat.isFile()) {
        out.set(rel, crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
      }
    }
  };
  walk(rootDir, '');
  return out;
}
