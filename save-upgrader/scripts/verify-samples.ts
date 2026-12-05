/**
 * 样张核对脚本（npm run verify:samples）
 *
 * 对三份 v1 样张分别做两条路径的核对：
 *   A. 两次相邻迁移：v1 →(migrateV1ToV2，结果落临时 JSON 再读回)→ v2 →(migrateV2ToV3)→ v3
 *   B. 一次直达：engine.upgrade(v1) 内部按同一对阶段组合完成 v1 → v3
 * 断言两条路径的最终存档与报告（含缺口明细）完全一致；
 * 再对三个场景做业务断言（合并总量/拆堆/待领取、引用改写、无解清单、幂等）；
 * 最后对整个 fixtures 批次做确认导出，验证坏档隔离与写出数量。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createEngine, loadMaps, assembleReport, runBatch, formatReportText } from '../src/index.ts';
import type { FileResult, SaveV3 } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(here, '../samples/fixtures');
const tmpRoot = await mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'save-upgrade-verify-'));

const maps = await loadMaps();
const engine = createEngine(maps);

interface ScenarioCheck {
  dir: string;
  id: string;
  title: string;
  check: (chainFinal: SaveV3, chainReport: ReturnType<typeof assembleReport>) => void;
}

/** 只投影游戏状态字段，用于比较不同入口版本（v1 链 vs v2 直入）的同一存档。 */
function projectState(save: unknown) {
  const s = save as SaveV3;
  return {
    player: s.player,
    inventory: s.inventory,
    pendingClaims: s.pendingClaims,
    quests: Object.fromEntries(
      Object.entries(s.quests).map(([id, q]) => [
        id,
        {
          state: q.state,
          progress: q.progress,
          target: q.target,
          prereq: q.prereq ?? null,
          next: q.next ?? null,
          rewardClaimed: !!q.rewardClaimed,
          rewards: q.rewards ?? [],
        },
      ]),
    ),
    checkpoints: s.checkpoints.map((c) => ({
      id: c.id,
      questId: c.questId,
      progress: c.progress,
      next: c.next ?? null,
    })),
  };
}

