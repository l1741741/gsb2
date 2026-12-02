// Flat proofs and placement manifests.
//
// `flatProof` produces the uncut 2D print proof: the artwork rectangle at its
// physical size (millimetres, 1 unit = 1 mm), with the joint allowance drawn
// as extra bleed on the right edge. `proofToSVG` serialises that geometry to
// real millimetre SVG units so the printer can open it directly. `manifest`
// bundles the profile, label, placement and analysis into a JSON document that
// `loadManifest` can restore exactly.

import { profileToJSON, profileFromJSON } from './profile.js';
import { createLabel, placeLabel } from './label.js';

export const MANIFEST_SCHEMA = 'gsb2.bottle-label-print/v1';
const PROOF_SCHEMA = 'gsb2.bottle-label-flat-proof/v1';

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Build a manifest-ready snapshot. Everything needed to reopen the session is
 * included: profile, label (with artwork data URL), placement, tolerances and
 * the computed analysis (so a reopened file can be compared bit-for-bit).
 */
export function manifest({ profile, label, placement, analysis, tolerances } = {}) {
  if (!profile || !label || !placement) throw new TypeError('profile, label and placement are required');
  return {
    schema: MANIFEST_SCHEMA,
    units: 'mm',
    profile: profileToJSON(profile),
    label: {
      name: label.name,
      width: label.width,
      height: label.height,
      seamAllowanceMm: label.seamAllowanceMm,
      artwork: label.artwork ? { ...label.artwork } : null,
    },
    placement: {
      bottom: placement.bottom,
      startAngle: placement.startAngle ?? 0,
    },
    tolerances: { ...(tolerances ?? (analysis?.tolerances ?? {})) },
    analysis,
    // Printer-facing proof geometry, so a reopened file renders the same
    // proof without recomputing anything the analysis already decided.
    proof: flatProof({ profile, label, analysis }),
  };
}

/**
 * Two-dimensional print proof. Coordinates are millimetres, origin top-left:
 *   artwork   (0, 0, width, height)       — the supplied PNG at true size
 *   joint     (width, 0, seamAllowance, height) — extra bleed for the wrap
 *   stock     artwork + joint
 *   trim marks at the artwork corners, `bleedMm` outside the stock
 *   scaleBar  ticks every 10 mm along the width, so a reopened proof is
 *             self-checking against a ruler
 */
export function flatProof({ profile, label, analysis } = {}) {
  if (!label) throw new TypeError('a label is required');
  const analysisRef = analysis ?? null;
  const width = label.width;
  const height = label.height;
  const joint = label.seamAllowanceMm;
  const bandRadiusMin = analysisRef?.circumference ? analysisRef.circumference.min / (2 * Math.PI) : null;
  const bandRadiusMax = analysisRef?.circumference ? analysisRef.circumference.max / (2 * Math.PI) : null;
  return {
    schema: PROOF_SCHEMA,
    units: 'mm',
    artwork: { x: 0, y: 0, width: round(width), height: round(height) },
    joint: { x: round(width), y: 0, width: round(joint), height: round(height) },
    stock: { x: 0, y: 0, width: round(width + joint), height: round(height) },
    // The overlap is how much of the joint rests on top of the artwork's left
    // edge after wrapping; it is the printed width minus the wrap.
    overlap: { x: 0, y: 0, width: round(joint), height: round(height) },
    trim: {
      marks: [
        { name: 'top-left', x: 0, y: 0 },
        { name: 'top-right', x: round(width), y: 0 },
        { name: 'bottom-right', x: round(width), y: round(height) },
        { name: 'bottom-left', x: 0, y: round(height) },
      ],
      bleedMm: 2,
    },
    scaleBar: {
      stepMm: 10,
      ticks: Array.from({ length: Math.floor(width / 10) + 1 }, (_, index) => index * 10),
    },
    reference: {
      nominalRadius: round(width / (2 * Math.PI)),
      bandRadiusMin: bandRadiusMin === null ? null : round(bandRadiusMin),
      bandRadiusMax: bandRadiusMax === null ? null : round(bandRadiusMax),
      zeroStretchHeight: analysisRef?.reference?.zeroStretchHeight ?? null,
      jointSurfaceWidthMin: analysisRef?.seam?.tab?.minSurfaceWidth ?? round(joint),
      jointSurfaceWidthMax: analysisRef?.seam?.tab?.maxSurfaceWidth ?? round(joint),
    },
    body: profile ? profileToJSON(profile) : null,
  };
}

/**
 * Serialise the proof to millimetre-unit SVG. `artworkDataUrl` is embedded as
 * an image when supplied; without it the artwork rectangle is a labelled
 * placeholder, which is still a valid position-only proof.
 */
