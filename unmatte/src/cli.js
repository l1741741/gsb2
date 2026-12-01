#!/usr/bin/env node
// unmatte 命令行：
//   recover  两张合成图 + 已知底色 → RGBA PNG + 置信度/误差图 + JSON 报告
//   verify   对已有恢复结果做复合回检
//   selftest 自生成半透明素材，跑回合误差与输入扰动测试
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from './png.js';
import { parseColor, srgbToLinear } from './color.js';
import {
  recover, recomposeAndMeasure, confidenceMapRgb, uncertaintyMapRgb,
  summarizeReasons, IndistinctBackgroundError, DEFAULT_OPTIONS,
} from './recover.js';
import { makeDefaultAsset, perturb } from './synthetic.js';

const EXIT_OK = 0;
const EXIT_INDISTINCT = 2;   // 两底无法区分（需求第 4 条：明确停止）
const EXIT_USAGE = 64;
const EXIT_FAIL = 70;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function readRgba(file) {
  const png = decodePng(fs.readFileSync(file));
  return {
    width: png.width, height: png.height, rgba: png.data, gammaAssumed: png.gammaAssumed,
  };
}

function writePng(file, rgba, width, height, tagSrgb = true) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, encodePng(rgba, width, height, { tagSrgb }));
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

// --------------------------------------------------------------- recover
function cmdRecover(positionals, flags) {
  const [img1Path, img2Path, outPath] = positionals;
  if (!img1Path || !img2Path || !outPath) {
    throw new Error('用法: unmatte recover <图1.png> <图2.png> <输出.png> --bg1 #rrggbb --bg2 #rrggbb [选项]');
  }
  const bg1 = parseColor(required(flags, 'bg1'));
  const bg2 = parseColor(required(flags, 'bg2'));
  const opts = pickRecoveryOptions(flags);

  const a = readRgba(img1Path);
  const b = readRgba(img2Path);
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`两张图尺寸不一致：${a.width}x${a.height} vs ${b.width}x${b.height}（工具要求已对齐）`);
  }

  let rec;
  try {
    rec = recover(a.rgba, b.rgba, a.width, a.height, bg1, bg2, opts);
  } catch (e) {
    if (e instanceof IndistinctBackgroundError) {
      console.error(`[停止] ${e.message}`);
      process.exitCode = EXIT_INDISTINCT;
      return;
    }
    throw e;
  }

  writePng(outPath, rec.outRgba, a.width, a.height);
  const outDir = path.dirname(path.resolve(outPath));
  const base = path.basename(outPath).replace(/\.png$/i, '');
  const confPath = path.join(outDir, `${base}.confidence.png`);
  const uncertPath = path.join(outDir, `${base}.uncertainty.png`);
  writePng(confPath, confidenceMapRgb(rec), a.width, a.height, false);
  writePng(uncertPath, uncertaintyMapRgb(rec), a.width, a.height, false);

  const measure = recomposeAndMeasure(rec, a.rgba, b.rgba, {
    errorLsb: numFlag(flags, 'error-lsb', 2),
    topN: numFlag(flags, 'topn', 20),
  });
  writePng(path.join(outDir, `${base}.error-bg1.png`), measure.heat1, a.width, a.height, false);
  writePng(path.join(outDir, `${base}.error-bg2.png`), measure.heat2, a.width, a.height, false);
  writePng(path.join(outDir, `${base}.recomposed-bg1.png`), addOpaqueAlpha(measure.comp1), a.width, a.height);
  writePng(path.join(outDir, `${base}.recomposed-bg2.png`), addOpaqueAlpha(measure.comp2), a.width, a.height);

  const report = {
    tool: 'unmatte',
    colorSpace: opts.mode === 'linear'
      ? 'sRGB 编码输入；解码到线性光后做 Porter-Duff over，再编码回 sRGB'
      : 'sRGB 编码输入；Porter-Duff over 直接作用于编码值（浏览器/CSS 默认模型）',
    assumptions: {
      observationModel: 'C_i = alpha*F + (1-alpha)*B_i，F 为直色（straight alpha），叠图值不等于原色',
      measurementNoiseStdLsb: opts.noiseLsb,
      backgroundSeparationFloorLsb: opts.sepFloorLsb,
      backgrounds: { bg1, bg2 },
      inputGamma: [a.gammaAssumed, b.gammaAssumed],
    },
    output: outPath,
    dimensions: { width: a.width, height: a.height },
    backgroundSeparationLsb: rec.sepEnc,
    informativeChannels: rec.informativeCh,
    flattenedAlphaInputPixels: rec.flattenedAlpha,
    ...summarizeReasons(rec),
    recomposition: measure.stats,
    files: {
      confidence: confPath,
      uncertainty: uncertPath,
      errorMapBg1: path.join(outDir, `${base}.error-bg1.png`),
      errorMapBg2: path.join(outDir, `${base}.error-bg2.png`),
      recomposedBg1: path.join(outDir, `${base}.recomposed-bg1.png`),
      recomposedBg2: path.join(outDir, `${base}.recomposed-bg2.png`),
    },
  };
  const reportPath = path.join(outDir, `${base}.report.json`);
  writeJson(reportPath, report);

  console.log(`恢复完成: ${outPath}`);
  console.log(`  置信度 high/medium/low = ${summarizeReasons(rec).confidencePixelCounts.high}/`
    + `${summarizeReasons(rec).confidencePixelCounts.medium}/`
    + `${summarizeReasons(rec).confidencePixelCounts.low} 像素`);
  console.log(`  复合回检 RMS=${measure.stats.rmsLsb.toFixed(3)} LSB, max=${measure.stats.maxAbsLsb} LSB, `
    + `超阈像素=${measure.stats.errorPixelCount}（阈值 ${measure.stats.errorThresholdLsb} LSB）`);
  console.log(`  报告: ${reportPath}`);
}

