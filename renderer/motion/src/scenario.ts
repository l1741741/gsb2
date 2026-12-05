/**
 * 自带样张清单与默认校样配置。
 * 浏览器端通过 fetch 读取 samples/ 下的文本片段；Node 测试从磁盘读取同一批文件，
 * 两边共用这里的参数，保证“自带样张”在 UI 与自动化测试中是同一个场景。
 */

import { buildClipModel, type ClipModel } from './clip.ts';
import { createScenarioConfig, MotionSession, type ScenarioConfig } from './session.ts';
import { parseClipText } from './format.ts';
import type { BlendCurve, FootId } from './math.ts';

export interface SampleClipManifestEntry {
  /** 相对于 motion/samples/ 目录的文件名。 */
  file: string;
  /** 片段 name 字段（也是模型 Map 的键）。 */
  name: string;
  role: 'source' | 'target';
  description: string;
}

export const SAMPLE_CLIPS: readonly SampleClipManifestEntry[] = [
  {
    file: 'run_straight.clip.txt',
    name: 'run_straight',
    role: 'source',
    description: '直跑：周期 1.0s、采样 0.05s；左脚着地区间 [0.80,1.25] 跨循环边界；含两段双脚腾空。',
  },
  {
    file: 'turn_seam.clip.txt',
    name: 'turn_seam',
    role: 'target',
    description: '转弯样张：周期 0.8s、采样 0.08s；朝向 179° → -179° 沿短方向跨过 ±180；含与源锚点冲突的目标落点。',
  },
  {
    file: 'turn_right.clip.txt',
    name: 'turn_right',
    role: 'target',
    description: '缓右转：周期 0.9s、采样 0.10s；朝向连续转到 -95°，无 ±180 接缝，用于切换目标动作对照。',
  },
];

export interface DefaultScenarioParams {
  sourceName: string;
  targetName: string;
  sourcePhase: number;
  targetPhase: number;
  duration: number;
  lead: number;
  tail: number;
  curve: BlendCurve;
  lockFoot: FootId | 'auto';
  conflictGapTolerance: number;
}

/** 默认样张参数：一次切换同时展示接缝朝向、跨环单脚着地与双脚约束冲突。 */
export const DEFAULT_SCENARIO_PARAMS: DefaultScenarioParams = {
  sourceName: 'run_straight',
  targetName: 'turn_seam',
  sourcePhase: 0.9,
  targetPhase: 0,
  duration: 0.8,
  lead: 0.5,
  tail: 1.0,
  curve: 'smoothstep',
  lockFoot: 'auto',
  conflictGapTolerance: 0.03,
};

/** 从文本内容构建片段模型 Map（键为片段 name）。 */
export function buildClipModelsFromText(texts: Array<{ name?: string; text: string; fallbackName?: string }>): Map<string, ClipModel> {
  const map = new Map<string, ClipModel>();
  for (const entry of texts) {
    const clip = parseClipText(entry.text, entry.fallbackName ?? entry.name ?? 'clip');
    map.set(clip.name, buildClipModel(clip));
  }
  return map;
}

export function buildSessionFromModels(
  models: Map<string, ClipModel>,
  params: DefaultScenarioParams = DEFAULT_SCENARIO_PARAMS,
): MotionSession {
  const source = models.get(params.sourceName);
  const target = models.get(params.targetName);
  if (!source) throw new Error(`样张缺少源片段: ${params.sourceName}`);
  if (!target) throw new Error(`样张缺少目标片段: ${params.targetName}`);
  const config: ScenarioConfig = createScenarioConfig(source, target, {
    sourcePhase: params.sourcePhase,
    targetPhase: params.targetPhase,
    duration: params.duration,
    lead: params.lead,
    tail: params.tail,
    curve: params.curve,
    lockFoot: params.lockFoot,
    conflictGapTolerance: params.conflictGapTolerance,
  });
  return new MotionSession(config);
}
