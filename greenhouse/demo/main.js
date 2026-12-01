import { circle, group, rectangle } from '../../renderer/src/scene.js';
import { CanvasRenderer } from '../../renderer/src/renderer.js';
import { LEVELS } from '../src/levels.js';
import { Game } from '../src/game.js';

const CELL = 64;
const canvas = document.querySelector('#scene');
const context = canvas.getContext('2d');
const renderer = new CanvasRenderer(context);

const titleEl = document.querySelector('#title');
const hintEl = document.querySelector('#hint');
const statusEl = document.querySelector('#status');
const accountEl = document.querySelector('#account');
const ledgerEl = document.querySelector('#ledger');
const levelsEl = document.querySelector('#levels');

const keyOf = (x, y) => `${x},${y}`;

let levelIndex = 0;
let game = new Game(LEVELS[levelIndex]);
let busy = false; // 回放期间锁定输入

const CELL_FILL = {
  source: '#245b8a',
  channel: '#3a4656',
  oneway: '#3a4656',
  tank: '#5b4632',
  bed: '#2f5d3a',
  drain: '#141b24',
};

function origin() {
  const level = LEVELS[levelIndex];
  return { ox: (canvas.width - level.width * CELL) / 2, oy: 56 };
}

function buildScene() {
  const level = LEVELS[levelIndex];
  const { ox, oy } = origin();
  const nodes = [rectangle({ width: canvas.width, height: canvas.height, fill: '#101923' })];

  for (const cell of level.cells) {
    const x = ox + cell.x * CELL;
    const y = oy + cell.y * CELL;
    const children = [];
    let fill = CELL_FILL[cell.type] ?? '#3a4656';
    if (cell.type === 'gate') fill = game.state.gates[cell.id] ? '#b7791f' : '#9b2c2c';
    children.push(rectangle({ width: CELL - 4, height: CELL - 4, fill, stroke: '#0b1520', lineWidth: 2 }));

    const water = game.state.water[keyOf(cell.x, cell.y)] ?? 0;
    if (water > 0 && cell.type !== 'bed' && cell.type !== 'drain') {
      const cap = cell.capacity ?? 6;
      const h = Math.min(1, water / cap) * (CELL - 12);
      children.push(rectangle({ x: 4, y: CELL - 8 - h, width: CELL - 12, height: h, fill: 'rgba(49,130,206,0.85)' }));
    }
    if (cell.type === 'source') {
      children.push(circle({ x: (CELL - 4) / 2, y: (CELL - 4) / 2, radius: 10, fill: '#90cdf4' }));
    }
    if (cell.type === 'bed') {
      const got = game.state.received[cell.id] ?? 0;
      const ratio = Math.min(1, got / cell.demand);
      const flooded = got > cell.demand + (cell.tolerance ?? 0);
      children.push(rectangle({
        x: 4, y: CELL - 8 - ratio * (CELL - 12), width: CELL - 12, height: ratio * (CELL - 12),
        fill: flooded ? '#e53e3e' : '#3182ce',
      }));
    }
    nodes.push(group({ x, y, children }));
  }

  // 上一回合的水流：蓝线 = 正常流动，橙线 = 溢流
  for (const ev of game.state.lastEvents) {
    if (ev.type !== 'flow') continue;
    const [fx, fy] = ev.from.split(',').map(Number);
    const [tx, ty] = ev.to.split(',').map(Number);
    const ax = ox + fx * CELL + CELL / 2;
    const ay = oy + fy * CELL + CELL / 2;
    const bx = ox + tx * CELL + CELL / 2;
    const by = oy + ty * CELL + CELL / 2;
    const dist = Math.hypot(bx - ax, by - ay);
    nodes.push(group({
      x: ax, y: ay, rotation: Math.atan2(by - ay, bx - ax), zIndex: 5,
      children: [rectangle({ x: 16, y: -2, width: Math.max(0, dist - 32), height: 4, fill: ev.overflow ? '#dd6b20' : '#63b3ed' })],
    }));
  }
  return group({ children: nodes });
}

