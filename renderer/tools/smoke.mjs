/**
 * Headless smoke check for demo/proof.html.
 *
 * Drives the real page through the Chromium headless shell (CDP directly, no
 * npm dependencies) and asserts:
 *   - the table loads and samples the expected photos
 *   - the 350° → 10° seam blends the last and first photographs
 *   - nearest mode locks to one photograph
 *   - every layer anchor lands on the shared foot
 *   - the premultiplied comparison differs from the naive one
 *   - export produces a non-empty PNG plus parameter JSON
 *   - the deliberately broken table reports missing/duplicate/load issues
 *
 * Run: node tools/smoke.mjs (the page must be served, see README).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PROOF_PORT ?? 4917);
const PAGE = `http://127.0.0.1:${PORT}/demo/proof.html`;
const PROFILE_DIR = path.join(os.tmpdir(), 'proof-smoke-profile', String(process.pid));

const CANDIDATES = [
  path.join(
    os.homedir(),
    'Library/Caches/ms-playwright/chromium_headless_shell-1223',
    'chrome-headless-shell-mac-arm64/chrome-headless-shell',
  ),
  path.join(
    os.homedir(),
    'Library/Caches/ms-playwright/chromium-1223',
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

async function findBrowser() {
  for (const candidate of CANDIDATES) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch { /* try next */ }
  }
  throw new Error('no Chromium-compatible browser found');
}

class Cdp {
  constructor(websocket) {
    this.socket = websocket;
    this.nextId = 1;
    this.pending = new Map();
    websocket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  }
}

async function launch(headlessShell) {
  const args = [
    '--headless',
    '--remote-debugging-port=0',
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--allow-file-access-from-files',
    'about:blank',
  ];
  const child = spawn(headlessShell, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()));

  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const log = stderr.join('');
      const sandboxHint = /MachPortRendezvous|bootstrap_check_in|Operation not permitted/.test(log)
        ? '\nThis looks like the macOS sandbox blocking Chromium (Mach port registration). '
          + 'Run this script outside the sandbox, e.g. in your own terminal.'
        : '';
      reject(new Error(`browser did not start: ${log}${sandboxHint}`));
    }, 3000);
    const poll = setInterval(() => {
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr.join(''));
      if (match) {
        clearInterval(poll);
        clearTimeout(timer);
        resolve(match[1]);
      }
    }, 100);
  });

  const base = wsUrl.replace(/^ws:\/\//, 'http://').replace(/\/devtools.*$/, '');
  const targets = await (await fetch(`${base}/json/list`)).json();
  const page = targets.find((target) => target.type === 'page');
  if (!page) throw new Error('no page target');
  const websocket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    websocket.addEventListener('open', resolve, { once: true });
    websocket.addEventListener('error', reject, { once: true });
  });
  return { child, websocket, cdp: new Cdp(websocket), base };
}

async function goto(cdp, url) {
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url });
  // Wait for the page handle and at least one render.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const ready = await cdp.evaluate('Boolean(window.__proof) && window.__proof.stageSize().width > 0');
      if (ready) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return;
      }
    } catch { /* not ready yet */ }
  }
  throw new Error(`page ${url} never exposed window.__proof`);
}

let failures = 0;
function check(label, condition, detail) {
  if (condition) {
    process.stdout.write(`ok   ${label}\n`);
  } else {
    failures += 1;
    process.stdout.write(`FAIL ${label}${detail ? ` — ${JSON.stringify(detail)}` : ''}\n`);
  }
}

