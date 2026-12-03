// Rig validation and last-good-result semantics. A rejected edit never replaces
// the last good rig: callers swap in the result of `applyRigEdit()` only when
// its `status` is 'ok'.

import { validateQuadShape, QUAD_LIMITS } from './geometry.js';

export const CALIBRATION_VERSION = 1;

// Deep copy so the previous good rig can never be mutated by a drag edit.
export function cloneRig(rig) {
  return {
    wall: { ...rig.wall },
    projectors: rig.projectors.map((p) => ({
      name: p.name,
      resolution: { ...p.resolution },
      quad: p.quad.map((c) => ({ x: c.x, y: c.y })),
    })),
  };
}

export function validateResolution(resolution, label) {
  if (!resolution || !Number.isFinite(resolution.width) || !Number.isFinite(resolution.height)) {
    return { ok: false, code: 'resolution-not-finite', message: `${label}: 分辨率必须是有限数值` };
  }
  const w = Math.round(resolution.width);
  const h = Math.round(resolution.height);
  if (w < 64 || h < 64) {
    return { ok: false, code: 'resolution-too-small', message: `${label}: 分辨率过小（${w} × ${h}）` };
  }
  if (w > 16384 || h > 16384) {
    return { ok: false, code: 'resolution-too-large', message: `${label}: 分辨率过大（${w} × ${h}）` };
  }
  return { ok: true, code: 'ok', message: '' };
}

export function validateRig(rig, limits = QUAD_LIMITS) {
  const errors = [];
  if (!rig || !Array.isArray(rig.projectors) || rig.projectors.length !== 2) {
    return {
      ok: false,
      errors: [{
        code: 'projector-count',
        projector: 'global',
        message: '需要正好两台投影机',
      }],
    };
  }
  for (const projector of rig.projectors) {
    const label = projector.name;
    const res = validateResolution(projector.resolution, label);
    if (!res.ok) errors.push({ code: res.code, projector: label, message: res.message });
    const shape = validateQuadShape(projector.quad, limits);
    if (!shape.ok) {
      errors.push({
        code: shape.code,
        projector: label,
        message: `投影机 ${label} 的设置无效：${shape.message}`,
      });
    }
  }
  return { ok: errors.length === 0, errors };
}

// Applies a candidate mutation to a copy and validates it. On success the new
// rig is returned with status 'ok'; on failure the previous rig is returned
// untouched together with the naming errors.
export function applyRigEdit(previousRig, mutate) {
  const candidate = cloneRig(previousRig);
  mutate(candidate);
  const check = validateRig(candidate);
  if (!check.ok) {
    return {
      status: 'rejected',
      rig: previousRig,
      errors: check.errors,
    };
  }
  return { status: 'ok', rig: candidate, errors: [] };
}
