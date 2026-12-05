import { analyzeGraph, type AnalysisReport } from '../src/analyzer.js';
import { Replayer, type ReplayResult, type ReplayChoiceView } from '../src/replay.js';
import { formatReport, formatState } from '../src/report.js';
import { formatLiteral } from '../src/conditions.js';
import type { DialogueGraph, State } from '../src/types.js';

/** 重放页应用状态。 */
interface AppState {
  graph?: DialogueGraph;
  replayer?: Replayer;
  nodeId: string;
  state: State;
  history: ReplayResult['steps'];
}

const SAMPLE_FILES: Array<{ file: string; label: string }> = [
  { file: 'revisit-exit.json', label: '样本一：回访后拿新值离开' },
  { file: 'mutex-trap.json', label: '样本二：互斥条件被困' },
  { file: 'two-entries-one-stuck.json', label: '样本三：两入口同一节点，一个卡死' },
  { file: 'kitchen-sink.json', label: '样本四：断链/死路/不可达台词' },
];

const $ = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`页面缺少元素 #${id}`);
  return el;
};

const app: AppState = { nodeId: '', state: {}, history: [] };

function el(tag: string, className?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderStateTable(state: State): HTMLElement {
  const table = el('table', 'state-table');
  const tbody = el('tbody');
  for (const name of Object.keys(state).sort()) {
    const tr = el('tr');
    tr.append(el('th', undefined, name), el('td', undefined, formatLiteral(state[name]!)));
    tbody.append(tr);
  }
  table.append(tbody);
  return table;
}

function renderChoices(choices: ReplayChoiceView[]): HTMLElement {
  const wrap = el('div', 'choice-list');
  if (choices.length === 0) {
    wrap.append(el('p', 'muted', '此节点没有选择项，是正常结尾。'));
    return wrap;
  }
  for (const choice of choices) {
    const card = el('div', `choice-card ${choice.available ? 'available' : 'blocked'}`);
    const head = el('div', 'choice-head');
    head.append(
      el('span', 'choice-index', `#${choice.index}`),
      el('span', 'choice-text', choice.text),
      el('code', undefined, choice.choiceId),
      el('span', 'choice-status', choice.available ? '可用' : '被条件挡住'),
    );
    card.append(head);
    if (choice.conditionText) {
      const cond = el('div', 'choice-condition');
      cond.append(el('span', 'muted', '条件：'), el('code', undefined, choice.conditionText));
      if (choice.explanation?.clause) {
        const c = choice.explanation.clause;
        cond.append(
          el(
            'span',
            c.pass ? 'pass' : 'fail',
            `（实际 ${c.variable}=${formatLiteral(c.actual)}，${c.pass ? '满足' : '不满足'}）`,
          ),
        );
      }
      card.append(cond);
    } else {
      card.append(el('div', 'choice-condition muted', '无条件，恒可用'));
    }
    const changes = el('div', 'choice-changes');
    if (choice.previewChanges.length === 0) {
      changes.append(el('span', 'muted', '值变化：无'));
    } else {
      changes.append(
        el(
          'span',
          undefined,
          '值变化：' +
            choice.previewChanges
              .map((c) => `${c.variable}: ${formatLiteral(c.from)} → ${formatLiteral(c.to)}`)
              .join('；'),
        ),
      );
    }
    card.append(changes);
    card.append(el('div', 'choice-next', `目标节点：${choice.next}`));
    if (choice.available) {
      const btn = el('button', undefined, '走这一步') as HTMLButtonElement;
      btn.addEventListener('click', () => takeStep(choice.choiceId));
      card.append(btn);
    }
    wrap.append(card);
  }
  return wrap;
}

function takeStep(choiceId: string): void {
  if (!app.replayer || !app.graph) return;
  const view = app.replayer.listChoices(app.nodeId, app.state).find((c) => c.choiceId === choiceId);
  if (!view || !view.available) return;
  // 用重放引擎跑这一步，保证页面行为与 CLI/分析器完全一致。
  const result = app.replayer.replay([...app.history.map((s) => s.choiceId), choiceId]);
  const last = result.steps[result.steps.length - 1]!;
  app.history.push(last);
  app.nodeId = last.toNodeId;
  app.state = last.stateAfter;
  renderAll();
}

function stepBack(): void {
  if (app.history.length === 0 || !app.graph) return;
  app.history.pop();
  if (app.history.length === 0) {
    app.nodeId = app.graph.start;
    app.state = resetState(app.graph);
  } else {
    const last = app.history[app.history.length - 1]!;
    app.nodeId = last.toNodeId;
    app.state = last.stateAfter;
  }
  renderAll();
}

function resetState(graph: DialogueGraph): State {
  const state: State = {};
  for (const def of graph.variables) state[def.name] = def.initial;
  return state;
}

function renderHistory(): HTMLElement {
  const wrap = el('div', 'history');
  if (app.history.length === 0) {
    wrap.append(el('p', 'muted', '尚未走任何步骤。'));
    return wrap;
  }
  const ol = el('ol');
  for (const step of app.history) {
    const li = el('li');
    li.append(
      el('strong', undefined, `${step.fromNodeId} → ${step.toNodeId}`),
      el('div', undefined, `选择 ${step.choiceId}「${step.choiceText}」`),
      el('div', 'muted', step.conditionText ? `生效条件：${step.conditionText} [成立]` : '无条件'),
      el(
        'div',
        'muted',
        step.effects.length === 0
          ? '值变化：无'
          : '值变化：' +
              step.effects
                .map((c) => `${c.variable}: ${formatLiteral(c.from)} → ${formatLiteral(c.to)}`)
                .join('；'),
      ),
    );
    ol.append(li);
  }
  wrap.append(ol);
  return wrap;
}

function renderReport(report: AnalysisReport): HTMLElement {
  const wrap = el('div', 'report');
  const pre = el('pre', undefined, formatReport(report).text);
  wrap.append(pre);
  return wrap;
}

function renderAll(): void {
  if (!app.graph || !app.replayer) return;
  const node = app.graph.nodes.find((n) => n.id === app.nodeId);
  $('current-node').textContent = app.nodeId;
  $('current-line').textContent = node?.line ?? '';
  const stateSlot = $('state-slot');
  stateSlot.replaceChildren(renderStateTable(app.state));

  const choices = app.replayer.listChoices(app.nodeId, app.state);
  $('choices-slot').replaceChildren(renderChoices(choices));
  $('history-slot').replaceChildren(renderHistory());

  const replayResult = safeReplay(app.replayer, app.history.map((s) => s.choiceId));
  $('fingerprint-slot').textContent = replayResult
    ? replayResult.fingerprints.join(' || ') || '（起点，暂无步骤指纹）'
    : '当前路径无法重放';
  $('terminal-slot').textContent = replayResult?.isTerminal ? '是（正常结尾）' : '否';
}

function safeReplay(replayer: Replayer, steps: string[]): ReplayResult | null {
  try {
    return replayer.replay(steps);
  } catch {
    return null;
  }
}

async function loadGraphFromFile(file: File): Promise<void> {
  const text = await file.text();
  const graph = JSON.parse(text) as DialogueGraph;
  mountGraph(graph, `本地文件：${file.name}`);
}

async function loadSample(file: string): Promise<void> {
  const response = await fetch(`samples/${file}`);
  if (!response.ok) throw new Error(`样本 ${file} 加载失败：${response.status}`);
  const graph = (await response.json()) as DialogueGraph;
  mountGraph(graph, `内置样本：${file}`);
}

function mountGraph(graph: DialogueGraph, source: string): void {
  app.graph = graph;
  app.replayer = new Replayer(graph);
  app.nodeId = graph.start;
  app.state = resetState(graph);
  app.history = [];
  $('graph-source').textContent = source;
  $('graph-name').textContent = graph.name;

  const report = analyzeGraph(graph);
  $('report-slot').replaceChildren(renderReport(report));
  renderAll();
}

function runPathReplay(): void {
  if (!app.graph || !app.replayer) return;
  const raw = ($('path-input') as HTMLTextAreaElement).value;
  const steps = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const slot = $('path-result');
  try {
    const result = app.replayer.replay(steps);
    const box = el('div', 'path-ok');
    box.append(el('h4', undefined, `重放成功：${result.steps.length} 步，终点 ${result.endNodeId}`));
    const ol = el('ol');
    for (const step of result.steps) {
      const li = el('li');
      li.append(
        el('div', undefined, `${step.fromNodeId} 选 ${step.choiceId} → ${step.toNodeId}`),
        el('div', 'muted', step.conditionText ? `条件 ${step.conditionText} [成立]` : '无条件，恒可用'),
        el(
          'div',
          'muted',
          step.effects.length === 0
            ? '值变化：无'
            : '值变化：' +
                step.effects
                  .map((c) => `${c.variable}: ${formatLiteral(c.from)} → ${formatLiteral(c.to)}`).join('；'),
        ),
      );
      ol.append(li);
    }
    box.append(ol);
    box.append(el('p', undefined, `终点状态：${formatState(result.endState)}`));
    box.append(el('code', 'fingerprint', result.fingerprints.join(' || ')));
    slot.replaceChildren(box);
  } catch (err) {
    const box = el('div', 'path-fail');
    box.append(el('h4', undefined, '路径无法重放'), el('pre', undefined, (err as Error).message));
    slot.replaceChildren(box);
  }
}

function compareEquivalentPaths(): void {
  if (!app.replayer) return;
  const a = ($('equiv-a') as HTMLTextAreaElement).value;
  const b = ($('equiv-b') as HTMLTextAreaElement).value;
  const split = (text: string): string[] =>
    text
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  const slot = $('equiv-result');
  try {
    const ra = app.replayer.replay(split(a));
    const rb = app.replayer.replay(split(b));
    const same =
      ra.fingerprints.join('\n') === rb.fingerprints.join('\n') &&
      ra.endNodeId === rb.endNodeId &&
      ra.endStateKey === rb.endStateKey;
    const box = el('div', same ? 'path-ok' : 'path-fail');
    box.append(
      el('h4', undefined, same ? '定位结果一致 ✓' : '定位结果不一致 ✗'),
      el('p', undefined, `A 终点：${ra.endNodeId} @ ${ra.endStateKey}`),
      el('code', 'fingerprint', 'A: ' + ra.fingerprints.join(' || ')),
      el('p', undefined, `B 终点：${rb.endNodeId} @ ${rb.endStateKey}`),
      el('code', 'fingerprint', 'B: ' + rb.fingerprints.join(' || ')),
    );
    slot.replaceChildren(box);
  } catch (err) {
    const box = el('div', 'path-fail');
    box.append(el('h4', undefined, '比对失败'), el('pre', undefined, (err as Error).message));
    slot.replaceChildren(box);
  }
}

function bindUi(): void {
  const select = $('sample-select') as HTMLSelectElement;
  for (const sample of SAMPLE_FILES) {
    const option = document.createElement('option');
    option.value = sample.file;
    option.textContent = sample.label;
    select.append(option);
  }
  $('load-sample').addEventListener('click', () => {
    void loadSample(select.value).catch((err) => alert((err as Error).message));
  });
  $('file-input').addEventListener('change', (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) void loadGraphFromFile(file).catch((err) => alert(`加载失败：${(err as Error).message}`));
  });
  $('step-back').addEventListener('click', stepBack);
  $('reset-run').addEventListener('click', () => {
    if (!app.graph) return;
    app.nodeId = app.graph.start;
    app.state = resetState(app.graph);
    app.history = [];
    renderAll();
  });
  $('run-path').addEventListener('click', runPathReplay);
  $('run-equiv').addEventListener('click', compareEquivalentPaths);
}

bindUi();
void loadSample(SAMPLE_FILES[0]!.file).catch((err) => {
  $('report-slot').textContent = (err as Error).message;
});
