#!/usr/bin/env node
// 离线法线贴图工具的命令行入口（Node 20+，无第三方依赖）。
//
// 子命令：
//   generate  从高度 PNG 导出 GL/DX 两种约定的法线图与灯光预览
//   compare   同时计算 tile（环绕铺贴）与 clamp（夹边）两套结果并给接缝统计
//   patterns  生成平面/斜坡/跨缝波形验证图形，并做解析数值自检
//
// 实物尺寸与高度范围必须使用同一物理单位（如 mm）；工具只依赖它们的比值。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { decodePng, encodePng } from './png-codec.js';
import { deflate, inflate } from './node-zlib.js';
import { decodeHeightfield, encodeGrayHeightfield } from './heightfield.js';
import {
  EDGE_TILE,
  EDGE_CLAMP,
  CONVENTION_GL,
  CONVENTION_DX,
  computeNormals,
  encodeNormalMap,
  litPreview,
  lightDirectionGL,
  repeatImage,
  compareSeams,
} from './normalmap.js';
import { planePattern, rampPattern, wavePattern } from './patterns.js';

function printUsage() {
  console.log(`用法：
  node src/cli.js generate <高度图.png> --size <实物宽>x<实物高> --range <最低>:<最高>
         [--edge tile|clamp] [--light <方位角>:<仰角>] [--out <目录>]
  node src/cli.js compare <高度图.png> --size <实物宽>x<实物高> --range <最低>:<最高>
         [--light <方位角>:<仰角>] [--out <目录>]
  node src/cli.js patterns [--out <目录>]

说明：
  --size   样品实物宽高，单位与 --range 相同（如 mm），形如 300x200
  --range  高度图灰度 0..255 对应的实物高度范围，形如 0:12（mm）
  --edge   tile=环绕铺贴（默认，接缝连续）；clamp=夹边非平铺
  --light  预览光方向，方位角:仰角（度）。方位角 0=正上、顺时针，默认 315:45
  --out    输出目录，默认当前目录

输出约定：
  *.normal-gl.png  GL 风格（Y 向上）：Blender GLSL / Unity / three.js / glTF
  *.normal-dx.png  DX 风格（Y 向下）：DirectX / Unreal 默认；仅 G 通道反相`);
}

function parseSize(value) {
  const match = /^([0-9.]+)x([0-9.]+)$/i.exec(value);
  if (!match) throw new Error(`--size 格式应为 宽x高，收到：${value}`);
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) throw new Error('--size 的宽高必须为正数');
  return { width, height };
}

function parseRange(value) {
  const parts = value.split(':');
  if (parts.length !== 2) throw new Error(`--range 格式应为 最低:最高，收到：${value}`);
  const min = Number(parts[0]);
  const max = Number(parts[1]);
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) {
    throw new Error('--range 必须是有限数值且 max 严格大于 min');
  }
  return [min, max];
}

function parseLight(value) {
  const parts = value.split(':');
  if (parts.length !== 2) throw new Error(`--light 格式应为 方位角:仰角，收到：${value}`);
  const azimuth = Number(parts[0]);
  const elevation = Number(parts[1]);
  if (!Number.isFinite(azimuth) || !Number.isFinite(elevation)) {
    throw new Error('--light 的方位角与仰角必须是数值');
  }
  if (elevation < 0 || elevation > 90) throw new Error('--light 仰角应在 0..90 度之间');
  return { azimuth, elevation };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`参数 --${key} 缺少取值`);
      }
      flags[key] = next;
      i += 1;
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

async function writePng(filePath, image) {
  const bytes = await encodePng(image, deflate);
  await writeFile(filePath, bytes);
  console.log(`  已写出 ${filePath}（${image.width}x${image.height}）`);
}

function printSeamStats(stats) {
  console.log('  接缝法线差异（tile vs clamp，GL 法线三分量绝对差之和）：');
  for (const [name, stat] of Object.entries(stats)) {
    console.log(`    ${name.padEnd(6)} 最大 ${stat.maxAbs.toFixed(4)}  平均 ${stat.meanAbs.toFixed(4)}  格数 ${stat.cells}`);
  }
}

async function loadHeightfield(inputPath, physicalSize, heightRange) {
  const bytes = new Uint8Array(await readFile(inputPath));
  const image = await decodePng(bytes, inflate);
  const field = decodeHeightfield(image, { heightRange });
  const invalid = field.width * field.height - field.valid.reduce((sum, v) => sum + v, 0);
  console.log(`  输入 ${inputPath}：${field.width}x${field.height} 像素，`
    + `实物 ${physicalSize.width}x${physicalSize.height}，`
    + `像素间距 ${(physicalSize.width / field.width).toFixed(4)}x`
    + `${(physicalSize.height / field.height).toFixed(4)}，`
    + `无数据格 ${invalid}`);
  return field;
}

