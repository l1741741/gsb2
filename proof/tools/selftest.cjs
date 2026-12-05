#!/usr/bin/env node
/*
 * AlphaProof Node 验收自检：
 *   node tools/selftest.cjs   （或 npm test）
 * 不依赖第三方包：PNG 解码用 Node 内置 zlib 并手工反滤波；ZIP/PNG 编码走 js/codec.js。
 * 与页面内「内置验收自检」覆盖同一组关键断言，并额外做导出物解码闭环。
 */
'use strict';

const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const path = require('node:path');

const AlphaProof = require('../js/pipeline.js');
const ProofTextures = require('../js/textures.js');
const AlphaCodec = require('../js/codec.js');

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  ✗ ' + name + '\n    ' + (err && err.message ? err.message : err));
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  ✗ ' + name + '\n    ' + (err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err));
  }
}

// ---------- 最小 PNG 解码器（8bit RGBA / 其他常见色彩类型也按通道处理） ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function decodePNG(bytes) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) assert.equal(bytes[i], sig[i], 'PNG 签名错误');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (off < bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      assert.equal(bitDepth, 8, '测试只处理 8bit');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 4 ? 2 : -1;
  assert.ok(channels > 0, '不支持的 colorType=' + colorType);
  const inflated = zlib.inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b))));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = inflated[pos++];
    const line = y * stride;
    const prev = line - stride;
    for (let x = 0; x < stride; x++) {
      const cur = inflated[pos++];
      const left = x >= channels ? out[line + x - channels] : 0;
      const up = y > 0 ? out[prev + x] : 0;
      const ul = y > 0 && x >= channels ? out[prev + x - channels] : 0;
      let v;
      switch (filter) {
        case 0: v = cur; break;
        case 1: v = cur + left; break;
        case 2: v = cur + up; break;
        case 3: v = cur + ((left + up) >> 1); break;
        case 4: v = cur + paeth(left, up, ul); break;
        default: throw new Error('未知 PNG filter ' + filter);
      }
      out[line + x] = v & 255;
    }
  }
  return { width, height, channels, data: new Uint8Array(out) };
}

/** 朴素 floor 对半（丢弃奇数尾列/尾行），用于对照证明本工具的尾像素保留。 */
function naiveFloorChain(img, T) {
  const W = img.width, H = img.height;
  const ow = Math.floor(W / 2), oh = Math.floor(H / 2);
  let pass = 0;
  for (let oy = 0; oy < oh; oy++) {
    for (let ox = 0; ox < ow; ox++) {
      for (let sy = oy * 2; sy < oy * 2 + 2; sy++) {
        for (let sx = ox * 2; sx < ox * 2 + 2; sx++) {
          if (img.data[(sy * W + sx) * 4 + 3] >= T) pass++;
        }
      }
    }
  }
  return { ow, oh, pass };
}

console.log('\n[1] 尺寸链与边界（不等宽高 / 奇数 / 单边 1 像素）');
test('9×5 链为 9×5→5×3→3×2→2×1→1×1', () => {
  const sizes = AlphaProof.levelSizes(9, 5).map((s) => s.width + 'x' + s.height);
  assert.deepEqual(sizes, ['9x5', '5x3', '3x2', '2x1', '1x1']);
});
test('7×3 奇数链到 1×1', () => {
  const sizes = AlphaProof.levelSizes(7, 3).map((s) => s.width + 'x' + s.height);
  assert.deepEqual(sizes, ['7x3', '4x2', '2x1', '1x1']);
});
test('1×8 单边先到 1 后另一维继续', () => {
  const sizes = AlphaProof.levelSizes(1, 8).map((s) => s.width + 'x' + s.height);
  assert.deepEqual(sizes, ['1x8', '1x4', '1x2', '1x1']);
});
test('8×1 对称情形', () => {
  const sizes = AlphaProof.levelSizes(8, 1).map((s) => s.width + 'x' + s.height);
  assert.deepEqual(sizes, ['8x1', '4x1', '2x1', '1x1']);
});
test('1×1 只有一级', () => {
  assert.deepEqual(AlphaProof.levelSizes(1, 1), [{ width: 1, height: 1 }]);
});

