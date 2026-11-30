// 纯 Node 构建：先让 tsc 把 .ts 编译/改写到 dist，再拷贝静态资源。
// 不依赖任何第三方构建工具，产物是可直接用任意静态服务器托管的离线页面。
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const dist = resolve(root, 'dist');

if (existsSync(dist)) rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const tscBin = resolve(root, 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });

// 拷贝浏览器静态资源到产物目录
mkdirSync(resolve(dist, 'demo'), { recursive: true });
cpSync(resolve(root, 'demo/index.html'), resolve(dist, 'demo/index.html'));
cpSync(resolve(root, 'demo/style.css'), resolve(dist, 'demo/style.css'));

console.log('[build] 产物已生成到 dist/，可用任意静态服务器离线托管。');
