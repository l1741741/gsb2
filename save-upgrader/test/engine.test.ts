import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createEngine, loadMaps } from '../src/index.ts';
import type { SaveV1 } from '../src/index.ts';

const maps = await loadMaps();
const engine = createEngine(maps);

function v1(partial: Partial<SaveV1> & { inventory: Record<string, number> }): SaveV1 {
  return {
    game: 'unit',
    saveId: 'unit',
    formatVersion: 1,
    player: { name: '测试者' },
    quests: {},
    checkpoints: [],
    ...partial,
  } as SaveV1;
}

test('两个旧道具合并为同一新道具：保留总量、按单堆上限拆堆、堆位不足进待领取', () => {
  const stage = engine.migrateV1ToV2(
    v1({ inventory: { herb_green: 12, herb_red: 34 } }),
  );
  const inv = stage.reconciliation!;
  assert.equal(inv.quantityBefore, 46);
  assert.equal(inv.quantityInBag, 40);
  assert.equal(inv.quantityOverflowPending, 6);
  assert.ok(inv.quantityConserved);

  const group = inv.groups.find((g) => g.targetItemId === 'herb')!;
  assert.deepEqual(
    group.sources.map((s) => [s.itemId, s.count]),
    [['herb_green', 12], ['herb_red', 34]],
  );
  assert.deepEqual(group.plannedStacks, [10, 10, 10, 10, 6]);
  assert.deepEqual(
    stage.save.inventory.stacks.map((s) => [s.id, s.count]),
    [['herb', 10], ['herb', 10], ['herb', 10], ['herb', 10]],
  );
  assert.deepEqual(
    stage.save.pendingClaims.map((c) => [c.id, c.itemId, c.count, c.reason]),
    [['pc-overflow-1', 'herb', 6, 'merge_overflow']],
  );
  // 两条来源改写都指向合并目标。
  assert.ok(stage.rewrites.some((w) => w.from === 'herb_green' && w.to === 'herb' && w.rule === 'merge'));
  assert.ok(stage.rewrites.some((w) => w.from === 'herb_red' && w.to === 'herb' && w.rule === 'merge'));
});

test('未触发堆位溢出时按单堆上限拆成多堆且不产生待领取', () => {
  const stage = engine.migrateV1ToV2(
    v1({ inventory: { wood: 25, oil: 20 } }),
    { stackSlots: 10 },
  );
  assert.deepEqual(
    stage.save.inventory.stacks.map((s) => [s.id, s.count]),
    [['wood_plank', 20], ['wood_plank', 5], ['lantern_oil', 20]],
  );
  assert.equal(stage.save.pendingClaims.length, 0);
  const wood = stage.reconciliation!.groups.find((g) => g.targetItemId === 'wood_plank')!;
  assert.deepEqual(wood.plannedStacks, [20, 5]);
  assert.equal(wood.pendingQuantity, 0);
});

test('stackSlots=0 时全部数量按约定进入待领取，总量仍守恒', () => {
  const stage = engine.migrateV1ToV2(v1({ inventory: { herb_green: 3 } }), { stackSlots: 0 });
  assert.equal(stage.save.inventory.stacks.length, 0);
  assert.equal(stage.save.pendingClaims[0].count, 3);
  assert.ok(stage.reconciliation!.quantityConserved);
});

test('旧待领记录迁入 pendingClaims 并改写道具编号，不占用堆位', () => {
  const stage = engine.migrateV1ToV2(
    v1({
      inventory: { oil: 2 },
      pendingRewards: [{ id: 'mail-x', itemId: 'oil', amount: 7, reason: 'mail_attachment' }],
    }),
    { stackSlots: 10 },
  );
  assert.deepEqual(
    stage.save.pendingClaims.map((c) => [c.id, c.itemId, c.count, c.reason]),
    [['mail-x', 'lantern_oil', 7, 'mail_attachment']],
  );
  assert.equal(stage.reconciliation!.quantityCarriedPending, 7);
  assert.ok(stage.rewrites.some((w) => w.path === 'pendingRewards[0].itemId' && w.to === 'lantern_oil'));
  // v2 存档不再携带旧字段 pendingRewards。
  assert.equal((stage.save as Record<string, unknown>).pendingRewards, undefined);
});

test('未知版本与结构坏档都返回 invalid 而不是抛出', () => {
  const unknown = engine.upgrade({ formatVersion: 9 });
  assert.equal(unknown.status, 'invalid');
  assert.match(unknown.report.error ?? '', /无法识别存档版本/);

  const badSchema = engine.upgrade({
    formatVersion: 1,
    player: { name: 'x' },
    inventory: 'not-a-map',
    quests: [],
    checkpoints: {},
  });
  assert.equal(badSchema.status, 'invalid');
  assert.match(badSchema.report.error ?? '', /inventory/);
});

test('v1 直达结果与显式两级迁移一致', () => {
  const raw = v1({ inventory: { herb_green: 5, wood: 25, oil: 20 }, quests: {
    q_bridge_repair: { state: 'in_progress', progress: 1, target: 3, next: 'q_ruins_explore', rewards: [{ kind: 'item', itemId: 'wood', amount: 1 }] },
    q_ruins_explore: { state: 'in_progress', progress: 0, target: 2, prereq: 'q_bridge_repair' },
  }, checkpoints: [{ id: 'cp_bridge_head', questId: 'q_bridge_repair', next: 'cp_ruins_gate' }] });

  const direct = engine.upgrade(raw);
  const s1 = engine.migrateV1ToV2(raw);
  const s2 = engine.migrateV2ToV3(s1.save as never);
  assert.deepEqual(direct.save, s2.save);
  assert.equal(direct.status, 'migrated');
  assert.ok(direct.save!.quests['quest_bridge_mend']);
  assert.equal(direct.save!.checkpoints[0].id, 'cp_bridge_plank');
});
