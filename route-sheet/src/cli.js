#!/usr/bin/env node
// Local CLI: validate project JSON and export SVG sheets plus conflict lists.
// No network access and no third-party packages are required.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadProject } from './project.js';
import { buildPlan } from './conflicts.js';
import { renderPanel, renderSheet, renderZoomStrip } from './svg.js';
import { buildReport, renderMarkdown } from './report.js';

function slugify(name) {
  return name.replace(/[^a-zA-Z0-9一-龥_-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
}

async function readProject(filePath) {
  const raw = await readFile(filePath, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`无法解析 ${filePath}: ${error.message}`);
  }
  return loadProject(data);
}

function parseArgs(argv) {
  const options = { command: argv[0], inputs: [], output: 'dist' };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--output' || arg === '-o') {
      options.output = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      options.inputs.push(arg);
    }
  }
  return options;
}

function printUsage() {
  return [
    '用法：',
    '  node src/cli.js validate <project.json> [...]     仅校验与分析，不写文件',
    '  node src/cli.js build <project.json> [...] --output dist',
    '',
    'build 会为每个项目输出：',
    '  <slug>/sheet.svg              白天/夜间 × 全部色觉模拟对照',
    '  <slug>/zoom.svg               各测试缩放级别对照',
    '  <slug>/panel-<theme>-<mode>.svg  单一面板',
    '  <slug>/conflicts.json         机器可读冲突清单',
    '  <slug>/conflicts.md           人工可读冲突清单',
  ].join('\n');
}

async function buildOne(project, outputDir) {
  const plan = buildPlan(project);
  const slug = slugify(project.name);
  const dir = path.join(outputDir, slug);
  await mkdir(dir, { recursive: true });

  const writes = [
    writeFile(path.join(dir, 'sheet.svg'), renderSheet(plan)),
    writeFile(path.join(dir, 'zoom.svg'), renderZoomStrip(plan)),
    writeFile(path.join(dir, 'conflicts.json'), `${JSON.stringify(buildReport(plan), null, 2)}\n`),
    writeFile(path.join(dir, 'conflicts.md'), renderMarkdown(plan)),
  ];
  for (const themeName of Object.keys(project.themes)) {
    for (const mode of project.visionModes) {
      writes.push(writeFile(
        path.join(dir, `panel-${themeName}-${mode}.svg`),
        renderPanel(plan, { themeName, visionMode: mode }),
      ));
    }
  }
  await Promise.all(writes);
  return { slug, stats: plan.stats, open: plan.issues.filter((issue) => issue.status === 'open') };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.command || options.inputs.length === 0) {
    console.log(printUsage());
    process.exit(options.help ? 0 : 1);
  }
  if (!['validate', 'build'].includes(options.command)) {
    console.error(`未知命令: ${options.command}\n\n${printUsage()}`);
    process.exit(1);
  }

  let exitCode = 0;
  for (const input of options.inputs) {
    let project;
    try {
      project = await readProject(input);
    } catch (error) {
      console.error(`✗ ${input}: ${error.message}`);
      exitCode = 1;
      continue;
    }
    const plan = buildPlan(project);
    const status = plan.stats.open === 0 ? '✓' : '!';
    console.log(`${status} ${input} → ${project.name}: 共 ${plan.stats.total} 个问题，未解决 ${plan.stats.open}，已建议 ${plan.stats.resolved}`);
    for (const issue of plan.issues) {
      console.log(`    [${issue.status === 'open' ? '未解决' : '建议'}] ${issue.id} ${issue.code} ${issue.message}`);
    }
    if (options.command === 'build') {
      try {
        const result = await buildOne(project, options.output);
        console.log(`    已导出到 ${path.join(options.output, result.slug)}/`);
        if (result.open.length > 0) exitCode = 2;
      } catch (error) {
        console.error(`    导出失败: ${error.message}`);
        exitCode = 1;
      }
    } else if (plan.stats.open > 0) {
      exitCode = 2;
    }
  }
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(error.stack ?? error.message);
  process.exit(1);
});
