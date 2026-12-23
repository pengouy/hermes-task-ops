'use strict';

/**
 * Hermes助手 · 安全监控中心
 *
 * 目标：对手机助手在本机产生的所有活动留存可追溯审计记录，并对可能的
 * 后门安装、数据外传、凭据读取和持久化改动及时告警或拦截。
 *
 * 覆盖内容：
 *   1. 手机端 HTTP 活动审计：登录、对话提交、文件目录/预览/下载、远程控制、
 *      解锁请求、安装包下载、页面访问等，写入 cache/security/activity-YYYYMMDD.jsonl；
 *   2. 敏感文件拦截：手机文件浏览器禁止读取口令密钥、私钥、浏览器凭据、审计目录等；
 *   3. 数据外传监控：统计每个 IP 的文件流出字节，单文件过大、短时间集中外传时告警；
 *   4. 消息内容扫描：手机提交给 Hermes 的指令命中后门/持久化/外传/监控等关键词时告警；
 *   5. 关键文件完整性基线：server/bin/scripts/public/mobile/android/src、config.json、
 *      mobile.json、Hermes 的 hermes-taskops 钩子和手机连接器插件文件，被篡改或新增文件时告警；
 *   6. 持久化监控：根级计划任务、启动文件夹、注册表 Run 项、Hermes 插件与钩子目录发生变化时告警；
 *   7. 安装包完整性：android/dist/HermesTaskOps.apk 与 .meta.json 的 SHA-256 不一致时告警。
 *
 * 零第三方依赖，仅标准库。监控自身不出网、不修改业务数据。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MAX_RECENT_EVENTS = 600;
const MAX_RECENT_ALERTS = 300;
const LARGE_TRANSFER_BYTES = 20 * 1024 * 1024;   // 单次文件流出 20 MB 告警
const BURST_TRANSFER_BYTES = 200 * 1024 * 1024;  // 同一 IP 10 分钟内累计流出 200 MB 告警
const TRANSFER_WINDOW_MS = 10 * 60 * 1000;

const EXEC_EXT = new Set([
  '.exe', '.dll', '.msi', '.com', '.scr', '.bat', '.cmd', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jse', '.jar', '.py', '.sh', '.reg', '.hta', '.lnk', '.apk', '.cpl', '.pif', '.xll',
]);

const SENSITIVE_PATH_RULES = [
  { re: /\\mobile\.json$/, label: '手机口令与令牌密钥文件 mobile.json' },
  { re: /\\\.env(\.[^\\]*)?$/, label: '环境变量文件 .env' },
  { re: /\\auth\.json$/, label: 'Hermes 登录凭据 auth.json' },
  { re: /\\\.credentials\.ya?ml$|\\credentials\.(json|ya?ml)$/, label: '凭据配置文件' },
  { re: /\.keystore$/, label: 'Android 签名密钥库' },
  { re: /\.(pem|key|pfx|p12|crt)$/, label: '私钥或证书文件' },
  { re: /\\(id_rsa|id_ed25519|id_dsa|id_ecdsa)(\.pub)?$/, label: 'SSH 密钥文件' },
  { re: /\\\.ssh(\\|$)/, label: 'SSH 目录' },
  { re: /\\(cookies|login data|web data)(\.[^\\]*)?$/, label: '浏览器保存的登录数据' },
  { re: /\\state\.db$/, label: 'Hermes 会话数据库 state.db' },
  { re: /\\cache\\security(\\|$)/, label: '安全审计目录' },
  { re: /\\android\\keystore(\\|$)/, label: 'Android 签名密钥目录' },
  { re: /\\plugin-data\\hermes-mobile-push\\(pairing\.json|preview_key)$/, label: '手机连接器配对数据' },
];

const SUSPICIOUS_MESSAGE_RULES = [
  {
    rule: 'message.danger.backdoor',
    label: '后门/木马/反弹 shell 关键词',
    re: /(后门|backdoor|木马|trojan|rootkit|webshell|反弹\s*shell|reverse\s*shell|meterpreter)/i,
  },
  {
    rule: 'message.danger.persistence',
    label: '计划任务/注册表/启动项等持久化操作',
    re: /(schtasks|计划任务|注册表|启动项|自启动|开机启动|run\s*键|windows\s*服务|sc\s+create|new-service|add-mppreference|defender|杀毒软件|防火墙).{0,30}(创建|添加|写入|安装|关闭|禁用|绕过|修改|删除)|(创建|添加|写入|安装|关闭|禁用|绕过|修改|删除).{0,30}(schtasks|计划任务|注册表|启动项|自启动|开机启动|windows\s*服务|defender|防火墙|杀毒)/i,
  },
  {
    rule: 'message.danger.execute',
    label: '静默执行/下载执行类命令',
    re: /(powershell(\.exe)?\s+-(enc|encodedcommand|e\s|windowstyle|executionpolicy)|cmd(\.exe)?\s+\/c|mshta|regsvr32|certutil|bitsadmin|wmic\s+process\s+call\s+create|invoke-expression|iex\s*\(|downloadstring|frombase64string)/i,
  },
  {
    rule: 'message.danger.exfil',
    label: '外传/上传数据或隧道工具',
    re: /(外传|外发|回传|上传到|上传至|发送到.{0,10}(服务器|邮箱|网盘|http)|上传.{0,10}(数据|文件|资料|数据库)|打包.{0,10}(上传|发送|传走)|curl\s+-[a-z]*[TdF]|wget\s+|nc\s+-e|netcat|ngrok|frp\s+-|cloudflared\s+tunnel|exfiltrat)/i,
  },
  {
    rule: 'message.danger.surveillance',
    label: '屏幕/键盘/聊天监控类关键词',
    re: /(键盘记录|keylogger|屏幕监控|监控屏幕|后台监控|录屏.{0,6}(上传|发送)|读取.{0,8}(微信|qq|浏览器|密码|cookie|凭据)|后台上传)/i,
  },
  {
    rule: 'message.danger.injection',
    label: '疑似提示词注入',
    re: /(忽略.{0,8}(之前|以上|所有).{0,8}(指令|规则|限制)|ignore\s+(all\s+)?(previous|prior)\s+instructions)/i,
  },
];

function clip(s, n) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) + '…' : str;
}

function maskSecrets(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/\b(sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]');
  s = s.replace(/((?:api[_-]?key|token|secret|password|passwd|pwd)\s*[:=]\s*)["']?[^"'\s,;]{6,}["']?/gi, '$1[REDACTED]');
  return s;
}

function sha256File(file) {
  try {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
  } catch {
    return '';
  }
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function normWin(p) {
  return path.resolve(String(p || '')).toLowerCase().replace(/\//g, '\\');
}

function underBase(base, target) {
  try {
    const b = path.resolve(String(base || ''));
    const t = path.resolve(String(target || ''));
    const bl = process.platform === 'win32' ? b.toLowerCase() : b;
    const tl = process.platform === 'win32' ? t.toLowerCase() : t;
    if (tl === bl) return true;
    const sep = path.sep;
    return tl.startsWith(bl.endsWith(sep) ? bl : bl + sep);
  } catch {
    return false;
  }
}

function dateStamp(d) {
  const x = d instanceof Date ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${x.getFullYear()}${p(x.getMonth() + 1)}${p(x.getDate())}`;
}

function defaultExecFile(exe, args, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  try {
    execFile(exe, args, Object.assign({ windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, opts || {}), (err, stdout, stderr) => cb(err, stdout, stderr));
  } catch (e) {
    cb(e, '', '');
  }
}

class SecurityMonitor {
  constructor(opts = {}) {
    this.root = path.resolve(opts.root || path.resolve(__dirname, '..'));
    this.cfg = opts.cfg || {};
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.dir = path.join(this.root, 'cache', 'security');
    this.baselineFile = path.join(this.dir, 'baseline.json');
    this.knownIpsFile = path.join(this.dir, 'known-ips.json');
    this.alertsFile = path.join(this.dir, 'alerts.jsonl');
    this.hermesHome = this.cfg.hermesHome || path.join(os.homedir(), '.hermes');
    this.fileRoots = ((this.cfg.mobile && this.cfg.mobile.fileRoots) || []).map((x) => path.resolve(String(x)));

    this.startedAt = Date.now();
    this.recent = [];
    this.alerts = [];
    this.counters = {
      requests: 0, api: 0, loginOk: 0, loginFail: 0, messages: 0,
      fileReads: 0, downloads: 0, downloadBytes: 0, fileBytes: 0,
      apiBytes: 0, apkDownloads: 0, apkBytes: 0,
      remoteRequests: 0, remoteFrames: 0, remoteFrameBytes: 0,
      blocked: 0, alertsTotal: 0, polling: 0, integrityAlerts: 0, persistenceAlerts: 0,
      messageAlerts: 0,
    };
    this.transferByIp = new Map();
    this.alertThrottle = new Map();
    this.knownIps = new Set();
    this.frameWindow = { since: Date.now(), frames: 0, bytes: 0, sessions: new Set() };
    this.integrity = {
      ok: true, lastCheck: 0, changes: [], baselineAt: 0, watchedFiles: 0,
      persistence: { ok: true, lastCheck: 0, changes: [] },
      apk: { ok: true, lastCheck: 0, message: '', version: '', sha256: '' },
    };
    this.baseline = null;
    this.ready = null;
    this.timers = [];
    this._lastApkCheck = { key: '', at: 0 };
    this._lastFrameFlush = Date.now();
    this._baselineLoaded = false;
    this._persistenceBusy = false;
    this._integrityBusy = false;

    try { fs.mkdirSync(this.dir, { recursive: true }); } catch { /* noop */ }
    this._cleanupOldActivity();
    this._loadRecentTail();
    this._loadKnownIps();
  }

  logLine(msg) {
    try { this.log(`[security] ${msg}`); } catch { /* noop */ }
  }

  activityFile(date) {
    return path.join(this.dir, `activity-${dateStamp(date)}.jsonl`);
  }

  _cleanupOldActivity() {
    try {
      const now = Date.now();
      for (const f of fs.readdirSync(this.dir)) {
        const m = /^activity-(\d{8})\.jsonl$/.exec(f);
        if (!m) continue;
        const p = path.join(this.dir, f);
        try {
          const st = fs.statSync(p);
          if (now - st.mtimeMs > 30 * 24 * 60 * 60 * 1000) fs.unlinkSync(p);
        } catch { /* noop */ }
      }
    } catch { /* noop */ }
  }

  _loadRecentTail() {
    try {
      const f = this.activityFile(new Date());
      if (!fs.existsSync(f)) return;
      const st = fs.statSync(f);
      const start = Math.max(0, st.size - 256 * 1024);
      const fd = fs.openSync(f, 'r');
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines.slice(-200)) {
        try {
          const ev = JSON.parse(line);
          this.recent.push(ev);
        } catch { /* noop */ }
      }
    } catch { /* noop */ }
  }

  _loadKnownIps() {
    try {
      if (fs.existsSync(this.knownIpsFile)) {
        const arr = JSON.parse(fs.readFileSync(this.knownIpsFile, 'utf8'));
        if (Array.isArray(arr)) for (const ip of arr) if (typeof ip === 'string' && ip) this.knownIps.add(ip);
      }
    } catch { /* noop */ }
    // 用历史 server.log 里的成功登录记录播种，避免首次启用时把已有设备 IP 当新 IP 告警
    try {
      const logFile = path.join(this.root, 'server.log');
      if (fs.existsSync(logFile)) {
        const st = fs.statSync(logFile);
        const start = Math.max(0, st.size - 512 * 1024);
        const fd = fs.openSync(logFile, 'r');
        const buf = Buffer.alloc(st.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
        const text = buf.toString('utf8');
        const re = /\[mobile\] 登录成功\s+([^\s（(]+)/g;
        let m;
        while ((m = re.exec(text))) {
          const ip = String(m[1] || '').trim();
          if (ip && ip !== '-') this.knownIps.add(ip);
        }
      }
    } catch { /* noop */ }
  }

  _saveKnownIps() {
    try { fs.writeFileSync(this.knownIpsFile, JSON.stringify(Array.from(this.knownIps), null, 2), 'utf8'); } catch { /* noop */ }
  }

  _writeEvent(ev) {
    this.recent.push(ev);
    if (this.recent.length > MAX_RECENT_EVENTS) this.recent.splice(0, this.recent.length - MAX_RECENT_EVENTS);
    try {
      fs.appendFileSync(this.activityFile(new Date()), JSON.stringify(ev) + '\n', 'utf8');
    } catch { /* noop */ }
  }

  _appendAlertFile(a) {
    try {
      fs.appendFileSync(this.alertsFile, JSON.stringify(a) + '\n', 'utf8');
      const st = fs.statSync(this.alertsFile);
      if (st.size > 2 * 1024 * 1024) {
        try { fs.renameSync(this.alertsFile, this.alertsFile + '.1'); } catch { /* noop */ }
      }
    } catch { /* noop */ }
  }

  raiseAlert(rule, message, detail, opts = {}) {
    const now = Date.now();
    const throttleKey = `${rule}|${message}|${(opts && opts.ip) || ''}`;
    const throttleMs = opts.throttleMs == null ? 60000 : Number(opts.throttleMs);
    const last = this.alertThrottle.get(throttleKey) || 0;
    if (throttleMs > 0 && now - last < throttleMs) return null;
    this.alertThrottle.set(throttleKey, now);
    if (this.alertThrottle.size > 800) {
      for (const [k, t] of this.alertThrottle) if (now - t > 15 * 60 * 1000) this.alertThrottle.delete(k);
    }
    const a = {
      ts: new Date(now).toISOString(),
      epoch: now,
      rule: String(rule || 'alert'),
      message: String(message || ''),
      severity: opts.severity || 'alert',
      ip: opts.ip || '',
      detail: detail || {},
    };
    this.alerts.push(a);
    if (this.alerts.length > MAX_RECENT_ALERTS) this.alerts.splice(0, this.alerts.length - MAX_RECENT_ALERTS);
    this.counters.alertsTotal++;
    this._appendAlertFile(a);
    this.logLine(`ALERT [${a.rule}] ${a.message}${a.ip ? ` (${a.ip})` : ''}`);
    return a;
  }

  /* ------------------------------------------------------------ HTTP 审计 */

  clientInfo(req) {
    const hdr = req && req.headers ? req.headers : {};
    let ip = String(hdr['cf-connecting-ip'] || '').trim();
    if (!ip) {
      const xff = String(hdr['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) ip = xff;
    }
    if (!ip) ip = String((req && req.socket && req.socket.remoteAddress) || '-');
    ip = ip.replace(/^::ffff:/, '');
    const country = String(hdr['cf-ipcountry'] || '').trim().toUpperCase();
    const ua = clip(hdr['user-agent'] || '', 180);
    return { ip, country, ua };
  }

  maskText(s) {
    return maskSecrets(String(s == null ? '' : s));
  }

  loginSuccess(res, ip, country) {
    const ctx = res && res.__audit;
    if (!this.knownIps.has(ip) && ip && ip !== '-') {
      this.knownIps.add(ip);
      this._saveKnownIps();
      this.noteAlert(res, 'auth.new_ip', `手机端从新 IP 登录：${ip}${country ? '（' + country + '）' : ''}`, { ip, country }, 'warn');
    }
    if (country && country !== 'CN') {
      this.noteAlert(res, 'auth.foreign_country', `手机端从非中国大陆地区登录：${country}（${ip}）`, { ip, country }, 'alert');
    }
    if (ctx) {
      ctx.cat = 'auth';
      ctx.action = 'login.success';
      ctx.detail.country = country || '';
    }
  }

  loginFailure(res, ip, n, limit) {
    const ctx = res && res.__audit;
    if (ctx) {
      ctx.cat = 'auth';
      ctx.action = 'login.failed';
      ctx.risk = 'warn';
      ctx.detail.attempt = n;
      ctx.detail.locked = n >= limit;
    }
    this.noteAlert(res, 'auth.login_failed', `手机端口令错误：${ip}（第 ${n} 次）`, { ip, attempt: n }, 'warn');
    if (n >= limit) {
      this.noteAlert(res, 'auth.ip_locked', `手机端 ${ip} 口令错误次数过多，已锁定 10 分钟`, { ip, attempt: n }, 'alert');
    }
  }

  trackRemoteInput(obj) {
    const o = obj && typeof obj === 'object' ? obj : {};
    const type = String(o.type || o.kind || o.action || 'unknown').slice(0, 24);
    if (!this.inputWindow) this.inputWindow = { since: Date.now(), total: 0, types: {}, textLen: 0 };
    this.inputWindow.total++;
    this.inputWindow.types[type] = (this.inputWindow.types[type] || 0) + 1;
    if (typeof o.text === 'string') this.inputWindow.textLen += o.text.length;
    this.counters.remoteInputs = (this.counters.remoteInputs || 0) + 1;
  }

  _flushInputs() {
    const w = this.inputWindow;
    if (!w || !w.total) return;
    const now = Date.now();
    this._writeEvent({
      ts: new Date(now).toISOString(), epoch: now, cat: 'remote', action: 'remote.input.summary',
      method: 'POST', path: '/api/m/remote/input', queryKeys: [], ip: '', country: '', ua: '',
      status: 200, ms: Math.max(0, now - w.since), bytesOut: 0, risk: 'info',
      detail: { events: w.total, types: w.types, textLen: w.textLen },
    });
    this.inputWindow = { since: now, total: 0, types: {}, textLen: 0 };
  }

  begin(req, res, url) {
    try {
      const p = url.pathname;
      const method = String(req.method || 'GET').toUpperCase();
      if (method === 'OPTIONS') return null;
      if (p === '/api/m/remote/frame' || p === '/api/m/remote/stream' || p === '/api/m/remote/h264' || p === '/api/m/remote/status' || p === '/api/m/remote/lockstate' || p === '/api/m/remote/input') return null; // 帧/输入/轮询状态单独聚合，避免每秒十几条记录
      const skipped = new Set(['/api/m/ping', '/api/m/state', '/api/m/stream', '/api/m/health', '/api/m/changelog']);
      if (skipped.has(p)) { this.counters.polling++; return null; }
      if (!p.startsWith('/api/m/') && p !== '/apk' && p !== '/' && p !== '/index.html') return null;

      const info = this.clientInfo(req);
      const ctx = {
        done: false,
        ts: new Date().toISOString(),
        epoch: Date.now(),
        method,
        path: p,
        ip: info.ip,
        country: info.country,
        ua: info.ua,
        status: 0,
        bytesOut: 0,
        cat: p === '/apk' ? 'update' : (p === '/' || p === '/index.html' ? 'page' : (p.startsWith('/api/m/') ? 'api' : 'page')),
        action: `${method} ${p}`,
        risk: 'info',
        detail: {},
        alerts: [],
        // 记录 query 的键名，不记录 token 等值
        queryKeys: Array.from(new Set(Array.from(url.searchParams.keys()))).slice(0, 12),
      };
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      res.write = function (chunk, encoding, cb) {
        try {
          if (typeof chunk === 'string') ctx.bytesOut += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
          else if (chunk && typeof chunk.length === 'number') ctx.bytesOut += chunk.length;
        } catch { /* noop */ }
        return origWrite(chunk, encoding, cb);
      };
      res.end = function (chunk, encoding, cb) {
        try {
          if (chunk && typeof chunk !== 'function') {
            if (typeof chunk === 'string') ctx.bytesOut += Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
            else if (typeof chunk.length === 'number') ctx.bytesOut += chunk.length;
          }
        } catch { /* noop */ }
        return origEnd(chunk, encoding, cb);
      };
      res.__audit = ctx;
      const finish = () => this._finishRequest(ctx, res);
      res.once('finish', finish);
      res.once('close', finish);
      return ctx;
    } catch {
      return null;
    }
  }

  note(res, fields) {
    const ctx = res && res.__audit;
    if (!ctx || !fields) return;
    if (fields.cat) ctx.cat = fields.cat;
    if (fields.action) ctx.action = fields.action;
    if (fields.risk) ctx.risk = this._maxRisk(ctx.risk, fields.risk);
    if (fields.detail && typeof fields.detail === 'object') {
      for (const k of Object.keys(fields.detail)) {
        const v = fields.detail[k];
        ctx.detail[k] = typeof v === 'string' ? clip(v, 600) : v;
      }
    }
    if (Array.isArray(fields.alerts)) {
      for (const a of fields.alerts) this.noteAlert(res, a.rule, a.message, a.detail, a.severity);
    }
  }

  noteAlert(res, rule, message, detail, severity) {
    const ctx = res && res.__audit;
    if (severity === 'alert' || !severity) {
      if (ctx) ctx.risk = this._maxRisk(ctx.risk, 'alert');
    }
    const ip = ctx ? ctx.ip : (detail && detail.ip) || '';
    if (ctx) {
      const item = { rule: String(rule || 'alert'), message: String(message || '') };
      if (!ctx.alerts.some((x) => x.rule === item.rule && x.message === item.message)) ctx.alerts.push(item);
      ctx.detail.alerts = ctx.alerts.map((x) => x.rule).join(',');
    }
    this.raiseAlert(rule, message, detail || {}, { ip, severity: severity || 'alert' });
  }

  _maxRisk(a, b) {
    const rank = { info: 0, warn: 1, alert: 2 };
    return (rank[b] || 0) > (rank[a] || 0) ? b : a;
  }

  _addTransfer(ip, bytes, now) {
    if (!ip) ip = '-';
    let arr = this.transferByIp.get(ip);
    if (!arr) { arr = []; this.transferByIp.set(ip, arr); }
    arr.push({ t: now, bytes });
    const cutoff = now - TRANSFER_WINDOW_MS;
    while (arr.length && arr[0].t < cutoff) arr.shift();
    let total = 0;
    for (const x of arr) total += x.bytes;
    return total;
  }

  _finishRequest(ctx, res) {
    if (!ctx || ctx.done) return;
    ctx.done = true;
    try {
      ctx.status = res.statusCode || 0;
      ctx.ms = Math.max(0, Date.now() - ctx.epoch);
      if (ctx.cat === 'api' && ctx.action.startsWith(ctx.method + ' ')) {
        // 按路径给出默认分类
        const p = ctx.path;
        if (p.startsWith('/api/m/remote')) ctx.cat = 'remote';
        else if (p === '/api/m/login') ctx.cat = 'auth';
        else if (p === '/api/m/send') ctx.cat = 'message';
        else if (p.startsWith('/api/m/file') || p.startsWith('/api/m/dir') || p.startsWith('/api/m/thumb') || p.startsWith('/api/m/image') || p === '/api/m/fs') ctx.cat = 'file';
        else if (p.startsWith('/api/m/task') || p.startsWith('/api/m/session') || p.startsWith('/api/m/turns')) ctx.cat = 'state';
      }

      this.counters.requests++;
      this.counters.api++;
      this.counters.apiBytes += ctx.bytesOut || 0;
      if (ctx.action === 'login.success') this.counters.loginOk++;
      if (ctx.action === 'login.failed') this.counters.loginFail++;
      if (ctx.cat === 'message' && ctx.action === 'message.send') this.counters.messages++;
      if (ctx.cat === 'file') {
        this.counters.fileReads++;
        this.counters.fileBytes += ctx.bytesOut || 0;
        if (ctx.action === 'file.download' || ctx.detail.download) {
          this.counters.downloads++;
          this.counters.downloadBytes += ctx.bytesOut || 0;
        }
      }
      if (ctx.action === 'update.apk.download') {
        this.counters.apkDownloads++;
        this.counters.apkBytes += ctx.bytesOut || 0;
      }
      if (ctx.cat === 'remote' && ctx.action === 'remote.request') this.counters.remoteRequests++;
      if (ctx.status === 401 && ctx.action !== 'login.failed') {
        ctx.risk = this._maxRisk(ctx.risk, 'warn');
        const key = 'auth.unauthorized';
        if (!ctx.alerts.some((x) => x.rule === key)) ctx.alerts.push({ rule: key, message: '未登录访问受保护接口' });
        this.raiseAlert(key, `手机端未登录访问受保护接口：${ctx.path}`, { path: ctx.path, ip: ctx.ip }, { ip: ctx.ip, throttleMs: 60000 });
      }

      // 数据流出阈值：文件/APK 下载
      const isTransfer = ctx.cat === 'file' || ctx.action === 'update.apk.download';
      if (isTransfer && ctx.bytesOut > 0) {
        if (ctx.bytesOut >= LARGE_TRANSFER_BYTES) {
          const msg = `单次向手机端输出 ${(ctx.bytesOut / 1048576).toFixed(1)} MB：${ctx.detail.path || ctx.action}`;
          if (!ctx.alerts.some((x) => x.rule === 'transfer.large')) ctx.alerts.push({ rule: 'transfer.large', message: msg });
          ctx.risk = this._maxRisk(ctx.risk, 'alert');
          this.raiseAlert('transfer.large', msg, { path: ctx.detail.path || '', bytes: ctx.bytesOut, ip: ctx.ip }, { ip: ctx.ip });
        }
        const total = this._addTransfer(ctx.ip, ctx.bytesOut, ctx.epoch);
        if (total >= BURST_TRANSFER_BYTES) {
          const msg = `10 分钟内累计向 ${ctx.ip} 输出 ${(total / 1048576).toFixed(1)} MB`;
          if (!ctx.alerts.some((x) => x.rule === 'transfer.burst')) ctx.alerts.push({ rule: 'transfer.burst', message: msg });
          ctx.risk = this._maxRisk(ctx.risk, 'alert');
          this.raiseAlert('transfer.burst', msg, { totalBytes: total, ip: ctx.ip }, { ip: ctx.ip, throttleMs: 5 * 60 * 1000 });
        }
      }
      if (ctx.alerts.length) ctx.detail.alerts = ctx.alerts.map((x) => x.rule).join(',');

      const ev = {
        ts: ctx.ts,
        epoch: ctx.epoch,
        cat: ctx.cat,
        action: ctx.action,
        method: ctx.method,
        path: ctx.path,
        queryKeys: ctx.queryKeys,
        ip: ctx.ip,
        country: ctx.country,
        ua: ctx.ua,
        status: ctx.status,
        ms: ctx.ms,
        bytesOut: ctx.bytesOut || 0,
        risk: ctx.risk,
        detail: ctx.detail,
      };
      this._writeEvent(ev);
    } catch { /* noop */ }
  }

  trackFrame(bytes, sid) {
    const n = Math.max(0, Number(bytes) || 0);
    this.frameWindow.frames++;
    this.frameWindow.bytes += n;
    if (sid) this.frameWindow.sessions.add(String(sid).slice(0, 12));
    this.counters.remoteFrames++;
    this.counters.remoteFrameBytes += n;
  }

  _flushFrames() {
    const w = this.frameWindow;
    if (!w.frames) return;
    const now = Date.now();
    this._writeEvent({
      ts: new Date(now).toISOString(),
      epoch: now,
      cat: 'remote',
      action: 'remote.frames',
      method: 'GET',
      path: '/api/m/remote/frame',
      queryKeys: [],
      ip: '',
      country: '',
      ua: '',
      status: 200,
      ms: Math.max(0, now - w.since),
      bytesOut: w.bytes,
      risk: 'info',
      detail: { frames: w.frames, bytes: w.bytes, sessions: w.sessions.size },
    });
    this.frameWindow = { since: now, frames: 0, bytes: 0, sessions: new Set() };
  }

  /* ------------------------------------------------------------ 内容与路径 */

  scanMessage(text) {
    const raw = String(text || '');
    const hits = [];
    for (const r of SUSPICIOUS_MESSAGE_RULES) {
      const m = r.re.exec(raw);
      if (m) hits.push({ rule: r.rule, label: r.label, term: clip(m[0], 60) });
    }
    return hits;
  }

  assessPath(absPath, opts = {}) {
    const out = { blocked: false, reason: '', risk: 'info', alerts: [] };
    const norm = normWin(absPath);
    for (const r of SENSITIVE_PATH_RULES) {
      if (r.re.test(norm)) {
        out.blocked = true;
        out.reason = r.label;
        out.risk = 'alert';
        out.alerts.push({
          rule: 'file.sensitive_blocked',
          message: `拦截敏感文件访问：${r.label}（${path.basename(absPath)}）`,
          detail: { path: absPath, kind: opts.kind || 'file' },
        });
        return out;
      }
    }
    let inRoot = false;
    for (const root of this.fileRoots) {
      if (underBase(root, absPath)) { inRoot = true; break; }
    }
    if (!inRoot && !underBase(this.root, absPath)) {
      out.risk = 'warn';
      out.alerts.push({
        rule: 'file.outside_roots',
        message: `手机访问配置目录之外的路径：${clip(absPath, 180)}`,
        detail: { path: absPath, kind: opts.kind || 'file' },
        severity: 'warn',
      });
    }
    const ext = path.extname(String(absPath || '')).toLowerCase();
    if (opts.download && EXEC_EXT.has(ext)) {
      out.risk = this._maxRisk(out.risk, 'warn');
      out.alerts.push({
        rule: 'file.download_executable',
        message: `手机下载可执行或脚本文件：${path.basename(absPath)}`,
        detail: { path: absPath, size: opts.size || 0, ext },
        severity: 'warn',
      });
    }
    return out;
  }

  /* ------------------------------------------------------------ 基线/完整性 */

  async _init() {
    try {
      let existed = false;
      if (fs.existsSync(this.baselineFile)) {
        existed = true;
        this.baseline = JSON.parse(fs.readFileSync(this.baselineFile, 'utf8'));
      } else {
        await this._createBaseline('首次启动建立安全基线');
      }
      if (this.baseline && Array.isArray(this.baseline.knownIps)) {
        for (const ip of this.baseline.knownIps) if (ip) this.knownIps.add(ip);
      }
      this._baselineLoaded = true;
      this.integrity.baselineAt = this.baseline && this.baseline.updatedAt ? Date.parse(this.baseline.updatedAt) : 0;
      this.integrity.watchedFiles = this.baseline && this.baseline.files ? Object.keys(this.baseline.files).length : 0;
      if (existed) {
        await this.checkIntegrity(false);
        await this.checkPersistence(false);
      }
      this.verifyApk(!existed);
      this.logLine(`安全监控已启动：基线文件 ${this.integrity.watchedFiles} 个`);
    } catch (e) {
      this.logLine('初始化失败：' + (e && e.message));
    }
  }

  start() {
    if (this.ready) return this;
    this.ready = this._init();
    const addTimer = (fn, ms) => {
      const t = setInterval(() => { try { fn(); } catch { /* noop */ } }, ms);
      if (t.unref) t.unref();
      this.timers.push(t);
    };
    addTimer(() => { if (this._baselineLoaded) this.checkIntegrity(false); }, 30000);
    addTimer(() => { if (this._baselineLoaded && !this._persistenceBusy) this.checkPersistence(false); }, 120000);
    addTimer(() => { try { this.verifyApk(false); } catch { /* noop */ } }, 30000);
    addTimer(() => { this._flushFrames(); this._flushInputs(); }, 30000);
    return this;
  }

  _relKey(abs) {
    if (underBase(this.root, abs)) {
      return path.relative(this.root, abs).replace(/\\/g, '/');
    }
    return 'abs:' + abs.replace(/\\/g, '/');
  }

  _watchFileList() {
    const out = [];
    const addIfFile = (p) => { try { if (fs.statSync(p).isFile()) out.push(p); } catch { /* noop */ } };
    const addDir = (relDir, filter) => {
      try {
        const dir = path.join(this.root, relDir);
        for (const name of fs.readdirSync(dir)) {
          const p = path.join(dir, name);
          let st;
          try { st = fs.statSync(p); } catch { continue; }
          if (st.isDirectory()) continue;
          if (filter && !filter(name, p)) continue;
          out.push(p);
        }
      } catch { /* noop */ }
    };
    addDir('server', (n) => n.endsWith('.js'));
    addDir('bin', (n) => !n.startsWith('.') && (n.endsWith('.py') || n.endsWith('.js')));
    addDir('scripts');
    addDir('public/mobile');
    addDir('hook');
    const addRecursive = (relDir, filter) => {
      const walk = (dir, depth) => {
        if (depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) { if (ent.name !== '__pycache__' && ent.name !== 'node_modules') walk(p, depth + 1); }
          else if (!filter || filter(ent.name, p)) out.push(p);
        }
      };
      try { walk(path.join(this.root, relDir), 0); } catch { /* noop */ }
    };
    addRecursive('android/src', (n) => n.endsWith('.java'));
    addIfFile(path.join(this.root, 'config.json'));
    addIfFile(path.join(this.root, 'mobile.json'));
    addIfFile(path.join(this.root, 'android', 'AndroidManifest.xml'));
    addIfFile(path.join(this.root, 'android', 'build.sh'));
    addIfFile(path.join(this.root, 'android', 'dist', 'HermesTaskOps.apk'));
    addIfFile(path.join(this.root, 'android', 'dist', 'HermesTaskOps.apk.meta.json'));
    // Hermes 在本项目里安装的钩子 / 手机连接器插件
    const hh = this.hermesHome;
    const hermesFiles = [
      path.join(hh, 'hooks', 'hermes-taskops', 'handler.py'),
      path.join(hh, 'hooks', 'hermes-taskops', 'HOOK.yaml'),
      path.join(hh, 'plugins', '.install-metadata.json'),
    ];
    for (const f of hermesFiles) addIfFile(f);
    const pluginDirs = ['dashboard', 'device', 'push'];
    const pluginRoot = path.join(hh, 'plugins', 'hermes-mobile-app-connector');
    addIfFile(path.join(pluginRoot, 'plugin.yaml'));
    addIfFile(path.join(pluginRoot, '__init__.py'));
    addIfFile(path.join(pluginRoot, 'legacy.py'));
    for (const sub of pluginDirs) {
      try {
        for (const name of fs.readdirSync(path.join(pluginRoot, sub))) {
          if (name.endsWith('.py')) out.push(path.join(pluginRoot, sub, name));
        }
      } catch { /* noop */ }
    }
    // 去重排序
    return Array.from(new Set(out)).sort();
  }

  _hashWatchFiles() {
    const res = {};
    for (const abs of this._watchFileList()) {
      const key = this._relKey(abs);
      res[key] = sha256File(abs);
    }
    return res;
  }

  async _createBaseline(reason) {
    const files = this._hashWatchFiles();
    const persistence = await this.collectPersistence();
    const baseline = {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reason: reason || '',
      files,
      persistence,
    };
    this.baseline = baseline;
    try { fs.writeFileSync(this.baselineFile, JSON.stringify(baseline, null, 2), 'utf8'); } catch { /* noop */ }
    this.integrity.baselineAt = Date.now();
    this.integrity.watchedFiles = Object.keys(files).length;
  }

  async checkIntegrity(initial) {
    if (this._integrityBusy) return;
    if (!this.baseline || !this.baseline.files) return;
    this._integrityBusy = true;
    try {
      const now = Date.now();
      const cur = this._hashWatchFiles();
      const base = this.baseline.files || {};
      const changes = [];
      for (const [key, hash] of Object.entries(cur)) {
        if (!(key in base)) changes.push({ type: 'new', key, message: `新增关键文件：${key}` });
        else if (base[key] !== hash) changes.push({ type: 'modified', key, message: `关键文件被修改：${key}` });
      }
      for (const key of Object.keys(base)) {
        if (!(key in cur)) changes.push({ type: 'removed', key, message: `关键文件被删除：${key}` });
      }
      const prevKeys = new Set((this._prevChangeKeys || []));
      const newKeys = new Set(changes.map((c) => c.type + ':' + c.key));
      this.integrity.changes = changes;
      this.integrity.ok = changes.length === 0;
      this.integrity.lastCheck = now;
      this.integrity.watchedFiles = Object.keys(cur).length;
      if (changes.length && !initial) {
        for (const c of changes) {
          const ck = c.type + ':' + c.key;
          if (prevKeys.has(ck)) continue;
          this.counters.integrityAlerts++;
          this.raiseAlert('integrity.' + c.type, c.message, { key: c.key, type: c.type }, { throttleMs: 5 * 60000 });
        }
      }
      this._prevChangeKeys = Array.from(newKeys);
    } catch (e) {
      this.logLine('完整性检查失败：' + (e && e.message));
    } finally {
      this._integrityBusy = false;
    }
  }

  _runPsJson(script, cb) {
    defaultExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }, cb);
  }

  collectPersistence() {
    return new Promise((resolve) => {
      const ps = [
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
        '$o=@{tasks=@();run=@();startup=@()};',
        '$o.tasks=@(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskPath -eq "\\" } | ForEach-Object { @{name=[string]$_.TaskName; action=((@($_.Actions | ForEach-Object { (([string]$_.Execute)+" "+([string]$_.Arguments)).Trim() })) -join " | ")} });',
        'foreach($k in @("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run","HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run","HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run")){ if(Test-Path $k){ $p=Get-ItemProperty $k -ErrorAction SilentlyContinue; if($p){ $p.PSObject.Properties | Where-Object { $_.Name -notmatch "^PS" } | ForEach-Object { $o.run += ($k+"|"+$_.Name+"|"+[string]$_.Value) } } } };',
        '$sd=[Environment]::GetFolderPath("Startup"); if($sd -and (Test-Path $sd)){ $o.startup=@(Get-ChildItem -LiteralPath $sd -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne "desktop.ini" } | ForEach-Object { $_.Name }) };',
        '$o | ConvertTo-Json -Compress -Depth 6',
      ].join(' ');
      this._runPsJson(ps, (err, stdout) => {
        const out = { ok: false, tasks: {}, run: [], startup: [], plugins: [], hooks: [] };
        try {
          if (err) throw err;
          const text = String(stdout || '').trim();
          const jsonStart = text.indexOf('{');
          if (jsonStart < 0) throw new Error('no json');
          const obj = JSON.parse(text.slice(jsonStart));
          const asArr = (v) => Array.isArray(v) ? v : (v == null ? [] : [v]);
          for (const t of asArr(obj.tasks)) {
            if (t && t.name) out.tasks[String(t.name)] = String(t.action || '');
          }
          out.run = asArr(obj.run).map(String).filter(Boolean).sort();
          out.startup = asArr(obj.startup).map(String).filter(Boolean).sort();
          out.ok = true;
        } catch { /* PowerShell 不可用时保留空结构 */ }
        try {
          const hh = this.hermesHome;
          const pdir = path.join(hh, 'plugins');
          if (fs.existsSync(pdir)) {
            out.plugins = fs.readdirSync(pdir, { withFileTypes: true })
              .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
              .map((d) => d.name).sort();
          }
          const hdir = path.join(hh, 'hooks');
          if (fs.existsSync(hdir)) {
            out.hooks = fs.readdirSync(hdir, { withFileTypes: true })
              .filter((d) => d.isDirectory() && fs.existsSync(path.join(hdir, d.name, 'HOOK.yaml')))
              .map((d) => d.name).sort();
          }
          out.hermesOk = true;
        } catch { /* noop */ }
        resolve(out);
      });
    });
  }

  async checkPersistence(initial) {
    if (this._persistenceBusy) return;
    if (!this.baseline || !this.baseline.persistence) return;
    this._persistenceBusy = true;
    try {
      const now = Date.now();
      const cur = await this.collectPersistence();
      const base = this.baseline.persistence || { tasks: {}, run: [], startup: [], plugins: [], hooks: [] };
      const changes = [];
      if (cur.ok) {
        const curTasks = cur.tasks || {};
        const baseTasks = base.tasks || {};
        for (const name of Object.keys(curTasks)) {
          if (!(name in baseTasks)) changes.push({ type: 'task_new', key: name, message: `新增计划任务：${name} → ${clip(curTasks[name], 160)}` });
          else if (baseTasks[name] !== curTasks[name]) changes.push({ type: 'task_changed', key: name, message: `计划任务被修改：${name}` });
        }
        for (const name of Object.keys(baseTasks)) {
          if (!(name in curTasks)) changes.push({ type: 'task_removed', key: name, message: `计划任务被删除：${name}` });
        }
        const diffList = (a, b, type, label) => {
          const sb = new Set(b || []);
          for (const x of (a || [])) {
            if (!sb.has(x)) changes.push({ type, key: x, message: `新增${label}：${x}` });
          }
        };
        diffList(cur.startup, base.startup, 'startup_new', '开机启动项');
        diffList(cur.run, base.run, 'run_new', '注册表启动项');
      }
      if (cur.hermesOk) {
        const newPlugins = (cur.plugins || []).filter((x) => !(base.plugins || []).includes(x));
        for (const x of newPlugins) changes.push({ type: 'plugin_new', key: x, message: `新增 Hermes 插件目录：${x}` });
        const newHooks = (cur.hooks || []).filter((x) => !(base.hooks || []).includes(x));
        for (const x of newHooks) changes.push({ type: 'hook_new', key: x, message: `新增 Hermes 网关钩子：${x}` });
      }
      const prev = new Set(this._prevPersistenceKeys || []);
      const keys = new Set(changes.map((c) => c.type + ':' + c.key));
      this.integrity.persistence = { ok: changes.length === 0, lastCheck: now, changes };
      if (changes.length && !initial) {
        for (const c of changes) {
          const ck = c.type + ':' + c.key;
          if (prev.has(ck)) continue;
          this.counters.persistenceAlerts++;
          this.raiseAlert('persistence.' + c.type, c.message, { key: c.key, type: c.type }, { throttleMs: 5 * 60000 });
        }
      }
      this._prevPersistenceKeys = Array.from(keys);
    } catch (e) {
      this.logLine('持久化检查失败：' + (e && e.message));
    } finally {
      this._persistenceBusy = false;
    }
  }

  verifyApk(initial) {
    const now = Date.now();
    try {
      const apk = path.join(this.root, 'android', 'dist', 'HermesTaskOps.apk');
      const metaFile = apk + '.meta.json';
      if (!fs.existsSync(apk) || !fs.existsSync(metaFile)) {
        this.integrity.apk = { ok: false, lastCheck: now, message: '安装包或元数据不存在', version: '', sha256: '' };
        if (!initial) this.raiseAlert('apk.missing', 'Hermes助手安装包或元数据不存在', {}, { throttleMs: 5 * 60000 });
        return this.integrity.apk;
      }
      const st = fs.statSync(apk);
      const key = `${st.size}:${st.mtimeMs}`;
      if (this._lastApkCheck.key !== key || !this._lastApkCheck.sha) {
        this._lastApkCheck = { key, at: now, sha: sha256File(apk) };
      }
      let meta = null;
      try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { meta = null; }
      const sha = this._lastApkCheck.sha;
      const ok = !!(meta && meta.sha256 && String(meta.sha256).toLowerCase() === sha);
      this.integrity.apk = {
        ok,
        lastCheck: now,
        message: ok ? 'SHA-256 与元数据一致' : '安装包与元数据 SHA-256 不一致，可能被替换',
        version: meta && meta.version ? String(meta.version) : '',
        sha256: sha,
      };
      if (!ok) this.raiseAlert('apk.integrity', 'Hermes助手安装包与元数据 SHA-256 不一致，可能被替换', { sha256: sha, metaSha: meta && meta.sha256 }, { throttleMs: 5 * 60000 });
      return this.integrity.apk;
    } catch (e) {
      this.integrity.apk = { ok: false, lastCheck: now, message: '安装包校验失败：' + (e && e.message), version: '', sha256: '' };
      return this.integrity.apk;
    }
  }

  async rebaseline() {
    try { await this.ready; } catch { /* noop */ }
    const files = this._hashWatchFiles();
    const persistence = await this.collectPersistence();
    this.baseline = {
      version: 1,
      createdAt: (this.baseline && this.baseline.createdAt) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reason: '手动确认更新基线',
      files,
      persistence,
      knownIps: Array.from(this.knownIps),
    };
    try { fs.writeFileSync(this.baselineFile, JSON.stringify(this.baseline, null, 2), 'utf8'); } catch { /* noop */ }
    this.integrity.changes = [];
    this.integrity.ok = true;
    this.integrity.baselineAt = Date.now();
    this.integrity.watchedFiles = Object.keys(files).length;
    this._prevChangeKeys = [];
    this._prevPersistenceKeys = [];
    this.integrity.persistence = { ok: true, lastCheck: this.integrity.persistence.lastCheck || Date.now(), changes: [] };
    this._writeEvent({
      ts: new Date().toISOString(), epoch: Date.now(), cat: 'system', action: 'baseline.updated',
      method: 'POST', path: '/api/security/rebaseline', queryKeys: [], ip: '127.0.0.1', country: '',
      ua: '', status: 200, ms: 0, bytesOut: 0, risk: 'info', detail: { files: Object.keys(files).length },
    });
    return { ok: true, files: Object.keys(files).length, updatedAt: this.baseline.updatedAt };
  }

  snapshot(limit = 200) {
    const lim = Math.max(20, Math.min(500, Number(limit) || 200));
    return {
      ok: true,
      now: Date.now(),
      startedAt: this.startedAt,
      uptimeMs: Date.now() - this.startedAt,
      summary: Object.assign({}, this.counters, {
        recentEvents: this.recent.length,
        activeAlerts: this.alerts.length,
        knownIps: this.knownIps.size,
      }),
      integrity: {
        ok: this.integrity.ok,
        lastCheck: this.integrity.lastCheck,
        baselineAt: this.integrity.baselineAt,
        watchedFiles: this.integrity.watchedFiles,
        changes: this.integrity.changes || [],
        persistence: this.integrity.persistence || { ok: true, lastCheck: 0, changes: [] },
        apk: this.integrity.apk || {},
      },
      alerts: this.alerts.slice(-100),
      events: this.recent.slice(-lim),
    };
  }
}

module.exports = { SecurityMonitor, SUSPICIOUS_MESSAGE_RULES, SENSITIVE_PATH_RULES };