async function runGenerate(args) {
  const { positional, flags } = parseArgs(args);
  const inputPath = positional[0];
  if (!inputPath) throw new Error('generate 需要一个高度图 PNG 路径');
  if (!flags.size) throw new Error('缺少 --size 实物宽高');
  if (!flags.range) throw new Error('缺少 --range 高度范围');
  const physicalSize = parseSize(flags.size);
  const heightRange = parseRange(flags.range);
  const edgeMode = flags.edge ?? EDGE_TILE;
  if (edgeMode !== EDGE_TILE && edgeMode !== EDGE_CLAMP) {
    throw new Error("--edge 只能是 tile 或 clamp");
  }
  const lightAngle = parseLight(flags.light ?? '315:45');
  const outDir = flags.out ?? '.';
  await mkdir(outDir, { recursive: true });
  const base = path.basename(inputPath, path.extname(inputPath));

  console.log('generate：');
  const field = await loadHeightfield(inputPath, physicalSize, heightRange);
  const normals = computeNormals(field, { physicalSize, edgeMode });
  const light = lightDirectionGL(lightAngle.azimuth, lightAngle.elevation);

  await writePng(path.join(outDir, `${base}.normal-gl.png`), encodeNormalMap(normals, CONVENTION_GL));
  await writePng(path.join(outDir, `${base}.normal-dx.png`), encodeNormalMap(normals, CONVENTION_DX));
  await writePng(
    path.join(outDir, `${base}.lit-${edgeMode}.png`),
    litPreview(normals, { light }),
  );
  console.log(`  灯光预览光方向：方位角 ${lightAngle.azimuth}°、仰角 ${lightAngle.elevation}°（edge=${edgeMode}）`);
}

async function runCompare(args) {
  const { positional, flags } = parseArgs(args);
  const inputPath = positional[0];
  if (!inputPath) throw new Error('compare 需要一个高度图 PNG 路径');
  if (!flags.size) throw new Error('缺少 --size 实物宽高');
  if (!flags.range) throw new Error('缺少 --range 高度范围');
  const physicalSize = parseSize(flags.size);
  const heightRange = parseRange(flags.range);
  const lightAngle = parseLight(flags.light ?? '315:45');
  const outDir = flags.out ?? '.';
  await mkdir(outDir, { recursive: true });
  const base = path.basename(inputPath, path.extname(inputPath));

  console.log('compare（tile 环绕铺贴 vs clamp 夹边非平铺）：');
  const field = await loadHeightfield(inputPath, physicalSize, heightRange);
  const tileNormals = computeNormals(field, { physicalSize, edgeMode: EDGE_TILE });
  const clampNormals = computeNormals(field, { physicalSize, edgeMode: EDGE_CLAMP });
  const light = lightDirectionGL(lightAngle.azimuth, lightAngle.elevation);

  await writePng(path.join(outDir, `${base}.normal-gl.tile.png`), encodeNormalMap(tileNormals, CONVENTION_GL));
  await writePng(path.join(outDir, `${base}.normal-gl.clamp.png`), encodeNormalMap(clampNormals, CONVENTION_GL));
  await writePng(path.join(outDir, `${base}.normal-dx.tile.png`), encodeNormalMap(tileNormals, CONVENTION_DX));
  await writePng(path.join(outDir, `${base}.normal-dx.clamp.png`), encodeNormalMap(clampNormals, CONVENTION_DX));
  await writePng(path.join(outDir, `${base}.lit-tile.png`), litPreview(tileNormals, { light }));
  await writePng(path.join(outDir, `${base}.lit-clamp.png`), litPreview(clampNormals, { light }));
  await writePng(path.join(outDir, `${base}.seams-3x3-tile.png`),
    repeatImage(litPreview(tileNormals, { light }), 3));
  await writePng(path.join(outDir, `${base}.seams-3x3-clamp.png`),
    repeatImage(litPreview(clampNormals, { light }), 3));

  const stats = compareSeams(tileNormals, clampNormals);
  printSeamStats(stats);
  const maxEdge = Math.max(...Object.values(stats).map((stat) => stat.maxAbs));
  if (maxEdge < 1e-4) {
    console.log('  结论：两种边界模式法线一致，高度图本身周期闭合，铺贴不会产生接缝沟槽。');
  } else {
    console.log('  结论：夹边模式改变了边缘坡度；若用于重复铺贴，请使用 tile 模式避免假沟槽。');
  }
}

