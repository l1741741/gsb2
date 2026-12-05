import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePathText, ReplayError, Replayer } from '../src/replay.js';
import { loadSample } from './samples.js';

test('三种同义步骤写法重放出完全一致的定位指纹', async () => {
  const graph = await loadSample('revisit-exit.json');
  const replayer = new Replayer(graph);
  const bare = replayer.replay(parsePathText('enter, ask_rumor, buy_wine, say_goodbye, finish_secret'));
  const anchored = replayer.replay(
    parsePathText('street:enter tavern:ask_rumor tavern:buy_wine tavern:say_goodbye secret_path:finish_secret'),
  );
  const ordinal = replayer.replay(parsePathText('street#1 tavern#1 tavern#2 tavern#4 secret_path#1'));
  assert.deepEqual(bare.fingerprints, anchored.fingerprints);
  assert.deepEqual(bare.fingerprints, ordinal.fingerprints);
  assert.equal(bare.endNodeId, 'safe_end');
  assert.equal(bare.isTerminal, true);
});

test('重放记录每步生效条件与值变化', async () => {
  const graph = await loadSample('revisit-exit.json');
  const replayer = new Replayer(graph);
  const result = replayer.replay(parsePathText('enter ask_rumor buy_wine'));
  const rumorStep = result.steps.find((s) => s.choiceId === 'ask_rumor')!;
  assert.equal(rumorStep.conditionText, undefined);
  assert.deepEqual(rumorStep.effects, [{ variable: 'heard_rumor', from: false, to: true }]);
  const wineStep = result.steps.find((s) => s.choiceId === 'buy_wine')!;
  assert.equal(wineStep.conditionText, 'favor = none');
  assert.equal(wineStep.conditionExplanation?.pass, true);
  assert.deepEqual(wineStep.effects, [{ variable: 'favor', from: 'none', to: 'wine' }]);
});

test('条件不成立的选择在重放中被拒绝并指出出错步', async () => {
  const graph = await loadSample('mutex-trap.json');
  const replayer = new Replayer(graph);
  // 先拿钥匙，再尝试破封：破封要求 has_key=false，必然失败。
  assert.throws(
    () => replayer.replay(parsePathText('open_door take_key break_seal')),
    (err: unknown) => err instanceof ReplayError && err.stepIndex === 2,
  );
});

test('锚点与当前节点不符时报错，避免跨节点误用选择 id', async () => {
  const graph = await loadSample('revisit-exit.json');
  const replayer = new Replayer(graph);
  assert.throws(
    () => replayer.replay(parsePathText('tavern:ask_rumor')),
    (err: unknown) => err instanceof ReplayError && err.message.includes('street'),
  );
});

test('不存在的选择 id 与越界序号都被拒绝', async () => {
  const graph = await loadSample('revisit-exit.json');
  const replayer = new Replayer(graph);
  assert.throws(() => replayer.replay(['nope']), ReplayError);
  assert.throws(() => replayer.replay(['street#9']), ReplayError);
});

test('listChoices 反映条件可用性并预览值变化', async () => {
  const graph = await loadSample('two-entries-one-stuck.json');
  const replayer = new Replayer(graph);
  const result = replayer.replay(['take_fake']);
  const views = replayer.listChoices(result.endNodeId, result.endState);
  assert.deepEqual(
    views.map((v) => [v.choiceId, v.available]),
    [
      ['show_real', false],
      ['bribe_guard', false],
    ],
  );
  const initial = replayer.listChoices('courtyard', result.steps[0]!.stateBefore);
  assert.equal(initial[0]!.previewChanges[0]!.variable, 'document');
});

test('parsePathText 接受逗号、空白与换行混排', () => {
  assert.deepEqual(parsePathText('a, b\nc  d,,\n e'), ['a', 'b', 'c', 'd', 'e']);
});
