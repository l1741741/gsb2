/** workshop-sim 公共 API：供测试与外部脚本以库形式调用。 */
export { simulate, validateSimInput, SimValidationError, ORDERING_POLICY, TOOL_VERSION } from './engine.ts';
export { checkInvariants } from './invariants.ts';
export { analyzeDependencies } from './analyze.ts';
export { renderMarkdown, renderOrderTrace, renderMaterialTrace, renderCheckSummary, kindLabel } from './report.ts';
export type {
  SimInput,
  Recipe,
  SimEvent,
  MaterialId,
  RecipeId,
  OrderId,
  StationId,
  LedgerEntry,
  LedgerKind,
  BalanceMap,
  BalanceView,
  MaterialDelta,
  OrderState,
  RunRecord,
  SimulationReport,
  OrderReport,
  MaterialBalanceRow,
  StationReport,
  InvariantResult,
  AnalysisResult,
  CycleInfo,
  OrderingPolicy,
  BlockReason,
  MissingMaterial,
} from './types.ts';
