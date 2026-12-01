import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../web/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

test('本地标注台静态服务器提供页面、前端模块与核心模块', async () => {
  const server = startServer({ root, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const index = await fetch(`http://127.0.0.1:${port}/web/index.html`);
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.match(html, /展板扫描清稿工作台/);
    assert.match(html, /\.\/app\.js/);

    const app = await fetch(`http://127.0.0.1:${port}/web/app.js`);
    assert.equal(app.status, 200);
    assert.match(app.headers.get('content-type'), /javascript/);
    const appText = await app.text();
    assert.match(appText, /runPipeline/);

    const core = await fetch(`http://127.0.0.1:${port}/src/core/pipeline.js`);
    assert.equal(core.status, 200);
    const coreText = await core.text();
    assert.match(coreText, /runPipeline/);

    const missing = await fetch(`http://127.0.0.1:${port}/web/does-not-exist.html`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
