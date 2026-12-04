// 生成 demo/sample-scene.json 的 CLI 入口。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { generateScene } from './generate-sample.js';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'demo', 'sample-scene.json');
const scene = generateScene();
writeFileSync(target, `${JSON.stringify(scene, null, 2)}\n`, 'utf8');
console.log(`wrote ${target} (${scene.triangles.length} triangles, ${scene.anchors.length} anchors)`);
