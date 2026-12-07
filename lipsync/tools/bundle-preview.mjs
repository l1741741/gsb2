#!/usr/bin/env node
// 把预览应用打成单个无外部依赖的 ESM bundle（浏览器原生 module 直接加载）。
import { build } from 'esbuild';

await build({
  entryPoints: ['preview/app.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  outfile: 'preview/app.bundle.js',
  sourcemap: true,
  logLevel: 'info',
});
