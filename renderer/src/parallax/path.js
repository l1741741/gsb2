// 视点路径检测：按用户设置的弧长步长采样，找第一个出现露空的采样位置。
// 检测与导出复用 composite 的同一套映射；首漏位置的合成/诊断缓冲由
// renderFrame 在完全相同的 view 上生成，保证预览、检测、导出同坐标。

import { buildPathSamples, layerFrameRect } from './geometry.js';
import { analyzeCoverage, renderFrame } from './composite.js';

// 仅跑覆盖分析，返回每个采样点的摘要轨迹。
export function tracePath(project, imageMap, pathOverride = null) {
  const path = pathOverride ?? project.path;
  if (!path) throw new Error('工程中没有 path，且未提供路径');
  const { samples, totalLength } = buildPathSamples(path.points, path.step);
  const trace = [];
  for (const sample of samples) {
    const analysis = analyzeCoverage(project, imageMap, { x: sample.x, y: sample.y });
    trace.push({
      index: sample.index,
      x: sample.x,
      y: sample.y,
      distance: sample.distance,
      segmentIndex: sample.segmentIndex,
      t: sample.t,
      endpoint: sample.endpoint,
      gapCount: analysis.gapCount,
      outsideCount: analysis.outsideCount,
      bottomEmptyCount: analysis.bottomEmptyCount,
      gapBounds: analysis.gapBounds,
    });
  }
  return { path, samples, totalLength, trace };
}

// 找第一个露空采样；始终跑完全程以给出完整 trace（轨迹图/CSV 用），
// 仅在首个露空位置做一次完整合成渲染。found 时附带该位置的合成 + 诊断缓冲。
// onSample?(tracePoint, index, total) 可选进度回调。
export function findFirstGap(project, imageMap, options = {}) {
  const path = options.path ?? project.path;
  if (!path) throw new Error('工程中没有 path，且未提供路径');
  const step = options.step ?? path.step;
  const { samples, totalLength } = buildPathSamples(path.points, step);

  const trace = [];
  let first = null;
  let rendered = null;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    const analysis = analyzeCoverage(project, imageMap, { x: sample.x, y: sample.y });
    const point = {
      index: sample.index,
      x: sample.x,
      y: sample.y,
      distance: sample.distance,
      segmentIndex: sample.segmentIndex,
      t: sample.t,
      endpoint: sample.endpoint,
      gapCount: analysis.gapCount,
      outsideCount: analysis.outsideCount,
      bottomEmptyCount: analysis.bottomEmptyCount,
      gapBounds: analysis.gapBounds,
    };
    trace.push(point);
    if (options.onSample) options.onSample(point, i + 1, samples.length);

    if (!first && analysis.gapCount > 0) {
      first = point;
      const frame = renderFrame(project, imageMap, { x: sample.x, y: sample.y });
      rendered = {
        composite: frame.composite,
        diagnostic: frame.diagnostic,
        analysis: {
          gapCount: frame.gapCount,
          outsideCount: frame.outsideCount,
          bottomEmptyCount: frame.bottomEmptyCount,
          gapBounds: frame.gapBounds,
          view: frame.view,
        },
      };
    }
  }

  if (first) {
    return {
      found: true,
      step,
      totalLength,
      sampleCount: samples.length,
      first,
      render: rendered,
      trace,
    };
  }

  return {
    found: false,
    step,
    totalLength,
    sampleCount: samples.length,
    first: null,
    render: null,
    trace,
  };
}

// 计算路径在给定移动范围/留边下的理论安全边界（仅对底层画布矩形做几何判定，
// 不考虑 alpha 空像素；用于文档里的像素坐标核对）。
// 返回每个 waypoint 相关的底层画布覆盖余量（框四边还剩多少底层像素）。
export function bottomCanvasMargins(project, view) {
  const bottom = project.layers[0];
  const rect = bottomCanvasRectAt(project, view);
  const F = project.frame;
  // 框四边到底层画布映射矩形的余量（正值=底层画布仍覆盖到框外）。
  return {
    left: rect.x - F.x,                                   // 底层左缘相对框左缘
    right: (rect.x + rect.width) - (F.x + F.width),      // 底层右缘超出框右缘
    top: rect.y - F.y,
    bottom: (rect.y + rect.height) - (F.y + F.height),
    rect,
  };
}

export function bottomCanvasRectAt(project, view) {
  return layerFrameRect(project.layers[0], project.frame, view);
}
