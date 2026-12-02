// Canvas 2D 演示：渲染只读取引擎/会话状态，所有交互都转成纯数据动作。
// 重开与回放不依赖任何画面动画，只重放操作日志。

import { analyze } from '../src/engine.js';
import { edgeKey, selectedNeighbors } from '../src/graph.js';
import { GameSession, replay } from '../src/session.js';
import { levels } from '../src/levels.js';
import { makeLayout } from './layout.js';

const canvas = document.querySelector('#board');
const ctx = canvas.getContext('2d');
const statusEl = document.querySelector('#status');
const logEl = document.querySelector('#log');
const levelSelect = document.querySelector('#level');

for (const level of levels) {
  const option = document.createElement('option');
  option.value = level.id;
  option.textContent = level.name;
  levelSelect.appendChild(option);
}

let session = new GameSession(levels[0]);
let layout = makeLayout(session.state.graph);
let replayLog = null; // 非空时进入回放模式，逐回合重放这份日志

function resize() {
  canvas.width = layout.width;
  canvas.height = layout.height;
}

function pointOf(nodeId) {
  return layout.positions.get(nodeId);
}

function drawEdge(a, b, active) {
  const p = pointOf(a);
  const q = pointOf(b);
  ctx.beginPath();
  ctx.moveTo(p.x, p.y);
  ctx.lineTo(q.x, q.y);
  ctx.strokeStyle = active ? '#9fb4c4' : '#3a4a57';
  ctx.lineWidth = active ? 6 : 3;
  ctx.setLineDash(active ? [] : [7, 7]);
  ctx.stroke();
  ctx.setLineDash([]);
}

function drawNode(node) {
  const p = pointOf(node.id);
  if (node.station) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 17, 0, Math.PI * 2);
    ctx.fillStyle = '#24414f';
    ctx.fill();
    ctx.strokeStyle = '#7fd0c0';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.fillStyle = '#dff3ee';
    ctx.font = '12px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(node.station, p.x, p.y + 4);
  } else {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#7c8e9b';
    ctx.fill();
  }
}

function drawSwitch(sw) {
  const p = pointOf(sw.id);
  const position = session.state.switchPositions.get(sw.id);
  const occupied = session.state.vehicles.some((v) => v.cells.includes(sw.id));
  ctx.beginPath();
  ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
  ctx.fillStyle = occupied ? '#5a3b3b' : '#3d3522';
  ctx.fill();
  ctx.strokeStyle = occupied ? '#e0836b' : '#e8c766';
  ctx.lineWidth = 2;
  ctx.stroke();
  // 高亮当前接通的分支
  for (const neighbor of selectedNeighbors(sw, position)) {
    const q = pointOf(neighbor);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    ctx.strokeStyle = 'rgba(232,199,102,0.55)';
    ctx.lineWidth = 9;
    ctx.stroke();
  }
  ctx.fillStyle = '#f0e2b0';
  ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(sw.id, p.x, p.y - 16);
}

function drawSignal(signal) {
  const p = pointOf(signal.a);
  const q = pointOf(signal.b);
  const mx = (p.x + q.x) / 2;
  const my = (p.y + q.y) / 2;
  const red = session.state.signalStates.get(signal.id) === 'red';
  ctx.beginPath();
  ctx.arc(mx, my, 9, 0, Math.PI * 2);
  ctx.fillStyle = red ? '#d9534f' : '#4caf6d';
  ctx.fill();
  ctx.strokeStyle = '#101923';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = '#e7eef4';
  ctx.font = '9px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(signal.id, mx, my - 13);
}

