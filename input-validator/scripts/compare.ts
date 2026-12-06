/**
 * 对比两份配置：静态报告 + 五个回放场景并排展示。
 * 运行：npm run demo
 */
import { InputEngine, analyze, type InputConfig } from '../src/index.ts';
import { conflictedConfig } from '../configs/conflicted.ts';
import { fixedConfig } from '../configs/fixed.ts';
import { scenarios } from '../configs/scenarios.ts';
import { formatRecords, formatReport } from './format.ts';

const configs = [
  { name: '冲突配置 conflicted', config: conflictedConfig },
  { name: '修正配置 fixed', config: fixedConfig },
];

for (const { name, config } of configs) {
  console.log(formatReport(name, analyze(config)));
}

for (const [scenarioName, scenario] of Object.entries(scenarios)) {
  for (const { name, config } of configs) {
    const engine = new InputEngine(config);
    const records = engine.replay(scenario.events);
    console.log(formatRecords(name, `${scenarioName} — ${scenario.description}`, records));
  }
}

// 恢复策略的专门对照：同一序列，全局策略分别取 immediate / waitForNewPress。
// 去掉绑定级 subsetResume，让两种全局策略的差异可见。
console.log('\n════════ 子集恢复策略对照（LB+LS → 松开 LB，LS 保持按住）════════');
for (const mode of ['immediate', 'waitForNewPress'] as const) {
  const config: InputConfig = {
    ...fixedConfig,
    subsetResume: mode,
    bindings: fixedConfig.bindings.map((b) => {
      if (b.id !== 'aim.ls') return b;
      const { subsetResume: _ignored, ...rest } = b;
      return rest;
    }),
  };
  const engine = new InputEngine(config);
  const records = engine.replay(scenarios.subsetResume!.events);
  console.log(formatRecords(`fixed / 全局 subsetResume=${mode}`, 'subsetResume', records));
}
