// 零依赖本地静态服务器：托管构建产物 dist-web/，供重放页在浏览器中使用。
import { createServer } from 'http';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { dirname, extname, join, normalize } from 'path';
import { fileURLToPath } from 'url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const webRoot = join(root, 'dist-web');
const port = Number(process.env.PORT ?? 4174);

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
]);

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const requested = url.pathname === '/' ? '/index.html' : url.pathname;
  const filePath = normalize(join(webRoot, requested));
  if (!filePath.startsWith(webRoot)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) throw new Error('is directory');
    res.writeHead(200, { 'Content-Type': MIME.get(extname(filePath)) ?? 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 — 请先运行 npm run build 生成 dist-web。');
  }
});

server.listen(port, () => {
  console.log(`对白重放台已启动：http://localhost:${port}/`);
  console.log(`静态根目录：${webRoot}`);
});
