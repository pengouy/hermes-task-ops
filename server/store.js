'use strict';

/**
 * 状态中枢（Hermes 版）。
 *
 * 数据来源只有两个，全部只读：
 *   ~/.hermes/state.db       会话表 + 消息表（user / assistant / tool）
 *   ~/.hermes/processes.json 后台进程检查点
 *
 * 折叠模型和 Claude 版一致：sessions(会话) → turns(每一次提问) → tasks(每一次工具调用)。
 * 一条 assistant 消息里带 tool_calls = 这些工具开始运行；
 * 对应的 role=tool 消息到达 = 这个任务结束（时间戳差值就是耗时）。
 */

const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');
const { Persist } = require('./persist');
const { ProgressTracker } = require('./progress');
const { HermesDB } = require('./hermesdb');

const TERMINAL = new Set(['success', 'error', 'blocked', 'cancelled']);

function now() {
  return Date.now();
}

/** state.db 里的时间戳是 Unix 秒（浮点），看板一律用毫秒 */
function secToMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
}

function shortId(id, n = 6) {
  if (!id) return '------';
  return String(id).replace(/[^a-zA-Z0-9]/g, '').slice(-n).toUpperCase();
}

/**
 * 会话身份。Hermes 的会话 id 在一次对话里是稳定的（压缩会换 id 的情况由标题兜底合并），
 * 所以默认按 id 一行；没有 id 才退回标题。
 */
function dialogKey(s) {
  if (s && s.id) return 's:' + s.id;
  const t = String((s && s.title) || '').replace(/\s+/g, ' ').trim().toLowerCase();
  return t ? 't:' + t : 'unknown';
}

