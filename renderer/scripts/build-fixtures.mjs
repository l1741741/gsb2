// 从 src/fixtures.js 的同一套可重建夹具生成磁盘样例文件：
//   fixtures/<key>.json  —— 主格式（显式面编号、面组、单位）
//   fixtures/<key>.obj  —— 通用 OBJ（面按顺序编号，含 # unit 注释与 g 组）
// 运行：npm run build:fixtures
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAllFixtures } from '../src/fixtures.js';
import { meshToJson, meshToObj } from '../src/mesh.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'fixtures');
mkdirSync(outDir, { recursive: true });

const metas = buildAllFixtures();
const index = [
  '# 壁厚复核工具内置样例网格',
  '',
  '这些文件由 `src/fixtures.js` 程序化生成（`npm run build:fixtures`），',
  '每个夹具都带有已知答案探针，详见 `src/fixtures.js` 与 `tests/thickness.test.js`。',
  '',
  '| 文件 | 说明 | 单位 | 三角形数 | 校验 |',
  '| --- | --- | --- | --- | --- |',
];

for (const meta of metas) {
  const jsonPath = join(outDir, `${meta.key}.json`);
  const objPath = join(outDir, `${meta.key}.obj`);
  writeFileSync(jsonPath, meshToJson(meta.mesh), 'utf8');
  writeFileSync(objPath, meshToObj(meta.mesh), 'utf8');
  index.push(`| \`${meta.key}.json\` / \`.obj\` | ${meta.short} | ${meta.mesh.unit} | ${meta.mesh.faces.length} | ${meta.key === 'missing-box' ? '4 条开放边（预期）' : '闭合一致'} |`);
  console.log(`generated ${meta.key}: ${meta.mesh.faces.length} faces -> fixtures/${meta.key}.{json,obj}`);
}

writeFileSync(join(outDir, 'README.md'), `${index.join('\n')}\n`, 'utf8');
console.log(`fixture index written: fixtures/README.md (${metas.length} fixtures)`);