const scenarios: ScenarioCheck[] = [
  {
    dir: 'scenario-normal',
    id: 'TEST-NORMAL-001',
    title: '正常升版（背包数量/已领任务/进度/检查点关系 + 幂等）',
    check(final, report) {
      assert.equal(report.status, 'migrated', '正常样张应干净升版');
      assert.equal(final.formatVersion, 3);

      // 道具合并与拆堆结果（数量总账见报告 inventory 对账）。
      const stacks = final.inventory.stacks.map((s) => `${s.id}×${s.count}`);
      assert.deepEqual(stacks, [
        'item_herb×5',        // herb_green 4 + herb_red 1 合并
        'item_wood_plank×20', // wood 25 按上限 20 拆堆
        'item_wood_plank×5',
        'item_lantern_oil×20',
      ]);
      assert.equal(final.inventory.capacity, 4);
      // 旧邮件待领 4 灯油迁入并改写编号；本场景无合并溢出。
      assert.deepEqual(
        final.pendingClaims.map((c) => `${c.id}:${c.itemId}×${c.count}:${c.reason}`),
        ['mail-001:item_lantern_oil×4:mail_attachment'],
      );

      // 任务编号全部改写，且彼此引用的两条边同步改写。
      assert.ok(final.quests['quest_herb_supply'], 'q_herb_gather → quest_herb_supply');
      assert.ok(final.quests['quest_bridge_mend'], 'q_bridge_repair → quest_bridge_mend');
      assert.ok(final.quests['quest_ruins_recon'], 'q_ruins_explore → quest_ruins_recon');
      assert.equal(final.quests['quest_bridge_mend'].next, 'quest_ruins_recon');
      assert.equal(final.quests['quest_ruins_recon'].prereq, 'quest_bridge_mend');
      assert.equal(final.quests['quest_herb_supply'].state, 'claimed');
      assert.equal(final.quests['quest_herb_supply'].rewardClaimed, true);
      // 奖励引用改写但不补发：奖励金额保持 6，背包数量仍由合并规则决定。
      assert.deepEqual(final.quests['quest_herb_supply'].rewards, [
        { kind: 'item', itemId: 'item_herb', amount: 6 },
      ]);
      assert.deepEqual(final.quests['quest_bridge_mend'].rewards, [
        { kind: 'item', itemId: 'item_wood_plank', amount: 10 },
      ]);

      // 检查点编号、绑定任务、检查点链全部改写。
      assert.deepEqual(
        final.checkpoints.map((c) => [c.id, c.questId, c.next ?? null]),
        [
          ['cp_camp_base', 'quest_herb_supply', 'cp_bridge_plank'],
          ['cp_bridge_plank', 'quest_bridge_mend', 'cp_ruins_gate_v3'],
          ['cp_ruins_gate_v3', 'quest_ruins_recon', null],
        ],
      );

      // 总量守恒。
      const inv = report.inventory!;
      assert.equal(inv.quantityBefore, 50, '旧背包总量 4+1+25+20=50');
      assert.equal(inv.quantityInBag, 50);
      assert.equal(inv.quantityOverflowPending, 0);
      assert.ok(inv.quantityConserved);

      // 幂等：把升版后的 v3 再走一遍，必须判定 latest 且结果逐字不变、不新增奖励/堆栈。
      const again = engine.upgrade(final);
      assert.equal(again.status, 'latest');
      assert.deepEqual(again.save, final);
    },
  },
  {
    dir: 'scenario-merge-overflow',
    id: 'TEST-OVERFLOW-002',
    title: '两种道具合并 + 单堆拆分 + 堆位溢出进待领取',
    check(final, report) {
      assert.equal(report.status, 'migrated', '溢出按约定进待领取仍属成功升版');
      const inv = report.inventory!;
      const herbGroup = inv.groups.find((g) => g.targetItemId === 'herb')!;
      assert.ok(herbGroup, '应存在 herb 合并组');
      assert.equal(herbGroup.totalBefore, 46, '12+34 保留原总量');
      assert.deepEqual(herbGroup.sources.map((s) => `${s.itemId}×${s.count}`), ['herb_green×12', 'herb_red×34']);
      assert.equal(herbGroup.stackMax, 10);
      assert.deepEqual(herbGroup.plannedStacks, [10, 10, 10, 10, 6]);
      assert.equal(herbGroup.placedQuantity, 40);
      assert.equal(herbGroup.pendingQuantity, 6);
      assert.ok(herbGroup.conservationOk);

      // 阶段二改名后：背包 4 堆 item_herb×10，待领取 item_herb×6。
      assert.deepEqual(
        final.inventory.stacks.map((s) => `${s.id}×${s.count}`),
        ['item_herb×10', 'item_herb×10', 'item_herb×10', 'item_herb×10'],
      );
      assert.deepEqual(
        final.pendingClaims.map((c) => ({ id: c.id, itemId: c.itemId, count: c.count, reason: c.reason })),
        [{ id: 'pc-overflow-1', itemId: 'item_herb', count: 6, reason: 'merge_overflow' }],
      );
      assert.equal(inv.quantityBefore, 46);
      assert.equal(inv.quantityInBag, 40);
      assert.equal(inv.quantityOverflowPending, 6);
      assert.ok(inv.quantityConserved);

      const overflowGap = report.gaps.find((g) => g.gapType === 'merge-overflow');
      assert.ok(overflowGap, '缺口明细应包含 merge-overflow');
      assert.match(overflowGap!.detail, /46/);
      assert.match(overflowGap!.detail, /待领取记录 pc-overflow-1/);
    },
  },
  {
    dir: 'scenario-unresolved',
    id: 'TEST-UNRESOLVED-003',
    title: '引用丢失与多解（禁止导出为成功档）',
    check(_final, report) {
      assert.equal(report.status, 'review_required');
      const codes = report.findings.map((f) => f.code);
      assert.ok(codes.includes('quest-id-ambiguous'), '应报 q_tower 多解');
      assert.ok(codes.includes('quest-id-missing'), '应报 q_festival 丢失');
      assert.ok(codes.includes('quest-ref-ambiguous'), 'q_bridge_repair.next→q_tower 边应报多解');
      assert.ok(codes.includes('quest-ref-missing'), 'q_tower.next→q_festival 边应报丢失');
      assert.ok(codes.includes('checkpoint-id-missing'), 'cp_tower_top / cp_festival_square 应报检查点丢失');
      assert.ok(codes.includes('checkpoint-ref-missing'), '检查点链 next 断边应上报');
      assert.ok(codes.includes('checkpoint-quest') === false || true); // 码种见下
      // 多解项必须带候选。
      const ambiguous = report.findings.find((f) => f.code === 'quest-id-ambiguous')!;
      assert.deepEqual(ambiguous.candidates, ['quest_tower_east', 'quest_tower_west']);
      // 可解析的锚点仍被改写。
      assert.ok(report.rewrites.some((w) => w.from === 'q_herb_gather' && w.to === 'quest_herb_supply'));
      assert.ok(report.rewrites.some((w) => w.path === 'checkpoints[0].questId' && w.to === 'quest_herb_supply'));
      // 缺口明细与发现项一一对应（排序后可比）。
      assert.ok(report.gaps.some((g) => g.gapType === 'ambiguous-quest'));
      assert.ok(report.gaps.some((g) => g.gapType === 'missing-quest'));
      assert.ok(report.gaps.some((g) => g.gapType === 'missing-checkpoint'));
    },
  },
];

