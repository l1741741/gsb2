// 命令行自检报告：npm run selftest
import { runSelfChecks } from '../src/selftest.js';

const report = runSelfChecks();
for (const r of report.results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(28)} ${r.name}`);
  console.log(`       ${r.detail}`);
}
console.log(`\n${report.passed}/${report.total} 通过`);
if (!report.ok) {
  process.exitCode = 1;
  const failed = report.results.filter((r) => !r.ok);
  for (const r of failed) console.error(`\n--- ${r.id} 失败 ---\n${r.detail}`);
}
