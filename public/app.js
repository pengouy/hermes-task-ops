'use strict';
/* HERMES · TASK OPS — 前端 */

const $ = (s) => document.querySelector(s);
const el = {
  grid: $('#grid'), empty: $('#empty'), sessions: $('#sessions'), sesCount: $('#ses-count'),
  conn: $('#conn'), clock: $('#clock'), uptime: $('#uptime'), pulse: $('#pulse'),
  tickLine: $('#tick-line'), tickLog: $('#tick-log'), ticker: $('#ticker'), q: $('#q'),
  groups: $('#groups'), turns: $('#turns'), sysmon: $('#sysmon'),
  ctx: $('#ctx'), btnHidden: $('#btn-hidden'),
  ver: $('#ver'),
  mRun: $('#m-run'), mOk: $('#m-ok'), mErr: $('#m-err'), mSes: $('#m-ses'),
  cRunning: $('#c-running'), cBg: $('#c-bg'), cAgent: $('#c-agent'), cError: $('#c-error'),
  workbar: $('#workbar'), wbSes: $('#wb-ses'), wbK: $('#wb-k'), wbText: $('#wb-text'), wbWhen: $('#wb-when'),
  subbar: $('#subbar'), sbTabs: $('#sb-tabs'), sbBody: $('#sb-body'), sbCount: $('#sb-count'),
  growth: $('#growth'), growBadge: $('#grow-badge'),
  rcTarget: $('#rc-target'), rcActions: $('#rc-actions'), rcInput: $('#rc-input'),
  rcNew: $('#rc-new'), rcSend: $('#rc-send'), rcMsg: $('#rc-msg'),
};

const S = {
  tasks: new Map(), sessions: new Map(), stats: {}, serverStart: Date.now(),
  filter: 'all', sesFilter: null, query: '', grouped: false,
  follow: true, activeSession: null,
  dialogs: new Map(),  // dialogKey -> 合并后的对话框（见 buildDialogs）
  tally: new Map(),    // sessionId -> 实时任务计数
  cards: new Map(),    // key -> {root, refs, mode, logN}
  groups: new Map(),   // sessionId -> 会话分组区块
  turnEls: new Map(),  // turnId   -> 对话轮次区块
  turnOpen: new Map(), // turnId   -> 用户手动展开/折叠的覆盖值
  assetVer: null,       // 页面加载时服务端的前端资源版本，变了就自动刷新
  workKeys: new Set(),  // 有轮次或任务的对话框（dialogKey）；跟随模式不能落在空对话框上
  doneShown: new Set(), // 结束卡已经出现过的轮次（出过就保留）
  nextCheck: 0,         // 下一个「安静期」到点的时刻；到点要重新渲染一次，卡片才会出现
  doneCards: new Map(), // turnId -> 收工卡（每轮一张，复用 DOM 节点）
  doneUsed: new Set(),  // 本次渲染实际用到的收工卡，用完回收其余
  deliverCards: new Map(), // turnId -> 最终交付文件卡（放在收工卡右边）
  deliverUsed: new Set(),
  runs: new Map(),      // turnId -> 轮次索引（indexRuns 每次渲染重建）
  hidden: new Set(),    // 用户在左侧隐藏掉的对话框（dialogKey），存在 localStorage
  showHidden: false,    // 临时把隐藏的对话框也列出来
  growth: { loaded: false, events: [], stats: {}, daily: [], totals: {}, meta: {}, skills: [], profiles: [], days: [] },
  growthView: false,    // 主区域切到「成长轨迹」
  growthNew: 0,         // 没看成长页时新到的自我提升条数
  growthFocus: 'all',   // all | user | memory | skill:<name>
  subagents: [],        // 正在/刚跑完的子代理
  subFocus: null,       // 当前选中查看的子代理 id
  subbarSig: '',
  sidebar: { dialogs: [], projects: [], loaded: false, at: 0 }, // 左栏：Hermes 全部项目与全部对话
  prjState: {},          // projectId -> 展开/折叠（localStorage tv-prj-state）
  chat: { targetId: null, newSession: false, projectId: null, cwd: '', busy: false }, // 左栏直接发消息
  _railMsgTimer: null,
  dirty: true, pulse: new Array(60).fill(0),
};

/* ------------------------------------------------------------ 工具函数 */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * 耗时一律带单位：820ms / 3.4s / 2m 03s / 1h 12m 05s。
 * 冒号计时（1:02:03）在任务列表里要先想一下"这是分秒还是时分"，带单位不用想。
 * 只显示到两级，再细就是噪音。
 */
function dur(ms) {
  if (ms == null || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';

  const totalS = ms / 1000;
  // 59.99s 四舍五入后是 "60.0s"，不如直接进位到 1m 00s
  if (totalS < 10) return totalS.toFixed(2) + 's';
  if (totalS < 59.95) return totalS.toFixed(1) + 's';

  // 先取整到秒再拆，否则 59.95s 会拆成 "0m 59s" 而不是 "1m 00s"
  const whole = Math.round(totalS);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}
const hhmmss = (t) => new Date(t).toTimeString().slice(0, 8);
const STATUS_TXT = { running: '运行中', success: '已完成', error: '失败', blocked: '已阻止', cancelled: '已停止' };

/**
 * 会话显示名：优先用 Hermes 侧边栏里那个对话框的真实名字
 * （来自 ~/.claude/sessions 注册表），这样看板和对话框一一对得上。
 * 对方改名后注册表 1.5s 内同步，这里跟着变。
 */
function sesName(s) {
  if (!s) return '未知对话框';
  return s.title || s.project || '未命名对话框';
}

/**
 * 把会话合并成「对话框」。
 *
 * 同一个对话框会因为 resume / fork / 上下文压缩 / 报错重建 而换 sessionId，
 * 服务端已按「标题 + 目录」算好 dialogKey，这里按它归并：
 * 左侧一个对话框只出现一行，计数是它名下所有会话的和。
 */
function buildDialogs() {
  const byKey = new Map();
  for (const s of S.sessions.values()) {
    // oneshot 是 Hermes 的定时内部自检（例如“1+1?”），不当作对话框显示
    if (s.source === 'oneshot' || s.source === 'subagent') continue;
    const k = s.dialogKey || 's:' + s.id;
    let d = byKey.get(k);
    if (!d) {
      byKey.set(k, (d = {
        key: k, ids: [], head: s, lastActivityAt: 0,
        running: 0, ok: 0, error: 0,
        status: 'ended', todos: [], prompt: '', shortId: s.shortId,
      }));
    }
    d.ids.push(s.id);

    const c = S.tally.get(s.id) || { running: 0, ok: 0, error: 0 };
    d.running += c.running; d.ok += c.ok; d.error += c.error;

    // 代表这一行的是最近活跃、且还活着的那个会话
    const better =
      (s.alive ? 1 : 0) - (d.head.alive ? 1 : 0) ||
      (s.lastActivityAt || 0) - (d.head.lastActivityAt || 0);
    if (better > 0) d.head = s;

    if ((s.lastActivityAt || 0) > d.lastActivityAt) d.lastActivityAt = s.lastActivityAt || 0;
    // 状态取最"活"的那个：active > idle > ended
    const rank = { active: 3, idle: 2, ended: 1 };
    if ((rank[s.status] || 0) > (rank[d.status] || 0)) d.status = s.status;
    if ((s.todos || []).length) d.todos = s.todos;
    if (s.prompt && (s.lastActivityAt || 0) >= d.lastActivityAt) d.prompt = s.prompt;
  }
  for (const d of byKey.values()) {
    d.name = sesName(d.head);
    d.shortId = d.head.shortId;
    d.cur = false;      // 下面统一按服务端的当前对话框重新定，见 currentKey()
    d.dupes = d.ids.length;
    // 名下任一段会话在注册表里还是 busy，整个对话框就算醒着（绿灯的判据）
    d.live = d.ids.some((id) => { const s = S.sessions.get(id); return s && s.live === 'busy'; }) ? 'busy' : 'idle';
    // 子代理是独立子会话，不会出现在左侧会话表里；把它们的活跃状态挂到父对话框
    d.subRunning = (S.subagents || []).filter((x) =>
      x && d.ids.includes(x.parentId) &&
      (x.status === 'running' || x.status === 'stale' || x.status === 'lost')
    ).length;
  }
  S.dialogs = byKey;
  // 「当前」= 用户此刻在 Hermes 里正在用的那个对话框（服务端按提示词、注册表的忙闲跳变推断），
  // 跟看板「正在看哪个」是两回事：手动点选只改变看板的视图，不能改变「当前」。
  // 之前把它改成了「看板正在看的那个」，于是只要手动点选过任何对话框，
  // 你在 Hermes 里再切换，这里的「当前」就不动了。
  const cur = byKey.get(currentKey());
  if (cur) cur.cur = true;
  return byKey;
}

/**
 * 对话框的灯，唯一的判据 —— 左侧列表和分组视图的组头都走这里。
 *   busy   此刻有任务在跑（青色呼吸）
 *   active 对话框还开着、没任务在跑（绿）
 *   ended  已结束（灰）
 *   ''     空闲（灰）
 * 「开着」以注册表为准（live==='busy'），并且排在 ended 前面：session.status
 * 可能因为进程重启被标成 ended，而对话框其实一直开着，这时以注册表为准。
 * 以前两处各判各的，同一个对话框一边绿、一边灰。
 */
function lampOf(d, running, subRunning = 0) {
  if (running > 0 || subRunning > 0) return 'busy';
  if (d && d.live === 'busy') return 'active';
  if (d && d.status === 'ended') return 'ended';
  return '';
}

/** 某个对话框(或会话)对应的全部 sessionId 集合 */
function idsOf(idOrKey) {
  const d = S.dialogs.get(idOrKey);
  return d ? d.ids : [idOrKey];
}

/**
 * 从任务表实时统计每个会话的 运行/成功/失败。
 * 服务端也有一份，但前端这份跟着 tasks 一起更新，能保证
 * 「卡片显示已完成、左边灯还亮着」这种不一致不会出现。
 */
function retally() {
  const m = new Map();
  for (const t of S.tasks.values()) {
    if (t.hidden) continue;
    let a = m.get(t.sessionId);
    if (!a) m.set(t.sessionId, (a = { running: 0, ok: 0, error: 0 }));
    if (t.status === 'running') a.running++;
    else if (t.status === 'success') a.ok++;
    else a.error++;
  }
  S.tally = m;
}

/* ------------------------------------------------------------ SSE 连接 */
let es = null, retry = 0;
function connect() {
  setConn('wait', '连接中');
  try { es && es.close(); } catch {}
  es = new EventSource('/api/stream');
  es.onopen = () => {
    retry = 0; setConn('live', '在线');
    // 服务重启后 EventSource 会自动重连，但重连不会重放这期间的状态；
    // 特别是成长记录是启动后异步加载的，不重新取一次就会停在“读取中”。
    fetch('/api/state').then((r) => r.json()).then((d) => { apply(d); S.dirty = true; }).catch(() => {});
  };
  es.onmessage = (e) => {
    let batch; try { batch = JSON.parse(e.data); } catch { return; }
    for (const d of batch) apply(d);
    S.dirty = true;
  };
  es.onerror = () => {
    setConn('down', '已断开');
    try { es.close(); } catch {}
    retry = Math.min(retry + 1, 10);
    setTimeout(connect, 600 + retry * 400);
  };
}
function setConn(cls, txt) {
  el.conn.className = 'conn ' + cls;
  el.conn.querySelector('b').textContent = txt;
}

/** 服务端报来的前端资源版本：和页面加载时不一样，说明代码更新了，刷新自己 */
function checkAssetVer(v) {
  if (!v) return;
  if (S.assetVer == null) { S.assetVer = v; return; }
  if (v !== S.assetVer) location.reload();
}

function apply(d) {
  switch (d.type) {
    case 'ver': checkAssetVer(d.ver); break;
    case 'snapshot':
      checkAssetVer(d.assetVer);
      S.tasks.clear(); S.sessions.clear();
      for (const t of d.tasks) S.tasks.set(t.key, t);
      for (const s of d.sessions) S.sessions.set(s.id, s);
      S.stats = d.stats || {};
      S.subagents = Array.isArray(d.subagents) ? d.subagents : [];
      if (d.growth) {
        S.growth = d.growth;
        S.growth.events = (d.growth.events || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0));
      }
      setActive(d.activeSessionId);
      if (d.sys) paintSys(d.sys);
      S.serverStart = Date.now() - (d.stats ? d.stats.uptimeMs : 0);
      el.tickLog.innerHTML = '';
      (d.feed || []).forEach(pushFeed);
      for (const [k, c] of S.cards) { c.root.remove(); S.cards.delete(k); }
      for (const [k, g] of S.groups) { g.root.remove(); S.groups.delete(k); }
      for (const [k, g] of S.turnEls) { g.root.remove(); S.turnEls.delete(k); }
      break;
    case 'task': S.tasks.set(d.task.key, d.task); break;
    case 'task-remove': S.tasks.delete(d.key); break;
    case 'session': S.sessions.set(d.session.id, d.session); break;
    case 'session-remove': S.sessions.delete(d.id); break;
    case 'active': setActive(d.sessionId); break;
    case 'sys': paintSys(d.sys); break;
    case 'stats': S.stats = d.stats; break;
    case 'growth': {
      const ev = d.event;
      if (ev && ev.id) {
        const arr = S.growth.events;
        const i = arr.findIndex((x) => x.id === ev.id);
        if (i >= 0) arr[i] = ev;
        else {
          arr.push(ev);
          if (arr.length > 700) arr.shift();
          if (!S.growthView) S.growthNew++;
        }
        // 保持按时间从新到旧
        arr.sort((a, b) => (b.at || 0) - (a.at || 0));
      }
      if (d.stats) S.growth.stats = d.stats;
      if (d.daily) S.growth.daily = d.daily;
      if (d.agg) {
        S.growth.skills = d.agg.skills || [];
        S.growth.profiles = d.agg.profiles || [];
        S.growth.days = d.agg.days || [];
      }
      paintGrowthBadge();
      break;
    }
    case 'subagents':
      S.subagents = Array.isArray(d.subagents) ? d.subagents : [];
      break;
    case 'subagent': {
      if (!d.subagent || !d.subagent.id) break;
      const arr = S.subagents || (S.subagents = []);
      const i = arr.findIndex((x) => x.id === d.subagent.id);
      if (i >= 0) arr[i] = d.subagent; else arr.push(d.subagent);
      break;
    }
    case 'growth-all':
      if (d.growth) {
        S.growth = d.growth;
        S.growth.events = (d.growth.events || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0));
        S.growth.loaded = !!d.growth.loaded;
      }
      paintGrowthBadge();
      break;
    case 'feed': pushFeed(d.entry); S.pulse[S.pulse.length - 1]++; break;
  }
}

/* ---------------------------------------------- 跟随当前对话框 */
/**
 * 服务端会把「用户刚操作过的那个会话」标为 active。
 * 跟随模式下，看板自动切到那个对话框的任务 —— 你在 Hermes 里换个窗口发消息，
 * 这边就跟着切过去。
 */
function setActive(id) {
  if (!id || S.activeSession === id) return;
  S.activeSession = id;
  el.sessions._html = null;
  if (S.follow) flashFollow();
  S.dirty = true;
}

/**
 * 实际生效的会话过滤：手动点选 > 跟随。
 * 分组视图同样过滤 —— 开着跟随就是「只看当前对话框」，
 * 想同时盯几个窗口请关掉跟随。
 */
function activeFilter() {
  if (S.sesFilter) return S.sesFilter;
  if (S.follow) return followTarget();
  return null;
}

/**
 * 跟随模式下实际要看的对话框。
 * 「当前对话框」是服务端按最近的动静推断的，可能落在一个压根没有任务的对话框上
 * （注册表里登记了、但没有任何钩子事件）。那样跟随视图一张卡都没有，看起来就是
 * 「所有卡片丢了」。这时退到最近一次有活的那个对话框。
 */
/** 用户此刻在 Hermes 里正在用的对话框（dialogKey）。「当前」徽标和分组视图的置顶都用它 */
function currentKey() {
  const s = S.sessions.get(S.activeSession);
  return (s && s.dialogKey) || null;
}

function followTarget() {
  const id = S.activeSession;
  if (!id) return null;
  const s = S.sessions.get(id);
  const dk = s && s.dialogKey;
  if (!dk || S.workKeys.has(dk)) return id;
  let best = null, at = -1;
  for (const d of S.dialogs.values()) {
    if (!S.workKeys.has(d.key) || S.hidden.has(d.key)) continue;
    if ((d.lastActivityAt || 0) > at) { best = d; at = d.lastActivityAt || 0; }
  }
  return best ? best.key : id;
}

/**
 * 会话过滤器 → sessionId 集合。
 * 手动点选传来的是 dialogKey（一个对话框可能有多段会话），
 * 跟随传来的是单个 sessionId —— 也要扩成它所属对话框的全部会话，
 * 否则续聊之后历史任务会突然从视图里消失。
 */
function filterIds() {
  const f = activeFilter();
  if (!f) return null;
  if (S.dialogs.has(f)) return new Set(S.dialogs.get(f).ids);
  const s = S.sessions.get(f);
  const d = s && S.dialogs.get(s.dialogKey);
  return new Set(d ? d.ids : [f]);
}

function flashFollow() {
  const b = $('#btn-follow');
  b.classList.remove('jump'); void b.offsetWidth; b.classList.add('jump');
}

/* ------------------------------------------------------------ 事件流 */
function feedHTML(e) {
  const sid = e.sid ? e.sid.replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase() : '----';
  return `<div class="ev l-${esc(e.level || 'info')}"><span class="ts">${hhmmss(e.t)}</span><span class="sid">${esc(sid)}</span><span class="tx">${esc(e.text)}</span></div>`;
}
function pushFeed(e) {
  if (!e) return;
  el.tickLine.innerHTML = feedHTML(e);
  el.tickLog.insertAdjacentHTML('afterbegin', feedHTML(e));
  while (el.tickLog.childElementCount > 300) el.tickLog.lastElementChild.remove();
}