// 与解析导数比对，返回最大绝对误差；同时检查法线单位长度与无效格透明。
function verifyAgainstAnalytic(pattern, edgeMode, label) {
  const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
  const normals = computeNormals(field, {
    physicalSize: pattern.physicalSize,
    edgeMode,
  });
  let maxGradientError = 0;
  let maxLengthError = 0;
  // 只核对内部格（边缘格在 clamp 下本来就会被夹边改变）。
  for (let y = 1; y < pattern.height - 1; y += 1) {
    for (let x = 1; x < pattern.width - 1; x += 1) {
      const i = y * pattern.width + x;
      if (!field.valid[i]) continue;
      const analytic = pattern.derivativeAt(x, y);
      maxGradientError = Math.max(
        maxGradientError,
        Math.abs(normals.gradients[i * 2] - analytic.dhdx),
        Math.abs(normals.gradients[i * 2 + 1] - analytic.dhdyImage),
      );
      const length = Math.hypot(normals.nx[i], normals.ny[i], normals.nz[i]);
      maxLengthError = Math.max(maxLengthError, Math.abs(length - 1));
    }
  }
  console.log(`  [${label}] edge=${edgeMode}：梯度最大误差 ${maxGradientError.toExponential(3)}，`
    + `法线长度最大偏差 ${maxLengthError.toExponential(3)}`);
  return { maxGradientError, maxLengthError };
}

async function runPatterns(args) {
  const { flags } = parseArgs(args);
  const outDir = flags.out ?? '.';
  const dir = path.join(outDir, 'patterns');
  await mkdir(dir, { recursive: true });
  console.log('patterns：生成验证图形并做解析数值自检');

  const patterns = [
    ['plane', planePattern({ hole: { x: 4, y: 4 } })],
    ['ramp', rampPattern()],
    ['wave', wavePattern()],
  ];
  const light = lightDirectionGL(315, 45);
  for (const [name, pattern] of patterns) {
    console.log(`- ${name}：${pattern.width}x${pattern.height} 像素，`
      + `实物 ${pattern.physicalSize.width}x${pattern.physicalSize.height}，`
      + `高度 ${pattern.heightRange[0]}..${pattern.heightRange[1]}`);
    await writePng(path.join(dir, `${name}.height.png`), {
      width: pattern.width,
      height: pattern.height,
      rgba: pattern.rgba,
    });
    const field = decodeHeightfield(pattern, { heightRange: pattern.heightRange });
    for (const edgeMode of [EDGE_TILE, EDGE_CLAMP]) {
      const normals = computeNormals(field, {
        physicalSize: pattern.physicalSize,
        edgeMode,
      });
      await writePng(path.join(dir, `${name}.normal-gl.${edgeMode}.png`),
        encodeNormalMap(normals, CONVENTION_GL));
      await writePng(path.join(dir, `${name}.lit.${edgeMode}.png`),
        litPreview(normals, { light }));
      verifyAgainstAnalytic(pattern, edgeMode, name);
    }
  }

  // 跨缝波形：平铺 3x3 应无接缝；同时输出高度图平铺结果方便对照。
  const wave = wavePattern();
  const waveField = decodeHeightfield(wave, { heightRange: wave.heightRange });
  const waveTile = computeNormals(waveField, { physicalSize: wave.physicalSize, edgeMode: EDGE_TILE });
  const waveClamp = computeNormals(waveField, { physicalSize: wave.physicalSize, edgeMode: EDGE_CLAMP });
  await writePng(path.join(dir, 'wave.seams-3x3-tile.png'),
    repeatImage(litPreview(waveTile, { light }), 3));
  await writePng(path.join(dir, 'wave.seams-3x3-clamp.png'),
    repeatImage(litPreview(waveClamp, { light }), 3));
  printSeamStats(compareSeams(waveTile, waveClamp));

  // 平面带洞：确认无数据格透明且其邻居仍是 (0,0,1) 平坦法线。
  const plane = planePattern({ hole: { x: 4, y: 4 } });
  const planeField = decodeHeightfield(plane, { heightRange: plane.heightRange });
  const planeNormals = computeNormals(planeField, {
    physicalSize: plane.physicalSize,
    edgeMode: EDGE_CLAMP,
  });
  const holeIndex = 4 * plane.width + 4;
  const neighborIndex = 4 * plane.width + 5;
  console.log(`  [plane] 洞格 Alpha=${planeNormals.valid[holeIndex] ? 255 : 0}（应为 0），`
    + `邻格法线=(${planeNormals.nx[neighborIndex].toFixed(3)},`
    + `${planeNormals.ny[neighborIndex].toFixed(3)},`
    + `${planeNormals.nz[neighborIndex].toFixed(3)})（应为 0,0,1）`);
  const grayPlane = encodeGrayHeightfield(planeField);
  await writePng(path.join(dir, 'plane.roundtrip-gray.png'), grayPlane);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    printUsage();
    return;
  }
  try {
    if (command === 'generate') {
      await runGenerate(rest);
    } else if (command === 'compare') {
      await runCompare(rest);
    } else if (command === 'patterns') {
      await runPatterns(rest);
    } else {
      throw new Error(`未知子命令：${command}`);
    }
  } catch (error) {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  }
}

await main();
