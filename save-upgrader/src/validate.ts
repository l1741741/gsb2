import type {
  CheckpointRecord,
  QuestRecord,
  SaveV1,
  SaveV2,
  SaveV3,
} from './types.ts';
import { LATEST_VERSION } from './types.ts';

export class SaveValidationError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(`存档结构校验失败：\n- ${errors.join('\n- ')}`);
    this.name = 'SaveValidationError';
    this.errors = errors;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireNumber(
  obj: Record<string, unknown>,
  key: string,
  errors: string[],
  ctx: string,
  opts: { integer?: boolean; nonNegative?: boolean } = {},
): void {
  const v = obj[key];
  if (typeof v !== 'number' || Number.isNaN(v)) {
    errors.push(`${ctx}.${key} 必须是数字，实际为 ${JSON.stringify(v)}`);
    return;
  }
  if (opts.integer && !Number.isInteger(v)) errors.push(`${ctx}.${key} 必须是整数，实际为 ${v}`);
  if (opts.nonNegative && v < 0) errors.push(`${ctx}.${key} 不能为负数，实际为 ${v}`);
}

function validateQuest(q: unknown, ctx: string, errors: string[]): QuestRecord | null {
  if (!isPlainObject(q)) {
    errors.push(`${ctx} 必须是任务对象`);
    return null;
  }
  requireNumber(q, 'progress', errors, ctx, { integer: true, nonNegative: true });
  requireNumber(q, 'target', errors, ctx, { integer: true, nonNegative: true });
  if (typeof q.state !== 'string') errors.push(`${ctx}.state 必须是字符串（in_progress/ready/claimed）`);
  if (q.rewards !== undefined) {
    if (!Array.isArray(q.rewards)) {
      errors.push(`${ctx}.rewards 必须是数组`);
    } else {
      q.rewards.forEach((r, i) => {
        if (!isPlainObject(r) || r.kind !== 'item' || typeof r.itemId !== 'string') {
          errors.push(`${ctx}.rewards[${i}] 必须是 { kind:'item', itemId:string, amount:number }`);
        } else {
          requireNumber(r, 'amount', errors, `${ctx}.rewards[${i}]`, { integer: true, nonNegative: true });
        }
      });
    }
  }
  return q as unknown as QuestRecord;
}

function validateCheckpoint(c: unknown, i: number, errors: string[]): CheckpointRecord | null {
  const ctx = `checkpoints[${i}]`;
  if (!isPlainObject(c)) {
    errors.push(`${ctx} 必须是检查点对象`);
    return null;
  }
  if (typeof c.id !== 'string' || c.id.length === 0) errors.push(`${ctx}.id 必须是非空字符串`);
  if (typeof c.questId !== 'string' || c.questId.length === 0) errors.push(`${ctx}.questId 必须是非空字符串`);
  if (c.progress !== undefined) requireNumber(c, 'progress', errors, ctx, { integer: true, nonNegative: true });
  return c as unknown as CheckpointRecord;
}

function validateQuestsAndCheckpoints(raw: Record<string, unknown>, errors: string[]): void {
  if (!isPlainObject(raw.player)) errors.push('player 必须是对象');
  if (!isPlainObject(raw.quests)) {
    errors.push('quests 必须是任务编号到任务对象的映射');
  } else {
    for (const [qid, q] of Object.entries(raw.quests)) validateQuest(q, `quests.${qid}`, errors);
  }
  if (!Array.isArray(raw.checkpoints)) {
    errors.push('checkpoints 必须是数组');
  } else {
    raw.checkpoints.forEach((c, i) => validateCheckpoint(c, i, errors));
  }
}

