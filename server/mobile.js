'use strict';

/**
 * Hermes助手 · 手机端服务
 *
 * 在局域网再开一个端口（默认 7320），给手机浏览器和安卓 App 用；外网经 Cloudflare
 * Tunnel 的 https://taskops.poultrybioinfo.com/ 进来，走的是同一个服务和同一套口令：
 *   GET  /                 → 手机页面（未登录先出口令输入）
 *   POST /api/m/login      → 口令校验，返回长期令牌
 *   GET  /api/m/state      → 精简后的看板快照
 *   GET  /api/m/stream     → SSE 实时推送（快照有变化就推）
 *   POST /api/m/send       → 把一句话提交到 Hermes 的对话里
 *   GET  /api/m/image      → 任务/收工卡里的图片
 *   GET  /api/m/file       → 最终交付文件的内容（预览/下载）
 *   GET  /api/m/dir        → 最终交付目录的文件列表
 *   GET  /api/m/task       → 单个任务的输入、输出和日志
 *   GET  /apk              → 安卓安装包下载
 *
 * 口令与签名密钥放在项目根目录的 mobile.json（不进公开仓库）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const MOBILE_DIR = path.join(ROOT, 'public', 'mobile');
const AUTH_FILE = path.join(ROOT, 'mobile.json');
const APK_FILE = path.join(ROOT, 'android', 'dist', 'HermesTaskOps.apk');
const APK_META_FILE = path.join(ROOT, 'android', 'dist', 'HermesTaskOps.apk.meta.json');
const BRIDGE = path.join(ROOT, 'bin', 'hermes-chat-bridge.py');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/* 交付文件预览用：文本类一律按 UTF-8 纯文本下发，图片按原类型，其余按二进制 */
const TEXT_EXT = new Set([
  '.txt', '.md', '.csv', '.tsv', '.json', '.log', '.py', '.js', '.r', '.sh', '.bat', '.cmd',
  '.yml', '.yaml', '.ini', '.cfg', '.conf', '.xml', '.html', '.htm', '.css', '.fasta', '.fa',
  '.fas', '.seq', '.fna', '.faa', '.aln', '.phy', '.nex', '.nwk', '.newick', '.tree', '.out',
  '.tab', '.xls.txt', '.lst', '.list', '.csv.txt', '.srt', '.gtf', '.gff', '.gff3', '.bed', '.vcf',
]);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
const FILE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.html': 'text/html; charset=utf-8',
};
const MAX_FILE_BYTES = 80 * 1024 * 1024;

function clip(s, n) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) + '…' : str;
}

let _clCache = { mtime: 0, sections: [] };

/** 解析 CHANGELOG.md：每个版本一段，返回 [{version, date, notes:[...]}]，按文件顺序（新的在前） */
function changelogSections() {
  const file = path.join(ROOT, 'CHANGELOG.md');
  try {
    const st = fs.statSync(file);
    if (_clCache.mtime === st.mtimeMs) return _clCache.sections;
    const text = fs.readFileSync(file, 'utf8');
    const out = [];
    let cur = null;
    for (const line of text.split(/\r?\n/)) {
      const m = /^##\s+\[([^\]]+)\](?:\s+-\s+([\d-]+))?/.exec(line);
      if (m) {
        cur = { version: m[1].trim(), date: (m[2] || '').trim(), notes: [] };
        if (/^\d/.test(cur.version)) out.push(cur);
        else cur = null;
        continue;
      }
      if (!cur) continue;
      const b = /^-\s+(.*)$/.exec(line.trim());
      if (b && b[1].trim()) cur.notes.push(b[1].trim());
    }
    _clCache = { mtime: st.mtimeMs, sections: out };
    return out;
  } catch {
    return [];
  }
}

function notesFor(version) {
  const hit = changelogSections().find((x) => x.version === version);
  return hit ? hit.notes : [];
}

function loadAuth(log) {
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  } catch { /* 首次运行 */ }
  let changed = false;
  if (!data || typeof data !== 'object' || Array.isArray(data)) { data = {}; changed = true; }
  if (!/^\d{6}$/.test(String(data.passcode || ''))) {
    data.passcode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    changed = true;
  }
  if (typeof data.secret !== 'string' || data.secret.length < 32) {
    data.secret = crypto.randomBytes(32).toString('hex');
    changed = true;
  }
  if (changed) {
    data.createdAt = data.createdAt || Date.now();
    data.updatedAt = Date.now();
    try {
      fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2));
      if (log) log(`[mobile] 已生成手机口令（保存在 mobile.json）：${data.passcode}`);
    } catch (e) {
      if (log) log('[mobile] 写入口令文件失败：' + (e && e.message));
    }
  }
  return data;
}

function digest(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

function tokenFor(auth) {
  return crypto.createHmac('sha256', auth.secret).update('hermes-taskops-mobile:' + auth.passcode).digest('hex');
}

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/* ------------------------------------------------------------ 桥接 Python */

let pyCache = null;

function findBridgePython(cfg) {
  if (pyCache && fs.existsSync(pyCache)) return pyCache;
  const cands = [];
  if (cfg.mobile && cfg.mobile.bridgePython) cands.push(String(cfg.mobile.bridgePython));
  if (process.env.HERMES_BRIDGE_PYTHON) cands.push(process.env.HERMES_BRIDGE_PYTHON);
  const home = cfg.hermesHome || '';
  const installs = home ? path.join(home, 'installs') : '';
  try {
    if (installs && fs.existsSync(installs)) {
      for (const inst of fs.readdirSync(installs)) {
        const envDir = path.join(installs, inst, 'environments');
        if (!fs.existsSync(envDir)) continue;
        for (const env of fs.readdirSync(envDir)) {
          const exe = path.join(envDir, env, 'venv', 'Scripts', 'python.exe');
          if (fs.existsSync(exe)) cands.push({ exe, mtime: fs.statSync(exe).mtimeMs });
        }
      }
    }
  } catch { /* noop */ }
  const picked = cands
    .filter((c) => (typeof c === 'string' ? fs.existsSync(c) : c))
    .sort((a, b) => (typeof b === 'object' ? b.mtime : 0) - (typeof a === 'object' ? a.mtime : 0))
    .map((c) => (typeof c === 'string' ? c : c.exe));
  if (picked.length) { pyCache = picked[0]; return pyCache; }
  return 'python';
}

function runBridge(cfg, cmd, payload, timeoutMs = 55000) {
  return new Promise((resolve) => {
    const py = findBridgePython(cfg);
    const env = {
      ...process.env,
      HERMES_HOME: cfg.hermesHome || process.env.HERMES_HOME || '',
      HERMES_AGENT_ROOT: process.env.HERMES_AGENT_ROOT || (cfg.hermesHome ? path.join(cfg.hermesHome, 'hermes-agent') : ''),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    };
    let child;
    try {
      child = spawn(py, [BRIDGE, cmd], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, error: '无法启动桥接脚本：' + (e && e.message) });
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); if (err.length > 8000) err = err.slice(-8000); });
    child.on('error', (e) => finish({ ok: false, error: '桥接脚本启动失败：' + (e && e.message) }));
    child.on('close', (code) => {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj && typeof obj === 'object') return finish(obj);
        } catch { /* 继续往前找 */ }
      }
      const tail = (err || out || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' / ');
      finish({ ok: false, error: `桥接无输出（code ${code}）${tail ? '：' + clip(tail, 300) : ''}` });
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* noop */ }
      finish({ ok: false, error: 'Hermes 网关响应超时' });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    try {
      child.stdin.write(JSON.stringify(payload || {}));
      child.stdin.end();
    } catch { /* noop */ }
  });
}

/* ------------------------------------------------------------ 精简快照 */

/* ---------------- 图片缩略图（Pillow 常驻进程，按需生成并缓存到 cache/thumbs） ---------------- */

const THUMB_DIR = path.join(ROOT, 'cache', 'thumbs');
let thumbProc = null, thumbPending = null, thumbQueue = [], thumbInflight = new Map(), thumbPruneTick = 0;

function ensureThumbWorker() {
  if (thumbProc && !thumbProc.killed && thumbProc.exitCode === null) return thumbProc;
  const py = fs.existsSync('C:/Python314/python.exe') ? 'C:/Python314/python.exe' : 'python';
  const script = path.join(ROOT, 'bin', 'thumb-worker.py');
  const p = spawn(py, [script], { stdio: ['pipe', 'pipe', 'ignore'] });
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      let msg = null;
      try { msg = JSON.parse(line); } catch { continue; }
      if (thumbPending) {
        const cb = thumbPending;
        thumbPending = null;
        cb(msg);
      }
    }
  });
  p.on('error', () => { /* noop */ });
  p.on('exit', () => {
    thumbProc = null;
    if (thumbPending) {
      const cb = thumbPending;
      thumbPending = null;
      cb({ ok: false });
    }
  });
  thumbProc = p;
  return p;
}

function pumpThumbQueue() {
  if (thumbPending || !thumbQueue.length) return;
  const item = thumbQueue.shift();
  let p = null;
  try { p = ensureThumbWorker(); } catch { p = null; }
  if (!p) { item.cb({ ok: false }); setImmediate(pumpThumbQueue); return; }
  thumbPending = (msg) => {
    item.cb(msg);
    pumpThumbQueue();
  };
  try {
    p.stdin.write(JSON.stringify(item.job) + '\n');
  } catch {
    const cb = thumbPending;
    thumbPending = null;
    if (cb) cb({ ok: false });
  }
}

function runThumbJob(job, cb) {
  thumbQueue.push({ job, cb });
  pumpThumbQueue();
}

function pruneThumbs() {
  try {
    if (++thumbPruneTick % 40 !== 0) return;
    const names = fs.readdirSync(THUMB_DIR);
    if (names.length <= 600) return;
    const items = [];
    for (const n of names) {
      const fp = path.join(THUMB_DIR, n);
      try { items.push({ fp, m: fs.statSync(fp).mtimeMs }); } catch { /* noop */ }
    }
    items.sort((a, b) => a.m - b.m);
    const drop = items.length - 500;
    for (let i = 0; i < drop; i++) { try { fs.unlinkSync(items[i].fp); } catch { /* noop */ } }
  } catch { /* noop */ }
}