function addOpaqueAlpha(rgb) {
  const out = new Uint8Array((rgb.length / 3) * 4);
  for (let i = 0; i < rgb.length / 3; i++) {
    out[i * 4] = rgb[i * 3];
    out[i * 4 + 1] = rgb[i * 3 + 1];
    out[i * 4 + 2] = rgb[i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return out;
}

function required(flags, key) {
  if (flags[key] === undefined) throw new Error(`缺少必需参数 --${key}`);
  return flags[key];
}

function numFlag(flags, key, dflt) {
  return flags[key] === undefined ? dflt : Number(flags[key]);
}

function pickRecoveryOptions(flags) {
  const o = { ...DEFAULT_OPTIONS };
  if (flags.mode) o.mode = flags.mode;
  if (flags['noise-lsb'] !== undefined) o.noiseLsb = Number(flags['noise-lsb']);
  if (flags['sep-floor-lsb'] !== undefined) o.sepFloorLsb = Number(flags['sep-floor-lsb']);
  if (flags['residual-lsb'] !== undefined) o.residualLsb = Number(flags['residual-lsb']);
  if (flags['eps-stable'] !== undefined) o.epsStable = Number(flags['eps-stable']);
  if (flags['allow-indistinct']) o.allowIndistinct = true;
  return o;
}

// --------------------------------------------------------------- verify
function cmdVerify(positionals, flags) {
  const [recoveredPath, img1Path, img2Path] = positionals;
  if (!recoveredPath || !img1Path || !img2Path) {
    throw new Error('用法: unmatte verify <恢复.png> <图1.png> <图2.png> --bg1 #rrggbb --bg2 #rrggbb');
  }
  const mode = flags.mode || 'srgb';
  const bg1 = parseColor(required(flags, 'bg1'));
  const bg2 = parseColor(required(flags, 'bg2'));
  const recPng = readRgba(recoveredPath);
  const a = readRgba(img1Path);
  const b = readRgba(img2Path);

  // 把 8-bit 恢复结果作为新的“真值”重跑一次复合回检
  const pseudo = recover(a.rgba, b.rgba, a.width, a.height, bg1, bg2, pickRecoveryOptions(flags));
  for (let i = 0; i < a.width * a.height; i++) {
    pseudo.alphaF[i] = recPng.rgba[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) {
      const v = recPng.rgba[i * 4 + c] / 255;
      pseudo.fRgb[i * 3 + c] = mode === 'linear' ? srgbToLinear(v) : v;
    }
  }
  const measure = recomposeAndMeasure(pseudo, a.rgba, b.rgba, {
    errorLsb: numFlag(flags, 'error-lsb', 2),
  });
  const outDir = flags.out || path.dirname(path.resolve(recoveredPath));
  writePng(path.join(outDir, 'verify.error-bg1.png'), measure.heat1, a.width, a.height, false);
  writePng(path.join(outDir, 'verify.error-bg2.png'), measure.heat2, a.width, a.height, false);
  writeJson(path.join(outDir, 'verify.report.json'), {
    recovered: recoveredPath, mode, backgrounds: { bg1, bg2 }, ...measure.stats,
  });
  console.log(`验证完成 RMS=${measure.stats.rmsLsb.toFixed(3)} LSB max=${measure.stats.maxAbsLsb} LSB`);
}

// --------------------------------------------------------------- selftest
async function cmdSelftest(flags) {
  const outDir = path.resolve(flags.out || './.selftest-out');
  fs.mkdirSync(outDir, { recursive: true });
  const seed = Number(flags.seed || 45212);
  const results = [];

  function runCase(name, mode, perturbOpts, extraOpts = {}) {
    const asset = makeDefaultAsset(mode);
    const p1 = perturb(asset.comp1, asset.width, asset.height, seed, perturbOpts);
    const p2 = perturb(asset.comp2, asset.width, asset.height, seed + 1, perturbOpts.patch ? {} : perturbOpts);
    const dir = path.join(outDir, name);
    fs.mkdirSync(dir, { recursive: true });
    writePng(path.join(dir, 'input-bg1.png'), p1, asset.width, asset.height);
    writePng(path.join(dir, 'input-bg2.png'), p2, asset.width, asset.height);
    writePng(path.join(dir, 'truth.png'), asset.truthRgba, asset.width, asset.height);

    let stopped = null;
    let rec = null;
    try {
      rec = recover(p1, p2, asset.width, asset.height, asset.bg1, asset.bg2, { mode, ...extraOpts });
    } catch (e) {
      if (e instanceof IndistinctBackgroundError) stopped = e.message;
      else throw e;
    }
    if (stopped) {
      results.push({ name, stopped });
      return { asset, stopped };
    }

    writePng(path.join(dir, 'recovered.png'), rec.outRgba, asset.width, asset.height);
    writePng(path.join(dir, 'confidence.png'), confidenceMapRgb(rec), asset.width, asset.height, false);
    const measure = recomposeAndMeasure(rec, p1, p2);
    writePng(path.join(dir, 'error-bg1.png'), measure.heat1, asset.width, asset.height, false);
    writePng(path.join(dir, 'error-bg2.png'), measure.heat2, asset.width, asset.height, false);

    // 与真值对比（仅在 α>0 区域比 RGB；α 全通道独立比较）
    let alphaAbsSum = 0, alphaMax = 0, rgbAbsSum = 0, rgbCnt = 0, rgbMax = 0;
    let transparentPremult = 0, transparentCount = 0;
    let fringeErrSum = 0, fringeRecSum = 0, fringeTrueSum = 0, fringeCount = 0;
    for (let i = 0; i < asset.width * asset.height; i++) {
      const aTrue = asset.canvas.alpha[i];
      const aRec = rec.alphaF[i];
      alphaAbsSum += Math.abs(aTrue - aRec);
      alphaMax = Math.max(alphaMax, Math.abs(aTrue - aRec));
      if (aTrue > 1 / 255) {
        for (let c = 0; c < 3; c++) {
          const t = asset.canvas.rgb[i * 3 + c];
          const r = rec.fRgb[i * 3 + c];
          rgbAbsSum += Math.abs(t - r);
          rgbMax = Math.max(rgbMax, Math.abs(t - r));
          rgbCnt++;
        }
      }
      // 彩边口径 1：真值全透明处，恢复结果的 premultiplied 能量必须为 0
      if (aTrue === 0) {
        transparentCount++;
        for (let c = 0; c < 3; c++) transparentPremult += aRec * rec.fRgb[i * 3 + c];
      }
      // 彩边口径 2：近透明边缘处，测“超出真值的伪影能量”，而非边缘本身的真实颜色
      if (aTrue > 0 && aTrue < 0.06) {
        fringeCount++;
        for (let c = 0; c < 3; c++) {
          const pTrue = aTrue * asset.canvas.rgb[i * 3 + c];
          const pRec = aRec * rec.fRgb[i * 3 + c];
          fringeTrueSum += pTrue;
          fringeRecSum += pRec;
          fringeErrSum += Math.abs(pRec - pTrue);
        }
      }
    }
    const n = asset.width * asset.height;
    const summary = summarizeReasons(rec);
    const result = {
      name,
      mode,
      perturbation: perturbOpts,
      truthAlphaMae: alphaAbsSum / n,
      truthAlphaMaxAbs: alphaMax,
      truthRgbMae: rgbAbsSum / Math.max(1, rgbCnt),
      truthRgbMaxAbs: rgbMax,
      recomposeRmsLsb: measure.stats.rmsLsb,
      recomposeMaxLsb: measure.stats.maxAbsLsb,
      errorPixelCount: measure.stats.errorPixelCount,
      transparentPremultipliedEnergy: transparentPremult,
      fringeTruthPremult: fringeCount ? fringeTrueSum / fringeCount : 0,
      fringeRecoveredPremult: fringeCount ? fringeRecSum / fringeCount : 0,
      fringeArtifactPremult: fringeCount ? fringeErrSum / fringeCount : 0,
      lowConfidencePixels: summary.confidencePixelCounts.low,
      reasons: summary.reasonPixelCounts,
    };
    results.push(result);
    return { asset, rec, result };
  }

  // 1) 干净基线：仅 8-bit 量化
  const clean = runCase('01-clean-srgb', 'srgb', {});
  // 2) 测量噪声
  const noisy = runCase('02-noise', 'srgb', { gaussLsb: 1.2 });
  // 3) 压色（banding 4 级）
  const banded = runCase('03-banding', 'srgb', { banding: 4 });
  // 4) 矛盾块：图1局部注入 +8/-6/+4 漂移，必须被低置信度标出
  const conflict = runCase('04-conflict-patch', 'srgb', {
    patch: { x: 24, y: 18, w: 14, h: 12, shift: [8, -6, 4] },
  });
  // 5) 线性光模型
  const linear = runCase('05-linear', 'linear', { gaussLsb: 0.8 });
  // 6) 底色不可区分：必须硬停止
  {
    const asset = makeDefaultAsset('srgb');
    let stopped = null;
    try {
      recover(asset.comp1, asset.comp2, asset.width, asset.height, [128, 128, 128], [129, 128, 128]);
    } catch (e) {
      if (e instanceof IndistinctBackgroundError) stopped = e.message;
    }
    results.push({ name: '06b-indistinct-near-equal-bg', stopped });
  }

  // 7) PNG 编解码往返
  {
    const asset = makeDefaultAsset('srgb');
    const bytes = encodePng(asset.truthRgba, asset.width, asset.height);
    const back = decodePng(bytes);
    let mismatches = 0;
    for (let i = 0; i < asset.truthRgba.length; i++) {
      if (back.data[i] !== asset.truthRgba[i]) mismatches++;
    }
    results.push({ name: '07-png-roundtrip', byteMismatches: mismatches });
  }

  // 8) 空图层（完全透明输入）：α=0 且不冒彩边
  {
    const w = 32, h = 24;
    const empty1 = new Uint8Array(w * h * 4).fill(255);
    const empty2 = new Uint8Array(w * h * 4).fill(255);
    for (let i = 0; i < w * h; i++) {
      [245, 246, 248].forEach((v, c) => { empty1[i * 4 + c] = v; });
      [24, 26, 32].forEach((v, c) => { empty2[i * 4 + c] = v; });
    }
    const rec = recover(empty1, empty2, w, h, [245, 246, 248], [24, 26, 32]);
    const allZeroAlpha = rec.alphaF.every((v) => v === 0);
    const allZeroRgb = rec.outRgba.every((v, idx) => idx % 4 === 3 || v === 0);
    results.push({ name: '08-empty-layer', allZeroAlpha, allZeroRgb });
  }

  writeJson(path.join(outDir, 'selftest-report.json'), { seed, results });

  // ------------------------------------------------ 断言
  const get = (nm) => results.find((r) => r.name === nm);
  const checks = [];
  const check = (name, cond, detail) => {
    checks.push({ name, pass: !!cond, detail: detail || '' });
    if (!cond) console.error(`  ✗ ${name} ${detail || ''}`);
  };

  const c1 = get('01-clean-srgb');
  check('干净基线 α MAE ≤ 0.01', c1.truthAlphaMae <= 0.01, c1.truthAlphaMae.toFixed(4));
  check('干净基线 RGB MAE ≤ 0.02', c1.truthRgbMae <= 0.02, c1.truthRgbMae.toFixed(4));
  check('干净基线复合 RMS ≤ 0.6 LSB（量化下界附近）', c1.recomposeRmsLsb <= 0.6, c1.recomposeRmsLsb.toFixed(3));
  check('干净基线复合 max ≤ 1 LSB', c1.recomposeMaxLsb <= 1, String(c1.recomposeMaxLsb));
  check('全透明像素 premultiplied 能量为 0（无彩边）', c1.transparentPremultipliedEnergy === 0);
  check('近透明边缘伪影能量 ≤ 0.005（真实边缘色不算伪影）',
    c1.fringeArtifactPremult <= 0.005, c1.fringeArtifactPremult.toFixed(4));

  const c2 = get('02-noise');
  check('噪声扰动 α MAE ≤ 0.03', c2.truthAlphaMae <= 0.03, c2.truthAlphaMae.toFixed(4));
  check('噪声扰动复合 RMS ≤ 1.5 LSB', c2.recomposeRmsLsb <= 1.5, c2.recomposeRmsLsb.toFixed(3));
  check('噪声扰动不产生彩边（边缘伪影 ≤ 0.01）',
    c2.fringeArtifactPremult <= 0.01, c2.fringeArtifactPremult.toFixed(4));

  const c3 = get('03-banding');
  check('压色场景存在低/中置信度标记', c3.lowConfidencePixels > 0 || Object.values(c3.reasons).some((v) => v > 0));
  check('压色场景 α MAE ≤ 0.05', c3.truthAlphaMae <= 0.05, c3.truthAlphaMae.toFixed(4));

  const c4 = get('04-conflict-patch');
  check('矛盾块被低置信度标出（low 像素 > 0）', c4.lowConfidencePixels > 0, `low=${c4.lowConfidencePixels}`);
  check('矛盾原因位命中（ALPHA_RANGE/ALPHA_DISAGREE/RESIDUAL）',
    c4.reasons.ALPHA_RANGE + c4.reasons.ALPHA_DISAGREE + c4.reasons.RESIDUAL > 0);

  const c5 = get('05-linear');
  check('linear 模式 α MAE ≤ 0.03', c5.truthAlphaMae <= 0.03, c5.truthAlphaMae.toFixed(4));
  check('linear 模式复合 RMS ≤ 1.2 LSB', c5.recomposeRmsLsb <= 1.2, c5.recomposeRmsLsb.toFixed(3));

  check('近似同底色触发硬停止', !!get('06b-indistinct-near-equal-bg').stopped);
  check('PNG 往返零字节误差', get('07-png-roundtrip').byteMismatches === 0);
  check('空图层 α 全为 0', get('08-empty-layer').allZeroAlpha);
  check('空图层 RGB 全为 0（不冒彩边）', get('08-empty-layer').allZeroRgb);

  const passed = checks.filter((c) => c.pass).length;
  console.log(`\n自测 ${passed}/${checks.length} 通过（产物目录: ${outDir}）`);
  for (const c of checks) console.log(`  ${c.pass ? '✓' : '✗'} ${c.name}${c.pass && c.detail ? ` (${c.detail})` : ''}`);
  writeJson(path.join(outDir, 'selftest-checks.json'), { passed, total: checks.length, checks });
  if (passed !== checks.length) process.exitCode = EXIT_FAIL;
}

// --------------------------------------------------------------- main
function usage() {
  console.log(`unmatte — 双底图 RGBA 恢复工具

用法:
  unmatte recover <图1.png> <图2.png> <输出.png> --bg1 #rrggbb --bg2 #rrggbb [选项]
  unmatte verify  <恢复.png> <图1.png> <图2.png> --bg1 #rrggbb --bg2 #rrggbb [--out 目录]
  unmatte selftest [--out 目录] [--seed N]

recover 选项:
  --mode srgb|linear       复合模型（默认 srgb；linear=线性光物理模型）
  --noise-lsb F            测量噪声标准差，默认 0.5 LSB
  --sep-floor-lsb F        底色可辨识下限，默认 3 LSB
  --residual-lsb F         复合残差告警阈值，默认 2 LSB
  --eps-stable F           近透明稳色区 α 上限，默认 0.02
  --allow-indistinct       底色不可区分时放行（默认硬停止，退出码 2）
  --error-lsb F            误差图/统计阈值，默认 2
  --topn N                 报告中误差区域与最差像素数量，默认 20

退出码: 0 成功 / 2 底色无法区分 / 64 参数错误 / 70 自测失败`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positionals, flags } = parseArgs(rest);
  try {
    switch (cmd) {
      case 'recover':
        cmdRecover(positionals, flags);
        break;
      case 'verify':
        await cmdVerify(positionals, flags);
        break;
      case 'selftest':
        await cmdSelftest(flags);
        break;
      case undefined:
      case '--help':
      case '-h':
        usage();
        break;
      default:
        throw new Error(`未知子命令: ${cmd}`);
    }
  } catch (e) {
    console.error(`错误: ${e.message}`);
    process.exitCode = EXIT_USAGE;
  }
}

main();
