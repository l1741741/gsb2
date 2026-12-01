// 浏览器应用控制器：把纯规则引擎接到 Canvas 棋盘与 DOM 面板上。
// 所有规则判定仍在 engine 中；本文件只负责交互、渲染调度与回放文件操作。

import { LEVELS, getLevel } from '../engine/levels.js';
import { GameSession } from '../engine/session.js';
import { parseReplay, runReplay, replayFileName } from '../engine/replay.js';
import { TERRAIN, TERRAIN_ORDER, dirBetween, edgeKey, terrainAt } from '../engine/terrain.js';
import { boardSize, cellFromPoint, pickAt, renderBoard } from './board-render.js';

const DEMO_STEP_MS = 300;

export class DrillApp {
  constructor() {
    this.canvas = document.querySelector('#board');
    this.ctx = this.canvas.getContext('2d');
    this.levelIndex = 0;
    this.level = LEVELS[0];
    this.session = new GameSession(this.level);
    this.selectedTeamId = 'A';
    this.tool = 'move'; // 'move' | 'cable'：决定画布点击的语义
    this.hover = null;
    this.modalName = null;
    this.demo = { playing: false, timer: null, index: 0, commands: [] };
    this.completed = this._loadCompleted();
    this.dpr = 1;

    this._cacheDom();
    this._buildTerrainTable();
    this._buildLevelTabs();
    this._buildTeamCards();
    this._setupCanvasSize();
    this._bindEvents();
    this.refresh();
    this._syncToolButtons();
    this._setDefaultMessage();
    this._startLoop();

    // 浏览器冒烟测试钩子（CDP 脚本通过 window.__drill 驱动）。
    window.__drill = this;
  }

  // ---------------------------------------------------------------- DOM
  _cacheDom() {
    this.dom = {
      levelTabs: document.querySelector('#level-tabs'),
      teamList: document.querySelector('#team-list'),
      objectiveList: document.querySelector('#objective-list'),
      deviceList: document.querySelector('#device-list'),
      logList: document.querySelector('#log-list'),
      batteryFill: document.querySelector('#battery-fill'),
      batteryValue: document.querySelector('#battery-value'),
      batteryNote: document.querySelector('#battery-note'),
      hudTurn: document.querySelector('#hud-turn'),
      hudStatus: document.querySelector('#hud-status'),
      messageLine: document.querySelector('#message-line'),
      btnUndo: document.querySelector('#btn-undo'),
      btnRestart: document.querySelector('#btn-restart'),
      btnDemo: document.querySelector('#btn-demo'),
      btnExport: document.querySelector('#btn-export'),
      btnImport: document.querySelector('#btn-import'),
      btnRules: document.querySelector('#btn-rules'),
      toolMove: document.querySelector('#tool-move'),
      toolCable: document.querySelector('#tool-cable'),
      overlay: document.querySelector('#result-overlay'),
      resultCard: document.querySelector('#result-card'),
      resultEmoji: document.querySelector('#result-emoji'),
      resultTitle: document.querySelector('#result-title'),
      resultText: document.querySelector('#result-text'),
      btnResultUndo: document.querySelector('#btn-result-undo'),
      btnResultRestart: document.querySelector('#btn-result-restart'),
      btnResultExport: document.querySelector('#btn-result-export'),
      rulesModal: document.querySelector('#rules-modal'),
      replayModal: document.querySelector('#replay-modal'),
      replayText: document.querySelector('#replay-text'),
      replayMsg: document.querySelector('#replay-msg'),
      replayFile: document.querySelector('#replay-file'),
      btnCopyReplay: document.querySelector('#btn-copy-replay'),
      btnDownloadReplay: document.querySelector('#btn-download-replay'),
      btnImportRun: document.querySelector('#btn-import-run'),
      terrainBody: document.querySelector('#terrain-table-body'),
      levelBriefing: document.querySelector('#level-briefing'),
    };
  }

  _buildTerrainTable() {
    this.dom.terrainBody.innerHTML = TERRAIN_ORDER.map((key) => {
      const t = TERRAIN[key];
      return `<tr>
        <td><span class="terrain-swatch" style="background:${t.fill};border-color:${t.edge}"></span>${t.name}
          <code class="terrain-char">${t.char}</code></td>
        <td class="${t.walkable ? 'tag-yes' : 'tag-no'}">${t.walkable ? '可通行' : '不可通行'}</td>
        <td class="${t.cableable ? 'tag-yes' : 'tag-no'}">${t.cableable ? '可敷电缆' : '禁止敷线'}</td>
        <td>${t.note}</td>
      </tr>`;
    }).join('');
  }

