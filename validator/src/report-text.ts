/**
 * 把 ValidationReport 格式化为终端可读的中文文本。
 * CLI 与（未来的）日志复用；Web 端用自己的面板渲染结构化报告。
 */

import type { Action, ValidationReport } from './types.js';

export function actionGlyph(a: Action): string {
  const horizontal = a.dir === -1 ? '←' : a.dir === 1 ? '→' : '·';
  return a.jump === 1 ? `${horizontal}↑` : horizontal;
}

function compactActions(actions: Action[]): string {
  // 每 10 步分组，便于数节拍
  const groups: string[] = [];
  for (let i = 0; i < actions.length; i += 10) {
    const slice = actions.slice(i, i + 10).map(actionGlyph).join('');
    groups.push(`${String(i).padStart(4)} ${slice}`);
  }
  return groups.join('\n');
}

function fmtPos(x: number, y: number): string {
  return `(${x.toFixed(1)}, ${y.toFixed(1)})`;
}

export function formatReport(r: ValidationReport, opts: { trace?: boolean } = {}): string {
  const lines: string[] = [];
  const inp = r.input;
  lines.push('═══════════════════════════════════════════════════════');
  lines.push(`关卡校验报告：${r.levelName}（id=${r.levelId}）`);
  lines.push(`指纹：${r.inputFingerprint}   引擎：${r.engineVersion}`);
  lines.push(
    `输入：dt=${inp.dt}s 时限=${inp.timeLimit}s（${inp.maxTicks} 步） 搜索预算 maxNodes=${inp.search.maxNodes} maxTicks=${inp.search.maxTicks}`,
  );
  lines.push(
    `统计：耗时 ${r.stats.elapsedMs}ms；探索节点 ${r.stats.exploredNodes}；展开 ${r.stats.expandedNodes}；` +
      `动作转移 ${r.stats.transitions}；时间步层 ${r.stats.ticksExplored}；可达状态 ${r.diagnostics.reachableCount}`,
  );
  for (const w of r.warnings) lines.push(`⚠ 配置警告：${w}`);
  lines.push('───────────────────────────────────────────────────────');

  if (r.verdict === 'found') {
    lines.push(`结论：✅ FOUND —— ${r.summary}`);
    const route = r.route!;
    lines.push('');
    lines.push(`动作序列（${route.lengthTicks} 步，每步 ${inp.dt}s； glyph: ←/→/· 水平意图，↑ 本步跳跃）：`);
    lines.push(compactActions(route.actions));
    if (route.waitSegments.length > 0) {
      lines.push('');
      lines.push('等待/随动段（dir=0 且未跳，且踩在支撑面上）：');
      for (const w of route.waitSegments) {
        const plat = inp.platforms.find((p) => p.id === w.supportId);
        const kind = w.onMovingPlatform ? `周期运动台面(${plat?.motion?.axis ?? '?'})` : '静态面/边界';
        lines.push(
          `  tick ${String(w.startTick).padStart(3)}–${String(w.endTick).padStart(3)}  ` +
            `t=${(w.startTick * inp.dt).toFixed(2)}–${(w.endTick * inp.dt).toFixed(2)}s  ` +
            `${w.duration.toFixed(2)}s  支撑=${w.supportId} [${kind}]`,
        );
      }
    }
    if (opts.trace) {
      lines.push('');
      lines.push('逐帧重放（固定步长，与报告同一输入）：');
      lines.push('  tick   t(s)   动作     角色左上角(x,y)      脚底y    vy(px/s)  支撑');
      for (const f of r.frames) {
        const act = f.action ? actionGlyph(f.action) : '出生';
        lines.push(
          `  ${String(f.tick).padStart(4)}  ${f.t.toFixed(2).padStart(5)}  ${act.padEnd(6)}  ` +
            `${fmtPos(f.x, f.y).padEnd(16)} ${f.feetY.toFixed(1).padStart(7)}  ${f.vyPxPerSec.toFixed(0).padStart(7)}  ` +
            `${f.grounded ? f.support ?? 'bounds' : '空中'}`,
        );
      }
    }
  } else if (r.verdict === 'impossible') {
    lines.push(`结论：❌ IMPOSSIBLE —— 可确证时限内没路`);
    lines.push(r.summary);
    const proof = r.diagnostics.proof;
    if (proof) {
      lines.push(
        `证明方式：${proof.kind === 'deadline' ? '到达时限步上限且预算未耗尽（时间扩展状态图已枚举完）' : '可达状态层提前穷尽'}；` +
          `节点 ${proof.exploredNodes} / 展开 ${proof.expandedNodes} / 转移 ${proof.transitions} / 步层 ${proof.ticksExplored}`,
      );
    }
    printDiagnostics(lines, r);
  } else {
    lines.push(`结论：⚠ SEARCH_LIMIT —— 已到搜索限制，不能确证`);
    lines.push(r.summary);
    const lim = r.diagnostics.limit;
    if (lim) {
      lines.push(`限制：${lim.kind}=${lim.value}；已探索节点 ${lim.exploredNodes}；已进步 ${lim.ticksExplored} 层`);
    }
    printDiagnostics(lines, r);
  }

  lines.push('═══════════════════════════════════════════════════════');
  return lines.join('\n');
}

