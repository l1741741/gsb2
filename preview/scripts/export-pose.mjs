#!/usr/bin/env node
// 命令行姿态导出：
//   node scripts/export-pose.mjs <scene.json> --time <秒> [--plan <id>] [--wrap]
// 成功时 stdout 输出姿态 JSON；时间越界时 stdout 输出 {ok:false,...} 并以退出码 2 结束。
import { readFileSync } from 'node:fs';
import { parseProjectInput, SchemaError } from '../src/core/schema.js';
import { buildProjectModels } from '../src/core/model.js';
import { exportPoseForProject } from '../src/core/export.js';
import { PoseOutOfRangeError } from '../src/core/model.js';

function parseArgs(argv) {
  const args = { _: [], wrap: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--time' || a === '-t') args.time = Number(argv[++i]);
    else if (a === '--plan' || a === '-p') args.plan = argv[++i];
    else if (a === '--wrap') args.wrap = true;
    else if (a === '--list') args.list = true;
    else if (a.startsWith('--time=')) args.time = Number(a.split('=')[1]);
    else if (a.startsWith('--plan=')) args.plan = a.split('=')[1];
    else args._.push(a);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const file = args._[0];
if (!file) {
  console.error('用法: node scripts/export-pose.mjs <scene.json> --time <秒> [--plan <id>] [--wrap] [--list]');
  process.exit(64);
}

let project;
let models;
try {
  project = parseProjectInput(readFileSync(file, 'utf8'), file);
  models = buildProjectModels(project);
} catch (err) {
  if (err instanceof SchemaError || err.name === 'SchemaError') {
    console.error(`[输入错误] ${err.message}`);
    process.exit(1);
  }
  throw err;
}

if (args.list) {
  console.log(JSON.stringify({
    project: project.name,
    plans: models.map((m) => ({
      id: m.plan.id,
      name: m.plan.name,
      duration: m.plan.duration,
      timingMode: m.plan.timingMode,
      loop: m.plan.loop,
      length: m.track.length,
    })),
    warnings: project.warnings.concat(...models.map((m) => m.warnings)),
  }, null, 2));
  process.exit(0);
}

if (!Number.isFinite(args.time)) {
  console.error('必须用 --time <秒> 指定导出时刻');
  process.exit(64);
}

try {
  const pose = exportPoseForProject(models, { plan: args.plan, time: args.time, wrap: args.wrap });
  console.log(JSON.stringify({ ok: true, pose }, null, 2));
} catch (err) {
  if (err instanceof PoseOutOfRangeError || err.code === 'OUT_OF_RANGE') {
    console.log(JSON.stringify({
      ok: false,
      error: 'OUT_OF_RANGE',
      message: err.message,
      details: err.details,
      hint: '使用 --wrap 可按循环周期取模导出；或选择 [0, duration] 内的时间。',
    }, null, 2));
    console.error(`[越界] ${err.message}`);
    process.exit(2);
  }
  if (err.name === 'SchemaError') {
    console.error(`[输入错误] ${err.message}`);
    process.exit(1);
  }
  throw err;
}