export function proofToSVG({ proof, artworkDataUrl = null, title = '标签展开小样' } = {}) {
  if (!proof) throw new TypeError('a proof is required');
  const bleed = proof.trim.bleedMm;
  const margin = bleed + 6;
  const width = proof.stock.width + margin * 2;
  const height = proof.stock.height + margin * 2 + 18;
  const originX = margin;
  const originY = margin;
  const marks = proof.trim.marks.map((mark) => {
    const x = originX + mark.x;
    const y = originY + mark.y;
    const len = bleed + 3;
    const horizontal = mark.name.endsWith('left') ? 1 : -1;
    const vertical = mark.name.startsWith('top') ? 1 : -1;
    return `<path d="M ${round(x - len * horizontal)} ${round(y)} H ${round(x)} M ${round(x)} ${round(y)} V ${round(y - len * vertical)}" stroke="#c23b3b" stroke-width="0.35"/>`;
  }).join('\n    ');
  const ticks = proof.scaleBar.ticks.map((tick, index) => {
    const x = originX + tick;
    const long = index % 5 === 0;
    return `<path d="M ${x} ${round(originY + proof.stock.height)} v ${long ? 5 : 2.5}" stroke="#334" stroke-width="0.25"/>`
      + (long ? `<text x="${x}" y="${round(originY + proof.stock.height + 5)}" font-size="2.4" text-anchor="middle" fill="#334">${tick}</text>` : '');
  }).join('\n    ');
  const image = artworkDataUrl
    ? `<image href="${xmlEscape(artworkDataUrl)}" x="${originX + proof.artwork.x}" y="${originY + proof.artwork.y}" width="${proof.artwork.width}" height="${proof.artwork.height}" preserveAspectRatio="none"/>`
    : `<rect x="${originX + proof.artwork.x}" y="${originY + proof.artwork.y}" width="${proof.artwork.width}" height="${proof.artwork.height}" fill="#f6f1e7" stroke="#9aa"/>`
      + `<text x="${round(originX + proof.artwork.x + proof.artwork.width / 2)}" y="${round(originY + proof.artwork.y + proof.artwork.height / 2)}" font-size="5" text-anchor="middle" fill="#666">ARTWORK ${proof.artwork.width} × ${proof.artwork.height} mm</text>`;
  const jointRect = proof.joint.width > 0
    ? `<rect x="${originX + proof.joint.x}" y="${originY + proof.joint.y}" width="${proof.joint.width}" height="${proof.joint.height}" fill="#f2b84b" fill-opacity="0.25" stroke="#d08a20" stroke-dasharray="2 1"/>`
      + `<text x="${round(originX + proof.joint.x + proof.joint.width / 2)}" y="${round(originY + proof.stock.height / 2)}" font-size="4.5" text-anchor="middle" fill="#8a5a10" transform="rotate(-90 ${round(originX + proof.joint.x + proof.joint.width / 2)} ${round(originY + proof.stock.height / 2)})">接头 ${proof.joint.width} mm</text>`
    : '';
  const outline = `<rect x="${originX}" y="${originY}" width="${proof.stock.width}" height="${proof.stock.height}" fill="none" stroke="#223" stroke-width="0.3"/>`;
  const caption = `<text x="${originX}" y="${round(originY - 2.5)}" font-size="3.6" fill="#223">${xmlEscape(title)} — 实际尺寸 ${proof.stock.width} × ${proof.stock.height} mm（含接头 ${proof.joint.width} mm）</text>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${round(width)}mm" height="${round(height)}mm" viewBox="0 0 ${round(width)} ${round(height)}">`,
    `  <rect width="100%" height="100%" fill="#fff"/>`,
    `  ${caption}`,
    `  ${outline}`,
    `  ${image}`,
    `  ${jointRect}`,
    `  <g>`,
    `    ${ticks}`,
    `  </g>`,
    `  <g>`,
    `    ${marks}`,
    `  </g>`,
    '</svg>',
  ].join('\n');
}

/**
 * Restore profile + label + placement from a manifest JSON object or string.
 * The analysis is recomputed from the stored inputs; compare it with the
 * stored analysis to prove the round trip.
 */
export function loadManifest(input) {
  const json = typeof input === 'string' ? JSON.parse(input) : input;
  if (!json || typeof json !== 'object') throw new TypeError('manifest must be an object or JSON string');
  if (json.schema !== MANIFEST_SCHEMA) throw new TypeError(`unsupported manifest schema: ${json.schema}`);
  const profile = profileFromJSON(json.profile);
  const label = createLabel(json.label);
  const placement = {
    bottom: json.placement?.bottom,
    startAngle: json.placement?.startAngle ?? 0,
  };
  if (!Number.isFinite(placement.bottom)) throw new TypeError('manifest placement.bottom is required');
  const analysis = placeLabel({
    profile, label, bottom: placement.bottom,
    startAngle: placement.startAngle, tolerances: json.tolerances,
  });
  return { profile, label, placement, analysis, stored: json };
}

/** Structural equality over the numeric/status payload, ignoring reason order. */
export function compareAnalysis(a, b) {
  const differences = [];
  walk(a, b, '');
  return { equal: differences.length === 0, differences };

  function walk(left, right, path) {
    if (typeof left === 'number' && typeof right === 'number') {
      if (Math.abs(left - right) > 1e-6) differences.push({ path, left, right });
      return;
    }
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
        differences.push({ path, left, right });
        return;
      }
      left.forEach((value, index) => walk(value, right[index], `${path}[${index}]`));
      return;
    }
    if (left && right && typeof left === 'object' && typeof right === 'object') {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) walk(left[key], right[key], path ? `${path}.${key}` : key);
      return;
    }
    if (left !== right) differences.push({ path, left, right });
  }
}
