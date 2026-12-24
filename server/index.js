'use strict';

/**
 * HERMES · TASK OPS · 本地服务
 *
 *   GET  /api/state        → 全量快照
 *   GET  /api/stream       → SSE 实时增量
 *   GET  /                 → 看板页面
 *   POST /api/demo         → 灌入仿真数据（看界面效果）
 *   POST /api/clear        → 清掉已结束任务
 *   POST /api/open-window  → 叫出看板窗口
 *
 * 数据来源：只读 ~/.hermes/state.db（Hermes 自己写的会话/消息表）。
 * 不装钩子、不碰 Hermes 进程，Hermes 照常运行，看板跟着它的记录走。
 * 零第三方依赖，只需要 Node.js ≥ 22.5（内置 node:sqlite）。
 */

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('./store');
const { ensureWindow, dock } = require('./window');
const { SysMon } = require('./sysmon');
const { resolveHome } = require('./hermesdb');
const { startMobile, runBridge } = require('./mobile');
const { RemoteControl } = require('./remote');
const { SecurityMonitor } = require('./security');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const VERSION = (() => {
  try {
    const v = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    return /^\d+\.\d+\.\d+$/.test(v) ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

function loadConfig() {
  const defaults = {
    port: 7318,
    host: '127.0.0.1',
    hermesHome: '',
    autoOpenWindow: true,
    openMode: 'app',
    reopenOnActivity: true,
    reopenCooldownMs: 45000,
    dock: { enabled: true, mode: 'maximized', corner: 'bottom-right', width: 460, height: 700, margin: 12, alwaysOnTop: false },
    pollMs: 700,
    sessionWindowHours: 24,
    maxTasksGlobal: 3000,
    maxSessions: 10,
    backfillMessagesPerSession: 800,
    backfillTurns: 3,
    maxPersistTasks: 800,
    maxLogLinesPerTask: 400,
    maxOutputChars: 6000,
    idleSessionMs: 900000,
    staleBusyMs: 300000,
    backgroundMaxMs: 7200000,
    sysIntervalMs: 2000,
    persist: true,
    mobile: { enabled: true, port: 7320, host: '0.0.0.0' },
  };
  try {
    const raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    Object.assign(defaults, JSON.parse(raw));
  } catch {
    /* 用默认值 */
  }
  if (process.env.HERMES_TASKVIEW_PORT) defaults.port = Number(process.env.HERMES_TASKVIEW_PORT);
  else if (process.env.PORT) defaults.port = Number(process.env.PORT);
  defaults.hermesHome = resolveHome(defaults);
  return defaults;
}

const cfg = loadConfig();
cfg.stateFile = process.env.HERMES_TASKVIEW_STATE || path.join(ROOT, 'state.json');
const store = new Store(cfg);
let remotePromptProc = null;
function closeRemotePrompt() {
  const p = remotePromptProc;
  remotePromptProc = null;
  if (p) { try { p.kill(); } catch { /* noop */ } }
}
function showRemotePrompt(pending) {
  closeRemotePrompt();
  try {
    const script = path.join(ROOT, 'bin', 'remote-prompt.ps1');
    if (!fs.existsSync(script)) return;
    const secs = Math.max(15, Math.round(((pending.expiresAt || Date.now() + 60000) - Date.now()) / 1000));
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', script, '-RequestId', String(pending.id || ''),
      '-Device', String(pending.device || '手机端'), '-Ip', String(pending.ip || ''),
      '-Seconds', String(secs),
    ], { windowsHide: true, stdio: 'ignore' });
    remotePromptProc = child;
    child.on('exit', () => { if (remotePromptProc === child) remotePromptProc = null; });
  } catch { /* noop */ }
}
const remote = new RemoteControl({
  root: ROOT, cfg, log: (m) => console.log(m),
  onPending: (pending) => {
    try { ensureWindow(cfg, clients.size, true).catch(() => {}); } catch { /* noop */ }
    showRemotePrompt(pending);
  },
  onPendingClose: closeRemotePrompt,
});
const security = new SecurityMonitor({ root: ROOT, cfg, log: (m) => console.log(m) });
security.start();
if (store.restored) {
  console.log(`[hermes-taskops] 已恢复上次看板：${store.sessions.size} 个会话 / ${store.tasks.size} 个任务`);
}

/* ------------------------------------------------------------------ SSE */

const clients = new Set();
let pending = [];
let flushTimer = null;

function broadcast(delta) {
  pending.push(delta);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const batch = pending;
    pending = [];
    if (!clients.size || !batch.length) return;
    // 同一任务的多次增量只保留最后一次，减小带宽
    const seen = new Map();
    const out = [];
    for (let i = batch.length - 1; i >= 0; i--) {
      const d = batch[i];
      const id =
        d.type === 'task' ? 'task:' + d.task.key
          : d.type === 'task-remove' ? 'task-remove:' + d.key
            : d.type === 'session' ? 'session:' + d.session.id
              : d.type === 'session-remove' ? 'session-remove:' + d.id
                : d.type === 'stats' ? 'stats'
                  : d.type === 'sys' ? 'sys'
                    : d.type === 'active' ? 'active'
                      : null;
      if (id) {
        if (seen.has(id)) continue;
        seen.set(id, true);
      }
      out.unshift(d);
    }
    const payload = `data: ${JSON.stringify(out)}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }, 120);
}

store.on('delta', broadcast);

/* Hermes 没有“会话启动”钩子；这里认三件事：新任务开始运行、切换活动会话、
   开了新一轮。窗口已开就不动，窗口被关了才自动叫回来。 */
store.on('delta', (d) => {
  if (!d) return;
  if (d.type === 'task' && d.task && d.task.status === 'running') maybeReopenWindow();
  else if (d.type === 'active' || d.type === 'turn') maybeReopenWindow();
});

/* ------------------------------------------------------- 主机运行状态 */

const sysmon = new SysMon({
  intervalMs: cfg.sysIntervalMs || 2000,
  onSample: (s) => { if (clients.size) broadcast({ type: 'sys', sys: s }); },
});

/**
 * 前端资源版本 = public/ 下最新文件的修改时间。
 * 页面拿到快照时记下它；之后版本变了（改了前端代码、重启了服务）就自己刷新。
 */
function assetVersion() {
  let m = 0;
  try {
    for (const f of fs.readdirSync(PUBLIC)) {
      const st = fs.statSync(path.join(PUBLIC, f));
      if (st.isFile() && st.mtimeMs > m) m = st.mtimeMs;
    }
  } catch { /* noop */ }
  return String(Math.round(m));
}
const clientLogWindow = { at: 0, n: 0 };

/** 全量快照 = 任务状态 + 当前主机指标（新开页面立刻有数，不用等下一次采样） */
function fullSnapshot() {
  return Object.assign(store.snapshot(), { sys: sysmon.snapshot(), assetVer: assetVersion() });
}

/* ------------------------------------------------- 窗口被关掉后自动重开 */

let lastReopen = 0;
let opening = false;                            // 单飞锁
const BOOT_AT = Date.now();
const BOOT_GRACE_MS = 4000;

/**
 * 保证看板只有一个窗口：
 *   1. 启动宽限期 —— 服务刚起来时 clients 必然是 0，但旧窗口很快会重连上；
 *   2. 单飞锁 —— 并发事件只开一次；
 *   3. ensureWindow 自己还会查操作系统里到底有没有窗口（最终判据）。
 */
function maybeReopenWindow(force) {
  if (!force && !cfg.reopenOnActivity) return;
  if (opening) return;
  if (!force && clients.size > 0) return;
  if (!force && Date.now() - BOOT_AT < BOOT_GRACE_MS) return;
  if (!force && Date.now() - lastReopen < (cfg.reopenCooldownMs || 45000)) return;
  openOnce();
}

function openOnce() {
  if (opening) return;
  opening = true;
  lastReopen = Date.now();
  // ensureWindow 会异步起 PowerShell 探测；即使 PowerShell 卡住也不能堵住事件循环
  setImmediate(async () => {
    try {
      const r = await ensureWindow(cfg, clients.size);
      if (r === 'opened') console.log('[hermes-taskops] 没有看板窗口，已新开一个');
    } catch { /* noop */ } finally {
      opening = false;
    }
  });
}

/* --------------------------------------------------------------- static */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(buf);
  });
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

/** 用资源管理器打开目录/选中文件，并把窗口真正弹到最前面；返回是否拿到了可见窗口 */
function openExplorerForeground(abs, reveal) {
  return new Promise((resolve) => {
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      return resolve(false);
    }
    const isFile = st.isFile();
    const dir = reveal && isFile ? path.dirname(abs) : abs;
    const leaf = path.basename(dir);
    const escPs = (v) => String(v || '').replace(/'/g, "''");
    const target = escPs(abs);
    const isSelect = reveal && isFile;
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "$ProgressPreference = 'SilentlyContinue'",
      `$target = '${target}'`,
      `$leaf = '${escPs(leaf)}'`,
      "Add-Type @'",
      'using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;',
      'public class HudWin {',
      '  public delegate bool Proc(IntPtr h, IntPtr l);',
      '  static readonly HashSet<IntPtr> seen = new HashSet<IntPtr>();',
      '  [DllImport("user32.dll")] public static extern bool EnumWindows(Proc cb, IntPtr l);',
      '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
      '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
      '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);',
      '  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);',
      '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);',
      '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
      '  public static void Snapshot() {',
      '    seen.Clear();',
      '    EnumWindows((h, l) => { if (IsWindowVisible(h)) seen.Add(h); return true; }, IntPtr.Zero);',
      '  }',
      '  public static IntPtr Find(string part) {',
      '    IntPtr hit = IntPtr.Zero;',
      '    EnumWindows((h, l) => {',
      '      if (!IsWindowVisible(h)) return true;',
      '      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);',
      '      if (sb.ToString().IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0) { hit = h; return false; }',
      '      return true;',
      '    }, IntPtr.Zero);',
      '    return hit;',
      '  }',
      '  public static IntPtr FindNew(string part) {',
      '    IntPtr hit = IntPtr.Zero;',
      '    EnumWindows((h, l) => {',
      '      if (!IsWindowVisible(h) || seen.Contains(h)) return true;',
      '      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);',
      '      if (sb.ToString().IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0) { hit = h; return false; }',
      '      return true;',
      '    }, IntPtr.Zero);',
      '    return hit;',
      '  }',
      '  public static void Raise(IntPtr h) {',
      '    if (h == IntPtr.Zero) return;',
      '    ShowWindow(h, 9);',
      '    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);',
      '    BringWindowToTop(h); SetForegroundWindow(h);',
      '    System.Threading.Thread.Sleep(450);',
      '    SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);',
      '    BringWindowToTop(h); SetForegroundWindow(h);',
      '  }',
      '}',
      "'@",
      'function Norm([string]$p) { if (-not $p) { return "" }; return $p.TrimEnd("\\") }',
      '$wantDir = $target',
      'if ([System.IO.File]::Exists($target)) { $wantDir = [System.IO.Path]::GetDirectoryName($target) }',
      '$wantNorm = (Norm $wantDir).ToLowerInvariant()',
      '$h = [IntPtr]::Zero',
      '$shell = New-Object -ComObject Shell.Application',
      'foreach ($w in $shell.Windows()) {',
      '  try {',
      '    $p = $w.Document.Folder.Self.Path',
      '    if ($p -and ((Norm $p).ToLowerInvariant() -eq $wantNorm)) { $h = [IntPtr]$w.HWND; break }',
      '  } catch {}',
      '}',
      'if ($h -eq [IntPtr]::Zero) {',
      '  [HudWin]::Snapshot()',
      isSelect
        ? "  Start-Process -WindowStyle Normal -FilePath 'explorer.exe' -ArgumentList ('/select,\"' + $target + '\"') -PassThru | Out-Null"
        : "  Start-Process -WindowStyle Normal -FilePath 'explorer.exe' -ArgumentList ('\"' + $target + '\"') -PassThru | Out-Null",
      '  for ($i = 0; $i -lt 120 -and $h -eq [IntPtr]::Zero; $i++) {',
      '    Start-Sleep -Milliseconds 150',
      '    $h = [HudWin]::FindNew($leaf)',
      '    if ($h -eq [IntPtr]::Zero -and $i -ge 20) { $h = [HudWin]::Find($leaf) }',
      '  }',
      '}',
      "if ($h -eq [IntPtr]::Zero) { Write-Output 'HUD_OPEN_MISS'; exit 3 }",
      '[HudWin]::Raise($h)',
      "Write-Output 'HUD_OPEN_OK'",
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    // 不能 detached：DETACHED_PROCESS 下 PowerShell 会直接空跑退出；也别用 -WindowStyle Hidden，
    // 否则它启动的 explorer 会继承隐藏状态。等它把窗口真正提到最前再返回结果。
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    if (child.stdout) child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => finish(false));
    child.on('close', () => finish(/HUD_OPEN_OK/.test(out)));
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* noop */ }
      finish(false);
    }, 22000);
    if (timer.unref) timer.unref();
  });
}

/** 用系统默认程序打开最终交付文件；reveal 时在资源管理器里选中它（目录则直接打开目录） */
async function launchLocalPath(abs, reveal) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return { ok: false, code: 404, error: '文件不存在或已被移动' };
  }
  if (process.platform !== 'win32') {
    const target = reveal && st.isFile() ? path.dirname(abs) : abs;
    try {
      const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [target], { stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return { ok: true, mode: reveal ? 'reveal' : 'open' };
    } catch (e) {
      return { ok: false, code: 500, error: String(e && e.message || e) };
    }
  }
  try {
    if (st.isFile() && !reveal) {
      const ps = `Invoke-Item -LiteralPath '${abs.replace(/'/g, "''")}'`;
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return { ok: true, mode: 'open' };
    }
    const shown = await openExplorerForeground(abs, !!reveal);
    if (!shown) return { ok: false, code: 504, error: '资源管理器窗口未能弹出，请稍后重试' };
    return { ok: true, mode: reveal ? 'reveal' : 'open' };
  } catch (e) {
    return { ok: false, code: 500, error: String(e && e.message || e) };
  }
}

