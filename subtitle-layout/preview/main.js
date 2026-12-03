// 浏览器预览：同一份 SRT + 禁放区配置，分别走「引擎实时排版」与
// 「位置单序列化后回读重画」两条路径，便于肉眼核对二者一致。

import { loadConfig } from '../src/config.js';
import { drawFrame } from '../src/draw.js';
import { layoutCues, frameAt } from '../src/layout.js';
import { createEmMeasurer } from '../src/metrics.js';
import { buildSheet, frameFromSheet, parseSheet, serializeSheet } from '../src/sheet.js';
import { parseSrt } from '../src/srt.js';
import { formatTimecode } from '../src/time.js';

const FPS = 25;
const FRAME_MS = 1000 / FPS;

const DATASETS = {
  main: { srt: '../samples/demo.srt', config: '../samples/zones.config.json' },
  tight: { srt: '../samples/tight.srt', config: '../samples/zones.tight.json' },
};

const $ = (id) => document.getElementById(id);
const canvas = $('stage');
const ctx = canvas.getContext('2d');

const state = {
  dataset: 'main',
  config: null,
  cues: null,
  layouts: {},
  sheet: null,
  aspect: 'landscape',
  source: 'engine',
  t: 0,
  playing: false,
  lastTick: null,
};

async function loadData() {
  const target = DATASETS[state.dataset];
  const [srtText, configText] = await Promise.all([
    fetch(target.srt).then((r) => r.text()),
    fetch(target.config).then((r) => r.text()),
  ]);
  state.cues = parseSrt(srtText);
  state.config = loadConfig(JSON.parse(configText));
  state.layouts = {};
  for (const [name, aspect] of Object.entries(state.config.aspects)) {
    state.layouts[name] = layoutCues(
      state.cues, aspect, createEmMeasurer(aspect.font),
      { duration: state.config.duration },
    );
  }
  // 位置单路径：先序列化再解析，确保预览真的来自“写盘后的位置单”。
  state.sheet = parseSheet(serializeSheet(buildSheet({
    source: { srtFile: target.srt, configFile: target.config },
    config: state.config,
    layouts: Object.fromEntries(Object.entries(state.layouts).map(([name, layout]) => [
      name, { aspect: state.config.aspects[name], layout },
    ])),
  })));

  // 数据集可能只含单一画幅，同步下拉可选项。
  const aspectSelect = $('aspect');
  const available = Object.keys(state.config.aspects);
  aspectSelect.innerHTML = '';
  for (const name of available) {
    const option = document.createElement('option');
    option.value = name;
    const { width, height } = state.config.aspects[name];
    option.textContent = `${name === 'landscape' ? '横屏' : '竖屏'} ${width}×${height}`;
    aspectSelect.appendChild(option);
  }
  state.aspect = available[0];
  state.t = 0;
  $('scrub').max = state.config.duration ?? 27_000;

  // 双路径一致性自检：在所有 segment 边界上比对。
  verifyParity();
  renderEventsTable();
  fitCanvas();
  render();
}

function verifyParity() {
  for (const [name, layout] of Object.entries(state.layouts)) {
    const aspect = state.config.aspects[name];
    for (const segment of layout.segments) {
      const live = frameAt(layout, aspect.zones, segment.start);
      const fromSheet = frameFromSheet(state.sheet, name, segment.start);
      for (let i = 0; i < live.visible.length; i += 1) {
        const a = live.visible[i];
        const b = fromSheet.visible[i];
        if (a.index !== b.index || JSON.stringify(a.rect) !== JSON.stringify(b.rect)) {
          console.error('位置单回读与引擎结果不一致', name, segment.start, a, b);
        }
      }
    }
  }
}

function fitCanvas() {
  const aspect = state.config.aspects[state.aspect];
  canvas.width = aspect.width;
  canvas.height = aspect.height;
  const maxWidth = Math.min(1020, window.innerWidth - 64);
  const scale = Math.min(1, maxWidth / aspect.width, 720 / aspect.height);
  canvas.style.width = `${Math.round(aspect.width * scale)}px`;
  canvas.style.height = `${Math.round(aspect.height * scale)}px`;
}

