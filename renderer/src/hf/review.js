// Review bundle construction: renders the synchronized comparison set and
// packages it as in-memory files (PNG bytes + params.json + a standalone
// comparison.html). The browser app zips/downloads these; the Node
// verification script writes them straight to disk.

import { encodeGray8PNG, encodeRGBAPNG } from './png.js';
import { computeShadowMap, shadowMaskGray8, lightVector } from './shadow.js';
import { renderFrame } from './raster.js';
import { downsampleField, countClasses, validateParams } from './field.js';
import { niceScaleBar } from './camera.js';

export function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Downsample very large inputs once; shadow and both views share it. */
export function prepareWorkingField(field, maxSide = 1024) {
  return downsampleField(field, maxSide);
}

function paramsTableRows(params, meta) {
  const rows = [
    ['数据名称', meta.fieldName],
    ['源分辨率', `${meta.sourceNx} × ${meta.sourceNy} px`],
    ['工作分辨率', `${meta.workNx} × ${meta.workNy} px`],
    ['实物宽 × 高', `${params.physicalWidthMm} × ${params.physicalHeightMm} mm`],
    ['高度满量程', `${params.spanMm} mm（raw 0–65535）`],
    ['参考零点', `raw 归一化 ${params.zeroNorm}（z = 0）`],
    ['高度比例', `× ${params.heightScale}`],
    ['无数据值', params.nodataEnabled ? `raw ${params.nodataRaw}` : '未启用'],
    ['灯光方位角', `${params.lightAzDeg}°（0° = 图像右侧，90° = 图像上方）`],
    ['灯光入射角', `${params.lightElDeg}°（相对板面）`],
    ['环境光', String(params.ambient)],
    ['相机方位角', `${params.camAzDeg}°`],
    ['相机仰角', `${params.camElDeg}°（90° = 正面）`],
    ['相机缩放', `× ${params.zoom}`],
    ['横向比例尺', `ppm = ${meta.ppm.toFixed(3)} px/mm，标尺 ${meta.scaleBar.label}（${meta.scaleBar.mm} mm）`],
    ['材质', params.material],
  ];
  return rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('\n');
}

/**
 * Build the full review set.
 * @returns {{files: Array<{name:string, bytes:Uint8Array, mime:string}>, html:string, frames:object, paramsJson:object}}
 */
