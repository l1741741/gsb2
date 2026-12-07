#!/usr/bin/env node
// 离线法线校样 CLI。零依赖，Node 20+。
//
// 用法：
//   node scripts/proof.js sample <creaseWall|touchPanels|tripod> [--threshold 30]
//        [--hard-edge a,b ...] [--weighting area-weighted|equal-weight]
//        [--export-json out.json] [--export-obj out.obj] [--report out.txt]
//   node scripts/proof.js inspect <file.json> <faceOriginalNo> [--light x,y,z]
//   node scripts/proof.js edge-check <file.json|sampleName> <v0>,<v1> [--light x,y,z]
//   node scripts/proof.js reload <file.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SAMPLES } from '../src/samples.js';
import { analyzeSmoothing, applyCornerNormalMode, NORMAL_WEIGHTED, NORMAL_EQUAL } from '../src/smoothing.js';
import { buildReport, formatReport, faceVectorInspection, edgeSideComparison } from '../src/report.js';
import { exportJSON, exportOBJ, importJSON } from '../src/io.js';
import { createMesh, edgeKey } from '../src/mesh.js';
import { approxEqual } from '../src/vec3.js';

function parseArgs(argv) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags.set(key, true);
      } else {
        if (!flags.has(key)) flags.set(key, []);
        flags.get(key).push(next);
        i++;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

const one = (flags, key, fallback = null) => {
  const v = flags.get(key);
  return Array.isArray(v) ? v[v.length - 1] : (v === true ? null : (v ?? fallback));
};
const many = (flags, key) => flags.get(key) ?? [];

async function loadSource(name) {
  if (SAMPLES[name]) {
    const built = SAMPLES[name]();
    return { mesh: built.mesh, extra: built };
  }
  const file = resolve(name);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data.format === 'normal-proof-mesh') {
    const reloaded = importJSON(data);
    return { mesh: reloaded.mesh, extra: { reloaded } };
  }
  // 也接受 { positions, faces, hardEdges } 的朴素输入。
  return { mesh: createMesh(data.positions, data.faces, { hardEdges: data.hardEdges, name: data.name }), extra: {} };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positional;
  const lightRaw = one(flags, 'light', '-0.4,0.7,0.6');
  const lightDir = lightRaw.split(',').map(Number);
  if (lightDir.length !== 3 || lightDir.some((v) => !Number.isFinite(v))) {
    throw new TypeError('--light 需要三个数，如 --light -0.4,0.7,0.6');
  }

  if (command === 'sample' || command === 'edge-check') {
    const sourceName = rest[0];
    if (!sourceName) throw new TypeError('缺少网格名或文件路径');
    const hardEdges = many(flags, 'hard-edge').map((s) => {
      const pair = s.split(',').map(Number);
      if (pair.length !== 2 || pair.some((v) => !Number.isInteger(v))) {
        throw new TypeError(`--hard-edge 需要两个整数顶点索引: ${s}`);
      }
      return pair;
    });
    const { mesh } = await loadSource(sourceName);
    for (const edge of hardEdges) mesh.hardEdges.add(edgeKey(edge[0], edge[1]));
    const threshold = Number(one(flags, 'threshold', '30'));
    const analysis = analyzeSmoothing(mesh, { thresholdDeg: threshold });
    const weighting = one(flags, 'weighting', NORMAL_WEIGHTED);
    applyCornerNormalMode(mesh, analysis, weighting);

    if (command === 'edge-check') {
      const pair = rest[1].split(',').map(Number);
      const cmp = edgeSideComparison(mesh, analysis, edgeKey(pair[0], pair[1]), lightDir);
      if (!cmp) {
        console.log(`边 (${pair[0]},${pair[1]}) 不是两面共享边，无法做两侧对照`);
        process.exitCode = 2;
        return;
      }
      console.log(JSON.stringify(cmp, jsonReplacer, 2));
      return;
    }

    const report = buildReport(mesh, analysis);
    const text = formatReport(report);
    console.log(text);

    const reportPath = one(flags, 'report');
    if (reportPath) writeFileSync(resolve(reportPath), text + '\n');
    const jsonPath = one(flags, 'export-json');
    if (jsonPath) writeFileSync(resolve(jsonPath), JSON.stringify(exportJSON(mesh, analysis, { weighting }), jsonReplacer, 2) + '\n');
    const objPath = one(flags, 'export-obj');
    if (objPath) writeFileSync(resolve(objPath), exportOBJ(mesh));
    return;
  }

  if (command === 'inspect') {
    const [file, faceNoRaw] = rest;
    const { mesh } = await loadSource(file);
    const analysis = analyzeSmoothing(mesh, {});
    const faceIndex = Number(faceNoRaw) - 1;
    const info = faceVectorInspection(mesh, analysis, faceIndex, lightDir);
    if (!info) throw new Error(`找不到面 #${faceNoRaw}`);
    console.log(JSON.stringify(info, jsonReplacer, 2));
    return;
  }

  if (command === 'reload') {
    const data = JSON.parse(readFileSync(resolve(rest[0]), 'utf8'));
    const { mesh, warnings, thresholdDeg } = importJSON(data);
    // 先留存导入的角点法线，再以相同阈值/硬边复算，逐角点比对。
    const importedNormals = mesh.faces.map((f) => (f.corners ?? []).map((c) => c.normal));
    const analysis = analyzeSmoothing(mesh, { thresholdDeg });
    let mismatch = 0;
    mesh.faces.forEach((face, fi) => {
      if (face.kind === 'degenerate') return;
      face.corners.forEach((corner, slot) => {
        if (!approxEqual(corner.normal, importedNormals[fi][slot], 1e-6)) mismatch++;
      });
    });
    const report = buildReport(mesh, analysis);
    console.log(formatReport(report));
    console.log('');
    console.log(`重新读入完成，重算警告 ${warnings.length} 条，角点法线不一致 ${mismatch} 个`);
    for (const w of warnings) console.log(`- ${w}`);
    if (mismatch > 0) process.exitCode = 3;
    return;
  }

  console.log('用法: node scripts/proof.js sample <名称> [--threshold N] [--hard-edge a,b] ...');
  console.log('      node scripts/proof.js inspect <文件|样本> <面原编号>');
  console.log('      node scripts/proof.js edge-check <文件|样本> <v0>,<v1>');
  console.log('      node scripts/proof.js reload <导出的 json>');
  process.exitCode = 1;
}

function jsonReplacer(key, value) {
  if (value instanceof Set) return [...value];
  if (typeof value === 'number' && Number.isInteger(value) === false) {
    return Number(value.toFixed(9));
  }
  return value;
}

main().catch((err) => {
  console.error(`错误: ${err.message}`);
  process.exitCode = 1;
});
