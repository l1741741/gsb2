/**
 * 资源清单与打包工具的核心类型定义。
 *
 * 模型概览：
 * - ProjectConfigFile：项目根的 asset-project.json，登记所有包（package）及其清单位置。
 * - PackageManifest：单个包的 manifest.json，声明该包提供的资源。
 * - Profile：一份“启用列表”，是有明确顺序的包 ID 序列（后者优先级更高，可替换前者同名 ID）。
 * - ResolvedProfile：按启用顺序解析出的实际加载映射 + 全部诊断。
 */

/** 资源类型。工具内置认识 texture/audio/scene/data，也允许项目自定义 kebab-case 类型。 */
export type ResourceType = string;

/** 清单中一条资源声明。 */
export interface ResourceDef {
  /** 稳定资源 ID，全局唯一命名空间，形如 `tex.title`。移动源文件目录不影响该 ID。 */
  id: string;
  /** 资源类型；同 ID 跨包替换时类型必须一致。 */
  type: ResourceType;
  /** 源文件路径，相对包清单所在目录；不允许绝对路径或跳出包目录。 */
  source: string;
  /** 引用的其它资源 ID（按声明顺序保留，诊断会带上下标）。 */
  references: string[];
  /** 在清单 resources 数组中的下标，仅用于诊断定位。 */
  resourceIndex: number;
}

/** 包清单 manifest.json。 */
export interface PackageManifest {
  schemaVersion: number;
  /** 包稳定 ID，必须与 asset-project.json 中的登记键一致。 */
  id: string;
  name?: string;
  resources: ResourceDef[];
  /** 清单文件的绝对路径。 */
  manifestPath: string;
  /** 包目录（清单所在目录）的绝对路径，source 相对它解析。 */
  packageDir: string;
}

/** asset-project.json 的文件结构。 */
export interface ProjectConfigFile {
  schemaVersion: number;
  /** 项目 ID，会写入游戏侧 manifest。 */
  id: string;
  /** 基础包 ID：每个合法启用列表都必须包含它且排在第一位。 */
  basePackage: string;
  /** profile 所在目录（相对项目根），默认 profiles。 */
  profilesDir?: string;
  /** 打包输出根目录（相对项目根），默认 dist。 */
  outDir?: string;
  /** 包登记表：包 ID -> 清单路径（相对项目根）。 */
  packages: Record<string, { manifest: string }>;
}

/** 一个已加载的包记录（清单解析失败时 manifest 为 null，诊断保留）。 */
export interface PackageRecord {
  id: string;
  manifestRelPath: string;
  manifestAbsPath: string;
  manifest: PackageManifest | null;
  diagnostics: Diagnostic[];
}

/** 加载后的项目。 */
export interface LoadedProject {
  /** 项目根目录（asset-project.json 所在目录，绝对路径）。 */
  rootDir: string;
  configPath: string;
  config: ProjectConfigFile;
  profilesDir: string;
  outRoot: string;
  /** 包 ID -> 包记录，按登记顺序插入。 */
  packages: Map<string, PackageRecord>;
  /** profiles 目录下发现的 profile ID（文件名去扩展名），按文件名确定性排序。 */
  profileIds: string[];
}

/** 一份启用配置。 */
export interface Profile {
  /** profile ID（profiles 目录下的文件名）。 */
  id: string;
  path: string;
  description?: string;
  /** 有明确顺序的启用包 ID 列表；下标越大优先级越高（后启用者替换先启用者）。 */
  packages: string[];
}

/** 诊断代码。 */
export type DiagnosticCode =
  | 'PROJECT_CONFIG_INVALID'
  | 'PROJECT_PACKAGE_PATH_INVALID'
  | 'PACKAGE_MANIFEST_READ_FAILED'
  | 'PACKAGE_MANIFEST_INVALID'
  | 'PACKAGE_ID_MISMATCH'
  | 'RESOURCE_ID_INVALID'
  | 'RESOURCE_TYPE_INVALID'
  | 'RESOURCE_SOURCE_INVALID'
  | 'DUPLICATE_RESOURCE_ID'
  | 'PROFILE_NOT_FOUND'
  | 'PROFILE_INVALID'
  | 'PROFILE_DUPLICATE_PACKAGE'
  | 'PACKAGE_UNKNOWN'
  | 'BASE_NOT_ENABLED'
  | 'BASE_NOT_FIRST'
  | 'SOURCE_MISSING'
  | 'TYPE_MISMATCH'
  | 'REFERENCE_ID_INVALID'
  | 'MISSING_REFERENCE'
  | 'REFERENCE_TO_DISABLED_PACKAGE'
  | 'CYCLE_REFERENCE'
  | 'OUTPUT_PATH_CONFLICT'
  | 'SCENE_EMBEDDED_REFS_MISMATCH';