export async function buildReviewBundle(field, rawParams, options = {}) {
  const params = validateParams(rawParams);
  const width = options.width ?? 1600;
  const height = options.height ?? 1000;
  const generatedAt = options.generatedAt ?? new Date(0).toISOString();
  const work = prepareWorkingField(field, options.maxSide ?? 1024);

  // One object-space shadow map for the light/height mapping; every view shares it.
  const shadow = computeShadowMap(work, params);

  const main = renderFrame(work, params, { width, height, shadow });
  const frontParams = { ...params, camAzDeg: 0, camElDeg: 90, zoom: params.zoom };
  const front = renderFrame(work, frontParams, { width, height, shadow });

  const objectMask = shadowMaskGray8(shadow);
  const classes = countClasses(work, params);
  const scaleBar = niceScaleBar(main.camera.ppm, Math.round(width * 0.09));
  const light = lightVector(params);

  const shadePngRaw = await encodeRGBAPNG(width, height, main.shade.data);
  const maskPng = await encodeGray8PNG(width, height, main.maskGray);
  const frontShadePngRaw = await encodeRGBAPNG(width, height, front.shade.data);
  const frontMaskPng = await encodeGray8PNG(width, height, front.maskGray);
  const categoryPng = await encodeRGBAPNG(width, height, main.category.data);
  const objectMaskPng = await encodeGray8PNG(work.nx, work.ny, objectMask);

  // Optional browser-side annotation hook (scale bar / edge frame baked into
  // the shade images and the embedded comparison page). Node verification
  // omits it and gets clean scientific renders.
  let shadePng = shadePngRaw;
  let frontShadePng = frontShadePngRaw;
  if (typeof options.annotate === 'function') {
    shadePng = await options.annotate({ kind: 'main', frame: main, field: work, params });
    frontShadePng = await options.annotate({
      kind: 'front', frame: front, field: work,
      params: frontParams,
    });
  }

  const paramsJson = {
    title: `浅浮雕展签对照 — ${field.name}`,
    generatedAt,
    convention: {
      coordinateSystem: 'X right along columns, Y toward image top, Z relief up; all lengths mm',
      heightMapping: 'z_mm = (raw/65535 - zeroNorm) * spanMm * heightScale',
      shadowSpace: 'object/world coordinates; independent of camera',
      maskConvention: 'grayscale PNG: 255 = cast shadow, 0 = lit/background',
      nodataConvention: `raw === ${params.nodataRaw} (or transparent alpha=0)`,
    },
    source: {
      name: field.name,
      source: field.source,
      sourceNx: field.nx,
      sourceNy: field.ny,
      workNx: work.nx,
      workNy: work.ny,
      downsampled: work.nx !== field.nx || work.ny !== field.ny,
    },
    physical: {
      widthMm: params.physicalWidthMm,
      heightMm: params.physicalHeightMm,
    },
    height: {
      spanMm: params.spanMm,
      zeroNorm: params.zeroNorm,
      heightScale: params.heightScale,
      zMinMm: round3(main.zMin),
      zMaxMm: round3(main.zMax),
      zBaseMm: round3(main.zBase),
    },
    light: {
      azDeg: params.lightAzDeg,
      elevationDeg: params.lightElDeg,
      vectorTowardLight: { x: round4(light.Lx), y: round4(light.Ly), z: round4(light.Lz) },
      ambient: params.ambient,
      shadowStrength: params.shadowStrength,
      shadowsEnabled: params.shadowsEnabled,
    },
    camera: {
      azDeg: params.camAzDeg,
      elevationDeg: params.camElDeg,
      zoom: params.zoom,
      viewportWidth: width,
      viewportHeight: height,
      pixelsPerMm: round4(main.camera.ppm),
      scaleBar: { mm: scaleBar.mm, pixels: round2(scaleBar.px), label: scaleBar.label },
    },
    classification: classes,
    shadowStats: shadow.stats,
    renderStats: {
      triangles: main.stats.triangles,
      fragments: main.stats.fragments,
      renderMs: main.stats.renderMs,
    },
    files: [
      'shade.png — 当前相机视角的明暗渲染（含投射阴影与负高度配色）',
      'shadow-mask.png — 同一视角的阴影遮罩（255=阴影）',
      'front-shade.png — 正面（正交俯视）明暗',
      'front-shadow-mask.png — 正面视角阴影遮罩（展签文字阴影对照）',
      'category.png — 当前视角分类诊断（正常/负高度/无数据/边缘）',
      'shadow-object.png — 对象空间阴影遮罩（网格原始分辨率，不随相机旋转）',
      'params.json — 本文件',
      'comparison.html — 自包含对照页（图片已内嵌，可独立打开）',
    ],
  };

  const meta = {
    fieldName: field.name,
    sourceNx: field.nx, sourceNy: field.ny,
    workNx: work.nx, workNy: work.ny,
    ppm: main.camera.ppm,
    scaleBar,
  };

  const cards = [
    { title: '正面 · 明暗', caption: '正交俯视（相机仰角 90°），灯光方向与工作台一致；可直接看作展签正面。', bytes: frontShadePng },
    { title: '正面 · 阴影遮罩', caption: '同一正面视角下的投射阴影：白色为阴影区，方向只由灯光决定。', bytes: frontMaskPng },
    { title: '指定视角 · 明暗', caption: `相机方位 ${params.camAzDeg}° / 仰角 ${params.camElDeg}° 的立体对照。`, bytes: shadePng },
    { title: '指定视角 · 阴影遮罩', caption: '与左图同一相机、同一视口的阴影遮罩。', bytes: maskPng },
    { title: '分类诊断', caption: '灰=正常表面，蓝=负高度（低于参考面），品红=无数据，琥珀=图像边缘。', bytes: categoryPng },
    { title: '对象空间阴影', caption: '网格坐标下的阴影图（原始分辨率）；旋转相机不会改变它。', bytes: objectMaskPng },
  ];

  const html = buildComparisonHtml({
    title: `浅浮雕展签对照 · ${field.name}`,
    generatedAt: paramsJson.generatedAt,
    paramRows: paramsTableRows(params, meta),
    cards,
  });

  const files = [
    { name: 'shade.png', bytes: shadePng, mime: 'image/png' },
    { name: 'shadow-mask.png', bytes: maskPng, mime: 'image/png' },
    { name: 'front-shade.png', bytes: frontShadePng, mime: 'image/png' },
    { name: 'front-shadow-mask.png', bytes: frontMaskPng, mime: 'image/png' },
    { name: 'category.png', bytes: categoryPng, mime: 'image/png' },
    { name: 'shadow-object.png', bytes: objectMaskPng, mime: 'image/png' },
    { name: 'params.json', bytes: new TextEncoder().encode(JSON.stringify(paramsJson, null, 2)), mime: 'application/json' },
    { name: 'comparison.html', bytes: new TextEncoder().encode(html), mime: 'text/html' },
  ];

  return { files, html, paramsJson, frames: { main, front, work, shadow } };
}

