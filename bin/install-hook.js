'use strict';
/**
 * 把 Hermes 钩子装到当前 profile 的 hooks 目录：
 *   ~/.hermes/hooks/hermes-taskops/{HOOK.yaml,handler.py}
 *
 * 网关启动时加载，之后每次任务开始（agent:start）都会确保看板在跑并打开窗口。
 * 用法：
 *   node bin/install-hook.js           安装/更新
 *   node bin/install-hook.js --remove  卸载
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const cfg = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { return {}; }
})();
const HOME = cfg.hermesHome || process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
const DEST = path.join(HOME, 'hooks', 'hermes-taskops');
const SRC = path.join(ROOT, 'hook');

if (process.argv.includes('--remove')) {
  fs.rmSync(DEST, { recursive: true, force: true });
  console.log('已卸载钩子：' + DEST);
  process.exit(0);
}

if (!fs.existsSync(path.join(SRC, 'HOOK.yaml')) || !fs.existsSync(path.join(SRC, 'handler.py'))) {
  console.error('缺少 hook/HOOK.yaml 或 hook/handler.py');
  process.exit(1);
}

fs.mkdirSync(DEST, { recursive: true });
fs.copyFileSync(path.join(SRC, 'HOOK.yaml'), path.join(DEST, 'HOOK.yaml'));
const handler = fs
  .readFileSync(path.join(SRC, 'handler.py'), 'utf8')
  .replace('__TASK_OPS_ROOT__', ROOT);
fs.writeFileSync(path.join(DEST, 'handler.py'), handler, 'utf8');

console.log('钩子已安装：' + DEST);
console.log('（Hermes 网关下次启动时加载；本轮已经在跑的服务不受影响）');