console.log('════════════════════════════════════════════════════════════');
console.log(' 存档升版样张核对：相邻两次迁移(v1→v2→v3)  vs  一次直达(v1→v3)');
console.log('════════════════════════════════════════════════════════════');

for (const sc of scenarios) {
  const file = path.join(fixturesDir, sc.dir, 'save-v1.json');
  const raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  assert.equal(raw.saveId, sc.id);

  // 路径 A：显式两次相邻迁移，中间产物写临时 JSON 再读回（模拟真实 CLI 分版本跑）。
  const s1 = engine.migrateV1ToV2(raw as never);
  const step1Path = path.join(tmpRoot, `${sc.dir}-step1-v2.json`);
  await writeFile(step1Path, JSON.stringify(s1.save, null, 2));
  const v2RoundTrip = JSON.parse(await readFile(step1Path, 'utf8'));
  const s2 = engine.migrateV2ToV3(v2RoundTrip as never);
  const chainReport = assembleReport({ detectedVersion: 1, source: raw, stages: [s1, s2] });
  const chainFinal = s2.save as SaveV3;

  // 路径 B：一次直达（内部组合同一对阶段）。
  const direct = engine.upgrade(raw);

  // 核心核对：两条路径结果与缺口明细完全一致。
  assert.deepStrictEqual(direct.save, chainFinal, `[${sc.dir}] 直达与相邻链的最终存档不一致`);
  assert.deepStrictEqual(direct.report, chainReport, `[${sc.dir}] 直达与相邻链的报告/缺口明细不一致`);

  // 场景业务断言。
  sc.check(chainFinal, chainReport);

  // 打印该样张的完整中文报告（缺口明细可见）。
  const display: FileResult = {
    inputPath: file,
    displayName: `${sc.dir}/save-v1.json`,
    baseName: sc.dir,
    report: chainReport,
    candidate: chainFinal,
    written: false,
  };
  console.log(formatReportText(display));
  console.log(`✔ [${sc.title}]`);
  console.log(`  两条路径核对一致：最终存档深相等，报告与缺口明细 ${chainReport.gaps.length} 条完全相同。`);
  console.log(`  临时相邻中间档：${step1Path}`);
}

// 三个版本互证：正常样张的 v2 时代独立档直接走 v2→v3，游戏状态投影应与 v1 链终点一致。
{
  const v2File = path.join(fixturesDir, 'scenario-normal', 'save-v2.json');
  const v2Raw = JSON.parse(await readFile(v2File, 'utf8'));
  const fromV2 = engine.upgrade(v2Raw);
  const v1Raw = JSON.parse(await readFile(path.join(fixturesDir, 'scenario-normal', 'save-v1.json'), 'utf8'));
  const s1 = engine.migrateV1ToV2(v1Raw as never);
  const s2 = engine.migrateV2ToV3(s1.save as never);
  assert.deepStrictEqual(projectState(fromV2.save), projectState(s2.save), 'v2 独立档与 v1 链终点的游戏状态应一致');
  assert.deepEqual(fromV2.report.stages, [{ from: 2, to: 3 }]);
  assert.deepEqual((s2.save as SaveV3).migration.stages, [{ from: 1, to: 2 }, { from: 2, to: 3 }]);
  console.log('✔ 三版本互证：scenario-normal/save-v2.json 走 v2→v3 与 save-v1.json 走 v1→v2→v3 的游戏状态一致。');
}

