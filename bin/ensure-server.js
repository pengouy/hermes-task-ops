'use strict';
/**
 * 启动/确认监控服务，并在需要时打开看板窗口。
 *
 *   node bin/ensure-server.js              → 只保证服务在跑（供 Hermes 网关启动钩子调用）
 *   node bin/ensure-server.js --open       → 服务 + 打开/叫出窗口（手动双击）
 *   node bin/ensure-server.js --open --no-focus
 *                                          → 任务开始时用：没窗口才开，有窗口不抢焦点
 *
 * 注意：hook 的 stdout 会进 Hermes 语境 —— 本脚本绝不向 stdout 打印。
 */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { recentlyOpened } = require('../server/window');

const ROOT = path.resolve(__dirname, '..');
const cfg = (() => {
  const d = { port: 7318, host: '127.0.0.1', autoOpenWindow: false, openMode: 'app' };
  try { Object.assign(d, JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'))); } catch {}
  if (process.env.HERMES_TASKVIEW_PORT) d.port = Number(process.env.HERMES_TASKVIEW_PORT);
  return d;
})();

const URL_BASE = `http://${cfg.host}:${cfg.port}`;

function health(timeout = 2000) {
  return new Promise((resolve) => {
    const req = http.get(`${URL_BASE}/api/health`, { timeout }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/** 端口上有没有人在听（服务活着但忙、/api/health 暂时没回时用） */
function portOpen(timeout = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ host: cfg.host, port: cfg.port });
    const done = (v) => { try { s.destroy(); } catch { /* noop */ } resolve(v); };
    s.setTimeout(timeout);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.once('timeout', () => done(false));
  });
}

function startServer() {
  const out = fs.openSync(path.join(ROOT, 'server.log'), 'a');
  let hermesHome = '';
  try { hermesHome = require('../server/hermesdb').resolveHome({}); } catch { hermesHome = ''; }
  const childEnv = Object.assign({}, process.env);
  if (hermesHome) childEnv.HERMES_HOME = hermesHome;
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server', 'index.js')], {
    detached: true,
    env: childEnv,
    stdio: ['ignore', out, out],
    windowsHide: true,
    cwd: ROOT,
  });
  child.unref();
}

/** 端口对应的监听进程（只认本机 127.0.0.1:port 的 LISTENING 行） */
function portOwnerPid() {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim().split(/\s+/);
      if (p.length < 5) continue;
      if (p[0] !== 'TCP') continue;
      if (p[1] !== `${cfg.host || '127.0.0.1'}:${cfg.port}`) continue;
      if (p[2] !== '0.0.0.0:0' && p[2] !== '[::]:0') continue;
      const pid = Number(p[p.length - 1]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  } catch { /* noop */ }
  return 0;
}

function pidIsNode(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 4000, windowsHide: true,
    });
    return /node\.exe/i.test(out);
  } catch {
    return false;
  }
}

/** 服务进程还在监听、但 /api/health 一直不回来：Node 事件循环卡死，杀掉后重新拉起 */
function recoverHungServer() {
  const pid = portOwnerPid();
  if (!pid || pid === process.pid || !pidIsNode(pid)) return false;
  // 刚启动的服务会在恢复任务、扫描成长记录时短暂不响应（数据库大时约 40 秒）；
  // 这时不能当成卡死杀掉，否则新任务会不停重启刚起来的服务。
  try {
    const pidFile = path.join(ROOT, '.server.pid');
    const recorded = fs.readFileSync(pidFile, 'utf8').trim();
    const age = Date.now() - fs.statSync(pidFile).mtimeMs;
    if (recorded === String(pid) && age < 90000) return false;
  } catch { /* noop */ }
  try {
    process.stderr.write(`[hermes-taskops] 监控服务无响应，正在重启（pid ${pid}）\n`);
    execFileSync('taskkill', ['/F', '/PID', String(pid)], { timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

(async () => {
  let h = await health();
  if (!h) {
    // 服务可能正在做一次窗口探测（同步 PowerShell），短暂不响应；再等一下
    await new Promise((r) => setTimeout(r, 500));
    h = await health();
  }
  let portWasOpen = false;
  if (!h) {
    // 端口在听但健康检查没回：先等它自己恢复；超过约 6 秒仍然不响应，
    // 说明看板服务卡死了（旧版同步 PowerShell 探测就会这样），杀掉重启，
    // 否则看板会一直停在旧状态：会话亮着“运行中”，新对话也读不进来。
    portWasOpen = await portOpen();
    if (portWasOpen) {
      for (let i = 0; i < 12 && !h; i++) {
        await new Promise((r) => setTimeout(r, 500));
        h = await health(700);
      }
    }
  }
  if (!h && portWasOpen) {
    const killed = recoverHungServer();
    if (killed) {
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 200));
        if (!(await portOpen(300))) break;
      }
      portWasOpen = await portOpen(500);
    }
  }
  if (!h && portWasOpen) {
    process.stderr.write('[hermes-taskops] 服务在运行但没有响应，本次不重复启动\n');
    process.exit(0);
  }
  if (!h) {
    startServer();
    // 首次启动要回放最近几轮会话并恢复任务，数据库大时要几十秒才 listen；给足 60 秒
    for (let i = 0; i < 240 && !h; i++) {
      await new Promise((r) => setTimeout(r, 250));
      h = await health(400);
    }
  }
  if (!h) { process.stderr.write('[hermes-taskops] 监控服务启动失败，详见 server.log\n'); process.exit(0); }

  const force = process.argv.includes('--open');
  const noFocus = process.argv.includes('--no-focus');
  const want = force || cfg.autoOpenWindow;
  // 已经有窗口连着就不重复弹。真正的判据在服务端（它会去查操作系统里
  // 到底有没有窗口），这里只是先挡掉最常见的情况，少一次 PowerShell。
  if (want && (force || (h.clients === 0 && !recentlyOpened()))) {
    // 交给常驻服务去开窗和停靠 —— 本进程马上就退出了，等不了停靠脚本。
    // 注意不传 force：/taskops 的本意是「把看板叫出来」，不是「再来一个」。
    await askOpen(false, !noFocus);
  }
  process.exit(0);
})();

function askOpen(force, focus) {
  return new Promise((resolve) => {
    const q = [];
    if (force) q.push('force=1');
    if (focus === false) q.push('focus=0');
    const req = http.request(
      { host: cfg.host, port: cfg.port, path: '/api/open-window' + (q.length ? '?' + q.join('&') : ''), method: 'POST', timeout: 2500 },
      (res) => { res.resume(); res.on('end', resolve); }
    );
    req.on('error', resolve);
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.end();
  });
}
