/**
 * 稳定序列化与输入指纹。Node 与浏览器共用同一份实现，
 * 保证 CLI 报告、Web 报告和过期判定使用同一个哈希。
 */

import { ENGINE_VERSION } from './types.js';

/** 把任意 JSON 兼容值序列化为键序稳定的字符串（对象键排序，数组保序） */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, replacer);
}

function replacer(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v === undefined) continue;
    out[key] = v;
  }
  return out;
}

/** FNV-1a 32 位哈希，返回 8 位十六进制 */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    // Math.imul 保证 32 位乘法
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 计算一份输入的指纹。入参应为“决定校验结果的全部东西”：
 * 规范化后的关卡 JSON（含 UI 拖动产生的覆盖值）与搜索预算。
 * 引擎版本变化也会改变指纹，避免跨版本结果被误认为仍有效。
 */
export function fingerprintInput(level: unknown, search?: unknown): string {
  const payload = stableStringify({ engine: ENGINE_VERSION, level, search: search ?? null });
  return fnv1aHex(payload);
}
