import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEngine, loadMaps, assembleReport } from '../src/index.ts';
import type { SaveV3 } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../samples/fixtures');
const engine = createEngine(await loadMaps());

async function readJson(rel: string): Promise<any> {
  return JSON.parse(await readFile(path.join(fixtures, rel), 'utf8'));
}

/** 显式两次相邻迁移（中间过一次 JSON 序列化/读回），返回终点与组合报告。 */
async function chainV1ToV3(rel: string) {
  const raw = await readJson(rel);
  const s1 = engine.migrateV1ToV2(raw);
  const v2RoundTrip = JSON.parse(JSON.stringify(s1.save));
  const s2 = engine.migrateV2ToV3(v2RoundTrip);
  const report = assembleReport({ detectedVersion: 1, source: raw, stages: [s1, s2] });
  return { raw, final: s2.save as SaveV3, report };
}

test('正常样张：相邻链与直达结果、报告完全一致，且业务状态正确', async () => {
  const { final, report } = await chainV1ToV3('scenario-normal/save-v1.json');
  const direct = engine.upgrade(await readJson('scenario-normal/save-v1.json'));

  assert.deepEqual(direct.save, final);
  assert.deepEqual(direct.report, report);
  assert.equal(report.status, 'migrated');

  assert.deepEqual(
    final.inventory.stacks.map((s) => `${s.id}×${s.count}`),
    ['item_herb×5', 'item_wood_plank×20', 'item_wood_plank×5', 'item_lantern_oil×20'],
  );
  assert.deepEqual(
    final.pendingClaims.map((c) => `${c.id}:${c.itemId}×${c.count}`),
    ['mail-001:item_lantern_oil×4'],
  );
  assert.equal(final.quests['quest_herb_supply'].state, 'claimed');
  assert.equal(final.quests['quest_herb_supply'].rewardClaimed, true);
  assert.equal(final.quests['quest_bridge_mend'].next, 'quest_ruins_recon');
  assert.equal(final.quests['quest_ruins_recon'].prereq, 'quest_bridge_mend');
  assert.deepEqual(
    final.checkpoints.map((c) => [c.id, c.questId, c.next ?? null]),
    [
      ['cp_camp_base', 'quest_herb_supply', 'cp_bridge_plank'],
      ['cp_bridge_plank', 'quest_bridge_mend', 'cp_ruins_gate_v3'],
      ['cp_ruins_gate_v3', 'quest_ruins_recon', null],
    ],
  );
  // 已领任务的奖励只改编号不补发：金额仍是 6，背包总量由合并规则决定。
  assert.deepEqual(final.quests['quest_herb_supply'].rewards, [
    { kind: 'item', itemId: 'item_herb', amount: 6 },
  ]);

  // 幂等：v3 终点再跑一遍 → latest 且深相等。
  const again = engine.upgrade(final);
  assert.equal(again.status, 'latest');
  assert.deepEqual(again.save, final);

  // 提交进 fixtures 的 v3 样张同样幂等。
  const v3Fixture = await readJson('scenario-normal/save-v3.latest.json');
  const r1 = engine.upgrade(v3Fixture);
  assert.equal(r1.status, 'latest');
  assert.deepEqual(engine.upgrade(r1.save).save, r1.save);
});

test('正常样张的 v2 独立档与 v1 链终点游戏状态一致（三版本互证）', async () => {
  const chain = await chainV1ToV3('scenario-normal/save-v1.json');
  const v2 = await readJson('scenario-normal/save-v2.json');
  const fromV2 = engine.upgrade(v2);
  assert.equal(fromV2.status, 'migrated');

  const project = (s: SaveV3) => ({
    inventory: s.inventory,
    pendingClaims: s.pendingClaims,
    quests: Object.fromEntries(
      Object.entries(s.quests).map(([id, q]) => [id, {
        state: q.state, progress: q.progress, target: q.target,
        prereq: q.prereq ?? null, next: q.next ?? null,
        rewardClaimed: !!q.rewardClaimed, rewards: q.rewards ?? [],
      }]),
    ),
    checkpoints: s.checkpoints.map((c) => ({ id: c.id, questId: c.questId, progress: c.progress, next: c.next ?? null })),
  });
  assert.deepEqual(project(fromV2.save!), project(chain.final));
  assert.deepEqual(fromV2.report.stages, [{ from: 2, to: 3 }]);
});

test('溢出样张：46 合并总量拆 5 堆计划，4 堆入包、6 进待领取，链/直达一致', async () => {
  const { final, report } = await chainV1ToV3('scenario-merge-overflow/save-v1.json');
  const direct = engine.upgrade(await readJson('scenario-merge-overflow/save-v1.json'));
  assert.deepEqual(direct.save, final);
  assert.deepEqual(direct.report, report);
  assert.equal(report.status, 'migrated');

  const g = report.inventory!.groups.find((x) => x.targetItemId === 'herb')!;
  assert.equal(g.totalBefore, 46);
  assert.deepEqual(g.plannedStacks, [10, 10, 10, 10, 6]);
  assert.equal(g.placedQuantity, 40);
  assert.equal(g.pendingQuantity, 6);
  assert.ok(g.conservationOk);

  assert.deepEqual(
    final.inventory.stacks.map((s) => s.count),
    [10, 10, 10, 10],
  );
  assert.deepEqual(
    final.pendingClaims.map((c) => [c.id, c.itemId, c.count, c.reason]),
    [['pc-overflow-1', 'item_herb', 6, 'merge_overflow']],
  );
  assert.ok(report.gaps.some((gap) => gap.gapType === 'merge-overflow' && gap.detail.includes('46')));
});

test('无解样张：丢失/多解引用全部上报，状态 review_required，链/直达缺口一致', async () => {
  const { report } = await chainV1ToV3('scenario-unresolved/save-v1.json');
  const direct = engine.upgrade(await readJson('scenario-unresolved/save-v1.json'));
  assert.deepEqual(direct.report, report);
  assert.equal(report.status, 'review_required');

  const codes = new Set(report.findings.map((f) => f.code));
  for (const code of [
    'quest-id-ambiguous',
    'quest-id-missing',
    'quest-ref-ambiguous',
    'quest-ref-missing',
    'checkpoint-id-missing',
    'checkpoint-ref-missing',
  ]) {
    assert.ok(codes.has(code), `应包含发现码 ${code}，实际：${[...codes].join(', ')}`);
  }
  const ambiguous = report.findings.find((f) => f.code === 'quest-id-ambiguous')!;
  assert.deepEqual(ambiguous.candidates, ['quest_tower_east', 'quest_tower_west']);
  // 可解析部分照常改写。
  assert.ok(report.rewrites.some((w) => w.from === 'q_herb_gather' && w.to === 'quest_herb_supply'));
  // 候选档保留未解析原编号（仅用于核对，批处理不会导出它）。
  assert.equal(direct.save!.quests['q_tower'] !== undefined, true);
  assert.equal(direct.save!.quests['q_festival'] !== undefined, true);
});
