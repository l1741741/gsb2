// Calibration document (JSON): reopenable, contains source fingerprint and the
// per-projector corners/resolution so a later run reproduces the same outputs.

import { validateRig, CALIBRATION_VERSION } from './rig.js';

export const CALIBRATION_FORMAT = 'gsb2-edge-blend@1';

export function buildCalibration({ rig, artwork, source, edgeFalloffMm = 0, note = '', generatedAt = 'not-recorded' }) {
  return {
    format: CALIBRATION_FORMAT,
    version: CALIBRATION_VERSION,
    wall: {
      units: 'mm',
      origin: 'top-left of the measured wall rectangle',
      artwork: { x: artwork.x, y: artwork.y, width: artwork.width, height: artwork.height },
    },
    source: {
      width: source.width,
      height: source.height,
      sha256: source.sha256 ?? null,
      name: source.name ?? 'wallpaper',
    },
    blending: {
      model: 'projective light partition, smoothstep across the overlap',
      edgeFalloffMm,
      attackBoard: 'checkerboard and grey bars bundled in the sample',
    },
    note,
    projectors: rig.projectors.map((projector) => ({
      name: projector.name,
      resolution: { ...projector.resolution },
      corners: projector.quad.map((c) => ({ x: c.x, y: c.y })),
    })),
  };
}

export function serializeCalibration(calibration) {
  return `${JSON.stringify(calibration, null, 2)}\n`;
}

// Returns {ok, rig, artwork, calibration} or {ok:false, error}. Loaded corners
// are validated exactly like newly dragged ones, so a hand-edited file that
// crosses a quad is refused rather than half-applied.
export function parseCalibration(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: '标定文件不是有效的 JSON。' };
  }
  if (!data || data.format !== CALIBRATION_FORMAT) {
    return { ok: false, error: '这不是本工具导出的标定文件（format 字段不符）。' };
  }
  if (data.version !== CALIBRATION_VERSION) {
    return { ok: false, error: `标定文件版本 ${data.version} 不受支持。` };
  }
  if (!Array.isArray(data.projectors) || data.projectors.length !== 2) {
    return { ok: false, error: '标定文件必须正好包含两台投影机。' };
  }
  const rig = {
    wall: { units: 'mm', width: null, height: null },
    projectors: data.projectors.map((projector) => ({
      name: projector.name,
      resolution: {
        width: projector.resolution?.width,
        height: projector.resolution?.height,
      },
      quad: (projector.corners ?? []).map((corner) => ({ x: corner.x, y: corner.y })),
    })),
  };
  if (rig.projectors[0].name !== 'A' || rig.projectors[1].name !== 'B') {
    return { ok: false, error: '标定文件缺少 A、B 两台投影机。' };
  }
  const check = validateRig(rig);
  if (!check.ok) {
    return { ok: false, error: check.errors.map((error) => error.message).join('；') };
  }
  const wall = data.wall ?? {};
  const raw = wall.artwork ?? {};
  const artwork = {
    x: Number.isFinite(raw.x) ? raw.x : 0,
    y: Number.isFinite(raw.y) ? raw.y : 0,
    width: Number.isFinite(raw.width) ? raw.width : null,
    height: Number.isFinite(raw.height) ? raw.height : null,
  };
  if (!(artwork.width > 0) || !(artwork.height > 0)) {
    return { ok: false, error: '标定文件缺少有效的墙面壁画范围（artwork）。' };
  }
  return { ok: true, rig, artwork, calibration: data };
}
