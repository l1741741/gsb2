// Export bundle writer.
//
// One render produces a single-view comparison set for the review panel:
//
//   <name>-shading.png    8-bit grayscale lit relief (shading + shadows)
//   <name>-shadow.png     8-bit grayscale shadow mask, white = occluded
//   <name>-classes.png    RGB classification image (surface/shadow/...)
//   <name>-params.json    every parameter needed to reproduce the render
//
// The Node tool path writes files through an injected writer so no fs import
// leaks into browser code; the demo passes an in-memory downloader instead.

import { encodeGrayPng, encodePng } from './png.js';
import { CLASS_NAMES } from './render.js';
import { classificationToRgb } from './render.js';

export function buildExportRecord(field, result, extra = {}) {
  return {
    schemaVersion: 1,
    generatedAt: extra.generatedAt ?? null,
    source: {
      name: extra.sourceName ?? field.source,
      width: field.width,
      height: field.height,
      signed: field.signed,
      physicalWidthMm: field.physicalWidthMm,
      physicalHeightMm: field.physicalHeightMm,
      amplitudeMm: field.amplitudeMm,
      cellWidthMm: field.cellWidthMm,
      cellHeightMm: field.cellHeightMm,
      stats: field.stats(),
    },
    view: {
      width: result.width,
      height: result.height,
      ...result.params,
      lightDirection: Array.from(result.lightDirection),
    },
    classificationLegend: CLASS_NAMES.map((name, value) => ({
      value,
      name,
    })),
    files: [
      `${extra.baseName ?? 'heightfield'}-shading.png`,
      `${extra.baseName ?? 'heightfield'}-shadow.png`,
      `${extra.baseName ?? 'heightfield'}-classes.png`,
      `${extra.baseName ?? 'heightfield'}-params.json`,
    ],
    notes: extra.notes ?? '',
  };
}

// Renders every exportable buffer for one render result.
export async function buildExportBuffers(field, result, extra = {}) {
  const base = extra.baseName ?? 'heightfield';
  const [shadingPng, shadowPng, classesPng] = await Promise.all([
    encodeGrayPng(result.width, result.height, result.shading),
    encodeGrayPng(result.width, result.height, result.shadowMask),
    encodePng(result.width, result.height, 3, classificationToRgb(result)),
  ]);
  const record = buildExportRecord(field, result, extra);
  const json = new TextEncoder().encode(JSON.stringify(record, null, 2));
  return [
    { name: `${base}-shading.png`, bytes: shadingPng, mime: 'image/png' },
    { name: `${base}-shadow.png`, bytes: shadowPng, mime: 'image/png' },
    { name: `${base}-classes.png`, bytes: classesPng, mime: 'image/png' },
    { name: `${base}-params.json`, bytes: json, mime: 'application/json' },
  ];
}

// Convenience for Node tooling: writes every buffer through an injected
// async (name, bytes) => void writer.
export async function writeExportBundle(writer, field, result, extra = {}) {
  const buffers = await buildExportBuffers(field, result, extra);
  for (const file of buffers) {
    await writer(file.name, file.bytes);
  }
  return buffers.map((file) => file.name);
}
