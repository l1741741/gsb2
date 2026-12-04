#!/usr/bin/env node
/**
 * 浏览器构建：把 src/*.ts 用 Node 内置的 module.stripTypeScriptTypes 转成
 * dist/*.js，并把 import 路径中的 .ts 后缀改写为 .js。
 *
 * 不引入任何第三方依赖；要求源码只使用可擦除的 TS 语法（见 types.ts 顶部约定）。
 */
import { stripTypeScriptTypes } from 'node:module';
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const srcDir = join(root, 'src');
const distDir = join(root, 'dist');
mkdirSync(distDir, { recursive: true });

// 浏览器只需要引擎、校验、对比与导出模块；cli.ts 是 Node 专用入口。
const browserModules = new Set(['engine.ts', 'diff.ts', 'export.ts', 'rng.ts', 'types.ts', 'validate.ts']);
for (const entry of readdirSync(srcDir)) {
  if (!entry.endsWith('.ts') || !browserModules.has(entry)) continue;
  const source = readFileSync(join(srcDir, entry), 'utf8');
  const stripped = stripTypeScriptTypes(source, { mode: 'transform' });
  const output = stripped.replaceAll(/from '(\.[^']+)\.ts'/g, "from '$1.js'");
  writeFileSync(join(distDir, entry.replace(/\.ts$/, '.js')), output, 'utf8');
  console.log(`build ${entry} -> dist/${entry.replace(/\.ts$/, '.js')}`);
}

// 同时复制一份演示配置，保证离线页面不依赖 fetch 外部文件也能加载默认数据。
const demoConfig = readFileSync(join(root, 'configs', 'demo.json'), 'utf8');
writeFileSync(
  join(distDir, 'demo-config.js'),
  `// 由构建脚本从 configs/demo.json 生成，勿手改。\nexport const demoConfig = ${demoConfig};\n`,
  'utf8',
);
console.log('build configs/demo.json -> dist/demo-config.js');

// 浏览器主控模块同样只做类型擦除；import type 行会被整体移除。
// app.ts 位于 web/，相对路径 ../dist/* 擦除后保持不变即可被浏览器解析。
const webEntry = join(root, 'web', 'app.ts');
const webSource = readFileSync(webEntry, 'utf8');
const webOutput = stripTypeScriptTypes(webSource, { mode: 'transform' });
writeFileSync(join(root, 'web', 'app.js'), webOutput, 'utf8');
console.log('build web/app.ts -> web/app.js');
