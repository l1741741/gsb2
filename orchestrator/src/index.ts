/**
 * room-event-orchestrator-checker 公共 API。
 * 所有模块均为纯 TypeScript、零运行时第三方依赖，可被测试或其它脚本直接引用。
 */
export * from './types.ts';
export {
  loadConfigFile,
  mergeConfigs,
  normalizeConfig,
  ConfigError,
  constraintLabel,
  MAX_ROOMS,
  DEFAULT_SEED,
  DEFAULT_MAX_NODES,
} from './config.ts';
export type { NormalizedConfig } from './config.ts';
export { analyzeGraph, edgeKey } from './graph.ts';
export type {
  GraphAnalysis,
  Route,
  CycleInfo,
  DisconnectedRoom,
  StructuralIssue,
} from './graph.ts';
export { evaluateAssignment, checkPartial, countViolations } from './constraints.ts';
export type { ViolationCounts } from './constraints.ts';
export { generateArrangement, canonicalRoomOrder, GENERATOR_ALGORITHM } from './generate.ts';
export type { GeneratedArrangement, GenerationChoice } from './generate.ts';
export { solveAssignment, buildDomains } from './solver.ts';
export type { SolveOptions } from './solver.ts';
export { diagnoseInfeasible } from './diagnose.ts';
export type { Diagnosis, Conflict, ConflictRoom, ConflictRouteEvidence, ProbeResult, ProbeKind } from './diagnose.ts';
export { runPipeline, inspectAssignment } from './pipeline.ts';
export type { PipelineResult, PipelineOptions } from './pipeline.ts';
export {
  renderMarkdown,
  renderJson,
  buildGraphView,
  contentFingerprint,
} from './report.ts';
export type {
  CheckReport,
  ReportStatus,
  GraphReportView,
  CandidateReport,
  PublishedConfig,
  PublishedMeta,
} from './report.ts';
export { hashSeed, mulberry32, fnv1a32 } from './rng.ts';
export {
  roomRef,
  roomName,
  eventRef,
  eventName,
  eventSummary,
  routeSequenceText,
  routeLabelFor,
  assignmentTableRows,
} from './format.ts';
