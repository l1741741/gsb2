// 校正管线：把工程对象 + 源 ImageBuffer 串成完整结果。同构，浏览器与 CLI 共用。
import {
  solveMesh, analyzeMesh, guideCurveStats, evaluateSolution,
  refineWithFoldGuard,
} from './solve.js';
import {
  buildCoverage, renderWarp, maskToImage, largestUsableRect,
} from './warp.js';
import { validateGuides, frameCropRect } from './guides.js';
import { DEFAULT_SETTINGS, CROP_MODES, meshFromJSON } from './project.js';

function effectiveSettings(project) {
  return { ...DEFAULT_SETTINGS, ...(project.settings ?? {}) };
}

function foldedCellArray(analysis, cols, rows) {
  const folded = new Uint8Array(cols * rows);
  for (const cell of analysis.cells) {
    if (cell.folded) folded[cell.j * cols + cell.i] = 1;
  }
  return folded;
}

/**
 * 求解网格并生成全部诊断。若 project.mesh 存在且 opts.reuseMesh !== false，
 * 直接复用已保存网格（同一参数文件精确复现）。
 */
export function runSolve(project, source, options = {}) {
  const settings = effectiveSettings(project);
  const validation = validateGuides(project.guides, {
    width: source.width,
    height: source.height,
  });

  let mesh;
  let solverInfo = null;
  let guardInfo = null;

  if (options.reuseMesh !== false && project.mesh && Array.isArray(project.mesh.nodes)) {
    mesh = meshFromJSON(project.mesh);
    solverInfo = { reused: true };
  } else {
    const solved = solveMesh(project.guides, source.width, source.height, settings);
    mesh = solved.mesh;
    solverInfo = { ...solved.solver, reused: false };
  }

  let analysis = analyzeMesh(mesh);
  let guideStats = guideCurveStats(project.guides, mesh, settings.guideSamples);
  let conflict = evaluateSolution({
    guides: project.guides,
    imageWidth: source.width,
    imageHeight: source.height,
    analysis,
    guideStats,
    validation,
  });

  // 解仍存在折叠单元时，启用面积屏障精修再评估一次。
  if (settings.foldGuard && analysis.foldCount > 0 && !solverInfo.reused) {
    const refined = refineWithFoldGuard(mesh, project.guides, source.width, source.height, settings);
    mesh = refined.mesh;
    guardInfo = refined.stats;
    analysis = refined.analysis;
    guideStats = guideCurveStats(project.guides, mesh, settings.guideSamples);
    conflict = evaluateSolution({
      guides: project.guides,
      imageWidth: source.width,
      imageHeight: source.height,
      analysis,
      guideStats,
      validation,
    });
  }

  const diagnostics = {
    schema: 'warp-diagnostics/1',
    solver: solverInfo,
    guard: guardInfo,
    mesh: {
      cols: mesh.cols,
      rows: mesh.rows,
      vertexCount: (mesh.cols + 1) * (mesh.rows + 1),
      foldCount: analysis.foldCount,
      minArea2: Number(analysis.minArea2.toFixed(2)),
      medianArea2: Number(analysis.medianArea2.toFixed(2)),
      minJacobian: Number(analysis.minJacobian.toFixed(4)),
      positive: analysis.positive,
    },
    guides: guideStats.map((g) => ({
      id: g.id,
      orientation: g.orientation,
      rms: Number(g.rms.toFixed(3)),
      max: Number(g.max.toFixed(3)),
    })),
    validation,
    conflict,
  };

  return { mesh, diagnostics, analysis };
}

/** 把 analyzeMesh 的结果转成单元折叠标记数组。 */
export function foldedCellsFromAnalysis(analysis, cols, rows) {
  return foldedCellArray(analysis, cols, rows);
}

/**
 * 按 project.crop 渲染最终校正图与掩膜。
 * options.foldedCells 为 Uint8Array(cols*rows)；不传则重新分析网格。
 * 返回 { result, maskImage, coverage, cropInfo, fullResult }。
 */
export function runRender(project, source, mesh, options = {}) {
  const settings = effectiveSettings(project);
  const coverage = buildCoverage(project.guides);
  const cellFolded = options.foldedCells
    ?? foldedCellArray(analyzeMesh(mesh), mesh.cols, mesh.rows);

  const outputWidth = project.output?.width || source.width;
  const outputHeight = project.output?.height || source.height;

  const renderOptions = (extra = {}) => ({
    width: outputWidth,
    height: outputHeight,
    coverage,
    trustRadius: settings.trustRadius,
    trustBand: settings.trustBand,
    cellFolded,
    ...extra,
  });

  const fullResult = renderWarp(source, mesh, renderOptions());
  let result = fullResult;
  let cropInfo = { mode: project.crop ?? CROP_MODES.none, cropRect: null, rect: null };

  if (project.crop === CROP_MODES.frame) {
    const rect = frameCropRect(project.guides, settings.cropMargin ?? 0);
    const cw = Math.max(2, Math.round(outputWidth * (rect.u1 - rect.u0)));
    const ch = Math.max(2, Math.round(outputHeight * (rect.v1 - rect.v0)));
    result = renderWarp(source, mesh, renderOptions({
      width: cw,
      height: ch,
      cropRect: rect,
    }));
    cropInfo = { mode: 'frame', cropRect: rect, width: cw, height: ch };
  } else if (project.crop === CROP_MODES.valid) {
    const rect = largestUsableRect(fullResult.mask, outputWidth, outputHeight, (level) => level > 0);
    if (rect) {
      const cropRect = {
        u0: rect.x / outputWidth,
        u1: (rect.x + rect.w) / outputWidth,
        v0: rect.y / outputHeight,
        v1: (rect.y + rect.h) / outputHeight,
      };
      result = renderWarp(source, mesh, renderOptions({
        width: rect.w,
        height: rect.h,
        cropRect,
      }));
      cropInfo = { mode: 'valid', cropRect, rect, width: rect.w, height: rect.h };
    } else {
      cropInfo = { mode: 'valid', cropRect: null, rect: null, warning: '未找到可用矩形，保留完整画布' };
    }
  }

  const maskImage = maskToImage(result.mask, result.width, result.height);
  return {
    result,
    maskImage,
    coverage,
    cropInfo,
    fullResult,
  };
}

/** 一步完成求解 + 渲染（UI 与 CLI 常用）。 */
export function runPipeline(project, source, options = {}) {
  const solved = runSolve(project, source, options);
  const foldedCells = foldedCellsFromAnalysis(solved.analysis, solved.mesh.cols, solved.mesh.rows);
  const rendered = runRender(project, source, solved.mesh, { foldedCells });
  const coverageStats = rendered.result.stats;
  solved.diagnostics.coverage = {
    width: rendered.result.width,
    height: rendered.result.height,
    trustedRatio: Number(coverageStats.trustedRatio.toFixed(4)),
    interpolatedRatio: Number(coverageStats.interpolatedRatio.toFixed(4)),
    invalidRatio: Number(coverageStats.invalidRatio.toFixed(4)),
    invalidSource: coverageStats.invalidSource,
    invalidFold: coverageStats.invalidFold,
  };
  solved.diagnostics.crop = rendered.cropInfo;
  return {
    mesh: solved.mesh,
    diagnostics: solved.diagnostics,
    conflict: solved.diagnostics.conflict,
    result: rendered.result,
    maskImage: rendered.maskImage,
    cropInfo: rendered.cropInfo,
    fullResult: rendered.fullResult,
  };
}
