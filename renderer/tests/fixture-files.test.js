import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { FIXTURE_ORDER, buildFixture } from '../src/fixtures.js';
import { parseMeshText } from '../src/mesh.js';
import { validateMesh } from '../src/validate.js';
import { measureThickness } from '../src/thickness.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, '..', 'fixtures');

// 磁盘上的 fixtures/*.json 必须与内置夹具同源、同答案：
// 这保证交付的“带面编号及单位的本地网格”文件可被解析并复核。
for (const key of FIXTURE_ORDER) {
  test(`fixtures/${key}.json 磁盘文件可解析且探针答案一致`, () => {
    const text = readFileSync(join(fixturesDir, `${key}.json`), 'utf8');
    const mesh = parseMeshText(text, { filename: `${key}.json` });
    assert.equal(mesh.unit, 'mm');
    assert.ok(mesh.faces.length > 0);
    const meta = buildFixture(key);
    assert.equal(mesh.faces.length, meta.mesh.faces.length, '磁盘文件与内置夹具面数一致');
    const validation = validateMesh(mesh);
    for (const probe of meta.probes) {
      // 探针面编号来自同源构建，JSON 保留同一编号。
      const r = measureThickness(mesh, {
        faceId: probe.faceId,
        point: probe.point,
        source: 'probe',
        label: probe.label,
      }, { validation });
      if (probe.expect.status === 'unavailable') {
        assert.equal(r.status, 'unavailable', `${probe.label} 应不可用`);
      } else {
        assert.equal(r.status, 'measured', `${probe.label}: ${r.messages.map((m) => m.message).join(';')}`);
        assert.ok(Math.abs(r.distance - probe.expect.distance) <= 1e-5 * Math.max(1, probe.expect.distance),
          `${probe.label}: 期望 ${probe.expect.distance}，实际 ${r.distance}`);
      }
    }
    if (key === 'missing-box') assert.equal(validation.counts.openEdges, 4);
    else assert.equal(validation.status, 'clean', `${key} 磁盘 JSON 应闭合`);
  });
}

test('fixtures/*.obj 同样可解析且面数一致', () => {
  for (const key of ['equal-box', 'eccentric-shell', 'pocket-block', 'wedge-prism', 'tetra-vertex']) {
    const text = readFileSync(join(fixturesDir, `${key}.obj`), 'utf8');
    const mesh = parseMeshText(text, { filename: `${key}.obj` });
    const meta = buildFixture(key);
    assert.equal(mesh.faces.length, meta.mesh.faces.length, `${key}.obj 面数`);
    assert.equal(mesh.unit, 'mm', `${key}.obj 单位注释`);
    const v = validateMesh(mesh);
    assert.equal(v.status, 'clean', `${key}.obj 往返拓扑: ${v.issues.map((i) => i.message).join('；')}`);
  }
});