console.log('\n[2] 9×5 末列样张（需求 5 的核心验收）');
const samp95 = ProofTextures.makeLastColumnSample();
test('样张几何与唯一通过区', () => {
  assert.equal(samp95.width, 9);
  assert.equal(samp95.height, 5);
  const ref = AlphaProof.referenceStats(samp95, 128);
  assert.equal(ref.passCount, 5);
  assert.equal(ref.total, 45);
  assert.ok(Math.abs(ref.ratio - 1 / 9) < 1e-12);
  for (let y = 0; y < 5; y++) {
    assert.equal(samp95.data[(y * 9 + 8) * 4 + 3], 255);
    assert.equal(samp95.data[(y * 9 + 0) * 4 + 3], 0);
  }
});
const proof95 = AlphaProof.buildProof(samp95, 128);
test('L1=5×3 且最后一列 3 个像素全部通过（末列计入覆盖率）', () => {
  const l1 = proof95.plain[1];
  assert.equal(l1.width, 5);
  assert.equal(l1.height, 3);
  let lastCol = 0;
  for (let y = 0; y < 3; y++) {
    const a = l1.data[(y * 5 + 4) * 4 + 3];
    if (a >= 128) lastCol++;
    assert.equal(a, 255, '末列 solo 保留应为 255，实际 ' + a);
  }
  assert.equal(lastCol, 3);
  assert.equal(proof95.stats.plain[1].passCount, 3);
});
test('朴素 floor 对半在同一图上得到 0 通过（反证尾列不可丢）', () => {
  const naive = naiveFloorChain(samp95, 128);
  assert.equal(naive.ow, 4);
  assert.equal(naive.oh, 2);
  assert.equal(naive.pass, 0);
});
test('末级尺寸 1×1，与统计报告和 manifest 一致', () => {
  const last = proof95.stats.plain[proof95.stats.plain.length - 1];
  assert.equal(last.width, 1);
  assert.equal(last.height, 1);
  assert.equal(proof95.sizes[proof95.sizes.length - 1].width, 1);
  const man = AlphaProof.buildManifest(proof95, { name: 'last-column-9x5.png' });
  const mLast = man.chains.plain[man.chains.plain.length - 1];
  assert.equal(mLast.width, 1);
  assert.equal(mLast.height, 1);
  assert.equal(mLast.passCount, last.passCount);
  assert.equal(man.threshold, 128);
  assert.ok(Math.abs(man.reference.ratio - 5 / 45) < 1e-12);
});
test('校正链每级通过数严格等于最接近整数；末级 1×1 取 0 并报告残差', () => {
  proof95.stats.corrected.forEach((r, i) => {
    assert.equal(r.passCount, r.closestCount, 'corrected L' + i + ' 未命中最近整数');
    assert.ok(Math.abs(r.errorPixels - r.quantizationErrorPixels) < 1e-12 || r.passCount === r.closestCount);
  });
  const cLast = proof95.stats.corrected[proof95.stats.corrected.length - 1];
  assert.equal(cLast.closestCount, 0);
  assert.equal(cLast.passCount, 0);
  assert.ok(Math.abs(cLast.targetCount - 1 / 9) < 1e-12);
  assert.ok(Math.abs(cLast.errorPixels - 1 / 9) < 1e-12);
});
test('普通链各级通过数序列为 5,3,2,1,1（信号沿链可追踪）', () => {
  assert.deepEqual(proof95.stats.plain.map((r) => r.passCount), [5, 3, 2, 1, 1]);
});

console.log('\n[3] 最后一行变体 5×9');
const rowSample = ProofTextures.makeLastRowSample();
const proofRow = AlphaProof.buildProof(rowSample, 128);
test('5×9 → 5×5? 实际 ceil 链 5×9→3×5→2×3→1×2→1×1；L1 最后一行全通过', () => {
  assert.deepEqual(proofRow.sizes.map((s) => s.width + 'x' + s.height), ['5x9', '3x5', '2x3', '1x2', '1x1']);
  const l1 = proofRow.plain[1]; // 3×5
  assert.equal(l1.width, 3);
  assert.equal(l1.height, 5);
  let lastRow = 0;
  for (let x = 0; x < 3; x++) {
    if (l1.data[((l1.height - 1) * l1.width + x) * 4 + 3] >= 128) lastRow++;
  }
  assert.equal(lastRow, 3);
});