function clip(str, max) {
  if (str == null) return '';
  const s = typeof str === 'string' ? str : safeStringify(str);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n… [已截断 ${s.length - max} 字符]`;
}

function safeStringify(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const PROMPT_MAX = 1500;

function multiLine(str, max) {
  const s = String(str == null ? '' : str)
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function oneLine(str, max = 160) {
  const s = String(str == null ? '' : str).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function baseName(p) {
  if (!p) return '';
  return String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p);
}

/* ---------------- 图片结果 ---------------- */

const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
const IMAGE_IN_TEXT = /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|\/)?(?:[\w.\-\u4e00-\u9fa5]+[\\/])*[\w\-\u4e00-\u9fa5]+\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)\b/gi;
const MAX_IMAGES_PER_TASK = 12;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

function imageMime(p) {
  return IMAGE_MIME[path.extname(String(p || '')).toLowerCase()] || '';
}

function resolveImageFile(p, cwd) {
  let raw = String(p || '').trim().replace(/^["'<(]+|["'>),.;:]+$/g, '');
  if (!raw || !IMAGE_EXT.test(raw)) return null;
  if (/^file:\/\//i.test(raw)) {
    try { raw = decodeURIComponent(raw.replace(/^file:\/\/\/?/i, '')); } catch { raw = raw.replace(/^file:\/\/\/?/i, ''); }
  }
  if (process.platform === 'win32') raw = raw.replace(/^\/([a-zA-Z])\//, '$1:/');
  const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd || process.cwd(), raw);
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) return null;
    return { abs, size: st.size, mtime: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

function collectImages(t, input, text, cwd) {
  const out = t.images || (t.images = []);
  const byTag = new Map(out.map((im) => [im.tag, im]));
  const add = (im) => {
    if (out.length >= MAX_IMAGES_PER_TASK) return -1;
    im.i = out.length;
    out.push(im);
    byTag.set(im.tag, im);
    return im.i;
  };
  const cands = [];
  if (input) {
    for (const k of ['path', 'file_path', 'image_path', 'image_url', 'image', 'img', 'file', 'output_path', 'screenshot']) {
      if (typeof input[k] === 'string') cands.push(input[k]);
    }
  }
  if (text) {
    const tail = text.length > 20000 ? text.slice(-20000) : text;
    const m = tail.match(IMAGE_IN_TEXT);
    if (m) for (const x of m.slice(0, 40)) cands.push(x);
  }
  for (const c of cands) {
    const hit = resolveImageFile(c, cwd);
    if (!hit) continue;
    const tag = 'file:' + hit.abs;
    const ex = byTag.get(tag);
    if (ex) {
      if (ex.v !== hit.mtime) { ex.v = hit.mtime; ex.size = hit.size; }
      continue;
    }
    if (add({
      tag, kind: 'file', file: hit.abs, path: hit.abs, name: baseName(hit.abs),
      mime: imageMime(hit.abs) || 'application/octet-stream', w: null, h: null, size: hit.size, v: hit.mtime,
    }) < 0) break;
  }
  return out;
}

/* ---------------- 最终交付文件 ---------------- */

const MAX_DELIVERABLES_PER_TURN = 24;

function cleanDeliverablePath(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^MEDIA:\s*/i, '').trim();
  if (/^<.*>$/.test(s)) s = s.slice(1, -1).trim();
  s = s.replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '').trim();
  if (/^file:\/\//i.test(s)) {
    try { s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, '')); } catch { s = s.replace(/^file:\/\/\/?/i, ''); }
  }
  s = s.replace(/[),.;:，。；：、!?！？）】\]]+$/g, '');
  if (process.platform === 'win32') s = s.replace(/^\/([A-Za-z])\//, '$1:/');
  s = s.replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:$/.test(s)) s += '\\';
  return s;
}

function looksLikeDeliverablePath(raw) {
  const s = cleanDeliverablePath(raw);
  if (!s || s.length < 3) return false;
  if (/^(?:https?|mailto|ftp):/i.test(s)) return false;
  return /^[A-Za-z]:[\\/]/.test(s) || /^[\\/]/.test(s) || /[\\/]/.test(s) || /\.[A-Za-z0-9]{1,12}$/.test(s);
}

function resolveDeliverable(raw, cwd, extraDirs) {
  const s = cleanDeliverablePath(raw);
  if (!s || s.length > 1200) return null;
  if (/^(?:https?|mailto|ftp):/i.test(s)) return null;
  const tries = [];
  if (path.isAbsolute(s)) tries.push(s);
  else {
    if (cwd) tries.push(path.resolve(cwd, s));
    for (const d of extraDirs || []) tries.push(path.resolve(d, s));
  }
  for (const p of tries) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile() && !st.isDirectory()) continue;
      return {
        abs: path.resolve(p),
        kind: st.isDirectory() ? 'dir' : 'file',
        size: st.isFile() ? st.size : 0,
        v: Math.round(st.mtimeMs),
      };
    } catch { /* 试下一个候选目录 */ }
  }
  return null;
}

function deliverableCandidates(text) {
  const src = String(text || '');
  const out = [];
  const push = (raw) => {
    const s = cleanDeliverablePath(raw);
    if (s && looksLikeDeliverablePath(s)) out.push(s);
  };
  for (const m of src.matchAll(/MEDIA:\s*([^\r\n]+)/gi)) push(m[1]);
  for (const m of src.matchAll(/\]\(\s*<?([^)\n>]+)>?\s*\)/g)) {
    let t = m[1].trim();
    try { t = decodeURIComponent(t); } catch { /* 保留原样 */ }
    push(t);
  }
  for (const m of src.matchAll(/`([^`\n]+)`/g)) push(m[1]);
  for (const m of src.matchAll(/[A-Za-z]:[\\/][^<>"|?*\r\n]*?\.[A-Za-z0-9]{1,12}(?=$|[\s，。；、：:,.)）\]】])/g)) push(m[0]);
  for (const m of src.matchAll(/(?:^|[\s(（:：=])(\/[^<>"|?*\r\n]*?\.[A-Za-z0-9]{1,12})(?=$|[\s，。；、：:,.)）\]】])/g)) push(m[1]);
  for (const m of src.matchAll(/(?:^|[\s`"'（(：:=])((?:[\w.\-\u4e00-\u9fa5]+[\\/])+[\w.\-\u4e00-\u9fa5]+\.[A-Za-z0-9]{1,12})/g)) push(m[1]);
  return out;
}

function collectDeliverables(turn, text, cwd) {
  const out = turn.deliverables || (turn.deliverables = []);
  if (out.length >= MAX_DELIVERABLES_PER_TURN) return out;
  const keyOf = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const byPath = new Map(out.map((d) => [keyOf(d.path), d]));
  const dirs = () => [...new Set(out.map((d) => (d.kind === 'dir' ? d.path : path.dirname(d.path))))];
  for (const raw of deliverableCandidates(text)) {
    if (out.length >= MAX_DELIVERABLES_PER_TURN) break;
    const hit = resolveDeliverable(raw, cwd, dirs());
    if (!hit) continue;
    const key = keyOf(hit.abs);
    const ex = byPath.get(key);
    if (ex) {
      ex.kind = hit.kind;
      ex.size = hit.size;
      ex.v = hit.v;
      ex.dir = hit.kind === 'dir' ? hit.abs : path.dirname(hit.abs);
      continue;
    }
    const item = {
      path: hit.abs,
      name: baseName(hit.abs),
      dir: hit.kind === 'dir' ? hit.abs : path.dirname(hit.abs),
      kind: hit.kind,
      size: hit.size,
      v: hit.v,
    };
    out.push(item);
    byPath.set(key, item);
  }
  return out;
}

/* ---------------- 命令拆解 / 编辑统计 ---------------- */

function planOfCommand(cmd) {
  if (typeof cmd !== 'string') return null;
  const src = cmd.trim();
  if (!src || src.length > 4000) return null;
  const parts = [];
  let buf = '';
  let q = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      buf += ch;
      if (ch === q && src[i - 1] !== '\\') q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; buf += ch; continue; }
    const two = src.slice(i, i + 2);
    if (two === '&&' || two === '||') { parts.push(buf); buf = ''; i++; continue; }
    if (ch === ';' || ch === '\n') { parts.push(buf); buf = ''; continue; }
    buf += ch;
  }
  parts.push(buf);
  let waitMs = null;
  const steps = [];
  for (const rawp of parts) {
    const p = rawp.trim();
    if (!p) continue;
    const m = /^sleep\s+(\d+(?:\.\d+)?)([smh]?)\b/.exec(p);
    if (m && steps.length === 0 && waitMs === null) {
      const n = Number(m[1]);
      const mult = m[2] === 'h' ? 3600000 : m[2] === 'm' ? 60000 : 1000;
      waitMs = Math.round(n * mult);
      steps.push(`等待 ${m[1]}${m[2] || 's'}`);
      continue;
    }
    steps.push(summarizeStep(p));
    if (steps.length >= 8) break;
  }
  if (!steps.length) return null;
  return { waitMs, steps };
}

function summarizeStep(p) {
  const s = p.replace(/\s*\d?>>?\s*\/dev\/null/g, '').replace(/\s*2>&1/g, '').trim() || p;
  const unq = (x) => String(x || '').replace(/^["']|["']$/g, '').trim();
  const file = (x) => { const v = unq(x); return v.includes('/') || v.includes('\\') ? baseName(v) : v; };
  const firstFile = (re) => file((re.exec(s) || [, ''])[1]);
  const head = /^([\w./-]+)/.exec(s);
  const bin = head ? baseName(head[1]) : '';
  switch (bin) {
    case 'cd': return '进入 ' + file(s.slice(2).trim());
    case 'ls': return '列出目录 ' + (file(s.replace(/^ls\s*(-\S+\s*)*/, '')) || '.');
    case 'cat': case 'tail': case 'head': {
      const f = firstFile(/([\w./\\-]*\.\w+)/);
      return '查看输出' + (f ? ' ' + f : '');
    }
    case 'echo': return '标记 ' + oneLine(unq(s.replace(/^echo\s*/, '')), 48);
    case 'wc': return '统计行数';
    case 'find': return '查找文件';
    case 'grep': case 'rg': return '搜索内容';
    case 'python': case 'python3': return '运行 Python ' + firstFile(/([\w./\\-]*\.py)/);
    case 'node': return '运行 Node ' + firstFile(/([\w./\\-]*\.m?js)/);
    case 'npm': case 'pnpm': case 'yarn': return oneLine(s, 56);
    case 'sleep': return '等待 ' + oneLine(s.replace(/^sleep\s*/, ''), 20);
    default: return oneLine(s, 88);
  }
}

const SCRIPT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs', '.java',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.bash', '.zsh', '.ps1', '.bat',
  '.sql', '.r', '.jl', '.lua', '.pl', '.swift', '.kt', '.scala', '.vue', '.svelte',
]);

const lineCount = (s) => (typeof s === 'string' && s.length ? s.split('\n').length : 0);

function lineDelta(oldText, newText) {
  const a = typeof oldText === 'string' && oldText.length ? oldText.split('\n') : [];
  const b = typeof newText === 'string' && newText.length ? newText.split('\n') : [];
  const pool = new Map();
  for (const l of a) pool.set(l, (pool.get(l) || 0) + 1);
  let added = 0;
  for (const l of b) {
    const n = pool.get(l);
    if (n) pool.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of pool.values()) removed += n;
  return { added, removed };
}

function editStat(tool, input) {
  const i = input || {};
  const file = i.path || i.file_path || '';
  if (!file) return null;
  if (tool === 'write_file') {
    return { file, script: SCRIPT_EXT.has(path.extname(file).toLowerCase()), created: false, added: lineCount(i.content), removed: 0 };
  }
  if (tool === 'patch') {
    let added = 0;
    let removed = 0;
    if (typeof i.old_string === 'string' || typeof i.new_string === 'string') {
      const d = lineDelta(i.old_string, i.new_string);
      added += d.added;
      removed += d.removed;
    }
    if (typeof i.patch === 'string') {
      for (const line of i.patch.split('\n')) {
        if (/^\+\s/.test(line)) added++;
        else if (/^-\s/.test(line)) removed++;
      }
    }
    return { file, script: SCRIPT_EXT.has(path.extname(file).toLowerCase()), created: false, added, removed };
  }
  return null;
}

/* ---------------- 工具描述 ---------------- */

function firstCodeLine(code) {
  const s = String(code || '').split('\n').map((x) => x.trim()).filter(Boolean);
  for (const l of s) if (!l.startsWith('#') && !l.startsWith('//')) return l;
  return s[0] || '';
}

function describeTool(tool, input) {
  const i = input || {};
  const t = tool || 'Unknown';
  switch (t) {
    case 'terminal':
      return {
        title: oneLine(i.command, 120) || '终端命令',
        sub: oneLine(i.workdir || i.cwd || '', 160),
        plan: planOfCommand(i.command),
      };
    case 'execute_code':
      return { title: '执行 Python 代码', sub: oneLine(firstCodeLine(i.code), 200) };
    case 'process_manage':
      return { title: '进程管理 · ' + (i.action || 'poll'), sub: i.session_id || '' };
    case 'read_file':
      return { title: '读取 ' + baseName(i.path), sub: i.path || '' };
    case 'write_file':
      return { title: '写入 ' + baseName(i.path), sub: i.path || '' };
    case 'patch':
      return { title: '修补 ' + baseName(i.path), sub: i.path || '' };
    case 'search_files':
      return { title: '搜索 ' + oneLine(i.pattern, 60), sub: i.path || '' };
    case 'web_search':
      return { title: '联网搜索', sub: oneLine(i.query, 200) };
    case 'web_extract':
      return { title: '抓取网页', sub: oneLine((i.urls || []).join(' '), 200) };
    case 'browser_exec':
      return { title: '浏览器操作', sub: oneLine((String(i.code || '').match(/^#.*$/m) || [''])[0].replace(/^#\s*/, '') || firstCodeLine(i.code), 200) };
    case 'delegate_task': {
      const n = Array.isArray(i.tasks) ? i.tasks.length : 0;
      const first = Array.isArray(i.tasks) && i.tasks[0] ? (i.tasks[0].goal || '') : '';
      return { title: `派生子代理${n ? ' · ' + n + ' 个任务' : ''}`, sub: oneLine(first, 200) };
    }
    case 'skill_view':
      return { title: '读取技能 · ' + (i.name || ''), sub: i.file_path || '' };
    case 'skill_manage': {
      const ops = Array.isArray(i.operations) ? i.operations : (i.action ? [i] : []);
      const names = [...new Set(ops.map((o) => o && o.name).filter(Boolean))];
      const acts = [...new Set(ops.map((o) => o && o.action).filter(Boolean))];
      return { title: '技能管理 · ' + (names.join('、') || '技能'), sub: acts.join('、') || `${ops.length} 项` };
    }
    case 'memory': {
      const ops = Array.isArray(i.operations) ? i.operations : [];
      const acts = [...new Set(ops.map((o) => o && o.action).filter(Boolean))];
      return { title: '更新记忆 · ' + (i.target === 'user' ? '用户画像' : '个人笔记'), sub: `${ops.length} 项 · ${acts.join('、')}` };
    }
    case 'vision_analyze':
      return { title: '查看图像', sub: oneLine(i.image_url, 200) };
    case 'todo_list':
      return { title: '任务清单', sub: oneLine(i.action, 100) };
    case 'clarify':
      return { title: '询问用户', sub: oneLine((i.questions || [])[0] && i.questions[0].question, 200) };
    case 'cronjob_manage':
      return { title: '定时任务 · ' + (i.action || ''), sub: oneLine(i.name || i.job_id, 120) };
    case 'session_search':
      return { title: '检索会话', sub: oneLine(i.query || i.pattern, 200) };
    case 'text_to_speech':
      return { title: '语音合成', sub: oneLine(i.text, 160) };
    case 'computer_use':
      return { title: '桌面操作 · ' + (i.action || ''), sub: '' };
    default:
      break;
  }
  if (t.startsWith('mcp__')) {
    const parts = t.split('__');
    return { title: `MCP · ${parts[1] || ''}`, sub: parts.slice(2).join('__') + ' ' + oneLine(safeStringify(i), 120) };
  }
  return { title: t, sub: oneLine(safeStringify(i), 200) };
}

function weightOf(tool, input) {
  if (tool === 'delegate_task') return 'heavy';
  if (tool === 'terminal' && input && input.run_in_background) return 'heavy';
  if (tool === 'terminal' || tool === 'execute_code' || tool === 'browser_exec') return 'medium';
  if (tool === 'web_search' || tool === 'web_extract') return 'medium';
  return 'light';
}

/* ---------------- 工具结果解析 ---------------- */

function parseContent(content) {
  if (content == null) return null;
  if (typeof content === 'object') return content;
  const s = String(content).trim();
  if (!s) return '';
  if (!(s.startsWith('{') || s.startsWith('['))) return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** "None" / "null" / "" 都是没有错误 */
function errorText(v) {
  if (v == null) return '';
  const s = String(v).trim();
  if (!s || s === 'None' || s === 'null' || s === 'undefined') return '';
  return s;
}

function classifyResult(raw) {
  if (raw == null) return { status: 'success' };
  if (typeof raw !== 'object') {
    const s = String(raw).trim();
    if (/^(error|exception|traceback)\b/i.test(s)) return { status: 'error', error: oneLine(s, 300) };
    return { status: 'success' };
  }
  const err = errorText(raw.error);
  const approval = raw.approval && typeof raw.approval === 'object' ? raw.approval : null;
  if (approval && (approval.decision === 'deny' || approval.denied === true)) {
    return { status: 'blocked', error: oneLine(approval.message || '授权被拒绝', 300) };
  }
  if (raw.status === 'cancelled' || raw.interrupted === true) return { status: 'cancelled' };
  if (raw.status === 'error' || raw.status === 'failed' || raw.status === 'timeout') {
    return { status: 'error', error: oneLine(err || raw.status, 300) };
  }
  if (raw.success === false) return { status: 'error', error: oneLine(err || '执行失败', 300) };
  if (raw.not_found === true) return { status: 'error', error: '找不到文件：' + (raw.path || '') };
  if (err) return { status: 'error', error: oneLine(err, 300) };
  if (typeof raw.exit_code === 'number' && raw.exit_code !== 0) {
    return { status: 'error', error: '退出码 ' + raw.exit_code, exitCode: raw.exit_code };
  }
  return { status: 'success' };
}

function formatResult(raw) {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw !== 'object') return String(raw);
  const parts = [];
  if (typeof raw.output === 'string' && raw.output) parts.push(raw.output);
  else if (typeof raw.stdout === 'string' && raw.stdout) parts.push(raw.stdout);
  if (typeof raw.content === 'string' && !parts.length) parts.push(raw.content);
  if (typeof raw.output_preview === 'string' && !parts.length) parts.push(raw.output_preview);
  const err = errorText(raw.error);
  if (err) parts.push((parts.length ? '\n' : '') + err);
  if (!parts.length) {
    const o = {};
    for (const k of Object.keys(raw)) {
      if (['exit_code', 'success', 'status', 'verified'].includes(k)) continue;
      o[k] = raw[k];
    }
    return safeStringify(Object.keys(o).length ? o : raw);
  }
  return parts.join('\n');
}

/** 系统注入的「用户消息」，不是人打的 */
function isSystemPrompt(text) {
  const s = String(text || '').trimStart();
  return /^(<task-notification>|<summary>|\[IMPORTANT:|\[ASYNC DELEGATION BATCH COMPLETE|\[OUT-OF-BAND USER MESSAGE|\[INTERNAL NOTIFICATION|\[SYSTEM:|\[CONTEXT COMPACTION|\[CONTEXT SUMMARY|\[COMPACTED|\[Background process )/.test(s);
}

/** 这一行是不是「人真的发了一条消息」——决定要不要开新一轮 */
function isRealUserRow(m) {
  const kind = m.display_kind || '';
  if (kind && kind !== 'user') return false;
  const text = typeof m.content === 'string' ? m.content : safeStringify(m.content);
  if (!text.trim()) return false;
  return !isSystemPrompt(text);
}

/** 一轮的身份：同一条输入 + 同一秒 = 同一轮（数据库有时会把同一条输入写两行） */
function turnSignature(text, atMs) {
  const s = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return s + '@' + Math.round((Number(atMs) || 0) / 1000);
}

/** 这些命令通常是一直跑的（开发服务器 / 监视模式），不能因为进程检查点里暂时看不到就判死 */
function looksLongLived(cmd) {
  const c = String(cmd || '');
  return /\b(npm run dev|pnpm dev|yarn dev|vite\b|nodemon\b|webpack --watch|--watch\b|serve\b|http-server|uvicorn|gunicorn|flask run|manage\.py runserver|python -m http\.server|tail -f|ngrok|cloudflared|npm start|node .*server)/i.test(c);
}

/** 从后台进程完成通知里挖出 proc_id / 退出码 / 输出 */
function parseProcessNotices(text) {
  const s = String(text || '');
  const out = [];
  const re = /Background process (proc_[0-9A-Za-z]+)/g;
  const marks = [];
  let m;
  while ((m = re.exec(s))) marks.push({ id: m[1], at: m.index });
  for (let i = 0; i < marks.length; i++) {
    const block = s.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : s.length);
    const exit = /\(exit code (-?\d+)\)/i.exec(block);
    const firstLine = block.split('\n')[0];
    const killed = /\b(killed|terminated)\b/i.test(firstLine);
    let output = '';
    const idx = block.search(/\nOutput:\n/);
    if (idx >= 0) {
      output = block.slice(idx + 9);
      // 通知以单独一行的 ] 收尾；后面可能还跟着下一条 IMPORTANT
      output = output.replace(/\n\][\s\S]*$/, '');
    }
    out.push({
      id: marks[i].id,
      exitCode: exit ? Number(exit[1]) : killed ? -1 : 0,
      output: output.replace(/\s+$/, ''),
    });
  }
  return out;
}

/* ---------------- 自我提升记录（memory / skill_manage） ---------------- */

const GROWTH_MAX = 4000;

const GROWTH_LABEL = {
  memory: { add: '新增', patch: '修改', remove: '删除', update: '更新' },
  skill: { create: '新建', patch: '修改', write_file: '写入', remove_file: '删除文件', delete: '删除', update: '更新' },
};

function growthLabel(kind, action) {
  return (GROWTH_LABEL[kind] || {})[action] || action || '更新';
}

function growthText(kind, action, op) {
  if (!op || typeof op !== 'object') return '';
  if (kind === 'skill' && action === 'write_file') {
    return String(op.file_path || op.content || '').slice(0, 500);
  }
  const t = op.content != null ? op.content
    : (action === 'remove' ? op.old_text : (op.new_string != null ? op.new_string : op.old_text));
  return t == null ? '' : String(t);
}

/** 一条 assistant 消息里的 memory / skill_manage 调用展开成逐条自我提升事件 */
function growthEventsFor(callId, name, input, meta) {
  const kind = name === 'memory' ? 'memory' : 'skill';
  const ops = Array.isArray(input && input.operations)
    ? input.operations
    : (input && (input.action || input.target || input.name) ? [input] : []);
  const out = [];
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object') return;
    const action = String(op.action || (kind === 'memory' ? 'add' : 'patch'));
    const label = growthLabel(kind, action);
    const skill = String(op.name || (input && input.name) || '');
    const target = (input && input.target === 'user') ? '用户画像' : '个人笔记';
    const text = growthText(kind, action, op);
    out.push({
      id: `g:${meta.messageId}:${callId}:${i}`,
      at: meta.at,
      kind,
      action,
      actionText: label,
      name: kind === 'skill' ? skill : target,
      target: kind === 'memory' ? target : '',
      file: String(op.file_path || ''),
      title: kind === 'memory' ? `${target} · ${label}` : `技能 · ${skill || '未知'}`,
      text: clip(text, 600),
      status: meta.status || 'done',
      sessionId: meta.sessionId || '',
      sessionTitle: meta.sessionTitle || '',
      messageId: meta.messageId,
      callId,
      taskKey: meta.taskKey || '',
      op: i,
      tool: name,
    });
  });
  return out;
}

function parseGrowthRow(row) {
  let calls = [];
  try {
    const raw = typeof row.tool_calls === 'string' ? JSON.parse(row.tool_calls) : row.tool_calls;
    if (Array.isArray(raw)) calls = raw;
  } catch { return []; }
  const out = [];
  for (const c of calls) {
    const fn = c && (c.function || c);
    const name = (fn && fn.name) || c.name || '';
    if (name !== 'memory' && name !== 'skill_manage') continue;
    const callId = c.id || c.call_id || c.tool_call_id || '';
    let input = {};
    const rawArgs = fn && fn.arguments != null ? fn.arguments : c.arguments;
    if (typeof rawArgs === 'string') {
      try { input = JSON.parse(rawArgs) || {}; } catch { input = {}; }
    } else if (rawArgs && typeof rawArgs === 'object') {
      input = rawArgs;
    }
    out.push(...growthEventsFor(callId, name, input, {
      messageId: row.id,
      at: secToMs(row.timestamp),
      sessionId: row.session_id,
      sessionTitle: row.session_title || '',
      status: 'done',
    }));
  }
  return out;
}

/** 子代理的目标：优先用可读的标题；标题只是 "Subagent: CONTEXT: #41" 时从首条任务里取 */
function subagentGoal(title, text) {
  const rawTitle = String(title || '').trim();
  let s = String(text || '').trim();
  if (!rawTitle || /^Subagent:/i.test(rawTitle)) {
    const m = s.match(/(?:^|\n)TASK:\s*([\s\S]+)$/i);
    if (m) s = m[1];
    s = s.replace(/OUTPUT CONTRACT[\s\S]*$/i, '').trim();
    if (/^CONTEXT:/i.test(s)) {
      const t = s.match(/(?:^|\n)TASK:\s*([\s\S]+)$/i);
      s = t ? t[1] : s.replace(/^CONTEXT:[\s\S]*?(?=\n\S|$)/i, '').trim();
    }
    if (!s) s = rawTitle;
  } else {
    s = rawTitle;
  }
  return oneLine(s, 180) || '子代理任务';
}

class Store extends EventEmitter {
  constructor(config) {
    super();
    this.cfg = config;
    this.sessions = new Map(); // sessionId -> session
    this.tasks = new Map(); // tool_call_id -> task
    this.order = [];
    this.feed = [];
    this.bgIndex = new Map(); // proc id -> task key
    this.agentIndex = new Map(); // 子代理 session id -> delegate 任务 key
    this.startedAt = now();
    this.stats = { events: 0, tools: 0, ok: 0, error: 0 };
    this.activeSessionId = null;
    this.activeAt = 0;
    this.dismissed = new Set();
    this.cursor = 0;
    this.db = new HermesDB(config);
    this._busy = false;
    this._lastFeedAt = 0;
    this._lastProcScan = 0;
    this._sweepAt = 0;

    // 自我提升 / 成长记录
    this.growth = [];
    this.growthMap = new Map();
    this.growthTask = new Map();     // taskKey -> 这条工具调用产生的事件
    this._growthSkills = new Set();
    this.growthLoaded = false;
    this.growthStats = { events: 0, memory: 0, skill: 0, skills: 0, user: 0, lastAt: 0 };
    this.growthDaily = [];
    this.growthTotals = {};
    this.growthMeta = { skills: 0, memoryChars: 0, memoryEntries: 0, memoryUserChars: 0, memoryUserEntries: 0, memoryNoteChars: 0, memoryNoteEntries: 0 };
    this._skillAgg = new Map();      // 技能名 -> 该技能的累计轨迹
    this._profileAgg = new Map();    // 用户画像 / 个人笔记 -> 累计轨迹
    this.subagents = new Map();      // 子代理 session id -> 实时状态（只用于切换显示）
    this._subSig = '';
    this._subEmitAt = 0;

    // 全部对话目录（不受左栏最近 10 个限制；按需加载历史对话时也靠它）
    this._dialogCatalogRows = [];
    this._dialogCatalogAt = 0;
    this._dialogPreviews = new Map();

    this.persist = null;
    this.restored = false;
    if (config.persist && config.stateFile) {
      this.persist = new Persist(config.stateFile, () => this._snapshotForSave());
      this.restored = this._restore();
      this.on('delta', () => this.persist.touch());
    }

    this._reconcileRestored();
    this.backfill();
    this._growthTimer = setTimeout(() => this._loadGrowth(), 1200);
    if (this._growthTimer.unref) this._growthTimer.unref();
    this._tick = setInterval(() => this.poll(), Math.max(250, this.cfg.pollMs || 700));
    if (this._tick.unref) this._tick.unref();
  }

  /* ---------------- 存档 ---------------- */

  _snapshotForSave() {
    // 存档只是为了重启后立刻有历史可看；数据库才是权威，最多存最近 800 个任务
    // 按需临时打开的历史对话不写进存档，免得重启后它们占着会话数
    const cap = Math.max(100, Number(this.cfg.maxPersistTasks || 800));
    const keepSessions = new Set([...this.sessions.values()].filter((s) => !s.loadedOnDemand).map((s) => s.id));
    const allKeys = this.order.filter((k) => {
      const t = this.tasks.get(k);
      return t && keepSessions.has(t.sessionId);
    });
    const keys = allKeys.length > cap ? allKeys.slice(-cap) : allKeys;
    return {
      sessions: [...this.sessions.values()].filter((s) => keepSessions.has(s.id)),
      tasks: keys.map((k) => this.tasks.get(k)).filter(Boolean),
      order: keys,
      feed: this.feed.slice(-200),
      dismissed: [...this.dismissed],
      activeSessionId: this.activeSessionId,
    };
  }

  saveNow() {
    if (!this.persist) return false;
    this.persist.dirty = true;
    return this.persist.flush();
  }

  /* ---------------- 自我提升 / 成长 ---------------- */

  async _loadGrowth() {
    if (!this.db.ok || this.growthLoaded || this._growthLoading) return;
    this._growthLoading = true;
    try {
      // 不能再用一条全表 LIKE 查询（库大了要卡住整个事件循环一两分钟，连 /api/health
      // 和轮询都停）。按 id 区间一页页读，每页之间让出事件循环，启动后看板立即能用。
      const cands = [];
      let hi = this.db.maxMessageId();
      let pages = 0;
      while (hi > 0 && cands.length < GROWTH_MAX && pages < 200) {
        const lo = Math.max(1, hi - 1200);
        const page = this.db.growthPage(hi, lo, 1200);
        if (page && page.length) cands.push(...page);
        hi = lo - 1;
        pages++;
        await new Promise((r) => setImmediate(r));
      }
      // 页是从新到旧拿的，合并后倒过来按时间正序灌进去
      for (let i = cands.length - 1; i >= 0; i--) {
        for (const e of parseGrowthRow(cands[i])) this._addGrowth(e, { quiet: true });
      }
      this.growth.sort((a, b) => (a.at || 0) - (b.at || 0));
      this.growthLoaded = true;
      this._recalcGrowth();
      this.emit('delta', { type: 'growth-all', growth: this._growthSnapshot() });
    } catch (e) {
      this.growthLoaded = true;
      this._feed({ level: 'error', text: '读取成长记录失败：' + (e && e.message ? e.message : e) });
      this.emit('delta', { type: 'growth-all', growth: this._growthSnapshot() });
    } finally {
      this._growthLoading = false;
    }
  }

  _addGrowth(e, opts = {}) {
    if (!e || !e.id || this.growthMap.has(e.id)) return false;
    this.growth.push(e);
    this.growthMap.set(e.id, e);
    if (e.taskKey) {
      let arr = this.growthTask.get(e.taskKey);
      if (!arr) this.growthTask.set(e.taskKey, (arr = []));
      arr.push(e);
    }
    if (this.growth.length > GROWTH_MAX) {
      const drop = this.growth.splice(0, this.growth.length - GROWTH_MAX);
      for (const d of drop) {
        this.growthMap.delete(d.id);
        const arr = d.taskKey && this.growthTask.get(d.taskKey);
        if (arr) {
          const i = arr.indexOf(d);
          if (i >= 0) arr.splice(i, 1);
          if (!arr.length) this.growthTask.delete(d.taskKey);
        }
      }
    }
    if (e.kind === 'skill' && e.name) this._growthSkills.add(e.name);
    this._touchGrowthAgg(e);
    this.growthStats.events++;
    if (e.kind === 'memory') this.growthStats.memory++;
    else this.growthStats.skill++;
    this.growthStats.skills = this._skillAgg.size;
    this.growthStats.user = (this._profileAgg.get('用户画像') || {}).events || 0;
    if ((e.at || 0) > (this.growthStats.lastAt || 0)) this.growthStats.lastAt = e.at;
    // 实时事件也要推进今天的柱子，否则要等重启才更新
    if (this.growthDaily.length) {
      const row = this.growthDaily.find((x) => x.d === this._dayKey(e.at));
      if (row) row.grow++;
      else this._composeGrowthDaily();
    }
    if (!opts.quiet) {
      this.emit('delta', {
        type: 'growth',
        event: this.slimGrowth(e),
        stats: this.growthStats,
        daily: this.growthDaily,
        agg: this._growthAggSnapshot(),
      });
      this._feed({ level: 'grow', sid: e.sessionId, text: `◆ 自我提升 · ${e.title} · ${e.actionText}` });
    }
    return true;
  }

  _growthDayList() {
    if (this.growthDaily.length) return this.growthDaily.map((x) => x.d);
    const out = [];
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    for (let i = 29; i >= 0; i--) {
      const x = new Date(d);
      x.setDate(d.getDate() - i);
      out.push(this._dayKey(x.getTime()));
    }
    return out;
  }

  /** 把一条事件累加进「技能」或「用户画像/个人笔记」的轨迹 */
  _touchGrowthAgg(e) {
    const isSkill = e.kind === 'skill';
    const name = isSkill ? (e.name || '未命名技能') : (e.target || '个人笔记');
    const map = isSkill ? this._skillAgg : this._profileAgg;
    let a = map.get(name);
    if (!a) {
      a = {
        name, kind: isSkill ? 'skill' : 'memory',
        events: 0, firstAt: 0, lastAt: 0, running: 0, done: 0, error: 0,
        actions: {}, daily: new Map(), files: [], sessions: new Set(),
      };
      map.set(name, a);
    }
    a.events++;
    if (!a.firstAt || (e.at || 0) < a.firstAt) a.firstAt = e.at || 0;
    if ((e.at || 0) > a.lastAt) a.lastAt = e.at || 0;
    const action = e.action || 'update';
    a.actions[action] = (a.actions[action] || 0) + 1;
    const day = this._dayKey(e.at);
    a.daily.set(day, (a.daily.get(day) || 0) + 1);
    if (e.status === 'running') a.running++;
    else if (e.status === 'error') a.error++;
    else a.done++;
    if (e.file && !a.files.includes(e.file)) {
      a.files.push(e.file);
      if (a.files.length > 3) a.files.shift();
    }
    if (e.sessionId) a.sessions.add(e.sessionId);
    if (isSkill && e.name) this._growthSkills.add(e.name);
  }

  _growthAggSnapshot() {
    const days = this._growthDayList();
    const pack = (a) => ({
      name: a.name,
      kind: a.kind,
      events: a.events,
      firstAt: a.firstAt,
      lastAt: a.lastAt,
      running: a.running,
      done: a.done,
      error: a.error,
      sessions: a.sessions.size,
      files: a.files.slice(),
      actions: Object.keys(a.actions)
        .sort((x, y) => a.actions[y] - a.actions[x])
        .map((action) => ({ action, label: growthLabel(a.kind, action), count: a.actions[action] })),
      daily: days.map((d) => a.daily.get(d) || 0),
    });
    const skills = [...this._skillAgg.values()].map(pack)
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0) || b.events - a.events);
    const profiles = ['用户画像', '个人笔记'].map((name) => {
      const a = this._profileAgg.get(name);
      const p = a ? pack(a) : {
        name, kind: 'memory', events: 0, firstAt: 0, lastAt: 0, running: 0, done: 0, error: 0,
        sessions: 0, files: [], actions: [], daily: days.map(() => 0),
      };
      if (name === '用户画像') {
        p.entries = this.growthMeta.memoryUserEntries || 0;
        p.chars = this.growthMeta.memoryUserChars || 0;
      } else {
        p.entries = this.growthMeta.memoryNoteEntries || 0;
        p.chars = this.growthMeta.memoryNoteChars || 0;
      }
      return p;
    });
    return { days, skills, profiles };
  }

  /** 从一条 assistant 消息里的 memory / skill_manage 调用生成事件 */
  _recordGrowth(s, m, ts, callId, name, input, taskKey, opts = {}) {
    const task = taskKey ? this.tasks.get(taskKey) : null;
    const done = task && ['success', 'error', 'cancelled', 'blocked'].includes(task.status);
    const status = done ? (task.status === 'success' ? 'success' : 'error') : (opts.backfill ? 'done' : 'running');
    const events = growthEventsFor(callId, name, input, {
      messageId: m.id,
      at: ts || now(),
      sessionId: s.id,
      sessionTitle: s.title || '',
      status,
      taskKey,
    });
    for (const e of events) {
      this._addGrowth(e, { quiet: !!opts.backfill });
    }
    return events.length;
  }

  _markGrowth(taskKey, status) {
    const arr = this.growthTask.get(taskKey);
    if (!arr) return;
    const st = status === 'success' ? 'success' : 'error';
    for (const e of arr) {
      if (e.status !== 'running') continue;
      e.status = st;
      const a = e.kind === 'skill'
        ? this._skillAgg.get(e.name || '未命名技能')
        : this._profileAgg.get(e.target || '个人笔记');
      if (a) {
        a.running = Math.max(0, a.running - 1);
        if (st === 'success') a.done++;
        else a.error++;
      }
      this.emit('delta', {
        type: 'growth',
        event: this.slimGrowth(e),
        stats: this.growthStats,
        daily: this.growthDaily,
        agg: this._growthAggSnapshot(),
      });
    }
  }

  _dayKey(ms) {
    const d = new Date(ms || 0);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  _composeGrowthDaily() {
    const act = new Map((this._activityDaily || []).map((r) => [r.d, Number(r.n) || 0]));
    const grow = new Map();
    for (const e of this.growth) {
      const k = this._dayKey(e.at);
      grow.set(k, (grow.get(k) || 0) + 1);
    }
    const out = [];
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    for (let i = 29; i >= 0; i--) {
      const x = new Date(d);
      x.setDate(d.getDate() - i);
      const k = this._dayKey(x.getTime());
      out.push({ d: k, tools: act.get(k) || 0, grow: grow.get(k) || 0 });
    }
    this.growthDaily = out;
  }

  _scanGrowthMeta() {
    const out = { skills: 0, memoryChars: 0, memoryEntries: 0, memoryUserChars: 0 };
    const home = this.db.home;
    const walk = (dir, depth) => {
      if (depth > 4) return;
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        if (ent.name.startsWith('.')) continue;
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p, depth + 1);
        else if (ent.isFile() && ent.name === 'SKILL.md') out.skills++;
      }
    };
    walk(path.join(home, 'skills'), 0);
    const mem = (f) => {
      try {
        const t = fs.readFileSync(f, 'utf8');
        return { chars: t.length, entries: t.split('§').map((x) => x.trim()).filter(Boolean).length };
      } catch { return { chars: 0, entries: 0 }; }
    };
    const a = mem(path.join(home, 'memories', 'MEMORY.md'));
    const b = mem(path.join(home, 'memories', 'USER.md'));
    out.memoryChars = a.chars + b.chars;
    out.memoryEntries = a.entries + b.entries;
    out.memoryUserChars = b.chars;
    out.memoryUserEntries = b.entries;
    out.memoryNoteChars = a.chars;
    out.memoryNoteEntries = a.entries;
    return out;
  }

  _recalcGrowth() {
    const st = { events: 0, memory: 0, skill: 0, skills: 0, user: 0, lastAt: 0 };
    this._skillAgg.clear();
    this._profileAgg.clear();
    this._growthSkills.clear();
    for (const e of this.growth) {
      st.events++;
      if (e.kind === 'memory') st.memory++;
      else st.skill++;
      if ((e.at || 0) > st.lastAt) st.lastAt = e.at;
      this._touchGrowthAgg(e);
    }
    st.skills = this._skillAgg.size;
    st.user = (this._profileAgg.get('用户画像') || {}).events || 0;
    this.growthStats = st;
    try { this.growthTotals = this.db.totals() || {}; } catch { this.growthTotals = {}; }
    const first = Number(this.growthTotals.firstAt);
    if (Number.isFinite(first) && first > 0) {
      this.growthTotals.firstAt = secToMs(first);
      this.growthTotals.daysActive = Math.max(1, Math.ceil((Date.now() - this.growthTotals.firstAt) / 86400000));
    } else {
      this.growthTotals.firstAt = 0;
      this.growthTotals.daysActive = 0;
    }
    this.growthMeta = this._scanGrowthMeta();
    try {
      this._activityDaily = this.db.dailyActivity(Math.floor((Date.now() - 30 * 86400000) / 1000));
    } catch { this._activityDaily = []; }
    this._composeGrowthDaily();
  }

  slimGrowth(e) {
    return {
      id: e.id, at: e.at, kind: e.kind, action: e.action, actionText: e.actionText,
      name: e.name, target: e.target, file: e.file, title: e.title,
      text: clip(e.text || '', 400), status: e.status,
      sessionId: e.sessionId, sessionTitle: e.sessionTitle,
    };
  }

  _growthSnapshot() {
    const agg = this._growthAggSnapshot();
    return {
      loaded: this.growthLoaded,
      events: this.growth.slice(-700).map((e) => this.slimGrowth(e)),
      stats: { ...this.growthStats },
      daily: this.growthDaily,
      totals: { ...this.growthTotals },
      meta: { ...this.growthMeta },
      days: agg.days,
      skills: agg.skills,
      profiles: agg.profiles,
    };
  }

  _restore() {
    const o = this.persist.load();
    if (!o) return false;
    for (const s of o.sessions) {
      if (!s || !s.id) continue;
      // oneshot 是 Hermes 自己的内部自检会话（例如“1+1?”），不当作对话框恢复
      if (s.source === 'oneshot' || s.source === 'subagent') continue;
      // 按需临时打开的历史对话不恢复（重启后重新按需加载即可）
      if (s.loadedOnDemand) continue;
      s.live = '';
      if (!Array.isArray(s.turns)) s.turns = [];
      this.sessions.set(s.id, s);
    }
    const seen = new Set();
    const order = [];
    for (const t of o.tasks) {
      if (!t || !t.key || seen.has(t.key)) continue;
      if (!this.sessions.has(t.sessionId)) continue;
      seen.add(t.key);
      t.images = Array.isArray(t.images) ? t.images : [];
      if (!t.callId) t.callId = String(t.key).split('@')[0];
      this.tasks.set(t.key, t);
      order.push(t.key);
      if (t.backgroundId) this.bgIndex.set(t.backgroundId, t.key);
      if (t.agentLinked) this.agentIndex.set(t.agentLinked, t.key);
    }
    this.order = order;
    this.feed = Array.isArray(o.feed) ? o.feed.slice(-400) : [];
    this.dismissed = new Set(o.dismissed || []);
    if (o.activeSessionId && this.sessions.has(o.activeSessionId)) {
      this.activeSessionId = o.activeSessionId;
      this.activeAt = Date.now();
    }
    for (const s of this.sessions.values()) this._dedupeTurns(s);
    for (const s of this.sessions.values()) this.recount(s);
    return true;
  }

  /** 重启后：存档里还在跑的任务，拿数据库里的真实结果对账 */
  _reconcileRestored() {
    const dbOk = this.db.ok;
    for (const t of [...this.tasks.values()]) {
      if (t.status !== 'running') continue;
      const s0 = this.sessions.get(t.sessionId);
      const oldTurn = s0 && (s0.turns || []).find((x) => x.id === t.turnId);
      if (t.background || t.kind === 'background') {
        if (dbOk && !this._backgroundAlive(t)) {
          this._finish(t, 'cancelled', { error: '看板重启后这个后台进程已经不在运行' });
        }
        continue;
      }
      // 存档里这一轮已经结束，却还留着未结算的任务：不要再让它亮着
      if (oldTurn && (oldTurn.endedAt || oldTurn.status !== 'running')) {
        this._finish(t, 'cancelled', { error: '回合已结束，但任务没有留下结果' });
        continue;
      }
      if (dbOk) {
        const callId = t.callId || String(t.key).split('@')[0];
        const row = this.db.toolResult(callId, t.sessionId);
        if (row) {
          this._applyToolRow(t, row, { quiet: true });
          continue;
        }
      }
      // 服务重启时还没结算的前台任务：事件不会再补发；数据库也查不到结果时
      // 不能继续显示“运行中”，否则对话结束后看板会一直亮着活动。
      this._finish(t, 'cancelled', { error: '看板服务重启，未收到任务完成通知' });
    }
  }

  /**
   * 定期对账：清掉没有会话/回合已结束却还挂在运行中的任务，
   * 并补查数据库里已经写出的工具结果，避免对话结束后看板一直显示活动。
   */
  _sweepGhostTasks() {
    const t = now();
    if (t - (this._lastGhostSweep || 0) < 2500) return;
    this._lastGhostSweep = t;
    const stale = Math.max(120000, this.cfg.staleBusyMs || 300000);
    const quietMax = Math.max(stale * 2, 10 * 60000);
    for (const task of [...this.tasks.values()]) {
      if (task.status !== 'running') continue;
      if (task.background || task.kind === 'background') continue;
      const s = this.sessions.get(task.sessionId);
      const turn = s && Array.isArray(s.turns) ? s.turns.find((x) => x.id === task.turnId) : null;
      if (!s || !turn || turn.endedAt || turn.status !== 'running') {
        this._finish(task, 'cancelled', { error: '对话回合已结束，任务没有留下结果' });
        continue;
      }
      if (this.db.ok) {
        const callId = task.callId || String(task.key).split('@')[0];
        let row = null;
        try { row = this.db.toolResult(callId, task.sessionId); } catch { row = null; }
        if (row) { this._applyToolRow(task, row, { quiet: true }); continue; }
      }
      const quietFrom = Math.max(s.lastActivityAt || 0, task.startedAt || 0, task.lastOutputAt || 0);
      if (t - quietFrom > quietMax) {
        this._finish(task, 'cancelled', { error: '长时间没有收到任务结果，已自动停止' });
        if (!turn.endedAt) {
          turn.endedAt = s.lastActivityAt || t;
          turn.status = 'done';
          turn.autoEnded = true;
        }
      }
    }
  }

  /* ---------------- 轮询 ---------------- */

  close() {
    clearInterval(this._tick);
    if (this.persist) this.saveNow();
  }

  poll() {
    if (this._busy) return;
    this._busy = true;
    try {
      const dbWasDown = !this.db.ok;
      if (dbWasDown) this.db.open();
      if (this.db.ok) {
        // 只有数据库之前不可用、刚刚重新打开时才跳到当前末尾；正常轮询必须保留游标，
        // 否则会跳过每次轮询之间新写入的消息，导致对话在工作但看板一直显示空闲。
        if (dbWasDown) this.cursor = Math.max(this.cursor, this.db.maxMessageId());
        this._syncSessions();
        if (now() - (this._lastSubScan || 0) > 15000) {
          this._lastSubScan = now();
          this._indexSubagents();
        }
        this._drainMessages();
        if (now() - (this._lastTailAt || 0) > 6000) {
          this._lastTailAt = now();
          this._reconcileTails();
        }
      }
      this._updateBusy();
      this._scanProcesses();
      this._sweep();
      this._sweepGhostTasks();
    } catch (err) {
      this._feed({ level: 'error', text: '看板读取 Hermes 数据出错: ' + (err && err.message ? err.message : err) });
    } finally {
      this._busy = false;
    }
  }

  /**
   * 兜底补回被并发写入跳过的消息。
   * 看板按全局 id 游标拉新消息；Hermes 多会话并发时偶尔会把一条最终回复
   * 提交在比当前游标更小的 id 上，按 id > cursor 永远读不到，结果那一轮
   * 一直显示运行中，也没有收工卡和交付文件卡。这里定期按会话检查
   * _lastMsg.id 之后是否还有未处理的工具结果或最终回复，只补这两类安全的行。
   */
  _reconcileTails() {
    if (!this.db.ok) return;
    for (const s of [...this.sessions.values()]) {
      const last = s._lastMsg;
      if (!last || !last.id) continue;
      const lastId = Number(last.id) || 0;
      let rows = [];
      try { rows = this.db.messagesForSessionAfter(s.id, lastId, 50); } catch { continue; }
      if (!rows || !rows.length) continue;
      const cur = s.turns && s.turns.length ? s.turns[s.turns.length - 1] : null;
      for (const m of rows) {
        const ts = secToMs(m.timestamp) || now();
        let applied = false;
        if (m.role === 'tool') {
          if (cur && ts >= (cur.startedAt || 0) - 1000) {
            this._onToolMessage(m, s, ts, { backfill: false, tail: true });
            applied = true;
          }
        } else if (m.role === 'assistant') {
          const kind = m.display_kind || '';
          if (kind !== 'failed_turn' && kind !== 'hidden') {
            let hasCalls = false;
            try {
              const raw = typeof m.tool_calls === 'string' ? JSON.parse(m.tool_calls) : m.tool_calls;
              hasCalls = Array.isArray(raw) && raw.length > 0;
            } catch { hasCalls = false; }
            const content = typeof m.content === 'string' ? m.content : '';
            if (!hasCalls && content.trim() && cur && ts >= (cur.startedAt || 0) - 1000) {
              this._onAssistantMessage(m, s, ts, { backfill: false, tail: true });
              cur._finalId = Number(m.id);
              applied = true;
              this.emit('delta', { type: 'session', session: this.slimSession(s) });
            }
          }
        }
        if (applied) {
          s._lastMsg = { role: m.role, id: Number(m.id), at: ts, kind: m.display_kind || '', hasCalls: false };
          s.lastActivityAt = Math.max(s.lastActivityAt || 0, ts);
        }
      }
    }
  }

  _windowStartSec() {
    const hours = Number(this.cfg.sessionWindowHours || 24);
    return Math.floor((Date.now() - hours * 3600000) / 1000);
  }

  _dialogLimit() {
    return Math.max(1, Number(this.cfg.maxSessions || 10));
  }

  /**
   * 刷新「全部对话」目录。左栏出于版面只放最近 10 个，但手机端「对话列表」
   * 和桌面端查看全部对话要能看到 Hermes 里真实存在的每一个对话框。
   * 预览文字按会话缓存，目录本身每次只查一次 sessions（很快）。
   */
  refreshDialogCatalog(force = false) {
    const t = now();
    const maxDialogs = Math.max(200, Number(this.cfg.maxDialogs || 500));
    if (!force && t - (this._dialogCatalogAt || 0) < 2000 && this._dialogCatalogRows.length) return;
    this._dialogCatalogAt = t;
    let rows = [];
    try { rows = this.db.recentDialogs(maxDialogs); } catch { rows = []; }
    const out = [];
    for (const r of rows) {
      if (!r || !r.id || this.dismissed.has(r.id)) continue;
      let preview = this._dialogPreviews.get(r.id);
      if (preview == null) {
        preview = '';
        try {
          const ums = this.db.recentUserContents ? this.db.recentUserContents(r.id, 8) : [];
          for (const u of ums) {
            if (u && isRealUserRow(u)) { preview = oneLine(u.content, 240); break; }
          }
        } catch { preview = ''; }
        this._dialogPreviews.set(r.id, preview);
      }
      const title = String(r.display_name || r.title || '').trim()
        || baseName(String(r.cwd || '')) || '未命名对话';
      let branchedFrom = '';
      try {
        const mc = r.model_config ? JSON.parse(r.model_config) : null;
        if (mc && typeof mc === 'object' && mc._branched_from) branchedFrom = String(mc._branched_from);
      } catch { /* model_config 可能为空或不是 JSON */ }
      out.push({
        id: r.id,
        shortId: shortId(r.id),
        title,
        project: baseName(String(r.cwd || '')),
        cwd: r.cwd || '',
        model: r.model || '',
        source: r.source || '',
        pinned: !!r.pinned,
        parentSessionId: r.parent_session_id || '',
        branchedFrom,
        endedAt: secToMs(r.ended_at) || 0,
        status: r.ended_at ? 'ended' : 'idle',
        startedAt: secToMs(r.started_at) || secToMs(r.last_activity_at) || 0,
        lastActivityAt: secToMs(r.last_activity_at) || secToMs(r.started_at) || 0,
        messageCount: Number(r.message_count) || 0,
        preview,
      });
    }
    this._dialogCatalogRows = out;
  }

  /** 全部对话框的当前摘要（已加载的会话带实时状态、最近工作与提问） */
  dialogCatalog() {
    this.refreshDialogCatalog(false);
    return (this._dialogCatalogRows || []).map((r) => {
      const s = this.sessions.get(r.id);
      return {
        id: r.id,
        shortId: r.shortId,
        title: (s && s.title) || r.title,
        project: (s && s.project) || r.project,
        model: (s && s.model) || r.model,
        status: s ? s.status : r.status,
        live: s ? s.live : '',
        turnStatus: s ? s.turnStatus : 'idle',
        startedAt: r.startedAt,
        lastActivityAt: s && s.lastActivityAt ? Math.max(s.lastActivityAt, r.lastActivityAt) : r.lastActivityAt,
        prompt: (s && s.prompt) ? s.prompt : r.preview,
        lastWork: s && s.lastWork ? { at: s.lastWork.at, kind: s.lastWork.kind, text: clip(s.lastWork.text || '', 400) } : null,
        messageCount: (s && s.messageCount) || r.messageCount,
        cwd: r.cwd,
        source: r.source || '',
        pinned: !!r.pinned,
        parentSessionId: r.parentSessionId || '',
        branchedFrom: r.branchedFrom || '',
        endedAt: r.endedAt || 0,
        dialogKey: 's:' + r.id,
      };
    });
  }

  /** 左侧边栏用的「项目 + 全部对话」目录（项目名来自 Hermes projects.db，按目录归属） */
  sidebarData() {
    const dialogs = this.dialogCatalog();
    let raw = { projects: [], folders: [] };
    try { raw = this.db.projectRows ? this.db.projectRows() : raw; } catch { raw = { projects: [], folders: [] }; }
    const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase();
    const byId = new Map();
    for (const p of (raw && raw.projects) || []) {
      if (!p || Number(p.archived)) continue;
      const id = String(p.id || '');
      if (!id) continue;
      byId.set(id, {
        id, name: String(p.name || p.slug || id), path: String(p.primary_path || ''),
        folders: [], kind: 'project', count: 0, lastActivityAt: 0,
      });
    }
    for (const f of (raw && raw.folders) || []) {
      const p = byId.get(String((f && f.project_id) || ''));
      if (!p) continue;
      const fp = String((f && f.path) || '');
      if (!fp) continue;
      if (!p.folders.some((x) => x.path === fp)) p.folders.push({ path: fp, label: String(f.label || ''), isPrimary: !!f.is_primary });
      if (!p.path && f.is_primary) p.path = fp;
    }
    for (const p of byId.values()) {
      if (p.path && !p.folders.some((f) => norm(f.path) === norm(p.path))) {
        p.folders.unshift({ path: p.path, label: '主目录', isPrimary: true });
      }
      if (!p.path && p.folders.length) p.path = p.folders[0].path;
    }
    const matchProject = (cwd) => {
      const c = norm(cwd);
      if (!c) return null;
      let best = null, bestLen = -1;
      for (const p of byId.values()) {
        for (const f of p.folders) {
          const fp = norm(f.path);
          if (!fp) continue;
          if (c === fp || c.startsWith(fp + '\\')) {
            if (fp.length > bestLen) { best = p; bestLen = fp.length; }
          }
        }
      }
      return best;
    };
    const fallback = new Map();
    for (const d of dialogs) {
      let p = matchProject(d.cwd);
      if (!p) {
        const c = norm(d.cwd) || '(none)';
        p = fallback.get(c);
        if (!p) {
          p = {
            id: 'cwd:' + c, name: baseName(String(d.cwd || '')) || '未指定项目', path: String(d.cwd || ''),
            folders: [], kind: 'cwd', count: 0, lastActivityAt: 0,
          };
          fallback.set(c, p);
          byId.set(p.id, p);
        }
      }
      d.projectId = p.id;
      p.count++;
      p.lastActivityAt = Math.max(p.lastActivityAt || 0, d.lastActivityAt || 0);
    }
    const projects = [...byId.values()].map((p) => ({
      id: p.id, name: p.name, path: p.path, kind: p.kind,
      folders: p.folders.map((f) => ({ path: f.path, label: f.label || '', isPrimary: !!f.isPrimary })),
      count: p.count, lastActivityAt: p.lastActivityAt || 0,
    }));
    projects.sort((a, b) => {
      if (!!a.count !== !!b.count) return a.count ? -1 : 1;
      if (!a.count) return String(a.name).localeCompare(String(b.name), 'zh-CN');
      return (b.lastActivityAt - a.lastActivityAt) || String(a.name).localeCompare(String(b.name), 'zh-CN');
    });
    return { dialogs, projects };
  }

  /** 按需补一段历史轮次（只读 SQLite，同步完成；不会抢走“当前对话”） */
  ensureDialog(sessionId, { keepMs = 30 * 60 * 1000 } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid || !this.db.ok) return null;
    const t = now();
    let s = this.sessions.get(sid);
    if (s) {
      s.keepUntil = t + keepMs;
      return s;
    }
    let row = null;
    try { row = this.db.dialogRow ? this.db.dialogRow(sid) : null; } catch { row = null; }
    if (!row) return null;
    try {
      const prevActive = this.activeSessionId;
      const prevAt = this.activeAt;
      s = this._upsertSessionRow(row);
      s.loadedOnDemand = true;
      s.keepUntil = t + keepMs;
      let msgs = [];
      try { msgs = this.db.recentMessagesOf(sid, Number(this.cfg.backfillMessagesPerSession || 800)); } catch { msgs = []; }
      const keepTurns = Math.max(2, Number(this.cfg.backfillTurns || 3));
      const userIdx = [];
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i].role === 'user' && isRealUserRow(msgs[i])) userIdx.push(i);
      }
      if (userIdx.length > keepTurns) msgs = msgs.slice(userIdx[userIdx.length - keepTurns]);
      msgs.sort((a, b) => (Number(a.timestamp) - Number(b.timestamp)) || (Number(a.id) - Number(b.id)));
      const prevSuppress = this._suppressFocus;
      this._suppressFocus = true;
      try {
        for (const m of msgs) this._ingestRow(m, { backfill: true });
      } finally { this._suppressFocus = prevSuppress; }
      this._refreshSessionState(s);
      this._dedupeTurns(s);
      if (s.rowEnded) {
        s.status = 'ended';
        s.live = 'idle';
        s.turnStatus = 'idle';
        const lastTurn = s.turns && s.turns.length ? s.turns[s.turns.length - 1] : null;
        if (lastTurn && !lastTurn.endedAt) {
          lastTurn.endedAt = s.rowEndedAt || lastTurn.startedAt || now();
          lastTurn.status = 'done';
        }
        if (lastTurn) this._settleTurnTasks(lastTurn, 'cancelled', '会话已结束，但未收到任务结果');
      }
      // 按需加载不能抢走「当前对话」
      if (prevActive && this.sessions.has(prevActive)) { this.activeSessionId = prevActive; this.activeAt = prevAt || this.activeAt; }
      else { this.activeSessionId = prevActive || null; this.activeAt = prevAt || 0; }
      s.keepUntil = now() + keepMs;
      this.emit('delta', { type: 'session', session: this.slimSession(s) });
      this._trimOnDemand(sid);
      return s;
    } catch {
      return null;
    }
  }

  _trimOnDemand(keepSid = '') {
    const max = 12;
    const list = [...this.sessions.values()].filter((s) => s.loadedOnDemand && s.id !== keepSid);
    if (!list.length) return;
    const extra = list.length > max
      ? list.slice().sort((a, b) => (a.keepUntil || 0) - (b.keepUntil || 0)).slice(0, list.length - max)
      : [];
    const expired = list.filter((s) => (s.keepUntil || 0) <= now());
    const ids = [...new Set([...extra, ...expired].map((s) => s.id))]
      .filter((id) => !this.tasksOf(id).some((t) => t.status === 'running'));
    if (ids.length) this.removeSessions(ids, { remember: false });
  }

  _syncSessions() {
    this.refreshDialogCatalog(false);
    const rows = this.db.recentDialogs(this._dialogLimit());
    const seen = new Set();
    for (const r of rows) {
      seen.add(r.id);
      if (this.dismissed.has(r.id)) continue;
      this._upsertSessionRow(r);
    }
    // 只保留最近 N 个对话框：不再占榜的旧会话连同它的卡片一起移除，
    // 正在跑任务的会话除外（不能把活干到一半的卡片删掉）。
    // 用户从「全部对话」里按需打开的历史对话保留到 keepUntil 过期。
    const drop = [];
    for (const s of [...this.sessions.values()]) {
      if (seen.has(s.id)) continue;
      if (s.loadedOnDemand && (s.keepUntil || 0) > now()) continue;
      if (this.tasksOf(s.id).some((t) => t.status === 'running')) continue;
      drop.push(s.id);
    }
    if (drop.length) this.removeSessions(drop, { remember: false });
  }

  _upsertSessionRow(r) {
    const lastAt = secToMs(r.last_activity_at) || secToMs(r.started_at) || now();
    let s = this.sessions.get(r.id);
    const isNew = !s;
    if (!s) {
      s = this.session(r.id, {
        cwd: r.cwd || '',
        source: r.source || '',
        startedAt: secToMs(r.started_at) || lastAt,
        lastActivityAt: lastAt,
      });
    }
    let dirty = isNew;
    const title = String(r.display_name || r.title || '').trim();
    if (title && s.title !== title) { s.title = title; dirty = true; }
    if (r.cwd && s.cwd !== r.cwd) { s.cwd = r.cwd; s.project = baseName(r.cwd); dirty = true; }
    if (r.model && s.model !== r.model) { s.model = r.model; dirty = true; }
    if (r.source && s.source !== r.source) { s.source = r.source; dirty = true; }
    if (lastAt > (s.lastActivityAt || 0)) { s.lastActivityAt = lastAt; dirty = true; }
    const wasEnded = !!s.rowEnded;
    s.rowEnded = !!r.ended_at;
    s.rowEndedAt = secToMs(r.ended_at);
    if (!wasEnded && s.rowEnded) {
      s.live = 'idle';
      s.turnStatus = 'idle';
      for (const turn of s.turns) this._settleTurnTasks(turn, 'cancelled', '会话已结束，但未收到任务结果');
      dirty = true;
    }
    s.messageCount = Number(r.message_count) || 0;
    s.toolCallCount = Number(r.tool_call_count) || 0;
    if (dirty) this.emit('delta', { type: 'session', session: this.slimSession(s) });
    return s;
  }

  /** 把新消息按 id 顺序灌进模型 */
  _drainMessages() {
    let guard = 0;
    while (guard++ < 20) {
      const rows = this.db.messagesAfter(this.cursor, 800);
      if (!rows.length) return;
      for (const r of rows) {
        this.cursor = Math.max(this.cursor, Number(r.id));
        this._ingestRow(r, { backfill: false });
      }
      if (rows.length < 800) return;
    }
  }

  /** 启动时把窗口内每个会话的最近消息补一遍 */
  backfill() {
    if (!this.db.ok) {
      this._feed({ level: 'error', text: 'Hermes 数据库打不开：' + this.db.lastError });
      return;
    }
    // 先记下末尾：补历史期间新写进来的消息，留给随后的轮询去读（宁可重复处理，不可漏）
    const startCursor = this.db.maxMessageId();
    const rows = this.db.recentDialogs(this._dialogLimit());
    let nSessions = 0;
    let nMsgs = 0;
    this._indexSubagents();
    for (const r of rows) {
      if (this.dismissed.has(r.id)) continue;
      const s = this._upsertSessionRow(r);
      // 取足够多的消息，再裁到「最近 N 轮」（一轮 = 一条真实用户输入 + 之后的工具调用）
      let msgs = this.db.recentMessagesOf(r.id, Number(this.cfg.backfillMessagesPerSession || 800));
      const keepTurns = Math.max(1, Number(this.cfg.backfillTurns || 3));
      const userIdx = [];
      for (let i = 0; i < msgs.length; i++) {
        if (msgs[i].role === 'user' && isRealUserRow(msgs[i])) userIdx.push(i);
      }
      if (userIdx.length > keepTurns) msgs = msgs.slice(userIdx[userIdx.length - keepTurns]);
      // 按时间排：数据库里补写/重放的历史行，id 顺序不一定等于时间顺序
      msgs.sort((a, b) => (Number(a.timestamp) - Number(b.timestamp)) || (Number(a.id) - Number(b.id)));
      for (const m of msgs) {
        this._ingestRow(m, { backfill: true });
        nMsgs++;
      }
      this._refreshSessionState(s);
      this._dedupeTurns(s);
      nSessions++;
    }
    this.cursor = Math.max(this.cursor, startCursor);
    // 父会话已经建好，再索引一次子代理，启动后第一屏就能切换查看
    this._indexSubagents();
    // 「当前会话」= 最近一条真实用户输入所在的会话，而不是回放顺序里的最后一个
    let best = null;
    let bestAt = 0;
    for (const s of this.sessions.values()) {
      const at = s._lastUserAt || 0;
      if (at > bestAt) { bestAt = at; best = s; }
    }
    if (best) this.focus(best, true);
    if (nSessions) {
      this._feed({ level: 'info', text: `↺ 已读取 Hermes 会话记录：${nSessions} 个会话 / ${nMsgs} 条消息` });
    }
  }

  /** 补完历史后把会话的忙闲/句柄状态定下来（等下一轮 poll 也会算，这里先给个初值） */
  _refreshSessionState(s) {
    if (!s || !s._lastMsg) return;
    const last = s._lastMsg;
    s.turnStatus = last.role === 'assistant' && !last.hasCalls ? 'idle' : 'working';
    this.recount(s);
    this.emit('delta', { type: 'session', session: this.slimSession(s) });
  }

  /**
   * 合并重复轮次：同一条用户输入在库里出现两行时，两行会各开一轮。
   * 按「输入内容 + 秒级时间」归并，任务跟着挪到保留的那一轮。
   */
  _dedupeTurns(s) {
    if (!s || !Array.isArray(s.turns) || s.turns.length < 2) return 0;
    const keep = [];
    const remap = new Map();
    for (const tn of s.turns) {
      const sig = turnSignature(tn.prompt, tn.startedAt);
      const prev = keep.find((x) => turnSignature(x.prompt, x.startedAt) === sig);
      if (!prev) { keep.push(tn); continue; }
      const ends = [prev.endedAt, tn.endedAt].filter((x) => x);
      if (ends.length) {
        prev.endedAt = Math.max(...ends);
        prev.status = prev.status === 'error' || tn.status === 'error' ? 'error' : 'done';
      }
      if (!prev.answer && tn.answer) prev.answer = tn.answer;
      if (Array.isArray(tn.notes) && tn.notes.length) {
        if (!Array.isArray(prev.notes)) prev.notes = [];
        for (const n of tn.notes) if (!prev.notes.some((x) => x.id === n.id)) prev.notes.push(n);
        prev.notes.sort((a, b) => (a.at || 0) - (b.at || 0));
        if (prev.notes.length > 16) prev.notes = prev.notes.slice(-16);
      }
      if (Array.isArray(tn.images) && tn.images.length) {
        if (!Array.isArray(prev.images)) prev.images = [];
        for (const im of tn.images) {
          if (!prev.images.some((x) => x.tag === im.tag)) prev.images.push(im);
        }
        prev.images.forEach((im, i) => { im.i = i; });
        if (prev.images.length > MAX_IMAGES_PER_TASK) prev.images.length = MAX_IMAGES_PER_TASK;
      }
      remap.set(tn.id, prev.id);
    }
    if (!remap.size) return 0;
    for (const t of this.tasks.values()) {
      if (remap.has(t.turnId)) t.turnId = remap.get(t.turnId);
    }
    if (remap.has(s.currentTurnId)) s.currentTurnId = remap.get(s.currentTurnId);
    s.turns = keep;
    keep.forEach((tn, i) => { tn.seq = i + 1; });
    s.turnSeq = keep.length;
    return remap.size;
  }

  /* ---------------- 消息分发 ---------------- */

  _ingestRow(m, opts) {
    const sid = m.session_id;
    const ts = secToMs(m.timestamp);
    if (this.dismissed.has(sid)) {
      if (opts.backfill) return;      // 用户删掉的记录，回放历史时不要长回来
      this.dismissed.delete(sid);     // 又有新动静 → 重新显示
    }
    let s = this.sessions.get(sid);
    if (!s) {
      // 子代理会话不占左侧一行，只把动静挂到父会话的 delegate 卡片上
      if (!this._childParent) this._childParent = new Map();
      if (!this._childParent.has(sid)) {
        const p = this.db.parentOf(sid);
        if (p) this._childParent.set(sid, p);
      }
      if (this._isChildSession(sid)) { this._ingestChildRow(sid, m, opts); return; }
      return; // 窗口外 / 一次性任务，不关心
    }
    if (m.role === 'user') this._onUserMessage(m, s, ts, opts);
    else if (m.role === 'assistant') this._onAssistantMessage(m, s, ts, opts);
    else if (m.role === 'tool') this._onToolMessage(m, s, ts, opts);
    const hasCalls = m.role === 'assistant' && !!String(m.tool_calls || '').replace(/[\[\]\s]/g, '');
    // 数据库里偶尔会重放带旧时间戳的历史行；「最新一条」只能往前走
    if (!s._lastMsg || ts >= (s._lastMsg.at || 0)) {
      s._lastMsg = { role: m.role, id: Number(m.id), at: ts, kind: m.display_kind || '', hasCalls };
    }
    s.lastActivityAt = Math.max(s.lastActivityAt || 0, ts);
  }

  _isChildSession(sid) {
    return this._childParent && this._childParent.has(sid);
  }

  /** 子代理会话索引：child session id -> 父会话 id；同时维护可切换的实时状态 */
  _indexSubagents() {
    const rows = this.db.recentSubagents(this._windowStartSec(), 400);
    const map = this._childParent || (this._childParent = new Map());
    map.clear();
    const next = new Map();
    const t0 = Date.now();
    for (const r of rows) {
      if (!r.parent_session_id) continue;
      map.set(r.id, r.parent_session_id);
      const parent = this.sessions.get(r.parent_session_id);
      const lastAt = secToMs(r.last_activity_at) || secToMs(r.started_at) || 0;
      if (!parent) continue;
      const endedAt = secToMs(r.ended_at);
      // 结束的子代理只留一小时；还在跑的即使一时没有新消息也要留着
      if (endedAt && t0 - lastAt > 60 * 60 * 1000) continue;
      if (!endedAt && t0 - lastAt > 2 * 60 * 60 * 1000) continue;
      if (next.size >= 16) continue;
      let goal = '';
      if (r.display_name) goal = String(r.display_name).trim();
      if (!goal) {
        const first = this.db.firstUserMessage(r.id);
        goal = subagentGoal(r.title, first && first.content);
      }
      const item = {
        id: r.id,
        parentId: r.parent_session_id,
        parentTitle: parent.title || parent.prompt || shortId(r.parent_session_id),
        title: String(r.title || '').trim(),
        goal,
        model: r.model || parent.model || '',
        startedAt: secToMs(r.started_at) || lastAt,
        endedAt: endedAt || 0,
        lastAt,
        note: '',
        noteAt: 0,
        tool: '',
        toolAt: 0,
        tools: 0,
        status: 'running',
      };
      // 新启动或重连后：把最近几条消息补进来，首屏就能看到它在做什么
      if (!endedAt || t0 - lastAt < 10 * 60 * 1000) {
        const msgs = this.db.recentMessagesOf(r.id, 8);
        for (const m of msgs) this._absorbSubagentRow(item, m);
      }
      item.status = this._subStatus(item);
      next.set(r.id, item);
    }
    // 刚收到实时消息、但数据库行还没进 recentSubagents 的，先保留 5 分钟
    for (const [id, item] of this.subagents) {
      if (next.has(id)) continue;
      if (t0 - (item.lastAt || 0) < 5 * 60 * 1000) next.set(id, item);
    }
    this.subagents = next;
    this._emitSubagents();
  }

  _subStatus(item) {
    if (item.endedAt) return 'done';
    const ago = Date.now() - (item.lastAt || 0);
    if (ago < 120000) return 'running';
    if (ago < 30 * 60000) return 'stale';
    return 'lost';
  }

  _absorbSubagentRow(item, m) {
    if (!item || !m) return;
    const ts = secToMs(m.timestamp) || 0;
    if (ts > (item.lastAt || 0)) item.lastAt = ts;
    if (m.role === 'user') {
      if (!item.goal || item.goal === '子代理任务') {
        const g = subagentGoal(item.title, m.content);
        if (g) item.goal = g;
      }
      item.status = 'running';
      return;
    }
    if (m.role === 'tool') {
      const t = String(m.tool_name || '').trim();
      if (t) { item.tool = t; item.toolAt = ts; }
      return;
    }
    if (m.role !== 'assistant') return;
    const text = String(m.reasoning_content || m.reasoning || m.content || '').trim();
    if (text) {
      item.note = oneLine(text, 500);
      item.noteAt = ts;
    }
    let calls = [];
    try {
      const raw = typeof m.tool_calls === 'string' ? JSON.parse(m.tool_calls) : m.tool_calls;
      if (Array.isArray(raw)) calls = raw;
    } catch { /* 坏 JSON 当没有 */ }
    if (calls.length) {
      item.tools = (item.tools || 0) + calls.length;
      const last = calls[calls.length - 1];
      const fn = last && (last.function || last);
      item.tool = String((fn && fn.name) || last.name || item.tool || '');
      item.toolAt = ts;
    }
    item.status = 'running';
  }

  /** 实时消息到达时更新子代理（不依赖 delegate 卡片是否已建立） */
  _updateSubagentFromRow(sid, m, opts) {
    let item = this.subagents.get(sid);
    if (!item) {
      const parentId = this._childParent && this._childParent.get(sid);
      const parent = parentId && this.sessions.get(parentId);
      if (!parent) return;
      item = {
        id: sid, parentId, parentTitle: parent.title || parent.prompt || shortId(parentId),
        title: '', goal: '', model: parent.model || '',
        startedAt: secToMs(m.timestamp) || Date.now(), endedAt: 0,
        lastAt: secToMs(m.timestamp) || Date.now(),
        note: '', noteAt: 0, tool: '', toolAt: 0, tools: 0, status: 'running',
      };
      this.subagents.set(sid, item);
    }
    this._absorbSubagentRow(item, m);
    item.status = this._subStatus(item);
    if (!opts || !opts.backfill) this._emitSubagents();
  }

  _subSnapshot() {
    const t0 = Date.now();
    const out = [];
    for (const x of this.subagents.values()) {
      if (!x.parentId || !this.sessions.has(x.parentId)) continue;
      const status = this._subStatus(x);
      if (status === 'done' && t0 - (x.endedAt || x.lastAt || 0) > 30 * 60000) continue;
      if (status === 'lost' && t0 - (x.lastAt || 0) > 60 * 60000) continue;
      out.push({
        id: x.id, parentId: x.parentId, parentTitle: x.parentTitle,
        title: x.title, goal: x.goal || '子代理任务', model: x.model,
        startedAt: x.startedAt, endedAt: x.endedAt, lastAt: x.lastAt,
        note: clip(x.note || '', 500), noteAt: x.noteAt,
        tool: x.tool, toolAt: x.toolAt, tools: x.tools,
        status,
      });
    }
    out.sort((a, b) => {
      const rank = (s) => s === 'running' ? 0 : s === 'stale' ? 1 : s === 'lost' ? 2 : 3;
      return rank(a.status) - rank(b.status) || (a.startedAt || 0) - (b.startedAt || 0);
    });
    return out.slice(0, 12);
  }

  _emitSubagents() {
    const arr = this._subSnapshot();
    const sig = arr.map((x) => `${x.id}:${x.status}:${x.lastAt}:${(x.note || '').slice(0, 32)}:${x.tool}`).join('|');
    if (sig === this._subSig) return;
    const t = Date.now();
    if (this._subSig && t - (this._subEmitAt || 0) < 400) return;
    this._subSig = sig;
    this._subEmitAt = t;
    this.emit('delta', { type: 'subagents', subagents: arr });
  }

  _ingestChildRow(childSid, m, opts) {
    // 子代理自己的实时工作内容（给“同时多个子代理时切换显示”用）
    this._updateSubagentFromRow(childSid, m, opts);
    const parentSid = this._childParent.get(childSid);
    const parent = parentSid && this.sessions.get(parentSid);
    if (!parent) return;
    // 找到父会话里正在跑的 delegate_task 卡片（按开始时间取最近的）
    let card = null;
    const mapped = this.agentIndex.get(childSid);
    if (mapped) card = this.tasks.get(mapped);
    if (!card) {
      let best = 0;
      const childAt = secToMs(m.timestamp);
      for (const t of this.tasks.values()) {
        if (t.sessionId !== parentSid || t.kind !== 'agent' || t.tool !== 'delegate_task') continue;
        if (t.status !== 'running') continue;
        if ((t.startedAt || 0) > childAt + 5000) continue;
        if ((t.startedAt || 0) >= best) { best = t.startedAt || 0; card = t; }
      }
      if (card) {
        this.agentIndex.set(childSid, card.key);
        card.childCount = (card.childCount || 0) + 1;
        const first = this.db.firstUserMessage(childSid);
        if (first && first.content) card.lastChild = oneLine(first.content, 120);
        this.emit('delta', { type: 'task', task: this.slim(card) });
      }
    }
    if (!card) return;
    this.emit('delta', { type: 'task', task: this.slim(card) });
  }

  _onUserMessage(m, s, ts, opts) {
    const kind = m.display_kind || '';
    const text = typeof m.content === 'string' ? m.content : safeStringify(m.content);
    if (kind === 'process_complete') {
      this._applyProcessNotices(text, s, ts);
      this._feedOnce({ level: 'dim', sid: s.id, text: '◈ 后台进程完成通知' });
      return;
    }
    if (kind === 'async_delegation_complete') {
      this._feedOnce({ level: 'agent', sid: s.id, text: '◈ 子代理任务完成' });
      return;
    }
    if (kind === 'internal_notification') return;
    if (kind === 'steer') {
      this._feedOnce({ level: 'warn', sid: s.id, text: '⚡ 用户插入消息：' + oneLine(text, 120) });
      return;
    }
    if (kind && kind !== 'user') return;
    if (isSystemPrompt(text)) {
      this._feedOnce({ level: 'dim', sid: s.id, text: '◈ 系统消息：' + oneLine(text, 100) });
      return;
    }
    if (!text.trim()) return;   // 空输入（继续 / 占位行）不开新轮
    // 同一条输入偶尔会在库里写两行（id 不同、时间戳一模一样）——不能开两轮
    const sig = turnSignature(text, ts);
    const dup = s.turns.find((x) => turnSignature(x.prompt, x.startedAt) === sig);
    if (dup) {
      s.currentTurnId = dup.id;
      s.prompt = oneLine(text, 400);
      s.turnStartedAt = dup.startedAt;
      s._lastUserAt = Math.max(s._lastUserAt || 0, ts || 0);
      this._collectTurnImages(dup, text, s, false);
      return;
    }
    // 真实用户输入：开一轮
    this.focus(s, true);
    const turnId = `${s.id}#${m.id}`;
    const existing = s.turns.find((x) => x.id === turnId);
    if (!existing) {
      // 上一轮还没结束（被 Esc 打断时不会有结束消息），收尾
      const prev = s.turns[s.turns.length - 1];
      if (prev && !prev.endedAt) {
        prev.endedAt = Math.max(prev.startedAt, ts);
        prev.status = 'done';
        prev.autoEnded = true;
      }
      if (!opts.backfill) {
        for (const old of s.turns) {
          if (old.id !== turnId) this._settleTurnTasks(old, 'cancelled', '新的回合已开始，上一轮没有收到任务结果');
        }
      }
      s.turnSeq++;
      const turn = {
        id: turnId,
        seq: s.turnSeq,
        sessionId: s.id,
        prompt: multiLine(text, PROMPT_MAX),
        startedAt: ts || now(),
        endedAt: null,
        status: 'running',
        restored: !!opts.backfill,
        images: [],
        deliverables: [],
      };
      s.turns.push(turn);
      if (s.turns.length > 40) s.turns.splice(0, s.turns.length - 40);
      s.currentTurnId = turn.id;
    } else {
      s.currentTurnId = existing.id;
    }
    s.prompt = oneLine(text, 400);
    s.turnStartedAt = ts || now();
    s.turnStatus = 'thinking';
    s._lastUserAt = ts || now();
    const curTurn = s.turns.find((x) => x.id === s.currentTurnId);
    if (curTurn) this._collectTurnImages(curTurn, text, s, !opts.backfill);
    if (!opts.backfill) {
      this._feed({ level: 'prompt', sid: s.id, text: '▶ ' + oneLine(text, 200) });
      if (!existing) this.emit('delta', { type: 'turn', sessionId: s.id, turnId });
    }
  }

  /** 一轮里出现的图片（用户贴的、最终回复里的 MEDIA:）挂在轮次上，由收工卡展示 */
  _collectTurnImages(turn, text, s, live) {
    if (!turn || !text) return;
    if (!Array.isArray(turn.images)) turn.images = [];
    const before = turn.images.length;
    collectImages(turn, null, text, s.cwd || '');
    if (live && turn.images.length !== before) {
      this.emit('delta', { type: 'session', session: this.slimSession(s) });
    }
  }

  /** 最终回复里明确给出的文件（MEDIA、行内路径、链接）挂到收工卡，供一键打开文件或所在目录 */
  _collectTurnDeliverables(turn, text, s, live) {
    if (!turn || !text) return false;
    if (!Array.isArray(turn.deliverables)) turn.deliverables = [];
    const before = turn.deliverables.length;
    const beforeSig = turn.deliverables.map((d) => d.path + ':' + (d.v || 0)).join('|');
    collectDeliverables(turn, text, s.cwd || '');
    const changed = turn.deliverables.length !== before ||
      turn.deliverables.map((d) => d.path + ':' + (d.v || 0)).join('|') !== beforeSig;
    if (live && changed) {
      this.emit('delta', { type: 'session', session: this.slimSession(s) });
    }
    return changed;
  }

  /**
   * Agent 正在工作的内容：assistant 消息里的可见文字，或者（更常见）reasoning_content。
   * 以前只显示工具卡片，思考过程完全看不到；这里按消息 id 去重后挂在轮次上。
   */
  _addTurnNote(s, turn, m, ts, content, think) {
    if (!turn) return false;
    const visible = String(content || '').trim();
    const raw = visible || String(think || '').trim();
    if (!raw) return false;
    if (!Array.isArray(turn.notes)) turn.notes = [];
    const id = String(m && m.id != null ? m.id : '');
    if (id && turn.notes.some((n) => n.id === id)) return false;
    let text = raw;
    if (text.length > 1800) text = '…' + text.slice(-1800);
    const note = { id, at: ts || now(), kind: visible ? 'note' : 'think', text };
    turn.notes.push(note);
    if (turn.notes.length > 16) turn.notes.splice(0, turn.notes.length - 16);
    turn.lastNoteAt = note.at;
    s.lastWork = { at: note.at, kind: note.kind, text, turnId: turn.id, sessionId: s.id };
    return true;
  }

  /**
   * 轮次结束时，把这一轮里仍在跑、但已经没有结果的任务收尾。
   * Hermes 桌面端以回合结束为准；如果看板只等 ToolResult，重启/断线后
   * 这些卡会永远停在 RUNNING，左侧也一直显示有任务在跑。
   */
  _backgroundAlive(t) {
    if (!t || !t.backgroundId) return false;
    const list = this.db.processCheckpoints();
    return list.some((p) => String(p.session_id || '') === String(t.backgroundId));
  }

  _settleTurnTasks(turn, status = 'cancelled', error = '回合已结束，但未收到任务结果') {
    if (!turn) return 0;
    let n = 0;
    for (const t of this.tasks.values()) {
      if (t.status !== 'running' || t.turnId !== turn.id) continue;
      if (t.background && this._backgroundAlive(t)) continue;
      this._finish(t, status, { error });
      this.emit('delta', { type: 'task', task: this.slim(t) });
      n++;
    }
    if (n) {
      const s = this.sessions.get(turn.sessionId);
      if (s) {
        this.recount(s);
        this.emit('delta', { type: 'session', session: this.slimSession(s) });
      }
    }
    return n;
  }

  _onAssistantMessage(m, s, ts, opts) {
    const kind = m.display_kind || '';
    const content = typeof m.content === 'string' ? m.content : '';
    const think = String(m.reasoning_content || m.reasoning || '').trim();
    let calls = [];
    try {
      const rawCalls = typeof m.tool_calls === 'string' ? JSON.parse(m.tool_calls) : m.tool_calls;
      if (Array.isArray(rawCalls)) calls = rawCalls;
    } catch { /* 坏 JSON 当没有 */ }

    if (kind === 'failed_turn') {
      const cur = s.turns[s.turns.length - 1];
      if (cur && !cur.endedAt) {
        cur.endedAt = ts || now();
        cur.status = 'error';
        cur.answer = oneLine(content, 600);
        cur.answerFull = clip(content, 16000);
        this._collectTurnImages(cur, content, s, !opts.backfill);
        if (this._addTurnNote(s, cur, m, ts, content, think) && !opts.backfill) {
          this.emit('delta', { type: 'session', session: this.slimSession(s) });
        }
      }
      s.turnStatus = 'error';
      this._settleTurnTasks(cur, 'cancelled', '回合失败，未收到任务结果');
      if (!opts.backfill) this._feed({ level: 'error', sid: s.id, text: '✘ 回合失败：' + oneLine(content, 140) });
      return;
    }

    if (calls.length) {
      const cur = s.turns[s.turns.length - 1];
      let turnId = s.currentTurnId;
      let turnSeq = cur ? cur.seq : s.turnSeq;
      if (!cur) {
        // 没有用户消息就出现工具调用（历史被压缩/看板启动太晚）：补一个占位轮次
        const tid = `${s.id}#a${m.id}`;
        s.turnSeq++;
        s.turns.push({
          id: tid, seq: s.turnSeq, sessionId: s.id, prompt: '（这一轮的用户输入不在记录里）',
          startedAt: ts || now(), endedAt: null, status: 'running', restored: true, images: [], deliverables: [],
        });
        s.currentTurnId = tid;
        turnId = tid;
        turnSeq = s.turnSeq;
      } else if (cur.endedAt) {
        // 回合已经标了结束，又有新的工具调用 = 还在接着干（后台任务唤醒等）
        cur.endedAt = null;
        cur.status = 'running';
        cur.autoEnded = false;
        s.turnStatus = 'working';
      }
      const turn = s.turns[s.turns.length - 1];
      const noteAdded = this._addTurnNote(s, turn, m, ts, content, think);
      if (content.trim()) this._collectTurnImages(turn, content, s, !opts.backfill);
      if (noteAdded && !opts.backfill) this.emit('delta', { type: 'session', session: this.slimSession(s) });
      for (const c of calls) {
        const fn = c && (c.function || c);
        const name = (fn && fn.name) || c.name || '?';
        const baseKey = c.id || c.call_id || c.tool_call_id;
        if (!baseKey) continue;
        // 同一个 tool_call_id 可能出现在另一个会话（续聊/fork 复制），不能复用那个会话的卡
        let key = baseKey;
        let ex = this.tasks.get(key);
        if (ex && ex.sessionId !== s.id) {
          key = this.callKey(baseKey, s.id);
          ex = this.tasks.get(key);
        }
        let input = {};
        const argRaw = fn && fn.arguments != null ? fn.arguments : c.arguments;
        if (typeof argRaw === 'string') {
          try { input = JSON.parse(argRaw) || {}; } catch { input = { _raw: argRaw }; }
        } else if (argRaw && typeof argRaw === 'object') {
          input = argRaw;
        }
        if (name === 'memory' || name === 'skill_manage') {
          this._recordGrowth(s, m, ts, baseKey, name, input, key, opts);
        }
        if (ex) {
          ex.turnId = turnId;
          ex.turnSeq = turnSeq;
          continue;
        }
        const d = describeTool(name, input);
        const bg = !!(input && input.run_in_background) && name === 'terminal';
        const kindTask = name === 'delegate_task' ? 'agent' : bg ? 'background' : 'tool';
        const t = this.task(key, {
          callId: baseKey,
          sessionId: s.id,
          turnId,
          turnSeq,
          kind: kindTask,
          tool: name,
          title: d.title,
          sub: d.sub,
          plan: d.plan || null,
          weight: weightOf(name, input),
          status: 'running',
          startedAt: ts || now(),
          background: bg,
          cwd: s.cwd || '',
          commandText: name === 'terminal' ? String(input.command || '') : '',
          inputText: clip(safeStringify(input), 4000),
          edit: editStat(name, input),
          restored: !!opts.backfill,
        });
        this.stats.tools++;
        collectImages(t, input, '', s.cwd || '');
        if (!opts.backfill) this._feed({ level: 'run', sid: s.id, text: `⟳ ${name} · ${oneLine(d.title, 90)}` });
        this.emit('delta', { type: 'task', task: this.slim(t) });
      }
      s.turnStatus = 'working';
      this.recount(s);
      return;
    }

    // 没有工具调用的 assistant 消息 = 这一轮的最终回复（哪怕内容为空，这一轮也收尾了）
    if (kind === 'hidden') return;
    const cur = s.turns[s.turns.length - 1];
    let noteAdded = false;
    if (cur) {
      if (!cur.endedAt) {
        cur.endedAt = ts || now();
        cur.status = 'done';
        cur.autoEnded = false;
      }
      if (content.trim()) {
        cur.answer = oneLine(content, 600);
        cur.answerFull = clip(content, 16000);
        this._collectTurnImages(cur, content, s, !opts.backfill);
        this._collectTurnDeliverables(cur, content, s, !opts.backfill);
      }
      if (think) noteAdded = this._addTurnNote(s, cur, m, ts, '', think) || noteAdded;
      this._settleTurnTasks(cur, 'cancelled', '回合已结束，但未收到任务结果');
    }
    if (noteAdded && !opts.backfill) this.emit('delta', { type: 'session', session: this.slimSession(s) });
    if (content.trim()) {
      s.lastAnswer = oneLine(content, 300);
      s.lastAnswerFull = clip(content, 16000);
    }
    s.turnStatus = 'idle';
    if (!opts.backfill && content.trim()) this._feed({ level: 'ok', sid: s.id, text: '■ 回合结束' });
  }

  _onToolMessage(m, s, ts, opts) {
    const key = m.tool_call_id;
    const raw = parseContent(m.content);
    let t = key ? this.taskForCall(key, s.id) : null;

    // 数据库会把同一条结果重放一遍（压缩/续聊时）。已经结算过的任务不再被“重新启动”，
    // 否则后台卡片会出现“日志里已经 exit code 0、状态还在 RUNNING”。
    if (t && TERMINAL.has(t.status) && !t.reaped) return;

    // process_manage：不单独占卡片，输出并入对应的后台任务
    if ((m.tool_name || '') === 'process_manage') {
      const sid2 = (raw && typeof raw === 'object' && raw.session_id) || '';
      const bgKey = sid2 && this.bgIndex.get(sid2);
      const bg = bgKey && this.tasks.get(bgKey);
      if (bg) {
        const text = formatResult(raw);
        if (text && text !== 'Background process started') {
          for (const line of text.split(/\r?\n/).slice(-200)) this.pushLog(bg, line, 'out');
          bg.lastOutputAt = now();
        }
        if (raw && (raw.status === 'exited' || raw.status === 'already_exited')) {
          const code = Number(raw.exit_code);
          bg.exitCode = Number.isFinite(code) ? code : 0;
          this.pushLog(bg, `[进程退出 · exit code ${bg.exitCode}]`, code === 0 ? 'out' : 'err');
          this._finish(bg, code === 0 ? 'success' : 'error', code === 0 ? null : { error: '退出码 ' + code }, ts);
        }
        this.emit('delta', { type: 'task', task: this.slim(bg) });
      }
      if (t) {
        t.hidden = true;
        this._finish(t, 'success');
        this.emit('delta', { type: 'task', task: this.slim(t) });
      }
      return;
    }

    if (!t) {
      // 没见过它的调用记录（历史被压缩 / 看板启动太晚）：补一张卡
      const d = describeTool(m.tool_name, {});
      const cur = s.turns[s.turns.length - 1];
      let tkey = key || `${s.id}:${m.tool_name}:${m.id}`;
      if (this.tasks.has(tkey) && this.tasks.get(tkey).sessionId !== s.id) tkey = this.callKey(tkey, s.id);
      t = this.task(tkey, {
        callId: key || '',
        sessionId: s.id,
        turnId: cur ? cur.id : null,
        turnSeq: cur ? cur.seq : 0,
        kind: 'tool',
        tool: m.tool_name || '?',
        title: d.title,
        sub: d.sub,
        weight: weightOf(m.tool_name, {}),
        startedAt: ts || now(),
        cwd: s.cwd || '',
        restored: true,
      });
    }
    this._applyToolRow(t, m, opts);
  }

  /** 把一条 role=tool 的消息结算到任务上 */
  _applyToolRow(t, row, opts = {}) {
    const ts = secToMs(row.timestamp) || now();
    const raw = parseContent(row.content);
    const s = this.sessions.get(t.sessionId);

    // 后台进程启动：PostToolUse 只代表“已提交”，任务保持运行
    const isBgSpawn = (t.tool === 'terminal') && raw && typeof raw === 'object'
      && raw.session_id && String(raw.session_id).startsWith('proc_') && !errorText(raw.error);
    if (isBgSpawn) {
      if (t.status !== 'running') return t;   // 重放的启动行不能把已结束的卡片拉回运行中
      t.background = true;
      t.kind = 'background';
      t.backgroundId = String(raw.session_id);
      t.pid = raw.pid || null;
      this.bgIndex.set(t.backgroundId, t.key);
      t.status = 'running';
      t.submitted = true;
      const txt = formatResult(raw);
      if (txt && !/^Background process started$/i.test(txt.trim())) t.outputText = clip(txt, this.cfg.maxOutputChars);
      else t.outputText = `[后台进程已启动 · ${t.backgroundId}${t.pid ? ' · pid ' + t.pid : ''}]`;
      t.lastOutputAt = now();
      this.emit('delta', { type: 'task', task: this.slim(t) });
      if (!opts.backfill) this._feed({ level: 'run', sid: t.sessionId, text: `⇢ 后台进程已启动 ${t.backgroundId}` });
      return t;
    }

    const verdict = classifyResult(raw);
    const text = formatResult(raw);
    t.outputChars = text.length;
    if (!t.background || t.status === 'running') t.outputText = clip(text, this.cfg.maxOutputChars);
    if (verdict.exitCode != null) t.exitCode = verdict.exitCode;
    t.reportedMs = Math.max(0, ts - (t.startedAt || ts));
    if (s && !opts.backfill) {
      t.outputText = clip(text, this.cfg.maxOutputChars);
    }

    // 终端 / 代码输出按行进日志面板，语义着色和进度识别都吃这一份
    let progressFedByLog = false;
    if ((t.tool === 'terminal' || t.tool === 'execute_code') && text) {
      const lines = text.split(/\r?\n/);
      if (!t.logs || !t.logs.length) {
        for (const l of lines.slice(0, 600)) this.pushLog(t, l, 'out');
        progressFedByLog = true;
      }
    }
    // 已经逐行喂过进度的任务不再回放最后 60 行：旧百分比会把进度条拉回去或卡在旧值
    if (text && !progressFedByLog && !t._prog) this.trackProgress(t, text.split(/\r?\n/).slice(-60));
    if (!t.hidden) collectImages(t, null, text, t.cwd);

    this._finish(t, verdict.status, verdict.status === 'success' ? null : { error: verdict.error || '执行失败' }, ts);
    if (!opts.backfill && !t.hidden) {
      this._feed({
        level: verdict.status === 'success' ? 'ok' : 'error',
        sid: t.sessionId,
        text: `${verdict.status === 'success' ? '✔' : '✘'} ${t.tool} · ${t.durationMs != null ? t.durationMs + 'ms' : ''}`,
      });
    }
    this.emit('delta', { type: 'task', task: this.slim(t) });
    return t;
  }

  _applyProcessNotices(text, s, atMs) {
    for (const n of parseProcessNotices(text)) {
      const key = this.bgIndex.get(n.id);
      const t = key && this.tasks.get(key);
      if (!t) continue;
      if (TERMINAL.has(t.status) && !t.exitedUnnotified) continue;   // 重放的通知不重复追加输出
      if (t.exitedUnnotified) {
        // 之前按“进程已退出、没收到通知”收过尾；现在真通知到了，用真实退出码纠正
        t.exitedUnnotified = false;
        t.status = 'running';
        t.endedAt = null;
        t.error = null;
      }
      if (n.output) {
        for (const line of n.output.split(/\r?\n/)) this.pushLog(t, line, 'out');
        t.lastOutputAt = now();
      }
      t.exitCode = n.exitCode;
      this.pushLog(t, `[进程退出 · exit code ${n.exitCode}]`, n.exitCode === 0 ? 'out' : 'err');
      this._finish(t, n.exitCode === 0 ? 'success' : 'error', n.exitCode === 0 ? null : { error: '退出码 ' + n.exitCode }, atMs);
      this.emit('delta', { type: 'task', task: this.slim(t) });
    }
    if (s) this.recount(s);
  }

  /* ---------------- 会话状态 ---------------- */

  _updateBusy() {
    const t0 = now();
    const stale = Math.max(60000, this.cfg.staleBusyMs || 300000);
    const runningBy = new Map();
    for (const t of this.tasks.values()) {
      if (t.status !== 'running' || t.hidden) continue;
      // 后台进程（开发服务器、长跑脚本）只挂在自己卡片上；会话本身已经结束，
      // 不能因为后台进程还活着就让左栏一直显示“运行中”。旧的四个后台服务
      // 曾把 Hermes task ops 这个对话框足足亮了几个小时。
      if (t.background || t.kind === 'background') continue;
      runningBy.set(t.sessionId, (runningBy.get(t.sessionId) || 0) + 1);
    }
    for (const s of this.sessions.values()) {
      const last = s._lastMsg;
      const runCount = runningBy.get(s.id) || 0;
      const curTurn = s.turns && s.turns.length ? s.turns[s.turns.length - 1] : null;
      // 回合已经结束（最终回复、失败、会话结束）时，最后一条 assistant 里的
      // tool_calls 不能再代表“还在忙”，否则左栏会一直亮到 stale 阈值。
      const turnClosed = !!(curTurn && (curTurn.endedAt || curTurn.status !== 'running'));
      let busy = false;
      if (last) {
        if (last.role === 'user') busy = true;
        else if (last.role === 'assistant') busy = !!last.hasCalls && !turnClosed;
        else if (last.role === 'tool') busy = !turnClosed;
        if (busy && !runCount && t0 - (last.at || 0) > stale) busy = false;
      }
      if (runCount) busy = true;

      const live = busy ? 'busy' : 'idle';
      const lastFinal = !!(last && last.role === 'assistant' && !last.hasCalls);
      let status;
      if (busy) status = 'active';
      else if (s.rowEnded && t0 - (s.rowEndedAt || 0) > 15000) status = 'ended';
      else if (lastFinal && turnClosed) status = 'ended';
      else if (t0 - (s.lastActivityAt || 0) <= (this.cfg.idleSessionMs || 900000)) status = 'active';
      else status = 'idle';

      let dirty = false;
      if (s.live !== live) { s.live = live; dirty = true; }
      if (s.status !== status) { s.status = status; dirty = true; }
      if (busy) {
        const next = last && last.role === 'assistant' && last.hasCalls ? 'working' : 'thinking';
        if (s.turnStatus !== next) { s.turnStatus = next; dirty = true; }
      } else if (s.turnStatus !== 'idle' && !runCount) {
        s.turnStatus = 'idle';
        dirty = true;
        // 没等到最终回复就安静了：收尾这一轮，别让灯一直亮
        const cur = s.turns[s.turns.length - 1];
        if (cur && !cur.endedAt && t0 - (s.lastActivityAt || 0) > stale) {
          cur.endedAt = s.lastActivityAt || t0;
          cur.status = 'done';
          cur.autoEnded = true;
        }
      }
      if (dirty) this.emit('delta', { type: 'session', session: this.slimSession(s) });
    }
  }

  /** 后台进程检查点：把 pid 和“还活着”同步到卡片上；忙会话里消失超过 1 分钟 = 已退出 */
  _scanProcesses() {
    const t0 = now();
    if (t0 - (this._lastProcScan || 0) < 2000) return;
    this._lastProcScan = t0;
    const list = this.db.processCheckpoints();
    const byId = new Map();
    for (const p of list) if (p && p.session_id) byId.set(String(p.session_id), p);
    for (const t of [...this.tasks.values()]) {
      if (!t.backgroundId || t.status !== 'running' || !t.background) continue;
      const p = byId.get(t.backgroundId);
      if (p) {
        t._missingSince = 0;
        if (p.pid && t.pid !== p.pid) { t.pid = p.pid; this.emit('delta', { type: 'task', task: this.slim(t) }); }
        t.lastSeenAlive = t0;
        continue;
      }
      const s = this.sessions.get(t.sessionId);
      // 只有“会话还在忙”时，检查点里没有它才说明进程已经退出；
      // 会话空闲时，Hermes 会把进程从注册表里放出去（进程还在跑），不能据此收尾。
      if (!s || s.live !== 'busy') { t._missingSince = 0; continue; }
      // 开发服务器/监视模式这类命令本来就会脱离检查点继续跑，不判死
      let cmd = t.commandText || '';
      if (!cmd && t.tool === 'terminal') {
        try { cmd = (JSON.parse(t.inputText) || {}).command || ''; } catch { /* noop */ }
      }
      if (looksLongLived(cmd)) { t._missingSince = 0; continue; }
      if (!t._missingSince) { t._missingSince = t0; continue; }
      if (t0 - t._missingSince < 60000) continue;
      this.pushLog(t, '[进程已退出 · 未收到完成通知]', 'err');
      this._finish(t, 'cancelled', { error: '进程已退出，但没有收到完成通知', exitedUnnotified: true });
      this.emit('delta', { type: 'task', task: this.slim(t) });
      this.recount(s);
    }
  }

  /** 定期兜底：卡了很久、会话早闲下来的运行中任务收尾 */
  _sweep() {
    const t0 = now();
    if (t0 - (this._sweepAt || 0) < 5000) return;
    this._sweepAt = t0;
    const dirty = new Set();
    const stale = Math.max(60000, this.cfg.staleBusyMs || 300000);
    for (const s of this.sessions.values()) {
      const cur = s.turns && s.turns.length ? s.turns[s.turns.length - 1] : null;
      const turnOpen = !!(cur && !cur.endedAt && cur.status === 'running');
      // 会话忙时仍要能清掉超龄的后台进程；只有“当前回合还没结束、最近仍有动作”
      // 的前台任务才允许一直保留，避免长命令被误杀。之前只要会话亮着就整段跳过，
      // 导致一个失去结果的前台任务或 2 小时前的后台进程把 busy 锁死。
      const keepForeground = s.live === 'busy' && turnOpen && (t0 - (s.lastActivityAt || 0) < Math.max(stale, 30 * 60000));
      for (const t of this.tasksOf(s.id)) {
        if (t.status !== 'running') continue;
        if (t.background || t.kind === 'agent') continue;
        if (keepForeground) continue;
        if (t0 - (t.startedAt || 0) < 8000) continue;
        if (t0 - (s.lastActivityAt || 0) < stale) continue;
        this._finish(t, 'cancelled', { error: '会话已安静，但没有等到这个任务的结果' });
        t.reaped = true;
        this.emit('delta', { type: 'task', task: this.slim(t) });
        dirty.add(s);
      }
      // 后台卡：超过上限（默认 2 小时）还没收到完成通知，收尾，别永远亮着
      const maxAge = Number(this.cfg.backgroundMaxMs || 7200000);
      for (const t of this.tasksOf(s.id)) {
        if (t.status !== 'running' || !t.background) continue;
        if (t0 - (t.startedAt || 0) < maxAge) continue;
        this._finish(t, 'cancelled', { error: `后台任务超过 ${Math.round(maxAge / 3600000)} 小时没有完成通知` });
        this.emit('delta', { type: 'task', task: this.slim(t) });
        dirty.add(s);
      }
      if (dirty.has(s)) this.recount(s);
    }
    for (const s of this.recountAll()) dirty.add(s);
    for (const s of dirty) this.emit('delta', { type: 'session', session: this.slimSession(s) });
  }

  /* ---------------- 模型 ---------------- */

  session(id, patch) {
    if (!id) id = 'unknown';
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        id,
        shortId: shortId(id),
        cwd: '',
        project: '',
        title: '',
        model: '',
        agentType: '',
        source: '',
        startedAt: now(),
        lastActivityAt: now(),
        endedAt: null,
        status: 'active',
        prompt: '',
        turnStartedAt: null,
        turnStatus: 'idle',
        todos: [],
        counters: { tools: 0, ok: 0, error: 0, running: 0 },
        live: '',
        turnSeq: 0,
        currentTurnId: null,
        turns: [],
      };
      this.sessions.set(id, s);
    }
    if (patch) Object.assign(s, patch);
    // 新建时保留数据行自己的时间；只有真正的线上事件才把活跃时间推到“现在”
    if (!patch || patch.lastActivityAt == null) s.lastActivityAt = Math.max(s.lastActivityAt || 0, now());
    if (s.status === 'idle' || s.status === 'ended') {
      s.status = 'active';
      s.endedAt = null;
    }
    if (s.cwd && !s.project) s.project = baseName(s.cwd);
    return s;
  }

  /**
   * 工具调用 id 只在单个会话里唯一：Hermes 续聊/fork 会把同一条工具调用复制到新会话，
   * 两条 messages 的 tool_call_id 完全相同。任务表是全局的，只按 id 存会互相覆盖
   * （后写入的会话把 task.turnId 指到自己的轮次上，前一个会话的窗口里就会出现
   * 另一个会话的轮次和结果）。所以第二个会话用 id@会话 的键单独建卡。
   */
  taskForCall(key, sid) {
    if (!key) return null;
    const direct = this.tasks.get(key);
    if (direct && direct.sessionId === sid) return direct;
    const alt = this.tasks.get(`${key}@${shortId(sid, 8)}`);
    return alt && alt.sessionId === sid ? alt : null;
  }

  callKey(key, sid) {
    return `${key}@${shortId(sid, 8)}`;
  }

  task(key, init) {
    let t = this.tasks.get(key);
    if (!t) {
      t = Object.assign({
        key,
        sessionId: 'unknown',
        agentId: null,
        agentType: null,
        kind: 'tool',
        tool: '',
        title: '',
        sub: '',
        weight: 'light',
        status: 'running',
        startedAt: now(),
        endedAt: null,
        durationMs: null,
        inputText: '',
        outputText: '',
        outputChars: 0,
        logs: [],
        logSeq: 0,
        backgroundId: null,
        background: false,
        progress: null,
        error: null,
        childCount: 0,
        cwd: '',
        plan: null,
        edit: null,
        images: [],
      }, init || {});
      this.tasks.set(key, t);
      this.order.push(key);
      this._capTasks();
    } else if (init) {
      Object.assign(t, init);
    }
    return t;
  }

  _capTasks() {
    while (this.order.length > (this.cfg.maxTasksGlobal || 3000)) {
      const k = this.order.shift();
      const t = this.tasks.get(k);
      if (t && t.status === 'running') {
        this.order.push(k);
        if (this.order.length > (this.cfg.maxTasksGlobal || 3000) * 1.5) this.order.shift();
        continue;
      }
      this.tasks.delete(k);
      this.emit('delta', { type: 'task-remove', key: k });
    }
  }

  _finish(t, status, extra, atMs) {
    if (TERMINAL.has(t.status)) return t;
    t.status = status;
    t.endedAt = Number.isFinite(atMs) && atMs > 0 ? atMs : now();
    t.durationMs = t.reportedMs != null ? t.reportedMs : Math.max(0, t.endedAt - (t.startedAt || t.endedAt));
    t.awaitingPermission = false;
    if (extra) Object.assign(t, extra);
    const s = this.sessions.get(t.sessionId);
    if (s) this.recount(s);
    if (status === 'success') this.stats.ok++;
    else this.stats.error++;
    if (t.progress && status === 'success') t.progress = { ...t.progress, pct: 100, etaMs: null };
    this._markGrowth(t.key, status);
    return t;
  }

  recount(s) {
    let running = 0, ok = 0, error = 0;
    for (const t of this.tasks.values()) {
      if (t.sessionId !== s.id || t.hidden) continue;
      if (t.status === 'running') running++;
      else if (t.status === 'success') ok++;
      else error++;
    }
    const c = s.counters;
    if (c.running === running && c.ok === ok && c.error === error) return false;
    c.running = running; c.ok = ok; c.error = error;
    return true;
  }

  recountAll() {
    const agg = new Map();
    for (const t of this.tasks.values()) {
      if (t.hidden) continue;
      let a = agg.get(t.sessionId);
      if (!a) agg.set(t.sessionId, (a = { running: 0, ok: 0, error: 0 }));
      if (t.status === 'running') a.running++;
      else if (t.status === 'success') a.ok++;
      else a.error++;
    }
    const changed = [];
    for (const s of this.sessions.values()) {
      const a = agg.get(s.id) || { running: 0, ok: 0, error: 0 };
      const c = s.counters;
      if (c.running === a.running && c.ok === a.ok && c.error === a.error) continue;
      c.running = a.running; c.ok = a.ok; c.error = a.error;
      changed.push(s);
    }
    return changed;
  }

  pushLog(t, text, stream) {
    if (text == null) return;
    const lines = String(text).split(/\r?\n/);
    for (const line of lines) {
      t.logs.push({ n: ++t.logSeq, t: now(), s: stream || 'out', text: line.slice(0, 2000) });
    }
    const max = this.cfg.maxLogLinesPerTask || 400;
    if (t.logs.length > max) t.logs.splice(0, t.logs.length - max);
    this.trackProgress(t, lines);
  }

  trackProgress(t, lines) {
    if (!lines || !lines.length || t.hidden) return;
    if (!t._prog) t._prog = new ProgressTracker();
    if (t._prog.feed(lines)) t.progress = t._prog.snapshot();
  }

  _feed(entry) {
    entry.t = now();
    entry.n = ++this.stats.events;
    this.feed.push(entry);
    if (this.feed.length > 400) this.feed.splice(0, this.feed.length - 400);
    this.emit('delta', { type: 'feed', entry });
  }

  /** 回放历史时不要刷屏：同一秒只留一条 */
  _feedOnce(entry) {
    const t = now();
    if (t - this._lastFeedAt < 300) return;
    this._lastFeedAt = t;
    this._feed(entry);
  }

  focus(s, strong) {
    if (this._suppressFocus) return false;
    if (!strong && this.activeSessionId && this.activeSessionId !== s.id && Date.now() - this.activeAt < 30000) return false;
    this.activeAt = Date.now();
    if (this.activeSessionId === s.id) return false;
    this.activeSessionId = s.id;
    this.emit('delta', { type: 'active', sessionId: s.id });
    return true;
  }

  tasksOf(sessionId) {
    const out = [];
    for (const t of this.tasks.values()) if (t.sessionId === sessionId) out.push(t);
    return out;
  }

  /* ---------------- 对外形态 ---------------- */

  slimSession(s) {
    return {
      id: s.id,
      shortId: s.shortId,
      cwd: s.cwd,
      project: s.project,
      title: s.title,
      model: s.model,
      agentType: s.agentType,
      source: s.source,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      endedAt: s.endedAt,
      status: s.status,
      prompt: s.prompt,
      turnStartedAt: s.turnStartedAt,
      turnStatus: s.turnStatus,
      todos: s.todos,
      counters: s.counters,
      live: s.live,
      turnSeq: s.turnSeq,
      currentTurnId: s.currentTurnId,
      turns: (s.turns || []).map((tn) => ({
        ...tn,
        deliverables: Array.isArray(tn.deliverables) ? tn.deliverables.slice(0, MAX_DELIVERABLES_PER_TURN) : [],
        notes: Array.isArray(tn.notes)
          ? tn.notes.slice(-12).map((n) => ({ id: n.id, at: n.at, kind: n.kind, text: clip(n.text || '', 1200) }))
          : [],
      })),
      lastWork: s.lastWork ? { ...s.lastWork, text: clip(s.lastWork.text || '', 600) } : null,
      lastAnswer: s.lastAnswer || '',
      messageCount: s.messageCount || 0,
      toolCallCount: s.toolCallCount || 0,
      dialogKey: dialogKey(s),
      alive: s.status !== 'ended' || s.live === 'busy',
    };
  }

  slim(t, withLogs = true) {
    return {
      key: t.key,
      sessionId: t.sessionId,
      turnId: t.turnId || null,
      turnSeq: t.turnSeq || 0,
      kind: t.kind,
      tool: t.tool,
      title: t.title,
      sub: t.sub,
      weight: t.weight,
      status: t.status,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      durationMs: t.durationMs,
      background: t.background,
      backgroundId: t.backgroundId,
      exitCode: t.exitCode,
      pid: t.pid || null,
      agentType: t.agentType,
      agentId: t.agentId,
      childCount: t.childCount,
      lastChild: t.lastChild,
      hidden: !!t.hidden,
      awaitingPermission: !!t.awaitingPermission,
      inputText: t.inputText,
      outputText: t.outputText,
      outputChars: t.outputChars,
      error: t.error,
      progress: t.progress || null,
      plan: t.plan || null,
      edit: t.edit || null,
      images: (t.images || []).map((im) => ({
        i: im.i, name: im.name, mime: im.mime, w: im.w, h: im.h, size: im.size, v: im.v || 0,
        file: im.kind === 'file' ? im.file : null,
      })),
      logs: withLogs ? t.logs.slice(-120) : [],
      lastOutputAt: t.lastOutputAt,
    };
  }

  /** 只返回图片文件位置（不读内容），用于生成缩略图 */
  imageFileOf(key, i) {
    const t = this.tasks.get(key);
    let list = t && (t.images || []);
    if (!list || !list.length) {
      for (const s of this.sessions.values()) {
        const turn = s.turns.find((x) => x.id === key);
        if (turn) { list = turn.images || []; break; }
      }
    }
    const im = list && list[i];
    if (!im || im.kind !== 'file') return null;
    return { file: im.file, mime: im.mime, name: im.name };
  }

  imageOf(key, i) {
    const t = this.tasks.get(key);
    let list = t && (t.images || []);
    if (!list || !list.length) {
      // 收工卡上的图属于“轮次”，不是某一张工具卡
      for (const s of this.sessions.values()) {
        const turn = s.turns.find((x) => x.id === key);
        if (turn) { list = turn.images || []; break; }
      }
    }
    const im = list && list[i];
    if (!im || im.kind !== 'file') return null;
    try {
      const st = fs.statSync(im.file);
      if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;
      return { buf: fs.readFileSync(im.file), mime: im.mime, name: im.name };
    } catch {
      return null;
    }
  }

  /** 只有最终交付文件（及它的所在目录）允许从看板里打开，避免前端变成了任意路径启动器 */
  isDeliverablePath(p) {
    if (typeof p !== 'string' || !p.trim()) return false;
    const norm = (x) => {
      let s = path.resolve(String(x));
      if (process.platform === 'win32') s = s.toLowerCase();
      return s;
    };
    const target = norm(p);
    for (const s of this.sessions.values()) {
      for (const turn of s.turns || []) {
        for (const d of turn.deliverables || []) {
          const dp = path.resolve(String(d.path || ''));
          if (norm(dp) === target) return true;
        }
      }
    }
    return false;
  }

  summary() {
    let running = 0;
    let done = 0;
    let failed = 0;
    for (const t of this.tasks.values()) {
      if (t.hidden) continue;
      if (t.status === 'running') running++;
      else if (t.status === 'success') done++;
      else failed++;
    }
    let activeSessions = 0;
    for (const s of this.sessions.values()) if (s.status === 'active') activeSessions++;
    return {
      running,
      done,
      failed,
      sessions: this.sessions.size,
      activeSessions,
      events: this.stats.events,
      uptimeMs: now() - this.startedAt,
      activeSessionId: this.activeSessionId,
      dbOk: this.db.ok,
      dbError: this.db.lastError || '',
      dbFile: this.db.file,
    };
  }

  snapshot() {
    const tasks = this.order.map((k) => this.tasks.get(k)).filter(Boolean).map((t) => this.slim(t));
    return {
      type: 'snapshot',
      serverTime: now(),
      sessions: [...this.sessions.values()].map((s) => this.slimSession(s)),
      subagents: this._subSnapshot(),
      activeSessionId: this.activeSessionId,
      tasks,
      feed: this.feed.slice(-160),
      stats: this.summary(),
      growth: this._growthSnapshot(),
    };
  }

  clearFinished() {
    for (const k of [...this.order]) {
      const t = this.tasks.get(k);
      if (t && t.status !== 'running') {
        this.tasks.delete(k);
        this.order.splice(this.order.indexOf(k), 1);
      }
    }
    const live = new Set([...this.tasks.values()].map((t) => t.sessionId));
    for (const s of [...this.sessions.values()]) {
      if (live.has(s.id)) continue;
      if (s.status === 'ended' || s.status === 'idle') this.sessions.delete(s.id);
    }
    for (const s of this.sessions.values()) this.recount(s);
    this.feed.length = 0;
    this.emit('delta', this.snapshot());
  }

  purgeSessions(prefix) {
    if (!prefix) return { sessions: 0, tasks: 0 };
    const ids = new Set([...this.sessions.keys()].filter((id) => id.startsWith(prefix)));
    for (const t of this.tasks.values()) if (t.sessionId && t.sessionId.startsWith(prefix)) ids.add(t.sessionId);
    const n = this.removeSessions([...ids], { remember: false });
    this.feed = this.feed.filter((x) => !(x.sid && x.sid.startsWith(prefix)));
    return n;
  }

  removeSessions(ids, { remember = true } = {}) {
    const victims = new Set((ids || []).filter(Boolean));
    if (!victims.size) return { sessions: 0, tasks: 0 };
    let tasks = 0;
    for (const k of [...this.order]) {
      const t = this.tasks.get(k);
      if (!t || !victims.has(t.sessionId)) continue;
      if (t.backgroundId) this.bgIndex.delete(t.backgroundId);
      if (t.agentId) this.agentIndex.delete(t.agentId);
      this.tasks.delete(k);
      this.order.splice(this.order.indexOf(k), 1);
      this.emit('delta', { type: 'task-remove', key: k });
      tasks++;
    }
    let lostFocus = false;
    let sessions = 0;
    for (const id of victims) {
      if (remember) this.dismissed.add(id);
      if (!this.sessions.delete(id)) continue;
      sessions++;
      if (this.activeSessionId === id) lostFocus = true;
      this.emit('delta', { type: 'session-remove', id });
    }
    if (lostFocus) {
      this.activeSessionId = null;
      const back = [...this.sessions.values()].sort((x, y) => (y.lastActivityAt || 0) - (x.lastActivityAt || 0))[0];
      if (back) this.focus(back, true);
    }
    this.feed = this.feed.filter((x) => !(x.sid && victims.has(x.sid)));
    this.emit('delta', { type: 'stats', stats: this.summary() });
    return { sessions, tasks };
  }

  /* ---------------- 演示数据 ---------------- */

  demo() {
    const base = Date.now();
    let nTasks = 0;
    const mk = (id, title, cwd, prompt, tools, opts = {}) => {
      const s = this.session(id, { title, cwd, project: baseName(cwd), source: 'demo', startedAt: base - 60000, lastActivityAt: base });
      s.live = opts.busy ? 'busy' : 'idle';
      s.status = 'active';
      s.rowEnded = false;
      s._lastMsg = { role: opts.busy ? 'tool' : 'assistant', at: base - 2000, toolCalls: null };
      s.turnSeq = 1;
      const turn = {
        id: `${id}#demo1`, seq: 1, sessionId: id, prompt, startedAt: base - 90000,
        endedAt: opts.busy ? null : base - 30000, status: opts.busy ? 'running' : 'done',
      };
      s.turns = [turn];
      s.currentTurnId = turn.id;
      s.turnStatus = opts.busy ? 'working' : 'idle';
      s.prompt = oneLine(prompt, 300);
      s.turnStartedAt = base - 90000;
      tools.forEach((x, i) => {
        nTasks++;
        const t = this.task(`demo-${id}-${i}`, {
          sessionId: id, turnId: turn.id, turnSeq: 1,
          kind: x.kind || 'tool', tool: x.tool, title: x.title, sub: x.sub || '',
          weight: x.weight || 'medium', status: x.status || 'running',
          startedAt: base - (x.ago || (60000 - i * 4000)),
          background: !!x.background, backgroundId: x.bg || null,
          cwd, inputText: x.input || '', outputText: x.output || '',
        });
        if (t.status !== 'running') this._finish(t, t.status, t.error ? { error: t.error } : null);
        if (x.logs) for (const l of x.logs) this.pushLog(t, l, 'o');
      });
      this.recount(s);
      this.emit('delta', { type: 'session', session: this.slimSession(s) });
    };

    mk('demo-session-1', '演示 · 月度费用汇总', 'D:\\work\\finance-demo', '把本月各部门的费用表汇总，标出超预算的项目', [
      { tool: 'read_file', title: '读取 部门费用表.xlsx', sub: '读取表格', status: 'success', ago: 80000, output: '已读取 8 个部门的费用表' },
      { tool: 'execute_code', title: '执行 Python 代码', sub: '汇总各部门费用', status: 'success', ago: 50000, output: '部门 8 个 · 超预算 2 项 · 合计 128.6 万元' },
      { tool: 'terminal', title: 'python report.py', sub: '生成费用汇总报告', status: 'running', ago: 22000, logs: ['已汇总 8 个部门', '正在生成图表', '完成 78%'] },
    ], { busy: true });

    mk('demo-session-2', '演示 · 会议纪要整理', 'D:\\work\\meeting-demo', '把今天的会议纪要整理成待办事项，按负责人分组', [
      { tool: 'read_file', title: '读取 周会纪要.docx', status: 'success', ago: 120000, output: '会议主题：项目进度同步' },
      { tool: 'delegate_task', title: '派生子代理 · 2 个任务', sub: '提取待办事项 + 核对负责人', kind: 'agent', weight: 'heavy', agentType: '子代理', status: 'running', ago: 40000 },
      { tool: 'web_search', title: '联网搜索', sub: '项目管理模板 2024', status: 'error', ago: 30000, error: '网络不可用' },
    ], { busy: true });

    this.emit('delta', this.snapshot());
    return { sessions: 2, tasks: nTasks };
  }
}

module.exports = { Store, describeTool, dialogKey };
