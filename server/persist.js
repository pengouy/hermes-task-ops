'use strict';

/**
 * 看板状态的落盘与恢复。
 *
 * 为什么需要：任务只存在服务进程的内存里，服务一重启（改了后端代码、更新、崩溃）
 * 看板上所有历史任务和收工卡就全没了。这里把会话 / 任务 / 事件流存到 state.json，
 * 启动时读回来。
 *
 * 几个不能省的细节：
 *   · 原子写（临时文件 + rename）。写到一半被杀，不能留下一个损坏的 state.json 把下次启动搞崩。
 *   · 防抖。每个钩子事件都落盘会把磁盘写爆；合并成约 1.5 秒一次，退出时再同步补一次。
 *   · 不存图片字节（_blobs）和进度追踪器实例（_prog）。前者可能很大，后者不可序列化。
 *   · 日志行数按上限截断，整体控制在几 MB。
 *   · 读失败（文件不存在 / 损坏 / 版本不对）一律当作「没有存档」，绝不让它阻止服务启动。
 */

const fs = require('fs');
const path = require('path');

const VERSION = 1;
const SKIP_TASK_FIELDS = new Set(['_blobs', '_prog']);
const KEEP_LOG_LINES = 120;        // 与前端 slim() 一致，更早的行恢复后也看不到
const MAX_OUTPUT_CHARS = 6000;

function replacer(key, value) {
  if (SKIP_TASK_FIELDS.has(key)) return undefined;
  return value;
}

/** 把一个任务压成可落盘的形态 */
function packTask(t) {
  const o = {};
  for (const k of Object.keys(t)) {
    if (SKIP_TASK_FIELDS.has(k)) continue;
    o[k] = t[k];
  }
  if (Array.isArray(o.logs) && o.logs.length > KEEP_LOG_LINES) o.logs = o.logs.slice(-KEEP_LOG_LINES);
  if (typeof o.outputText === 'string' && o.outputText.length > MAX_OUTPUT_CHARS) o.outputText = o.outputText.slice(0, MAX_OUTPUT_CHARS);
  // 图片：字节存不了，元信息里内联图（kind=inline）没有字节就没法再取，丢掉；路径图可以重新读文件，保留
  if (Array.isArray(o.images)) o.images = o.images.filter((im) => im && im.kind === 'file').map((im, i) => Object.assign({}, im, { i }));
  return o;
}

class Persist {
  /**
   * @param {string} file    存档路径
   * @param {() => object} snapshotFn  返回要存的内容 {sessions, tasks, order, feed, dismissed}
   */
  constructor(file, snapshotFn) {
    this.file = file;
    this.snapshotFn = snapshotFn;
    this.timer = null;
    this.dirty = false;
    this.lastBytes = 0;
    this.lastErr = null;
  }

  /** 标记有变化，稍后落盘（合并多次调用） */
  touch() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 1500);
    if (this.timer.unref) this.timer.unref();
  }

  /** 立刻同步写一次。退出前调用，也被防抖定时器调用 */
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.dirty) return false;
    this.dirty = false;
    try {
      const snap = this.snapshotFn();
      const body = JSON.stringify({
        v: VERSION,
        savedAt: Date.now(),
        sessions: snap.sessions,
        tasks: snap.tasks.map(packTask),
        order: snap.order,
        feed: snap.feed,
        dismissed: snap.dismissed,
        activeSessionId: snap.activeSessionId || null,
      }, replacer);
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, this.file);            // 同一个目录里的 rename 是原子的
      this.lastBytes = Buffer.byteLength(body);
      this.lastErr = null;
      return true;
    } catch (e) {
      this.lastErr = e;
      this.dirty = true;                          // 没写成，下次再试
      return false;
    }
  }

  /** 读存档。任何问题都返回 null —— 没有存档不是错误 */
  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const o = JSON.parse(raw);
      if (!o || o.v !== VERSION || !Array.isArray(o.tasks) || !Array.isArray(o.sessions)) return null;
      return o;
    } catch {
      return null;
    }
  }
}

module.exports = { Persist, packTask, VERSION };
