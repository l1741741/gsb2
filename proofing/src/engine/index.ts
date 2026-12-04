// 引擎统一出口（浏览器 main.ts 与 Node 脚本/测试共用）。
export * from './types.js';
export * from './math.js';
export * from './scene.js';
export * from './raycast.js';
export * from './bvh.js';
export * from './composite.js';
export * from './render.js';

/** 默认重合深度容差（世界单位；内置场景以米量级建模，近层间距 0.14）。 */
export const DEFAULT_MERGE_EPS = 1e-4;
/** 默认透明层工作上限（预算告警线；渲染本身永不丢层）。 */
export const DEFAULT_CAP = 8;
/** 固定镜头对照输出分辨率。 */
export const FIXED_COMPARISON_WIDTH = 1280;
export const FIXED_COMPARISON_HEIGHT = 720;