console.log('\n[4] 颜色安全：透明区脏 RGB 不污染边缘');
test('2×1 红+洋红透明 → 1×1 输出纯红权重、alpha=128、蓝通道为 0', () => {
  const img = AlphaProof.createImage(2, 1);
  img.data.set([255, 0, 0, 255, 255, 0, 255, 0], 0);
  const out = AlphaProof.downsampleStep(img);
  assert.deepEqual(Array.from(out.data), [255, 0, 0, 128]);
});
test('全透明区块输出 RGB=0（保留脏 RGB 的源不被继承）', () => {
  const img = AlphaProof.createImage(2, 2);
  for (let p = 0; p < 4; p++) {
    const i = p * 4;
    img.data[i] = 12; img.data[i + 1] = 34; img.data[i + 2] = 56; img.data[i + 3] = 0;
  }
  const out = AlphaProof.downsampleStep(img);
  assert.deepEqual(Array.from(out.data), [0, 0, 0, 0]);
});
test('细条+圆孔贴图整条链无洋红污染像素', () => {
  const strip = ProofTextures.makeStripHoleTexture();
  const proof = AlphaProof.buildProof(strip, 128);
  let bad = 0;
  for (const chain of [proof.plain, proof.corrected]) {
    for (const img of chain) {
      for (let p = 0; p < img.width * img.height; p++) {
        const i = p * 4;
        if (img.data[i + 3] > 0 && img.data[i] > 200 && img.data[i + 1] < 80 && img.data[i + 2] > 200) bad++;
      }
    }
  }
  assert.equal(bad, 0);
  assert.ok(proof.reference.ratio > 0.1 && proof.reference.ratio < 0.6);
});

console.log('\n[5] 校正性质随阈值/尺寸的通用性');
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
test('多阈值 × 多尺寸：校正版每级通过数 == 最近整数，L0 与源一致', () => {
  const rnd = mulberry32(48300);
  const cases = [
    ProofTextures.makeStripHoleTexture(),
    ProofTextures.makeLastColumnSample(),
    ProofTextures.makeLastRowSample(),
    AlphaProof.createImage(13, 7, (() => {
      const d = new Uint8Array(13 * 7 * 4);
      for (let p = 0; p < 13 * 7; p++) {
        d[p * 4] = (rnd() * 256) | 0;
        d[p * 4 + 1] = (rnd() * 256) | 0;
        d[p * 4 + 2] = (rnd() * 256) | 0;
        d[p * 4 + 3] = (rnd() * 256) | 0;
      }
      return d;
    })()),
    AlphaProof.createImage(1, 1, new Uint8Array([200, 100, 50, 77]))
  ];
  const thresholds = [0, 1, 64, 127, 128, 200, 255];
  for (const src of cases) {
    for (const T of thresholds) {
      const proof = AlphaProof.buildProof(src, T);
      assert.deepEqual(proof.corrected[0].data, AlphaProof.normalizeImage(src).data, 'L0 必须等于原图');
      proof.stats.corrected.forEach((r, i) => {
        assert.equal(r.passCount, r.closestCount,
          `src=${src.width}x${src.height} T=${T} L${i}: pass=${r.passCount} closest=${r.closestCount}`);
      });
      // 阈值 0 时所有像素通过，参照比例必为 1
      if (T === 0) assert.equal(proof.reference.ratio, 1);
      // 阈值 255 时只有 alpha==255 通过
      if (T === 255) {
        const expect = AlphaProof.referenceStats(src, 255).passCount;
        assert.equal(proof.stats.plain[0].passCount, expect);
      }
    }
  }
});