function drawTexts() {
  const level = LEVELS[levelIndex];
  const { ox, oy } = origin();
  context.save();
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.font = '12px ui-sans-serif, system-ui';
  for (const cell of level.cells) {
    const cx = ox + cell.x * CELL + CELL / 2;
    const cy = oy + cell.y * CELL + CELL / 2;
    context.fillStyle = '#e7eef4';
    if (cell.type === 'gate') {
      context.fillText(`${cell.id} ${game.state.gates[cell.id] ? '开' : '关'}`, cx, cy);
    } else if (cell.type === 'tank') {
      context.fillText(`${game.state.water[keyOf(cell.x, cell.y)] ?? 0}/${cell.capacity}`, cx, cy);
    } else if (cell.type === 'bed') {
      context.fillText(`${game.state.received[cell.id] ?? 0}/${cell.demand}`, cx, cy);
    } else if (cell.type === 'source') {
      context.fillText(`+${cell.rate}`, cx, cy - 18);
    } else if (cell.type === 'oneway') {
      context.fillText({ N: '↑', E: '→', S: '↓', W: '←' }[cell.dir], cx, cy);
    } else if (cell.type === 'drain') {
      context.fillText('排', cx, cy);
    }
  }
  context.font = 'bold 12px ui-sans-serif, system-ui';
  for (const ev of game.state.lastEvents) {
    if (ev.type !== 'flow') continue;
    const [fx, fy] = ev.from.split(',').map(Number);
    const [tx, ty] = ev.to.split(',').map(Number);
    context.fillStyle = ev.overflow ? '#f6ad55' : '#90cdf4';
    context.fillText(String(ev.amount), ox + (fx + tx + 1) * CELL / 2, oy + (fy + ty + 1) * CELL / 2 - 8);
  }
  context.restore();
}

function describe(ev) {
  switch (ev.type) {
    case 'flow': return `${ev.from} → ${ev.to}：${ev.amount} 单位${ev.overflow ? '（溢流！）' : ''}`;
    case 'absorb': return `苗床 ${ev.bed} 吸收 ${ev.amount}（累计 ${ev.total}）`;
    case 'drain': return `排水口 ${ev.at} 排走 ${ev.amount}`;
    case 'spill': return `${ev.at} 无处溢流，损失 ${ev.amount}`;
    default: return JSON.stringify(ev);
  }
}

function render() {
  const level = LEVELS[levelIndex];
  const s = game.state;
  renderer.render(buildScene());
  drawTexts();

  titleEl.textContent = `温室引水 · ${level.name}`;
  hintEl.textContent = level.hint;
  let status = `回合 ${s.turn}/${level.turnLimit} · 浪费 ${s.wasted}/${level.wasteBudget}`;
  if (s.status === 'won') status += ' · ✅ 全部苗床浇足，过关！';
  else if (s.status === 'lost') status += ` · ❌ ${s.failReason}`;
  else status += ' · 进行中';
  statusEl.textContent = status;
  accountEl.textContent = `水量账：累计出水 ${s.emitted} = 管网存水 ${Object.values(s.water).reduce((a, b) => a + b, 0)} + 已浇灌 ${Object.values(s.received).reduce((a, b) => a + b, 0)} + 浪费 ${s.wasted}`;
  ledgerEl.replaceChildren(...s.lastEvents.map((ev) => {
    const li = document.createElement('li');
    li.textContent = describe(ev);
    return li;
  }));
  for (const [i, btn] of [...levelsEl.children].entries()) {
    btn.classList.toggle('active', i === levelIndex);
  }
}

function loadLevel(index) {
  levelIndex = index;
  game = new Game(LEVELS[levelIndex]);
  render();
}

LEVELS.forEach((level, i) => {
  const btn = document.createElement('button');
  btn.textContent = level.name;
  btn.addEventListener('click', () => { if (!busy) loadLevel(i); });
  levelsEl.appendChild(btn);
});

document.querySelector('#end-turn').addEventListener('click', () => { if (!busy) { game.endTurn(); render(); } });
document.querySelector('#undo').addEventListener('click', () => { if (!busy) { game.undo(); render(); } });
document.querySelector('#reset').addEventListener('click', () => { if (!busy) { game.reset(); render(); } });
document.querySelector('#replay').addEventListener('click', () => {
  if (busy) return;
  const log = game.log.map((a) => ({ ...a }));
  game.reset();
  render();
  if (log.length === 0) return;
  busy = true;
  let i = 0;
  const timer = setInterval(() => {
    const action = log[i];
    i += 1;
    if (action.type === 'toggle') game.toggleGate(action.id);
    else game.endTurn();
    render();
    if (i >= log.length) {
      clearInterval(timer);
      busy = false;
    }
  }, 550);
});

canvas.addEventListener('click', (event) => {
  if (busy || game.state.status !== 'playing') return;
  const level = LEVELS[levelIndex];
  const { ox, oy } = origin();
  const rect = canvas.getBoundingClientRect();
  const px = (event.clientX - rect.left) * (canvas.width / rect.width) - ox;
  const py = (event.clientY - rect.top) * (canvas.height / rect.height) - oy;
  const gx = Math.floor(px / CELL);
  const gy = Math.floor(py / CELL);
  const gate = level.cells.find((c) => c.type === 'gate' && c.x === gx && c.y === gy);
  if (gate) {
    game.toggleGate(gate.id);
    render();
  }
});

render();