function drawVehicle(vehicle) {
  const head = pointOf(vehicle.cells[0]);
  // 车身
  for (let i = vehicle.cells.length - 1; i >= 0; i -= 1) {
    const p = pointOf(vehicle.cells[i]);
    ctx.beginPath();
    ctx.arc(p.x, p.y, i === 0 ? 14 : 11, 0, Math.PI * 2);
    ctx.fillStyle = vehicle.color;
    ctx.fill();
    ctx.strokeStyle = '#101923';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  ctx.fillStyle = '#101923';
  ctx.font = 'bold 11px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(vehicle.id, head.x, head.y + 4);
  // 清单进度
  const done = vehicle.nextIndex;
  ctx.fillStyle = '#cfdde6';
  ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
  ctx.fillText(`${done}/${vehicle.stations.length}${vehicle.finished ? ' ✓' : ''}`, head.x, head.y + 28);
}

function drawPreview(plan) {
  for (const move of plan.moves) {
    const p = pointOf(move.from);
    const q = pointOf(move.to);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
    ctx.strokeStyle = 'rgba(127,208,138,0.9)';
    ctx.lineWidth = 4;
    ctx.setLineDash([10, 6]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(q.x, q.y, 7, 0, Math.PI * 2);
    ctx.strokeStyle = '#7fd08a';
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }
}

function render() {
  layout = makeLayout(session.state.graph);
  resize();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const { graph, switchPositions } = session.state;

  // 轨条（按岔道接通状态区分实线/虚线）
  const drawn = new Set();
  for (const edge of graphNodesEdges(graph)) {
    const key = edgeKey(edge.a, edge.b);
    if (drawn.has(key)) continue;
    drawn.add(key);
    let active = true;
    for (const end of [edge.a, edge.b]) {
      const sw = graph.switches.get(end);
      if (sw) {
        const other = end === edge.a ? edge.b : edge.a;
        if (!selectedNeighbors(sw, switchPositions.get(sw.id)).includes(other)) active = false;
      }
    }
    drawEdge(edge.a, edge.b, active);
  }

  for (const node of graph.nodes.values()) drawNode(node);
  for (const sw of graph.switches.values()) drawSwitch(sw);
  for (const signal of graph.signals.values()) drawSignal(signal);

  const plan = session.previewTurn();
  drawPreview(plan);
  for (const vehicle of session.state.vehicles) drawVehicle(vehicle);

  renderStatus(plan);
}

function graphNodesEdges(graph) {
  const edges = [];
  for (const [a, neighbors] of graph.adjacency) {
    for (const b of neighbors) if (a < b) edges.push({ a, b });
  }
  return edges;
}

function renderStatus(plan) {
  const report = analyze(session.state, plan);
  const lines = [];
  lines.push(`回合 ${session.state.turn}　${session.won ? '🎉 全部巡检完成' : '调度中'}`);
  for (const entry of report) {
    const label = {
      ready: '可前进', waiting: '等待中', deadlocked: '堵死',
    }[entry.kind] ?? entry.kind;
    lines.push(`· ${entry.vehicleId}：${label}（${entry.detail ?? entry.reason}）`);
  }
  if (plan.waits.length) {
    lines.push(`本回合拦截：${plan.waits.map((w) => `${w.vehicleId}[${w.reason}]`).join('，')}`);
  }
  statusEl.innerHTML = lines.join('<br>');
}

function appendLog(text) {
  logEl.textContent = `> ${text}\n` + logEl.textContent;
}

// ---- 交互：点击岔道扳动、点击信号机切灯 ----
canvas.addEventListener('click', (event) => {
  const rect = canvas.getBoundingClientRect();
  const x = (event.clientX - rect.left) * (canvas.width / rect.width);
  const y = (event.clientY - rect.top) * (canvas.height / rect.height);
  for (const sw of session.state.graph.switches.values()) {
    const p = pointOf(sw.id);
    if (Math.hypot(p.x - x, p.y - y) < 16) {
      const current = session.state.switchPositions.get(sw.id);
      const next = sw.branches.find((b) => b !== current);
      const result = session.applyControl('switch', sw.id, next);
      appendLog(result.ok ? `扳岔道 ${sw.id} → ${next}` : `拒绝扳 ${sw.id}：${result.detail}`);
      render();
      return;
    }
  }
  for (const signal of session.state.graph.signals.values()) {
    const p = pointOf(signal.a);
    const q = pointOf(signal.b);
    const mx = (p.x + q.x) / 2;
    const my = (p.y + q.y) / 2;
    if (Math.hypot(mx - x, my - y) < 14) {
      const current = session.state.signalStates.get(signal.id);
      const desired = current === 'red' ? 'green' : 'red';
      const result = session.applyControl('signal', signal.id, desired);
      appendLog(result.ok ? `信号 ${signal.id} → ${desired}` : `拒绝切 ${signal.id}：${result.detail}`);
      render();
      return;
    }
  }
});

document.querySelector('#commit').addEventListener('click', () => {
  const { plan, events } = session.commitTurn();
  appendLog(`提交回合 ${plan.turn}：${plan.moves.length} 台移动，${plan.waits.length} 台等待`);
  for (const evt of events.filter((e) => e.type === 'inspection')) {
    appendLog(`  ${evt.vehicleId} 完成站点 ${evt.station}`);
  }
  render();
});

document.querySelector('#undo-control').addEventListener('click', () => {
  const result = session.undoControl();
  appendLog(result.ok ? '撤销最近一次控制动作' : `无法撤销：${result.detail}`);
  render();
});

document.querySelector('#undo-turn').addEventListener('click', () => {
  const result = session.undoTurn();
  appendLog(result.ok ? '撤销上一回合' : `无法撤销：${result.detail}`);
  render();
});

document.querySelector('#restart').addEventListener('click', () => {
  replayLog = null;
  session.restart();
  appendLog('关卡重开（仅依据关卡数据重建）');
  render();
});

document.querySelector('#replay').addEventListener('click', () => {
  // 回放完全依据日志重建一个新会话，与当前画面状态无关。
  const replayed = replay(session.level, session.log);
  replayLog = [...session.log];
  session = replayed;
  appendLog(`回放完成：依据 ${replayLog.length} 条日志重建，当前回合 ${session.state.turn}`);
  render();
});

document.querySelector('#export-log').addEventListener('click', () => {
  logEl.textContent = JSON.stringify(session.log, null, 2) + '\n\n' + logEl.textContent;
});

levelSelect.addEventListener('change', () => {
  const level = levels.find((l) => l.id === levelSelect.value);
  replayLog = null;
  session = new GameSession(level);
  layout = makeLayout(session.state.graph);
  appendLog(`切换关卡：${level.name}`);
  render();
});

// 暴露给控制台便于手工验证
window.__game = {
  get session() { return session; },
};

render();
