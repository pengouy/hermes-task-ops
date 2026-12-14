'use strict';

/**
 * 监控窗口的开启与停靠。
 * 被 bin/ensure-server.js（会话启动时）和 server/index.js（窗口被关掉后重开）共用。
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MARK = path.join(ROOT, '.last-open');
const PS1 = path.join(ROOT, 'bin', 'dock-window.ps1');
const WIN_TITLE = 'HERMES TAST OPS';
const WIN_TITLE_ALT = 'HERMES OPS';
/** 最后一次真正 spawn 浏览器的时间：刚开出来的窗口 title 还没就绪，探测会误判成“没有窗口” */
let lastSpawnAt = 0;

/**
 * 操作系统里此刻有几个看板窗口。
 *
 * 这是「要不要开新窗口」唯一可靠的判据。SSE 连接数不行：服务一重启
 * 连接数必然归零，而旧窗口要 1.5 秒后才重连上 —— 这段空窗期里任何
 * SessionStart 或任务活动都会再开一个，窗口就这么一个个堆起来。
 *
 * @returns {number} 窗口数；-1 表示探测不了（非 Windows / 脚本缺失 / 超时）
 */
function countWindows() {
  if (process.platform !== 'win32' || !fs.existsSync(PS1)) return -1;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Title', WIN_TITLE, '-AltTitle', WIN_TITLE_ALT, '-Mode', 'probe'],
      { timeout: 8000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const m = /found=(\d+)/.exec(out || '');
    return m ? Number(m[1]) : 0;
  } catch (e) {
    // 退出码 1 = window-not-found，这是正常答案而不是故障
    if (e && e.status === 1) return 0;
    return -1;
  }
}

/** 多余的看板窗口只留一个（历史版本曾因探测漏数堆出好几个） */
function dedupeWindows() {
  if (process.platform !== 'win32' || !fs.existsSync(PS1)) return false;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Title', WIN_TITLE, '-AltTitle', WIN_TITLE_ALT, '-Mode', 'dedupe'],
      { timeout: 8000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return /kept=1/.test(out || '');
  } catch {
    return false;
  }
}

/** 把已有的看板窗口叫到跟前，而不是再开一个 */
function focusWindow() {
  if (process.platform !== 'win32' || !fs.existsSync(PS1)) return false;
  try {
    execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Title', WIN_TITLE, '-AltTitle', WIN_TITLE_ALT, '-Mode', 'focus'],
      { timeout: 4000, windowsHide: true, stdio: 'ignore' }
    );
    return true;
  } catch {
    return false;
  }
}

/** 优先用 Edge / Chrome 的 --app 模式开一个无地址栏的独立窗口 */
function browserCandidates() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const la = process.env['LOCALAPPDATA'] || '';
  return [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    la && path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
}

/** 窗口开出来之后，挪到屏幕角落并（可选）置顶 */
function dock(cfg, overrideMode, opts = {}) {
  const d = cfg.dock || {};
  const mode = overrideMode || d.mode || 'maximized';
  const settle = opts.settle !== false;
  const log = (m) => { try { fs.appendFileSync(path.join(ROOT, 'server.log'), `[hermes-taskops] ${m}\n`); } catch {} };
  if (d.enabled === false || process.platform !== 'win32') return log('窗口摆放已跳过（未启用或非 Windows）');
  if (!fs.existsSync(PS1)) return log('窗口摆放已跳过（找不到 dock-window.ps1）');
  log(mode === 'maximized' ? '窗口最大化中…' : `停靠中 → ${d.corner || 'bottom-right'} ${d.width || 460}x${d.height || 700}`);
  try {
    // 最大化时默认不置顶 —— 一个全屏的置顶窗口会挡住一切
    const topmost = mode === 'maximized' ? (d.alwaysOnTop === true ? '1' : '0') : (d.alwaysOnTop === false ? '0' : '1');
    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1,
      '-Title', 'HERMES TAST OPS',
      '-AltTitle', 'HERMES OPS',
      '-Mode', mode,
      '-W', String(d.width || 460),
      '-H', String(d.height || 700),
      '-Corner', d.corner || 'bottom-right',
      '-Margin', String(d.margin == null ? 12 : d.margin),
      '-Topmost', topmost,
      '-Settle', settle ? '1' : '0',
    ];
    // 注意：这里绝不能 detached。DETACHED_PROCESS 不给子进程控制台，
    // Windows PowerShell 会立刻以 0 退出且不执行任何内容（实测过）。
    // 本函数只在常驻服务进程里调用，等得起这几秒。
    let out = 'ignore';
    try { out = fs.openSync(path.join(ROOT, 'server.log'), 'a'); } catch { /* noop */ }
    const c = spawn('powershell', args, {
      stdio: out === 'ignore' ? 'ignore' : ['ignore', out, out],
      windowsHide: true,
    });
    c.on('error', (e) => log('停靠进程启动失败: ' + e.message));
  } catch (e) {
    try { fs.appendFileSync(path.join(ROOT, 'server.log'), `[hermes-taskops] 停靠失败: ${e.message}\n`); } catch { /* noop */ }
  }
}