/* --------------------------------------------------------------- server */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': '*',
    });
    return res.end();
  }

  /* 电脑端本机远程控制授权接口：只允许 127.0.0.1 看板页面调用；写操作要求本机来源和自定义头，防网页跨站触发 */
  if (p.startsWith('/api/remote/')) {
    const ra = (req.socket && req.socket.remoteAddress) || '';
    const localIp = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    const origin = String(req.headers.origin || '');
    const originOk = !origin || origin === 'http://127.0.0.1:' + cfg.port || origin === 'http://localhost:' + cfg.port;
    if (!localIp || !originOk) return json(res, 403, { ok: false, error: 'forbidden' });
    if (p === '/api/remote/status' && req.method === 'GET') return json(res, 200, remote.localStatus());
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
    if (!req.headers['x-hermes-local']) return json(res, 403, { ok: false, error: 'forbidden' });
    const raw = await readBody(req, 8 * 1024);
    let obj = {};
    try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
    try {
      if (p === '/api/remote/approve') return json(res, 200, await remote.approve(obj.id));
      if (p === '/api/remote/deny') return json(res, 200, remote.deny(obj.id));
      if (p === '/api/remote/policy') return json(res, 200, remote.setPolicy(!!obj.autoAllow));
      if (p === '/api/remote/stop') return json(res, 200, remote.stop('pc', '电脑端手动断开'));
    } catch (e) {
      return json(res, (e && e.status) || 500, { ok: false, error: (e && e.message) || '远程控制操作失败' });
    }
    return json(res, 404, { ok: false, error: '接口不存在' });
  }

  if (p === '/api/security' && req.method === 'GET') {
    const ra = (req.socket && req.socket.remoteAddress) || '';
    const isLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    // 只允许本机直接打开或同源页面读取，阻止本机浏览器里其他网页跨站读取审计内容
    const origin = String(req.headers.origin || '');
    const originOk = !origin || origin === 'http://127.0.0.1:' + cfg.port || origin === 'http://localhost:' + cfg.port;
    if (!isLocal || !originOk) return json(res, 403, { ok: false, error: 'forbidden' });
    return json(res, 200, security.snapshot(Number(url.searchParams.get('limit') || 200)));
  }

  if (p === '/api/security/rebaseline' && req.method === 'POST') {
    const ra = (req.socket && req.socket.remoteAddress) || '';
    const isLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    const origin = String(req.headers.origin || '');
    const originOk = !origin || origin === 'http://127.0.0.1:' + cfg.port || origin === 'http://localhost:' + cfg.port;
    if (!isLocal || !originOk || !req.headers['x-hermes-local']) return json(res, 403, { ok: false, error: 'forbidden' });
    try {
      const out = await security.rebaseline();
      return json(res, 200, out);
    } catch (e) {
      return json(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  }

  // 左侧边栏：Hermes 里的全部项目与全部对话（项目来自 projects.db，对话直接查 state.db）
  if (p === '/api/sidebar' && req.method === 'GET') {
    let data = { dialogs: [], projects: [] };
    try { data = store.sidebarData(); } catch (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); }
    return json(res, 200, { ok: true, version: VERSION, serverTime: Date.now(), dialogs: data.dialogs, projects: data.projects });
  }

  // 点击历史对话：按需把它的最近轮次加载进看板（只读，不改变当前对话）
  if (p === '/api/dialog/open' && req.method === 'POST') {
    const body = await readBody(req, 16 * 1024);
    let obj = {};
    try { obj = JSON.parse(body || '{}'); } catch { /* noop */ }
    const id = String((obj && obj.id) || '').trim();
    if (!id) return json(res, 400, { ok: false, error: '缺少对话编号' });
    let s = store.sessions.get(id) || null;
    if (!s) s = store.ensureDialog(id);
    if (!s) return json(res, 404, { ok: false, error: '找不到这个对话，可能已被隐藏或归档' });
    return json(res, 200, { ok: true, id: s.id, session: store.slimSession(s) });
  }

  // 桌面看板直接向 Hermes 发送对话内容（与手机端共用同一个网关桥接）
  if (p === '/api/chat/send' && req.method === 'POST') {
    const body = await readBody(req, 48 * 1024);
    let obj = {};
    try { obj = JSON.parse(body || '{}'); } catch { /* noop */ }
    const text = String((obj && obj.text) || '').trim();
    if (!text) return json(res, 400, { ok: false, error: '内容为空' });
    if (text.length > 8000) return json(res, 400, { ok: false, error: '内容太长（最多 8000 字）' });
    const newSession = !!(obj && obj.new_session);
    const sessionId = String((obj && obj.session_id) || '').trim();
    if (!newSession && !sessionId) return json(res, 400, { ok: false, error: '请先选择要发送到的对话' });
    const payload = { session_id: sessionId, text, new: newSession };
    if (newSession) {
      const cwd = String((obj && obj.cwd) || '').trim();
      const projectId = String((obj && obj.project_id) || '').trim();
      const title = String((obj && obj.title) || '').trim();
      if (cwd) payload.cwd = cwd;
      if (projectId) payload.project_id = projectId;
      if (title) payload.title = title;
    }
    const r = await runBridge(cfg, 'send', payload, 60000);
    console.log(`[hermes-taskops] 发送对话：${newSession ? '新对话' : sessionId.slice(0, 14)}（${text.length} 字）→ ${r.ok ? 'ok' : (r.error || '失败')}`);
    if (r && r.ok) { try { store.refreshDialogCatalog(true); } catch { /* noop */ } }
    return json(res, r && r.ok ? 200 : 502, r);
  }

  // 重命名对话（真正改 Hermes 里的会话标题，不是看板本地改名）
  if (p === '/api/chat/rename' && req.method === 'POST') {
    const body = await readBody(req, 16 * 1024);
    let obj = {};
    try { obj = JSON.parse(body || '{}'); } catch { /* noop */ }
    const sessionId = String((obj && obj.session_id) || '').trim();
    const title = String((obj && obj.title) || '').trim();
    if (!sessionId) return json(res, 400, { ok: false, error: '缺少对话编号' });
    if (!title) return json(res, 400, { ok: false, error: '标题不能为空' });
    if (title.length > 80) return json(res, 400, { ok: false, error: '标题太长（最多 80 字）' });
    const r = await runBridge(cfg, 'rename', { session_id: sessionId, title }, 35000);
    if (r && r.ok) {
      try { store.refreshDialogCatalog(true); } catch { /* noop */ }
      const s = store.sessions.get(sessionId);
      if (s) { s.title = title; store.emit('delta', { type: 'session', session: store.slimSession(s) }); }
      console.log(`[hermes-taskops] 重命名对话：${sessionId.slice(0, 14)} → ${title}`);
    }
    return json(res, r && r.ok ? 200 : 502, r);
  }

  // 给对话创建分支（Hermes /branch：复制当前会话记录成新的子对话）
  if (p === '/api/chat/branch' && req.method === 'POST') {
    const body = await readBody(req, 16 * 1024);
    let obj = {};
    try { obj = JSON.parse(body || '{}'); } catch { /* noop */ }
    const sessionId = String((obj && obj.session_id) || '').trim();
    const title = String((obj && obj.title) || '').trim();
    if (!sessionId) return json(res, 400, { ok: false, error: '缺少对话编号' });
    if (title.length > 80) return json(res, 400, { ok: false, error: '标题太长（最多 80 字）' });
    const r = await runBridge(cfg, 'branch', { session_id: sessionId, title }, 35000);
    if (r && r.ok) {
      try { store.refreshDialogCatalog(true); } catch { /* noop */ }
      console.log(`[hermes-taskops] 创建分支：${sessionId.slice(0, 14)} → ${String(r.session_id || '').slice(0, 14)}`);
    }
    return json(res, r && r.ok ? 200 : 502, r);
  }

  if (p === '/api/state') return json(res, 200, fullSnapshot());

  // 任务输出里的图片。元信息随任务增量走，图片本体在这里单取。
  if (p === '/api/image') {
    const hit = store.imageOf(url.searchParams.get('key') || '', Number(url.searchParams.get('i') || 0));
    if (!hit) return json(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'content-type': hit.mime || 'application/octet-stream',
      'content-length': hit.buf.length,
      'cache-control': 'private, max-age=3600',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(hit.name || 'image')}`,
      'x-content-type-options': 'nosniff',
    });
    return res.end(req.method === 'HEAD' ? undefined : hit.buf);
  }

  // 前端把渲染异常报回来，写进 server.log
  if (p === '/api/client-log' && req.method === 'POST') {
    const body = await readBody(req, 32 * 1024);
    json(res, 200, { ok: true });
    const now = Date.now();
    if (now - clientLogWindow.at > 60000) { clientLogWindow.at = now; clientLogWindow.n = 0; }
    if (++clientLogWindow.n > 20) return;
    try {
      const o = JSON.parse(body || '{}');
      console.error('[hermes-taskops][前端] ' + String(o.where || '') + ': ' + String(o.msg || '').slice(0, 300)
        + (o.stack ? '\n' + String(o.stack).split('\n').slice(0, 5).join('\n') : ''));
    } catch { /* noop */ }
    return;
  }

  // 手机端登录信息（口令 + 入口地址）：只允许本机看板窗口读取，方便在电脑上看清当前六位口令
  if (p === '/api/mobile-info') {
    const ra = (req.socket && req.socket.remoteAddress) || '';
    const isLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    if (!isLocal) return json(res, 403, { ok: false, error: 'forbidden' });
    let passcode = '';
    try { passcode = String((JSON.parse(fs.readFileSync(path.join(ROOT, 'mobile.json'), 'utf8')) || {}).passcode || ''); } catch { /* noop */ }
    const urls = [];
    try {
      const nets = os.networkInterfaces();
      for (const list of Object.values(nets)) {
        for (const nn of (list || [])) {
          if (nn && nn.family === 'IPv4' && !nn.internal) urls.push('http://' + nn.address + ':' + ((cfg.mobile && cfg.mobile.port) || 7320) + '/');
        }
      }
    } catch { /* noop */ }
    return json(res, 200, { ok: true, passcode, urls, externalUrl: (cfg.mobile && cfg.mobile.externalUrl) || '', version: VERSION });
  }

  if (p === '/api/health') {
    const st = store.summary();
    return json(res, 200, {
      ok: true,
      version: VERSION,
      pid: process.pid,
      port: cfg.port,
      clients: clients.size,
      uptimeMs: Date.now() - store.startedAt,
      dbOk: st.dbOk,
      dbError: st.dbError,
      dbFile: st.dbFile,
      hermesHome: cfg.hermesHome,
      sessions: st.sessions,
      tasks: st.running + st.done + st.failed,
    });
  }

  // 由常驻服务负责开窗 + 停靠：停靠脚本不能 detached，需要一个活得够久的父进程
  if (p === '/api/open-window' && req.method === 'POST') {
    const focus = url.searchParams.get('focus') !== '0';
    const r = await ensureWindow(cfg, clients.size, focus);
    lastReopen = Date.now();
    return json(res, 200, { ok: r !== 'failed', result: r, focus });
  }

  // 打开收工卡上的最终交付文件，或在资源管理器里定位到它所在目录
  if (p === '/api/open' && req.method === 'POST') {
    const body = await readBody(req, 16 * 1024);
    let obj = {};
    try { obj = JSON.parse(body || '{}'); } catch { /* noop */ }
    const raw = typeof obj.path === 'string' ? obj.path.trim() : '';
    if (!raw) return json(res, 400, { ok: false, error: '缺少文件路径' });
    const abs = path.resolve(raw);
    if (!store.isDeliverablePath(abs)) return json(res, 403, { ok: false, error: '只能打开最终交付文件或它所在目录' });
    const r = await launchLocalPath(abs, !!obj.reveal);
    if (r.ok) console.log(`[hermes-taskops] 打开交付文件：${path.basename(abs)}（${r.mode === 'reveal' ? '所在目录' : '打开'}）`);
    else console.log(`[hermes-taskops] 打开交付文件失败：${path.basename(abs)}（${r.error || r.code}）`);
    return json(res, r.ok ? 200 : (r.code || 500), r);
  }

  // 切换窗口形态：最大化 / 右下角停靠
  if (p === '/api/window' && req.method === 'POST') {
    const mode = url.searchParams.get('mode') === 'corner' ? 'corner' : 'maximized';
    // 手动切换只摆放一次。延迟重摆原本用于抵消 Chromium 启动时恢复旧窗口，
    // 但用户手动最大化后它会把窗口又缩回去，表现为“最大化立刻变回停靠”。
    dock(cfg, mode, { settle: false });
    return json(res, 200, { ok: true, mode });
  }

  if (p === '/api/clear' && req.method === 'POST') {
    store.clearFinished();
    return json(res, 200, { ok: true });
  }

  // 删除看板上的记录（只删看板数据，不碰 Hermes 里的真实对话）
  if (p === '/api/sessions/delete' && req.method === 'POST') {
    const body = await readBody(req, 64 * 1024);
    let ids = [];
    try { ids = (JSON.parse(body || '{}').ids || []).filter((x) => typeof x === 'string'); } catch { /* noop */ }
    if (!ids.length) return json(res, 400, { error: '缺少 ids' });
    const n = store.removeSessions(ids);
    console.log(`[hermes-taskops] 删除看板记录：${n.sessions} 个会话 / ${n.tasks} 个任务`);
    return json(res, 200, Object.assign({ ok: true }, n));
  }

  // 按 sessionId 前缀连根删除 —— 给 demo / 测试脚本收尾
  if (p === '/api/purge' && req.method === 'POST') {
    const prefix = url.searchParams.get('prefix') || '';
    if (!prefix) return json(res, 400, { error: '缺少 prefix' });
    const n = store.purgeSessions(prefix);
    console.log(`[hermes-taskops] 清除前缀「${prefix}」：${n.sessions} 个会话 / ${n.tasks} 个任务`);
    return json(res, 200, Object.assign({ ok: true, prefix }, n));
  }

  if (p === '/api/demo' && req.method === 'POST') {
    const n = store.demo();
    return json(res, 200, Object.assign({ ok: true }, n));
  }

  if (p === '/api/shutdown' && req.method === 'POST') {
    json(res, 200, { ok: true });
    setTimeout(() => bye(0), 100);
    return;
  }

  if (p === '/api/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    res.write(`data: ${JSON.stringify([fullSnapshot()])}\n\n`);
    clients.add(res);
    // 心跳写不出去就说明对面那个窗口已经没了，立刻摘掉
    const drop = () => { clearInterval(ka); clients.delete(res); try { res.end(); } catch { /* noop */ } };
    const ka = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed) return drop();
        res.write(': ping\n\n');
      } catch {
        drop();
      }
    }, 15000);
    res.on('error', drop);
    req.on('error', drop);
    req.on('close', drop);
    return;
  }

  // 兼容旧脚本的注入口（现在只回 ok；真实数据走 state.db）
  if (p === '/hook' && req.method === 'POST') {
    await readBody(req);
    return json(res, 200, {});
  }
  if (p === '/ingest' && req.method === 'POST') {
    await readBody(req);
    return json(res, 200, { ok: true });
  }

  return serveStatic(req, res, p);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[hermes-taskops] 端口 ${cfg.port} 已被占用 —— 服务可能已在运行。`);
    process.exit(0);
  }
  console.error('[hermes-taskops]', err);
  process.exit(1);
});