/* ------------------------------------------------------------ 卡片 */
function buildCard(t) {
  const root = document.createElement('article');
  root.className = 'card';
  root.innerHTML = `
    <div class="c-head">
      <span class="c-led"></span>
      <span class="c-tool"></span>
      <span class="c-tags"></span>
      <span class="c-time">0.0s</span>
    </div>
    <div class="c-title-row">
      <div class="c-title"></div>
      <span class="pk"></span>
      <span class="plabel"></span>
      <span class="peta"></span>
      <span class="pv"></span>
    </div>
    <div class="c-bar"><i></i></div>
    <pre class="log"></pre>
    <div class="shots"></div>
    <div class="io"><button data-m="out" class="on">输出</button><button data-m="in">输入</button></div>
    <div class="c-foot"><span class="proj"></span><span class="sid"></span><span class="done-at"></span><span class="st"></span></div>`;
  const c = {
    root, mode: 'out', logN: 0,
    led: root.querySelector('.c-led'), tool: root.querySelector('.c-tool'),
    tags: root.querySelector('.c-tags'), time: root.querySelector('.c-time'),
    title: root.querySelector('.c-title'),
    log: root.querySelector('.log'), shots: root.querySelector('.shots'), proj: root.querySelector('.proj'),
    sid: root.querySelector('.sid'), st: root.querySelector('.st'),
    doneAt: root.querySelector('.done-at'),
    bar: root.querySelector('.c-bar i'),
    pk: root.querySelector('.pk'), pv: root.querySelector('.pv'),
    plabel: root.querySelector('.plabel'), peta: root.querySelector('.peta'),
  };
  root.querySelector('.io').addEventListener('click', (ev) => {
    const b = ev.target.closest('button'); if (!b) return;
    c.mode = b.dataset.m;
    root.querySelectorAll('.io button').forEach((x) => x.classList.toggle('on', x === b));
    // 模式会影响卡片类名（图片区在输入模式下让位），类名只有 paint() 能写，所以整张重绘
    const cur = S.tasks.get(t.key);
    if (cur) paint(c, cur);
  });
  c.shots.addEventListener('click', (ev) => {
    const b = ev.target.closest('.shot'); if (!b) return;
    Light.open(t.key, Number(b.dataset.i));
  });
  return c;
}

/* ---------------------------------------------- 图片预览 */

const imgURL = (key, im) => `/api/image?key=${encodeURIComponent(key)}&i=${im.i}&v=${im.v || 0}`;

