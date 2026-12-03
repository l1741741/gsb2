import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveMapping, validateManifestShape } from '../src/resolve.ts';
import { BASE_PACK_ID, type PackManifest, type ResourceEntry } from '../src/types.ts';

function pack(id: string, resources: ResourceEntry[], name = id): PackManifest {
  return { id, name, resources };
}
function entry(id: string, type: ResourceEntry['type'], references: string[] = []): ResourceEntry {
  return { id, type, source: `assets/${id}.bin`, references };
}

test('基础包单独启用：所有资源由 base 提供', () => {
  const manifests = [
    pack(BASE_PACK_ID, [entry('tex-a', 'texture'), entry('scene-1', 'scene', ['tex-a'])]),
  ];
  const result = resolveMapping(manifests, []);
  assert.equal(result.issues.length, 0);
  assert.deepEqual([...result.mapping.keys()], ['scene-1', 'tex-a']); // 按 ID 排序
  assert.equal(result.mapping.get('tex-a')!.providerPack, BASE_PACK_ID);
});

test('同类型同 ID 条目按启用顺序后者覆盖前者', () => {
  const manifests = [
    pack(BASE_PACK_ID, [entry('tex-a', 'texture')]),
    pack('lang-zh', [entry('tex-a', 'texture')]),
    pack('lang-fr', [entry('tex-a', 'texture')]),
  ];
  const result = resolveMapping(manifests, ['lang-zh', 'lang-fr']);
  assert.equal(result.issues.length, 0);
  assert.equal(result.mapping.get('tex-a')!.providerPack, 'lang-fr');

  const reversed = resolveMapping(manifests, ['lang-fr', 'lang-zh']);
  assert.equal(reversed.mapping.get('tex-a')!.providerPack, 'lang-zh');
});

test('类型不同的替换被拒绝并指明冲突双方', () => {
  const manifests = [
    pack(BASE_PACK_ID, [entry('x', 'texture')]),
    pack('lang-zh', [entry('x', 'audio')]),
  ];
  const result = resolveMapping(manifests, ['lang-zh']);
  const issue = result.issues.find((i) => i.code === 'TYPE_MISMATCH_REPLACEMENT');
  assert.ok(issue);
  assert.match(issue.message, /lang-zh/);
  assert.match(issue.message, /audio/);
  assert.match(issue.message, /texture/);
  // 类型不合法时保留先生效条目
  assert.equal(result.mapping.get('x')!.type, 'texture');
  assert.equal(result.mapping.get('x')!.providerPack, BASE_PACK_ID);
});

test('包内重复 ID 报错并给出两条声明的位置', () => {
  const manifests = [
    pack(BASE_PACK_ID, [entry('dup', 'texture'), entry('dup', 'texture')]),
  ];
  const result = resolveMapping(manifests, []);
  const issue = result.issues.find((i) => i.code === 'DUPLICATE_ID_IN_PACK');
  assert.ok(issue);
  assert.match(issue.message, /第 0 条与第 1 条/);
});

test('缺失引用与指向停用包的引用给出不同错误码且点明引用来源', () => {
  const manifests = [
    pack(BASE_PACK_ID, [
      entry('scene-a', 'scene', ['ghost', 'sleeping']),
      entry('sleeping', 'texture'),
    ]),
    pack('lang-zh', [entry('sleeping', 'texture')]),
  ];
  // 只启用基础包：sleeping 由 base 提供，ghost 完全不存在
  const baseOnly = resolveMapping(manifests, []);
  const missing = baseOnly.issues.find((i) => i.code === 'MISSING_REFERENCE');
  assert.ok(missing);
  assert.equal(missing.resourceId, 'scene-a');
  assert.equal(missing.referenceId, 'ghost');

  // 构造停用包场景：base 的场景引用仅 lang-zh 提供的 ID
  const manifests2 = [
    pack(BASE_PACK_ID, [entry('scene-b', 'scene', ['zh-only'])]),
    pack('lang-zh', [entry('zh-only', 'texture')]),
  ];
  const disabled = resolveMapping(manifests2, []);
  const issue = disabled.issues.find((i) => i.code === 'REFERENCE_IN_DISABLED_PACK');
  assert.ok(issue);
  assert.equal(issue.referenceId, 'zh-only');
  assert.match(issue.message, /lang-zh/);
  assert.match(issue.message, /scene-b/);
  // 启用 lang-zh 后错误消失
  assert.equal(resolveMapping(manifests2, ['lang-zh']).issues.length, 0);
});

