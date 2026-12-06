/** 公共 API 统一导出。 */
export * from './types.js';
export {
  validateScene,
  assertValidScene,
  SceneError,
  doorOpenAt,
  outgoingEdges,
  listenerRoomAt,
  clampNonNeg,
  roomIndex,
  applyAttenuation,
} from './scene.js';
export {
  simulate,
  enumerateSound,
  evaluateArrivals,
  applyEchoWindows,
  buildTimeline,
  listenerMap,
  edgeMap,
  DEFAULT_MAX_WAVEFRONTS,
} from './engine.js';
export type {
  RouteHop,
  Wavefront,
  BlockedAttempt,
  ArrivalGroup,
  HearingRecord,
  MissRecord,
  SuppressedRecord,
  TimelineEvent,
  ListenerTrackPoint,
  SoundTimeline,
  SimulationResult,
} from './engine.js';
export { renderPlan, renderPlanView, renderTables } from './render.js';
export {
  renderReport,
  renderHearing,
  renderTimeline,
  exportReplayJson,
} from './report.js';
