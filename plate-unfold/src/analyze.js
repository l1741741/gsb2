// Public analysis entry point. Everything the UI, the CLI and the exporters
// need comes from one deterministic call so the preview and the files can never
// disagree about plates, numbering, units or direction.

import { parseObj } from './obj.js';
import { prepareMesh } from './topology.js';
import { formPlates } from './plates.js';
import { normalize } from './vec.js';

export const DEFAULT_OPTIONS = Object.freeze({
  tolerance: 0.05,
  angleToleranceDeg: 0.5,
  referenceUp: [0, 1, 0],
  units: 'mm',
  name: 'model',
});

/**
 * @param {string} objText
 * @param {object} [options]
 * @param {number} [options.tolerance] distance tolerance for welding, same units as the OBJ
 * @param {number} [options.angleToleranceDeg] coplanarity tolerance between neighbouring faces
 * @param {number[]} [options.referenceUp] reference up direction in world space
 * @param {string} [options.units] unit label written to the SVG and table
 * @param {string} [options.name] display name
 */
export function analyze(objText, options = {}) {
  const merged = normalizeOptions(options);
  const parsed = parseObj(objText, { name: merged.name });
  const mesh = prepareMesh(parsed, { tolerance: merged.tolerance });
  const grouped = formPlates(mesh, merged);
  const report = buildReport({ parsed, mesh, grouped, options: merged });
  return {
    options: merged,
    parsed,
    mesh,
    plates: grouped.plates.map((plate) => summarizePlate(plate, merged)),
    report,
  };
}

function normalizeOptions(options) {
  const tolerance = options.tolerance ?? DEFAULT_OPTIONS.tolerance;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new TypeError('tolerance must be a non-negative finite number');
  const angleToleranceDeg = options.angleToleranceDeg ?? DEFAULT_OPTIONS.angleToleranceDeg;
  if (!Number.isFinite(angleToleranceDeg) || angleToleranceDeg <= 0 || angleToleranceDeg >= 180) {
    throw new TypeError('angleToleranceDeg must be between 0 and 180');
  }
  const referenceUp = options.referenceUp ?? DEFAULT_OPTIONS.referenceUp;
  if (!Array.isArray(referenceUp) || referenceUp.length !== 3 || !referenceUp.every(Number.isFinite)) {
    throw new TypeError('referenceUp must be a 3D vector');
  }
  const unit = normalize(referenceUp);
  if (!unit) throw new TypeError('referenceUp must not be the zero vector');
  const units = options.units ?? DEFAULT_OPTIONS.units;
  if (typeof units !== 'string' || units.trim() === '') throw new TypeError('units must be a non-empty string');
  const name = options.name ?? DEFAULT_OPTIONS.name;
  if (typeof name !== 'string') throw new TypeError('name must be a string');

  return { tolerance, angleToleranceDeg, referenceUp: unit, units, name };
}

/**
 * Everything shown next to the plate list: per-plate geometry, direction status
 * and the consolidated issue list with raw face numbers and resolutions.
 */
function buildReport({ parsed, mesh, grouped, options }) {
  const issues = [...mesh.issues];
  issues.push(...grouped.issues);

  const fallbackPlates = grouped.plates.filter((plate) => plate.frame.fallbackUsed);
  if (fallbackPlates.length > 0) {
    issues.push({
      type: 'reference-up-parallel',
      plates: fallbackPlates.map((plate) => plate.id),
      detail: `参考上方向 ${fmtVec(options.referenceUp)} 与板面法向平行，无法确定面内上方向`,
      resolution: '使用板面内正交替代方向，预览、SVG 与尺寸表均采用该替代方向',
      fallbackDirections: fallbackPlates.map((plate) => ({
        plate: plate.id,
        fallback: plate.frame.fallbackDirection,
      })),
    });
  }

  const usedVertices = new Set();
  for (const plate of grouped.plates) {
    for (const index of plate.usedVertices) usedVertices.add(index);
  }

  const primaryIssues = dedupeIssues(issues);
  const warningList = primaryIssues.filter((issue) => issue.type === 'reference-up-parallel');

  return {
    name: options.name,
    units: options.units,
    tolerance: options.tolerance,
    angleToleranceDeg: options.angleToleranceDeg,
    referenceUp: options.referenceUp,
    inputStats: {
      ...parsed.stats,
      ...mesh.stats,
      plateCount: grouped.plates.length,
      skippedFaceCount: new Set(grouped.skipped.map((item) => item.faceNumber)).size,
      unusedWeldedVertexCount: mesh.weld.count - usedVertices.size,
    },
    plates: grouped.plates.map((plate) => summarizePlate(plate, options)),
    issues: primaryIssues,
    skippedFaces: grouped.skipped,
    warnings: warningList,
  };
}

/** A plain, serialisable plate record. Keeps 3D anchors for the viewer. */
function summarizePlate(plate, options) {
  return {
    id: plate.id,
    rawFaceNumbers: plate.rawFaceNumbers,
    faceCount: plate.faceCount,
    triangleCount: plate.triangleCount,
    area: plate.area,
    outerArea: plate.outerArea,
    holeAreas: plate.holeAreas,
    width: plate.width,
    height: plate.height,
    units: options.units,
    contour: plate.contour,
    frame: {
      normal: plate.frame.normal,
      xAxis: plate.frame.xAxis,
      yAxis: plate.frame.yAxis,
      upAxis: plate.frame.upAxis,
      referenceUp: plate.frame.referenceUp,
      fallbackUsed: plate.frame.fallbackUsed,
      fallbackDirection: plate.frame.fallbackDirection,
      origin: plate.frame.origin,
      shift: plate.frame.shift,
    },
    holeCentroids: plate.holeCentroids,
    outer3D: plate.outer3D,
    holes3D: plate.holes3D,
    triangleIndices: plate.triangleIndices,
  };}

function dedupeIssues(issues) {
  const seen = new Set();
  const result = [];
  for (const issue of issues) {
    const key = `${issue.type}|${(issue.faces ?? []).join(',')}|${issue.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(issue);
  }
  return result;
}

function fmtVec(vec) {
  return `(${vec.map((value) => Number(value.toFixed(3))).join(', ')})`;
}
