// 把归一化后的方案 JSON 装配成可查询的 PlanModel：
// track + schedule + gaze + orientation，并提供纯函数 evaluate(t)。
// 同一 t 无论来自播放、拖动、暂停继续还是 CLI 导出，结果完全一致。

import { buildTrack } from './track.js';
import { buildSchedule, locate, resolveQueryTime, PoseOutOfRangeError } from './schedule.js';
import { buildGazeTrack, buildOrientationTrack, interpolateFrame } from './orientation.js';
import {
  V,
  basisToQuat,
  basisToEulerDeg,
  roundVec,
} from './vec3.js';
import { SchemaError } from './schema.js';

export { PoseOutOfRangeError };

export function buildPlanModel(plan, projectUp) {
  const planWithMode = { ...plan, path: { ...plan.path, timingMode: plan.timingMode } };
  const track = buildTrack(planWithMode.path);

  let schedule;
  try {
    schedule = buildSchedule({ track, pauses: plan.pauses, duration: plan.duration });
  } catch (err) {
    if (err.name === 'ScheduleError') throw new SchemaError(err.message, `plans[${plan.id}]`);
    throw err;
  }

  const targetsById = new Map(plan.targets.map((t) => [t.id, t]));
  let gaze = null;
  try {
    gaze = buildGazeTrack(plan.gaze, { targetsById, track, schedule });
  } catch (err) {
    if (err.name === 'OrientationError') throw new SchemaError(err.message, `plans[${plan.id}].gaze`);
    throw err;
  }

  const orientation = buildOrientationTrack({ track, schedule, gaze, plan: { ...plan, up: plan.up ?? projectUp } });

  const warnings = buildModelWarnings(plan, track, schedule, orientation);

  const model = {
    plan,
    track,
    schedule,
    gaze,
    orientation,
    warnings,
    evaluate(t, options = {}) {
      return evaluatePose(model, t, options);
    },
    spatialSpeedAt(t) {
      return spatialSpeedAt(model, t);
    },
  };
  return model;
}

export function buildProjectModels(project) {
  return project.plans.map((plan) => buildPlanModel(plan, project.up));
}

function buildModelWarnings(plan, track, schedule, orientation) {
  const warnings = [];
  if (plan.loop.wrap === 'join' && !track.closed) {
    warnings.push('循环方式为「接合」但路径未闭合，循环点位置不连续。');
  }
  if (plan.loop.wrap === 'join' && track.closed) {
    if (orientation.seam.positionDistance > 1e-3) {
      warnings.push(`接合循环首尾位置相距 ${orientation.seam.positionDistance.toFixed(3)}（应重合）。`);
    }
    if (orientation.seam.angleDeg > 8) {
      warnings.push(
        `接合循环首尾朝向相差 ${orientation.seam.angleDeg.toFixed(1)}°，循环瞬间可能有可见跳变；可让首尾凝视同一关注点。`,
      );
    }
  }
  for (const iv of orientation.intervals) {
    const reasons = iv.reasons.map(reasonText).join('、');
    warnings.push(
      `不可靠区段 ${iv.t0.toFixed(2)}s–${iv.t1.toFixed(2)}s（弧长/参数坐标附近）：${reasons}；已用连续框架保持朝向，未做翻转。`,
    );
  }
  if (plan.timingMode === 'control') {
    const speeds = speedProfileStats(track, schedule);
    if (speeds.max > 0 && speeds.min > 0 && speeds.max / speeds.min > 1.5) {
      warnings.push(
        `控制点计时下实际速度差异明显（最慢 ${speeds.min.toFixed(2)} / 最快 ${speeds.max.toFixed(2)} 单位·s⁻¹，比值 ${(speeds.max / speeds.min).toFixed(2)}）；弧长模式可消除该问题。`,
      );
    }
  }
  return warnings;
}

function reasonText(r) {
  if (r === 'coincident') return '机位与关注点重合（方向无定义，已保持上一朝向）';
  if (r === 'up-parallel') return '视线接近上方向（常规 lookAt 会翻转，已用连续框架规避并标注）';
  return r;
}

