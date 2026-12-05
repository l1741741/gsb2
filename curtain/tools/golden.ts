/**
 * 金标准生成器：把每套固定回放在固定步网格上的结点坐标、断裂事件
 * 与失败状态序列化成 JSON，写入 tests/golden/。测试和人工核查都以它为
 * 对照基线；任何改变物理行为的改动都会让金标准比对失败，需要显式更新。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SCENARIOS } from '../src/scenarios.ts';
import { ReplayPlayer } from '../src/replay.ts';

const GOLDEN_DIR = new URL('../tests/golden/', import.meta.url).pathname;
const DIGITS = 9;

interface GoldenFrame {
  step: number;
  time: number;
  positions: Array<[number, number]>;
  broken: string[];
}

interface GoldenFile {
  scenario: string;
  fixedDt: number;
  duration: number;
  frames: GoldenFrame[];
  breakEvents: ReturnType<ReplayPlayer['state']>['events'];
  failure: ReturnType<ReplayPlayer['state']>['failure'];
}

async function main(): Promise<void> {
  await mkdir(GOLDEN_DIR, { recursive: true });
  for (const definition of SCENARIOS) {
    const built = definition.build();
    const player = new ReplayPlayer(built.spec, structuredClone(built.script));
    const dt = built.spec.solver.fixedDt;
    const sampleEvery = Math.round(0.1 / dt); // 每 0.1s 采样一帧
    const frames: GoldenFrame[] = [];
    const totalSteps = Math.round(built.script.duration / dt);
    const pushFrame = (): void => {
      const state = player.state();
      frames.push({
        step: state.step,
        time: Number(state.time.toFixed(DIGITS)),
        positions: state.positions.map((point) => [
          Number(point.x.toFixed(DIGITS)),
          Number(point.y.toFixed(DIGITS)),
        ]),
        broken: [...state.brokenLinks],
      });
    };
    pushFrame(); // 初始帧（step 0）
    for (let step = 1; step <= totalSteps; step += 1) {
      player.advance(step * dt);
      const state = player.state();
      // 失败帧的时刻取自错误本身（引擎停在出错前的已完成步）。
      if (player.hasFailed || step % sampleEvery === 0) pushFrame();
      if (player.hasFailed) {
        const lastFrame = frames[frames.length - 1]!;
        lastFrame.time = Number((state.failure?.time ?? state.time).toFixed(DIGITS));
        lastFrame.step = state.step;
        break;
      }
    }
    const finalState = player.state();
    const golden: GoldenFile = {
      scenario: definition.id,
      fixedDt: dt,
      duration: built.script.duration,
      frames,
      breakEvents: finalState.events,
      failure: finalState.failure,
    };
    const target = join(GOLDEN_DIR, `${definition.id}.json`);
    await writeFile(target, `${JSON.stringify(golden, null, 2)}\n`, 'utf8');
    console.log(`写入 ${target}（${frames.length} 帧，断裂 ${golden.breakEvents.length}，失败 ${golden.failure ? golden.failure.reason : '无'}）`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
