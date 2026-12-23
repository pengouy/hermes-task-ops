'use strict';
/** 进度解析自检：正样本要识别，负样本不能误判。 */

const { ProgressTracker } = require('../server/progress');

const POS = [
  ['Downloading claude-code-2.1.tgz  45%', 45],
  ['Progress: 78.5 %  processing chunk 12', 78.5],
  ['  3.2MB / 10.0MB  [====>      ]', 32],
  ['1,024KiB of 8,192KiB downloaded', 12.5],
  ['[=========>          ] 47% building', 47],
  ['分析进度 62% · 正在扫描依赖图', 62],
  ['[test] 用例 8/10 通过', 80],
  ['Step 3 of 12: compiling', 25],
  ['编译模块 14/14 完成', 100],
];

const NEG = [
  'src/etl/retry.ts:41',
  'const ratio = a / b;',
  'Reading D:\\work\\src\\index.ts',
  'error TS2345: Argument of type string',
  '[build] 构建成功',
  'CPU 使用率 37% · 内存占用 62%',
  '序列相似度 98.5%',
];

let pass = 0;
let fail = 0;

console.log('— 正样本（应识别）—');
for (const [line, want] of POS) {
  const t = new ProgressTracker();
  t.feed([line]);
  const s = t.snapshot();
  const got = s ? Math.round(s.pct * 10) / 10 : null;
  const ok = got !== null && Math.abs(got - want) < 1.5;
  console.log(`  ${ok ? '✔' : '✘'} ${String(got).padStart(6)}%  期望 ${String(want).padStart(5)}%  │ ${line}`);
  ok ? pass++ : fail++;
}

console.log('— 负样本（不应识别）—');
for (const line of NEG) {
  const t = new ProgressTracker();
  t.feed([line]);
  const s = t.snapshot();
  const ok = !s;
  console.log(`  ${ok ? '✔' : '✘'} ${s ? Math.round(s.pct) + '% ← 误判!' : '未识别'}  │ ${line}`);
  ok ? pass++ : fail++;
}

console.log('— 计数型确认机制（首行不认，同 total 第二行才认）—');
{
  const t = new ProgressTracker();
  t.feed(['归档 03/29']);                       // 像日期，无关键词 → 先观望
  const first = t.snapshot();
  t.feed(['归档 05/29']);                       // 同 total 且递增 → 确认
  const second = t.snapshot();
  const ok = !first && second && Math.abs(second.pct - (5 / 29) * 100) < 1;
  console.log(`  ${ok ? '✔' : '✘'} 首行=${first ? first.pct.toFixed(0) + '%' : '未识别'}  次行=${second ? second.pct.toFixed(1) + '%' : '未识别'}`);
  ok ? pass++ : fail++;
}

console.log('— ETA 估算 —');
{
  const t = new ProgressTracker();
  const base = Date.now();
  for (let i = 1; i <= 5; i++) {
    t.feed([`下载进度 ${i * 10}%`]);
    t.samples[t.samples.length - 1].t = base + i * 1000; // 每秒 +10%
  }
  const eta = t.eta();
  const ok = eta != null && eta > 3000 && eta < 8000;   // 剩 50% ≈ 5s
  console.log(`  ${ok ? '✔' : '✘'} 50% 剩余，速率 10%/s → ETA ${eta}ms（期望 ≈5000）`);
  ok ? pass++ : fail++;
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