function fmtBytes(n) {
  if (!n) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

/**
 * 卡片里的图片区：铺满输出面板下面那块空白，一张图就一张大图，几张就按网格排。
 * 点一下放大。
 *
 * 只在图片清单变了才重建 DOM —— 每 200ms 就会重绘一次卡片，
 * 每次都换 innerHTML 的话图片会不停重新解码、闪烁。
 * 注意不在这里改卡片的 className：那是 paint() 一处说了算的，
 * 别处用 classList 加的类下一轮就被整串覆盖掉了。
 */
function paintShots(c, t) {
  const ims = t.images || [];
  const sig = ims.map((im) => im.i + ':' + im.name + ':' + im.size + ':' + (im.v || 0)).join('|');
  if (c._shots === sig) return;
  c._shots = sig;
  if (!ims.length) { c.shots.innerHTML = ''; return; }

  // 行列数：1 张占满；2 张并排；3–4 张 2×2；更多 3 列
  const n = ims.length;
  const cols = n === 1 ? 1 : n <= 4 ? 2 : 3;
  const rows = Math.ceil(n / cols);
  c.shots.style.setProperty('--cols', cols);
  c.shots.style.setProperty('--rows', rows);

  c.shots.innerHTML = ims.map((im) => {
    const dim = im.w && im.h ? `${im.w}×${im.h}` : '';
    const tip = [im.name, dim, fmtBytes(im.size)].filter(Boolean).join(' · ');
    return `<button type="button" class="shot" data-i="${im.i}" title="${esc(tip)} — 点击放大">
      <img src="${imgURL(t.key, im)}" alt="${esc(im.name)}" decoding="async" />
      <span class="shot-n">${esc(im.name)}</span>
    </button>`;
  }).join('');

  // 图标这类小图拉到铺满后用最近邻放大，边缘才清晰，而不是糊成一片
  for (const img of c.shots.querySelectorAll('img')) {
    const mark = () => { if (img.naturalWidth && img.naturalWidth <= 128) img.classList.add('px'); };
    if (img.complete) mark(); else img.addEventListener('load', mark, { once: true });
  }
}

/**
 * 大图查看器：滚轮缩放（以鼠标为中心）、拖拽平移、适应窗口、1:1、
 * 同一任务内多张图用 ←/→ 翻页，Esc 或点空白处关闭。
 */
const Light = (() => {
  const box = $('#lbox'), stage = $('#lbox-stage'), img = $('#lbox-img');
  const nm = $('#lbox-name'), dm = $('#lbox-dim'), pct = $('#lbox-pct'), cnt = $('#lbox-count');
  let key = null, idx = 0, list = [];
  let scale = 1, fit = 1, tx = 0, ty = 0, nat = { w: 0, h: 0 }, drag = null, moved = false;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function apply() {
    img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`;
    pct.textContent = Math.round(scale * 100) + '%';
    box.classList.toggle('zoomed', scale > fit * 1.001);
    // 只有图标这类小图放大后才用最近邻（边缘清晰）；普通图片放大还是平滑插值
    img.classList.toggle('px', nat.w > 0 && nat.w <= 128 && scale >= 2);
  }

  function fitView() {
    if (!nat.w) return;
    const r = stage.getBoundingClientRect();
    fit = Math.min((r.width - 32) / nat.w, (r.height - 32) / nat.h);
    scale = fit; tx = ty = 0;
    apply();
  }

  function actual() { scale = 1; tx = ty = 0; apply(); }

  /** 以舞台上某点为中心缩放，让那一点下面的像素不动 */
  function zoom(f, cx, cy) {
    const r = stage.getBoundingClientRect();
    const px = (cx == null ? r.left + r.width / 2 : cx) - (r.left + r.width / 2);
    const py = (cy == null ? r.top + r.height / 2 : cy) - (r.top + r.height / 2);
    const next = clamp(scale * f, Math.min(fit, 1) * 0.25, 64);
    const k = next / scale;
    tx = px - (px - tx) * k;
    ty = py - (py - ty) * k;
    scale = next;
    apply();
  }

  function show(i) {
    if (!list.length) return;
    idx = (i + list.length) % list.length;
    const im = list[idx];
    nat = { w: 0, h: 0 };
    img.style.visibility = 'hidden';
    img.onload = () => {
      nat = { w: img.naturalWidth, h: img.naturalHeight };
      img.style.width = nat.w + 'px';
      img.style.height = nat.h + 'px';
      img.style.visibility = '';
      fitView();
      dm.textContent = [nat.w + '×' + nat.h, fmtBytes(im.size)].filter(Boolean).join(' · ');
    };
    img.src = imgURL(key, im);
    nm.textContent = im.name;
    nm.title = im.file || im.name;
    cnt.textContent = list.length > 1 ? `${idx + 1} / ${list.length}` : '';
    box.classList.toggle('multi', list.length > 1);
  }

  function open(k, i, imgs) {
    const t = S.tasks.get(k);
    const pics = imgs && imgs.length ? imgs : (t && t.images) || [];
    if (!pics.length) return;
    key = k; list = pics;
    box.hidden = false;
    document.body.classList.add('lbox-on');
    show(Math.max(0, list.findIndex((im) => im.i === i)));
  }

  function close() {
    if (box.hidden) return;
    box.hidden = true;
    document.body.classList.remove('lbox-on');
    img.removeAttribute('src');
    key = null; list = [];
  }

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1.18 : 1 / 1.18, e.clientX, e.clientY);
  }, { passive: false });

  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, tx, ty };
    moved = false;
    box.classList.add('dragging');
  });
  addEventListener('mousemove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    tx = drag.tx + dx; ty = drag.ty + dy;
    apply();
  });
  addEventListener('mouseup', () => { drag = null; box.classList.remove('dragging'); });
  // 点图片以外的空白处关闭；拖动结束时那一下 click 不算
  stage.addEventListener('click', (e) => { if (!moved && e.target === stage) close(); });
  img.addEventListener('dblclick', () => { if (Math.abs(scale - fit) < 0.001) actual(); else fitView(); });
  addEventListener('resize', () => { if (!box.hidden) fitView(); });

  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) { if (e.target.id === 'lbox-bd') close(); return; }
    switch (b.dataset.a) {
      case 'zoom-in': zoom(1.3); break;
      case 'zoom-out': zoom(1 / 1.3); break;
      case 'fit': fitView(); break;
      case 'full': actual(); break;
      case 'open': if (list[idx]) window.open(imgURL(key, list[idx]), '_blank'); break;
      case 'close': close(); break;
      case 'prev': show(idx - 1); break;
      case 'next': show(idx + 1); break;
    }
  });

  return {
    open, close, isOpen: () => !box.hidden,
    key(e) {
      switch (e.key) {
        case 'Escape': close(); break;
        case 'ArrowLeft': show(idx - 1); break;
        case 'ArrowRight': show(idx + 1); break;
        case '+': case '=': zoom(1.3); break;
        case '-': case '_': zoom(1 / 1.3); break;
        case '0': fitView(); break;
        case '1': actual(); break;
        default: return false;
      }
      e.preventDefault();
      return true;
    },
  };
})();

function renderLog(c, t) {
  if (!t) return;

  // 切换输入/输出时把所有缓存和面板一起清掉再重绘。
  // 之前只清了 logN，_out 仍等于旧文本，导致切回"输出"时内容不刷新。
  if (c._mode !== c.mode) {
    c._mode = c.mode;
    c._in = null;
    c._out = null;
    c.logN = 0;
    c.log.textContent = '';
  }

  if (c.mode === 'in') {
    const txt = t.inputText || '(无输入)';
    if (c._in !== txt) { c._in = txt; c.log.innerHTML = TVColor.colorizeBlock(txt, 'out'); }
    c.log.scrollTop = 0;
    return;
  }
  c._in = null;
  const logs = t.logs || [];
  if (logs.length) {
    if (c.logN === 0) c.log.innerHTML = '';
    let appended = false;
    for (const l of logs) {
      if (l.n <= c.logN) continue;
      // 流式追加：只给新行上色，已渲染的不动
      c.log.insertAdjacentHTML('beforeend', TVColor.colorizeLine(l.text, l.s));
      const last = c.log.lastElementChild;
      if (last) last.classList.add('new');
      c.logN = l.n; appended = true;
    }
    while (c.log.childElementCount > 200) c.log.firstElementChild.remove();
    if (appended) c.log.scrollTop = c.log.scrollHeight;
  } else if (!t.outputText && t.plan && (t.plan.steps || []).length) {
    // 还没有任何输出的命令（典型是 `sleep 400; …` 这种等待型）以前是一片空白，
    // 看不出它在干嘛。命令本身就说明了要做哪几步，先把它显示出来顶上，
    // 真的输出一来就自动被覆盖。
    paintPlan(c, t);
  } else {
    c._plan = null;
    const txt = t.outputText || (t.status === 'running' ? '' : '(无输出)');
    if (c._out !== txt) { c._out = txt; c.log.innerHTML = TVColor.colorizeBlock(txt, 'out'); }
  }
}

/**
 * 没有输出时顶上的「步骤清单」。
 * 第一步是 sleep 的话按已耗时估算它走完没有，并给出剩余倒计时 ——
 * 这是这类任务唯一能确定的进度。
 */
function paintPlan(c, t) {
  const plan = t.plan;
  const el0 = Date.now() - t.startedAt;
  const waited = plan.waitMs ? Math.min(el0, plan.waitMs) : 0;
  const left = plan.waitMs ? Math.max(0, plan.waitMs - el0) : 0;
  const done = plan.waitMs ? (left === 0 ? 1 : 0) : 0;
  const running = t.status === 'running';

  const sig = [plan.steps.join('|'), done, running, Math.floor(left / 1000)].join('~');
  if (c._plan === sig) return;
  c._plan = sig;
  c._out = null;

  const rows = plan.steps.map((s, i) => {
    const isWait = i === 0 && plan.waitMs;
    let mark = '·', cls = 'pending', extra = '';
    if (!running) { mark = '·'; cls = 'pending'; }
    else if (i < done) { mark = '✓'; cls = 'done'; }
    else if (i === done) {
      mark = '▸'; cls = 'doing';
      if (isWait) extra = `<i class="pl-eta">剩余 ${esc(dur(left))}</i>`;
    }
    if (isWait && !running) { mark = '✓'; cls = 'done'; }
    return `<div class="pl-row ${cls}"><span class="pl-mk">${mark}</span><span class="pl-tx">${esc(s)}</span>${extra}</div>`;
  }).join('');

  const bar = plan.waitMs && running
    ? `<div class="pl-bar"><i style="width:${Math.round((waited / plan.waitMs) * 100)}%"></i></div>`
    : '';

  c.log.innerHTML = `<div class="plan">
    <div class="pl-head">${running ? '尚无输出 · 命令将依次执行' : '该命令没有输出'}</div>
    ${rows}${bar}
  </div>`;
}

const PROG_KIND = { percent: '进度', bytes: '下载', count: '计数', bar: '进度' };

function paintProgress(c, t) {
  const p = t.progress;
  if (!p) {
    // 徽标和百分比现在都在标题行上，任务没有进度时必须一起清掉 ——
    // 它们靠 :empty 隐藏，留着旧文本就会一直挂在标题旁边
    if (c._pw !== null) { c._pw = null; c.bar.style.width = ''; }
    if (c._pv !== '') { c._pv = ''; c.pv.textContent = ''; }
    if (c._pk !== '') { c._pk = ''; c.pk.textContent = ''; }
    if (c._plabel !== '') { c._plabel = ''; c.plabel.textContent = ''; }
    if (c._peta !== '') { c._peta = ''; c.peta.textContent = ''; }
    return;
  }
  const w = Math.round(p.pct * 10) / 10 + '%';
  if (c._pw !== w) { c._pw = w; c.bar.style.width = w; }
  const kind = PROG_KIND[p.kind] || '进度';
  if (c._pk !== kind) { c._pk = kind; c.pk.textContent = kind; }

  // 标题、「进度」徽标、百分比三者同一行 —— 扫一眼卡片顶部就读得到
  // 「这是什么任务、做到哪了」。说明文字（"12.8MB / 128MB" 之类）和剩余时间
  // 留在下面那行，免得把标题挤没。
  const val = Math.round(p.pct) + '%';
  if (c._pv !== val) { c._pv = val; c.pv.textContent = val; }
  const label = p.label && !/^\d+(\.\d+)?%$/.test(p.label) ? p.label : '';
  if (c._plabel !== label) { c._plabel = label; c.plabel.textContent = label; }

  const eta = t.status === 'running' && p.etaMs ? '剩余 ' + dur(p.etaMs) : '';
  if (c._peta !== eta) { c._peta = eta; c.peta.textContent = eta; }
}

function paint(c, t) {
  const r = c.root;
  // className 是整串覆盖的，所有状态类都必须在这里算出来。
  // 曾经有别的函数用 classList 往卡片上另加类，下一轮 paint 一盖就没了，
  // 而那个函数自己有缓存、不会再加回来 —— 别再那么干。
  const cls = 'card s-' + t.status + (t.progress ? ' has-prog' : '')
    + ((t.images || []).length ? ' has-shots' : '') + (c.mode === 'in' ? ' mode-in' : '');
  if (r.className !== cls) r.className = cls;
  if (c._tool !== t.tool) { c._tool = t.tool; c.tool.textContent = t.tool; }

  let tags = '';
  if (t.background) tags += '<span class="tag bg">后台</span>';
  if (t.kind === 'agent') tags += `<span class="tag agent">${esc(t.agentType || '子代理')}${t.childCount ? ' ·' + t.childCount : ''}</span>`;
  if (t.awaitingPermission && t.status === 'running') tags += '<span class="tag perm">待授权</span>';
  if (c._tags !== tags) { c._tags = tags; c.tags.innerHTML = tags; }

  if (c._title !== t.title) {
    c._title = t.title;
    c.title.textContent = t.title || t.tool;
    // 命令和路径不再单独占一行，挪到悬停提示里，需要细看就点“输入”
    c.title.title = t.sub ? `${t.title}\n${t.sub}` : t.title || '';
  }

  const s = S.sessions.get(t.sessionId);
  const proj = s ? sesName(s) : '';
  if (c._proj !== proj) { c._proj = proj; c.proj.textContent = proj; }
  const sid = (s && s.shortId) || '';
  if (c._sid !== sid) { c._sid = sid; c.sid.textContent = sid; }

  const st = (STATUS_TXT[t.status] || t.status) + (t.exitCode != null ? ` · 退出码 ${t.exitCode}` : '');
  if (c._st !== st) { c._st = st; c.st.textContent = st; }

  // 结束时刻（时:分:秒），紧挨着“已完成”或“失败”的左边。
  // 跑了多久看右上角的耗时，这里回答的是「什么时候完的」——
  // 回头翻一屏卡片时，这两个信息缺一不可。
  const doneAt = t.status === 'running' || !t.endedAt ? '' : hhmmss(t.endedAt);
  if (c._doneAt !== doneAt) {
    c._doneAt = doneAt;
    c.doneAt.textContent = doneAt;
    c.doneAt.title = doneAt ? '完成于 ' + new Date(t.endedAt).toLocaleString() : '';
  }

  c.time.textContent = t.status === 'running' ? dur(Date.now() - t.startedAt) : dur(t.durationMs);
  paintProgress(c, t);
  paintShots(c, t);
  renderLog(c, t);
  r.style.setProperty('--sweepH', r.offsetHeight + 'px');
}

/* ------------------------------------------------------------ 过滤 / 排序 */
function visible() {
  const q = S.query.toLowerCase();
  const sf = filterIds();
  const out = [];
  // 隐藏只影响「全部」视图；明确点选或正在跟随的对话框照常显示
  const hid = sf ? null : hiddenSessionIds();
  for (const t of S.tasks.values()) {
    if (t.hidden) continue;
    if (!S.sessions.has(t.sessionId)) continue;
    if (sf && !sf.has(t.sessionId)) continue;
    if (hid && hid.has(t.sessionId)) continue;
    switch (S.filter) {
      case 'running': if (t.status !== 'running') continue; break;
      case 'background': if (!t.background) continue; break;
      case 'agent': if (t.kind !== 'agent') continue; break;
      case 'error': if (t.status !== 'error' && t.status !== 'blocked' && t.status !== 'cancelled') continue; break;
    }
    if (q) {
      const hay = (t.title + ' ' + t.sub + ' ' + t.tool + ' ' + (t.outputText || '')).toLowerCase();
      if (!hay.includes(q)) continue;
    }
    out.push(t);
  }
  out.sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1, br = b.status === 'running' ? 0 : 1;
    if (ar !== br) return ar - br;
    return ar === 0 ? b.startedAt - a.startedAt : (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt);
  });
  return out.slice(0, 200);
}

/* ------------------------------------------------------------ 渲染 */
/** 取得(或复用)一张卡片，并画好 */
function cardFor(t, keep) {
  keep.add(t.key);
  let c = S.cards.get(t.key);
  if (!c) { c = buildCard(t); S.cards.set(t.key, c); }
  paint(c, t);
  return c;
}

/** 把一批卡片按顺序摆进某个容器 */
function layout(container, cards) {
  let prev = null;
  for (const c of cards) {
    const want = prev ? prev.root.nextSibling : container.firstChild;
    if (c.root !== want) container.insertBefore(c.root, want);
    prev = c;
  }
}

function renderFlat(list, keep) {
  layout(el.grid, list.map((t) => cardFor(t, keep)));
}

/**
 * 按「对话轮次」分区：每次提问是一段，历史全部保留。
 * 最新那一段自动展开，之前的自动折叠 —— 点标题栏可展开回看。
 */
/**
 * 当前视图范围内有哪些对话框（跟随 / 手动选中 / 隐藏都在这里生效）。
 * 轮次块和收工卡的存废只看这个，不看任务筛选条和搜索框。
 */
function scopeSessionIds() {
  const sf = filterIds();
  const hid = sf ? null : hiddenSessionIds();
  const out = new Set();
  for (const s of S.sessions.values()) {
    if (sf && !sf.has(s.id)) continue;
    if (hid && hid.has(s.id)) continue;
    out.add(s.id);
  }
  return out;
}

function renderTurns(list, keep) {
  // 轮次元信息：会话里记了提示词和起止时间，没记的（早于安装）退化成占位
  const meta = new Map();
  for (const s of S.sessions.values()) for (const tn of s.turns || []) meta.set(tn.id, tn);

  // 任务按轮次归组 —— 这是「筛选之后」的任务，只决定每个块里画哪些任务卡。
  // 如果任务的 turnId 指向另一个会话的轮次（历史 fork 复制导致），把它归到
  // 本会话的兜底轮次，绝不能画到别的会话的标题下面。
  const byT = new Map();
  for (const t of list) {
    const tn = t.turnId && meta.get(t.turnId);
    const k = tn && tn.sessionId === t.sessionId ? t.turnId : t.sessionId + '#0';
    if (!byT.has(k)) byT.set(k, []);
    byT.get(k).push(t);
  }

  // 当前视野里是否不止一个对话框；是的话每个轮次标题都要标出会话名
  const dialogsInView = new Set();
  for (const id of byT.keys()) {
    const tn = meta.get(id);
    const s = S.sessions.get(tn ? tn.sessionId : id.slice(0, id.lastIndexOf('#')));
    dialogsInView.add(s ? (s.dialogKey || 's:' + s.id) : 's:' + id);
  }
  const multi = dialogsInView.size > 1;

  // 轮次块的集合 = 范围内所有「真实存在的轮次」，与筛选条、搜索、200 条上限无关。
  // 以前块只从「有任务可显示」的轮次生出来，于是：
  //   · 新一轮刚发出提示词、还没有任务时，这一轮根本没有块，看不出已经开新一轮了；
  //   · 切到「运行中」「后台」等筛选，上一轮没有匹配的任务，整块连同它的收工卡一起没了。
  // 一轮是否存在、是否已经收工，跟要显示哪些任务是两回事。
  const scope = scopeSessionIds();
  for (const r of S.runs.values()) {
    if (scope.has(r.turn.sessionId) && !byT.has(r.turn.id)) byT.set(r.turn.id, []);
  }

  /** 轮次自己的时间。没有元信息时用它名下任务的最新时间兜底 ——
   *  以前一律当 0，导致这些轮次永远沉在最底下，哪怕它才刚刚发生。 */
  const turnAt = (id) => {
    const tn = meta.get(id);
    if (tn && tn.startedAt) return tn.startedAt;
    let m = 0;
    for (const t of byT.get(id) || []) m = Math.max(m, t.endedAt || t.startedAt || 0);
    return m;
  };

  /** 这一轮属于哪个对话框，以及那个对话框最后一次活动是什么时候 */
  const dialogAt = (id) => {
    const s = S.sessions.get(id.slice(0, id.lastIndexOf('#')));
    const d = s && S.dialogs.get(s.dialogKey);
    return (d ? d.lastActivityAt : (s && s.lastActivityAt)) || turnAt(id);
  };

  // 先按「对话框最后的时间点」从新到旧，同一个对话框内部再按轮次从新到旧。
  // 这样同一个对话框的若干轮永远连在一起，不会被别的对话框插进来。
  const order = [...byT.keys()].sort((a, b) => (dialogAt(b) - dialogAt(a)) || (turnAt(b) - turnAt(a)));
  const latest = order[0];

  const live = new Set(order);
  for (const [id, g] of S.turnEls) if (!live.has(id)) { g.root.remove(); S.turnEls.delete(id); }

  let prev = null;
  for (const id of order) {
    let g = S.turnEls.get(id);
    if (!g) {
      const root = document.createElement('section');
      root.className = 'grp';
      root.innerHTML = `<div class="grp-head">
          <span class="grp-caret">▶</span><span class="dot"></span>
          <span class="grp-ses"></span><span class="grp-seq"></span><span class="grp-prompt"></span>
          <span class="grp-sum"></span><span class="grp-when"></span>
        </div>
        <div class="grp-work" hidden>
          <span class="gw-k"></span><div class="gw-text"></div><button type="button" class="gw-more" hidden></button>
        </div>
        <div class="gw-list"></div>
        <div class="grid"></div>`;
      g = { root, caret: root.querySelector('.grp-caret'), seq: root.querySelector('.grp-seq'),
            ses: root.querySelector('.grp-ses'),
            prompt: root.querySelector('.grp-prompt'), sum: root.querySelector('.grp-sum'),
            when: root.querySelector('.grp-when'), grid: root.querySelector('.grid'),
            work: root.querySelector('.grp-work'), workK: root.querySelector('.gw-k'),
            workText: root.querySelector('.gw-text'), workMore: root.querySelector('.gw-more'),
            workList: root.querySelector('.gw-list') };
      root.querySelector('.grp-head').addEventListener('click', () => {
        S.turnOpen.set(id, !isTurnOpen(id, id === latest));
        S.dirty = true; render();
      });
      const toggleWork = (e) => {
        e.stopPropagation();
        g.root.classList.toggle('work-open');
      };
      g.workText.addEventListener('click', toggleWork);
      g.workMore.addEventListener('click', toggleWork);
      S.turnEls.set(id, g);
    }

    const tasks = byT.get(id);
    const tn = meta.get(id);
    const rrun = S.runs.get(id);
    // 摘要数字用这一轮的全部任务，不用筛选后的 —— 否则切个筛选，数字就跟着乱变
    const full = rrun ? rrun.tasks : tasks;
    const run = full.filter((t) => t.status === 'running').length;
    const ok = full.filter((t) => t.status === 'success').length;
    const err = full.length - run - ok;
    const open = isTurnOpen(id, id === latest);

    const settled = !!(rrun && rrun.settled);
    const cls = 'grp' + (run ? ' busy live' : id === latest ? ' live' : '') + (open ? '' : ' collapsed')
      + (!open && settled ? ' has-done' : '');
    if (g.root.className !== cls) g.root.className = cls;

    const rr = S.runs.get(id);
    const seqTxt = rr ? runLabel(rr, true) : '早先';
    if (g._seq !== seqTxt) { g._seq = seqTxt; g.seq.textContent = seqTxt; }

    const s = S.sessions.get(tasks.length ? tasks[0].sessionId : id.slice(0, id.lastIndexOf('#')));
    const sesTxt = multi && s ? sesName(s) : '';
    if (g._ses !== sesTxt) { g._ses = sesTxt; g.ses.textContent = sesTxt; g.ses.hidden = !sesTxt; }
    const pr = tn ? tn.prompt : sesName(s) + ' · 安装监控前的任务';
    if (g._pr !== pr) { g._pr = pr; g.prompt.textContent = pr; g.prompt.title = pr; }

    // agent 正在工作的内容：这条轮次最新的思考/说明，展开可看整轮记录
    const notes = (tn && Array.isArray(tn.notes)) ? tn.notes : [];
    const lastNote = notes.length ? notes[notes.length - 1] : null;
    // 这一轮的最新思考已经在顶部工作条里显示，块内不再重复；历史轮次才在块内留一条
    const hideWork = id === latest;
    if (lastNote && !hideWork) {
      g.work.hidden = false;
      const wk = lastNote.kind === 'think' ? '思考' : '说明';
      if (g.workK.textContent !== wk) g.workK.textContent = wk;
      if (g.workText.textContent !== lastNote.text) {
        g.workText.textContent = lastNote.text;
        g.workText.title = lastNote.text;
      }
      g.workMore.hidden = notes.length <= 1;
      const mtxt = `${notes.length} 条`;
      if (g.workMore.textContent !== mtxt) g.workMore.textContent = mtxt;
      const sig = notes.map((n) => n.id + ':' + (n.text || '').length).join('|');
      if (g._noteSig !== sig) {
        g._noteSig = sig;
        g.workList.innerHTML = notes.slice().reverse().map((n) =>
          `<div class="gw-item"><time>${hhmmss(n.at)}</time><p>${esc(n.text)}</p></div>`).join('');
      }
    } else {
      g.work.hidden = true;
      g.root.classList.remove('work-open');
      g._noteSig = '';
      if (g.workList.innerHTML) g.workList.innerHTML = '';
    }

    const sum = `<span class="r">运行 ${run}</span><span class="o">成功 ${ok}</span><span class="e">异常 ${err}</span>`;
    if (g._sum !== sum) { g._sum = sum; g.sum.innerHTML = sum; }

    const when = tn ? new Date(tn.startedAt).toTimeString().slice(0, 5) + (tn.endedAt ? ' · ' + dur(tn.endedAt - tn.startedAt) : '') : '';
    if (g._when !== when) { g._when = when; g.when.textContent = when; }

    if (open) {
      const cards = tasks.map((t) => cardFor(t, keep));
      // 这一轮收工了就在最前面放它自己的收工卡；下一轮开始不影响这一张
      if (settled) {
        cards.unshift({ root: doneCardFor(rrun) });
        if ((rrun.turn.deliverables || []).length) cards.splice(1, 0, { root: deliverCardFor(rrun) });
      }
      layout(g.grid, cards);
    } else {
      // 折叠的轮次不渲染任务卡（DOM 摘下但缓存保留，展开时原样插回）。
      // 收完工的轮次折叠后仍然露出它的收工卡 —— 新一轮开始会把旧的折起来，
      // 但上一次跑了什么、结果如何，应该一直看得见。
      for (const t of tasks) {
        keep.add(t.key);
        const c = S.cards.get(t.key);
        if (c && c.root.parentNode) c.root.remove();
      }
      if (settled) {
        const end = [{ root: doneCardFor(rrun) }];
        if ((rrun.turn.deliverables || []).length) end.push({ root: deliverCardFor(rrun) });
        layout(g.grid, end);
      }
    }

    // 这一轮有任务、但被筛选条/搜索挡住了：块还在，头部说清楚，免得以为任务丢了
    const hiddenN = full.length - tasks.length;
    const note = tasks.length === 0 && full.length > 0 ? `筛选后无匹配 · 共 ${full.length} 个任务`
      : tasks.length === 0 ? '正在进行 · 尚无任务' : '';
    if (g._note !== note) { g._note = note; g.root.dataset.note = note; }
    const flt = hiddenN > 0 && tasks.length > 0 ? ` · 另有 ${hiddenN} 个被筛掉` : '';
    if (g._flt !== flt) { g._flt = flt; g.root.dataset.flt = flt; }

    const want = prev ? prev.root.nextSibling : el.turns.firstChild;
    if (g.root !== want) el.turns.insertBefore(g.root, want);
    prev = g;
  }
}

function isTurnOpen(id, isLatest) {
  return S.turnOpen.has(id) ? S.turnOpen.get(id) : isLatest;
}

/** 分组视图：每个对话框(会话)一个区块，便于同时盯多个窗口 */
function renderGrouped(list, keep) {
  // 按对话框归组，而不是按 sessionId —— 续聊过的对话框否则会裂成好几块
  const byS = new Map();
  for (const t of list) {
    const s = S.sessions.get(t.sessionId);
    const k = (s && s.dialogKey) || t.sessionId;
    if (!byS.has(k)) byS.set(k, []);
    byS.get(k).push(t);
  }
  const curKey = currentKey();
  const order = [...byS.keys()].sort((a, b) => {
    if (S.follow) {                       // 跟随模式下当前对话框永远排第一
      if (a === curKey) return -1;
      if (b === curKey) return 1;
    }
    const da = S.dialogs.get(a), db = S.dialogs.get(b);
    return (db ? db.lastActivityAt : 0) - (da ? da.lastActivityAt : 0);
  });

  const live = new Set(order);
  for (const [id, g] of S.groups) if (!live.has(id)) { g.root.remove(); S.groups.delete(id); }

  let prevGroup = null;
  for (const dk of order) {
    let g = S.groups.get(dk);
    if (!g) {
      const root = document.createElement('section');
      root.className = 'grp';
      root.innerHTML = `<div class="grp-head">
          <span class="dot"></span><span class="grp-name"></span><span class="grp-id"></span>
          <span class="grp-sum"></span>
        </div><div class="grid"></div>`;
      g = { root, name: root.querySelector('.grp-name'), id: root.querySelector('.grp-id'),
            sum: root.querySelector('.grp-sum'), grid: root.querySelector('.grid') };
      S.groups.set(dk, g);
    }
    const d = S.dialogs.get(dk);
    const tasks = byS.get(dk);
    const run = tasks.filter((t) => t.status === 'running').length;
    const ok = tasks.filter((t) => t.status === 'success').length;
    const err = tasks.length - run - ok;

    // 组头的灯同样只跟着"真的有任务在跑"，跑完就停
    // 绿灯同左侧：要求对话框在注册表里确实还开着，不能只看「近期有过活动」
    const cls = 'grp ' + lampOf(d, run);
    if (g.root.className !== cls) g.root.className = cls;
    const nm = (d && d.name) || '未知对话框';
    if (g._nm !== nm) { g._nm = nm; g.name.textContent = nm; }
    const sid4 = (d && d.shortId) || '';
    if (g._id !== sid4) { g._id = sid4; g.id.textContent = sid4; }
    const sum = `<span class="r">运行 ${run}</span><span class="o">成功 ${ok}</span><span class="e">异常 ${err}</span>`;
    if (g._sum !== sum) { g._sum = sum; g.sum.innerHTML = sum; }

    // 这个对话框的所有轮次从新到旧排；每一轮：它自己的收工卡（如果收工了）+ 它的任务卡。
    // 不管任务筛选条挡掉了多少，已收工的轮次永远保留自己的那张卡。
    const runs = [...S.runs.values()].filter((r) => r.dk === dk).sort((a, b) => b.turn.startedAt - a.turn.startedAt);
    const byTurn = new Map();
    for (const t of tasks) {
      const k = t.turnId || '';
      if (!byTurn.has(k)) byTurn.set(k, []);
      byTurn.get(k).push(t);
    }
    const cards = [];
    const seen = new Set();
    for (const r of runs) {
      seen.add(r.turn.id);
      if (r.settled) {
        cards.push({ root: doneCardFor(r) });
        if ((r.turn.deliverables || []).length) cards.push({ root: deliverCardFor(r) });
      }
      for (const t of byTurn.get(r.turn.id) || []) cards.push(cardFor(t, keep));
    }
    // 没有轮次信息的老任务（早于安装监控）放在最后
    for (const [k, list] of byTurn) if (!seen.has(k)) for (const t of list) cards.push(cardFor(t, keep));
    layout(g.grid, cards);

    const want = prevGroup ? prevGroup.root.nextSibling : el.groups.firstChild;
    if (g.root !== want) el.groups.insertBefore(g.root, want);
    prevGroup = g;
  }
}

function paintGrowthBadge() {
  const b = el.growBadge;
  if (b) {
    b.hidden = S.growthNew <= 0;
    b.textContent = S.growthNew > 99 ? '99+' : String(S.growthNew);
  }
  const btn = $('#btn-growth');
  if (btn) btn.classList.toggle('active', S.growthView);
}

/** 从成长页回到任务视图；所有“要去看别的界面”的动作都走这里 */
function exitGrowth() {
  if (!S.growthView) return;
  S.growthView = false;
  S.growthNew = 0;
  S._growthSig = '';
  if (el.growth) el.growth.hidden = true;
  S.dirty = true;
  render();
}

/** 当前视野里最值得看的“agent 正在做什么”：优先运行中轮次的思考，其次最近一条 */
function latestWorkInScope(list) {
  const scope = scopeSessionIds();
  const pick = (runningOnly) => {
    let best = null;
    for (const id of scope) {
      const s = S.sessions.get(id);
      if (!s) continue;
      const active = s.turnStatus === 'working';
      for (const tn of s.turns || []) {
        const notes = tn.notes || [];
        if (!notes.length) continue;
        const running = tn.status === 'running' || active;
        if (runningOnly && !running) continue;
        const n = notes[notes.length - 1];
        if (!best || (n.at || 0) > (best.n.at || 0)) best = { s, tn, n, running };
      }
    }
    return best;
  };
  let best = pick(true);
  if (best) return best;
  // 有任务在跑但这一轮还没产生思考：先把正在执行的工具报出来
  const run = (list || []).filter((t) => t.status === 'running').sort((a, b) => b.startedAt - a.startedAt)[0];
  if (run) {
    const s = S.sessions.get(run.sessionId);
    if (s) return { s, tn: null, running: true, n: { kind: 'run', at: run.startedAt, text: run.title } };
  }
  best = pick(false);
  if (best) return best;
  // 老会话没有逐轮 notes 时，用会话上保留的最后一条工作内容兜底
  let lw = null;
  for (const id of scope) {
    const s = S.sessions.get(id);
    if (!s || !s.lastWork || !s.lastWork.text) continue;
    if (!lw || (s.lastWork.at || 0) > (lw.n.at || 0)) {
      lw = { s, tn: null, running: s.turnStatus === 'working', n: { kind: s.lastWork.kind || 'think', at: s.lastWork.at, text: s.lastWork.text } };
    }
  }
  return lw;
}

function renderWorkbar(list) {
  if (!el.workbar) return;
  const w = S.growthView ? null : latestWorkInScope(list);
  if (!w) { el.workbar.hidden = true; return; }
  el.workbar.hidden = false;
  el.workbar.classList.toggle('live', !!w.running);
  S.workSessionId = w.s.id;
  const ses = sesName(w.s);
  if (el.wbSes.textContent !== ses) { el.wbSes.textContent = ses; el.wbSes.title = ses; }
  const k = w.n.kind === 'think' ? '思考' : w.n.kind === 'run' ? '执行' : '说明';
  if (el.wbK.textContent !== k) el.wbK.textContent = k;
  const text = w.n.text || '';
  if (el.wbText.textContent !== text) { el.wbText.textContent = text; el.wbText.title = text; }
  const when = (w.running ? '正在工作 · ' : '最近 · ') + hhmmss(w.n.at);
  if (el.wbWhen.textContent !== when) el.wbWhen.textContent = when;
}

function renderSubagents() {
  if (!el.subbar || !el.sbTabs || !el.sbBody) return;
  const scope = filterIds();
  const all = (S.subagents || []).filter((x) => !scope || scope.has(x.parentId));
  const live = all.filter((x) => x.status === 'running' || x.status === 'stale' || x.status === 'lost');
  const done = all.filter((x) => x.status === 'done' && (x.endedAt || x.lastAt || 0) > Date.now() - 10 * 60 * 1000);
  const list = [...live, ...done].slice(0, 12);
  if (S.growthView || !list.length) {
    el.subbar.hidden = true;
    S.subbarSig = '';
    return;
  }
  if (!list.some((x) => x.id === S.subFocus)) {
    const first = list.find((x) => x.status === 'running') || list[0];
    S.subFocus = first.id;
  }
  const cur = list.find((x) => x.id === S.subFocus) || list[0];
  const curIndex = Math.max(0, list.findIndex((x) => x.id === cur.id));
  const isLight = document.body.classList.contains('theme-light');
  const accent = sbAccent(curIndex);
  el.subbar.style.setProperty('--sb-a', accent);
  const now = Date.now();
  const sig = [isLight ? 'light' : 'dark', S.subFocus, list.map((x) => x.id + ':' + x.status + ':' + x.lastAt + ':' + (x.note || '').slice(0, 32) + ':' + x.tool).join(',')].join('|');
  if (S.subbarSig === sig && el.subbar.firstChild) {
    el.subbar.hidden = false;
    return;
  }
  S.subbarSig = sig;
  el.subbar.hidden = false;
  if (el.sbCount) el.sbCount.textContent = String(list.length);
  const stateText = { running: '进行中', stale: '可能卡住', lost: '可能丢失', done: '已完成' };
  const stateCls = { running: 'run', stale: 'stale', lost: 'lost', done: 'done' };
  el.sbTabs.innerHTML = list.map((x, i) => {
    const elapsed = fmtElapsed((x.endedAt || now) - (x.startedAt || now));
    return `<button type="button" class="sb-tab ${x.id === cur.id ? 'on' : ''}" data-id="${esc(x.id)}" style="--sb-a:${sbAccent(i)}" title="${esc(x.goal || '')}">
      <i class="sb-dot ${stateCls[x.status] || 'done'}"></i>
      <b>${String(i + 1).padStart(2, '0')}</b>
      <span>${esc(clipText(x.goal || '子代理任务', 22))}</span>
      <small>${esc(elapsed)}</small>
    </button>`;
  }).join('');
  const elapsed = fmtElapsed((cur.endedAt || now) - (cur.startedAt || now));
  const note = cur.note || (cur.status === 'done' ? '这个子代理已经结束，没有留下工作内容。' : '子代理已启动，正在等待第一条工作内容…');
  el.sbBody.innerHTML = `
    <div class="sb-main">
      <div class="sb-kicker">子代理 ${String(curIndex + 1).padStart(2, '0')} · ${stateText[cur.status] || '已完成'}</div>
      <div class="sb-goal">${esc(cur.goal || '子代理任务')}</div>
      <div class="sb-note">${esc(note)}</div>
    </div>
    <div class="sb-meta">
      <span class="sb-state ${stateCls[cur.status] || 'done'}">${stateText[cur.status] || '已完成'}</span>
      <span>用时 <b>${esc(elapsed)}</b></span>
      <span>最近工具 <b>${esc(cur.tool || '—')}</b></span>
      <span>最近工具调用 <b>${fmtNum(cur.tools || 0)}</b> 次</span>
      <button type="button" class="sb-parent" data-sid="${esc(cur.parentId || '')}" title="固定到父会话">父会话：${esc(cur.parentTitle || '未知')}</button>
    </div>`;
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

function clipText(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

/* 子代理用固定色板区分，每个标签和详情左侧保持同色；晨光模式用加深后的色板保证白底可读 */
const SB_ACCENTS = ['#22e0ff', '#25f5a5', '#ffb648', '#a98bff', '#ff7ab6', '#4dd4ff', '#f97316', '#84cc16'];
const SB_ACCENTS_LIGHT = ['#035e7a', '#06603f', '#8a4a00', '#4f2b9a', '#a5132b', '#075985', '#7a4a00', '#4d6b0f'];
function sbAccent(i) {
  const pal = document.body.classList.contains('theme-light') ? SB_ACCENTS_LIGHT : SB_ACCENTS;
  return pal[((i % pal.length) + pal.length) % pal.length];
}

function fmtNum(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US');
}

function gKey(ms) {
  const d = new Date(ms || 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function gDayLabel(d) {
  const now = Date.now();
  if (d === gKey(now)) return '今天';
  if (d === gKey(now - 86400000)) return '昨天';
  const p = String(d).split('-');
  return `${Number(p[1])}月${Number(p[2])}日`;
}

function growthFocusLabel(focus) {
  if (focus === 'user') return '用户画像';
  if (focus === 'memory') return '个人笔记';
  if (focus && focus.startsWith('skill:')) return '技能 · ' + focus.slice(6);
  return '全部记录';
}

function growthFilter(evs) {
  const f = S.growthFocus || 'all';
  if (f === 'user') return evs.filter((e) => e.kind === 'memory' && e.target === '用户画像');
  if (f === 'memory') return evs.filter((e) => e.kind === 'memory' && e.target === '个人笔记');
  if (f.startsWith('skill:')) {
    const name = f.slice(6);
    return evs.filter((e) => e.kind === 'skill' && (e.name || '未命名技能') === name);
  }
  return evs;
}

function gWhen(ms) {
  if (!ms) return '—';
  return `${gDayLabel(gKey(ms))} ${hhmmss(ms).slice(0, 5)}`;
}

function profileCard(p, focus, file) {
  const status = p.running ? '<em class="on">进行中</em>' : '';
  return `<button type="button" class="g-card g-profile ${S.growthFocus === focus ? 'on' : ''}" data-focus="${focus}">
    <div class="gc-head"><b>${esc(p.name)}</b><span class="gc-file">${file}</span>${status}</div>
    <div class="gc-line"><strong>${fmtNum(p.entries || 0)}</strong> 条 · ${fmtNum(p.chars || 0)} 字<i>· 变更 ${fmtNum(p.events || 0)} 次</i></div>
    <div class="gc-sub">最近变更 ${esc(gWhen(p.lastAt))}</div>
    <canvas class="g-spark" data-kind="profile" data-name="${esc(p.name)}"></canvas>
  </button>`;
}

function skillCard(s) {
  const status = s.running ? '<em class="on">进行中</em>' : '';
  const acts = (s.actions || []).slice(0, 3).map((a) => `${esc(a.label)} ${fmtNum(a.count)}`).join(' · ') || '—';
  return `<button type="button" class="g-card g-skill ${S.growthFocus === 'skill:' + s.name ? 'on' : ''}" data-focus="skill:${esc(s.name)}" title="${esc(s.name)}">
    <div class="gc-head"><b>${esc(s.name)}</b>${status}</div>
    <div class="gc-line"><strong>${fmtNum(s.events || 0)}</strong> 次变更<i>· 最近 ${esc(gWhen(s.lastAt))}</i></div>
    <div class="gc-actions">${acts}</div>
    <canvas class="g-spark" data-kind="skill" data-name="${esc(s.name)}"></canvas>
  </button>`;
}

function renderGrowth() {
  if (!el.growth) return;
  const evs = (S.growth.events || []).slice();
  const focus = S.growthFocus || 'all';
  const filtered = growthFilter(evs);
  const st = S.growth.stats || {};
  const t = S.growth.totals || {};
  const meta = S.growth.meta || {};
  const skills = S.growth.skills || [];
  const profiles = S.growth.profiles || [];
  const user = profiles.find((p) => p.name === '用户画像') || { name: '用户画像', events: 0, entries: meta.memoryUserEntries || 0, chars: meta.memoryUserChars || 0, daily: [], actions: [] };
  const notes = profiles.find((p) => p.name === '个人笔记') || { name: '个人笔记', events: 0, entries: meta.memoryNoteEntries || 0, chars: meta.memoryNoteChars || 0, daily: [], actions: [] };
  const sig = [S.growth.loaded, focus, evs.length, filtered[0] ? filtered[0].id : '',
    filtered.slice(0, 40).map((e) => e.id + ':' + e.status).join(','),
    st.events, st.memory, st.skill, st.user, t.sessions, t.messages, t.tools, meta.skills, meta.memoryChars,
    skills.length, skills.map((s) => s.name + ':' + s.events + ':' + s.lastAt + ':' + s.running).join(','),
    user.events, notes.events].join('|');
  if (S._growthSig === sig && el.growth.firstChild) return;
  S._growthSig = sig;

  const q = (v) => S.growth.loaded ? fmtNum(v) : '—';
  const metrics = `
    <div class="g-metrics">
      <div class="g-metric"><b>${q(t.daysActive)}</b><span>工作天数</span></div>
      <div class="g-metric"><b>${q(t.sessions)}</b><span>累计会话</span></div>
      <div class="g-metric"><b>${q(t.messages)}</b><span>会话消息</span></div>
      <div class="g-metric"><b>${q(t.tools)}</b><span>会话工具调用</span></div>
      <div class="g-metric grow"><b>${q(st.events)}</b><span>自我提升</span></div>
      <div class="g-metric skill"><b>${S.growth.loaded ? fmtNum(meta.skills) : '—'}</b><span>技能库 · 记忆 ${S.growth.loaded ? fmtNum(meta.memoryEntries) + ' 条 / ' + fmtNum(meta.memoryChars) + ' 字' : '—'}</span></div>
    </div>`;

  const profileSection = `
    <div class="g-section">
      <div class="g-sec-head"><h3>用户画像成长</h3><span>USER.md 与 MEMORY.md 的每一次写入，单独一条轨迹</span></div>
      <div class="g-profile-grid">
        ${profileCard(user, 'user', 'USER.md')}
        ${profileCard(notes, 'memory', 'MEMORY.md')}
      </div>
    </div>`;

  const skillSection = `
    <div class="g-section">
      <div class="g-sec-head">
        <h3>技能成长</h3>
        <span>有变更记录 ${S.growth.loaded ? fmtNum(skills.length) : '读取中'} 个技能 · 每个技能一条独立的 30 天轨迹</span>
      </div>
      ${skills.length ? `<div class="g-skill-grid">${skills.slice(0, 60).map(skillCard).join('')}</div>`
        : `<div class="g-empty">${S.growth.loaded ? '还没有技能修改记录。' : '正在读取技能成长记录…'}</div>`}
    </div>`;

  // 按天分组，时间从新到旧
  const list = filtered.slice(0, 800);
  let tl = '';
  let lastDay = '';
  for (const e of list) {
    const day = gKey(e.at);
    if (day !== lastDay) {
      const n = filtered.filter((x) => gKey(x.at) === day).length;
      tl += `<div class="g-day"><b>${esc(gDayLabel(day))}</b><span>${esc(day)} · ${n} 次</span></div>`;
      lastDay = day;
    }
    const badge = e.kind === 'memory' ? (e.target === '用户画像' ? '画像' : '笔记') : '技能';
    const status = e.status === 'running' ? '<em>进行中</em>' : e.status === 'error' ? '<em class="bad">失败</em>' : '<em>完成</em>';
    const action = e.kind === 'skill' ? ` · ${esc(e.actionText || '')}` : '';
    tl += `<div class="g-row" data-id="${esc(e.id)}">
      <div class="g-time">${hhmmss(e.at).slice(0, 5)}</div>
      <div class="g-badge ${e.kind === 'memory' ? 'mem' : 'skill'}">${badge}</div>
      <div class="g-body">
        <div class="g-title">${esc(e.title || '')}${action} ${status}${e.file ? ` <code>${esc(e.file)}</code>` : ''}</div>
        <div class="g-text">${esc(e.text || '（未记录内容）')}</div>
      </div>
      <div class="g-ses" data-sid="${esc(e.sessionId || '')}" title="${esc(e.sessionTitle || '')}">${esc(e.sessionTitle || '未知会话')}</div>
    </div>`;
  }
  if (!tl) {
    tl = `<div class="g-empty">${S.growth.loaded
      ? `这个分类还没有记录。${focus !== 'all' ? '<button type="button" class="g-reset" data-focus="all">查看全部记录</button>' : ''}`
      : '正在读取 Hermes 的成长记录…'}</div>`;
  }

  const filters = `
    <div class="g-filters">
      <button type="button" data-focus="all" class="${focus === 'all' ? 'on' : ''}">全部记录 ${S.growth.loaded ? fmtNum(st.events || 0) : ''}</button>
      <button type="button" data-focus="user" class="${focus === 'user' ? 'on' : ''}">用户画像 ${S.growth.loaded ? fmtNum(user.events || 0) : ''}</button>
      <button type="button" data-focus="memory" class="${focus === 'memory' ? 'on' : ''}">个人笔记 ${S.growth.loaded ? fmtNum(notes.events || 0) : ''}</button>
    </div>`;

  el.growth.innerHTML = `
    <div class="g-top">
      <h2>HERMES <b>成长轨迹</b></h2>
      <p>按技能、用户画像和个人笔记分开看每一次积累；上方是全局工作量。</p>
      <button type="button" class="g-back" data-back="1">返回任务视图</button>
    </div>
    ${metrics}
    ${profileSection}
    ${skillSection}
    <div class="g-chart-wrap">
      <div class="g-chart-head">
        <h3>最近 30 天</h3>
        <div class="g-legend">
          <span class="l-tools"><i></i>工具调用</span>
          <span class="l-grow"><i></i>自我提升</span>
        </div>
      </div>
      <canvas id="g-chart"></canvas>
    </div>
    <div class="g-time-head">
      <h3>${esc(growthFocusLabel(focus))} <span>显示 ${S.growth.loaded ? fmtNum(Math.min(800, filtered.length)) : '读取中'} / ${S.growth.loaded ? fmtNum(filtered.length) : '—'} 条</span></h3>
      ${filters}
    </div>
    <div class="g-timeline">${tl}</div>`;

  requestAnimationFrame(() => {
    drawGrowthChart();
    drawGrowthSparks();
  });
}

function drawGrowthSparks() {
  const cvList = document.querySelectorAll('#growth .g-spark');
  cvList.forEach((cv) => {
    const name = cv.dataset.name || '';
    const pool = cv.dataset.kind === 'profile' ? (S.growth.profiles || []) : (S.growth.skills || []);
    const a = pool.find((x) => x.name === name);
    drawSpark(cv, (a && a.daily) || [], cv.dataset.kind === 'profile' ? 'rgba(34,224,255,.82)' : 'rgba(255,182,72,.88)');
  });
}

function drawSpark(cv, values, color) {
  const W = Math.max(80, cv.clientWidth || 220);
  const H = 42;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const n = Math.max(30, values.length);
  const max = Math.max(1, ...values);
  const step = W / n;
  const bw = Math.max(1, step * 0.58);
  ctx.strokeStyle = 'rgba(96,196,255,.14)';
  ctx.beginPath(); ctx.moveTo(0, H - 1); ctx.lineTo(W, H - 1); ctx.stroke();
  values.forEach((v, i) => {
    if (!v) return;
    const h = Math.max(2, (v / max) * (H - 5));
    ctx.fillStyle = color;
    ctx.fillRect(i * step + (step - bw) / 2, H - h, bw, h);
  });
}

function drawGrowthChart() {
  const cv = document.getElementById('g-chart');
  if (!cv) return;
  const light = document.body.classList.contains('theme-light');
  const gridColor = light ? 'rgba(18,77,105,.14)' : 'rgba(96,196,255,.12)';
  const tickColor = light ? '#476273' : '#4c667a';
  const emptyColor = light ? '#476273' : '#7e9cb0';
  const daily = S.growth.daily || [];
  const W = Math.max(320, cv.clientWidth || 800);
  const H = 190;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = Math.round(W * dpr);
  cv.height = Math.round(H * dpr);
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const x0 = 42, x1 = W - 10, y0 = 12, y1 = H - 26;
  const maxTools = Math.max(1, ...daily.map((d) => d.tools || 0));
  const maxGrow = Math.max(1, ...daily.map((d) => d.grow || 0));

  // 网格 + 左侧刻度（工具调用）
  ctx.font = '10px Arial, "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 3; i++) {
    const y = y0 + ((y1 - y0) * i) / 3;
    ctx.strokeStyle = gridColor;
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
    const v = Math.round(maxTools * (1 - i / 3));
    ctx.fillStyle = tickColor;
    ctx.fillText(String(v), x0 - 6, y);
  }

  if (!daily.length) {
    ctx.textAlign = 'center';
    ctx.fillStyle = emptyColor;
    ctx.font = '12px Arial, "Microsoft YaHei", sans-serif';
    ctx.fillText('最近 30 天还没有记录', (x0 + x1) / 2, (y0 + y1) / 2);
    return;
  }

  const step = (x1 - x0) / daily.length;
  const bw = Math.max(2, step * 0.62);
  daily.forEach((d, i) => {
    const cx = x0 + step * i + step / 2;
    const h1 = ((d.tools || 0) / maxTools) * (y1 - y0);
    ctx.fillStyle = 'rgba(34,224,255,.30)';
    if (h1 > 0) ctx.fillRect(cx - bw / 2, y1 - h1, bw, h1);
    const h2 = ((d.grow || 0) / maxGrow) * (y1 - y0);
    ctx.fillStyle = 'rgba(255,182,72,.85)';
    if (h2 > 0) ctx.fillRect(cx - bw / 4, y1 - h2, Math.max(2, bw / 2), h2);
    if (i % 5 === 0 || i === daily.length - 1) {
      const p = String(d.d).split('-');
      ctx.fillStyle = '#4c667a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(`${Number(p[1])}/${Number(p[2])}`, cx, y1 + 7);
    }
  });
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#4c667a';
  ctx.fillText('各按自身峰值缩放', x0 + 2, y0 + 6);
}

function render() {
  retally();
  buildDialogs();
  restoreSesFilter();
  indexRuns();
  S.doneUsed = new Set();
  S.deliverUsed = new Set();
  const list = visible();
  const keep = new Set();

  const focusView = !S.growthView;
  el.turns.hidden = !focusView || S.grouped;
  el.groups.hidden = !focusView || !S.grouped;
  el.growth.hidden = !S.growthView;
  // 两种视图各自重建容器，收工卡会连同旧容器一起被摘掉；
  // 下面 renderXxx 里会按需重新插回当前视图，不会留孤儿节点。
  if (S.growthView) {
    for (const [id, g] of S.turnEls) { g.root.remove(); S.turnEls.delete(id); }
    for (const [id, g] of S.groups) { g.root.remove(); S.groups.delete(id); }
    renderGrowth();
  } else if (S.grouped) {
    for (const [id, g] of S.turnEls) { g.root.remove(); S.turnEls.delete(id); }
    renderGrouped(list, keep);
  } else {
    for (const [id, g] of S.groups) { g.root.remove(); S.groups.delete(id); }
    renderTurns(list, keep);
  }

  for (const [k, c] of S.cards) if (!keep.has(k)) { c.root.remove(); S.cards.delete(k); }
  // 收工卡同理：本轮没被摆上去的（又开始跑了、被筛掉、轮次被折叠、对话框被删）要亲手摘掉。
  // layout() 只负责插入和排序，不认识的节点它不会删。
  for (const [k, c] of S.doneCards) {
    if (S.doneUsed.has(k)) continue;
    c.root.remove();
    if (!S.runs.has(k)) S.doneCards.delete(k);
  }
  for (const [k, c] of S.deliverCards) {
    if (S.deliverUsed.has(k)) continue;
    c.root.remove();
    if (!S.runs.has(k)) S.deliverCards.delete(k);
  }
  el.empty.classList.toggle('show', focusView && list.length === 0);

  renderWorkbar(list);
  renderSubagents();
  renderSessions();
  updateChatBar();
  renderStats();
  if (!S.growthView) fitDoneCards();
  paintGrowthBadge();
}

/* ---------------------------------------------- 一次会话运行（轮次） */

/** 整轮干完之后要安静多久，结束卡才出现 */
const QUIET_MS = 10000;

const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const baseOf = (p) => String(p || '').split(/[\\/]/).pop() || String(p || '');

/**
 * 轮次索引，每次渲染重建一次：turnId -> { turn, dk, tasks, dayNo, settled }
 *
 * 一轮 = 用户发一次提示词，Hermes 执行一串工具，直到回合结束。
 * tasks 取自完整任务表、不经筛选条和 200 条上限裁剪 —— 收工卡要的是这一轮的全貌。
 *
 * dayNo：同一对话框、同一天内的第几次运行（续聊产生的多段会话按 dialogKey 合并计数）。
 *
 * settled：这一轮真的收工了。三个条件缺一不可：
 *   · 回合已结束（Stop 钩子给轮次打上了 endedAt）
 *   · 这一轮确实执行过任务
 *   · 在它结束之前启动的任务，一个都不在跑 —— 前台、后台、子代理一概算数。
 *     后台任务和子代理是跨回合存活的，上一轮起的 `npm run dev` 还在跑，
 *     这一轮和上一轮都不能说「已完成」。
 *     反过来，下一轮新起的任务不影响这一轮：它在这一轮结束之后才开始。
 *     所以下一次运行开始后，上一次的收工卡照样留着。
 */
function indexRuns() {
  const runs = new Map();
  const dkOf = new Map();
  for (const s of S.sessions.values()) {
    const dk = s.dialogKey || 's:' + s.id;
    dkOf.set(s.id, dk);
    for (const tn of s.turns || []) runs.set(tn.id, { turn: tn, dk, tasks: [], dayNo: 0, settled: false });
  }
  // 每个对话框里「还在跑」的任务，最早是从哪一轮开始的。
  //
  // 判「这一轮收工没有」，看的是还在跑的任务【属于哪一轮】，不是比时间戳：
  // 用户一发下一条消息，上一轮的结束时间和下一轮第一个工具的启动时间常常落在
  // 同一个毫秒（都是处理这条提示词时打的），拿 startedAt <= endedAt 去比，
  // 就会把下一轮的任务误判成「上一轮结束前就在跑」，上一轮的收工卡一直出不来。
  // 只有属于本轮或更早轮次的任务才挡得住本轮；后一轮的任务不影响前一轮。
  const work = new Set();
  for (const r of runs.values()) work.add(r.dk);
  const runningFrom = new Map();      // dk -> 还在跑的任务所属轮次里最早的开始时间
  const runningNoTurn = new Map();    // dk -> 没有轮次信息的老任务里最早的启动时间
  for (const t of S.tasks.values()) {
    if (t.hidden) continue;
    const r = t.turnId && runs.get(t.turnId);
    // 只把任务算进它自己会话的轮次：续聊/fork 复制的 tool_call_id 偶尔会把
    // turnId 指到另一个会话的轮次上，按 id 硬挂会把别的会话的任务算进这一轮的
    // 统计和收工卡（看起来就是“不同会话的输出串了”）。
    if (r && r.turn.sessionId === t.sessionId) r.tasks.push(t);
    work.add(dkOf.get(t.sessionId) || 's:' + t.sessionId);
    if (t.status !== 'running') continue;
    const dk = dkOf.get(t.sessionId) || 's:' + t.sessionId;
    const m = r ? runningFrom : runningNoTurn;
    const at = r ? (r.turn.startedAt || 0) : (t.startedAt || 0);
    if (!m.has(dk) || at < m.get(dk)) m.set(dk, at);
  }
  const byDay = new Map();
  let nextCheck = Infinity;
  for (const r of runs.values()) {
    const from = runningFrom.get(r.dk);
    const old = runningNoTurn.get(r.dk);
    const blocked = (from != null && from <= (r.turn.startedAt || 0))
      || (old != null && old < (r.turn.endedAt || 0));   // 老任务没有轮次，只能比时间，且严格小于
    // 已经出过卡片的轮次，任务即使被全局上限淘汰光了（maxTasksGlobal）也算收工，
    // 统计沿用卡片上次算好的那份 —— 否则历史一长，最老的几轮收工卡就悄悄没了。
    const done = !!r.turn.endedAt && (r.tasks.length > 0 || S.doneCards.has(r.turn.id) || S.doneShown.has(r.turn.id)) && !blocked;

    // 「整轮干完」要安静一会儿才算：回合标了结束、任务也都完成，之后 QUIET_MS 内没有新动静。
    // 否则 Stop / 空闲 / 完成通知之间的短暂间隙都会让卡片闪一下，像是每个小任务都出一张。
    let lastEnd = r.turn.endedAt || 0;
    for (const t of r.tasks) if ((t.endedAt || 0) > lastEnd) lastEnd = t.endedAt;
    const quietIn = lastEnd + QUIET_MS - Date.now();
    const ready = done && quietIn <= 0;
    if (done && quietIn > 0) nextCheck = Math.min(nextCheck, Date.now() + quietIn + 60);   // 到点要重新渲染一次

    // 出过卡片就一直保留：之后哪怕 Hermes 又被唤醒接着干（轮次重开），卡片也不消失，
    // 只标成「仍在继续」，数字实时更新；再次干完恢复成最终状态。
    if (ready && !S.doneShown.has(r.turn.id)) { S.doneShown.add(r.turn.id); saveDoneShown(); }
    r.shown = S.doneShown.has(r.turn.id);
    r.resumed = r.shown && !ready;
    r.settled = ready || r.shown;
    const k = r.dk + '|' + dayKey(r.turn.startedAt);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(r);
  }
  for (const list of byDay.values()) {
    list.sort((a, b) => a.turn.startedAt - b.turn.startedAt);
    list.forEach((r, i) => { r.dayNo = i + 1; });
  }
  S.runs = runs;
  S.workKeys = work;
  S.nextCheck = nextCheck === Infinity ? 0 : nextCheck;
  return runs;
}

/** 结束卡「已经出过」的轮次集合，存在 localStorage：页面刷新后，出过的卡不会因为这一刻正在继续而消失 */
function saveDoneShown() {
  try { localStorage.setItem('tv-done-shown', JSON.stringify([...S.doneShown].slice(-400))); } catch { /* noop */ }
}

/** 「今日第 3 次」/「10月7日第 2 次」；short 版用在轮次标题栏的小徽标上 */
function runLabel(r, short) {
  const d = new Date(r.turn.startedAt);
  const today = dayKey(d) === dayKey(Date.now());
  if (short) return (today ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + '#' + r.dayNo;
  return (today ? '今日' : `${d.getMonth() + 1}月${d.getDate()}日`) + `第 ${r.dayNo} 次`;
}

/** 一轮运行的统计：任务数、成败、文件改动（按文件合并）、各工具用了几次 */
function runSummary(r) {
  const tasks = [...r.tasks].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const ok = tasks.filter((t) => t.status === 'success').length;
  const fail = tasks.filter((t) => t.status === 'error').length;
  // 阻塞 / 取消 / 超时都归到「异常」：没失败，但也没干成
  const odd = tasks.length - ok - fail;

  const files = new Map();
  for (const t of tasks) {
    const e = t.edit;
    if (!e || !e.file) continue;
    let f = files.get(e.file);
    // 一个文件这一轮里先被新建、后又改过，仍然算「新增」：看的是这一轮开始前它在不在
    if (!f) files.set(e.file, (f = { file: e.file, name: baseOf(e.file), script: !!e.script, created: !!e.created, added: 0, removed: 0 }));
    f.added += e.added || 0;
    f.removed += e.removed || 0;
  }
  const fl = [...files.values()].sort((a, b) => (b.added + b.removed) - (a.added + a.removed));

  const tools = new Map();
  for (const t of tasks) tools.set(t.tool, (tools.get(t.tool) || 0) + 1);

  return {
    tasks, ok, fail, odd, err: fail + odd,
    spent: r.turn.endedAt - r.turn.startedAt,
    files: fl,
    created: fl.filter((f) => f.created).length,
    scripts: fl.filter((f) => f.script).length,
    added: fl.reduce((n, f) => n + f.added, 0),
    removed: fl.reduce((n, f) => n + f.removed, 0),
    tools: [...tools.entries()].sort((a, b) => b[1] - a[1]),
  };
}

/**
 * 某一轮的收工卡。
 *
 * 它就是栅格里的一张普通卡 —— 同样的宽高、同样的位置规则，排在这一轮的最前面。
 * 每一轮各有一张，按 turnId 缓存、复用同一个 DOM 节点；下一轮开始不影响上一轮的。
 * 有失败或异常时不说"完成"，说"已结束"，免得一片绿把问题盖过去。
 */
/** 收工卡的类名：统一从这里出，初次渲染和点「展开」都走它 */
function doneClass(c) {
  return 'card card-done' + (c.m && c.m.err ? ' has-err' : '') + (c.expanded ? ' ad-open' : '') + (c.resumed ? ' ad-resumed' : '');
}

/**
 * 这个对话今天到这一次为止的累计汇总（不只是这一次运行）。
 * 只有一次运行的时候没必要重复，返回 null。
 */
function daySummary(r) {
  const same = [...S.runs.values()].filter((x) => x.dk === r.dk && dayKey(x.turn.startedAt) === dayKey(r.turn.startedAt) && x.turn.startedAt <= r.turn.startedAt);
  if (same.length < 2) return null;
  let tasks = 0, ok = 0, fail = 0;
  const files = new Map();
  for (const x of same) {
    const m = x.tasks.length ? runSummary(x) : null;
    if (!m) continue;
    tasks += m.tasks.length; ok += m.ok; fail += m.fail + m.odd;
    for (const f of m.files) {
      const g = files.get(f.file) || { added: 0, removed: 0 };
      g.added += f.added; g.removed += f.removed; files.set(f.file, g);
    }
  }
  let added = 0, removed = 0;
  for (const g of files.values()) { added += g.added; removed += g.removed; }
  const html = `本对话今日 <b>${same.length}</b> 次运行 · 任务 <b>${tasks}</b>`
    + `（<i class="ok">${ok}</i> 成功${fail ? ` / <i class="bad">${fail}</i> 失败` : ''}）`
    + (files.size ? ` · 文件 <b>${files.size}</b> <i class="add">+${added}</i> <i class="del">−${removed}</i>` : '');
  const title = `这个对话今天从第 1 次到本次共 ${same.length} 次运行的累计：${tasks} 个任务，${ok} 成功，${fail} 失败/异常，改动 ${files.size} 个文件（+${added} −${removed}）`;
  return { html, title, sig: [same.length, tasks, ok, fail, files.size, added, removed].join('/') };
}

/**
 * 输入框是否装得下，决定要不要露出「展开」。
 * 必须等卡片摆进 DOM、有了真实高度才能量，所以放在整次渲染的最后统一做一遍。
 */
function fitDoneCards() {
  for (const c of S.doneCards.values()) {
    if (!c.root.isConnected || c.root.offsetParent === null) continue;
    const p = c.root.querySelector('.ad-prompt');
    const more = c.root.querySelector('.ad-more');
    if (!p || !more) continue;
    const over = c.expanded || p.scrollHeight > p.clientHeight + 1;
    if (more.hidden === over) more.hidden = !over;
    const txt = c.expanded ? '收起' : '展开';
    if (more.textContent !== txt) more.textContent = txt;
  }
}

async function openDeliverable(root, btn) {
  if (!btn || btn.disabled) return;
  const path = btn.dataset.path || '';
  if (!path) return;
  const reveal = btn.dataset.reveal === '1';
  const old = btn.textContent;
  const msg = root.querySelector('.ad-openmsg');
  const say = (text, bad, ms) => {
    if (!msg) return;
    msg.hidden = false;
    msg.className = 'ad-openmsg ' + (bad ? 'bad' : 'ok');
    msg.textContent = text;
    clearTimeout(msg._tv);
    msg._tv = setTimeout(() => { if (msg) msg.hidden = true; }, ms || 2800);
  };
  btn.disabled = true;
  btn.textContent = '正在打开…';
  btn.classList.remove('is-bad');
  let doneText = old;
  let bad = false;
  try {
    const res = await fetch('/api/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, reveal }),
    });
    let j = null;
    try { j = await res.json(); } catch { /* noop */ }
    if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || ('打开失败（' + res.status + '）'));
    const isDir = btn.dataset.kind === 'dir';
    doneText = isDir ? '已打开目录' : (reveal ? '已定位目录' : '已打开');
    say(reveal ? (isDir ? '已打开目录' : '已在资源管理器中定位到所在目录') : '已用系统默认程序打开文件', false);
  } catch (err) {
    bad = true;
    doneText = '打开失败';
    btn.classList.add('is-bad');
    btn.title = String((err && err.message) || err);
    say(String((err && err.message) || err), true, 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = doneText;
    setTimeout(() => {
      if (!btn.isConnected) return;
      btn.textContent = old;
      btn.classList.remove('is-bad');
    }, bad ? 3200 : 2200);
  }
}

function doneCardFor(r) {
  S.doneUsed.add(r.turn.id);
  let c = S.doneCards.get(r.turn.id);
  if (!c) {
    const root = document.createElement('article');
    root.innerHTML = '<div class="ad-body"></div>';
    c = { root, body: root.firstChild, expanded: false, m: null };
    // 点输入文字或「展开」：输入框占满卡片，明细区让位；再点收起。
    // 事件挂在外壳上（innerHTML 重建不丢），而且只在确实溢出时才响应。
    root.addEventListener('click', (e) => {
      const shot = e.target.closest('.ad-shot');
      if (shot) {
        if (c.r) Light.open(c.r.turn.id, Number(shot.dataset.i), c.r.turn.images || []);
        return;
      }
      const opener = e.target.closest('.ad-open-btn');
      if (opener) {
        openDeliverable(root, opener);
        return;
      }
      if (!e.target.closest('.ad-more, .ad-prompt')) return;
      const more = root.querySelector('.ad-more');
      if (!c.expanded && (!more || more.hidden)) return;
      c.expanded = !c.expanded;
      root.className = doneClass(c);
      S.dirty = true;
    });
    S.doneCards.set(r.turn.id, c);
  }

  // 任务被淘汰后 r.tasks 可能是空的：沿用上次算好的统计，卡片不因此变空或消失
  const m = r.tasks.length ? runSummary(r) : (c.m || runSummary(r));
  c.m = m;
  c.r = r;
  // 轮次重开（又接着干）时 endedAt 是空的：沿用上次结束的时刻，卡片照样显示、不消失
  if (r.turn.endedAt) c.endedAt = r.turn.endedAt;
  const endedAt = r.turn.endedAt || c.endedAt || Date.now();
  m.spent = endedAt - r.turn.startedAt;
  c.resumed = !!r.resumed;
  const day = daySummary(r);
  // 类名整串赋值，和普通卡片一个规矩：不在别处用 classList 零敲碎打。
  // 放在 sig 判断之前：展开状态变了、统计没变时，类名也得跟着刷新。
  const cls = doneClass(c);
  if (c.root.className !== cls) c.root.className = cls;

  const sig = [r.dayNo, endedAt, c.resumed, r.turn.answer || '', r.turn.prompt || '', m.tasks.length, m.ok, m.fail, m.odd,
    (r.turn.images || []).map((im) => im.i + ':' + (im.size || 0) + ':' + (im.v || 0)).join(','),
    (r.turn.deliverables || []).map((d) => d.path + ':' + (d.v || 0)).join(','),
    (r.turn.notes || []).map((n) => n.id + ':' + (n.text || '').length).join(','),
    m.files.map((f) => f.file + f.added + '/' + f.removed).join(','), day ? day.sig : ''].join('|');
  if (c._sig === sig) return c.root;
  c._sig = sig;

  const cell = (k, v, cls) => `<div class="ad-cell ${cls}${v ? '' : ' zero'}"><b>${v}</b><span>${k}</span></div>`;
  const plus = (n) => (n ? `<i class="add">+${n}</i>` : '');
  const minus = (n) => (n ? `<i class="del">−${n}</i>` : '');

  // 文件改动：最大的那个文件撑满条长，其余按比例；绿是新增行，红是删除行。
  // 没改文件就整段不要。
  let fileSec = '';
  if (m.files.length) {
    const max = Math.max(1, ...m.files.map((f) => f.added + f.removed));
    const kinds = [
      m.created ? `新增 <b>${m.created}</b>` : '',
      m.files.length - m.created ? `修改 <b>${m.files.length - m.created}</b>` : '',
      m.scripts ? `其中脚本 <b>${m.scripts}</b>` : '',
    ].filter(Boolean).join('，');
    fileSec = `<section class="ad-sec">
        <div class="al-head"><span class="al-kinds">${m.files.length} 个文件 · ${kinds}</span>
          <span class="al-tot">${plus(m.added)}${minus(m.removed)}</span></div>
        <ul class="al-rows">${m.files.map((f) => `<li title="${esc(f.file)}  +${f.added} −${f.removed}">
            <span class="af-name">${esc(f.name)}${f.created ? '<em class="af-new">新</em>' : ''}</span>
            <span class="af-bar"><i class="a" style="width:${(f.added / max) * 100}%"></i><i class="d" style="width:${(f.removed / max) * 100}%"></i></span>
            <span class="af-n">${plus(f.added)}</span><span class="af-n">${minus(f.removed)}</span>
          </li>`).join('')}</ul>
      </section>`;
  }

  // 这一轮按时间顺序执行过的任务，回头翻的时候能看出它是怎么一步步做完的
  const mark = { success: '✓', error: '✕' };
  const taskSec = `<section class="ad-sec">
      <div class="al-head"><span class="al-kinds">执行过程</span><span class="al-tot">${m.tasks.length} 步</span></div>
      <ol class="al-rows">${m.tasks.map((t) => `<li class="at-${esc(t.status)}" title="${esc(t.sub || t.title || '')}">
          <span class="at-mk">${mark[t.status] || '!'}</span>
          <span class="af-name">${esc(t.title || t.tool)}</span>
          <span class="at-dur">${esc(dur(t.durationMs))}</span>
        </li>`).join('')}</ol>
    </section>`;

  // 这一轮输出过的图片：用户在对话里贴的、回复里 MEDIA: 指向的，都挂在这张收工卡上
  const timgs = r.turn.images || [];
  const shotSec = timgs.length ? `<section class="ad-sec ad-shots">
      <div class="al-head"><span class="al-kinds">输出图片</span><span class="al-tot">${timgs.length} 张</span></div>
      <div class="shot-strip">${timgs.map((im) => `<button type="button" class="shot ad-shot" data-i="${im.i}" title="${esc([im.name, im.w && im.h ? im.w + '×' + im.h : '', fmtBytes(im.size)].filter(Boolean).join(' · '))} — 点击放大">
        <img src="${imgURL(r.turn.id, im)}" alt="${esc(im.name)}" decoding="async" loading="lazy" />
        <span class="shot-n">${esc(im.name)}</span>
      </button>`).join('')}</div>
    </section>` : '';

  const tnotes = (r.turn.notes || []).slice(-6);
  const noteSec = tnotes.length ? `<section class="ad-sec ad-notes">
      <div class="al-head"><span class="al-kinds">工作记录</span><span class="al-tot">${tnotes.length} 条</span></div>
      ${tnotes.slice().reverse().map((n) => `<div class="ad-note"><time>${hhmmss(n.at)}</time><p>${esc(n.text)}</p></div>`).join('')}
    </section>` : '';

  c.body.innerHTML = `
    <header class="ad-head">
      <span class="ad-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5.2 5.2L20 7"/></svg></span>
      <span class="ad-ttl"><b class="ad-title">${c.resumed ? '本次运行仍在继续…' : m.err ? '本次运行已结束' : '本次运行已完成'}</b><span class="ad-no">${runLabel(r)}</span></span>
      <span class="ad-time"><time class="ad-when" title="${c.resumed ? '上一次结束于' : '结束于'} ${esc(new Date(endedAt).toLocaleString())}">${hhmmss(endedAt)}</time>
        <span class="ad-spent">用时 ${esc(dur(m.spent))}</span></span>
    </header>
    ${r.turn.prompt ? `<div class="ad-promptbox"><p class="ad-prompt" title="${esc(r.turn.prompt)}">${esc(r.turn.prompt)}</p><button type="button" class="ad-more" hidden title="输入较长，点这里放大输入框">展开</button></div>` : ''}
    <div class="ad-stats">${cell('任务', m.tasks.length, 'all')}${cell('成功', m.ok, 'ok')}${cell('失败', m.fail, 'fail')}${cell('异常', m.odd, 'odd')}</div>
    ${shotSec}
    <div class="ad-scroll">${noteSec}${fileSec}${taskSec}</div>
    ${day ? `<div class="ad-day" title="${esc(day.title)}">${day.html}</div>` : ''}
    ${r.turn.answer ? `<p class="ad-answer" title="${esc(r.turn.answer)}">${esc(r.turn.answer)}</p>` : ''}`;
  return c.root;
}

/** 最终交付文件卡：单独一张，放在收工卡右边。文件多时在卡片内部滚动，不挤占汇总卡。 */
function deliverCardFor(r) {
  S.deliverUsed.add(r.turn.id);
  let c = S.deliverCards.get(r.turn.id);
  if (!c) {
    const root = document.createElement('article');
    root.innerHTML = '<div class="dc-body"></div>';
    c = { root, body: root.firstChild, _sig: '' };
    root.addEventListener('click', (e) => {
      const opener = e.target.closest('.ad-open-btn');
      if (opener) openDeliverable(root, opener);
    });
    S.deliverCards.set(r.turn.id, c);
  }
  const cls = 'card card-deliver' + (r.resumed ? ' ad-resumed' : '');
  if (c.root.className !== cls) c.root.className = cls;
  const dels = r.turn.deliverables || [];
  const sig = dels.map((d) => [d.path, d.kind, d.size, d.v].join(':')).join('|');
  if (c._sig === sig) return c.root;
  c._sig = sig;
  c.body.innerHTML = `<header class="dc-head">
      <span class="dc-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3.5 7.5h6l1.8 2h9.2v9.2H3.5z"/></svg></span>
      <span class="dc-ttl"><b>最终交付文件</b></span>
      <span class="dc-count">${dels.length} 个</span>
    </header>
    <div class="ad-openmsg" hidden></div>
    <ul class="dc-list">${dels.map((d) => `<li class="dc-item" title="${esc(d.path)}">
        <span class="dc-name">${esc(d.name)}</span>
        ${d.kind === 'dir' ? '<em class="dc-tag">目录</em>' : `<span class="dc-size">${esc(fmtBytes(d.size))}</span>`}
        <span class="dc-acts">
          ${d.kind === 'dir' ? '' : `<button type="button" class="ad-open-btn" data-path="${esc(d.path)}" data-kind="file" data-reveal="0">打开文件</button>`}
          <button type="button" class="ad-open-btn" data-path="${esc(d.path)}" data-kind="${esc(d.kind || 'file')}" data-reveal="1">${d.kind === 'dir' ? '打开目录' : '所在目录'}</button>
        </span>
      </li>`).join('')}</ul>`;
  return c.root;
}

function renderStats() {
  let run = 0, ok = 0, err = 0, bg = 0, ag = 0;
  for (const t of S.tasks.values()) {
    if (t.hidden) continue;
    if (t.status === 'running') run++;
    else if (t.status === 'success') ok++;
    else err++;
    if (t.background) bg++;
    if (t.kind === 'agent') ag++;
  }
  // 活动会话＝此刻真的开着的对话框（有任务在跑，或注册表里还是 busy）。
  // 按对话框数算，续聊产生的多段会话不重复计。
  let act = 0;
  for (const d of S.dialogs.values()) if (d.running > 0 || d.live === 'busy') act++;
  setNum(el.mRun, run); setNum(el.mOk, ok); setNum(el.mErr, err); setNum(el.mSes, act);
  el.cRunning.textContent = run; el.cBg.textContent = bg;
  el.cAgent.textContent = ag; el.cError.textContent = err;
}
function setNum(node, v) {
  if (node.textContent === String(v)) return;
  node.textContent = v;
  const m = node.parentElement; m.classList.remove('hot'); void m.offsetWidth; m.classList.add('hot');
}

/* ---------------------------------------------- 项目与对话树（全部项目、全部对话、分支） */

function fmtRailTime(ms) {
  if (!ms) return '';
  const d = new Date(ms), n = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return p2(d.getHours()) + ':' + p2(d.getMinutes());
  if (d.getFullYear() === n.getFullYear()) return (d.getMonth() + 1) + '/' + d.getDate();
  return String(d.getFullYear()).slice(2) + '/' + (d.getMonth() + 1) + '/' + d.getDate();
}

function savePrjState() {
  try { localStorage.setItem('tv-prj-state', JSON.stringify(S.prjState)); } catch { /* noop */ }
}

function prjIsOpen(p) {
  const v = S.prjState[p.id];
  if (typeof v === 'boolean') return v;
  return (p.count || 0) > 0;
}

function togglePrj(id) {
  const p = (S.sidebar.projects || []).find((x) => x.id === id);
  if (!p) return;
  S.prjState[id] = !prjIsOpen(p);
  savePrjState();
  el.sessions._html = null; S.dirty = true; render();
}

/** 拉取服务端的「全部项目 + 全部对话」目录（Hermes projects.db + state.db） */
function fetchSidebar(force) {
  return fetch('/api/sidebar', { cache: 'no-store' })
    .then((r) => r.json())
    .then((d) => {
      if (!d || !d.ok) return;
      const dialogs = Array.isArray(d.dialogs) ? d.dialogs : [];
      const projects = Array.isArray(d.projects) ? d.projects : [];
      const sig = JSON.stringify([
        dialogs.map((x) => [x.id, x.title, x.lastActivityAt, x.messageCount, x.branchedFrom, x.live, x.status, x.projectId, x.turnStatus]),
        projects.map((p) => [p.id, p.name, p.count, p.path]),
      ]);
      if (!force && sig === S.sidebar._sig) { S.sidebar.at = Date.now(); return; }
      S.sidebar = { dialogs, projects, loaded: true, at: Date.now(), _sig: sig };
      el.sessions._html = null; S.dirty = true;
      if (!S._sidebarInit) {
        S._sidebarInit = true;
        fetchSidebar(); // 再补一次，防止首次读取时刚巧有写入
      }
    })
    .catch(() => {});
}

function dialogTitleById(sid) {
  const cat = (S.sidebar.dialogs || []).find((x) => x.id === sid);
  if (cat && cat.title) return cat.title;
  const s = S.sessions.get(sid);
  return s ? sesName(s) : '';
}

function railMsg(text, cls) {
  const n = el.rcMsg;
  if (!n) return;
  n.textContent = text || '';
  n.className = 'rc-msg' + (cls ? ' ' + cls : '');
  clearTimeout(S._railMsgTimer);
  if (text) S._railMsgTimer = setTimeout(() => { if (n.textContent === text) { n.textContent = ''; n.className = 'rc-msg'; } }, 5200);
}

function railPrompt({ title, label, value = '', placeholder = '', okText = '确定' }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'rail-modal';
    wrap.innerHTML = `<div class="rail-dialog" role="dialog" aria-modal="true">
      <div class="rail-dialog-title">${esc(title)}</div>
      <div class="rail-dialog-label">${esc(label || '')}</div>
      <input class="rail-dialog-input" type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" spellcheck="false" />
      <div class="rail-dialog-btns"><button type="button" class="btn" data-a="cancel">取消</button><button type="button" class="btn rail-ok" data-a="ok">${esc(okText)}</button></div>
    </div>`;
    document.body.appendChild(wrap);
    const inp = wrap.querySelector('input');
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      wrap.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
      else if (e.key === 'Enter' && document.activeElement === inp) { e.preventDefault(); finish(inp.value.trim()); }
    };
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) { finish(null); return; }
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.a === 'ok') finish(inp.value.trim()); else finish(null);
    });
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { inp.focus(); inp.select(); }, 30);
  });
}

function renderSessions() {
  const side = S.sidebar || { dialogs: [], projects: [] };
  const cats = (side.dialogs || []).slice();
  const projects = (side.projects || []).slice();
  if (!side.loaded) {
    const html0 = '<div class="rail-empty">正在读取 Hermes 的项目和全部对话…</div>';
    if (el.sessions._html !== html0) { el.sessions._html = html0; el.sessions.innerHTML = html0; }
    return;
  }
  const byId = new Map(cats.map((d) => [d.id, d]));
  const children = new Map();
  for (const d of cats) {
    if (!d || !d.id) continue;
    let pid = '';
    if (d.branchedFrom && byId.has(d.branchedFrom) && d.branchedFrom !== d.id) pid = d.branchedFrom;
    else if (d.parentSessionId && byId.has(d.parentSessionId) && d.parentSessionId !== d.id) pid = d.parentSessionId;
    if (pid) {
      let arr = children.get(pid);
      if (!arr) children.set(pid, (arr = []));
      arr.push(d);
    }
  }
  const roots = cats.filter((d) => {
    if (!d || !d.id) return false;
    const p = d.branchedFrom && byId.has(d.branchedFrom) && d.branchedFrom !== d.id ? d.branchedFrom
      : (d.parentSessionId && byId.has(d.parentSessionId) && d.parentSessionId !== d.id ? d.parentSessionId : '');
    return !p;
  });
  for (const arr of children.values()) arr.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || (a.lastActivityAt || 0) - (b.lastActivityAt || 0));
  roots.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0));

  const pById = new Map(projects.map((p) => [p.id, p]));
  const rootsByPrj = new Map();
  for (const d of roots) {
    const pid = d.projectId || '';
    let pid2 = pid;
    if (!pid2 || !pById.has(pid2)) {
      pid2 = 'cwd:' + String(d.cwd || '').replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase();
      if (!pById.has(pid2)) {
        const p = { id: pid2, name: d.project || '未指定项目', path: d.cwd || '', kind: 'cwd', count: 1, folders: [] };
        pById.set(pid2, p);
        projects.push(p);
      }
    }
    let arr = rootsByPrj.get(pid2);
    if (!arr) rootsByPrj.set(pid2, (arr = []));
    arr.push(d);
  }

  const seen = new Set();
  const markSeen = (d) => {
    if (!d || seen.has(d.id)) return;
    seen.add(d.id);
    for (const k of children.get(d.id) || []) markSeen(k);
  };
  const nodeHtml = (d, isBranch) => {
    if (!d || seen.has(d.id)) return '';
    seen.add(d.id);
    const key = 's:' + d.id;
    const hidden = S.hidden.has(key);
    if (hidden && !S.showHidden) {
      for (const k of children.get(d.id) || []) markSeen(k);
      return '';
    }
    const ld = S.dialogs.get(key);
    let cls = '';
    let busy = false;
    if (ld) {
      busy = ld.running > 0 || ld.subRunning > 0;
      cls = lampOf(ld, ld.running, ld.subRunning);
    } else {
      busy = d.live === 'busy' && d.turnStatus === 'running';
      cls = busy ? 'busy' : (d.live === 'busy' ? 'active' : (d.status === 'ended' ? 'ended' : ''));
    }
    const kids = children.get(d.id) || [];
    const isCur = S.activeSession === d.id;
    const sel = S.sesFilter === key;
    const title = d.title || '未命名对话';
    const rowCls = [isBranch ? 'br-row' : 'dlg-row', cls, sel ? 'sel' : '', isCur ? 'active' : ''].filter(Boolean).join(' ');
    const tip = [title, d.prompt || '', d.cwd || ''].filter(Boolean).join('\n');
    const kidHtml = kids.map((k) => nodeHtml(k, true)).join('');
    return `<div class="${rowCls}" data-id="${esc(d.id)}" data-key="${esc(key)}" title="${esc(tip)}">
      <span class="dlg-dot"></span><span class="dlg-name">${esc(title)}</span>${isCur ? '<span class="cur-tag">当前</span>' : ''}${
        !isBranch && kids.length ? `<span class="br-tag">分支 ${kids.length}</span>` : ''
      }<span class="dlg-time">${esc(fmtRailTime(d.lastActivityAt))}</span>
      <span class="dlg-acts"><button type="button" class="dlg-more" data-more="${esc(d.id)}" title="重命名、创建分支、隐藏或删除">⋯</button></span>
    </div>${kidHtml ? `<div class="branch-kids">${kidHtml}</div>` : ''}`;
  };

  let nHidden = 0;
  for (const d of cats) if (d && S.hidden.has('s:' + d.id)) nHidden++;
  paintHiddenToggle(nHidden);

  const html = [];
  html.push(`<div class="rail-sum"><span>共 ${cats.length} 个对话 · ${projects.length} 个项目</span><span>${nHidden ? '右键可取消隐藏' : ''}</span></div>`);
  if (!projects.length) html.push('<div class="rail-empty">Hermes 里还没有项目或对话</div>');
  for (const p of projects) {
    const list = rootsByPrj.get(p.id) || [];
    const open = prjIsOpen(p);
    const kidsHtml = list.map((d) => nodeHtml(d, false)).join('');
    // 兜住异常数据里的环或子对话项目不匹配
    html.push(`<div class="prj ${open ? 'open' : ''} ${p.count ? '' : 'prj-empty'}" data-prj="${esc(p.id)}">
      <div class="prj-head" data-p="${esc(p.id)}" title="${esc((p.path || '') + '\n共 ' + (p.count || 0) + ' 个对话')}">
        <button type="button" class="prj-tog" tabindex="-1" aria-label="展开或收起">▸</button>
        <svg class="prj-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 4.2h4.1l1.2 1.5h7.7v6.6H1.5z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
        <span class="prj-name">${esc(p.name)}</span><span class="prj-n">${p.count || 0}</span>
        <button type="button" class="prj-new" data-newp="${esc(p.id)}" title="在项目「${esc(p.name)}」新开对话">＋</button>
      </div>
      <div class="prj-kids">${kidsHtml || '<div class="rail-empty">暂无对话</div>'}</div>
    </div>`);
  }
  // 环或孤儿：确保每个对话都至少出现一次
  const leftovers = cats.filter((d) => d && d.id && !seen.has(d.id));
  if (leftovers.length) {
    html.push('<div class="prj open"><div class="prj-head"><span class="prj-tog"></span><span class="prj-name">其他对话</span><span class="prj-n">' + leftovers.length + '</span></div><div class="prj-kids">' + leftovers.map((d) => nodeHtml(d, false)).join('') + '</div></div>');
  }
  const out = html.join('');
  if (el.sessions._html !== out) { el.sessions._html = out; el.sessions.innerHTML = out; }
  el.sesCount.textContent = cats.length;
}

async function openDialogForView(id) {
  const sid = String(id || '').trim();
  if (!sid) return;
  S.chat.targetId = sid;
  S.chat.newSession = false;
  S.chat.projectId = null;
  S.chat.cwd = '';
  S.chat.projectName = '';
  if (el.rcNew) el.rcNew.checked = false;
  S.sesFilter = 's:' + sid;
  setFollow(false, { persist: false });
  saveSesFilter();
  if (S.growthView) { S.growthView = false; S._growthSig = ''; if (el.growth) el.growth.hidden = true; }
  el.sessions._html = null; S.dirty = true;
  updateChatBar();
  render();
  if (!S.sessions.has(sid)) {
    try {
      const r = await fetch('/api/dialog/open', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: sid }),
      });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok && j.session) {
        apply({ type: 'session', session: j.session });
      } else if (!S.sessions.has(sid)) {
        railMsg((j && j.error) || '打不开这个对话', 'err');
      }
    } catch { railMsg('打开对话失败', 'err'); }
    el.sessions._html = null; S.dirty = true;
    render();
  }
}

function currentChatTarget() {
  if (S.chat.newSession) {
    const p = (S.sidebar.projects || []).find((x) => x.id === S.chat.projectId);
    return {
      newSession: true,
      sessionId: '',
      cwd: S.chat.cwd || (p && p.path) || '',
      projectId: p && p.kind === 'project' ? p.id : '',
      projectName: S.chat.projectName || (p && p.name) || '',
    };
  }
  let sid = S.chat.targetId;
  if (!sid && S.sesFilter && S.sesFilter.startsWith('s:')) sid = S.sesFilter.slice(2);
  if (!sid) sid = S.activeSession || '';
  return { newSession: false, sessionId: sid || '', cwd: '', projectId: '', projectName: '' };
}

function updateChatBar() {
  if (!el.rcTarget) return;
  const t = currentChatTarget();
  let html = '';
  if (t.newSession) {
    html = `收件对象：<b>新对话</b>${t.projectName ? '（项目：' + esc(t.projectName) + '）' : '（当前目录）'}`;
  } else if (t.sessionId) {
    const title = dialogTitleById(t.sessionId) || '当前对话';
    const follow = !S.chat.targetId && !S.sesFilter;
    html = `收件对象：<b>${esc(title)}</b>${follow ? '（跟随当前对话）' : ''}`;
  } else {
    html = '收件对象：请先在左侧选择对话，或勾选新对话';
  }
  if (el.rcTarget._html !== html) { el.rcTarget._html = html; el.rcTarget.innerHTML = html; }
  if (el.rcNew && el.rcNew.checked !== !!S.chat.newSession) el.rcNew.checked = !!S.chat.newSession;
  const showActs = !t.newSession && !!t.sessionId;
  if (el.rcActions) {
    el.rcActions.hidden = !showActs;
    if (showActs) el.rcActions.dataset.sid = t.sessionId;
  }
}

function startNewInProject(pid) {
  const p = (S.sidebar.projects || []).find((x) => x.id === pid);
  if (!p) return;
  S.chat.newSession = true;
  S.chat.targetId = null;
  S.chat.projectId = p.id;
  S.chat.cwd = p.path || '';
  S.chat.projectName = p.name;
  if (p.kind !== 'project') S.chat.projectId = p.id; // fallback 项目仅用于界面，发送时不带 project_id
  if (el.rcNew) el.rcNew.checked = true;
  // 保证这个项目展开
  S.prjState[p.id] = true;
  savePrjState();
  el.sessions._html = null; S.dirty = true;
  render();
  if (el.rcInput) { el.rcInput.focus(); el.rcInput.placeholder = '给 Hermes 发消息…（Ctrl+Enter 发送）'; }
  railMsg('新对话将归到项目：' + p.name, 'ok');
}

async function sendChatFromRail() {
  if (S.chat.busy) return;
  const text = String((el.rcInput && el.rcInput.value) || '').trim();
  if (!text) { railMsg('请输入要发送的内容', 'err'); if (el.rcInput) el.rcInput.focus(); return; }
  if (text.length > 8000) { railMsg('内容太长（最多 8000 字）', 'err'); return; }
  const t = currentChatTarget();
  if (!t.newSession && !t.sessionId) { railMsg('请先选择对话，或勾选新对话', 'err'); return; }
  S.chat.busy = true;
  if (el.rcSend) { el.rcSend.disabled = true; el.rcSend.textContent = '发送中…'; }
  railMsg(t.newSession ? '正在创建新对话并发送…' : '正在发送到 Hermes…', '');
  const body = { text, new_session: !!t.newSession };
  if (t.newSession) {
    if (t.cwd) body.cwd = t.cwd;
    if (t.projectId && /^p_/.test(t.projectId)) body.project_id = t.projectId;
  } else {
    body.session_id = t.sessionId;
  }
  try {
    const r = await fetch('/api/chat/send', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j && j.ok) {
      if (el.rcInput) el.rcInput.value = '';
      railMsg('已发送，等待 Hermes 接收…', 'ok');
      if (t.newSession) {
        S.chat.newSession = false;
        S.chat.projectId = null;
        S.chat.cwd = '';
        S.chat.projectName = '';
        S.chat.targetId = j.session_id || null;
        if (el.rcNew) el.rcNew.checked = false;
        if (el.rcInput) el.rcInput.placeholder = '给 Hermes 发消息…（Ctrl+Enter 发送）';
        S.sesFilter = null;
        setFollow(true, { persist: false });
        saveSesFilter();
      } else {
        S.chat.targetId = j.session_id || t.sessionId;
      }
      setTimeout(() => fetchSidebar(true), 350);
      setTimeout(() => fetchSidebar(true), 1800);
      if (!t.newSession) {
        setTimeout(() => { fetchSidebar(true); openDialogForView(S.chat.targetId || t.sessionId); }, 450);
      }
      S.dirty = true;
    } else {
      railMsg((j && j.error) || ('发送失败（HTTP ' + r.status + '）'), 'err');
    }
  } catch (e) {
    railMsg('发送失败：' + ((e && e.message) || e), 'err');
  } finally {
    S.chat.busy = false;
    if (el.rcSend) { el.rcSend.disabled = false; el.rcSend.textContent = '发送'; }
    updateChatBar();
  }
}

async function renameDialog(sid, title) {
  if (!sid || !title) return;
  railMsg('正在重命名…', '');
  try {
    const r = await fetch('/api/chat/rename', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sid, title }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j && j.ok) {
      const c = (S.sidebar.dialogs || []).find((x) => x.id === sid);
      if (c) c.title = title;
      const s = S.sessions.get(sid);
      if (s) s.title = title;
      railMsg('已重命名', 'ok');
      await fetchSidebar(true);
      S.dirty = true; el.sessions._html = null; render();
    } else {
      railMsg((j && j.error) || '重命名失败', 'err');
    }
  } catch (e) { railMsg('重命名失败：' + ((e && e.message) || e), 'err'); }
}

async function branchDialog(sid) {
  if (!sid) return;
  const base = dialogTitleById(sid) || '';
  const input = await railPrompt({
    title: '创建分支',
    label: '输入新分支的名称（留空时由 Hermes 自动命名）',
    value: base ? base + ' 分支' : '',
    placeholder: '分支名称',
    okText: '创建分支',
  });
  if (input === null) return;
  railMsg('正在创建分支…', '');
  try {
    const r = await fetch('/api/chat/branch', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sid, title: input }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j && j.ok) {
      railMsg('分支已创建', 'ok');
      await fetchSidebar(true);
      if (j.session_id) {
        setTimeout(async () => { await fetchSidebar(true); openDialogForView(j.session_id); }, 550);
      }
    } else {
      railMsg((j && j.error) || '创建分支失败', 'err');
    }
  } catch (e) { railMsg('创建分支失败：' + ((e && e.message) || e), 'err'); }
}

function initRailChat() {
  if (el.rcSend) el.rcSend.addEventListener('click', () => sendChatFromRail());
  if (el.rcInput) {
    el.rcInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendChatFromRail(); }
    });
  }
  if (el.rcNew) {
    el.rcNew.addEventListener('change', () => {
      if (el.rcNew.checked) {
        const t = currentChatTarget();
        S.chat.newSession = true;
        if (!S.chat.cwd) {
          const sid = S.chat.targetId || (S.sesFilter && S.sesFilter.startsWith('s:') ? S.sesFilter.slice(2) : '') || S.activeSession || '';
          const cat = (S.sidebar.dialogs || []).find((x) => x.id === sid);
          if (cat) {
            S.chat.cwd = cat.cwd || '';
            const p = (S.sidebar.projects || []).find((x) => x.id === cat.projectId);
            S.chat.projectId = p ? p.id : null;
            S.chat.projectName = p ? p.name : '';
          }
        }
        if (S.chat.cwd) {
          const p = (S.sidebar.projects || []).find((x) => x.id === S.chat.projectId || x.path === S.chat.cwd);
          if (p) { S.chat.projectId = p.id; S.chat.projectName = p.name; }
        }
      } else {
        S.chat.newSession = false;
        S.chat.projectId = null;
        S.chat.cwd = '';
        S.chat.projectName = '';
        if (el.rcInput) el.rcInput.placeholder = '给 Hermes 发消息…（Ctrl+Enter 发送）';
      }
      updateChatBar();
    });
  }
  if (el.rcActions) {
    el.rcActions.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const sid = el.rcActions.dataset.sid || '';
      if (!sid) return;
      const act = b.dataset.act;
      if (act === 'rename') {
        const cur = dialogTitleById(sid);
        const v = await railPrompt({ title: '重命名对话', label: '新的对话标题（会同步改 Hermes 里的标题）', value: cur, placeholder: '对话标题', okText: '保存' });
        if (v === null) return;
        if (!v) { railMsg('标题不能为空', 'err'); return; }
        await renameDialog(sid, v);
      } else if (act === 'branch') {
        await branchDialog(sid);
      } else if (act === 'hide') {
        setHidden('s:' + sid, true);
        railMsg('已隐藏该对话', 'ok');
      }
    });
  }
}

/* ---------------------------------------------- 隐藏 / 删除对话 */

function saveHidden() {
  try { localStorage.setItem('tv-hidden', JSON.stringify([...S.hidden])); } catch { /* noop */ }
}

/** 被隐藏的对话框名下所有 sessionId（续聊会产生多段会话，一起算） */
function hiddenSessionIds() {
  if (!S.hidden.size || S.showHidden) return null;
  const out = new Set();
  for (const key of S.hidden) {
    const d = S.dialogs.get(key);
    if (d) for (const id of d.ids) out.add(id);
    else if (String(key).startsWith('s:')) out.add(String(key).slice(2));
  }
  return out.size ? out : null;
}

/** 列表头上那个「已隐藏 N」开关；没有隐藏的对话框就不出现 */
function paintHiddenToggle(n) {
  const b = el.btnHidden;
  if (!n) {
    if (!b.hidden) b.hidden = true;
    S.showHidden = false;
    return;
  }
  b.hidden = false;
  const txt = S.showHidden ? '收起已隐藏' : `已隐藏 ${n}`;
  if (b.textContent !== txt) b.textContent = txt;
  b.classList.toggle('on', S.showHidden);
  b.title = S.showHidden ? '不再列出隐藏的对话框' : '把隐藏的对话框也列出来，右键可取消隐藏';
}

el.btnHidden.addEventListener('click', () => {
  S.showHidden = !S.showHidden;
  el.sessions._html = null; S.dirty = true; render();
});

function setHidden(key, on) {
  if (on) S.hidden.add(key); else S.hidden.delete(key);
  saveHidden();
  if (on && S.sesFilter === key) { S.sesFilter = null; setFollow(true, { persist: false }); }
  el.sessions._html = null; S.dirty = true; render();
}

async function deleteDialog(key) {
  const d = S.dialogs.get(key);
  const ids = d ? d.ids.slice() : (String(key).startsWith('s:') ? [String(key).slice(2)] : []);
  if (!ids.length) return;
  try {
    await fetch('/api/sessions/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
  } catch { /* 服务端通过 SSE 推 session-remove；请求失败时列表保持原样 */ }
  S.sidebar.dialogs = (S.sidebar.dialogs || []).filter((x) => !ids.includes(x.id));
  if (S.sesFilter === key) {
    S.chat.targetId = null;
    S.sesFilter = null;
    setFollow(true, { persist: false });
  }
  // 删掉的对话框以后再出现就是新的开始，不该继续沿用隐藏状态
  if (S.hidden.delete(key)) saveHidden();
  el.sessions._html = null; S.dirty = true;
  updateChatBar();
  fetchSidebar();
}

/**
 * 右键菜单。两个动作区别很大，菜单上写明白：
 *   隐藏 —— 只是不在列表里显示，记录都在，随时可以取消隐藏
 *   删除记录 —— 把看板上这个对话框的任务清掉；Hermes 里的对话不受影响，
 *               它再有新动作时会作为新记录重新出现
 * 删除要点第二下确认，避免右键一滑手就没了。
 */
const Ctx = (() => {
  let key = null;

  function open(k, x, y) {
    const sid = String(k || '').startsWith('s:') ? String(k).slice(2) : '';
    const d = S.dialogs.get(k);
    const cat = (S.sidebar.dialogs || []).find((x) => x.id === sid);
    if (!d && !cat) return;
    key = k;
    const hid = S.hidden.has(k);
    const name = cat ? cat.title : d.name;
    const n = d ? d.ok + d.error + d.running : null;
    el.ctx.innerHTML = `
      <div class="ctx-title">${esc(name)}</div>
      <button type="button" role="menuitem" data-a="rename">重命名<small>修改 Hermes 里的对话标题</small></button>
      <button type="button" role="menuitem" data-a="branch">创建分支<small>把当前对话记录复制成一个新分支</small></button>
      <button type="button" role="menuitem" data-a="${hid ? 'unhide' : 'hide'}">${hid ? '取消隐藏' : '隐藏对话'}<small>${hid ? '重新显示在列表里' : '不在列表中显示，记录保留'}</small></button>
      <button type="button" role="menuitem" data-a="delete" class="danger">删除记录<small>清掉看板上它的${n == null ? '' : ' ' + n + ' 个'}任务，不影响 Hermes 里的对话</small></button>`;
    el.ctx.hidden = false;
    // 贴着鼠标，但不能出屏幕
    const r = el.ctx.getBoundingClientRect();
    el.ctx.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 6)) + 'px';
    el.ctx.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 6)) + 'px';
    el.ctx.querySelector('button').focus();
  }

  function close() {
    if (el.ctx.hidden) return;
    el.ctx.hidden = true;
    key = null;
  }

  el.ctx.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !key) return;
    const a = b.dataset.a;
    const k = key;
    if (a === 'hide') { setHidden(k, true); close(); }
    else if (a === 'unhide') { setHidden(k, false); close(); }
    else if (a === 'rename') {
      const sid = k.startsWith('s:') ? k.slice(2) : '';
      const cur = dialogTitleById(sid);
      close();
      railPrompt({ title: '重命名对话', label: '新的对话标题（会同步改 Hermes 里的标题）', value: cur, placeholder: '对话标题', okText: '保存' })
        .then((v) => {
          if (v === null) return;
          if (!v) { railMsg('标题不能为空', 'err'); return; }
          return renameDialog(sid, v);
        });
    } else if (a === 'branch') {
      const sid = k.startsWith('s:') ? k.slice(2) : '';
      close();
      branchDialog(sid);
    } else if (a === 'delete') {
      b.dataset.a = 'confirm';
      b.classList.add('armed');
      b.innerHTML = '确认删除<small>再点一次就删，点别处取消</small>';
    } else if (a === 'confirm') { close(); deleteDialog(k); }
  });
  el.ctx.addEventListener('keydown', (e) => {
    const items = [...el.ctx.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  document.addEventListener('mousedown', (e) => { if (!el.ctx.contains(e.target)) close(); });
  addEventListener('blur', close);
  addEventListener('resize', close);
  el.sessions.addEventListener('scroll', close);

  return { open, close, isOpen: () => !el.ctx.hidden };
})();

el.sessions.addEventListener('contextmenu', (e) => {
  const n = e.target.closest('.dlg-row, .br-row');
  if (!n) return;
  e.preventDefault();
  Ctx.open(n.dataset.key, e.clientX, e.clientY);
});

el.sessions.addEventListener('click', (e) => {
  const more = e.target.closest('.dlg-more');
  if (more) {
    e.preventDefault(); e.stopPropagation();
    const row = more.closest('.dlg-row, .br-row');
    if (row) { const r = more.getBoundingClientRect(); Ctx.open(row.dataset.key, r.right, r.bottom); }
    return;
  }
  const pnew = e.target.closest('.prj-new');
  if (pnew) { e.preventDefault(); e.stopPropagation(); startNewInProject(pnew.dataset.newp); return; }
  const phead = e.target.closest('.prj-head');
  if (phead) { togglePrj(phead.dataset.p); return; }
  const n = e.target.closest('.dlg-row, .br-row');
  if (!n) return;
  openDialogForView(n.dataset.id);
});

/** persist=false 用于临时状态（比如手动点选对话框），不写进 localStorage */
function setFollow(on, { persist = true } = {}) {
  S.follow = on;
  $('#btn-follow').classList.toggle('active', on);
  if (persist) localStorage.setItem('tv-follow', on ? '1' : '0');
  paintViewButtons();
}

/** 工具栏上「跟随 / 全部会话」两个视图按钮的选中态 */
function paintViewButtons() {
  const all = $('#btn-all-ses');
  if (all) all.classList.toggle('active', !S.follow && !S.sesFilter);
}

/**
 * 手动选中的会话要记住：看板会因为前端资源更新、服务重启自动刷新，
 * 刷新后如果回到「跟随」，你看的是 Sanger 质控，屏幕上却会跳到最近活跃的
 * 另一个会话（比如 ALV 分型），看起来就像两个会话的输出串了。
 */
function saveSesFilter() {
  try {
    if (S.sesFilter) localStorage.setItem('tv-ses-filter', S.sesFilter);
    else localStorage.removeItem('tv-ses-filter');
  } catch { /* noop */ }
}

function restoreSesFilter() {
  if (S._filterRestored || !S.sessions.size) return;
  let k = '';
  try { k = localStorage.getItem('tv-ses-filter') || ''; } catch { /* noop */ }
  S._filterRestored = true;
  if (!k) return;
  const s = S.sessions.get(k);
  const dk = S.dialogs.has(k) ? k : (s && (s.dialogKey || 's:' + s.id));
  if (dk) {
    S.sesFilter = dk;
    setFollow(false, { persist: false });
  } else {
    try { localStorage.removeItem('tv-ses-filter'); } catch { /* noop */ }
  }
}

/* -------------------------------------------- 主机指标 CPU/GPU/RAM */

const GAUGES = {};
for (const k of ['cpu', 'gpu', 'ram']) {
  const root = el.sysmon.querySelector('.g-' + k);
  GAUGES[k] = { root, bar: root.querySelector('.g-bar i'), val: root.querySelector('.g-v') };
}

function setGauge(k, pct, text, title) {
  const g = GAUGES[k];
  if (pct == null) {
    if (g._off !== true) { g._off = true; g.root.className = 'gauge g-' + k + ' off'; g.bar.style.width = '0%'; }
    if (g._t !== text) { g._t = text; g.val.textContent = text; }
    g.root.title = title || '';
    return;
  }
  g._off = false;
  const w = Math.max(0, Math.min(100, pct));
  // 负载分档上色：<70 常态，70~89 琥珀，≥90 红
  const lvl = w >= 90 ? ' hot' : w >= 70 ? ' warn' : '';
  const cls = 'gauge g-' + k + lvl;
  if (g.root.className !== cls) g.root.className = cls;
  const ws = w.toFixed(0) + '%';
  if (g._w !== ws) { g._w = ws; g.bar.style.width = ws; }
  if (g._t !== text) { g._t = text; g.val.textContent = text; }
  if (g._ti !== title) { g._ti = title; g.root.title = title || ''; }
}

function paintSys(s) {
  if (!s) return;
  setGauge('cpu', s.cpu, s.cpu.toFixed(0) + '%', `处理器 ${s.cpu.toFixed(1)}% · ${s.cores} 核`);

  if (s.gpu) {
    const g = s.gpu;
    const extra = [g.name, `显存 ${g.memUsedMB}/${g.memTotalMB}MB (${g.memPct}%)`,
      g.temp != null ? `${g.temp}°C` : null, g.count > 1 ? `${g.count} 张卡` : null]
      .filter(Boolean).join(' · ');
    setGauge('gpu', g.util, g.util.toFixed(0) + '%' + (g.temp != null ? ` ${g.temp}°` : ''), extra);
  } else {
    setGauge('gpu', null, '不可用', '未检测到英伟达显卡（需要 nvidia-smi）');
  }

  const r = s.ram;
  setGauge('ram', r.pct, r.usedGB + '/' + r.totalGB + 'G', `内存 ${r.pct}% · ${r.usedGB} / ${r.totalGB} GB`);
}

/* ------------------------------------------------------------ 图片放大 */
/* ------------------------------------------------------------ 脉冲图 */
const pctx = el.pulse.getContext('2d');

/** #rrggbb / #rgb → rgba(...)，用于让渐变跟随主题色 */
function fade(hex, a) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return `rgba(34,224,255,${a})`;
  let s = m[1];
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const n = parseInt(s, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** 按元素实际尺寸与设备像素比调整画布，避免模糊和拉伸 */
function sizePulse() {
  const r = el.pulse.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (el.pulse.width !== w || el.pulse.height !== h) {
    el.pulse.width = w; el.pulse.height = h;
  }
  pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return true;
}
window.addEventListener('resize', () => { sizePulse(); drawPulse(); });

function drawPulse() {
  if (!sizePulse()) return;
  const dpr = window.devicePixelRatio || 1;
  const w = el.pulse.width / dpr, h = el.pulse.height / dpr;
  pctx.clearRect(0, 0, w, h);
  const max = Math.max(3, ...S.pulse);
  const step = w / (S.pulse.length - 1);
  const css = getComputedStyle(document.body);
  const cy = css.getPropertyValue('--cy').trim() || '#22e0ff';

  pctx.strokeStyle = 'rgba(96,196,255,.10)';
  pctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const y = (h / 4) * i + .5;
    pctx.beginPath(); pctx.moveTo(0, y); pctx.lineTo(w, y); pctx.stroke();
  }
  pctx.beginPath();
  S.pulse.forEach((v, i) => {
    const x = i * step, y = h - 3 - (v / max) * (h - 8);
    i ? pctx.lineTo(x, y) : pctx.moveTo(x, y);
  });
  pctx.strokeStyle = cy; pctx.lineWidth = 1.4;
  pctx.shadowColor = cy; pctx.shadowBlur = 7;
  pctx.stroke();
  pctx.shadowBlur = 0;
  pctx.lineTo(w, h); pctx.lineTo(0, h); pctx.closePath();
  // 填充跟随主题色，不写死青色（琥珀主题下否则会串色）
  const g = pctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, fade(cy, .26)); g.addColorStop(1, fade(cy, 0));
  pctx.fillStyle = g; pctx.fill();
}
setInterval(() => { S.pulse.shift(); S.pulse.push(0); drawPulse(); }, 1000);

/* ------------------------------------------------------------ 循环 */
setInterval(() => {
  el.clock.textContent = hhmmss(Date.now());
  const up = Date.now() - S.serverStart;
  el.uptime.textContent = (Math.max(0, up) / 3600000).toFixed(1) + 'h';
  // 运行中卡片的计时器
  for (const [k, c] of S.cards) {
    const t = S.tasks.get(k);
    if (!t || t.status !== 'running') continue;
    c.time.textContent = dur(Date.now() - t.startedAt);
    // 等待型命令的倒计时没有事件驱动，得自己走
    if (c.mode !== 'in' && !t.outputText && t.plan && t.plan.waitMs) paintPlan(c, t);
  }
  // 结束卡的安静期到点了：没有新事件也要重渲一次，否则卡片要等到下一次事件才出现
  if (S.nextCheck && Date.now() >= S.nextCheck) { S.nextCheck = 0; S.dirty = true; }
}, 500);

/** 前端异常报回服务端写日志（看板窗口没有开发者工具）。同一条只报一次 */
const reported = new Set();
function reportError(where, e) {
  const msg = (e && e.message) || String(e);
  const key = where + '|' + msg;
  try { console.error('[' + where + ']', e); } catch { /* noop */ }
  if (reported.has(key) || reported.size > 30) return;
  reported.add(key);
  try {
    fetch('/api/client-log', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ where, msg, stack: e && e.stack }),
    }).catch(() => {});
  } catch { /* noop */ }
}
addEventListener('error', (ev) => reportError('window.onerror', ev.error || ev.message));
addEventListener('unhandledrejection', (ev) => reportError('unhandledrejection', ev.reason));

setInterval(() => {
  if (!S.dirty) return;
  S.dirty = false;
  try { render(); } catch (e) { reportError('render', e); }
}, 200);

/* ------------------------------------------------------------ 交互 */
document.getElementById('filters').addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  if (S.growthView) { S.growthView = false; S._growthSig = ''; if (el.growth) el.growth.hidden = true; }
  S.filter = b.dataset.f;
  document.querySelectorAll('#filters .chip').forEach((x) => x.classList.toggle('active', x === b));
  S.dirty = true;
});
el.q.addEventListener('input', () => { S.query = el.q.value.trim(); S.dirty = true; });
$('#btn-clear').addEventListener('click', () => fetch('/api/clear', { method: 'POST' }));
$('#btn-theme').addEventListener('click', () => {
  // 暗色 → 明亮 → 琥珀 → 暗色；明亮模式一次点击就能到
  const order = ['', 'theme-light', 'theme-amber'];
  const current = order.find((x) => x && document.body.classList.contains(x)) || '';
  const next = order[(order.indexOf(current) + 1) % order.length];
  applyTheme(next);
  S.dirty = true;
  render();
});

const THEME_NAMES = { '': '深海', 'theme-light': '晨光', 'theme-amber': '琥珀' };
function applyTheme(name, persist = true) {
  document.body.classList.remove('theme-light', 'theme-amber');
  if (name) document.body.classList.add(name);
  const b = $('#btn-theme');
  if (b) {
    b.textContent = THEME_NAMES[name] || '深海';
    b.title = name === 'theme-light' ? '当前配色：晨光，点击切换琥珀' :
      name === 'theme-amber' ? '当前配色：琥珀，点击切换深海' : '当前配色：深海，点击切换晨光';
  }
  if (persist) localStorage.setItem('tv-theme', name || '');
}
$('#btn-follow').addEventListener('click', () => {
  if (S.growthView) { S.growthView = false; S._growthSig = ''; if (el.growth) el.growth.hidden = true; }
  setFollow(!S.follow);
  if (S.follow) { S.sesFilter = null; saveSesFilter(); }     // 回到跟随就清掉手动过滤
  el.sessions._html = null; S.dirty = true; render();
});
$('#btn-all-ses').addEventListener('click', () => {
  if (S.growthView) { S.growthView = false; S._growthSig = ''; if (el.growth) el.growth.hidden = true; }
  S.sesFilter = null;
  setFollow(false);
  saveSesFilter();
  el.sessions._html = null; S.dirty = true; render();
});
$('#btn-growth').addEventListener('click', () => {
  // 同一瞬间的双击/重复事件会让开关翻两次，看起来像“点不动”；这里做一次防抖
  const t = Date.now();
  if (t - (S._growthClickAt || 0) < 450) return;
  S._growthClickAt = t;
  if (S.growthView) { exitGrowth(); return; }
  S.growthView = true;
  S.growthNew = 0;
  S._growthSig = '';
  S.dirty = true; render();
  requestAnimationFrame(() => { if (el.growth) el.growth.scrollTop = 0; });
});
el.wbText.addEventListener('click', () => el.workbar.classList.toggle('open'));
el.subbar.addEventListener('click', (e) => {
  const tab = e.target.closest('.sb-tab');
  if (tab) {
    S.subFocus = tab.dataset.id;
    S.subbarSig = '';
    S.dirty = true; render();
    return;
  }
  const p = e.target.closest('.sb-parent');
  if (p && p.dataset.sid) {
    S.sesFilter = p.dataset.sid;
    setFollow(false, { persist: false });
    saveSesFilter();
    if (S.growthView) { S.growthView = false; S._growthSig = ''; if (el.growth) el.growth.hidden = true; }
    el.sessions._html = null; S.dirty = true; render();
  }
});
el.wbSes.addEventListener('click', (e) => {
  e.stopPropagation();
  const s = S.sessions.get(S.workSessionId);
  if (!s) return;
  S.sesFilter = s.dialogKey || 's:' + s.id;
  setFollow(false, { persist: false });
  saveSesFilter();
  S.growthView = false;
  el.sessions._html = null; S.dirty = true; render();
});
el.growth.addEventListener('click', (e) => {
  if (e.target.closest('.g-back')) {
    exitGrowth();
    return;
  }
  const card = e.target.closest('.g-card');
  if (card) {
    S.growthFocus = card.dataset.focus || 'all';
    S._growthSig = '';
    S.dirty = true; render();
    requestAnimationFrame(() => {
      const head = el.growth && el.growth.querySelector('.g-time-head');
      if (head) head.scrollIntoView({ block: 'start' });
    });
    return;
  }
  const f = e.target.closest('.g-filters button, .g-reset');
  if (f) {
    S.growthFocus = f.dataset.focus || 'all';
    S._growthSig = '';
    S.dirty = true; render();
    return;
  }
  const ses = e.target.closest('.g-ses');
  if (ses) {
    e.stopPropagation();
    const s = S.sessions.get(ses.dataset.sid);
    if (!s) return;
    S.sesFilter = s.dialogKey || 's:' + s.id;
    setFollow(false, { persist: false });
    saveSesFilter();
    S.growthView = false;
    S._growthSig = '';
    el.sessions._html = null; S.dirty = true; render();
    return;
  }
  const row = e.target.closest('.g-row');
  if (row) row.classList.toggle('open');
});
addEventListener('resize', () => { if (S.growthView) { drawGrowthChart(); drawGrowthSparks(); } });
$('#btn-group').addEventListener('click', (e) => {
  if (S.growthView) { S.growthView = false; S._growthSig = ''; if (el.growth) el.growth.hidden = true; }
  S.grouped = !S.grouped;
  e.currentTarget.classList.toggle('active', S.grouped);
  localStorage.setItem('tv-grouped', S.grouped ? '1' : '');
  S.dirty = true; render();
});
$('#btn-window').addEventListener('click', (e) => {
  const next = e.currentTarget.classList.toggle('active') ? 'corner' : 'maximized';
  e.currentTarget.textContent = next === 'corner' ? '停靠' : '窗口';
  fetch('/api/window?mode=' + next, { method: 'POST' });
});
$('#btn-density').addEventListener('click', () => {
  document.body.classList.toggle('dense');
  localStorage.setItem('tv-dense', document.body.classList.contains('dense') ? '1' : '');
});
$('#tick-toggle').addEventListener('click', () => {
  el.ticker.classList.toggle('open');
  $('#tick-toggle').textContent = el.ticker.classList.contains('open') ? '▼' : '▲';
});
document.addEventListener('keydown', (e) => {
  if (Light.isOpen()) { Light.key(e); return; }
  if (Ctx.isOpen()) { if (e.key === 'Escape') { e.preventDefault(); Ctx.close(); } return; }
  if (e.key === '/' && document.activeElement !== el.q) { e.preventDefault(); el.q.focus(); }
  if (e.key === 'Escape') {
    if (S.growthView) { exitGrowth(); return; }
    el.q.value = ''; S.query = ''; S.sesFilter = null; saveSesFilter(); paintViewButtons(); el.sessions._html = null; S.dirty = true;
  }
  if (e.key === 'f' && document.activeElement !== el.q) $('#btn-follow').click();
});

const savedTheme = localStorage.getItem('tv-theme') || '';
applyTheme(savedTheme === 'theme-light' || savedTheme === 'theme-amber' ? savedTheme : '', false);
if (localStorage.getItem('tv-dense')) document.body.classList.add('dense');
if (localStorage.getItem('tv-grouped')) { S.grouped = true; $('#btn-group').classList.add('active'); }
if (localStorage.getItem('tv-follow') === '0') setFollow(false);
// 旧版 dialogKey 是「d:标题|目录」，现在只认标题（t:标题）；已经隐藏的对话框要跟着换 key，
// 否则升级后它们会突然全都冒出来。
try {
  for (const k of JSON.parse(localStorage.getItem('tv-hidden') || '[]')) {
    S.hidden.add(String(k).replace(/^d:([^|]*)\|[\s\S]*$/, 't:$1'));
  }
} catch { /* noop */ }
addEventListener('resize', () => { S.dirty = true; });
try { for (const k of JSON.parse(localStorage.getItem('tv-done-shown') || '[]')) S.doneShown.add(k); } catch { /* noop */ }
try {
  const ps = JSON.parse(localStorage.getItem('tv-prj-state') || '{}');
  if (ps && typeof ps === 'object' && !Array.isArray(ps)) S.prjState = ps;
} catch { /* noop */ }
initRailChat();
fetchSidebar(true);
setInterval(() => fetchSidebar(), 3000);

drawPulse();
fetch('/api/health', { cache: 'no-store' }).then((r) => r.json()).then((d) => {
  if (el.ver && d && d.version) el.ver.textContent = 'v' + d.version;
}).catch(() => {});
// 兜底：每 5 秒对一次服务端版本；页面若是旧缓存或漏掉 ver 事件，也能自己刷新到新版本
setInterval(() => {
  fetch('/api/health', { cache: 'no-store' }).then((r) => r.json()).then((d) => {
    if (d && d.version && el.ver && el.ver.textContent !== 'v' + d.version) location.reload();
  }).catch(() => {});
}, 5000);
connect();
render();

/* 选中文字自动复制，并提示“已复制” */
(() => {
  const toast = document.createElement('div');
  toast.className = 'copy-toast';
  toast.textContent = '已复制';
  toast.setAttribute('role', 'status');
  document.body.appendChild(toast);
  let hideTimer = null;
  let lastText = '';
  let lastAt = 0;
  let lastToastAt = 0;
  let lastRect = null;
  const place = (rect) => {
    const pad = 8;
    const tw = toast.offsetWidth || 64;
    const th = toast.offsetHeight || 26;
    let x = innerWidth - tw - 18;
    let y = innerHeight - th - 18;
    if (rect && (rect.width || rect.height)) {
      // 跟随复制内容：默认贴在选区的右下角
      x = rect.right + 8;
      y = rect.bottom + 6;
      if (x + tw > innerWidth - pad) x = Math.max(pad, Math.min(rect.left, innerWidth - tw - pad));
      if (y + th > innerHeight - pad) y = Math.max(pad, rect.top - th - 6);
    }
    x = Math.max(pad, Math.min(x, innerWidth - tw - pad));
    y = Math.max(pad, Math.min(y, innerHeight - th - pad));
    toast.style.left = Math.round(x) + 'px';
    toast.style.top = Math.round(y) + 'px';
  };
  const show = (rect) => {
    const t = Date.now();
    if (t - lastToastAt < 120) return;
    lastToastAt = t;
    place(rect || lastRect);
    toast.classList.add('show');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => toast.classList.remove('show'), 1400);
  };
  const copySelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = sel.toString();
    if (!text || !text.trim()) return;
    let rect = null;
    try {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r && (r.width || r.height)) rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    } catch { /* noop */ }
    if (rect) lastRect = rect;
    if (text === lastText && Date.now() - lastAt < 600) { show(rect); return; }
    lastText = text;
    lastAt = Date.now();
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        show(rect);
      } catch { /* 忽略 */ }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => show(rect), fallback);
    } else {
      fallback();
    }
  };
  document.addEventListener('mouseup', (e) => {
    if (e.button !== 0) return;
    setTimeout(copySelection, 0);
  });
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift' || e.shiftKey || e.key === 'Control') setTimeout(copySelection, 0);
  });
})();
