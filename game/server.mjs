// 零依赖静态服务器：从 game/ 目录提供游戏与测试页。
//   node game/server.mjs          # 默认 http://localhost:4174
//   PORT=4200 node game/server.mjs
//   node game/server.mjs --open   # 启动后尝试用系统浏览器打开（macOS 上会调用 open）
// 游戏本身不请求任何网络资源；服务器只是为了让 ES 模块在浏览器中正常加载
// （直接双击 index.html 时可使用构建脚本生成的 standalone.html）。

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';

const root = dirname(fileURLToPath(import.meta.url));
const preferredPort = Number(process.env.PORT ?? 4174);
const openBrowser = process.argv.includes('--open');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${server.address()?.port ?? preferredPort}`);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';
    // 防路径穿越：规范化后必须仍在 root 内。
    let filePath = normalize(join(root, pathname));
    if (!filePath.startsWith(root)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    // 目录请求回退到该目录下的 index.html。
    if (existsSync(filePath)) {
      const info = await stat(filePath);
      if (info.isDirectory()) filePath = join(filePath, 'index.html');
    }
    if (!existsSync(filePath)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`500 ${error.message}`);
  }
});

function listenOn(port, attemptsLeft) {
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
      console.log(`端口 ${port} 被占用，尝试 ${port + 1}…`);
      listenOn(port + 1, attemptsLeft - 1);
    } else {
      console.error(error);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address().port;
    const url = `http://127.0.0.1:${actual}/`;
    console.log(`临电抢修演练已启动：${url}`);
    console.log(`规则测试页：${url}tests.html`);
    console.log('按 Ctrl+C 停止服务器。');
    if (openBrowser) {
      exec(`open "${url}"`, () => { /* 沙箱或无桌面环境下打开失败可忽略 */ });
    }
  });
}

listenOn(preferredPort, 30);
