'use strict';
/**
 * 输出着色自检：整行角色判定 + 行内片段 + HTML 转义安全。
 * colorize.js 是浏览器脚本（挂 window），这里造一个假 window 直接 require。
 */

const path = require('path');
global.window = {};
require(path.join(__dirname, '..', 'public', 'colorize.js'));
const { lineRole, colorizeLine } = global.window.TVColor;

const ROLE = [
  ['error TS2345: Argument of type string', 'r-err'],
  ['stderr │ npm ERR! code ELIFECYCLE', 'r-err'],
  ['✘ 测试失败 3 个', 'r-err'],
  ['Traceback (most recent call last):', 'r-err'],
  ['✓ 支付回调-幂等 (1.1s)', 'r-ok'],
  ['24 passed, 0 failed', 'r-ok'],
  ['[build] 构建成功', 'r-ok'],
  ['warning: "foo" is deprecated', 'r-warn'],
  ['⚠ 已跳过 2 个用例', 'r-warn'],
  ['# 这是一行注释', 'r-dim'],
  ['// eslint-disable-next-line', 'r-dim'],
  ['[debug] 载入配置', 'r-dim'],
  ['────────────────', 'r-dim'],
  ['用时 8.4s', 'r-key'],
  ['→ 产物 dist/app.js', 'r-key'],
  ['Total: 1.2MB', 'r-key'],
  ['正在读取模块清单', ''],
  // 零计数不能被当成失败（它出现在成功小结里）
  ['Tests: 12 passed, 0 failed, 12 total', 'r-ok'],
  ['errors: 0', 'r-ok'],
  ['失败 0，成功 24', 'r-ok'],
  // 但真的有失败就必须是错误
  ['Tests: 9 passed, 3 failed', 'r-err'],
  ['errors: 2', 'r-err'],
];

const INLINE = [
  ['耗时 1.2s 完成扫描', 't-mag', '1.2s'],
  ['产物体积 4.8MB', 't-mag', '4.8MB'],
  ['读取 D:/work/src/index.ts', 't-path', 'src/index.ts'],
  ['命中 auth.spec.ts', 't-path', 'auth.spec.ts'],
  ['{ "command": "npm test" }', 't-key', 'command'],
  ['值为 true', 't-lit', 'true'],
  ['处理了 1,024 项', 't-mag', '1,024 项'],
  ['下载进度 45%', 't-mag', '45%'],
  ['构建用时 120ms', 't-mag', '120ms'],
  ['扫描 312 个文件', 't-mag', '312 个'],
];

let pass = 0, fail = 0;
const ok = (c, msg) => { c ? pass++ : fail++; console.log(`  ${c ? '✔' : '✘'} ${msg}`); };

console.log('— 整行角色 —');
for (const [line, want] of ROLE) {
  const got = lineRole(line, 'out');
  ok(got === want, `${(got || '(正文)').padEnd(7)} 期望 ${(want || '(正文)').padEnd(7)} │ ${line.slice(0, 40)}`);
}

console.log('— 行内片段 —');
for (const [line, cls, frag] of INLINE) {
  const html = colorizeLine(line, 'out');
  ok(html.includes(`class="${cls}"`) && html.includes(frag), `${cls.padEnd(7)} 命中「${frag}」│ ${line.slice(0, 34)}`);
}

console.log('— HTML 转义安全 —');
{
  const evil = '<img src=x onerror=alert(1)> & "quoted" \'single\'';
  const html = colorizeLine(evil, 'out');
  // 只有着色器自己产生的标签才允许出现；输入里的 < > & 必须全部转义。
  const stripped = html.replace(/<\/?(?:span|i)(?:\s+class="[\w-]+")?>/g, '');
  const safe = !/[<>]/.test(stripped) && html.includes('&lt;img') && html.includes('&amp;');
  ok(safe, safe ? '输入中的标签与实体均已转义，只剩着色器自己的标签' : '转义失败：' + stripped.slice(0, 90));
}
{
  // 字符串分支也要转义
  const html = colorizeLine('msg = "<script>x</script>"', 'out');
  ok(!html.includes('<script>'), '字符串片段内的标签已转义');
}

console.log('— 整行语义优先于行内 —');
{
  const html = colorizeLine('error: 耗时 3.2s 后失败', 'out');
  ok(html.includes('r-err') && !html.includes('t-mag'), '错误行不再做行内高亮');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
