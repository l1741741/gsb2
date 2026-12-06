/**
 * 文本报告与可复算 JSON 导出。
 * 报告中的每一条听见记录都带完整路线与每跳依据，可手工逐步复算。
 */
import type { Scene } from './types.js';
import { BANDS } from './types.js';
import type {
  HearingRecord,
  RouteHop,
  SimulationResult,
  SoundTimeline,
  TimelineEvent,
} from './engine.js';
import { assertValidScene } from './scene.js';

function bandName(band: 'low' | 'high'): string {
  return band === 'low' ? '低段' : '高段';
}

function formatRoute(
  scene: Scene,
  soundRoom: string,
  hops: RouteHop[],
): string {
  const roomLabel = (id: string): string => {
    const room = scene.rooms.find((r) => r.id === id);
    return room === undefined ? id : `${room.id}(${room.label})`;
  };
  const edgeLabel = (id: string): string => {
    const edge = scene.edges.find((e) => e.id === id);
    return edge === undefined ? id : `${edge.id}${edge.label === undefined ? '' : `(${edge.label})`}`;
  };
  const parts = [roomLabel(soundRoom)];
  for (const hop of hops) {
    parts.push(
      `--[${edgeLabel(hop.edgeId)} 进@t=${hop.enterAt} 达@t=${hop.arriveAt}` +
        ` 衰减${hop.attenuation.low}/${hop.attenuation.high}]--> ${roomLabel(hop.to)}`,
    );
  }
  return parts.join(' ');
}

/** 单条听见记录的依据明细。 */
export function renderHearing(scene: Scene, record: HearingRecord): string {
  const listener = scene.listeners.find((l) => l.id === record.listenerId);
  const sound = scene.sounds.find((s) => s.id === record.soundId);
  const lines: string[] = [];
  lines.push(
    `听见: 监听员 ${listener?.label ?? record.listenerId} 于 t=${record.arrivalTime}` +
      ` 在 ${record.room} 听见 ${sound?.label ?? record.soundId}` +
      `（发声 t=${record.sourceTime}，窗口 [${record.windowStart}, ${record.windowEnd})）`,
  );
  for (const band of BANDS) {
    if (!record.bandsHeard.includes(band)) continue;
    const threshold = listener?.thresholds[band];
    const route = record.selectedRoutes[band];
    lines.push(
      `  - ${bandName(band)}: 响度 ${record.level[band]} >= 阈值 ${threshold ?? '?'}` +
        `（余量 ${record.headroom.toFixed(2)}）`,
    );
    lines.push(
      `    路线(${route?.length ?? 0} 跳, 同刻共 ${record.routeCount} 条候选): ` +
        formatRoute(scene, sound?.room ?? '?', route ?? []),
    );
  }
  return lines.join('\n');
}

/** 时间轴（某次声音先后通过的门 + 监听员位置）。 */
export function renderTimeline(scene: Scene, timeline: SoundTimeline): string {
  const lines: string[] = [];
  lines.push(
    `时间轴: ${timeline.label} (${timeline.soundId})，发声 t=${timeline.sourceTime}`,
  );

  const tracks = timeline.listenerTracks
    .map((track) => {
      const listener = scene.listeners.find((l) => l.id === track.listenerId);
      const path = track.points.map((p) => `t=${p.t}@${p.room}`).join(' -> ');
      return `    ${listener?.label ?? track.listenerId}: ${path}`;
    })
    .join('\n');
  if (tracks.length > 0) lines.push('  监听员位置:', tracks);

  lines.push('  事件序列:');
  for (const event of timeline.events) {
    lines.push(`    ${formatTimelineEvent(event)}`);
  }
  return lines.join('\n');
}

function formatTimelineEvent(event: TimelineEvent): string {
  switch (event.kind) {
    case 'door-enter':
      return (
        `t=${String(event.enterAt).padStart(6)} 进入门 ${event.edgeId} ${event.from}->${event.to}` +
        `（t=${event.arriveAt} 到达，进入时响度 low=${event.levelOnEnter.low} high=${event.levelOnEnter.high}）`
      );
    case 'door-blocked':
      return (
        `t=${String(event.enterAt).padStart(6)} 门 ${event.edgeId} 关闭，` +
        `${event.from}->${event.to} 的路线被阻断`
      );
    case 'arrival': {
      const who = event.listeners.length === 0
        ? '（该房间此刻无监听员）'
        : ` 监听: ${event.listeners
            .map((l) => `${l.listenerId}[${l.bandsHeard.join(',') || '两频段均未越阈'}]`)
            .join(' ')}`;
      return (
        `t=${String(event.arrivalTime).padStart(6)} 到达 ${event.room}` +
        `（响度 low=${event.level.low} high=${event.level.high}）${who}`
      );
    }
  }
}