function currentFrame() {
  const aspect = state.config.aspects[state.aspect];
  if (state.source === 'sheet') {
    const frame = frameFromSheet(state.sheet, state.aspect, state.t);
    return { ...frame, font: aspect.font, metrics: state.sheet.aspects[state.aspect].metrics };
  }
  const frame = frameAt(state.layouts[state.aspect], aspect.zones, state.t);
  return {
    ...frame,
    safe: aspect.safe,
    canvas: { width: aspect.width, height: aspect.height },
    font: aspect.font,
    metrics: {
      boxPaddingX: aspect.boxPaddingX,
      boxPaddingY: aspect.boxPaddingY,
      lineGap: aspect.lineGap,
      cueGap: aspect.cueGap,
    },
  };
}

function render() {
  drawFrame(ctx, currentFrame());
  $('readout').textContent = formatTimecode(state.t);
  $('scrub').value = state.t;
}

function renderEventsTable() {
  const tbody = $('events');
  tbody.replaceChildren();
  const entries = state.sheet.aspects[state.aspect].entries;
  for (const entry of entries) {
    const tr = document.createElement('tr');
    const status = entry.placements.some((p) => p.rect === null)
      ? ['conflict', '冲突']
      : entry.stable
        ? ['stable', '稳定']
        : ['moved', '分段迁移'];
    const rects = entry.placements.map((p) => p.rect
      ? `${p.startTc} → ${p.endTc}<br>(${p.rect.x}, ${p.rect.y}, ${p.rect.width}×${p.rect.height})`
      : `${p.startTc} → ${p.endTc}<br><span class="tag conflict">无位置：${
        p.conflicts.map((c) => (c.kind === 'zone' ? c.label : `#${c.index}`)).join('、')
      }</span>`).join('<br>');
    tr.innerHTML = `
      <td>#${entry.cueIndex}</td>
      <td>${entry.startTc} → ${entry.endTc}</td>
      <td><span class="tag ${status[0]}">${status[1]}</span>${
        entry.overflow ? ' <span class="tag conflict">超宽</span>' : ''
      }</td>
      <td>${entry.displayLines.map((l) => `「${l}」`).join('<br>')}</td>
      <td>${rects}</td>`;
    tr.addEventListener('click', () => {
      state.t = entry.start;
      render();
    });
    tbody.appendChild(tr);
  }
}

function setTime(t) {
  const duration = state.config.duration ?? 27_000;
  state.t = Math.max(0, Math.min(duration, Math.round(t)));
  render();
}

$('dataset').addEventListener('change', async (event) => {
  state.dataset = event.target.value;
  await loadData();
});
$('aspect').addEventListener('change', (event) => {
  state.aspect = event.target.value;
  fitCanvas();
  renderEventsTable();
  render();
});
$('source').addEventListener('change', (event) => {
  state.source = event.target.value;
  render();
});
$('scrub').addEventListener('input', (event) => setTime(Number(event.target.value)));
$('step-back').addEventListener('click', () => setTime(state.t - FRAME_MS));
$('step-forward').addEventListener('click', () => setTime(state.t + FRAME_MS));

$('play').addEventListener('click', togglePlay);
function togglePlay() {
  state.playing = !state.playing;
  $('play').textContent = state.playing ? '暂停' : '播放';
  state.lastTick = null;
  if (state.playing) requestAnimationFrame(tick);
}
function tick(now) {
  if (!state.playing) return;
  if (state.lastTick !== null) {
    const next = state.t + (now - state.lastTick);
    const duration = state.config.duration ?? 27_000;
    if (next >= duration) {
      setTime(duration);
      togglePlay();
      return;
    }
    setTime(next);
  }
  state.lastTick = now;
  requestAnimationFrame(tick);
}

document.addEventListener('keydown', (event) => {
  if (event.target.tagName === 'SELECT') return;
  if (event.code === 'Space') {
    event.preventDefault();
    togglePlay();
  } else if (event.key === 'ArrowLeft') {
    setTime(state.t - FRAME_MS);
  } else if (event.key === 'ArrowRight') {
    setTime(state.t + FRAME_MS);
  }
});

loadData().catch((error) => {
  console.error(error);
  document.querySelector('main').insertAdjacentHTML(
    'beforeend',
    `<p class="tag conflict">加载失败：${error.message}（请用 npm run demo 起本地服务，不要 file:// 直开）</p>`,
  );
});
