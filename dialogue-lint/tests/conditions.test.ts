import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEffects,
  canonicalKey,
  diffStates,
  evaluateCondition,
  explainCondition,
  formatCondition,
  validateGraph,
} from '../src/conditions.js';
import type { DialogueGraph } from '../src/types.js';

const baseGraph = (): DialogueGraph => ({
  name: 't',
  start: 'a',
  variables: [
    { name: 'flag', kind: 'boolean', initial: false },
    { name: 'mode', kind: 'enum', initial: 'x', values: ['x', 'y'] },
  ],
  nodes: [{ id: 'a', line: 'A', choices: [{ id: 'c1', text: 'c', next: 'a' }] }],
});

test('条件树支持 and/or/not 与 eq/neq', () => {
  const state = { flag: true, mode: 'x' };
  assert.equal(
    evaluateCondition({ and: [{ variable: 'flag', op: 'eq', value: true }, { variable: 'mode', op: 'neq', value: 'y' }] }, state),
    true,
  );
  assert.equal(
    evaluateCondition({ or: [{ variable: 'flag', op: 'eq', value: false }, { variable: 'mode', op: 'eq', value: 'x' }] }, state),
    true,
  );
  assert.equal(evaluateCondition({ not: { variable: 'flag', op: 'eq', value: true } }, state), false);
});

test('explainCondition 记录实际值与断言结果', () => {
  const explanation = explainCondition({ variable: 'mode', op: 'eq', value: 'y' }, { mode: 'x' });
  assert.equal(explanation.pass, false);
  assert.equal(explanation.clause?.actual, 'x');
  assert.equal(explanation.clause?.expected, 'y');
});

test('canonicalKey 对不同插入顺序的同义状态给出相同键', () => {
  const keyA = canonicalKey({ flag: true, mode: 'x' });
  const keyB = canonicalKey({ mode: 'x', flag: true });
  assert.equal(keyA, keyB);
  assert.equal(keyA, 'flag=true|mode=x');
});

test('applyEffects 是原子的且不修改原状态', () => {
  const before = { flag: false, mode: 'x' };
  const after = applyEffects(before, [
    { variable: 'flag', value: true },
    { variable: 'mode', value: 'y' },
  ]);
  assert.deepEqual(before, { flag: false, mode: 'x' });
  assert.deepEqual(after, { flag: true, mode: 'y' });
  assert.deepEqual(diffStates(before, after), [
    { variable: 'flag', from: false, to: true },
    { variable: 'mode', from: 'x', to: 'y' },
  ]);
});

test('formatCondition 输出可读中文表达式', () => {
  assert.equal(
    formatCondition({ and: [{ variable: 'flag', op: 'eq', value: true }, { variable: 'mode', op: 'eq', value: 'y' }] }),
    'flag = true 且 mode = y',
  );
});

test('validateGraph 拦截断链、未知变量、越域值与重复选择', () => {
  const graph = baseGraph();
  graph.nodes[0]!.choices = [
    { id: 'c1', text: 'c', next: 'missing' },
    { id: 'c1', text: 'dup', next: 'a', when: { variable: 'unknown', op: 'eq', value: true } },
    { id: 'c2', text: 'bad', next: 'a', effects: [{ variable: 'mode', value: 'z' }] },
    {
      id: 'c3',
      text: 'double-write',
      next: 'a',
      effects: [
        { variable: 'flag', value: true },
        { variable: 'flag', value: false },
      ],
    },
  ];
  const issues = validateGraph(graph);
  const codes = issues.map((i) => i.code);
  assert.ok(codes.includes('BROKEN_LINK'));
  assert.ok(codes.includes('UNKNOWN_VARIABLE'));
  assert.ok(codes.includes('VALUE_OUT_OF_DOMAIN'));
  assert.ok(codes.includes('DUPLICATE_CHOICE'));
  assert.ok(codes.includes('DUPLICATE_EFFECT_TARGET'));
});

test('validateGraph 拦截缺失起点与枚举初值越域', () => {
  const graph = baseGraph();
  graph.start = 'ghost';
  graph.variables[1] = { name: 'mode', kind: 'enum', initial: 'z', values: ['x', 'y'] };
  const codes = validateGraph(graph).map((i) => i.code);
  assert.ok(codes.includes('MISSING_START'));
  assert.ok(codes.includes('VARIABLE_INITIAL'));
});
