/**
 * 配光校样：光强表导入、灯具位姿、台面照度估算与 CSV 导出。
 */
export { createPhotometricTable, interpolateIntensity, sampleHorizontalRing, PhotometryTableError, PhotometryWarning } from './table.js';
export { parseScene, parseTable, cellGeometry, projectToSurface, surfacePoint, SceneInputError } from './scene.js';
export { evaluateLampAtPoint, evaluatePoint, evaluateLampField } from './illuminance.js';
export { computeField, fieldValueForDisplay, fieldMaximumForDisplay, createScale, DEFAULT_SCALE } from './field.js';
export { cellToRecord, exportFieldCsv, recordsToCsv, cellExplanation, EXPORT_COLUMNS } from './export.js';
