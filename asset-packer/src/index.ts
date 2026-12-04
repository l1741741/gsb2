/**
 * @gsb2/asset-packer 公共库入口。
 * 工具本身零运行时依赖，可被测试与 demo 脚本直接以 TypeScript 方式引用。
 */
export * from './types.ts';
export { ToolError, formatDiagnostic, formatDiagnostics, formatDiagnostic as renderDiagnostic } from './diagnostics.ts';
export {
  PROJECT_CONFIG_NAME,
  MANIFEST_NAME,
  ID_PATTERN,
  TYPE_PATTERN,
  safePackageRelative,
  parsePackageManifest,
  loadProject,
  loadProfile,
} from './project.ts';
export { outputPathForId, sha256File, resolveProfile, resolveProfileById } from './resolve.ts';
export {
  GAME_MANIFEST_NAME,
  GAME_MANIFEST_FORMAT,
  buildGameManifest,
  buildPackage,
  verifyPackage,
  listRelativeFiles,
} from './build.ts';
export { diffResolved, diffProfilesById } from './diff.ts';
export { renderMapping, renderDiff, diffToJson } from './render.ts';
