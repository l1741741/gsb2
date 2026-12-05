// Regenerates the committed sample assets:
//   assets/mirrored-strip.obj  mirrored UV strip + UV-collapsed face
//   assets/defects.obj         strip + zero normal + out-of-range index
//   assets/ridges-normal.png   slanted ridge ("高低纹") tangent-space map
//   assets/flat-normal.png     flat (128,128,255) map

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mirroredStripOBJ, defectsOBJ } from '../src/sample-mesh.js';
import { createFlatNormalMap, heightToNormalMap, ridgeHeightField } from '../src/normalmap.js';
import { encodePNG } from './png.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const assets = join(root, 'assets');
mkdirSync(assets, { recursive: true });

writeFileSync(join(assets, 'mirrored-strip.obj'), mirroredStripOBJ());
writeFileSync(join(assets, 'defects.obj'), defectsOBJ());

const ridges = heightToNormalMap(256, ridgeHeightField({ frequency: 6, angle: Math.PI / 6 }), 2.5);
writeFileSync(join(assets, 'ridges-normal.png'), encodePNG(ridges.width, ridges.height, ridges.data));

const flat = createFlatNormalMap(64);
writeFileSync(join(assets, 'flat-normal.png'), encodePNG(flat.width, flat.height, flat.data));

console.log('assets written to', assets);
