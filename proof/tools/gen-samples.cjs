#!/usr/bin/env node
/* 重新生成 proof/samples/ 下的三张内置样例 PNG（确定性，无外部资源）。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ProofTextures = require('../js/textures.js');
const AlphaCodec = require('../js/codec.js');

const dir = path.join(__dirname, '..', 'samples');
fs.mkdirSync(dir, { recursive: true });

const targets = [
  [ProofTextures.makeStripHoleTexture(), 'strip-holes-512x128.png'],
  [ProofTextures.makeLastColumnSample(), 'last-column-9x5.png'],
  [ProofTextures.makeLastRowSample(), 'last-row-5x9.png']
];
for (const [img, name] of targets) {
  const png = AlphaCodec.encodePNG(img);
  fs.writeFileSync(path.join(dir, name), Buffer.from(png));
  console.log('wrote samples/' + name + ' (' + img.width + 'x' + img.height + ', ' + png.length + ' bytes)');
}