function printDiagnostics(lines: string[], r: ValidationReport): void {
  const groups = r.diagnostics.blockedGroups;
  if (groups.length > 0) {
    lines.push('');
    lines.push('实际被挡路段（均来自 BFS 中真实可达状态的动作扩张）：');
    for (const g of groups) {
      const barrier = r.input.barriers.find((b) => b.id === g.barrierId);
      lines.push(
        `  ■ 挡板 ${g.barrierId}${barrier ? `（${barrier.label}）` : ''}：累计 ${g.count} 次被挡尝试，` +
          `tick ${g.firstTick}–${g.lastTick}（t=${(g.firstTick * r.input.dt).toFixed(2)}–${(g.lastTick * r.input.dt).toFixed(2)}s）`,
      );
      for (const seg of g.segments.slice(0, 8)) {
        lines.push(
          `      tick ${String(seg.tick).padStart(4)} t=${seg.t.toFixed(2)} 动作=${actionGlyph(seg.action).padEnd(4)} ` +
            `线段 ${fmtPos(seg.from.x, seg.from.y)} → ${fmtPos(seg.to.x, seg.to.y)}  ` +
            `挡板矩形 ${fmtPos(seg.barrierRect.x, seg.barrierRect.y)} ${seg.barrierRect.w.toFixed(0)}×${seg.barrierRect.h.toFixed(0)}`,
        );
      }
      if (g.segments.length > 8) lines.push(`      …（另有 ${g.segments.length - 8} 条采样路段，见 JSON / 浏览器叠加）`);
    }
  } else {
    lines.push('');
    lines.push('（没有采集到挡板被挡尝试；若结论为无路，瓶颈可能在台面可达性/跳跃能力/几何连通性。）');
  }

  if (r.diagnostics.lastReachable.length > 0) {
    lines.push('');
    lines.push('最后可达的时空位置（BFS 确实访问过，按到出口距离与被挡情况筛选）：');
    for (const p of r.diagnostics.lastReachable.slice(0, 10)) {
      lines.push(
        `  tick ${String(p.tick).padStart(4)} t=${p.t.toFixed(2)} 左上角=${fmtPos(p.x, p.y)} 脚底=${p.feetY.toFixed(1)}  ` +
          `${p.grounded ? `踩在 ${p.support ?? 'bounds'}` : '空中'}  距出口 ${p.distanceToExit.toFixed(1)}px` +
          (p.blockedAttempts > 0 ? `  该状态有 ${p.blockedAttempts} 次挡板被挡` : ''),
      );
    }
  }
}