console.log('\n[6] PNG 编码 / 解码与 ZIP 导出闭环');
test('encodePNG 产出合法 PNG 且 Node 解码后像素逐字节一致（含奇数尺寸）', () => {
  const imgs = [
    ProofTextures.makeLastColumnSample(),
    AlphaProof.createImage(3, 2, new Uint8Array([
      10, 20, 30, 0, 40, 50, 60, 255, 70, 80, 90, 128,
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
    ]))
  ];
  for (const img of imgs) {
    const png = AlphaCodec.encodePNG(img);
    assert.deepEqual(Array.from(png.subarray(0, 8)), Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const dec = decodePNG(Buffer.from(png));
    assert.equal(dec.width, img.width);
    assert.equal(dec.height, img.height);
    assert.deepEqual(Array.from(dec.data), Array.from(img.data));
  }
});
test('ZIP 打包→读回：条目名/内容/CRC 正确', () => {
  const files = [
    { name: 'manifest.json', bytes: new TextEncoder().encode('{"ok":true}') },
    { name: 'plain_L0_9x5.png', bytes: AlphaCodec.encodePNG(proof95.plain[0]) }
  ];
  const zip = AlphaCodec.createZip(files, { date: new Date(Date.UTC(2026, 0, 1)) });
  const entries = AlphaCodec.readZip(zip);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, 'manifest.json');
  assert.ok(entries[0].crcOk);
  assert.ok(entries[1].crcOk);
  assert.deepEqual(Array.from(entries[1].data), Array.from(files[1].bytes));
});
test('完整导出包经 decodePNG + proofFromExport 重建，清单核对零问题', () => {
  const man = AlphaProof.buildManifest(proof95, { name: 'last-column-9x5.png', kind: 'builtin-9x5' });
  const files = [];
  ['plain', 'corrected'].forEach((chain) => {
    proof95[chain].forEach((img, i) => {
      files.push({ name: man.chains[chain][i].png, bytes: AlphaCodec.encodePNG(img) });
    });
  });
  files.push({ name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(man)) });
  const zip = AlphaCodec.createZip(files, { date: new Date(Date.UTC(2026, 0, 1)) });
  const entries = AlphaCodec.readZip(zip);
  const byName = new Map();
  for (const en of entries) {
    if (!/\.png$/i.test(en.name)) continue;
    const dec = decodePNG(Buffer.from(en.data));
    assert.equal(dec.channels, 4);
    byName.set(en.name, { width: dec.width, height: dec.height, data: dec.data });
  }
  const { proof, issues } = AlphaProof.proofFromExport(man, byName);
  assert.equal(issues.length, 0, 'issues: ' + issues.join('；'));
  assert.equal(proof.plain.length, 5);
  assert.equal(proof.corrected.length, 5);
  assert.deepEqual(proof.stats.plain.map((r) => r.passCount), [5, 3, 2, 1, 1]);
  assert.deepEqual(proof.stats.corrected.map((r) => r.passCount), [5, 2, 1, 0, 0]);
});

// ---------- 异步收尾 ----------
(async () => {
  console.log('\n[7] 样例文件落盘（proof/samples/）');
  const fs = require('node:fs');
  const samplesDir = path.join(__dirname, '..', 'samples');
  fs.mkdirSync(samplesDir, { recursive: true });
  const strip = ProofTextures.makeStripHoleTexture();
  fs.writeFileSync(path.join(samplesDir, 'strip-holes-512x128.png'), Buffer.from(AlphaCodec.encodePNG(strip)));
  fs.writeFileSync(path.join(samplesDir, 'last-column-9x5.png'), Buffer.from(AlphaCodec.encodePNG(samp95)));
  fs.writeFileSync(path.join(samplesDir, 'last-row-5x9.png'), Buffer.from(AlphaCodec.encodePNG(rowSample)));
  console.log('  ✓ 已写出 strip-holes-512x128.png / last-column-9x5.png / last-row-5x9.png');

  console.log('\n========================================');
  if (failures.length === 0) {
    console.log('ALL TESTS PASSED — ' + passed + ' 组断言全部通过');
    process.exit(0);
  } else {
    console.log('FAILED — ' + failures.length + ' 组失败，' + passed + ' 组通过');
    for (const f of failures) console.log('  - ' + f.name + ': ' + (f.err && f.err.message));
    process.exit(1);
  }
})();
