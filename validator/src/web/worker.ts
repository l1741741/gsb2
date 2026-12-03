/**
 * 浏览器校验 Worker：把（可能耗时约 1s 的）时空搜索移出主线程，
 * 滑块拖动时页面仍可响应。消息协议见 main.ts。
 */

import { validateLevel } from '../validate.js';
import type { LevelFile, ValidationReport } from '../types.js';

interface ValidateRequest {
  id: number;
  level: LevelFile;
}

interface WorkerScope {
  onmessage: ((ev: MessageEvent<ValidateRequest>) => void) | null;
  postMessage(message: unknown): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (ev: MessageEvent<ValidateRequest>): void => {
  const { id, level } = ev.data;
  try {
    const report: ValidationReport = validateLevel(level);
    scope.postMessage({ id, ok: true, report });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