  _buildLevelTabs() {
    this.dom.levelTabs.innerHTML = LEVELS.map((level, i) => `
      <button class="level-tab" data-index="${i}" type="button">
        <span class="tab-id">${level.id}</span>${level.name}
      </button>`).join('');
    this.dom.levelTabs.querySelectorAll('.level-tab').forEach((btn) => {
      btn.addEventListener('click', () => this.loadLevel(Number(btn.dataset.index)));
    });
  }

  _buildTeamCards() {
    this.dom.teamList.innerHTML = this.level.teams.map((team) => `
      <button class="team-card" data-team="${team.id}" type="button"
        style="--team-color:${team.color}">
        <div class="t-top"><span class="team-chip"></span>${team.name}
          <span style="margin-left:auto;font-family:var(--mono);font-size:10px;color:var(--faint)">${team.id} 队</span>
        </div>
        <div class="t-pos" data-pos="${team.id}">坐标 –</div>
        <div class="t-key">按 <span class="kbd">${team.id === 'A' ? '1' : '2'}</span> 选择 · 方向键移动</div>
      </button>`).join('');
    this.dom.teamList.querySelectorAll('.team-card').forEach((card) => {
      card.addEventListener('click', () => this.selectTeam(card.dataset.team));
    });
  }

  _setupCanvasSize() {
    const { width, height } = boardSize(this.level);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(width * this.dpr);
    this.canvas.height = Math.round(height * this.dpr);
  }

