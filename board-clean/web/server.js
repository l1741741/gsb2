// board-clean 本地标注台静态服务器：只提供本包内的静态文件，不接收上传、不联网。
// 用法：node web/server.js [--port 4180]
// 也可被 CLI 的 `serve` 命令以 startServer() 方式启动（测试用 port=0）。

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(WEB_DIR, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function safeResolve(root, urlPathname) {
  const decoded = decodeURIComponent(urlPathname.split('?')[0]);
  const target = path.normalize(path.join(root, decoded));
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (target !== root && !target.startsWith(rootWithSep)) return null;
  return target;
}

export function startServer({ root = PACKAGE_ROOT, port = 4180 } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let pathname = url.pathname;
      if (pathname === '/' || pathname === '') pathname = '/web/index.html';
      if (pathname === '/web') pathname = '/web/index.html';

      let filePath = safeResolve(root, pathname);
      if (!filePath || !existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }
      if (statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
        if (!existsSync(filePath)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('404 Not Found');
          return;
        }
      }
      const ext = path.extname(filePath).toLowerCase();
      const body = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`服务器错误：${err.message}`);
    }
  });

  server.listen(port, '127.0.0.1');
  return server;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const portArg = process.argv.includes('--port') ? Number(process.argv[process.argv.indexOf('--port') + 1]) : 4180;
  const server = startServer({ port: Number.isFinite(portArg) ? portArg : 4180 });
  server.on('listening', () => {
    const p = server.address().port;
    console.log(`board-clean 标注台：http://127.0.0.1:${p}/web/`);
    console.log('静态根目录：', PACKAGE_ROOT);
    console.log('按 Ctrl+C 停止。');
  });
}