function round2(v) { return Math.round(v * 100) / 100; }
function round3(v) { return Math.round(v * 1000) / 1000; }
function round4(v) { return Math.round(v * 10000) / 10000; }

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Self-contained comparison page with all images embedded as base64. */
export function buildComparisonHtml({ title, generatedAt, paramRows, cards }) {
  const cardHtml = cards.map((card) => {
    const b64 = bytesToBase64(card.bytes);
    return `
    <figure class="card">
      <figcaption><strong>${escapeHtml(card.title)}</strong><span>${escapeHtml(card.caption)}</span></figcaption>
      <div class="imgwrap"><img alt="${escapeHtml(card.title)}" src="data:image/png;base64,${b64}"></div>
    </figure>`;
  }).join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; font-family: ui-sans-serif, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #eef1f5; color: #1c2733; }
  header { padding: 28px 32px 18px; background: #101a28; color: #eef4fa; }
  header h1 { margin: 0 0 6px; font-size: 22px; font-weight: 650; }
  header .meta { color: #9fb4c8; font-size: 13px; }
  main { max-width: 1280px; margin: 0 auto; padding: 24px 28px 60px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 20px; }
  .card { margin: 0; background: #fff; border: 1px solid #d7dee8; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(16,26,40,.08); }
  .card figcaption { padding: 12px 16px 10px; }
  .card figcaption strong { display: block; font-size: 15px; margin-bottom: 4px; }
  .card figcaption span { display: block; font-size: 12.5px; line-height: 1.55; color: #5a6b7d; }
  .imgwrap { background: #0c131d; line-height: 0; }
  .imgwrap img { width: 100%; height: auto; display: block; image-rendering: auto; }
  section.params { margin-top: 28px; background: #fff; border: 1px solid #d7dee8; border-radius: 12px; padding: 8px 20px 18px; }
  section.params h2 { font-size: 16px; margin: 14px 0 6px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #e6ebf2; vertical-align: top; }
  th { width: 260px; color: #44566a; font-weight: 600; background: #f7f9fc; }
  footer { color: #7c8b9c; font-size: 12px; text-align: center; padding: 18px; }
  @media print { body { background: #fff; } .card { break-inside: avoid; box-shadow: none; } header { background: #fff; color: #000; border-bottom: 2px solid #000; } header .meta { color: #333; } }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(title)}</h1>
  <div class="meta">离线高度场工作台导出 · 生成时间 ${escapeHtml(generatedAt)} · 本页图片已内嵌，可单独打开或打印</div>
</header>
<main>
  <div class="grid">${cardHtml}
  </div>
  <section class="params">
    <h2>对应参数</h2>
    <table>${paramRows}
    </table>
  </section>
</main>
<footer>Height-field Relief Bench · 16-bit height map · object-space shadows · orthographic camera</footer>
</body>
</html>`;
}
