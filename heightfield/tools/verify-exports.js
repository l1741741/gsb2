import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodePng } from '../src/png.js';

const dir = process.argv[2];
const entries = await readdir(dir);
for (const name of entries.filter((file) => file.endsWith('.png'))) {
  const decoded = await decodePng(await readFile(join(dir, name)));
  console.log(name, `${decoded.width}x${decoded.height}`, `colorType=${decoded.colorType}`, `bitDepth=${decoded.bitDepth}`);
}
const params = JSON.parse(await readFile(join(dir, 'steps-params.json'), 'utf8'));
console.log('\nparams keys:', Object.keys(params).join(', '));
console.log('view:', JSON.stringify(params.view, null, 2));
console.log('legend:', params.classificationLegend.map((item) => item.name).join(', '));
