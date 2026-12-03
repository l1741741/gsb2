/**
 * 资源清单检查与打包工具的核心类型。
 *
 * 模型概述：
 * - 一个项目由若干“包(pack)”组成，基础包 id 固定为 {@link BASE_PACK_ID}，永远存在。
 * - 每个包有一份 manifest.json，列出该包提供的资源条目。
 * - 资源有全局稳定 ID；可选包可以用同 ID、同类型的条目替换基础资源，
 *   也可以提供只在本包启用时存在的新 ID。
 * - 给定有明确顺序的启用列表，按“后者覆盖前者”的规则解析出实际加载映射。
 */

/** 支持的资源类型。类型不同的同 ID 条目不允许互相替换。 */
export const RESOURCE_TYPES = ['texture', 'audio', 'scene'] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

/** 基础包的固定 ID。 */
export const BASE_PACK_ID = 'base';

/** 包 manifest 中的单条资源声明。 */
export interface ResourceEntry {
  /** 全局稳定 ID，资源移动目录后 ID 不变，依赖方清单无需修改。 */
  id: string;
  /** 资源类型；替换只允许在相同类型之间进行。 */
  type: ResourceType;
  /** 相对当前包根目录的源文件路径，例如 "assets/button.png"。 */
  source: string;
  /** 该资源引用的其它资源 ID 列表，顺序即清单中声明的引用顺序。 */
  references?: string[];
}

/** 单个包的 manifest.json 结构。 */
export interface PackManifest {
  /** 包 ID，须与所在目录名一致；基础包固定为 {@link BASE_PACK_ID}。 */
  id: string;
  /** 人类可读名称，仅用于展示。 */
  name: string;
  /** 该包提供的资源条目，顺序会被保留（用于稳定输出）。 */
  resources: ResourceEntry[];
}

/** 解析后实际生效的一条资源映射。 */
export interface ResolvedResource {
  id: string;
  type: ResourceType;
  /** 最终提供该资源的包 ID（替换发生后可能不是基础包）。 */
  providerPack: string;
  /** 提供方包内的源文件相对路径。 */
  source: string;
  /** 生效条目的引用列表（始终取最终提供者的声明）。 */
  references: string[];
}

/** 加载映射：资源 ID -> 生效资源，按 ID 排序后的对象同样可获得稳定次序。 */
export type LoadMapping = ReadonlyMap<string, ResolvedResource>;

/** 校验问题的稳定错误码，便于程序判断。 */
export type IssueCode =
  | 'DUPLICATE_ID_IN_PACK'
  | 'BASE_PACK_MISSING'
  | 'UNKNOWN_PACK_IN_ORDER'
  | 'DUPLICATE_PACK_IN_ORDER'
  | 'TYPE_MISMATCH_REPLACEMENT'
  | 'MISSING_REFERENCE'
  | 'REFERENCE_IN_DISABLED_PACK'
  | 'CYCLIC_REFERENCE'
  | 'SOURCE_FILE_MISSING'
  | 'PACK_ID_MISMATCH'
  | 'INVALID_MANIFEST';

/** 校验/解析过程中发现的问题，消息中必须点明是哪条引用或哪个条目引起的。 */
export interface Issue {
  code: IssueCode;
  severity: 'error';
  /** 人类可读说明（中文），包含引发问题的具体包、资源与引用。 */
  message: string;
  /** 相关包 ID（如适用）。 */
  packId?: string;
  /** 相关资源 ID（如适用）。 */
  resourceId?: string;
  /** 引发问题的那条引用的目标资源 ID（引用类问题适用）。 */
  referenceId?: string;
}

/** 一次解析的完整结果。 */
export interface ResolutionResult {
  /** 启用列表（输入原样保留）。 */
  enabledPacks: string[];
  /** 实际加载映射；存在 error 时内容仅代表“尽力解析”的中间结果，不可用于打包。 */
  mapping: LoadMapping;
  /** 全部校验问题。为空才允许打包。 */
  issues: Issue[];
}

/** 构建配置：指定项目目录与有明确先后顺序的启用包列表。 */
export interface BuildConfig {
  /** 包含各包目录的项目根目录。 */
  projectDir: string;
  /**
   * 启用包 ID 列表，顺序即优先级顺序，按“后者覆盖前者”解析。
   * 基础包不要求写在列表里（始终隐式启用且优先级最低）；若显式写出也可以。
   */
  enabledPacks: string[];
}

/** 生成到输出目录的 manifest 条目（游戏运行时读取）。 */
export interface OutputManifestEntry {
  id: string;
  type: ResourceType;
  providerPack: string;
  /** 相对输出根目录的实际文件路径，例如 "packs/lang-zh/button.png"。 */
  path: string;
  /** 文件内容的 sha256，用于差异查询与完整性校验。 */
  sha256: string;
  /** 字节大小。 */
  size: number;
  references: string[];
}

/** 输出目录根部的 manifest.json 结构。 */
export interface OutputManifest {
  /** 生成时使用的启用列表，顺序与输入一致。 */
  enabledPacks: string[];
  /** 生效资源条目，按资源 ID 升序排列，保证重复生成次序一致。 */
  resources: OutputManifestEntry[];
}

/** 差异查询中的单条资源变化。 */
export type DiffStatus =
  | 'added' // 配置 B 中新增
  | 'removed' // 配置 B 中移除
  | 'provider-changed' // 仍存在，但提供包变化（内容可能变也可能不变）
  | 'unchanged'; // 提供包相同（源路径与引用未变的前提下内容必然相同）

export interface DiffEntry {
  id: string;
  status: DiffStatus;
  packA?: string;
  packB?: string;
  /** provider 变化时，两边文件内容是否仍然字节相同（按 sha256 判断）。 */
  sameContent?: boolean;
}

export interface DiffResult {
  enabledPacksA: string[];
  enabledPacksB: string[];
  entries: DiffEntry[];
  /** 便捷汇总：两边仍会加载同样字节内容的资源 ID（含 unchanged 与 sameContent 的 provider-changed）。 */
  sameContentIds: string[];
}