async function preflight() {
  try {
    const response = await fetch(`${PAGE}?angle=350&mode=blend`, { method: 'HEAD' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    throw new Error(
      `proof.html is not being served at ${PAGE} (${error.message}). `
      + 'Start it with: npm run demo (from the renderer directory), '
      + 'or set PROOF_PORT to the port you used.',
    );
  }
}

async function main() {
  await preflight();
  const browserPath = await findBrowser();
  const { child, websocket, cdp } = await launch(browserPath);
  try {
    await goto(cdp, `${PAGE}?angle=350&mode=blend`);
    const seam = await cdp.evaluate('window.__proof.snapshot()');

    check('table loaded with six photos', seam.views.length === 6, seam.views);
    check('angle starts at 350°, normalized', seam.angle === 350, seam.angle);
    check('blend samples across the 305°→10° seam',
      seam.sample.fromAngle === 305 && seam.sample.toAngle === 10
      && seam.sample.layers.length === 2
      && Math.abs(seam.sample.layers.reduce((sum, layer) => sum + layer.weight, 0) - 1) < 1e-9,
      seam.sample);
    check('weights match the seam progress',
      Math.abs(seam.sample.layers[0].weight - (1 - 45 / 65)) < 1e-6,
      seam.sample.layers);
    check(
      'both layers share the same screen foot',
      seam.calibration.anchorsOnFoot && seam.calibration.maxAnchorFootDelta === 0,
      seam.calibration,
    );
    check('HUD shows both photo ids', /v305/.test(seam.hud.sample) && /v010/.test(seam.hud.sample), seam.hud.sample);

    const compare = await cdp.evaluate('window.__proof.comparePixels()');
    check(
      'naive and premultiplied comparisons visibly differ',
      compare.differingChannels > 0 && compare.maxDelta > 24,
      compare,
    );

    await cdp.evaluate('window.__proof.setMode("nearest")');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const nearest = await cdp.evaluate('window.__proof.snapshot()');
    check('nearest mode locks to one photo', nearest.sample.layers.length === 1, nearest.sample);
    check('nearest picks v010 at 350°', nearest.sample.layers[0].id === 'v010', nearest.sample.layers);

    await cdp.evaluate('window.__proof.setMode("blend")');
    await cdp.evaluate('window.__proof.setAngle(118)');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const exact = await cdp.evaluate('window.__proof.snapshot()');
    check(
      'an exact angle collapses to one layer',
      exact.sample.layers.length === 1 && exact.sample.exact,
      exact.sample,
    );
    check(
      'entry angle matches the cropped photo',
      exact.sample.layers[0].id === 'v118',
      exact.sample.layers,
    );
    check(
      'cropped photo keeps its anchor on the foot',
      exact.calibration.anchorsOnFoot && exact.placements[0].crop !== null,
      { calibration: exact.calibration, crop: exact.placements[0].crop },
    );

    const sweepFrames = [];
    for (const angle of [350, 355, 0, 5, 10, 340, 20]) {
      await cdp.evaluate(`window.__proof.setAngle(${angle})`);
      await new Promise((resolve) => setTimeout(resolve, 120));
      const frame = await cdp.evaluate('window.__proof.snapshot()');
      sweepFrames.push({
        angle,
        footX: frame.calibration.footScreen.x,
        footY: frame.calibration.footScreen.y,
        onFoot: frame.calibration.anchorsOnFoot,
      });
    }
    check(
      'foot stays fixed over a 350↔10 sweep',
      sweepFrames.every((frame) => frame.onFoot
        && frame.footX === sweepFrames[0].footX
        && frame.footY === sweepFrames[0].footY),
      sweepFrames,
    );

    const exported = await cdp.evaluate('window.__proof.exportPng()');
    check(
      'export produces a PNG data URL',
      /^data:image\/png;base64,[A-Za-z0-9+/=]{100,}/.test(exported.dataUrl),
      exported.dataUrl.slice(0, 40),
    );
    check(
      'export JSON records foot and heading',
      exported.record.foot.screen.x === 450
        && typeof exported.record.heading.kind === 'string'
        && exported.record.layers.length > 0,
      exported.record.heading,
    );
    check(
      'export JSON carries per-layer weights',
      exported.record.layers.every((layer) => typeof layer.weight === 'number'),
      exported.record.layers.map((layer) => layer.weight),
    );

    await goto(cdp, `${PAGE}?angle=80&mode=blend&table=broken`);
    const broken = await cdp.evaluate('window.__proof.snapshot()');
    const codes = broken.issues.map((entry) => entry.code);
    check('broken table reports a missing angle', codes.includes('angle-missing'), codes);
    check('broken table reports a duplicate angle', codes.includes('angle-duplicate'), codes);
    check('broken table reports a failed image load', codes.includes('image-load'), codes);
    check('broken table reports an anchor outside the visible box', codes.includes('anchor-outside-visible'), codes);
    check('broken table still has usable photos', broken.views.length >= 5, broken.views.length);
    check('issue list is rendered in the panel', broken.issueText.length >= 4, broken.issueText.length);
  } finally {
    websocket.close();
    child.kill('SIGTERM');
    await fs.rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
  }

  process.stdout.write(failures ? `\n${failures} check(s) failed\n` : '\nall smoke checks passed\n');
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