export function formatCompare(
  file: string,
  a: ValidationReport,
  b: ValidationReport,
  setsA: string[],
  setsB: string[],
): string {
  const lines: string[] = [];
  lines.push('═══════════════════════════════════════════════════════');
  lines.push(`相位/参数对比：${file}`);
  lines.push(`A 输入覆盖：${setsA.length ? setsA.join('；') : '（关卡文件原样）'}`);
  lines.push(`B 输入覆盖：${setsB.length ? setsB.join('；') : '（关卡文件原样）'}`);
  lines.push('───────────────────────────────────────────────────────');
  const row = (tag: string, r: ValidationReport): string =>
    `  ${tag}: verdict=${r.verdict.toUpperCase().padEnd(14)} fp=${r.inputFingerprint}  ` +
    `节点=${r.stats.exploredNodes} 步层=${r.stats.ticksExplored}` +
    (r.route ? ` 路线=${r.route.lengthTicks}步/${r.route.duration.toFixed(2)}s 等待=${r.route.waitSegments.reduce((s, w) => s + w.duration, 0).toFixed(2)}s` : '');
  lines.push(row('A', a));
  lines.push(row('B', b));
  lines.push('───────────────────────────────────────────────────────');

  if (a.verdict === 'found' && b.verdict !== 'found') {
    lines.push(`变化解释：A 有路线而 B 没有（${b.verdict}）。`);
    if (b.verdict === 'impossible' && b.diagnostics.proof) {
      lines.push(
        `B 已在 ${b.input.maxTicks} 步时限内穷尽时空状态图（${b.diagnostics.proof.kind}），属于可确证没路，不是搜索不足。`,
      );
    } else if (b.verdict === 'search-limited' && b.diagnostics.limit) {
      lines.push(`B 撞到搜索预算 ${b.diagnostics.limit.kind}=${b.diagnostics.limit.value}，结论仅为搜索受限。`);
    }
  } else if (a.verdict !== 'found' && b.verdict === 'found') {
    lines.push('变化解释：A 无路而 B 找到了路线（参数变化打开了新的时间窗口）。');
  } else if (a.verdict === 'found' && b.verdict === 'found') {
    const da = a.route!.duration;
    const db = b.route!.duration;
    lines.push(`变化解释：两者都有路线；A 用时 ${da.toFixed(2)}s（${a.route!.lengthTicks} 步），B 用时 ${db.toFixed(2)}s（${b.route!.lengthTicks} 步）。`);
    const wa = a.route!.waitSegments.filter((w) => w.onMovingPlatform).reduce((s, w) => s + w.duration, 0);
    const wb = b.route!.waitSegments.filter((w) => w.onMovingPlatform).reduce((s, w) => s + w.duration, 0);
    lines.push(`周期台面上等待：A ${wa.toFixed(2)}s，B ${wb.toFixed(2)}s。`);
  } else {
    lines.push('变化解释：两者都未找到路线；对比各自诊断中的被挡路段与最后可达位置。');
  }

  // 对比挡板被挡的时间窗
  const ids = new Set([
    ...a.diagnostics.blockedGroups.map((g) => g.barrierId),
    ...b.diagnostics.blockedGroups.map((g) => g.barrierId),
  ]);
  for (const id of ids) {
    const ga = a.diagnostics.blockedGroups.find((g) => g.barrierId === id);
    const gb = b.diagnostics.blockedGroups.find((g) => g.barrierId === id);
    lines.push(`挡板 ${id}：`);
    lines.push(
      `  A 被挡 ${ga?.count ?? 0} 次${ga ? `，tick ${ga.firstTick}–${ga.lastTick}（t ${(ga.firstTick * a.input.dt).toFixed(2)}–${(ga.lastTick * a.input.dt).toFixed(2)}s）` : '，无尝试'}`,
    );
    lines.push(
      `  B 被挡 ${gb?.count ?? 0} 次${gb ? `，tick ${gb.firstTick}–${gb.lastTick}（t ${(gb.firstTick * b.input.dt).toFixed(2)}–${(gb.lastTick * b.input.dt).toFixed(2)}s）` : '，无尝试'}`,
    );
  }

  if (b.verdict !== 'found') {
    lines.push('');
    lines.push('B 的关键诊断：');
    printDiagnostics(lines, b);
  }
  lines.push('═══════════════════════════════════════════════════════');
  return lines.join('\n');
}
