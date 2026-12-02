// Browser demo: loads the same JSON projects the CLI uses and renders panels
// entirely client-side. No build step, no third-party packages, no network
// beyond fetching the local example files.

import { loadProject } from '../src/project.js';
import { buildPlan, visionLabel } from '../src/conflicts.js';
import { renderPanel, renderSheet, renderZoomStrip } from '../src/svg.js';
import { buildReport } from '../src/report.js';

const EXAMPLES = [
  { file: '../examples/shared-split.json', label: '共享后分流' },
  { file: '../examples/near-parallel.json', label: '两条极相近线' },
  { file: '../examples/zoom-lanes.json', label: '缩放车道辨识' },
  { file: '../examples/protected-clash.json', label: '受保护颜色冲突' },
];

const state = {
  plans: new Map(),
  activeExample: 0,
  theme: 'day',
  vision: 'normal',
  zoomIndex: 0,
  view: 'single',
};

const $ = (selector) => document.querySelector(selector);

async function loadAll() {
  for (const example of EXAMPLES) {
    const response = await fetch(example.file);
    if (!response.ok) throw new Error(`无法加载 ${example.file}: ${response.status}`);
    const project = loadProject(await response.json());
    state.plans.set(example.file, buildPlan(project));
  }
}

function activePlan() {
  return state.plans.get(EXAMPLES[state.activeExample].file);
}

function populateControls() {
  const exampleSelect = $('#example');
  exampleSelect.innerHTML = EXAMPLES.map((example, index) =>
    `<option value="${index}">${example.label}</option>`).join('');

  const plan = activePlan();
  const visionSelect = $('#vision');
  visionSelect.innerHTML = plan.project.visionModes.map((mode) =>
    `<option value="${mode}">${visionLabel(mode)}</option>`).join('');

  const zoomSelect = $('#zoom');
  zoomSelect.innerHTML = plan.project.testZooms.map((zoom, index) =>
    `<option value="${index}">${zoom.label ?? `${Math.round(zoom.scale * 100)}%`}</option>`).join('');
}

function currentSvg() {
  const plan = activePlan();
  if (state.view === 'sheet') return renderSheet(plan);
  if (state.view === 'zoom') return renderZoomStrip(plan, { themeName: state.theme });
  const zoom = plan.project.testZooms[state.zoomIndex];
  return renderPanel(plan, {
    themeName: state.theme,
    visionMode: state.vision,
    zoomScale: zoom.scale,
    zoomLabel: zoom.label,
    width: 720,
    height: 520,
  });
}

function render() {
  const plan = activePlan();
  $('#frame').innerHTML = currentSvg();

  const open = plan.issues.filter((issue) => issue.status === 'open');
  const resolved = plan.issues.filter((issue) => issue.status === 'resolved');
  $('#summary').textContent =
    `${plan.project.name}：${plan.network.corridors.length} 条共享走廊，${plan.network.pointIntersections.length} 个点交叉，`
    + `${plan.issues.length} 个问题（未解决 ${open.length}，已建议 ${resolved.length}）。受保护颜色未被修改。`;

  $('#issues').innerHTML = open.length
    ? `<span class="issue-line">未解决问题（保留，不自动改色）：</span><br>${open
      .map((issue) => `${issue.id} · ${issue.message}`).join('<br>')}`
    : '<span class="issue-line">当前视图无未解决问题。</span>';
}

function setToggle(groupId, value) {
  document.querySelectorAll(`#${groupId} button`).forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.value === value));
  });
}

function download(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function wireEvents() {
  $('#example').addEventListener('change', (event) => {
    state.activeExample = Number(event.target.value);
    state.zoomIndex = 0;
    populateControls();
    render();
  });
  $('#theme').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    state.theme = button.dataset.value;
    setToggle('theme', state.theme);
    render();
  });
  $('#view').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    state.view = button.dataset.value;
    setToggle('view', state.view);
    render();
  });
  $('#vision').addEventListener('change', (event) => {
    state.vision = event.target.value;
    render();
  });
  $('#zoom').addEventListener('change', (event) => {
    state.zoomIndex = Number(event.target.value);
    render();
  });
  $('#export-svg').addEventListener('click', () => {
    download(`${EXAMPLES[state.activeExample].label}.svg`, currentSvg(), 'image/svg+xml');
  });
  $('#export-json').addEventListener('click', () => {
    download(`${EXAMPLES[state.activeExample].label}-conflicts.json`,
      `${JSON.stringify(buildReport(activePlan()), null, 2)}\n`, 'application/json');
  });
}

loadAll()
  .then(() => {
    populateControls();
    wireEvents();
    render();
  })
  .catch((error) => {
    $('#frame').textContent = `初始化失败：${error.message}`;
  });
