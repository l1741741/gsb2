#!/usr/bin/env node
// 本地变形校正命令行：
//   node cli.js samples [--out samples]
//       生成弯曲网格样例（straight/curved/sparse-h/conflict）与工程文件。
//   node cli.js correct <project.json> --out <dir> [--resolve] [--strict]
//       按工程文件复现校正，导出 corrected.png / valid-mask.png / params.json。
//       默认复用工程内已保存的 mesh（精确复现）；--resolve 强制从标注重新求解。
//       --strict 时若诊断发现硬冲突，以退出码 3 结束。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodePNG, encodePNG } from './src/png.js';
import { parseProject, serializeProject, serializeMesh, DEFAULT_SETTINGS } from './src/project.js';
import { runPipeline } from './src/pipeline.js';
import { buildCase, SAMPLE_KINDS } from './src/samplegen.js';

function parseArgs(argv) {
  const args = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      if (['resolve', 'strict', 'help'].includes(key)) args.flags[key] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        args.flags[key] = argv[++i];
      } else {
        args.flags[key] = true;
      }
    } else {
      args.positional.push(token);
    }
  }
  return args;
}

const HELP = `海报弯曲校正工具 (warp-corrector)

用法:
  node cli.js samples [--out <目录>]
      生成可复现的弯曲网格样例到 <目录>（默认 samples/）。
  node cli.js correct <工程.json> --out <输出目录> [--resolve] [--strict]
      读取工程（含标注坐标/参数/可选内嵌图片），导出:
        corrected.png      校正图（无来源/折叠像素 alpha=0）
        valid-mask.png     有效区域图（白=可信 琥珀=插值推测 黑=无来源/折叠）
        params.json        完整参数+求解网格+诊断，可用同一文件再次复现
      --resolve  忽略工程内 mesh，从标注重新求解
      --strict   检测到硬冲突时退出码 3
`;

function writeSamples(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = { generatedAt: new Date().toISOString(), cases: [] };
  for (const kind of SAMPLE_KINDS) {
    const caseData = buildCase(kind);
    const dir = path.join(outDir, kind);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'input.png'), encodePNG(caseData.photo));
    fs.writeFileSync(path.join(dir, 'poster-original.png'), encodePNG(caseData.poster));
    fs.writeFileSync(path.join(dir, 'project.json'), serializeProject(caseData.project));
    manifest.cases.push({
      kind,
      dir: path.relative(process.cwd(), dir),
      image: 'input.png',
      posterReference: 'poster-original.png',
      project: 'project.json',
      guides: caseData.project.guides.length,
      horizontal: caseData.project.guides.filter((g) => g.orientation === 'h').length,
      vertical: caseData.project.guides.filter((g) => g.orientation === 'v').length,
      imageSize: [caseData.photo.width, caseData.photo.height],
      outputSize: [caseData.poster.width, caseData.poster.height],
    });
    console.log(`[samples] ${kind}: ${caseData.project.guides.length} 条辅助线 -> ${dir}`);
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

function loadSourceImage(projectFile, project) {
  const embedded = project.source?.embedded;
  if (embedded) {
    const match = /^data:image\/png;base64,(.+)$/s.exec(embedded);
    if (!match) throw new Error('source.embedded 不是 PNG dataURL');
    const pngBuffer = Buffer.from(match[1], 'base64');
    return { image: decodePNG(pngBuffer), pngBuffer };
  }
  const baseDir = path.dirname(projectFile);
  const imagePath = path.resolve(baseDir, project.source?.path ?? 'input.png');
  if (!fs.existsSync(imagePath)) {
    throw new Error(`找不到源图片 ${imagePath}（工程引用 source.path=${project.source?.path}）`);
  }
  const pngBuffer = fs.readFileSync(imagePath);
  return { image: decodePNG(pngBuffer), pngBuffer };
}

function runCorrect(projectFile, outDir, flags) {
  const raw = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  const project = parseProject(raw);
  const { image: source, pngBuffer } = loadSourceImage(projectFile, project);
  if (!project.source.width) project.source.width = source.width;
  if (!project.source.height) project.source.height = source.height;

  const pipeline = runPipeline(project, source, { reuseMesh: !flags.resolve });

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'corrected.png'), encodePNG(pipeline.result.image));
  fs.writeFileSync(path.join(outDir, 'valid-mask.png'), encodePNG(pipeline.maskImage));

  const params = {
    ...project,
    // 内嵌源 PNG：params.json 自身即可在任意位置复现（不再依赖旁边的图片文件）。
    source: {
      ...project.source,
      embedded: `data:image/png;base64,${pngBuffer.toString('base64')}`,
    },
    settings: { ...DEFAULT_SETTINGS, ...project.settings },
    mesh: serializeMesh(pipeline.mesh),
    diagnostics: pipeline.diagnostics,
    exports: {
      corrected: 'corrected.png',
      validMask: 'valid-mask.png',
    },
    reproducedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, 'params.json'), JSON.stringify(params, null, 2));

  const d = pipeline.diagnostics;
  console.log(`[correct] ${project.name ?? projectFile}`);
  console.log(`  源图 ${source.width}x${source.height} -> 输出 ${pipeline.result.width}x${pipeline.result.height} (crop=${pipeline.cropInfo.mode})`);
  console.log(`  求解: ${d.solver.reused ? '复用工程内 mesh' : `CG ${d.solver.iterations} 次${d.solver.converged ? '收敛' : '未完全收敛'}`}, `
    + `网格折叠单元 ${d.mesh.foldCount}`);
  for (const g of d.guides) {
    console.log(`  线 ${g.id}(${g.orientation}): RMS ${g.rms.toFixed(2)}px / max ${g.max.toFixed(2)}px`);
  }
  console.log(`  覆盖: 可信 ${(d.coverage.trustedRatio * 100).toFixed(1)}% / 推测 ${(d.coverage.interpolatedRatio * 100).toFixed(1)}% / 无效 ${(d.coverage.invalidRatio * 100).toFixed(1)}%`);
  if (d.conflict.ok) {
    console.log('  冲突判定: 通过（横纵约束一致，网格无折叠）');
  } else {
    console.log('  冲突判定: 发现硬冲突:');
    for (const message of d.conflict.errors) console.log(`    ✗ ${message}`);
  }
  for (const message of d.conflict.warnings) console.log(`    ! ${message}`);
  console.log(`  导出 -> ${outDir} (corrected.png, valid-mask.png, params.json)`);

  if (flags.strict && !d.conflict.ok) return 3;
  return 0;
}

export async function runCli(argv) {
  const args = parseArgs(argv);
  if (args.flags.help || args.positional.length === 0) {
    console.log(HELP);
    return 0;
  }
  const command = args.positional[0];
  try {
    if (command === 'samples') {
      writeSamples(args.flags.out ? path.resolve(args.flags.out) : path.resolve('samples'));
      return 0;
    }
    if (command === 'correct') {
      const projectFile = path.resolve(args.positional[1] ?? 'project.json');
      const outDir = path.resolve(args.flags.out ?? path.join(path.dirname(projectFile), 'corrected-out'));
      return runCorrect(projectFile, outDir, args.flags);
    }
    console.error(`未知命令: ${command}\n${HELP}`);
    return 1;
  } catch (error) {
    console.error(`错误: ${error.message}`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