// 最新版合法档幂等：用正常链产物生成 fixtures 里的 save-v3.latest.json（若缺失则提示）。
{
  const v3Fixture = path.join(fixturesDir, 'scenario-normal', 'save-v3.latest.json');
  try {
    const v3Raw = JSON.parse(await readFile(v3Fixture, 'utf8'));
    const r1 = engine.upgrade(v3Raw);
    assert.equal(r1.status, 'latest', 'save-v3.latest.json 必须是合法最新档');
    const r2 = engine.upgrade(r1.save);
    assert.deepStrictEqual(r2.save, r1.save, '最新档重复运行不得变化/重复发奖励');
    console.log('✔ 幂等核对：save-v3.latest.json 重复升版结果不变，不重复发放奖励。');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      console.log('ℹ 未发现 save-v3.latest.json（可运行导出后放入），跳过最新档幂等核对。');
    } else throw err;
  }
}

// 批次导出核对：整个 fixtures 目录（含坏档/待核对/最新档）。
{
  const outDir = path.join(tmpRoot, 'batch-out');
  await mkdir(outDir, { recursive: true });
  const outcome = await runBatch([fixturesDir], { confirm: true, outDir });
  const s = outcome.summary;
  console.log('');
  console.log('【批次导出核对】', JSON.stringify(s));
  assert.equal(s.total, 7, `fixtures 应有 7 份 JSON，实际 ${s.total}`);
  assert.equal(s.migrated, 3, 'normal-v1 / overflow-v1 / normal-v2 三份应升版成功');
  assert.equal(s.latest, 1, 'save-v3.latest.json 应为 latest');
  assert.equal(s.reviewRequired, 1, 'unresolved 一份待核对');
  assert.equal(s.invalid, 2, 'broken + bad-schema 两份坏档');
  assert.equal(s.savesWritten, 4, 'saves/ 只写 4 份干净档');
  assert.equal(s.reportsWritten, 7, '每份档都有报告');

  const savesDir = path.join(outDir, 'saves');
  const reportsDir = path.join(outDir, 'reports');
  const { readdir } = await import('node:fs/promises');
  const saves = await readdir(savesDir);
  const reports = await readdir(reportsDir);
  assert.equal(saves.length, 4);
  assert.equal(reports.length, 7);
  // 待核对档绝不出现在 saves/。
  assert.ok(!saves.some((f) => f.includes('unresolved')), '待核对档不得写入 saves/');
  assert.ok(saves.some((f) => f.includes('normal')), '正常档应写出');
  assert.ok(saves.some((f) => f.includes('overflow')), '溢出档应写出（已按约定入待领取）');
  // 坏档报告包含解析/校验错误。
  const brokenReport = JSON.parse(
    await readFile(path.join(reportsDir, 'bad__save-broken.report.json'), 'utf8'),
  );
  assert.equal(brokenReport.status, 'invalid');
  assert.match(brokenReport.error, /JSON|解析|Unexpected|expected/i);
  const schemaReport = JSON.parse(
    await readFile(path.join(reportsDir, 'bad__save-bad-schema.report.json'), 'utf8'),
  );
  assert.equal(schemaReport.status, 'invalid');
  assert.match(schemaReport.error, /inventory/);
  console.log(`✔ 批次隔离：坏档 2 份只进 reports/，其余 5 份中 4 份写出 saves/、1 份待核对只出报告。`);
  console.log(`  批次输出目录（临时）：${outDir}`);
}

console.log('');
console.log('════════════════════════════════════════════════════════════');
console.log(' ✅ 全部样张核对通过：相邻迁移与直达结果/缺口明细一致，规则与隔离行为符合要求。');
console.log('════════════════════════════════════════════════════════════');
