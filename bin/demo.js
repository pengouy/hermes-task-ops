'use strict';

/**
 * 灌入仿真数据，用来单独看界面效果（不依赖 Hermes 里真的在跑任务）。
 *
 *   node bin/demo.js          灌入，30 秒后自动清除
 *   node bin/demo.js --keep   灌入并保留，看完手动 npm run demo:clean
 *   node bin/demo.js --clean  只清除
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let PORT = 7318;
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  if (cfg.port) PORT = Number(cfg.port);
} catch { /* noop */ }
if (process.env.HERMES_TASKVIEW_PORT) PORT = Number(process.env.HERMES_TASKVIEW_PORT);

function call(method, p) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, timeout: 5000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        try { resolve(JSON.parse(b)); } catch { resolve(null); }
      });
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

(async () => {
  const clean = process.argv.includes('--clean');
  if (clean) {
    const r = await call('POST', '/api/purge?prefix=demo-session-');
    if (!r || r.error) {
      console.error('[demo] 看板服务没在跑：', r && r.error);
      process.exit(1);
    }
    console.log(`[demo] 已清除演示数据：${r.sessions || 0} 个会话 / ${r.tasks || 0} 个任务`);
    process.exit(0);
  }

  const r = await call('POST', '/api/demo');
  if (!r || r.error) {
    console.error('[demo] 看板服务没在跑，先执行 npm start 或双击启动看板.cmd');
    if (r && r.error) console.error('       ', r.error);
    process.exit(1);
  }
  console.log(`[demo] 已灌入演示数据：${r.sessions || 0} 个会话 / ${r.tasks || 0} 个任务`);
  console.log(`[demo] 打开 http://127.0.0.1:${PORT}/ 查看`);
  if (!process.argv.includes('--keep')) {
    console.log('[demo] 30 秒后自动清除（--keep 可保留）');
    setTimeout(async () => {
      const d = await call('POST', '/api/purge?prefix=demo-session-');
      console.log(`[demo] 已清除：${d && d.sessions || 0} 个会话 / ${d && d.tasks || 0} 个任务`);
      process.exit(0);
    }, 30000);
  }
})();
