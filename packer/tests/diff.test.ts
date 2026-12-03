import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffManifests } from '../src/diff.ts';
import type { OutputManifest, OutputManifestEntry } from '../src/types.ts';

function entry(partial: Partial<OutputManifestEntry> & { id: string; providerPack: string }): OutputManifestEntry {
  return {
    type: 'texture',
    path: `packs/${partial.providerPack}/${partial.id}.png`,
    sha256: `hash-${partial.providerPack}-${partial.id}`,
    size: 10,
    references: [],
    ...partial,
  };
}

function manifest(enabledPacks: string[], resources: OutputManifestEntry[]): OutputManifest {
  return { enabledPacks, resources };
}

test('差异分类：新增、移除、换提供包、不变', () => {
  const a = manifest(['base'], [
    entry({ id: 'keep', providerPack: 'base' }),
    entry({ id: 'swapped', providerPack: 'base' }),
    entry({ id: 'only-a', providerPack: 'base' }),
  ]);
  const b = manifest(['base', 'lang-zh'], [
    entry({ id: 'keep', providerPack: 'base' }),
    entry({ id: 'swapped', providerPack: 'lang-zh' }),
    entry({ id: 'only-b', providerPack: 'lang-zh' }),
  ]);
  const diff = diffManifests(a, b);
  const byId = new Map(diff.entries.map((e) => [e.id, e]));

  assert.equal(byId.get('only-b')!.status, 'added');
  assert.equal(byId.get('only-a')!.status, 'removed');
  assert.equal(byId.get('swapped')!.status, 'provider-changed');
  assert.equal(byId.get('swapped')!.packA, 'base');
  assert.equal(byId.get('swapped')!.packB, 'lang-zh');
  assert.equal(byId.get('keep')!.status, 'unchanged');

  // keep 两边哈希相同，进入 sameContentIds；swapped 哈希不同，不进入
  assert.deepEqual(diff.sameContentIds, ['keep']);
});

test('换了提供包但字节内容相同：标记 provider-changed 且 sameContent=true', () => {
  const sameHash = 'same-bytes';
  const a = manifest(['base'], [entry({ id: 'x', providerPack: 'base', sha256: sameHash })]);
  const b = manifest(['base', 'lang-zh'], [entry({ id: 'x', providerPack: 'lang-zh', sha256: sameHash })]);
  const diff = diffManifests(a, b);
  const row = diff.entries[0]!;
  assert.equal(row.status, 'provider-changed');
  assert.equal(row.sameContent, true);
  assert.deepEqual(diff.sameContentIds, ['x']);
});

test('样例组合的差异：zh 替换按钮、新增 promo，fr 再换音效', () => {
  // 直接用结构化夹具表达两个合法配置的输出 manifest
  const baseOnly = manifest([], [
    entry({ id: 'scene-menu', type: 'scene', providerPack: 'base' }),
    entry({ id: 'sfx-click', type: 'audio', providerPack: 'base' }),
    entry({ id: 'tex-button', providerPack: 'base' }),
    entry({ id: 'tex-logo', providerPack: 'base' }),
  ]);
  const withZhFr = manifest(['lang-zh', 'lang-fr'], [
    entry({ id: 'scene-menu', type: 'scene', providerPack: 'base' }),
    entry({ id: 'scene-promo', type: 'scene', providerPack: 'lang-zh' }),
    entry({ id: 'sfx-click', type: 'audio', providerPack: 'lang-fr' }),
    entry({ id: 'tex-button', providerPack: 'lang-zh' }),
    entry({ id: 'tex-flag-fr', providerPack: 'lang-fr' }),
    entry({ id: 'tex-logo', providerPack: 'base' }),
    entry({ id: 'tex-promo', providerPack: 'lang-zh' }),
  ]);
  const diff = diffManifests(baseOnly, withZhFr);
  const statuses = Object.fromEntries(diff.entries.map((e) => [e.id, e.status]));
  assert.equal(statuses['scene-promo'], 'added');
  assert.equal(statuses['tex-promo'], 'added');
  assert.equal(statuses['tex-flag-fr'], 'added');
  assert.equal(statuses['tex-button'], 'provider-changed');
  assert.equal(statuses['sfx-click'], 'provider-changed');
  assert.equal(statuses['tex-logo'], 'unchanged');
  assert.equal(statuses['scene-menu'], 'unchanged');
  assert.ok(!('removed' in Object.values(statuses)));
});
