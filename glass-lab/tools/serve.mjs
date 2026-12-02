#!/usr/bin/env node
// 零依赖静态服务器：node glass-lab/tools/serve.mjs [port]
// 以仓库根目录为根，因此 /glass-lab/ 与 /renderer/ 都可访问。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const port = Number(process.argv[2] ?? process.env.PORT ?? 8123);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/glass-lab/index.html';
  const fp0 = path.normalize(path.join(ROOT, rel));
  let fp = fp0;
  try { if (fs.statSync(fp).isDirectory()) fp = path.join(fp0, 'index.html'); } catch { /* 404 below */ }
  if (!fp.startsWith(ROOT)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(fp, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`404 Not Found: ${rel}\nTry http://127.0.0.1:${port}/glass-lab/`);
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] ?? 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Glass Lab serving ${ROOT}`);
  console.log(`  → http://127.0.0.1:${port}/glass-lab/`);
  console.log('  (Ctrl+C 停止)');
});
