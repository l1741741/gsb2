// 生成 samples/*.castmesh.json（查看器“打开本地文件”也可直接使用这些文件）。
// 运行：npm run samples
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSampleDescriptors } from '../src/core/samples.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'samples');
mkdirSync(outDir, { recursive: true });

const samples = buildSampleDescriptors();
const index = [];
for (const sample of samples) {
  const file = `${sample.id}.castmesh.json`;
  writeFileSync(join(outDir, file), `${JSON.stringify(sample.descriptor, null, 2)}\n`, 'utf8');
  index.push({
    id: sample.id,
    file: `samples/${file}`,
    title: sample.title,
    units: sample.descriptor.units,
    faceCount: (sample.descriptor.indices ?? sample.descriptor.geometry?.indices).length / 3,
    nodeCount: sample.descriptor.instances?.length ?? 1,
    scenarios: sample.scenarios.length,
  });
  console.log(`wrote samples/${file}  (${(sample.descriptor.indices ?? sample.descriptor.geometry?.indices).length / 3} 三角面${sample.descriptor.instances ? ` × ${sample.descriptor.instances.length} 实例` : ''}, ${sample.scenarios.length} 场景)`);
}
writeFileSync(
  join(outDir, 'index.json'),
  `${JSON.stringify({ format: 'cast-coating-sample-index/1', generatedBy: 'tools/generate-samples.mjs', samples: index }, null, 2)}\n`,
  'utf8',
);
console.log(`wrote samples/index.json (${index.length} samples)`);