let keepAwakeProc = null;
function startKeepAwake() {
  try {
    if (process.platform !== 'win32') return;
    const script = path.join(ROOT, 'bin', 'keep-awake.py');
    if (!fs.existsSync(script)) return;
    const exe = process.env.HERMES_PYTHON || (fs.existsSync('C:/Python314/python.exe') ? 'C:/Python314/python.exe' : 'python');
    const child = spawn(exe, ['-u', script], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    keepAwakeProc = child;
    child.on('exit', () => {
      if (keepAwakeProc === child) keepAwakeProc = null;
      if (listening) setTimeout(() => { if (listening && !keepAwakeProc) startKeepAwake(); }, 3000);
    });
  } catch { /* noop */ }
}

let listening = false;   // 只有真正抢到端口的进程才允许落盘，避免重复进程覆盖 state.json
server.listen(cfg.port, cfg.host, () => {
  listening = true;
  console.log(`[hermes-taskops] 运行中 → http://${cfg.host}:${cfg.port}  (pid ${process.pid})`);
  console.log(`[hermes-taskops] 读取：${path.join(cfg.hermesHome, 'state.db')}`);
  if (!store.db.ok) console.error(`[hermes-taskops] 数据库暂时不可用：${store.db.lastError}`);
  try {
    fs.writeFileSync(path.join(ROOT, '.server.pid'), String(process.pid));
  } catch {
    /* noop */
  }
  // 启动后弹一次窗口
  if (cfg.autoOpenWindow) setTimeout(() => maybeReopenWindow(true), 1200);
  // 手机端：局域网里开第二个端口（口令校验 + 实时快照 + 提交对话）
  try {
    startMobile({ cfg, store, sysmon, version: VERSION, remote, security, log: (m) => console.log(m) });
  } catch (e) {
    console.error('[hermes-taskops] 手机服务启动失败', e);
  }
  // 防止系统睡眠（只阻止系统休眠，显示器仍可正常熄屏，手机可随时唤醒）
  startKeepAwake();
});

// 退出前同步落盘一次，别丢最后 1.5 秒（防抖窗口）里的变化
function bye(code) {
  closeRemotePrompt();
  try { if (remote && remote.session) remote.stop('system', '服务退出'); } catch { /* noop */ }
  if (listening) { try { store.saveNow(); } catch { /* noop */ } }
  try { if (keepAwakeProc) { keepAwakeProc.stdin.write('quit\n'); keepAwakeProc.kill(); keepAwakeProc = null; } } catch { /* noop */ }
  process.exit(code);
}
process.on('SIGINT', () => bye(0));
process.on('SIGTERM', () => bye(0));
process.on('exit', () => { if (listening) { try { store.saveNow(); } catch { /* noop */ } } });
process.on('uncaughtException', (e) => console.error('[hermes-taskops] uncaught', e));