/**
 * 确保「有且只有一个」看板窗口。
 *
 * 已经有窗口了就把它叫到跟前，绝不再开一个 —— 页面内容本来就靠 SSE
 * 自己刷新，多开一个窗口只是多一份噪音。
 *
 * 判据只认操作系统里到底有没有这个窗口。SSE 连接数不能用来拦截：
 * 浏览器窗口被强制关掉时，那条连接可能迟迟不报错，于是连接数停在 1、
 * 窗口却早就没了 —— 照它判断的话看板再也开不回来。
 *
 * @param {number} clientsHint 探测不可用时（非 Windows）退回用的 SSE 连接数
 * @param {boolean} focus 已有窗口时是否提到前台（钩子自动拉起时传 false，避免抢焦点）
 * @returns {'reused'|'opened'|'failed'|'skipped'}
 */
function ensureWindow(cfg, clientsHint, focus = true) {
  const n = countWindows();
  if (n > 1) {
    // 已经堆出多个：留一个，其余关掉；不要因为“看到有窗口”就不管
    dedupeWindows();
    if (focus) focusWindow();
    log(`发现 ${n} 个看板窗口，已关掉多余的，只留 1 个`);
    touch();
    return 'reused';
  }
  if (n === 1) {
    if (focus) focusWindow();
    log(`已有看板窗口 1 个，${focus ? '唤到前台' : '保持原位'}（不再开新窗口）`);
    touch();
    return 'reused';
  }
  if (n < 0) {
    // 探测失败时绝不“猜着开一个”——那正是重复窗口的来源；宁可这轮不开
    log('窗口探测失败，本轮不打开，避免开出重复窗口');
    return 'skipped';
  }
  if (Date.now() - lastSpawnAt < 10000) {
    // 刚 spawn 出来的窗口还在加载，标题没就绪，探测会看到 0；等它稳定
    log('刚开过窗口，等它加载完再判断（不重复开）');
    return 'skipped';
  }
  return openWindow(cfg) ? 'opened' : 'failed';
}

function log(m) {
  try { fs.appendFileSync(path.join(ROOT, 'server.log'), `[hermes-taskops] ${m}\n`); } catch { /* noop */ }
}

/**
 * 打开看板窗口。除非确定没有窗口，否则应该走 ensureWindow。
 * @returns {boolean} 是否真的发起了打开动作
 */
function openWindow(cfg) {
  const url = `http://${cfg.host || '127.0.0.1'}:${cfg.port || 7318}/`;
  const d = cfg.dock || {};
  try {
    if (process.platform === 'win32' && (cfg.openMode || 'app') === 'app') {
      for (const exe of browserCandidates()) {
        if (!fs.existsSync(exe)) continue;
        const c = spawn(
          exe,
          [`--app=${url}`, `--window-size=${d.width || 480},${d.height || 720}`, '--new-window'],
          { detached: true, stdio: 'ignore', windowsHide: false }
        );
        c.unref();
        lastSpawnAt = Date.now();
        setTimeout(() => dock(cfg), 1200);
        touch();
        return true;
      }
    }
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '""', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    lastSpawnAt = Date.now();
    touch();
    return true;
  } catch {
    return false;
  }
}

function touch() {
  try { fs.writeFileSync(MARK, String(Date.now())); } catch { /* noop */ }
}

/** 距上次打开是否还在冷却期内 */
function recentlyOpened(ms = 25000) {
  try {
    return Date.now() - Number(fs.readFileSync(MARK, 'utf8')) < ms;
  } catch {
    return false;
  }
}

module.exports = { openWindow, ensureWindow, countWindows, dedupeWindows, focusWindow, dock, recentlyOpened, browserCandidates };
