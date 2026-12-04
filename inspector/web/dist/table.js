import { EXPECTED_TIME_TABLE, EXPECTED_THRESHOLD_CASES } from './sample.js';

/** 生成「测试表」Markdown：几个节拍的预期毫秒值 + 阈值核对用例。 */
export function expectedTableMarkdown()         {
  const lines           = [];
  lines.push('# 示例谱面时间核对表');
  lines.push('');
  lines.push('示例谱面 divisions=8；初始 125 BPM（每格 60 ms），tick 32 变速 150 BPM（每格 50 ms），');
  lines.push('tick 48 同拍点变速 100 BPM（每格 75 ms）并插入 500 ms 停拍；音符触发约定在停拍入口侧。');
  lines.push('');
  lines.push('## 节拍 / 格 → 预期播放器毫秒');
  lines.push('');
  lines.push('| tick（整数格） | 拍坐标 | 预期播放器时间 | 事件 / 关联音符 |');
  lines.push('| --- | --- | --- | --- |');
  for (const row of EXPECTED_TIME_TABLE) {
    const notes = row.noteIds && row.noteIds.length > 0 ? `；音符 ${row.noteIds.join('、')}` : '';
    lines.push(`| ${row.tick} | ${row.beatText} | ${row.expectedMs} ms | ${row.context}${notes} |`);
  }
  lines.push('');
  lines.push('## 阈值 → 预期规则结果');
  lines.push('');
  lines.push('边界规则：间隔 Δ 严格小于阈值才判问题，Δ 等于阈值不判；长按端点相接不判重叠。');
  lines.push('');
  lines.push('| 阈值 (ms) | 预期问题数 | 预期问题 id | 说明 |');
  lines.push('| --- | --- | --- | --- |');
  for (const testCase of EXPECTED_THRESHOLD_CASES) {
    lines.push(
      `| ${testCase.thresholdMs} | ${testCase.expectedCount} | ${testCase.expectedIssueIds.join('<br>')} | ${testCase.label} |`,
    );
  }
  lines.push('');
  lines.push('## 拖动前后核对步骤');
  lines.push('');
  lines.push('1. 打开工具并载入内置示例（首屏即示例），把阈值调到 80 ms：问题列表应为 4 条。');
  lines.push('2. 在画布 / 时间轴上拖动播放头到 tick 69（预期 4795 ms）：HUD 应显示播放器 4795 ms、拍坐标 8.625；');
  lines.push('   单步跳到 n14 时选中音符为 n14，时间同样是 4795 ms——播放、拖动、单步三个位置一致。');
  lines.push('3. 拖动到 tick 48 停拍区间（2720–3220 ms）：播放器时间继续增长，谱面拍数锁定 6.00，');
  lines.push('   HUD 出现「停拍中」；n08 长按条横跨整个停拍色带。');
  lines.push('4. 阈值改为 75 ms：D 轨 n13/n14（Δ=75）消失，剩 3 条；改为 60 ms：C 轨 n10/n11（Δ=60）也消失，剩 2 条结构问题。');
  lines.push('5. 导出 Markdown / JSON 报告，报告中的阈值与问题编号必须与当前界面一致；齐奏节列出 n01+n02(@0ms)、n05+n10(@480ms)、n09+n03+n04(@4420ms)、n12+n16(@5620ms)。');
  lines.push('');
  return lines.join('\n');
}