  _bindEvents() {
    this.canvas.addEventListener('pointermove', (e) => this._onPointerMove(e));
    this.canvas.addEventListener('pointerleave', () => { this.hover = null; this._setDefaultMessage(); });
    this.canvas.addEventListener('click', (e) => this._onCanvasClick(e));

    this.dom.btnUndo.addEventListener('click', () => this.undo());
    this.dom.btnRestart.addEventListener('click', () => this.restart());
    this.dom.btnDemo.addEventListener('click', () => this.toggleDemo());
    this.dom.btnExport.addEventListener('click', () => this.openReplayModal());
    this.dom.btnImport.addEventListener('click', () => this.openImportModal());
    this.dom.btnRules.addEventListener('click', () => this.openModal('rules'));
    this.dom.toolMove.addEventListener('click', () => this.setTool('move'));
    this.dom.toolCable.addEventListener('click', () => this.setTool('cable'));

    this.dom.btnResultUndo.addEventListener('click', () => this.undo());
    this.dom.btnResultRestart.addEventListener('click', () => this.restart());
    this.dom.btnResultExport.addEventListener('click', () => this.openReplayModal());

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => this.closeModal());
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) this.closeModal();
      });
    });

    this.dom.btnCopyReplay.addEventListener('click', () => this._copyReplay());
    this.dom.btnDownloadReplay.addEventListener('click', () => this._downloadReplay());
    this.dom.btnImportRun.addEventListener('click', () => this._runImportedReplay());
    this.dom.replayFile.addEventListener('change', (e) => this._readReplayFile(e));

    window.addEventListener('keydown', (e) => this._onKeyDown(e));
  }

  // -------------------------------------------------------------- 关卡/会话
  loadLevel(index) {
    this.stopDemo();
    this.levelIndex = index;
    this.level = LEVELS[index];
    this.session = new GameSession(this.level);
    this.selectedTeamId = this.level.teams[0].id;
    this.tool = 'move';
    this.hover = null;
    this.modalName = null;
    this._setupCanvasSize();
    this._buildTeamCards();
    this.closeModal();
    this._setDefaultMessage();
    this.refresh();
  }

  restart() {
    this.loadLevel(this.levelIndex);
    this._flashMessage('已重新开始本关。', 'info');
  }

  selectTeam(id) {
    if (!this.level.teams.some((t) => t.id === id)) return;
    this.selectedTeamId = id;
    this.refresh();
  }

  undo() {
    this.stopDemo();
    if (this.session.undo()) {
      this._flashMessage('已撤销上一步，状态与回放序列都已回退。', 'info');
      this.refresh();
    }
  }

  // -------------------------------------------------------------- 动作分发
  dispatch(cmd) {
    const result = this.session.apply(cmd);
    if (!result.ok) {
      this._showError(result.error.message);
      this.refresh();
      return result;
    }
    const firstLine = result.report.lines[0] ?? '动作已执行';
    this._flashMessage(firstLine, 'info');
    if (this.session.state.status === 'won') {
      this.completed.add(this.level.id);
      this._saveCompleted();
    }
    this.refresh();
    return result;
  }

  _currentTeam() {
    return this.session.state.teams.find((t) => t.id === this.selectedTeamId)
      ?? this.session.state.teams[0];
  }

  setTool(tool) {
    this.tool = tool === 'cable' ? 'cable' : 'move';
    this._syncToolButtons();
    this._flashMessage(this.tool === 'cable'
      ? '电缆工具：点击线段敷设/拆除；或点击与所选小队相邻的格子，在小队所在格与该格之间敷一段。'
      : '移动工具：点击相邻格子移动所选小队；点击脚下的设备可操作。', 'info');
  }

  _syncToolButtons() {
    this.dom.toolMove?.classList.toggle('active', this.tool === 'move');
    this.dom.toolCable?.classList.toggle('active', this.tool === 'cable');
  }

  _moveTowardCell(cell) {
    const team = this._currentTeam();
    const dist = Math.abs(cell.x - team.x) + Math.abs(cell.y - team.y);
    if (dist === 0) return;
    if (dist !== 1) {
      this._showError('每回合只能移动一格：请点击与所选小队相邻的格子，或使用方向键 / WASD。');
      return;
    }
    const dir = dirBetween(team, cell);
    if (dir) this.dispatch({ t: 'move', team: this.selectedTeamId, dir });
  }

  _cableAtEdge(pick) {
    this.dispatch({
      t: 'cable',
      team: this.selectedTeamId,
      a: pick.a,
      b: pick.b,
      op: pick.exists ? 'cut' : 'lay',
    });
  }

  _cableTowardCell(cell) {
    const team = this._currentTeam();
    if (Math.abs(cell.x - team.x) + Math.abs(cell.y - team.y) !== 1) {
      this._showError('电缆只能从所选小队所在格敷向相邻格；请先把小队移动到线段端点格。');
      return;
    }
    const exists = this.session.state.cables.has(edgeKey(team, cell));
    this.dispatch({
      t: 'cable',
      team: this.selectedTeamId,
      a: { x: team.x, y: team.y },
      b: cell,
      op: exists ? 'cut' : 'lay',
    });
  }

  _onCanvasClick(event) {
    if (this.demo.playing) return;
    const p = this._toLogical(event);
    const pick = pickAt(this.level, this.session.state, p.x, p.y);
    if (!pick) return;
    if (pick.kind === 'team') {
      this.selectTeam(pick.teamId);
      return;
    }
    if (pick.kind === 'device') {
      this._handleDeviceClick(pick.deviceId);
      return;
    }
    if (this.tool === 'cable') {
      if (pick.kind === 'edge') this._cableAtEdge(pick);
      else if (pick.kind === 'cell') this._cableTowardCell(pick);
      return;
    }
    // 移动工具下，电缆中心线的边命中也按指针所在格子处理，避免“想移动却敷了线”。
    const cell = pick.kind === 'cell' ? pick : cellFromPoint(this.level, p.x, p.y);
    if (cell) this._moveTowardCell(cell);
  }

  _handleDeviceClick(id) {
    const def = this.level.devices.find((d) => d.id === id);
    if (!def) return;
    const team = this._currentTeam();
    const here = team.x === def.x && team.y === def.y;
    const adjacent = Math.abs(team.x - def.x) + Math.abs(team.y - def.y) === 1;
    if (!here && adjacent) {
      // 点击相邻设备格 = 移动过去（移动是本回合动作）；到位后再点设备才操作。
      const dir = dirBetween(team, { x: def.x, y: def.y });
      this.dispatch({ t: 'move', team: this.selectedTeamId, dir });
      return;
    }
    if (!here) {
      this._showError(`${team.name} 需要先到达「${def.name}」所在格（${def.x},${def.y}）才能操作，当前位于（${team.x},${team.y}）。`);
      return;
    }
    if (def.kind === 'switch') {
      this.dispatch({ t: 'switch', team: this.selectedTeamId, id });
    } else if (def.kind === 'load' && def.essential !== true) {
      this.dispatch({ t: 'load', team: this.selectedTeamId, id });
    } else if (def.kind === 'load' && def.essential === true) {
      this._flashMessage(`「${def.name}」是必保检查点，不能断开；保持通电直到确认完成。`, 'info');
    } else if (def.kind === 'contactor') {
      this._flashMessage(`「${def.name}」是自动接触器：线圈所在格通电后，结算时按响应波次自动闭合。`, 'info');
    } else if (def.kind === 'source') {
      this._flashMessage('应急电池车是本关唯一电源；电池电量每回合按待机与负载结算。', 'info');
    }
  }

  _onKeyDown(event) {
    const target = event.target;
    const typing = target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT'
      || target.isContentEditable);
    if (event.key === 'Escape' && this.modalName) { this.closeModal(); return; }
    if (typing || this.modalName) return;

    const key = event.key.toLowerCase();
    if (key === '1') { this.selectTeam(this.level.teams[0].id); return; }
    if (key === '2' && this.level.teams[1]) { this.selectTeam(this.level.teams[1].id); return; }
    if (key === 'm') { this.setTool('move'); return; }
    if (key === 'c') { this.setTool('cable'); return; }
    if ((event.ctrlKey || event.metaKey) && key === 'z') {
      event.preventDefault();
      this.undo();
      return;
    }
    const moveMap = {
      arrowup: 'N', w: 'N',
      arrowdown: 'S', s: 'S',
      arrowleft: 'W', a: 'W',
      arrowright: 'E', d: 'E',
    };
    const dir = moveMap[key];
    if (dir) {
      event.preventDefault();
      if (this.demo.playing) return;
      this.tool = 'move';
      this._syncToolButtons();
      this.dispatch({ t: 'move', team: this.selectedTeamId, dir });
    }
  }

  // -------------------------------------------------------------- 指针
  _toLogical(event) {
    const rect = this.canvas.getBoundingClientRect();
    const { width, height } = boardSize(this.level);
    return {
      x: ((event.clientX - rect.left) / rect.width) * width,
      y: ((event.clientY - rect.top) / rect.height) * height,
    };
  }

  _onPointerMove(event) {
    const p = this._toLogical(event);
    this.hover = pickAt(this.level, this.session.state, p.x, p.y);
    this.canvas.style.cursor = this.hover?.kind === 'team' ? 'pointer'
      : this.hover?.kind === 'device' ? 'pointer'
        : this.hover?.kind === 'edge' ? 'pointer' : 'crosshair';
    this._updateHoverMessage();
  }

  _updateHoverMessage() {
    if (this.stickyError) return;
    const h = this.hover;
    if (!h) { this._setDefaultMessage(); return; }
    if (h.kind === 'team') {
      const team = this.session.state.teams.find((t) => t.id === h.teamId);
      this._setMessage(`选择${team?.name ?? h.teamId}（${h.teamId} 队）作为当前操作小队。`, 'info');
    } else if (h.kind === 'device') {
      const def = this.level.devices.find((d) => d.id === h.deviceId);
      const rt = this.session.state.devices[h.deviceId];
      const stateText = this._deviceStateText(def, rt);
      this._setMessage(`「${def.name}」[${def.id}]：${stateText}。点击查看/操作。`, 'info');
    } else if (h.kind === 'edge') {
      this._setMessage(
        h.exists
          ? `已有电缆（${h.a.x},${h.a.y}）—（${h.b.x},${h.b.y}）：点击拆除（需所选小队在端点格）。`
          : `空线段（${h.a.x},${h.a.y}）—（${h.b.x},${h.b.y}）：点击敷设（需所选小队在端点格，且两端地形允许）。`,
        'info',
      );
    } else if (h.kind === 'cell') {
      const terrain = terrainAt(this.level, h.x, h.y);
      this._setMessage(`格子（${h.x},${h.y}）· ${terrain?.name ?? '未知地形'}：${terrain?.note ?? ''}`, 'info');
    }
  }

  _setDefaultMessage() {
    this.stickyError = false;
    this.dom.messageLine.className = 'toast-bar';
    this.dom.messageLine.textContent = '默认“移动”工具：点击相邻格移动所选小队，点击脚下设备操作；按 C 切到“电缆”工具后点击线段/相邻格敷拆电缆。快捷键 1/2 选队，WASD/方向键移动，M/C 切工具，Ctrl+Z 撤销。';
  }

  _setMessage(text, kind = 'info') {
    this.stickyError = false;
    this.dom.messageLine.className = `toast-bar ${kind}`;
    this.dom.messageLine.textContent = text;
  }

  _showError(text) {
    this.stickyError = true;
    this.dom.messageLine.className = 'toast-bar error';
    this.dom.messageLine.textContent = `✕ ${text}（非法动作不消费回合）`;
  }

  _flashMessage(text, kind) {
    this.stickyError = false;
    this.dom.messageLine.className = `toast-bar ${kind}`;
    this.dom.messageLine.textContent = kind === 'error' ? `✕ ${text}` : `✓ ${text}`;
  }

  // -------------------------------------------------------------- 自动演示
  toggleDemo() {
    if (this.demo.playing) { this.stopDemo(); this._flashMessage('演示已停止。', 'info'); return; }
    this.startDemo();
  }

  startDemo() {
    this.stopDemo();
    this.session = new GameSession(this.level);
    this.selectedTeamId = this.level.teams[0].id;
    this.demo = { playing: true, timer: null, index: 0, commands: [...this.level.demo] };
    this.refresh();
    this._demoStep();
  }

  _demoStep() {
    if (!this.demo.playing) return;
    if (this.demo.index >= this.demo.commands.length) {
      this.demo.playing = false;
      this.refresh();
      return;
    }
    const cmd = this.demo.commands[this.demo.index++];
    const result = this.session.apply(cmd);
    this.refresh();
    if (!result.ok) {
      this.stopDemo();
      this._showError(`自动演示在第 ${this.demo.index} 条指令失败：${result.error.message}`);
      return;
    }
    this.demo.timer = setTimeout(() => this._demoStep(), DEMO_STEP_MS);
  }

  stopDemo() {
    if (this.demo.timer) clearTimeout(this.demo.timer);
    this.demo.timer = null;
    this.demo.playing = false;
    if (this.dom?.btnDemo) this.dom.btnDemo.textContent = '▶ 自动演示解法';
  }

  // 供浏览器冒烟测试使用：同步跑完当前关卡 demo。
  runDemoFast() {
    this.stopDemo();
    this.session = new GameSession(this.level);
    for (const cmd of this.level.demo) {
      const r = this.session.apply(cmd);
      if (!r.ok) throw new Error(`demo 指令失败: ${r.error.code} ${r.error.message}`);
    }
    if (this.session.state.status === 'won') {
      this.completed.add(this.level.id);
      this._saveCompleted();
    }
    this.refresh();
    return this.session.state;
  }

  // -------------------------------------------------------------- 模态/回放
  openModal(name) {
    this.modalName = name;
    if (name === 'replay') {
      this.dom.replayText.value = JSON.stringify(this.session.toReplay(), null, 2);
      this.dom.replayMsg.textContent = '';
      this.dom.replayMsg.className = 'form-msg';
    }
    const modal = name === 'rules' ? this.dom.rulesModal : this.dom.replayModal;
    modal.hidden = false;
  }

  openReplayModal() { this.openModal('replay'); }
  openImportModal() {
    this.dom.replayText.value = '';
    this.dom.replayMsg.textContent = '选择回放 JSON 文件，或把回放内容粘贴到上方文本框，然后点“校验并载入”。';
    this.dom.replayMsg.className = 'form-msg';
    this.openModal('replay');
    this.dom.replayText.focus();
  }

  closeModal() {
    this.modalName = null;
    this.dom?.rulesModal && (this.dom.rulesModal.hidden = true);
    this.dom?.replayModal && (this.dom.replayModal.hidden = true);
  }

  async _copyReplay() {
    const text = this.dom.replayText.value;
    try {
      await navigator.clipboard.writeText(text);
      this._replayMsg('回放 JSON 已复制到剪贴板。', true);
    } catch {
      this.dom.replayText.select();
      document.execCommand('copy');
      this._replayMsg('已选中文本并尝试复制（可手动 Cmd/Ctrl+C）。', true);
    }
  }

  _downloadReplay() {
    const text = this.dom.replayText.value || JSON.stringify(this.session.toReplay(), null, 2);
    let name = 'replay.json';
    try { name = replayFileName(parseReplay(text)); } catch { /* 用默认名 */ }
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    this._replayMsg(`已导出 ${name}（离线 JSON，可随时导入重放）。`, true);
  }

  _readReplayFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      this.dom.replayText.value = String(reader.result ?? '');
      this._replayMsg(`已读取文件 ${file.name}，点击“校验并载入”。`, true);
    };
    reader.onerror = () => this._replayMsg('文件读取失败。', false);
    reader.readAsText(file);
  }

  _runImportedReplay() {
    const text = this.dom.replayText.value.trim();
    if (!text) { this._replayMsg('请先选择文件或粘贴回放 JSON。', false); return; }
    let replay;
    try {
      replay = parseReplay(text);
    } catch (e) {
      this._replayMsg(`回放格式无效：${e.message}`, false);
      return;
    }
    // 回放属于其它关卡时先切换关卡。
    if (replay.levelId !== this.level.id) {
      const target = getLevel(replay.levelId);
      if (!target) { this._replayMsg(`找不到回放对应的关卡：${replay.levelId}`, false); return; }
      this.loadLevel(LEVELS.indexOf(target));
    }
    const result = runReplay(this.level, replay);
    if (!result.ok) {
      const bad = result.results.find((r) => !r.ok);
      this._replayMsg(`回放第 ${(bad?.index ?? 0) + 1} 条指令无法执行：${bad?.error?.message ?? '未知错误'}`, false);
      return;
    }
    this.session = result.session;
    this.selectedTeamId = this.level.teams[0].id;
    this.closeModal();
    this.refresh();
    const s = this.session.state;
    this._flashMessage(`回放校验通过：${replay.commands.length} 条指令，最终状态 ${s.status}（${s.turn} 回合，余电 ${s.battery.energy}）。`, s.status === 'lost' ? 'error' : 'info');
  }

  _replayMsg(text, ok) {
    this.dom.replayMsg.textContent = text;
    this.dom.replayMsg.className = `form-msg ${ok ? 'ok' : 'err'}`;
  }

  // -------------------------------------------------------------- 面板刷新
  refresh() {
    const s = this.session.state;
    const level = this.level;

    // 关卡页签
    this.dom.levelTabs.querySelectorAll('.level-tab').forEach((btn, i) => {
      btn.classList.toggle('active', i === this.levelIndex);
      btn.classList.toggle('completed', this.completed.has(LEVELS[i].id));
    });
    this.dom.levelBriefing.textContent = `${level.name} · ${level.tagline} —— ${level.briefing}`;

    // HUD
    this.dom.hudTurn.textContent = `回合 ${s.turn}`;
    const statusEl = this.dom.hudStatus;
    const statusText = { playing: '演练进行中', won: '演练成功', lost: '电池耗尽' }[s.status];
    statusEl.innerHTML = `<span class="status-dot ${s.status}"></span>${statusText}`;

    // 电池
    const ratio = s.battery.energy / s.battery.capacity;
    this.dom.batteryFill.style.width = `${Math.max(0, ratio * 100)}%`;
    this.dom.batteryFill.className = 'battery-fill' + (ratio <= 0.25 ? ' low' : ratio <= 0.5 ? ' mid' : '');
    this.dom.batteryValue.innerHTML = `${s.battery.energy}<small> / ${s.battery.capacity} 电量</small>`;
    this.dom.batteryNote.textContent = `每回合固定待机损耗 ${s.battery.idleDraw}；通电负载按需求追加扣减。当前回合耗电 ${s.lastReport?.draw ?? 0}。`;

    // 目标
    const cps = level.devices.filter((d) => d.loadType === 'checkpoint');
    this.dom.objectiveList.innerHTML = cps.map((cp) => {
      const rt = s.devices[cp.id];
      const need = cp.need ?? 1;
      const done = rt.progress >= need;
      return `<div class="objective ${rt.powered ? 'powered' : ''} ${done ? 'done' : ''}">
        <span class="obj-dot"></span>
        <span class="obj-name">${cp.name}</span>
        <span class="obj-state">${rt.powered ? `确认 ${rt.progress}/${need}` : `未通电 0/${need}`}</span>
      </div>`;
    }).join('');

    // 设备列表
    this.dom.deviceList.innerHTML = level.devices.map((def) => {
      const rt = s.devices[def.id];
      const stateText = this._deviceStateText(def, rt);
      let cls = '';
      if (def.kind === 'source') cls = 'on';
      else if (def.kind === 'switch') cls = rt.closed ? 'on' : 'off';
      else if (def.kind === 'contactor') cls = 'auto';
      else if (def.loadType === 'checkpoint') cls = rt.powered ? 'on' : '';
      else cls = !rt.enabled ? 'off' : rt.powered ? 'live' : '';
      return `<div class="device-row ${cls}">
        <span class="d-id">${def.id}</span>
        <span class="d-name">${def.name}</span>
        <span class="d-state">${stateText}</span>
      </div>`;
    }).join('');

    // 小队卡片
    this.dom.teamList.querySelectorAll('.team-card').forEach((card) => {
      const id = card.dataset.team;
      const team = s.teams.find((t) => t.id === id);
      card.classList.toggle('selected', id === this.selectedTeamId);
      card.querySelector('[data-pos]').textContent = `坐标 (${team.x}, ${team.y})${id === this.selectedTeamId ? ' · 当前操作' : ''}`;
    });

    // 按钮状态
    this.dom.btnUndo.disabled = !this.session.canUndo();
    this.dom.btnDemo.textContent = this.demo.playing ? '⏸ 停止演示' : '▶ 自动演示解法';

    // 日志（只渲染最近 24 个回合条目）
    const entries = s.log.slice(-24);
    if (entries.length === 0) {
      this.dom.logList.innerHTML = '<div class="log-empty">尚无结算记录。执行第一个动作后，这里会显示网络求解、设备响应与电池结算。</div>';
    } else {
      this.dom.logList.innerHTML = entries.map((entry) => {
        const terminal = entry.report.status === 'won' ? 'terminal-won'
          : entry.report.status === 'lost' ? 'terminal-lost' : '';
        return `<div class="log-entry ${terminal}">
          <span class="log-turn">T${entry.turn}</span>
          <p>${entry.lines.map((line) => this._escapeHtml(line)).join('<br>')}</p>
        </div>`;
      }).join('');
      this.dom.logList.scrollTop = this.dom.logList.scrollHeight;
    }

    // 终态遮罩
    if (s.status === 'playing') {
      this.dom.overlay.hidden = true;
    } else {
      this.dom.overlay.hidden = false;
      this.dom.resultCard.className = `result-card ${s.status}`;
      if (s.status === 'won') {
        this.dom.resultEmoji.textContent = '⚡';
        this.dom.resultTitle.textContent = '抢修成功，检查点全部通电！';
        this.dom.resultText.textContent = `${level.name} 用时 ${s.turn} 回合完成，电池剩余 ${s.battery.energy}/${s.battery.capacity}。可导出回放保存本次操作。`;
      } else {
        this.dom.resultEmoji.textContent = '🔋';
        this.dom.resultTitle.textContent = '电池耗尽，供电中断';
        const cpDone = cps.filter((cp) => s.devices[cp.id].progress >= (cp.need ?? 1)).length;
        this.dom.resultText.textContent = `${level.name} 在第 ${s.turn} 回合耗尽电量，已完成 ${cpDone}/${cps.length} 个检查点确认。撤销一步调整策略，或重新开始。`;
      }
    }
  }

  _deviceStateText(def, rt) {
    if (def.kind === 'source') return `电源 · 余电 ${this.session.state.battery.energy}`;
    if (def.kind === 'switch') return rt.closed ? '已合闸（导通）' : '分闸（断开）';
    if (def.kind === 'contactor') return rt.closed ? '触点闭合（自动）' : '触点断开（自动）';
    if (def.loadType === 'checkpoint') {
      const need = def.need ?? 1;
      return rt.powered ? `通电确认 ${rt.progress}/${need}` : `未通电 0/${need}`;
    }
    if (!rt.enabled) return '已手动断开';
    if (rt.powered) return `通电 · 耗电 ${def.demand ?? 1}/回合`;
    return `待通电 · 需求 ${def.demand ?? 1}`;
  }

  _escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch]);
  }

  // -------------------------------------------------------------- 渲染循环
  _startLoop() {
    const loop = (now) => {
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      renderBoard(this.ctx, this.level, this.session.state, {
        selectedTeamId: this.selectedTeamId,
        hover: this.hover,
        time: now,
      }, now);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  _loadCompleted() {
    try {
      return new Set(JSON.parse(localStorage.getItem('drill-completed') ?? '[]'));
    } catch { return new Set(); }
  }

  _saveCompleted() {
    try {
      localStorage.setItem('drill-completed', JSON.stringify([...this.completed]));
    } catch { /* 隐私模式或 file:// 限制时忽略 */ }
  }
}
