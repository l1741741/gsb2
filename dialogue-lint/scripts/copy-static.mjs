// 把浏览器直接消费的静态资源拷进构建目录，使 dist-web 自成一体可被任意静态服务器托管。
import { cp, mkdir, readdir, rm, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'dist-web');
const webDir = join(root, 'web');
const samplesDir = join(root, 'samples');

// tsc 按 rootDir 保留了 web/ 子目录；页面期望 app.js 与 index.html 同级，这里扁平化。
const compiledApp = join(outDir, 'web', 'app.js');
const flatApp = join(outDir, 'app.js');
// 扁平化后 app.js 与 src/ 同级，tsc 产出的 '../src/...' 需改写为 './src/...'。
const appSource = await readFile(compiledApp, 'utf8');
await writeFile(flatApp, appSource.replaceAll("from '../src/", "from './src/"));
await rm(join(outDir, 'web'), { recursive: true, force: true });

await mkdir(join(outDir, 'samples'), { recursive: true });
await cp(join(webDir, 'index.html'), join(outDir, 'index.html'));
await cp(join(webDir, 'styles.css'), join(outDir, 'styles.css'));

const sampleFiles = (await readdir(samplesDir)).filter((name) => name.endsWith('.json'));
for (const name of sampleFiles) {
  await cp(join(samplesDir, name), join(outDir, 'samples', name));
}

console.log(`静态资源已拷贝到 ${outDir}（${sampleFiles.length} 个样本）`);
