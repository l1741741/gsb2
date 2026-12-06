/**
 * 需求 4：静态报告——歧义动作对与全状态不可触发绑定，诊断含可观察范围。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/index.ts';
import { conflictedConfig } from '../configs/conflicted.ts';
import { fixedConfig } from '../configs/fixed.ts';

test('冲突配置：报告全部预埋的歧义与不可触发问题', () => {
  const report = analyze(conflictedConfig);

  const pairKeys = report.conflicts.map((c) => c.actions.join('|'));
  assert.ok(pairKeys.includes('moveForward|wheelSelectUp'), '应发现肩键+摇杆双触发');
  assert.ok(pairKeys.includes('jump|confirmDialog'), '应发现单键双绑');
  assert.ok(pairKeys.includes('inspect|grab'), '应发现部分重叠冲突');

  const wheel = report.conflicts.find((c) => c.actions.join('|') === 'moveForward|wheelSelectUp')!;
  assert.equal(wheel.relation, 'equal');
  assert.deepEqual(wheel.witness.stack, ['explore', 'quickWheel']);
  assert.ok(wheel.witness.axes[0]!.activeRange.includes('0.60'));
  assert.ok(wheel.witness.axes[0]!.hysteresisRange.includes('0.40'));

  const ids = report.unreachable.map((u) => u.bindingId);
  assert.ok(ids.includes('photo.ghostState'));
  assert.ok(ids.includes('combo.contradictoryAxis'));
  assert.ok(ids.includes('revive.alwaysBlocked'));

  const reasons = Object.fromEntries(report.unreachable.map((u) => [u.bindingId, u.reason]));
  assert.equal(reasons['photo.ghostState'], 'state-unreachable');
  assert.equal(reasons['combo.contradictoryAxis'], 'unsatisfiable-chord');
  assert.equal(reasons['revive.alwaysBlocked'], 'always-blocked');

  // 结构错误仍然被保留（未知状态），且没有中断后续分析
  assert.ok(report.schemaErrors.some((m) => m.includes('ghostState')));
});

test('修正配置：0 冲突、0 不可触发、0 结构错误', () => {
  const report = analyze(fixedConfig);
  assert.deepEqual(report.schemaErrors, []);
  assert.deepEqual(report.conflicts, []);
  assert.deepEqual(report.unreachable, []);
});

test('严格超集/真子集由组合优先规则消歧，不报歧义', () => {
  const report = analyze(fixedConfig);
  const pair = report.conflicts.find(
    (c) => c.actions.includes('inspect') && c.actions.includes('grab'),
  );
  assert.equal(pair, undefined);
});

test('同组合不同动作即使状态分流后也只在共同状态中报冲突', () => {
  // fixed 配置里 A 键分流到不同状态，不应再报
  const fixed = analyze(fixedConfig);
  assert.equal(
    fixed.conflicts.find((c) => c.actions.join('|') === 'jump|confirmDialog'),
    undefined,
  );
});

test('诊断里的可达栈只包含两个绑定同时有资格的栈', () => {
  const report = analyze(conflictedConfig);
  const wheel = report.conflicts.find((c) => c.actions.join('|') === 'moveForward|wheelSelectUp')!;
  assert.ok(wheel.reachableStacks.every((s) => s.includes('quickWheel')));
  assert.ok(wheel.reachableStacks.some((s) => s[0] === 'explore'));
});