/** 一条结构化诊断。所有引用类诊断都尽量带齐“谁的哪条引用”。 */
export interface Diagnostic {
  severity: 'error' | 'warning';
  code: DiagnosticCode | (string & {});
  /** 面向用户的中文说明（已包含定位信息）。 */
  message: string;
  profileId?: string;
  /** 出问题的资源所属包 ID。 */
  packageId?: string;
  /** 出问题的资源 ID（引用方 / 重复资源等）。 */
  resourceId?: string;
  /** 出问题的引用目标 ID。 */
  reference?: string;
  /** 出问题的引用在 references 数组中的下标。 */
  referenceIndex?: number;
  /** 人类可读位置，例如 `packages/base/manifest.json#resources[2]`。 */
  location?: string;
  /** 循环引用链路（ID 序列，首尾相同）。 */
  chain?: string[];
  /** 相关方（例如同一 ID 的其它提供包）。 */
  related?: DiagnosticRelated[];
}

export interface DiagnosticRelated {
  packageId?: string;
  resourceId?: string;
  detail?: string;
}

/** 某个资源 ID 在某启用包中的一个候选提供方（替换链的一环）。 */
export interface ProviderCandidate {
  packageId: string;
  /** 在启用列表中的下标（优先级序号，越大越优先）。 */
  orderIndex: number;
  type: string;
  sourceRel: string;
  sourceAbs: string;
  manifestPath: string;
  resourceIndex: number;
}

/** 解析后的一条实际加载映射。 */
export interface ResolvedEntry {
  id: string;
  type: string;
  /** 最终生效的提供包（替换胜者）。 */
  providerPackageId: string;
  /** 胜者清单中的源文件相对路径。 */
  sourceRel: string;
  sourceAbs: string;
  /** 输出包目录内的确定性路径（POSIX 风格，相对输出根）。 */
  outputPath: string;
  /** 源文件 sha256；源文件缺失时为空串。 */
  sha256: string;
  size: number;
  /** 胜者声明的引用 ID（顺序保留）。 */
  references: string[];
  /** 引用边（带下标，诊断/校验用）。 */
  referenceEdges: { index: number; to: string }[];
  /** 该 ID 的全部候选提供方，按启用顺序排列；最后一个是胜者。 */
  candidates: ProviderCandidate[];
  /** 是否发生了跨包替换。 */
  replaced: boolean;
}

/** 一份配置的完整解析结果。 */
export interface ResolvedProfile {
  project: LoadedProject;
  profile: Profile;
  /** 实际参与解析的启用包 ID（已知且已登记的，保持顺序）。 */
  enabledPackages: string[];
  /** 全部有效映射条目，按 ID 字典序排序（保证输出次序确定）。 */
  entries: ResolvedEntry[];
  byId: Map<string, ResolvedEntry>;
  diagnostics: Diagnostic[];
  /** 没有 error 级诊断即为合法配置（可打包）。 */
  ok: boolean;
}

/** 游戏侧读取的 manifest.json 结构。 */
export interface GameManifest {
  format: 'gsb2-asset-package/v1';
  project: string;
  profile: string;
  basePackage: string;
  packages: GamePackageEntry[];
  resources: GameResourceEntry[];
}

export interface GamePackageEntry {
  id: string;
  order: number;
  role: 'base' | 'optional';
}

export interface GameResourceEntry {
  id: string;
  type: string;
  /** 包目录内相对路径，游戏按此读取字节。 */
  path: string;
  /** 实际提供该资源的包 ID。 */
  sourcePackage: string;
  sha256: string;
  size: number;
  /** 依赖的其它资源 ID。 */
  references: string[];
}

/** 两个合法配置的差异报告。 */
export interface DiffReport {
  fromProfile: string;
  toProfile: string;
  summary: DiffSummary;
  items: DiffItem[];
}

export interface DiffSummary {
  totalFrom: number;
  totalTo: number;
  added: number;
  removed: number;
  providerChanged: number;
  contentChanged: number;
  sameContent: number;
  referencesChanged: number;
}

export interface DiffSide {
  packageId: string;
  type: string;
  outputPath: string;
  sha256: string;
  size: number;
}

export interface DiffItem {
  id: string;
  /** added=仅 B 有；removed=仅 A 有；unchanged=两边都有。 */
  status: 'added' | 'removed' | 'unchanged';
  from?: DiffSide;
  to?: DiffSide;
  /** 提供包是否变化（换了提供包）。 */
  providerChanged: boolean;
  /** 两边字节是否完全相同（仍加载同样内容）。 */
  sameContent: boolean;
  /** 引用关系是否变化。 */
  referencesChanged: boolean;
}

/** 打包结果。 */
export interface BuildResult {
  profileId: string;
  outDir: string;
  manifestPath: string;
  entryCount: number;
  /** 本次写入的文件相对路径（含 manifest.json），排序后返回。 */
  files: string[];
  /** 非致命警告（例如旧备份目录清理失败但新包已就位）。 */
  warnings: string[];
}

/** 输出目录校验结果。 */
export interface VerifyResult {
  outDir: string;
  manifestPath: string;
  ok: boolean;
  checked: number;
  problems: string[];
}