function ensureThumb(abs, w) {
  let st;
  try { st = fs.statSync(abs); } catch { return Promise.resolve(null); }
  fs.mkdirSync(THUMB_DIR, { recursive: true });
  const key = crypto.createHash('sha1').update(abs + '|' + st.size + '|' + Math.floor(st.mtimeMs || 0) + '|' + w).digest('hex') + '.jpg';
  const out = path.join(THUMB_DIR, key);
  try { if (fs.statSync(out).size > 0) return Promise.resolve(out); } catch { /* noop */ }
  if (thumbInflight.has(key)) return thumbInflight.get(key);
  const p = new Promise((resolve) => {
    runThumbJob({ src: abs, dst: out, w, q: 78 }, (msg) => {
      thumbInflight.delete(key);
      if (msg && msg.ok) {
        try {
          if (fs.statSync(out).size > 0) {
            pruneThumbs();
            resolve(out);
            return;
          }
        } catch { /* noop */ }
      }
      resolve(null);
    });
  });
  thumbInflight.set(key, p);
  return p;
}

function turnDetail(tn) {
  return {
    id: tn.id,
    seq: tn.seq,
    prompt: clip(tn.prompt || '', 400),
    answer: clip(tn.answerFull || tn.answer || '', 16000),
    status: tn.status,
    startedAt: tn.startedAt || 0,
    endedAt: tn.endedAt || 0,
    notes: (tn.notes || []).slice(-2).map((n) => ({ at: n.at, kind: n.kind, text: clip(n.text || '', 320) })),
    images: (tn.images || []).slice(0, 12).map((im) => ({ i: im.i, w: im.w || 0, h: im.h || 0, size: Number(im.size) || 0, mtime: Number(im.v) || 0, name: im.name || '' })),
    deliverables: (tn.deliverables || []).slice(0, 10).map((d) => ({
      name: d.name || path.basename(String(d.path || '')),
      dir: d.kind === 'dir',
      size: Number(d.size) || 0,
      path: String(d.path || ''),
    })),
  };
}

/**
 * 手机端精简快照：sessions 只放每个对话的摘要（给会话条和卡片头用），
 * detail 放当前选中对话的最近两轮（提示、思考、交付文件、图片）。
 * 外网链路慢，这样能把一次推送从几十 KB 压到几 KB。
 */
/** 单个对话的摘要（state.sessions 和 /api/m/session 共用同一份结构） */
function fullAnswerOf(s) {
  return clip(s.lastAnswerFull || s.lastAnswer || '', 16000);
}

function sessionSummary(s) {
  const turns = Array.isArray(s.turns) ? s.turns : [];
  const last = turns[turns.length - 1] || null;
  return {
    id: s.id,
    shortId: s.shortId,
    title: s.title || '',
    project: s.project || '',
    model: s.model || '',
    status: s.status,
    live: s.live,
    turnStatus: s.turnStatus,
    startedAt: s.startedAt || 0,
    lastActivityAt: s.lastActivityAt || 0,
    prompt: clip(s.prompt || '', 240),
    turnStartedAt: s.turnStartedAt || 0,
    lastStartedAt: last ? (last.startedAt || 0) : 0,
    lastEndedAt: last ? (last.endedAt || 0) : 0,
    counters: { tools: (s.counters && s.counters.tools) || 0, ok: (s.counters && s.counters.ok) || 0, error: (s.counters && s.counters.error) || 0, running: (s.counters && s.counters.running) || 0 },
    lastWork: s.lastWork ? { at: s.lastWork.at, kind: s.lastWork.kind, text: clip(s.lastWork.text || '', 500) } : null,
    recentTasks: [],
  };
}

function buildState(ctx, sessionId) {
  const { store, sysmon, version } = ctx;
  const nowMs = Date.now();
  const sessions = [];
  const lastTurnIds = new Map();
  let detail = null;
  let activeSid = store.activeSessionId || '';
  let wantId = String(sessionId || '').trim() || activeSid;
  // 从「全部对话」里点进来的历史对话可能不在最近 10 个里：按需补一段历史
  if (wantId && !store.sessions.has(wantId) && typeof store.ensureDialog === 'function') {
    try { store.ensureDialog(wantId); } catch { /* noop */ }
  }
  if (!wantId || !store.sessions.has(wantId)) {
    let best = null;
    for (const s of store.sessions.values()) if (!best || (s.lastActivityAt || 0) > (best.lastActivityAt || 0)) best = s;
    wantId = best ? best.id : '';
  }
  if (wantId) {
    const picked = store.sessions.get(wantId);
    if (picked) picked.keepUntil = nowMs + 30 * 60 * 1000;
  }

  for (const s of store.sessions.values()) {
    const turns = Array.isArray(s.turns) ? s.turns : [];
    const last = turns[turns.length - 1] || null;
    if (last) lastTurnIds.set(s.id, last.id);
    sessions.push(sessionSummary(s));
    if (s.id === wantId) {
      detail = {
        id: s.id,
        lastAnswer: fullAnswerOf(s),
        turns: turns.slice(-2).map(turnDetail),
      };
    }
  }
  sessions.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));

  const running = [];
  const recentBySes = new Map();
  for (const t of store.tasks.values()) {
    if (t.hidden) continue;
    if (t.status === 'running') {
      running.push({
        key: t.key,
        sessionId: t.sessionId,
        tool: t.tool || '',
        title: clip(t.title || '', 160),
        background: !!t.background,
        startedAt: t.startedAt || 0,
        awaitingPermission: !!t.awaitingPermission,
        progress: t.progress ? { pct: t.progress.pct, label: t.progress.label || '', etaMs: t.progress.etaMs == null ? null : t.progress.etaMs } : null,
      });
    }
    const lt = lastTurnIds.get(t.sessionId);
    if (!lt || t.turnId !== lt) continue;
    let arr = recentBySes.get(t.sessionId);
    if (!arr) { arr = []; recentBySes.set(t.sessionId, arr); }
    arr.push({
      key: t.key,
      tool: t.tool || '',
      title: clip(t.title || '', 100),
      status: t.status,
      startedAt: t.startedAt || 0,
      durationMs: t.durationMs || 0,
      background: !!t.background,
      awaitingPermission: !!t.awaitingPermission,
      progress: t.progress && t.progress.pct != null ? { pct: t.progress.pct } : null,
    });
  }
  for (const s of sessions) {
    const arr = recentBySes.get(s.id) || [];
    arr.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    s.recentTasks = arr.slice(-6);
  }

  const sum = store.summary();
  let dialogs = [];
  let projects = [];
  try {
    if (typeof store.sidebarData === 'function') {
      const sd = store.sidebarData() || {};
      dialogs = Array.isArray(sd.dialogs) ? sd.dialogs : [];
      projects = Array.isArray(sd.projects) ? sd.projects : [];
    }
  } catch { dialogs = []; projects = []; }
  if (!dialogs.length && typeof store.dialogCatalog === 'function') {
    try { dialogs = store.dialogCatalog() || []; } catch { dialogs = []; }
  }
  if (!projects.length && dialogs.length) {
    // 兼容没有 projects.db 的环境：按 cwd / project 字段生成项目分组
    const pm = new Map();
    for (const d of dialogs) {
      const key = String(d.projectId || d.cwd || d.project || '');
      if (!pm.has(key)) pm.set(key, { id: key || 'default', name: String(d.project || (String(d.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '') || '未指定项目'), path: String(d.cwd || ''), count: 0, lastActivityAt: 0 });
      const pr = pm.get(key);
      pr.count++;
      pr.lastActivityAt = Math.max(pr.lastActivityAt || 0, d.lastActivityAt || 0);
      d.projectId = pr.id;
    }
    projects = [...pm.values()];
  }
  return {
    type: 'state',
    serverTime: nowMs,
    version,
    activeSessionId: activeSid,
    detailSessionId: wantId,
    sessions,
    dialogs,
    projects,
    detail,
    running: running.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)),
    stats: { running: sum.running, done: sum.done, failed: sum.failed, sessions: sum.sessions, activeSessions: sum.activeSessions, uptimeMs: sum.uptimeMs, dbOk: sum.dbOk },
    sys: sysmon ? sysmon.snapshot() : null,
  };
}

/* ------------------------------------------------------------ 服务 */