/** 完整人类可读报告。 */
export function renderReport(scene: Scene, result: SimulationResult): string {
  const lines: string[] = [];
  lines.push(`===== 听觉推演报告: ${scene.name} =====`);
  lines.push(
    `声音 ${result.summary.soundCount} 个，监听员 ${result.summary.listenerCount} 名，` +
      `波前 ${result.summary.wavefrontCount} 条，听见记录 ${result.summary.hearingCount} 条，` +
      `窗内合并 ${result.summary.suppressedCount} 次，未越阈 ${result.summary.missCount} 次，` +
      `门阻断 ${result.summary.blockedCount} 次`,
  );
  lines.push('');

  lines.push('--- 听见记录（含依据与选中路线）---');
  if (result.hearings.length === 0) {
    lines.push('（没有任何越过阈值的信号）');
  } else {
    for (const record of result.hearings) {
      lines.push(renderHearing(scene, record));
      lines.push('');
    }
  }

  lines.push('--- 回声窗口内被合并的可听到达（窗内只保留最强）---');
  if (result.suppressed.length === 0) {
    lines.push('（无）');
  } else {
    for (const s of result.suppressed) {
      const listener = scene.listeners.find((l) => l.id === s.listenerId);
      const sound = scene.sounds.find((x) => x.id === s.soundId);
      lines.push(
        `  ${listener?.label ?? s.listenerId} @${s.room} t=${s.arrivalTime} ` +
          `${sound?.label ?? s.soundId}: 响度 low=${s.level.low} high=${s.level.high}` +
          ` 频段[${s.bandsHeard.join(',')}] 余量=${s.headroom.toFixed(2)}` +
          ` 窗[${s.windowStart}, ${s.windowEnd}) -> 让给 t=${s.winnerArrivalTime} 的更强记录`,
      );
    }
  }
  lines.push('');

  lines.push('--- 未越阈到达（解释“为什么没听见”）---');
  if (result.misses.length === 0) {
    lines.push('（无）');
  } else {
    for (const miss of result.misses) {
      lines.push(
        `  ${miss.listenerId} @${miss.room} t=${miss.arrivalTime}: ` +
          `响度 low=${miss.level.low}/阈${miss.thresholds.low}, high=${miss.level.high}/阈${miss.thresholds.high}`,
      );
    }
  }
  lines.push('');

  lines.push('--- 关门阻断 ---');
  if (result.blockedAttempts.length === 0) {
    lines.push('（无）');
  } else {
    for (const attempt of result.blockedAttempts) {
      lines.push(
        `  声音 ${attempt.soundId}: t=${attempt.enterAt} 门 ${attempt.edgeId} 关闭，` +
          `${attempt.from}->${attempt.to} 未通过`,
      );
    }
  }
  lines.push('');

  lines.push('--- 每个声音的时间轴 ---');
  for (const timeline of result.timelines) {
    lines.push(renderTimeline(scene, timeline));
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * 导出可逐条复算的 JSON：包含原始场景与完整推演中间量。
 * 复算方式：对每条波前按 hops 依次应用“进入时刻读门状态 + delay + 衰减”。
 */
export function exportReplayJson(rawScene: unknown, result: SimulationResult): string {
  const scene = assertValidScene(rawScene);
  const payload = {
    schemaVersion: 1,
    generatedBy: 'acoustics-preview',
    replayRule:
      '对每条 wavefront 从发声房间与响度出发，逐跳在 hop.enterAt 读取门状态' +
      '（事件表同刻按数组顺序），通过后 hop.arriveAt=enterAt+edge.delay，' +
      '响度逐频段减去 edge.attenuation 并钳制到 0；监听员在 arrivalTime 按 timeline 定位，' +
      '响度 >= 阈值即听见；回声窗口按声音 echoWindow 合并。',
    scene,
    result,
  };
  return JSON.stringify(payload, null, 2);
}
