'use strict';
/**
 * 整体自检：
 *   1. 所有 JS 文件语法检查（前端语法错会让看板整页静默失效，必须卡住）
 *   2. 前端引用的元素 id 在 HTML 里都存在
 *   3. 进度解析器的正/负样本
 * 用法: node bin/check.js  （或 npm test）
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
let fail = 0;

/* ---------- 1. 语法 ---------- */
const files = [
  'server/index.js', 'server/store.js', 'server/hermesdb.js', 'server/progress.js', 'server/window.js',
  'server/sysmon.js', 'server/persist.js',
  'bin/ensure-server.js', 'bin/demo.js',
  'bin/test-progress.js', 'bin/test-colorize.js',
  'public/app.js', 'public/colorize.js',
];
console.log('— 语法检查 —');
for (const f of files) {
  const p = path.join(ROOT, f);
  if (!fs.existsSync(p)) { console.log(`  ⚠ 缺失 ${f}`); continue; }
  try {
    execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
    console.log(`  ✔ ${f}`);
  } catch (e) {
    const msg = (e.stderr || Buffer.from('')).toString().split('\n').filter((l) => /Error|\^/.test(l)).slice(0, 2).join(' ');
    console.log(`  ✘ ${f}  ${msg.trim()}`);
    fail++;
  }
}

/* ---------- 2. 元素 id ---------- */
console.log('— 前端元素引用 —');
const app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const ids = [...new Set([...app.matchAll(/\$\('#([\w-]+)'\)/g)].map((m) => m[1]))];
const missing = ids.filter((id) => !html.includes(`id="${id}"`));
if (missing.length) { console.log('  ✘ HTML 中不存在:', missing.join(', ')); fail++; }
else console.log(`  ✔ ${ids.length} 个 id 引用全部存在`);

/* ---------- 2b. 全局脚本顶层标识符冲突 ----------
   public/ 下的脚本都是普通 <script>，共享同一个全局作用域。
   两个文件各自在顶层 `const esc = ...` 会直接抛 SyntaxError，
   而且整页静默失效 —— 这个坑踩过两次，所以固化成检查。            */
console.log('— 全局脚本标识符冲突 —');
{
  const html2 = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const scripts = [...html2.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
  const owner = new Map();
  const clashes = [];
  const scoped = [];
  for (const rel of scripts) {
    const p = path.join(ROOT, 'public', rel);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, 'utf8');

    // 整个文件包在 IIFE 里就不共享全局作用域，跳过
    const bare = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/^\s*['"]use strict['"];?\s*$/gm, '')
      .trim();
    if (/^[!;]?\(\s*(?:function|\(\s*\)\s*=>|async)/.test(bare)) { scoped.push(rel); continue; }

    // 只看第 0 列的声明 —— 缩进的都在函数/块作用域里
    for (const m of src.matchAll(/^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) {
      const name = m[1];
      if (owner.has(name) && owner.get(name) !== rel) clashes.push(`${name}（${owner.get(name)} ↔ ${rel}）`);
      else owner.set(name, rel);
    }
  }
  if (clashes.length) { console.log('  ✘ 顶层重名:', clashes.join('，')); fail++; }
  else {
    const note = scoped.length ? `，${scoped.join('/')} 已自包裹` : '';
    console.log(`  ✔ ${scripts.length} 个脚本共 ${owner.size} 个顶层标识符，无冲突${note}`);
  }
}

/* ---------- 3. 卡片类名的单一来源 ---------- */
// paint() 是整串覆盖 className 的，任何在它之外用 classList 往 .card 上加的
// 状态类，都会在下一个渲染周期被悄悄抹掉，而各 paintXxx 又都有自己的缓存、
// 不会重新加回来 —— 类会永久消失，且看不出是谁干的。
console.log('— 卡片类名单一来源 —');
{
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const i = app.indexOf('function paint(c, t)');
  const paintBody = i >= 0 ? app.slice(i, app.indexOf('\nfunction ', i + 10)) : '';
  const outside = app.slice(0, i) + app.slice(i + paintBody.length);
  const bad = [...outside.matchAll(/\bc\.root\.classList\.(add|toggle|remove)\(\s*['"]([\w-]+)/g)].map((m) => m[2]);

  if (!paintBody) { console.log('  ✘ 找不到 paint()，无法校验'); fail++; }
  else if (bad.length) {
    console.log('  ✘ paint() 之外改了卡片类名，会被下一轮覆盖:', [...new Set(bad)].join('，'));
    fail++;
  } else {
    const has = ['s-', 'has-prog'].filter((k) => paintBody.includes(k));
    console.log(`  ✔ 卡片类名只由 paint() 决定（覆盖 ${has.join('/')}）`);
  }
}

/* ---------- 4. 配置 ---------- */
console.log('— 配置 —');
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const need = ['port', 'host', 'dock', 'pollMs', 'hermesHome'];
  const lack = need.filter((k) => cfg[k] === undefined);
  if (lack.length) { console.log('  ✘ config.json 缺字段:', lack.join(', ')); fail++; }
  else console.log(`  ✔ config.json 正常（端口 ${cfg.port}，停靠 ${cfg.dock.corner}，轮询 ${cfg.pollMs}ms）`);
} catch (e) {
  console.log('  ✘ config.json 解析失败:', e.message); fail++;
}

/* ---------- 4b. Hermes 数据库 ---------- */
console.log('— Hermes 数据库 —');
try {
  const { HermesDB } = require(path.join(ROOT, 'server/hermesdb'));
  const db = new HermesDB({});
  if (!db.ok) {
    console.log(`  ⚠ 暂不可读：${db.lastError}`);
  } else {
    const rows = db.recentSessions(Math.floor(Date.now() / 1000) - 86400, 5);
    console.log(`  ✔ ${db.file}`);
    console.log(`    近 24 小时会话 ${rows.length} 个，消息游标 ${db.maxMessageId()}`);
  }
} catch (e) {
  console.log('  ✘ 读库失败:', e.message); fail++;
}

/* ---------- 5. 子测试 ---------- */
for (const t of ['bin/test-hermes.js', 'bin/test-progress.js', 'bin/test-colorize.js']) {
  console.log('');
  try {
    execFileSync(process.execPath, [path.join(ROOT, t)], { stdio: 'inherit' });
  } catch {
    fail++;
  }
}

console.log(fail ? `\n✘ 自检未通过（${fail} 项）` : '\n✔ 自检全部通过');
process.exit(fail ? 1 : 0);