function speedProfileStats(track, schedule) {
  let min = Infinity;
  let max = 0;
  for (let i = 0; i <= 200; i++) {
    const t = (schedule.duration * i) / 200;
    const v = spatialSpeedRaw(track, schedule, t);
    if (v > 1e-9) min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return { min: min === Infinity ? 0 : min, max };
}

function spatialSpeedRaw(track, schedule, t) {
  const loc = locate(schedule, t);
  if (loc.phase === 'hold') return 0;
  const X = schedule.coordLength;
  const delta = track.timingMode === 'control' ? 0.005 : Math.max(0.02, track.length * 1e-4);
  let dsDx;
  if (loc.x - delta < 0) {
    const a = track.pointAtX(loc.x, track.timingMode);
    const b = track.pointAtX(Math.min(X, loc.x + delta), track.timingMode);
    dsDx = V.dist(a, b) / Math.max(1e-9, Math.min(X, loc.x + delta) - loc.x);
  } else if (loc.x + delta > X) {
    const a = track.pointAtX(Math.max(0, loc.x - delta), track.timingMode);
    const b = track.pointAtX(loc.x, track.timingMode);
    dsDx = V.dist(a, b) / Math.max(1e-9, loc.x - Math.max(0, loc.x - delta));
  } else {
    const a = track.pointAtX(loc.x - delta, track.timingMode);
    const b = track.pointAtX(loc.x + delta, track.timingMode);
    dsDx = V.dist(a, b) / (2 * delta);
  }
  const dxdt = loc.interval ? (loc.interval.x1 - loc.interval.x0) / (loc.interval.t1 - loc.interval.t0) : schedule.speedX;
  return dsDx * dxdt;
}

export function spatialSpeedAt(model, t) {
  return spatialSpeedRaw(model.track, model.schedule, t);
}

// 核心查询：给定 t（秒）返回完整机位姿态。纯函数，无累积状态。
export function evaluatePose(model, t, { wrap = false } = {}) {
  const { schedule, track, gaze, orientation, plan } = model;
  const resolved = resolveQueryTime(schedule, t, { wrap });
  const time = resolved.time;

  const loc = locate(schedule, time);
  const position = track.pointAtX(loc.x, track.timingMode);
  const target = gaze ? gaze.eval(time) : null;
  const frame = interpolateFrame(orientation, time);

  const quat = basisToQuat(frame);
  const euler = basisToEulerDeg(frame, orientation.upRef);

  const reasons = [];
  let targetDistance = null;
  if (target) {
    targetDistance = V.dist(position, target);
    if (targetDistance < orientation.thresholds.coincideDistance) reasons.push('coincident');
  }
  const upAlign = Math.abs(V.dot(frame.f, orientation.upRef));
  if (upAlign > orientation.thresholds.upCos) reasons.push('up-parallel');

  const inInterval = orientation.intervals.find(
    (iv) => time >= iv.t0 - 1e-9 && time <= iv.t1 + 1e-9,
  ) ?? null;

  const pose = {
    schema: 'camera-pose/v1',
    planId: plan.id,
    planName: plan.name,
    time: round6(time),
    requestedTime: typeof t === 'number' ? t : null,
    wrapped: resolved.wrapped,
    timeline: {
      duration: schedule.duration,
      phase: loc.phase,
      pauseId: loc.pause?.id ?? null,
      pauseLabel: loc.pause?.label ?? null,
      arcCoordinate: round6(loc.x),
      coordinateMode: track.timingMode,
      progress: +(loc.x / schedule.coordLength).toFixed(6),
      speedUnitsPerSecond: +spatialSpeedAt(model, time).toFixed(6),
    },
    position: roundVec(position, 6),
    target: target ? roundVec(target, 6) : null,
    orientation: {
      forward: roundVec(frame.f, 6),
      right: roundVec(frame.r, 6),
      up: roundVec(frame.u, 6),
      quaternion: quat.map((q) => +q.toFixed(8)),
      eulerDeg: euler,
      convention: 'local +X right, +Y up, -Z forward; euler degrees from basis (pitch+ looks up, yaw 0 looks -Z, roll about view); quaternion is authoritative near degeneracy',
    },
    camera: {
      fovDeg: plan.camera.fov,
      near: plan.camera.near,
      far: plan.camera.far,
      aspect: plan.camera.aspect,
      up: roundVec(plan.up, 6),
    },
    reliability: {
      reliable: reasons.length === 0,
      reasons,
      reasonText: reasons.map(reasonText),
      targetDistance: targetDistance === null ? null : +targetDistance.toFixed(6),
      upAlignment: +upAlign.toFixed(6),
      thresholds: orientation.thresholds,
      inUnreliableInterval: inInterval ? { t0: inInterval.t0, t1: inInterval.t1, reasons: inInterval.reasons } : null,
    },
  };
  return pose;
}

function round6(x) {
  return Math.round(x * 1e6) / 1e6;
}

export function findModel(models, planId) {
  if (!Array.isArray(models) || models.length === 0) return null;
  return models.find((m) => m.plan.id === planId) ?? models[0];
}
