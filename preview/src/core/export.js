// 姿态导出：把某方案在指定时刻的机位结果序列化为可下载/可打印的 JSON。
// 时间越界时抛出 PoseOutOfRangeError（含清楚的中文消息与有效范围），
// 由 UI 面板或 CLI 捕获并展示；开启 wrap 时按循环周期取模。

import { findModel } from './model.js';
import { SchemaError } from './schema.js';

export function exportPoseAt(models, planId, time, options = {}) {
  const model = findModel(models, planId);
  if (!model) throw new SchemaError('没有可导出的方案');
  return model.evaluate(time, { wrap: !!options.wrap });
}

export function poseToJsonText(pose) {
  return JSON.stringify(pose, null, 2);
}

// 供 CLI 使用的统一入口：输入已解析的项目模型数组。
export function exportPoseForProject(models, { plan, time, wrap = false }) {
  const model = findModel(models, plan);
  if (!model) {
    throw new SchemaError(`找不到方案 id="${plan}"，可用方案：${models.map((m) => m.plan.id).join(', ')}`);
  }
  return model.evaluate(time, { wrap });
}
