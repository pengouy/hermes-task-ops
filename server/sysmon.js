'use strict';

/**
 * 主机运行状态采样：CPU / 内存 / GPU。
 *
 * CPU、内存走 os 模块，零成本。
 * GPU 用一个**常驻** nvidia-smi 进程流式输出（`-l <秒>`），
 * 而不是每次采样都 spawn —— 后者单次约 50~100ms，2 秒一采太浪费。
 * 没有 NVIDIA 卡 / 没装驱动时 gpu 为 null，前端相应隐藏那一格。
 */

const os = require('os');
const { spawn } = require('child_process');

const GPU_FIELDS = 'utilization.gpu,memory.used,memory.total,temperature.gpu,name';

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const k in c.times) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

class SysMon {
  constructor(opts = {}) {
    this.intervalMs = opts.intervalMs || 2000;
    this.onSample = opts.onSample || (() => {});
    this.cores = os.cpus().length;
    this.prev = cpuTimes();
    this.gpu = null;            // null = 不可用
    this.gpuTries = 0;
    this.gpuProc = null;
    this.stopped = false;

    this.timer = setInterval(() => this.tick(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.startGpu();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.gpuProc) { try { this.gpuProc.kill(); } catch { /* noop */ } this.gpuProc = null; }
  }

  /* ---------------- GPU ---------------- */

  startGpu() {
    if (this.stopped || this.gpuTries >= 3) return;
    this.gpuTries++;
    let p;
    try {
      p = spawn('nvidia-smi', [
        `--query-gpu=${GPU_FIELDS}`,
        '--format=csv,noheader,nounits',
        '-l', String(Math.max(1, Math.round(this.intervalMs / 1000))),
      ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return;
    }
    this.gpuProc = p;

    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      // 一个采样周期可能吐多张卡，取第一张为主，利用率取最大
      let first = null;
      let maxUtil = 0;
      let count = 0;
      for (const line of lines) {
        const g = this.parseGpu(line);
        if (!g) continue;
        count++;
        if (!first) first = g;
        if (g.util > maxUtil) maxUtil = g.util;
      }
      if (first) {
        this.gpu = { ...first, util: count > 1 ? maxUtil : first.util, count };
        this.gpuTries = 0;      // 出过数据就重置重试计数
      }
    });

    p.on('error', () => { this.gpu = null; });
    p.on('exit', () => {
      this.gpuProc = null;
      this.gpu = null;
      if (!this.stopped) setTimeout(() => this.startGpu(), 5000);
    });
  }

  parseGpu(line) {
    if (!line || !line.trim()) return null;
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 5) return null;
    const util = Number(parts[0]);
    const used = Number(parts[1]);
    const total = Number(parts[2]);
    const temp = Number(parts[3]);
    // 名称里若含逗号，把剩下的拼回来
    const name = parts.slice(4).join(', ');
    if (!Number.isFinite(util) || !Number.isFinite(total) || total <= 0) return null;
    return {
      util,
      memPct: Math.round((used / total) * 1000) / 10,
      memUsedMB: used,
      memTotalMB: total,
      temp: Number.isFinite(temp) ? temp : null,
      name,
    };
  }

  /* ---------------- 采样 ---------------- */

  tick() {
    const cur = cpuTimes();
    const dt = cur.total - this.prev.total;
    const di = cur.idle - this.prev.idle;
    this.prev = cur;
    const cpu = dt > 0 ? Math.max(0, Math.min(100, (1 - di / dt) * 100)) : 0;

    const totalMem = os.totalmem();
    const freeMem = os.freemem();

    this.last = {
      at: Date.now(),
      cpu: Math.round(cpu * 10) / 10,
      cores: this.cores,
      ram: {
        pct: Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10,
        usedGB: Math.round(((totalMem - freeMem) / 1073741824) * 10) / 10,
        totalGB: Math.round((totalMem / 1073741824) * 10) / 10,
      },
      gpu: this.gpu,
    };
    this.onSample(this.last);
  }

  snapshot() {
    return this.last || null;
  }
}

module.exports = { SysMon };