test('循环引用报错并给出完整环路径，自环也能发现', () => {
  const manifests = [
    pack(BASE_PACK_ID, [
      entry('cyc-a', 'scene', ['cyc-b']),
      entry('cyc-b', 'scene', ['cyc-c']),
      entry('cyc-c', 'scene', ['cyc-a']),
    ]),
  ];
  const result = resolveMapping(manifests, []);
  const issue = result.issues.find((i) => i.code === 'CYCLIC_REFERENCE');
  assert.ok(issue);
  assert.match(issue.message, /cyc-c/);
  assert.match(issue.message, /cyc-a -> cyc-b -> cyc-c -> cyc-a/);

  const selfLoop = resolveMapping(
    [pack(BASE_PACK_ID, [entry('self', 'scene', ['self'])])],
    [],
  );
  assert.ok(selfLoop.issues.some((i) => i.code === 'CYCLIC_REFERENCE'));
});

test('启用列表中的未知包与重复包分别报错', () => {
  const manifests = [pack(BASE_PACK_ID, [entry('a', 'texture')]), pack('lang-zh', [entry('a', 'texture')])];
  const result = resolveMapping(manifests, ['nope', 'lang-zh', 'lang-zh']);
  assert.ok(result.issues.some((i) => i.code === 'UNKNOWN_PACK_IN_ORDER'));
  assert.ok(result.issues.some((i) => i.code === 'DUPLICATE_PACK_IN_ORDER'));
});

test('缺少基础包时报 BASE_PACK_MISSING', () => {
  const result = resolveMapping([pack('lang-zh', [])], ['lang-zh']);
  assert.ok(result.issues.some((i) => i.code === 'BASE_PACK_MISSING'));
});

test('样例场景：启用 zh 但不启用 fr 时才出现隐藏引用错误', () => {
  const manifests = [
    pack(BASE_PACK_ID, [
      entry('tex-button', 'texture'),
      entry('scene-menu', 'scene', ['tex-button']),
    ]),
    pack('lang-zh', [
      entry('tex-button', 'texture'),
      entry('tex-promo', 'texture'),
      entry('scene-promo', 'scene', ['tex-promo', 'tex-flag-fr']),
    ]),
    pack('lang-fr', [entry('tex-flag-fr', 'texture')]),
  ];
  // 单独 zh：scene-promo 引用的 tex-flag-fr 位于停用包 fr
  const zhOnly = resolveMapping(manifests, ['lang-zh']);
  const hidden = zhOnly.issues.filter((i) => i.code === 'REFERENCE_IN_DISABLED_PACK');
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0]!.resourceId, 'scene-promo');
  assert.equal(hidden[0]!.referenceId, 'tex-flag-fr');
  // 同时启用 fr：错误消失
  assert.equal(resolveMapping(manifests, ['lang-zh', 'lang-fr']).issues.length, 0);
  // 不启用 zh：scene-promo 根本不加载，也不会报错
  assert.equal(resolveMapping(manifests, ['lang-fr']).issues.length, 0);
});

test('manifest 结构校验收窄非法 JSON', () => {
  const bad = validateManifestShape({ id: 'x', resources: [{ id: 'r' }] }, 'x');
  assert.ok(bad.issues.some((i) => i.code === 'INVALID_MANIFEST'));
  const good = validateManifestShape(
    { id: 'x', name: 'X', resources: [{ id: 'r', type: 'audio', source: 'r.wav' }] },
    'x',
  );
  assert.equal(good.issues.length, 0);
  assert.equal(good.manifest!.resources[0]!.id, 'r');
});