function validateStackInventory(inv: unknown, errors: string[], ctx: string): void {
  if (!isPlainObject(inv)) {
    errors.push(`${ctx} 必须是 { capacity:number, stacks:Stack[] } 对象`);
    return;
  }
  requireNumber(inv, 'capacity', errors, ctx, { integer: true, nonNegative: true });
  if (!Array.isArray(inv.stacks)) {
    errors.push(`${ctx}.stacks 必须是数组`);
  } else {
    inv.stacks.forEach((s, i) => {
      if (!isPlainObject(s) || typeof s.id !== 'string') {
        errors.push(`${ctx}.stacks[${i}] 必须是 { id:string, count:number }`);
      } else {
        requireNumber(s, 'count', errors, `${ctx}.stacks[${i}]`, { integer: true, nonNegative: true });
      }
    });
  }
}

function validatePendingClaims(p: unknown, errors: string[]): void {
  if (!Array.isArray(p)) {
    errors.push('pendingClaims 必须是数组');
    return;
  }
  p.forEach((c, i) => {
    if (!isPlainObject(c) || typeof c.id !== 'string' || typeof c.itemId !== 'string') {
      errors.push(`pendingClaims[${i}] 必须包含字符串 id 与 itemId`);
    } else {
      requireNumber(c, 'count', errors, `pendingClaims[${i}]`, { integer: true, nonNegative: true });
    }
  });
}

/** 识别存档版本；无法识别返回 null（由调用方产出 invalid 报告）。 */
export function detectVersion(raw: unknown): number | null {
  if (!isPlainObject(raw)) return null;
  const v = raw.formatVersion;
  if (v === 1 || v === 2 || v === LATEST_VERSION) return v;
  return null;
}

export function validateV1(raw: unknown): SaveV1 {
  const errors: string[] = [];
  if (!isPlainObject(raw)) throw new SaveValidationError(['存档根节点必须是 JSON 对象']);
  if (raw.formatVersion !== 1) errors.push(`formatVersion 必须为 1，实际为 ${JSON.stringify(raw.formatVersion)}`);
  validateQuestsAndCheckpoints(raw, errors);
  if (!isPlainObject(raw.inventory)) {
    errors.push('inventory 必须是 { 道具编号: 数量 } 的扁平对象');
  } else {
    for (const [id, count] of Object.entries(raw.inventory)) {
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
        errors.push(`inventory.${id} 数量必须是非负整数，实际为 ${JSON.stringify(count)}`);
      }
    }
  }
  if (raw.pendingRewards !== undefined) {
    if (!Array.isArray(raw.pendingRewards)) errors.push('pendingRewards 必须是数组');
    else
      raw.pendingRewards.forEach((p, i) => {
        if (!isPlainObject(p) || typeof p.itemId !== 'string') {
          errors.push(`pendingRewards[${i}] 必须包含字符串 itemId`);
        } else {
          requireNumber(p, 'amount', errors, `pendingRewards[${i}]`, { integer: true, nonNegative: true });
        }
      });
  }
  if (errors.length > 0) throw new SaveValidationError(errors);
  return raw as unknown as SaveV1;
}

/** v2 与 v3 共用堆栈背包结构，仅版本号不同。 */
function validateStackedVersion(raw: unknown, expectedVersion: 2 | 3): SaveV2 | SaveV3 {
  const errors: string[] = [];
  if (!isPlainObject(raw)) throw new SaveValidationError(['存档根节点必须是 JSON 对象']);
  if (raw.formatVersion !== expectedVersion) {
    errors.push(`formatVersion 必须为 ${expectedVersion}，实际为 ${JSON.stringify(raw.formatVersion)}`);
  }
  validateQuestsAndCheckpoints(raw, errors);
  validateStackInventory(raw.inventory, errors, 'inventory');
  validatePendingClaims(raw.pendingClaims, errors);
  if (errors.length > 0) throw new SaveValidationError(errors);
  return raw as unknown as SaveV2;
}

export function validateV2(raw: unknown): SaveV2 {
  return validateStackedVersion(raw, 2) as SaveV2;
}

export function validateV3(raw: unknown): SaveV3 {
  return validateStackedVersion(raw, LATEST_VERSION) as SaveV3;
}

export function validateForVersion(raw: unknown, version: number): SaveV1 | SaveV2 | SaveV3 {
  if (version === 1) return validateV1(raw);
  if (version === 2) return validateV2(raw);
  return validateV3(raw);
}
