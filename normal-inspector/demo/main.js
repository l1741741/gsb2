import { parseOBJ } from '../src/obj.js';
import { errorLabel } from '../src/validate.js';
import { MeshViewer } from '../src/viewer.js';

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const viewer = new MeshViewer(canvas);

const state = {
  meshName: '(未载入)',
  mapName: '(未载入)',
};

function fmtVec(vec) {
  return `[${vec.map((x) => x.toFixed(3)).join(', ')}]`;
}

function refresh() {
  viewer.render();
  updateMeshInfo();
  updateBadList();
}

function updateMeshInfo() {
  if (!viewer.mesh) return;
  const { positions, faces } = viewer.mesh;
  $('meshInfo').textContent =
    `${state.meshName}：${positions.length} 顶点 / ${faces.length} 三角面；` +
    `贴图：${state.mapName}`;
}

function updateBadList() {
  const list = $('badList');
  list.innerHTML = '';
  const bad = viewer.report?.badFaces ?? [];
  if (bad.length === 0) {
    list.innerHTML = '<span class="hint">未发现坏面</span>';
    return;
  }
  for (const entry of bad) {
    const btn = document.createElement('button');
    btn.className = 'bad-item';
    if (viewer.focusFace === entry.face) btn.classList.add('focused');
    const kinds = [...new Set(entry.errors.map((e) => errorLabel(e.type)))].join('；');
    btn.textContent = `面 #${entry.sourceFace}（三角 ${entry.face}）：${kinds}`;
    btn.addEventListener('click', () => {
      viewer.focusOnFace(entry.face);
      refresh();
    });
    list.appendChild(btn);
  }
}

function updatePickInfo(picked) {
  const el = $('pickInfo');
  if (!picked) {
    el.textContent = '未命中网格。';
    return;
  }
  const lines = [
    `面 #${picked.sourceFace}（三角索引 ${picked.face}）`,
    `命中点 ${fmtVec(picked.point)}`,
    `采样顶点 ${fmtVec(picked.vertexPos)}`,
  ];
  if (picked.bad) {
    lines.push(`⚠ 坏面：${[...new Set(picked.bad.errors.map((e) => errorLabel(e.type)))].join('；')}`);
  }
  lines.push(`该顶点处切线空间孤岛数：${picked.islands.length}`);
  picked.islands.forEach((island, i) => {
    lines.push(
      `孤岛 ${i + 1}（来自面 #${viewer.mesh.faces[island.face].sourceFace}，手性 w=${island.frame.w}）`,
      `  N ${fmtVec(island.frame.N)}`,
      `  T ${fmtVec(island.frame.T)}`,
      `  B ${fmtVec(island.frame.B)}`,
    );
  });
  el.textContent = lines.join('\n');
}

async function loadMeshText(text, name) {
  const mesh = parseOBJ(text);
  state.meshName = name;
  viewer.setMesh(mesh, name);
  refresh();
}

async function loadSampleMesh(url, name) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`无法载入 ${url}: ${res.status}`);
  await loadMeshText(await res.text(), name);
}

async function loadMapImage(url, name) {
  const img = new Image();
  img.src = url;
  await img.decode();
  viewer.setNormalMapImage(img);
  state.mapName = name;
  refresh();
}

// --- UI wiring -------------------------------------------------------------

$('loadSampleMesh').addEventListener('click', () =>
  loadSampleMesh('../assets/mirrored-strip.obj', '镜像条带').catch((e) => alert(e.message)));
$('loadDefectsMesh').addEventListener('click', () =>
  loadSampleMesh('../assets/defects.obj', '缺陷网格').catch((e) => alert(e.message)));
$('loadSampleMap').addEventListener('click', () =>
  loadMapImage('../assets/ridges-normal.png', '倾斜高低纹').catch((e) => alert(e.message)));
$('loadFlatMap').addEventListener('click', () =>
  loadMapImage('../assets/flat-normal.png', '平坦').catch((e) => alert(e.message)));

$('meshFile').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  await loadMeshText(await file.text(), file.name);
});
$('mapFile').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    await loadMapImage(url, file.name);
  } finally {
    URL.revokeObjectURL(url);
  }
});

const bindLight = (id, key, label) => {
  $(id).addEventListener('input', (ev) => {
    viewer.light[key] = Number(ev.target.value);
    $(label).textContent = ev.target.value;
    viewer.render();
  });
  $(label).textContent = $(id).value;
};
bindLight('azimuth', 'azimuth', 'azVal');
bindLight('elevation', 'elevation', 'elVal');

const bindOption = (id, key) => {
  $(id).addEventListener('change', (ev) => {
    viewer.options[key] = ev.target.checked;
    viewer.render();
  });
};
bindOption('useMap', 'useMap');
bindOption('flipGreen', 'flipGreen');
bindOption('forceW', 'forcePositiveW');
bindOption('highlightBad', 'highlightBad');

$('focusSeam').addEventListener('click', () => {
  viewer.camera.target = [0, 0.5, 0];
  viewer.camera.distance = Math.max((viewer.sceneScale ?? 2) * 0.3, 0.3);
  viewer.render();
});
$('resetCam').addEventListener('click', () => {
  viewer.fitCamera();
  viewer.render();
});

$('exportReport').addEventListener('click', () => {
  if (!viewer.report) return;
  const report = {
    tool: 'gsb2-normal-map-inspector',
    mesh: state.meshName,
    faceCount: viewer.report.faceCount,
    ok: viewer.report.ok,
    counts: viewer.report.counts,
    badFaces: viewer.report.badFaces.map((b) => ({
      face: b.face,
      sourceFace: b.sourceFace,
      line: b.line,
      errors: b.errors.map((e) => ({ ...e, label: errorLabel(e.type) })),
    })),
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'normal-face-report.json';
  a.click();
  URL.revokeObjectURL(a.href);
});

// Camera orbit / zoom / pick.
let dragging = false;
let moved = 0;
canvas.addEventListener('pointerdown', (ev) => {
  dragging = true;
  moved = 0;
  canvas.setPointerCapture(ev.pointerId);
});
canvas.addEventListener('pointermove', (ev) => {
  if (!dragging) return;
  moved += Math.abs(ev.movementX) + Math.abs(ev.movementY);
  viewer.orbit(ev.movementX, ev.movementY);
  viewer.render();
});
canvas.addEventListener('pointerup', (ev) => {
  dragging = false;
  if (moved < 5) {
    const picked = viewer.pick(ev.clientX, ev.clientY);
    updatePickInfo(picked);
    viewer.render();
  }
});
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  viewer.zoom(ev.deltaY);
  viewer.render();
}, { passive: false });

// Boot with the generated sample assets.
Promise.all([
  loadSampleMesh('../assets/mirrored-strip.obj', '镜像条带'),
  loadMapImage('../assets/ridges-normal.png', '倾斜高低纹'),
]).catch((e) => {
  $('pickInfo').textContent =
    `样例资产载入失败：${e.message}\n请先运行 npm run gen:assets，并用 npm run demo 启动服务。`;
});
