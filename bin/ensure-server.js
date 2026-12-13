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
const { spawn } = require('child_process');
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
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server', 'index.js')], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    cwd: ROOT,
  });
  child.unref();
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
    // 端口在听但健康检查没回：服务活着、只是忙。等它，绝不另起一个进程
    portWasOpen = await portOpen();
    if (portWasOpen) {
      for (let i = 0; i < 10 && !h; i++) {
        await new Promise((r) => setTimeout(r, 300));
        h = await health(700);
      }
    }
  }
  if (!h && portWasOpen) {
    process.stderr.write('[hermes-taskops] 服务在运行但没有响应，本次不重复启动\n');
    process.exit(0);
  }
  if (!h) {
    startServer();
    // 首次启动要回放 3 轮会话历史，1~3 秒才 listen；给足 15 秒，别误报“启动失败”
    for (let i = 0; i < 60 && !h; i++) {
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