function startMobile(ctx) {
  const { cfg, store, log } = ctx;
  const security = ctx.security || null;
  const mcfg = Object.assign({ enabled: true, port: 7320, host: '0.0.0.0', externalUrl: '', fileRoots: [] }, cfg.mobile || {});
  if (!mcfg.enabled) return null;
  // 口令/密钥文件可能被每周定时任务轮换：监听 mobile.json 修改时间，变了立刻生效（旧令牌随之失效）
  let authState = loadAuth(log);
  let token = tokenFor(authState);
  let authMtime = 0;
  try { authMtime = fs.statSync(AUTH_FILE).mtimeMs; } catch { /* noop */ }
  function refreshAuth() {
    try {
      const st = fs.statSync(AUTH_FILE);
      if (st && st.mtimeMs && st.mtimeMs !== authMtime) {
        authMtime = st.mtimeMs;
        const na = loadAuth(log);
        if (na && na.passcode) {
          authState = na;
          token = tokenFor(authState);
          if (log) log('[mobile] 口令文件已更新：已切换到新口令，旧登录令牌失效');
        }
      }
    } catch { /* noop */ }
  }
  // 允许自己的页面跨线路调用（内网页面调外网地址 / 外网页面调内网地址时的登录重试）
  function corsOrigin(origin) {
    const o = String(origin || '').replace(/\/+$/, '');
    if (!o) return '';
    if (o === 'https://taskops.poultrybioinfo.com') return o;
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) return o;
    if (/^http:\/\/\d{1,3}(\.\d{1,3}){3}:7320$/.test(o)) return o;
    return '';
  }

  let unlockFails = [];
  /* 版本号同时是三段式：小更新 1.0.x，中更新 1.x.0，大更新 x.0.0。
     APK 的 versionCode 由同一份 VERSION 算出来（大*100000000 + 中*1000000 + 小），末位可一直增长不进位，
     手机端拿它和安装的 App 比较，决定要不要提示升级。 */
  function verCode(v) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''));
    if (!m) return 0;
    return Number(m[1]) * 100000000 + Number(m[2]) * 1000000 + Number(m[3]);
  }
  function ffmpegExe() {
    const cands = [];
    if (process.env.HERMES_FFMPEG) cands.push(process.env.HERMES_FFMPEG);
    try {
      const tools = path.join(cfg.hermesHome || path.join(os.homedir(), '.hermes'), 'tools');
      if (fs.existsSync(tools)) {
        for (const name of fs.readdirSync(tools)) {
          if (/^ffmpeg/i.test(name)) {
            cands.push(path.join(tools, name, 'bin', 'ffmpeg.exe'));
            cands.push(path.join(tools, name, 'ffmpeg.exe'));
          }
        }
      }
    } catch { /* noop */ }
    cands.push('C:/Users/Admin/AppData/Local/hermes/tools/ffmpeg-9.0.1-win32-x64/bin/ffmpeg.exe');
    cands.push('C:/Program Files/ffmpeg/bin/ffmpeg.exe');
    for (const c of cands) { try { if (c && fs.existsSync(c)) return c; } catch { /* noop */ } }
    return '';
  }

  let nvencCache = null;
  function hasNvenc(ff) {
    if (nvencCache !== null) return nvencCache;
    try {
      const r = require('child_process').spawnSync(ff, [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=64x64:d=0.2',
        '-c:v', 'h264_nvenc', '-preset', 'p1', '-f', 'null', '-',
      ], { timeout: 4000, windowsHide: true });
      nvencCache = r.status === 0;
    } catch { nvencCache = false; }
    return nvencCache;
  }

  function apkInfo() {
    let st = null;
    try { st = fs.statSync(APK_FILE); } catch {
      return { exists: false, version: '', code: 0, size: 0, mtime: 0, verified: false };
    }
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(APK_META_FILE, 'utf8')); } catch { meta = null; }
    const ok = !!(meta && /^\d+\.\d+\.\d+$/.test(String(meta.version || '')) && Number(meta.code) > 0
      && Number(meta.size) === st.size);
    if (!ok) {
      // 没有构建元数据或安装包与元数据对不上时，绝不把旧包当成新版本推送
      return { exists: true, version: '', code: 0, size: st.size, mtime: st.mtimeMs, verified: false };
    }
    return {
      exists: true,
      version: String(meta.version),
      code: Number(meta.code),
      size: st.size,
      mtime: st.mtimeMs,
      builtAt: Number(meta.builtAt) || 0,
      verified: true,
    };
  }

  const streamClients = new Set();
  let flushTimer = null;
  const dirCacheMap = new Map();

  /** 每个客户端可以跟随不同会话；只有内容（去掉 sys 和 serverTime）变了才推，
      只有主机指标变了的话最多 10 秒推一次，外网慢链路下不浪费带宽。 */
  function coreOf(st) {
    const copy = Object.assign({}, st);
    delete copy.sys;
    delete copy.serverTime;
    return JSON.stringify(copy);
  }

  function flushStream(forceAll) {
    flushTimer = null;
    if (!streamClients.size) return;
    const nowMs = Date.now();
    const cache = new Map();
    for (const client of streamClients) {
      const sid = client.session || '';
      let st = cache.get(sid);
      if (!st) {
        try { st = buildState(ctx, sid); } catch { continue; }
        st._core = coreOf(st);
        st._json = JSON.stringify(st);
        cache.set(sid, st);
      }
      const coreChanged = st._core !== client.lastCore;
      const idleDue = nowMs - client.lastPush >= 10000;
      if (!forceAll && !coreChanged && !idleDue) continue;
      if (client.lastJson === st._json) continue;
      client.lastCore = st._core;
      client.lastJson = st._json;
      client.lastPush = nowMs;
      try {
        if (!client.write(`data: ${st._json}\n\n`)) streamClients.delete(client);
      } catch { streamClients.delete(client); }
    }
  }

  function scheduleFlush() {
    if (!streamClients.size || flushTimer) return;
    flushTimer = setTimeout(() => flushStream(false), 500);
    if (flushTimer.unref) flushTimer.unref();
  }

  store.on('delta', scheduleFlush);

  const sysTimer = setInterval(() => { if (streamClients.size) flushStream(false); }, 2000);
  if (sysTimer.unref) sysTimer.unref();

  /* 登录失败限制：同一 IP 连续错 8 次锁 10 分钟；所有 IP 10 分钟内累计错 30 次，全局锁 5 分钟。
     外网暴露后靠这两条挡住撞库。 */
  const failures = new Map();
  const globalFails = { times: [], lockedUntil: 0 };
  const IP_LIMIT = 8;
  const IP_LOCK_MS = 10 * 60 * 1000;
  const GLOBAL_LIMIT = 30;
  const GLOBAL_WINDOW_MS = 10 * 60 * 1000;
  const GLOBAL_LOCK_MS = 5 * 60 * 1000;

  function clientIp(req) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
    return (req.socket && req.socket.remoteAddress) || '-';
  }

  /* 安全监控辅助：手机访问敏感路径直接拦截并告警；其余记录到审计事件 */
  function secCheckPath(res, abs, opts) {
    if (!security) return true;
    const v = security.assessPath(abs, Object.assign({ configuredRoots: mcfg.fileRoots }, opts || {}));
    for (const a of (v.alerts || [])) security.noteAlert(res, a.rule, a.message, a.detail, a.severity);
    if (v.blocked) {
      security.counters.blocked++;
      security.note(res, {
        cat: 'file', action: 'file.blocked', risk: 'alert',
        detail: { path: abs, kind: (opts && opts.kind) || 'file', reason: v.reason },
      });
      return false;
    }
    if (v.risk !== 'info') security.note(res, { risk: v.risk });
    return true;
  }
  function secBlocked(res) {
    return jsonRes(res, 403, { ok: false, error: '安全策略禁止访问该路径' });
  }

  function isAuthed(req, url) {
    refreshAuth();
    const hdr = String(req.headers.authorization || '');
    let got = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
    if (!got) got = String(url.searchParams.get('token') || '');
    return !!got && safeEqualHex(got, token);
  }

  function jsonRes(res, code, obj) {
    let body = Buffer.from(JSON.stringify(obj), 'utf8');
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'vary': 'Accept-Encoding',
    };
    const co = corsOrigin(res.req && res.req.headers && res.req.headers.origin);
    if (co) {
      headers['access-control-allow-origin'] = co;
      headers['access-control-allow-headers'] = 'content-type, authorization';
      headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
      headers['vary'] = 'Accept-Encoding, Origin';
    }
    if (String(res.req && res.req.headers['accept-encoding'] || '').includes('gzip') && body.length > 1024) {
      body = zlib.gzipSync(body, { level: 6 });
      headers['content-encoding'] = 'gzip';
    }
    headers['content-length'] = body.length;
    res.writeHead(code, headers);
    res.end(body);
  }

  const UPLOAD_ROOT = path.join(ROOT, 'cache', 'mobile-uploads');
  const DOC_EXT = new Set(['.pdf', '.doc', '.docx', '.rtf', '.wps', '.xls', '.xlsx', '.et', '.ppt', '.pptx', '.dps']);
  const docCacheDir = path.join(ROOT, 'cache', 'doc-preview');
  let docChain = Promise.resolve();

  function docQueued(fn) {
    const p = docChain.then(fn, fn);
    docChain = p.catch(() => {});
    return p;
  }

  function docPy(args, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      let py = 'C:/Python314/python.exe';
      try { if (ctx.remote && typeof ctx.remote.pythonExe === 'function' && ctx.remote.pythonExe()) py = ctx.remote.pythonExe(); } catch { /* noop */ }
      const proc = spawn(py, ['-u', path.join(ROOT, 'bin', 'doc-preview.py')].concat(args), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { proc.kill(); } catch { /* noop */ }
        reject(new Error('文档处理超时'));
      }, timeoutMs);
      proc.stdout.on('data', (c) => { out += c.toString('utf8'); if (out.length > 1024 * 1024) out = out.slice(-1024 * 1024); });
      proc.stderr.on('data', (c) => { err += c.toString('utf8'); if (err.length > 4000) err = err.slice(-4000); });
      proc.on('error', (e) => {
        if (done) return;
        done = true; clearTimeout(timer);
        reject(new Error('无法启动文档组件：' + ((e && e.message) || e)));
      });
      proc.on('close', (code) => {
        if (done) return;
        done = true; clearTimeout(timer);
        let obj = null;
        const lines = out.trim().split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          try { const j = JSON.parse(lines[i]); if (j && typeof j === 'object') { obj = j; break; } } catch { /* try previous line */ }
        }
        if (obj && obj.ok) resolve(obj);
        else reject(new Error((obj && obj.error) || err.trim().slice(-300) || ('文档组件退出码 ' + code)));
      });
    });
  }

  function docKey(abs) {
    const st = fs.statSync(abs);
    return crypto.createHash('sha1').update(abs + '|' + st.size + '|' + Math.floor(st.mtimeMs)).digest('hex').slice(0, 24);
  }

  async function ensureDocPdf(abs) {
    const ext = path.extname(abs).toLowerCase();
    const key = docKey(abs);
    if (ext === '.pdf') return { pdf: abs, key: key, converted: false };
    try { fs.mkdirSync(docCacheDir, { recursive: true }); } catch { /* noop */ }
    const out = path.join(docCacheDir, key + '.pdf');
    try {
      if (fs.existsSync(out) && fs.statSync(out).size > 64) return { pdf: out, key: key, converted: true };
    } catch { /* noop */ }
    const tmp = path.join(docCacheDir, key + '.building.pdf');
    try { fs.unlinkSync(tmp); } catch { /* noop */ }
    await docQueued(() => docPy(['convert', ext, abs, tmp], 90000));
    try { fs.renameSync(tmp, out); } catch (e) { throw new Error('保存转换结果失败：' + ((e && e.message) || e)); }
    return { pdf: out, key: key, converted: true };
  }

  function apiErr(status, message) { const e = new Error(message || 'error'); e.status = status || 500; return e; }

  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { req.destroy(); resolve(null); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => resolve(null));
    });
  }

  function serveStatic(req, res, p) {
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    if (rel.includes('..')) { res.writeHead(403).end('forbidden'); return; }
    const file = path.join(MOBILE_DIR, rel);
    if (!file.startsWith(MOBILE_DIR)) { res.writeHead(403).end('forbidden'); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404'); return; }
      let body = buf;
      const isHtml = /\.html$/i.test(file);
      if (isHtml) {
        // 静态资源版本号带上文件修改时间：改了 m.js / m.css 立刻换链接，手机端不会抱着旧脚本不放
        const tag = (f) => { try { return Math.floor(fs.statSync(path.join(MOBILE_DIR, f)).mtimeMs / 1000).toString(36); } catch { return '0'; } };
        const ver = String(ctx.version);
        let html = body.toString('utf8');
        html = html.replace(/m\.css\?v=__V__/g, 'm.css?v=' + ver + '.' + tag('m.css'))
                   .replace(/m\.js\?v=__V__/g, 'm.js?v=' + ver + '.' + tag('m.js'))
                   .replace(/__V__/g, ver);
        body = Buffer.from(html, 'utf8');
      }
      const versioned = /[?&]v=[^&]+/.test(String(req.url || '')) && /\.(js|css)$/i.test(file);
      const headers = {
        'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'cache-control': versioned ? 'public, max-age=31536000, immutable' : 'no-store',
        'vary': 'Accept-Encoding',
      };
      if (body.length > 512 && String(req.headers['accept-encoding'] || '').includes('gzip') && /\.(html|js|css|svg|json)$/i.test(file)) {
        body = zlib.gzipSync(body, { level: 6 });
        headers['content-encoding'] = 'gzip';
      }
      headers['content-length'] = body.length;
      res.writeHead(200, headers);
      res.end(body);
    });
  }

  function lanUrls() {
    const urls = [];
    try {
      for (const list of Object.values(os.networkInterfaces())) {
        for (const ni of list || []) {
          if (ni.family === 'IPv4' && !ni.internal) urls.push(`http://${ni.address}:${mcfg.port}/`);
        }
      }
    } catch { /* noop */ }
    if (!urls.length) urls.push(`http://127.0.0.1:${mcfg.port}/`);
    return urls;
  }

  /* -------------------------------------------------- 交付文件访问白名单 */

  function normPath(p) {
    const abs = path.resolve(String(p || ''));
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }

  function deliverablePaths() {
    const list = [];
    for (const s of store.sessions.values()) {
      for (const turn of s.turns || []) {
        for (const d of turn.deliverables || []) {
          if (d && d.path) list.push(String(d.path));
        }
      }
    }
    return list;
  }

  const sepChar = process.platform === 'win32' ? '\\' : '/';

  function within(baseRaw, target) {
    const base = normPath(baseRaw);
    if (target === base) return true;
    const prefix = base.endsWith(sepChar) ? base : base + sepChar;
    return target.startsWith(prefix);
  }

  /* 电脑上的全部磁盘盘符：文件传输覆盖整台电脑的所有硬盘（Windows 下枚举 C~Z 中存在的盘符） */
  let driveCache = { at: 0, list: [] };
  function driveRoots() {
    if (process.platform !== 'win32') return [];
    if (Date.now() - driveCache.at < 15000) return driveCache.list;
    const list = [];
    for (let i = 67; i <= 90; i++) {
      const letter = String.fromCharCode(i);
      const root = letter + ':\\';
      try {
        const st = fs.statSync(root);
        if (st && st.isDirectory()) list.push({ name: letter + ' 盘', path: root, exists: true, drive: true });
      } catch { /* 没有这个盘符 */ }
    }
    driveCache = { at: Date.now(), list };
    return list;
  }

  /** 允许读取的范围：看板收集到的最终交付文件（及其目录）、电脑全部磁盘盘符，以及 config.mobile.fileRoots 指定的文件夹 */
  function isAllowedPath(abs) {
    let target;
    try { target = normPath(abs); } catch { return false; }
    for (const raw of deliverablePaths()) {
      if (within(raw, target)) return true;
    }
    for (const dr of driveRoots()) {
      if (within(dr.path, target)) return true;
    }
    for (const root of (mcfg.fileRoots || [])) {
      if (root && within(root, target)) return true;
    }
    return false;
  }

  function fileContentType(file) {
    const ext = path.extname(file).toLowerCase();
    if (IMAGE_EXT.has(ext)) return FILE_MIME[ext] || 'application/octet-stream';
    if (ext === '.pdf') return 'application/pdf';
    if (TEXT_EXT.has(ext)) return 'text/plain; charset=utf-8';
    return FILE_MIME[ext] || 'application/octet-stream';
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const ip = clientIp(req);
    if (security) security.begin(req, res, url);

    if (req.method === 'OPTIONS' && p.startsWith('/api/m/')) {
      const co = corsOrigin(req.headers.origin);
      if (co) {
        res.writeHead(204, {
          'access-control-allow-origin': co,
          'access-control-allow-headers': 'content-type, authorization',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-max-age': '600',
          'vary': 'Origin',
        });
      } else {
        res.writeHead(204);
      }
      return res.end();
    }

    if (p === '/api/m/ping') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      return jsonRes(res, 200, { ok: true, t: Date.now() });
    }

    /* ---------------- 远程控制（全部需要手机登录令牌 + 电脑端确认的会话令牌） ---------------- */
    if (p.startsWith('/api/m/remote/')) {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const rc = ctx.remote;
      if (!rc) return jsonRes(res, 503, { ok: false, error: '远程控制未启用' });
      // 解锁失败限制：同一来源 5 分钟内最多错 6 次
      const checkUnlockLimit = () => {
        const nowL = Date.now();
        unlockFails = unlockFails.filter((x) => nowL - x.t < 5 * 60 * 1000);
        return unlockFails.filter((x) => x.ip === clientIp(req)).length < 6;
      };
      const remoteErr = (e) => jsonRes(res, (e && e.status) || 500, { ok: false, error: (e && e.message) || '远程控制失败' });
      try {
        if (p === '/api/m/remote/request' && req.method === 'POST') {
          const raw = await readBody(req, 4 * 1024);
          let obj = {};
          try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
          const out = await rc.requestSession({
            device: obj.device || '手机端',
            ip: clientIp(req),
            ua: String(req.headers['user-agent'] || ''),
            viewOnly: !!obj.view_only,
          });
          if (security) {
            security.note(res, { cat: 'remote', action: 'remote.request', risk: 'warn', detail: { device: obj.device || '手机端', requestId: (out && out.id) || '', state: (out && (out.state || out.status)) || '' } });
            security.noteAlert(res, 'remote.request', `手机端发起远程控制请求（${obj.device || '手机端'}）`, { device: obj.device || '手机端' }, 'warn');
          }
          return jsonRes(res, 200, out);
        }
        if (p === '/api/m/remote/status') {
          const rid = String(url.searchParams.get('rid') || '');
          return jsonRes(res, 200, rc.statusForRequest(rid));
        }
        if (p === '/api/m/remote/wake' && req.method === 'POST') {
          const nowW = Date.now();
          let wakeInfo = null;
          if (!rc._lastWakeAt || nowW - rc._lastWakeAt > 1200) {
            rc._lastWakeAt = nowW;
            try { wakeInfo = await rc.wakeDisplay(false); } catch (e) { wakeInfo = null; }
          }
          if (security) security.note(res, { cat: 'remote', action: 'remote.wake', detail: { locked: !!(wakeInfo && wakeInfo.locked) } });
          return jsonRes(res, 200, {
            ok: true, woken: true, at: Date.now(),
            locked: !!(wakeInfo && wakeInfo.locked),
            desktop: (wakeInfo && wakeInfo.desktop) || '',
          });
        }
        if (p === '/api/m/remote/lockstate') {
          try {
            const w = await rc.lockState();
            return jsonRes(res, 200, { ok: true, locked: !!w.locked, desktop: w.desktop || '', sessionLocked: !!w.sessionLocked });
          } catch (e) { return jsonRes(res, 500, { ok: false, error: e.message || '无法读取锁屏状态' }); }
        }
        if (p === '/api/m/remote/clientlog' && req.method === 'POST') {
          try {
            const rawP = await readBody(req, 8 * 1024);
            let objP = {};
            try { objP = JSON.parse(rawP.toString('utf8') || '{}'); } catch { objP = {}; }
            const line = JSON.stringify({
              at: new Date().toISOString(), ip, ua: String(req.headers['user-agent'] || '').slice(0, 120),
              event: String(objP.event || '').slice(0, 60), detail: objP.detail || {},
            });
            try {
              fs.mkdirSync(rc.cacheDir, { recursive: true });
              fs.appendFileSync(path.join(rc.cacheDir, 'client.log'), line + '\n');
              const st = fs.statSync(path.join(rc.cacheDir, 'client.log'));
              if (st.size > 256 * 1024) { try { fs.renameSync(path.join(rc.cacheDir, 'client.log'), path.join(rc.cacheDir, 'client.log.1')); } catch { /* noop */ } }
            } catch { /* noop */ }
            return jsonRes(res, 200, { ok: true });
          } catch (e) {
            return jsonRes(res, 500, { ok: false, error: '日志写入失败' });
          }
        }
        if (p === '/api/m/remote/privacy' && req.method === 'GET') {
          return jsonRes(res, 200, Object.assign({ ok: true }, rc.privacyConfig()));
        }
        if (p === '/api/m/remote/privacy' && req.method === 'POST') {
          try {
            const rawP = await readBody(req, 4096);
            let objP = {};
            try { objP = JSON.parse(rawP.toString('utf8') || '{}'); } catch { throw apiErr(400, '请求格式无效'); }
            const cfg = rc.setPrivacyMode(objP.mode);
            return jsonRes(res, 200, Object.assign({ ok: true }, cfg));
          } catch (e) {
            return jsonRes(res, (e && e.status) || 500, { ok: false, error: (e && e.message) || '保存失败' });
          }
        }
        if (p === '/api/m/remote/privacy/image' && req.method === 'POST') {
          try {
            const rawP = await readBody(req, 12 * 1024 * 1024);
            let objP = {};
            try { objP = JSON.parse(rawP.toString('utf8') || '{}'); } catch { throw apiErr(400, '请求格式无效'); }
            rc.savePrivacyImage(objP.dataUrl);
            const cfg = rc.setPrivacyMode('image');
            return jsonRes(res, 200, Object.assign({ ok: true }, cfg));
          } catch (e) {
            return jsonRes(res, (e && e.status) || 500, { ok: false, error: (e && e.message) || '上传失败' });
          }
        }
        if (p === '/api/m/remote/pass/status') {
          return jsonRes(res, 200, { ok: true, saved: rc.hasSavedPcPassword() });
        }
        if (p === '/api/m/remote/pass/save' && req.method === 'POST') {
          const rawP = await readBody(req, 4 * 1024);
          let objP = {};
          try { objP = JSON.parse(rawP || '{}'); } catch { /* noop */ }
          const sp = String((objP && objP.password) || '');
          if (!sp) return jsonRes(res, 400, { ok: false, error: '请输入电脑密码' });
          rc.savePcPassword(sp);
          if (security) {
            security.note(res, { cat: 'remote', action: 'remote.pass.save', risk: 'alert', detail: { passwordLen: sp.length } });
            security.noteAlert(res, 'remote.pass_save', '手机端保存了电脑解锁密码（之后可免输入解锁电脑）', { ip }, 'alert');
          }
          return jsonRes(res, 200, { ok: true, saved: true });
        }
        if (p === '/api/m/remote/pass/clear' && req.method === 'POST') {
          rc.clearPcPassword();
          if (security) {
            security.note(res, { cat: 'remote', action: 'remote.pass.clear', risk: 'info' });
            security.noteAlert(res, 'remote.pass_clear', '手机端清除了电脑端保存的解锁密码', { ip }, 'warn');
          }
          return jsonRes(res, 200, { ok: true, saved: false });
        }
        if (p === '/api/m/remote/unlock-saved' && req.method === 'POST') {
          const ipS = clientIp(req);
          if (!checkUnlockLimit()) return jsonRes(res, 429, { ok: false, error: '解锁失败次数过多，请 5 分钟后再试' });
          if (!rc.hasSavedPcPassword()) return jsonRes(res, 404, { ok: false, error: '还没有保存电脑密码' });
          const ur2 = await rc.unlockUsingSaved();
          if (ur2 && ur2.unlocked) {
            unlockFails = [];
            if (security) {
              security.note(res, { cat: 'remote', action: 'remote.unlock_saved', risk: 'alert', detail: { ok: true } });
              security.noteAlert(res, 'remote.unlock_saved', '手机端使用已保存密码解锁电脑成功', { ip: ipS }, 'alert');
            }
            return jsonRes(res, 200, { ok: true, unlocked: true, locked: false, message: ur2.message || '电脑已解锁' });
          }
          unlockFails.push({ ip: ipS, t: Date.now() });
          if (security) {
            security.note(res, { cat: 'remote', action: 'remote.unlock_saved', risk: 'alert', detail: { ok: false, error: clip((ur2 && ur2.error) || '', 120) } });
            security.noteAlert(res, 'remote.unlock_saved', '手机端使用已保存密码解锁电脑失败', { ip: ipS }, 'warn');
          }
          return jsonRes(res, 403, { ok: false, locked: true, error: (ur2 && ur2.error) || '电脑解锁失败' });
        }
        if (p === '/api/m/remote/unlock' && req.method === 'POST') {
          const ipU = clientIp(req);
          if (!checkUnlockLimit()) return jsonRes(res, 429, { ok: false, error: '解锁失败次数过多，请 5 分钟后再试' });
          const rawU = await readBody(req, 4 * 1024);
          let objU = {};
          try { objU = JSON.parse(rawU || '{}'); } catch { /* noop */ }
          const pwd = String((objU && objU.password) || '');
          if (!pwd) return jsonRes(res, 400, { ok: false, error: '请输入电脑密码' });
          const ur = await rc.unlockPc(pwd);
          if (ur && ur.unlocked) {
            unlockFails = [];
            if (security) {
              security.note(res, { cat: 'remote', action: 'remote.unlock', risk: 'alert', detail: { ok: true } });
              security.noteAlert(res, 'remote.unlock', '手机端输入密码解锁电脑成功', { ip: ipU }, 'alert');
            }
            return jsonRes(res, 200, { ok: true, unlocked: true, locked: false, message: ur.message || '电脑已解锁' });
          }
          unlockFails.push({ ip: ipU, t: Date.now() });
          if (security) {
            security.note(res, { cat: 'remote', action: 'remote.unlock', risk: 'alert', detail: { ok: false, needSystemHelper: !!(ur && ur.need_system_helper), error: clip((ur && ur.error) || '', 120) } });
            security.noteAlert(res, 'remote.unlock', '手机端尝试输入密码解锁电脑失败', { ip: ipU }, 'warn');
          }
          return jsonRes(res, 403, {
            ok: false, locked: true,
            error: (ur && ur.error) || '电脑解锁失败',
            needSystemHelper: !!(ur && ur.need_system_helper),
          });
        }
        if (p === '/api/m/remote/h264' && req.method === 'GET') {
          // H.264 低延迟视频流（分段 MP4 直接喂给手机 MediaSource）：相对逐帧 JPEG 带宽降为几分之一，
          // 配合长连接推送、关键帧 1 秒和 200ms 分片，画面延迟从秒级降到数百毫秒。
          const sid = String(req.headers['x-remote-session'] || url.searchParams.get('sid') || '');
          if (!rc.validateSession(sid)) return jsonRes(res, 401, { ok: false, error: '远程控制会话已失效' });
          const ff = ffmpegExe();
          if (!ff) return jsonRes(res, 503, { ok: false, error: '电脑端缺少视频编码组件 ffmpeg' });
          const width = Math.max(480, Math.min(1920, Number(url.searchParams.get('w')) || 1280));
          const kbps = Math.max(80, Math.min(3000, Number(url.searchParams.get('kbps')) || 500));
          const fps = Math.max(5, Math.min(20, Number(url.searchParams.get('fps')) || 18));
          const useNvenc = hasNvenc(ff);
          const script = path.join(ROOT, 'bin', 'remote-h264.py');
          const pyExe = (typeof rc.pythonExe === 'function' && rc.pythonExe()) || 'C:/Python314/python.exe';
          const spawnArgs = [script, '--w', String(width), '--kbps', String(kbps), '--fps', String(fps),
            '--ffmpeg', ff, '--enc', useNvenc ? 'nvenc' : 'libx264'];
          let proc = null;
          let closed = false;
          let aliveTimer = null;
          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (aliveTimer) { clearInterval(aliveTimer); aliveTimer = null; }
            try { if (proc && !proc.killed) proc.kill(); } catch { /* noop */ }
          };
          res.writeHead(200, {
            'content-type': 'video/mp4',
            'cache-control': 'no-store, no-cache, must-revalidate',
            'pragma': 'no-cache',
            'expires': '0',
            'x-content-type-options': 'nosniff',
            'connection': 'keep-alive',
          });
          req.on('close', cleanup);
          res.on('close', cleanup);
          res.on('error', cleanup);
          try {
            proc = require('child_process').spawn(pyExe, spawnArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
          } catch (e) {
            console.log('[remote] H.264 编码启动失败：' + ((e && e.message) || e));
            cleanup();
            try { res.end(); } catch { /* noop */ }
            return;
          }
          proc.stdout.on('data', (chunk) => {
            if (closed) return;
            try {
              if (!res.write(chunk)) {
                try { proc.stdout.pause(); } catch { /* noop */ }
                res.once('drain', () => { try { if (!closed) proc.stdout.resume(); } catch { /* noop */ } });
              }
            } catch { cleanup(); }
          });
          proc.stderr.on('data', () => { /* 错误日志不刷屏 */ });
          proc.on('error', () => { cleanup(); try { if (!res.writableEnded) res.end(); } catch { /* noop */ } });
          proc.on('close', () => { cleanup(); try { if (!res.writableEnded) res.end(); } catch { /* noop */ } });
          aliveTimer = setInterval(() => {
            if (closed) return;
            if (!rc.validateSession(sid)) cleanup();
          }, 1000);
          if (aliveTimer.unref) aliveTimer.unref();
          return;
        }
        if (p === '/api/m/remote/stream' && req.method === 'GET') {
          // 推送式画面流：一个长连接持续把最新帧推给手机，不再每帧发一次请求，
          // 避免高延迟链路上每帧都要等一个来回，同时按手机下载速度背压，绝不堆积旧帧。
          const sid = String(req.headers['x-remote-session'] || url.searchParams.get('sid') || '');
          if (!rc.validateSession(sid)) return jsonRes(res, 401, { ok: false, error: '远程控制会话已失效' });
          const width = Math.max(480, Math.min(1920, Number(url.searchParams.get('w')) || 1920));
          const quality = Math.max(25, Math.min(90, Number(url.searchParams.get('q')) || 70));
          res.writeHead(200, {
            'content-type': 'application/x-hermes-frames',
            'cache-control': 'no-store, no-cache, must-revalidate',
            'pragma': 'no-cache',
            'expires': '0',
            'x-content-type-options': 'nosniff',
            'connection': 'keep-alive',
          });
          let closed = false;
          const markClosed = () => { closed = true; };
          req.on('close', markClosed);
          res.on('close', markClosed);
          res.on('error', markClosed);
          const waitDrain = () => new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              res.removeListener('drain', finish);
              res.removeListener('close', finish);
              res.removeListener('error', finish);
              resolve();
            };
            res.once('drain', finish);
            res.once('close', finish);
            res.once('error', finish);
          });
          let seq = 0;
          try {
            while (!closed) {
              if (!rc.validateSession(sid)) break;
              let f = null;
              try {
                f = await rc.getFrame(sid, width, quality);
              } catch (e) {
                if (e && e.status === 401) break;
                if (closed) break;
                await new Promise((r) => setTimeout(r, 120));
                continue;
              }
              if (closed) break;
              seq++;
              if (security) security.trackFrame(f.buf.length, sid);
              const metaBuf = Buffer.from(JSON.stringify(Object.assign({}, f.meta || {}, { seq, at: Date.now() })), 'utf8');
              const head = Buffer.alloc(16);
              head.writeUInt32BE(metaBuf.length, 0);
              head.writeUInt32BE(f.buf.length, 4);
              head.writeUInt32BE(seq, 8);
              head.writeUInt32BE(0, 12);
              res.write(head);
              res.write(metaBuf);
              const ok = res.write(f.buf);
              if (!ok) await waitDrain();
            }
          } catch (e) {
            console.log('[remote] 画面流结束：' + ((e && e.message) || e));
          }
          try { if (!res.writableEnded) res.end(); } catch { /* noop */ }
          return;
        }
        if (p === '/api/m/remote/frame') {
          const sid = String(req.headers['x-remote-session'] || '');
          const f = await rc.getFrame(sid, Number(url.searchParams.get('w') || 960), Number(url.searchParams.get('q') || 55));
          if (security) security.trackFrame(f.buf.length, sid);
          const headers = {
            'content-type': 'image/jpeg',
            'content-length': f.buf.length,
            'cache-control': 'no-store, no-cache, must-revalidate',
            'pragma': 'no-cache',
            'expires': '0',
            'x-content-type-options': 'nosniff',
            'x-remote-frame-w': String((f.meta && f.meta.w) || ''),
            'x-remote-frame-h': String((f.meta && f.meta.h) || ''),
            'x-remote-frame-ms': String((f.meta && f.meta.ms) || ''),
            'x-remote-frame-at': String(Date.now()),
            'x-remote-locked': (f.meta && f.meta.locked) ? '1' : '0',
          };
          res.writeHead(200, headers);
          return res.end(req.method === 'HEAD' ? undefined : f.buf);
        }
        if (p === '/api/m/remote/mode' && req.method === 'POST') {
          const rawM = await readBody(req, 4 * 1024);
          let objM = {};
          try { objM = JSON.parse(rawM || '{}'); } catch { /* noop */ }
          const sidM = String(req.headers['x-remote-session'] || objM.sid || '');
          const outM = rc.setViewOnly(sidM, !!objM.view_only);
          if (security) security.note(res, { cat: 'remote', action: 'remote.mode', detail: { viewOnly: !!outM.viewOnly } });
          return jsonRes(res, 200, outM);
        }
        if (p === '/api/m/remote/input' && req.method === 'POST') {
          const raw = await readBody(req, 16 * 1024);
          let obj = {};
          try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
          const sid = String(req.headers['x-remote-session'] || obj.sid || '');
          if (security) security.trackRemoteInput(obj);
          const out = await rc.sendInput(sid, obj);
          return jsonRes(res, 200, out);
        }
        if (p === '/api/m/remote/stop' && req.method === 'POST') {
          const raw = await readBody(req, 4 * 1024);
          let obj = {};
          try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
          const sid = String(req.headers['x-remote-session'] || obj.sid || '');
          if (security) security.note(res, { cat: 'remote', action: 'remote.stop', detail: { by: 'phone' } });
          if (rc.session && rc.session.token && crypto.timingSafeEqual(digest(sid), digest(rc.session.token))) {
            rc.stop('phone', '用户结束远程控制');
            return jsonRes(res, 200, { ok: true, state: 'stopped' });
          }
          if (rc.pending) {
            try { rc.deny(rc.pending.id); } catch (e) { /* noop */ }
          }
          return jsonRes(res, 200, { ok: true, state: 'stopped' });
        }
        return jsonRes(res, 404, { ok: false, error: '接口不存在' });
      } catch (e) {
        return remoteErr(e);
      }
    }

    if (p === '/api/m/health') {
      const apk = apkInfo();
      const expectCode = verCode(ctx.version);
      const versionConsistent = !!(apk.exists && apk.verified === true
        && String(apk.version || '') === String(ctx.version)
        && Number(apk.code || 0) === expectCode);
      return jsonRes(res, 200, {
        ok: true, app: 'hermes-taskops-mobile', version: ctx.version,
        versionConsistent,
        expectedCode: expectCode,
        urls: lanUrls(), externalUrl: mcfg.externalUrl || '',
        apk: apk.exists, apkInfo: apk,
        notes: notesFor(ctx.version),
      });
    }

    if (p === '/api/m/changelog') {
      return jsonRes(res, 200, { ok: true, version: ctx.version, sections: changelogSections().slice(0, 12) });
    }

    if (p === '/api/m/login' && req.method === 'POST') {
      refreshAuth();
      const nowMs = Date.now();
      if (globalFails.lockedUntil > nowMs) {
        return jsonRes(res, 429, { ok: false, error: '登录已暂时锁定，请稍后再试' });
      }
      const f = failures.get(ip);
      if (f && f.until > nowMs) return jsonRes(res, 429, { ok: false, error: '尝试次数过多，请稍后再试' });
      const raw = await readBody(req, 4 * 1024);
      let obj = {};
      try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
      const given = String((obj && obj.passcode) || '').trim();
      const ok = given && crypto.timingSafeEqual(digest(given), digest(authState.passcode));
      const country = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
      if (!ok) {
        const n = (f && f.until <= nowMs ? 0 : (f ? f.n : 0)) + 1;
        failures.set(ip, { n, until: n >= IP_LIMIT ? nowMs + IP_LOCK_MS : 0 });
        globalFails.times = globalFails.times.filter((t) => nowMs - t < GLOBAL_WINDOW_MS);
        globalFails.times.push(nowMs);
        if (globalFails.times.length >= GLOBAL_LIMIT) {
          globalFails.lockedUntil = nowMs + GLOBAL_LOCK_MS;
          globalFails.times = [];
          if (log) log(`[mobile] 口令错误过多（${GLOBAL_LIMIT} 次/10 分钟），登录锁定 ${GLOBAL_LOCK_MS / 60000} 分钟`);
        }
        if (log) log(`[mobile] 口令错误 ${ip}（第 ${n} 次）`);
        if (security) security.loginFailure(res, ip, n, IP_LIMIT);
        return jsonRes(res, 401, { ok: false, error: n >= IP_LIMIT ? '口令错误次数过多，已锁定 10 分钟' : '口令不正确' });
      }
      failures.delete(ip);
      if (log) log(`[mobile] 登录成功 ${ip}`);
      if (security) security.loginSuccess(res, ip, country);
      return jsonRes(res, 200, { ok: true, token, version: ctx.version });
    }

    if (p === '/apk') {
      let st;
      try { st = fs.statSync(APK_FILE); } catch { return jsonRes(res, 404, { ok: false, error: '安装包还没有生成' }); }
      const apkSec = security ? security.verifyApk(false) : null;
      if (security && apkSec && !apkSec.ok) {
        security.note(res, { cat: 'update', action: 'update.apk.blocked', risk: 'alert', detail: { reason: apkSec.message || '完整性校验失败', size: st.size } });
        return jsonRes(res, 503, { ok: false, error: '安装包完整性校验失败，已阻止下载' });
      }
      if (security) {
        security.note(res, {
          cat: 'update', action: 'update.apk.download', risk: 'info',
          detail: { file: 'HermesTaskOps.apk', size: st.size, version: (apkSec && apkSec.version) || '', sha256: (apkSec && apkSec.sha256) || '' },
        });
      }
      const cdName = encodeURIComponent('Hermes助手.apk');
      res.writeHead(200, {
        'content-type': 'application/vnd.android.package-archive',
        'content-length': st.size,
        'content-disposition': `attachment; filename="HERMES-assistant.apk"; filename*=UTF-8''${cdName}`,
        'cache-control': 'no-store, no-cache, must-revalidate',
        'pragma': 'no-cache',
        'expires': '0',
      });
      return fs.createReadStream(APK_FILE).pipe(res);
    }

    if (p === '/api/m/state') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      return jsonRes(res, 200, buildState(ctx, url.searchParams.get('session') || ''));
    }

    // 某个对话的全部历史对话（手机端向上翻看用；state 里只带最近两条，省流量）
    if (p === '/api/m/turns') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const sid = String(url.searchParams.get('session') || '').trim();
      if (!sid) return jsonRes(res, 400, { ok: false, error: '缺少对话编号' });
      const storeRef = ctx.store;
      let s = storeRef.sessions.get(sid);
      if (!s && typeof storeRef.ensureDialog === 'function') {
        try { storeRef.ensureDialog(sid); } catch { /* noop */ }
        s = storeRef.sessions.get(sid);
      }
      if (!s) return jsonRes(res, 404, { ok: false, error: '没有这个对话' });
      const turns = (Array.isArray(s.turns) ? s.turns : []).map(turnDetail);
      return jsonRes(res, 200, { ok: true, id: s.id, lastAnswer: fullAnswerOf(s), turns });
    }

    // 切换对话时只取这一个对话的详情（比整包 state 小很多，点开对话更快）
    if (p === '/api/m/session') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const sid = String(url.searchParams.get('id') || url.searchParams.get('session') || '').trim();
      if (!sid) return jsonRes(res, 400, { ok: false, error: '缺少对话编号' });
      const storeRef = ctx.store;
      let s = storeRef.sessions.get(sid);
      if (!s && typeof storeRef.ensureDialog === 'function') {
        try { storeRef.ensureDialog(sid); } catch { /* noop */ }
        s = storeRef.sessions.get(sid);
      }
      if (!s) return jsonRes(res, 404, { ok: false, error: '没有这个对话' });
      const nowMs = Date.now();
      const ses = sessionSummary(s);
      const turns = Array.isArray(s.turns) ? s.turns : [];
      const lt = turns.length ? turns[turns.length - 1].id : '';
      const recent = [];
      const run = [];
      for (const t of storeRef.tasks.values()) {
        if (t.hidden || t.sessionId !== sid) continue;
        if (t.status === 'running') {
          run.push({
            key: t.key, sessionId: sid, tool: t.tool || '', title: clip(t.title || '', 160),
            background: !!t.background, startedAt: t.startedAt || 0, awaitingPermission: !!t.awaitingPermission,
            progress: t.progress ? { pct: t.progress.pct, label: t.progress.label || '', etaMs: t.progress.etaMs == null ? null : t.progress.etaMs } : null,
          });
          continue;
        }
        if (!lt || t.turnId !== lt) continue;
        recent.push({
          key: t.key, tool: t.tool || '', title: clip(t.title || '', 100), status: t.status,
          startedAt: t.startedAt || 0, durationMs: t.durationMs || 0, background: !!t.background,
          awaitingPermission: !!t.awaitingPermission,
          progress: t.progress && t.progress.pct != null ? { pct: t.progress.pct } : null,
        });
      }
      recent.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
      ses.recentTasks = recent.slice(-6);
      const sum = storeRef.summary();
      return jsonRes(res, 200, {
        ok: true, id: sid, serverTime: nowMs, version: ctx.version,
        session: ses,
        detail: { id: sid, lastAnswer: fullAnswerOf(s), turns: turns.slice(-2).map(turnDetail) },
        turns: turns.map(turnDetail),
        running: run.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)),
        stats: { running: sum.running, done: sum.done, failed: sum.failed, sessions: sum.sessions, activeSessions: sum.activeSessions, uptimeMs: sum.uptimeMs, dbOk: sum.dbOk },
      });
    }

    if (p === '/api/m/stream') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const wantGzip = String(req.headers['accept-encoding'] || '').includes('gzip');
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...(wantGzip ? { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } : {}),
      });
      let sink = res;
      let gz = null;
      if (wantGzip) {
        gz = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
        gz.pipe(res);
        res.on('close', () => { try { gz.end(); } catch { /* noop */ } });
        sink = gz;
      }
      const write = (text) => {
        if (res.writableEnded || res.destroyed) return false;
        sink.write(text);
        if (gz) gz.flush();
        return true;
      };
      const sid = String(url.searchParams.get('session') || '').trim();
      let first = null;
      try { first = buildState(ctx, sid); } catch { /* noop */ }
      let firstJson = '';
      let firstCore = '';
      if (first) { firstCore = coreOf(first); firstJson = JSON.stringify(first); }
      write('retry: 1500\n\n');
      if (firstJson) write(`data: ${firstJson}\n\n`);
      const client = { write, res, session: sid, lastJson: firstJson, lastCore: firstCore, lastPush: Date.now() };
      streamClients.add(client);
      const drop = () => { clearInterval(ka); streamClients.delete(client); try { if (gz) gz.end(); } catch { /* noop */ } try { res.end(); } catch { /* noop */ } };
      const ka = setInterval(() => {
        try {
          if (!write(': ping\n\n')) drop();
        } catch { drop(); }
      }, 15000);
      res.on('error', drop);
      req.on('error', drop);
      req.on('close', drop);
      return;
    }

    if (p === '/api/m/thumb') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      let abs = '';
      const tp = String(url.searchParams.get('path') || '').trim();
      if (tp) {
        abs = path.resolve(tp);
        if (!isAllowedPath(abs)) return jsonRes(res, 403, { ok: false, error: '没有权限读取这个路径' });
        if (security && !secCheckPath(res, abs, { kind: 'thumb' })) return secBlocked(res);
      } else {
        const info = store.imageFileOf(url.searchParams.get('key') || '', Number(url.searchParams.get('i') || 0));
        if (!info || !info.file) return jsonRes(res, 404, { ok: false, error: '图片不存在' });
        abs = info.file;
      }
      let stT;
      try { stT = fs.statSync(abs); } catch { return jsonRes(res, 404, { ok: false, error: '图片不存在' }); }
      if (!stT.isFile()) return jsonRes(res, 400, { ok: false, error: '不是文件' });
      if (security) security.note(res, { cat: 'file', action: 'file.thumb', detail: { path: abs, size: stT.size, source: tp ? 'file' : 'task-image' } });
      const ext = path.extname(abs).toLowerCase();
      const origType = fileContentType(abs);
      const serveOrig = () => {
        res.writeHead(200, {
          'content-type': origType, 'content-length': stT.size,
          'cache-control': 'private, max-age=600', 'x-content-type-options': 'nosniff',
        });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(abs).pipe(res);
      };
      if (!IMAGE_EXT.has(ext) || ext === '.svg') return serveOrig();
      const w = Math.max(96, Math.min(1400, Math.round(Number(url.searchParams.get('w') || 360))));
      let out = null;
      try { out = await ensureThumb(abs, w); } catch { out = null; }
      if (!out) return serveOrig();
      let ost = null;
      try { ost = fs.statSync(out); } catch { /* noop */ }
      if (!ost || ost.size >= stT.size) return serveOrig();
      res.writeHead(200, {
        'content-type': 'image/jpeg', 'content-length': ost.size,
        'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff',
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(out).pipe(res);
    }

    if (p === '/api/m/image') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const hit = store.imageOf(url.searchParams.get('key') || '', Number(url.searchParams.get('i') || 0));
      if (!hit) return jsonRes(res, 404, { ok: false, error: '图片不存在' });
      const imgName = String(url.searchParams.get('name') || hit.name || 'image.png');
      const wantDl = url.searchParams.get('dl') === '1';
      if (security) security.note(res, { cat: 'file', action: 'file.image', detail: { name: imgName, download: wantDl, size: hit.buf.length } });
      const asciiImg = String(imgName || 'image.png').replace(/[^\x20-\x7E]/g, '_').replace(/["\\;\r\n]/g, '_');
      const imgHeaders = {
        'content-type': hit.mime || 'application/octet-stream',
        'content-length': hit.buf.length,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
        'content-disposition': `${wantDl ? 'attachment' : 'inline'}; filename="${asciiImg}"; filename*=UTF-8''${encodeURIComponent(imgName)}`,
      };
      res.writeHead(200, imgHeaders);
      return res.end(hit.buf);
    }

    if (p === '/api/m/fs') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const roots = driveRoots().map((d) => ({ name: d.name, path: d.path, exists: d.exists, drive: true }));
      for (const r of (mcfg.fileRoots || [])) {
        if (!r) continue;
        const abs = path.resolve(String(r));
        let exists = false;
        try { exists = fs.statSync(abs).isDirectory(); } catch { /* noop */ }
        roots.push({ name: path.basename(abs) || abs, path: abs, exists });
      }
      if (security) security.note(res, { cat: 'file', action: 'file.roots', detail: { roots: roots.map((r) => r.path).join(', ') } });
      return jsonRes(res, 200, { ok: true, roots });
    }

    if (p === '/api/m/doc/info' || p === '/api/m/doc/page') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const raw = String(url.searchParams.get('path') || '').trim();
      if (!raw) return jsonRes(res, 400, { ok: false, error: '缺少路径' });
      const abs = path.resolve(raw);
      if (!isAllowedPath(abs)) return jsonRes(res, 403, { ok: false, error: '没有权限读取这个路径' });
      const ext = path.extname(abs).toLowerCase();
      if (!DOC_EXT.has(ext)) return jsonRes(res, 400, { ok: false, error: '这种格式暂不支持在软件内预览' });
      let st;
      try { st = fs.statSync(abs); } catch { return jsonRes(res, 404, { ok: false, error: '文件不存在或已被移动' }); }
      if (!st.isFile()) return jsonRes(res, 400, { ok: false, error: '不是文件' });
      if (security && !secCheckPath(res, abs, { kind: 'file' })) return secBlocked(res);
      try {
        const src = await ensureDocPdf(abs);
        if (p === '/api/m/doc/info') {
          const info = await docPy(['info', src.pdf], 20000);
          if (security) security.note(res, { cat: 'file', action: 'doc.preview', detail: { path: abs, pages: info.pages, converted: src.converted } });
          return jsonRes(res, 200, {
            ok: true, pages: Math.max(0, Number(info.pages) || 0),
            kind: ext === '.pdf' ? 'pdf' : 'office', format: ext.replace('.', ''),
            name: path.basename(abs), size: st.size, mtime: st.mtimeMs,
            converted: src.converted, width: info.width || 0, height: info.height || 0,
          });
        }
        const page = Number(url.searchParams.get('p') || 0);
        if (!Number.isInteger(page) || page < 0 || page > 5000) return jsonRes(res, 400, { ok: false, error: '页码无效' });
        const width = Math.max(720, Math.min(1400, Number(url.searchParams.get('w')) || 1100));
        const img = path.join(docCacheDir, src.key + '-p' + page + '-w' + width + '.jpg');
        let need = true;
        try { need = !(fs.existsSync(img) && fs.statSync(img).size > 100 && fs.statSync(img).mtimeMs >= fs.statSync(src.pdf).mtimeMs); } catch { need = true; }
        if (need) await docQueued(() => docPy(['page', src.pdf, String(page), img, String(width)], 30000));
        const buf = await fs.promises.readFile(img);
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length, 'cache-control': 'private, max-age=3600' });
        res.end(buf);
        return;
      } catch (e) {
        const msg = (e && e.message) || '文档预览失败';
        if (p === '/api/m/doc/page') return jsonRes(res, 500, { ok: false, error: msg });
        return jsonRes(res, 500, { ok: false, error: '文档预览失败：' + msg });
      }
    }
    if (p === '/api/m/file' || p === '/api/m/dir') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const raw = String(url.searchParams.get('path') || '').trim();
      if (!raw) return jsonRes(res, 400, { ok: false, error: '缺少路径' });
      const abs = path.resolve(raw);
      if (!isAllowedPath(abs)) return jsonRes(res, 403, { ok: false, error: '没有权限读取这个路径' });
      const wantDownloadEarly = p === '/api/m/file' && url.searchParams.get('dl') === '1';
      if (security && !secCheckPath(res, abs, { kind: p === '/api/m/dir' ? 'dir' : 'file', download: wantDownloadEarly })) return secBlocked(res);
      let st;
      try { st = fs.statSync(abs); } catch { return jsonRes(res, 404, { ok: false, error: '文件不存在或已被移动' }); }
      if (p === '/api/m/dir') {
        if (!st.isDirectory()) return jsonRes(res, 400, { ok: false, error: '不是目录' });
        const nowD = Date.now();
        const hit = dirCacheMap.get(abs);
        if (hit && nowD - hit.at < 8000) {
          if (security) security.note(res, { cat: 'file', action: 'file.dir', detail: { path: abs, entries: (hit.data.entries || []).length, cached: true } });
          return jsonRes(res, 200, hit.data);
        }
        let names;
        try { names = await fs.promises.readdir(abs, { withFileTypes: true }); } catch (e) { return jsonRes(res, 500, { ok: false, error: String(e && e.message) }); }
        const entries = [];
        let cursor = 0;
        const worker = async () => {
          while (cursor < names.length) {
            const ent = names[cursor++];
            const full = path.join(abs, ent.name);
            const isDir = ent.isDirectory();
            let size = 0, mtime = 0;
            if (!isDir) {
              try { const s2 = await fs.promises.stat(full); size = s2.size; mtime = s2.mtimeMs || 0; } catch { continue; }
            }
            const ext = path.extname(ent.name).toLowerCase();
            entries.push({
              name: ent.name, dir: isDir, size, mtime, path: full,
              viewable: isDir || IMAGE_EXT.has(ext) || ext === '.pdf' || TEXT_EXT.has(ext) || !!FILE_MIME[ext],
            });
          }
        };
        await Promise.all(Array.from({ length: Math.min(16, names.length || 1) }, worker));
        entries.sort((a, b) => (Number(b.dir) - Number(a.dir)) || a.name.localeCompare(b.name, 'zh-CN'));
        const data = { ok: true, path: abs, name: path.basename(abs), entries: entries.slice(0, 500) };
        dirCacheMap.set(abs, { at: nowD, data });
        if (dirCacheMap.size > 200) dirCacheMap.delete(dirCacheMap.keys().next().value);
        if (security) security.note(res, { cat: 'file', action: 'file.dir', detail: { path: abs, entries: data.entries.length, cached: false } });
        return jsonRes(res, 200, data);
      }
      if (!st.isFile()) return jsonRes(res, 400, { ok: false, error: '不是文件' });
      if (st.size > MAX_FILE_BYTES) return jsonRes(res, 413, { ok: false, error: `文件太大（${Math.round(st.size / 1048576)} MB），请到电脑上查看` });
      const type = fileContentType(abs);
      const name = path.basename(abs);
      const wantDownload = wantDownloadEarly;
      if (security) security.note(res, {
        cat: 'file', action: wantDownload ? 'file.download' : 'file.preview',
        detail: { path: abs, size: st.size, download: wantDownload, ext: path.extname(abs).toLowerCase() },
      });
      const asciiName = String(name || 'file').replace(/[^\x20-\x7E]/g, '_').replace(/["\\;\r\n]/g, '_');
      res.writeHead(200, {
        'content-type': type,
        'content-length': st.size,
        'content-disposition': `${wantDownload ? 'attachment' : 'inline'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(abs).pipe(res);
    }

    if (p === '/api/m/tasks') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('limit') || 120)));
      const titles = new Map();
      for (const s of store.sessions.values()) titles.set(s.id, s.title || s.project || (s.shortId || ''));
      const out = [];
      for (let i = store.order.length - 1; i >= 0 && out.length < limit; i--) {
        const t = store.tasks.get(store.order[i]);
        if (!t || t.hidden) continue;
        out.push({
          key: t.key, sessionId: t.sessionId, sessionTitle: titles.get(t.sessionId) || '',
          tool: t.tool || '', title: clip(t.title || '', 110), status: t.status,
          startedAt: t.startedAt || 0, durationMs: t.durationMs || 0, background: !!t.background,
        });
      }
      return jsonRes(res, 200, { ok: true, tasks: out });
    }

    if (p === '/api/m/task') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const key = String(url.searchParams.get('key') || '');
      const t = store.tasks.get(key);
      if (!t) return jsonRes(res, 404, { ok: false, error: '任务已不在看板里' });
      const logs = (t.logs || []).slice(-40).map((l) => ({ at: l.at || 0, text: clip(l.text || '', 300) }));
      return jsonRes(res, 200, {
        ok: true,
        task: {
          key: t.key, tool: t.tool || '', title: t.title || '', sub: t.sub || '', status: t.status,
          startedAt: t.startedAt || 0, endedAt: t.endedAt || 0, durationMs: t.durationMs || 0,
          background: !!t.background, awaitingPermission: !!t.awaitingPermission,
          progress: t.progress || null,
          inputText: clip(t.inputText || '', 4000),
          outputText: clip(t.outputText || '', 8000),
          error: clip(t.error || '', 2000),
          images: (t.images || []).slice(0, 12).map((im) => ({ i: im.i, name: im.name || '', size: Number(im.size) || 0, mtime: Number(im.v) || 0 })),
          logs,
        },
      });
    }

    if (p === '/api/m/upload' && req.method === 'POST') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const raw = await readBody(req, 30 * 1024 * 1024);
      if (raw == null) return jsonRes(res, 413, { ok: false, error: '文件太大（最大 20 MB）' });
      let obj = {};
      try { obj = JSON.parse(raw || '{}'); } catch { return jsonRes(res, 400, { ok: false, error: '上传内容格式不对' }); }
      const rawName = String((obj && obj.name) || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 110) || 'file';
      const mime = String((obj && obj.mime) || '').slice(0, 120);
      let b64 = String((obj && obj.data) || '');
      const comma = b64.indexOf(',');
      if (/^data:/.test(b64) && comma >= 0) b64 = b64.slice(comma + 1);
      b64 = b64.replace(/\s+/g, '');
      if (!b64) return jsonRes(res, 400, { ok: false, error: '文件内容为空' });
      let buf;
      try { buf = Buffer.from(b64, 'base64'); } catch { return jsonRes(res, 400, { ok: false, error: '文件解码失败' }); }
      if (!buf.length) return jsonRes(res, 400, { ok: false, error: '文件内容为空' });
      if (buf.length > 20 * 1024 * 1024) return jsonRes(res, 413, { ok: false, error: '文件太大（最大 20 MB）' });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const dir = path.join(UPLOAD_ROOT, day);
      try { fs.mkdirSync(dir, { recursive: true }); } catch { /* noop */ }
      const id = crypto.randomBytes(8).toString('hex');
      const filePath = path.join(dir, id + '_' + rawName);
      try { await fs.promises.writeFile(filePath, buf); } catch (e) { return jsonRes(res, 500, { ok: false, error: '保存上传文件失败：' + ((e && e.message) || e) }); }
      const ext = path.extname(rawName).toLowerCase();
      const imageExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
      const kind = (mime.indexOf('image/') === 0 || imageExts.has(ext)) ? 'image' : 'file';
      if (security) security.note(res, { cat: 'message', action: 'message.upload', detail: { name: rawName, size: buf.length, mime, kind } });
      if (log) log(`[mobile] 手机上传附件 ${rawName}（${buf.length} 字节，${kind}）`);
      return jsonRes(res, 200, { ok: true, id, name: rawName, path: filePath, size: buf.length, mime, kind });
    }

    if (p === '/api/m/send' && req.method === 'POST') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const raw = await readBody(req, 16 * 1024);
      let obj = {};
      try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
      const text = String((obj && obj.text) || '').trim();
      if (text.length > 8000) return jsonRes(res, 400, { ok: false, error: '内容太长（最多 8000 字）' });
      const sessionId = String((obj && obj.session_id) || '').trim();
      const wantNew = !!(obj && obj.new_session);
      const branchFrom = String((obj && obj.branch_from) || '').trim();
      const cwd = String((obj && obj.cwd) || '').trim();
      const projectId = String((obj && obj.project_id) || '').trim();
      const title = String((obj && obj.title) || '').trim();
      const atts = [];
      if (Array.isArray(obj && obj.attachments)) {
        for (const a of obj.attachments.slice(0, 6)) {
          if (!a || typeof a !== 'object') continue;
          const ap = path.resolve(String(a.path || ''));
          if (!(ap === UPLOAD_ROOT || ap.startsWith(UPLOAD_ROOT + path.sep))) continue;
          try { if (!fs.statSync(ap).isFile()) continue; } catch { continue; }
          const nm = String(a.name || path.basename(ap)).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || path.basename(ap);
          const kd = String(a.kind || '').toLowerCase() === 'image' ? 'image' : 'file';
          atts.push({ path: ap, name: nm, mime: String(a.mime || '').slice(0, 120), kind: kd });
        }
      }
      if (atts.length > 5) return jsonRes(res, 400, { ok: false, error: '一次最多发送 5 个附件' });
      if (!text && !atts.length) return jsonRes(res, 400, { ok: false, error: '内容为空' });
      const hits = security ? security.scanMessage(text) : [];
      if (security) {
        security.note(res, {
          cat: 'message', action: 'message.send',
          risk: hits.length ? 'alert' : 'info',
          detail: {
            textLen: text.length,
            preview: security.maskText(clip(text, 600)),
            sessionId: sessionId || '',
            newSession: wantNew,
            matches: hits.map((h) => h.rule).join(','),
          },
        });
        for (const h of hits) {
          security.counters.messageAlerts++;
          security.noteAlert(res, h.rule, `手机提交的消息命中风险关键词：${h.label}`, { term: h.term, sessionId: sessionId || '' }, 'alert');
        }
      }
      if (branchFrom) {
        if (log) log(`[mobile] 新建子分支 ← ${branchFrom}（${text.length} 字）`);
        const br = await runBridge(cfg, 'branch', { session_id: branchFrom, title });
        if (!br.ok) return jsonRes(res, 502, br);
        const childId = String(br.session_id || '');
        const sent = await runBridge(cfg, 'send', { session_id: childId, text, new: false, attachments: atts });
        if (log) log(`[mobile] 分支结果：${sent.ok ? 'ok ' + childId.slice(-8) : (sent.error || '失败')}`);
        if (!sent.ok) return jsonRes(res, 502, { ok: false, error: sent.error || '分支已创建，但内容发送失败', session_id: childId, parent_session_id: branchFrom });
        return jsonRes(res, 200, { ok: true, session_id: childId, parent_session_id: branchFrom, branched: true, status: sent.status || '' });
      }
      if (log) log(`[mobile] 提交对话 → ${wantNew ? (projectId ? '项目新会话 ' + projectId : '新对话') : sessionId || '当前对话'}（${text.length} 字）`);
      const sendPayload = { session_id: sessionId, text, new: wantNew };
      if (atts.length) sendPayload.attachments = atts;
      if (wantNew) {
        if (cwd) sendPayload.cwd = cwd;
        if (projectId) sendPayload.project_id = projectId;
        if (title) sendPayload.title = title;
      }
      const result = await runBridge(cfg, 'send', sendPayload);
      if (log) log(`[mobile] 提交结果：${result.ok ? 'ok ' + (result.status || '') : (result.error || '失败')}`);
      if (security && result && result.session_id) security.note(res, { detail: { sessionId: result.session_id } });
      return jsonRes(res, result.ok ? 200 : 502, result);
    }

    if (p === '/api/m/rename' && req.method === 'POST') {
      if (!isAuthed(req, url)) return jsonRes(res, 401, { ok: false, error: '未登录' });
      const raw = await readBody(req, 4 * 1024);
      let obj = {};
      try { obj = JSON.parse(raw || '{}'); } catch { /* noop */ }
      const sid = String((obj && obj.session_id) || '').trim();
      const title = String((obj && obj.title) || '').trim();
      if (!sid) return jsonRes(res, 400, { ok: false, error: '缺少对话编号' });
      if (!title) return jsonRes(res, 400, { ok: false, error: '标题不能为空' });
      if (title.length > 80) return jsonRes(res, 400, { ok: false, error: '标题太长（最多 80 字）' });
      if (log) log(`[mobile] 重命名对话 ${sid.slice(-8)} → ${title}`);
      const result = await runBridge(cfg, 'rename', { session_id: sid, title });
      return jsonRes(res, result.ok ? 200 : 502, result);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return jsonRes(res, 405, { ok: false, error: 'method not allowed' });
    return serveStatic(req, res, p);
  });

  server.on('error', (err) => {
    if (log) log(`[mobile] 手机服务启动失败：${err && err.code} ${err && err.message}`);
  });

  server.listen(mcfg.port, mcfg.host, () => {
    const urls = lanUrls();
    if (mcfg.externalUrl) urls.push(mcfg.externalUrl);
    if (log) log(`[mobile] 手机看板 → ${urls.join('  ')}  （口令见 mobile.json）`);
  });
  return server;
}

module.exports = { startMobile, buildState, runBridge };
