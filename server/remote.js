'use strict';

/**
 * Hermes助手 · 远程控制（安全会话 + 抓屏/输入工作进程）
 *
 * 安全设计：
 *   - 手机端必须已登录（沿用手机令牌）才能发起请求；
 *   - 电脑端逐次确认后才建立会话（或本机显式打开“自动允许新连接”）；
 *   - 会话令牌 32 字节随机数，只发给确认后的那一次请求；一次只允许一个会话；
 *   - 会话最长 2 小时，手机端 5 分钟无操作自动断开；电脑端可随时断开；
 *   - 抓屏/输入全部由常驻 Python 进程通过标准输入输出完成，不监听任何端口，不接受 shell 命令；
 *   - 鼠标坐标归一化并限幅，键盘使用白名单按键，文本限 2000 字，输入频率限制每分钟级；
 *   - 电脑端授权接口只在本机 127.0.0.1 看板端口开放，并校验本机来源与请求头。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function randHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

function err(status, message) {
  const e = new Error(message || 'error');
  e.status = status || 500;
  return e;
}

class RemoteControl {
  constructor(opts = {}) {
    this.root = opts.root || path.resolve(__dirname, '..');
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    const rc = Object.assign({}, (opts.cfg && opts.cfg.remote) || {});
    const mrc = (opts.cfg && opts.cfg.mobile && opts.cfg.mobile.remote) || {};
    Object.assign(rc, mrc);
    this.pendingTtlMs = Math.max(15000, Math.min(120000, Number(rc.pendingTtlMs) || 60000));
    this.sessionTtlMs = Math.max(60000, Number(rc.sessionTtlMs) || 2 * 60 * 60 * 1000);
    this.idleMs = Math.max(60000, Number(rc.idleMs) || 5 * 60 * 1000);
    this.onPending = typeof opts.onPending === 'function' ? opts.onPending : null;
    this.onPendingClose = typeof opts.onPendingClose === 'function' ? opts.onPendingClose : null;
    this.workerFile = path.join(this.root, 'bin', 'remote-worker.py');
    this.cacheDir = path.join(this.root, 'cache', 'remote');
    this.auditFile = path.join(this.cacheDir, 'audit.log');
    this.policy = { autoAllow: !!rc.autoAllow };
    this.pending = null;
    this.session = null;
    this.requests = new Map();
    this.audit = [];
    this.worker = null;
    this.workerStarting = null;
    this.inputWorker = null;
    this.inputStarting = null;
    this.workerSeq = 1;
    this.waiting = new Map();
    this.frameBusy = null;
    this.lastFrame = null;
    this.privacyProc = null;
    this.screenOffTimer = null;
    this.unlockGrant = null;
    this.timer = setInterval(() => this.sweep(), 2000);
    if (this.timer.unref) this.timer.unref();
  }

  pythonExe() {
    if (process.env.HERMES_PYTHON) return process.env.HERMES_PYTHON;
    if (process.platform === 'win32') {
      const fixed = 'C:/Python314/python.exe';
      try { if (fs.existsSync(fixed)) return fixed; } catch { /* noop */ }
    }
    return 'python';
  }

  privacyFile() { return path.join(this.cacheDir, 'privacy.json'); }
  privacyImageFile() { return path.join(this.cacheDir, 'privacy-screen.img'); }

  privacyConfig() {
    let cfg = { mode: 'black' };
    try {
      const raw = JSON.parse(fs.readFileSync(this.privacyFile(), 'utf8'));
      if (raw && ['black', 'image', 'off'].includes(raw.mode)) cfg.mode = raw.mode;
    } catch { /* 默认关闭屏幕（黑屏） */ }
    let hasImage = false;
    try { hasImage = fs.existsSync(this.privacyImageFile()) && fs.statSync(this.privacyImageFile()).size > 64; } catch { hasImage = false; }
    if (cfg.mode === 'image' && !hasImage) cfg.mode = 'black';
    return { mode: cfg.mode, hasImage };
  }

  setPrivacyMode(mode) {
    const m = String(mode || '').toLowerCase();
    if (!['black', 'image', 'off'].includes(m)) throw err(400, '隐私防护模式无效');
    if (m === 'image' && !this.privacyConfig().hasImage) throw err(400, '请先选择一张保护图片');
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmp = this.privacyFile() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ mode: m }), 'utf8');
      fs.renameSync(tmp, this.privacyFile());
    } catch (e) { throw err(500, '保存隐私防护设置失败：' + (e.message || e)); }
    this.applyPrivacy();
    this.addAudit('privacy', '远程控制隐私防护模式：' + ({ black: '关闭屏幕（黑屏）', image: '图片保护屏保', off: '不启用' }[m]));
    return this.privacyConfig();
  }

  savePrivacyImage(dataUrl) {
    const raw = String(dataUrl || '');
    const m = /^data:image\/(png|jpeg|jpg|webp|bmp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw);
    if (!m) throw err(400, '图片格式只支持 PNG、JPG、WEBP、BMP');
    let buf;
    try { buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64'); } catch { throw err(400, '图片内容无效'); }
    if (!buf || buf.length < 64) throw err(400, '图片内容为空');
    if (buf.length > 10 * 1024 * 1024) throw err(400, '图片不能超过 10MB');
    const sig = buf.slice(0, 12).toString('hex');
    const isPng = sig.startsWith('89504e47');
    const isJpg = sig.startsWith('ffd8');
    const isWebp = buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
    const isBmp = sig.startsWith('424d');
    if (!isPng && !isJpg && !isWebp && !isBmp) throw err(400, '不是有效的图片文件');
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmp = this.privacyImageFile() + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, this.privacyImageFile());
    } catch (e) { throw err(500, '保存保护图片失败：' + (e.message || e)); }
    this.addAudit('privacy', '上传远程控制保护屏保图片（' + Math.round(buf.length / 1024) + 'KB）');
    return this.privacyConfig();
  }

  applyPrivacy() {
    this.stopPrivacy();
    const cfg = this.privacyConfig();
    if (!this.session || cfg.mode === 'off') return;
    const script = path.join(this.root, 'bin', 'privacy-screen.py');
    if (!fs.existsSync(script)) return;
    let exe = this.pythonExe();
    try {
      const pw = exe.replace(/python\.exe$/i, 'pythonw.exe');
      if (pw !== exe && fs.existsSync(pw)) exe = pw;
    } catch { /* noop */ }
    const args = [script, '--mode', cfg.mode === 'image' ? 'image' : 'black', '--parent', String(process.pid)];
    if (cfg.mode === 'image') args.push('--image', this.privacyImageFile());
    try {
      const child = spawn(exe, args, { windowsHide: true, stdio: 'ignore' });
      this.privacyProc = child;
      child.on('error', (e) => { this.log('[privacy] 启动失败：' + ((e && e.message) || e)); if (this.privacyProc === child) this.privacyProc = null; });
      child.on('exit', () => { if (this.privacyProc === child) this.privacyProc = null; });
      if (child.unref) child.unref();
      this.log('[privacy] 已启动防护屏：' + (cfg.mode === 'image' ? '图片屏保' : '关闭屏幕（黑屏）') + ' pid=' + child.pid);
    } catch (e) {
      this.log('[privacy] 启动异常：' + ((e && e.message) || e));
    }
  }

  stopPrivacy() {
    const child = this.privacyProc;
    this.privacyProc = null;
    if (!child) return;
    try { if (!child.killed) child.kill(); } catch { /* noop */ }
    this.log('[privacy] 已结束防护屏');
  }

  addAudit(action, detail) {
    const item = { at: Date.now(), action: String(action || ''), detail: String(detail || '').slice(0, 300) };
    this.audit.push(item);
    if (this.audit.length > 80) this.audit.splice(0, this.audit.length - 80);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      fs.appendFileSync(this.auditFile, `${new Date(item.at).toISOString()} ${item.action} ${item.detail}\n`);
      const st = fs.statSync(this.auditFile);
      if (st.size > 512 * 1024) {
        try { fs.renameSync(this.auditFile, this.auditFile + '.1'); } catch { /* noop */ }
      }
    } catch { /* noop */ }
    try { this.log(`[remote] ${item.action} ${item.detail}`); } catch { /* noop */ }
  }

  ensureWorker(kind) {
    const isInput = kind === 'input';
    const wKey = isInput ? 'inputWorker' : 'worker';
    const sKey = isInput ? 'inputStarting' : 'workerStarting';
    const existing = this[wKey];
    if (existing && !existing.killed) return Promise.resolve(existing);
    if (this[sKey]) return this[sKey];
    if (!fs.existsSync(this.workerFile)) return Promise.reject(err(500, '远程控制组件不存在'));
    try { fs.mkdirSync(this.cacheDir, { recursive: true }); } catch { /* noop */ }
    this[sKey] = new Promise((resolve, reject) => {
      let child;
      try {
        const args = ['-u', this.workerFile, '--out', this.cacheDir];
        if (isInput) args.push('--input-only');
        child = spawn(this.pythonExe(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        this[sKey] = null;
        reject(err(500, '远程控制组件启动失败：' + (e && e.message)));
        return;
      }
      this[wKey] = child;
      let buf = '';
      let settled = false;
      let stderrTail = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj && obj.event === 'fatal') {
            stderrTail = String(obj.error || '远程控制组件启动失败');
            continue;
          }
          if (obj && obj.id != null && this.waiting.has(obj.id)) {
            const w = this.waiting.get(obj.id);
            this.waiting.delete(obj.id);
            clearTimeout(w.timer);
            if (obj.ok) w.resolve(obj);
            else w.reject(err(500, obj.error || '远程控制操作失败'));
          }
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => { stderrTail = (stderrTail + String(d || '')).slice(-800); });
      const failAll = (reason) => {
        for (const [id, w] of this.waiting) {
          clearTimeout(w.timer);
          try { w.reject(err(500, reason)); } catch { /* noop */ }
        }
        this.waiting.clear();
      };
      child.on('error', (e) => {
        if (this[wKey] === child) this[wKey] = null;
        this[sKey] = null;
        failAll('远程控制组件启动失败');
        if (!settled) { settled = true; reject(err(500, '远程控制组件启动失败：' + (e && e.message))); }
      });
      child.on('exit', (code) => {
        const wasCurrent = this[wKey] === child;
        if (wasCurrent) this[wKey] = null;
        this[sKey] = null;
        failAll('远程控制组件已退出' + (stderrTail ? '：' + stderrTail.trim().split(/\r?\n/).pop() : ''));
        if (wasCurrent && !isInput && this.session) {
          this.addAudit('stop', `抓屏组件退出（code ${code}），会话自动结束`);
          this.session = null;
          this.frameBusy = null;
          this.lastFrame = null;
          this.stopScreenOffGuard();
          this.stopPrivacy();
          this.lockWorkstationNow('worker-exit');
        }
      });
      this.callRaw(child, 'ping', {}, isInput ? 4000 : 10000).then(() => {
        settled = true;
        this[sKey] = null;
        resolve(child);
      }).catch((e) => {
        settled = true;
        this[sKey] = null;
        this.stopWorker();
        reject(err(500, '远程控制组件未就绪：' + (e && e.message)));
      });
    });
    return this[sKey];
  }

  callRaw(child, cmd, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.workerSeq++;
      const timer = setTimeout(() => {
        if (this.waiting.has(id)) {
          this.waiting.delete(id);
          reject(err(504, '远程控制响应超时'));
        }
      }, Math.max(1000, timeoutMs || 5000));
      this.waiting.set(id, { resolve, reject, timer });
      try {
        const line = JSON.stringify(Object.assign({ id, cmd }, payload || {})) + '\n';
        child.stdin.write(line);
      } catch (e) {
        clearTimeout(timer);
        this.waiting.delete(id);
        reject(err(500, '远程控制组件写入失败'));
      }
    });
  }

  async callWorker(cmd, payload, timeoutMs) {
    const child = await this.ensureWorker(cmd === 'input' ? 'input' : 'capture');
    return this.callRaw(child, cmd, payload, timeoutMs);
  }

  stopWorker() {
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      try { w.reject(err(500, '远程控制已结束')); } catch { /* noop */ }
    }
    this.waiting.clear();
    for (const key of ['worker', 'inputWorker']) {
      const child = this[key];
      this[key] = null;
      if (child) {
        try { child.stdin.end(); } catch { /* noop */ }
        try { child.kill(); } catch { /* noop */ }
      }
    }
    this.workerStarting = null;
    this.inputStarting = null;
  }

  closePrompt() {
    if (this.onPendingClose) {
      try { this.onPendingClose(); } catch { /* noop */ }
    }
  }

  sweep() {
    const now = Date.now();
    if (this.pending && this.pending.expiresAt <= now) {
      const r = this.requests.get(this.pending.id);
      if (r && r.state === 'pending') r.state = 'expired';
      this.addAudit('expire', `远程控制请求超时：${this.pending.device || ''}`);
      this.pending = null;
      this.closePrompt();
    }
    if (this.session) {
      const s = this.session;
      if (s.expiresAt <= now) this.stop('system', '会话超过最长时长，已自动断开');
      else if (now - s.lastSeenAt > this.idleMs) this.stop('system', '手机端长时间无操作，已自动断开');
    }
    for (const [rid, r] of this.requests) {
      if (now - (r.createdAt || 0) > 15 * 60 * 1000) this.requests.delete(rid);
    }
  }

  async requestSession(info = {}) {
    const now = Date.now();
    this.sweep();
    if (this.session) throw err(409, '当前已有远程控制会话在进行中');
    if (this.pending && this.pending.expiresAt > now) throw err(409, '已有远程控制请求等待电脑端确认');
    const rid = randHex(16);
    const dev = String(info.device || '手机端').replace(/[\r\n\t]/g, ' ').trim().slice(0, 40) || '手机端';
    const ip = String(info.ip || '').slice(0, 64);
    const ua = String(info.ua || '').slice(0, 160);
    const viewOnly = !!info.viewOnly;
    const reqObj = {
      rid, device: dev, ip, ua, viewOnly,
      state: 'pending',
      createdAt: now,
      expiresAt: now + this.pendingTtlMs,
      sessionToken: '',
      sessionId: '',
    };
    this.requests.set(rid, reqObj);
    this.pending = { id: rid, device: dev, ip, viewOnly, createdAt: now, expiresAt: reqObj.expiresAt };
    this.addAudit('request', `来自 ${dev}${ip ? '（' + ip + '）' : ''} 的${viewOnly ? '观看模式' : '远程控制'}请求`);
    // 电脑可能刚熄屏：先把显示器点亮并把看板窗口唤到前台，电脑端才看得到确认框
    this.wakeDisplay(false).catch(() => {});
    if (this.onPending) {
      try { this.onPending(this.pending); } catch { /* noop */ }
    }
    const grantOk = !!(this.unlockGrant && Date.now() < this.unlockGrant.until && !this.session);
    if (this.policy.autoAllow || grantOk) {
      if (grantOk) {
        this.unlockGrant = null;
        this.addAudit('unlockgrant', '刚通过手机解锁电脑，自动允许本次远程控制进入');
      }
      await this.approve(rid);
      const r = this.requests.get(rid);
      return {
        ok: true, state: 'approved', rid,
        sessionToken: r.sessionToken, sessionId: r.sessionId,
        viewOnly: !!(this.session && this.session.viewOnly),
        expiresAt: this.session ? this.session.expiresAt : r.expiresAt,
      };
    }
    return { ok: true, state: 'pending', rid, device: dev, expiresAt: reqObj.expiresAt };
  }

  statusForRequest(rid) {
    this.sweep();
    const r = this.requests.get(String(rid || ''));
    if (!r) return { ok: true, state: 'expired' };
    if (r.state === 'approved') {
      if (!this.session || this.session.id !== r.sessionId) return { ok: true, state: 'stopped' };
      return {
        ok: true, state: 'approved', rid: r.rid, device: r.device,
        sessionToken: r.sessionToken, sessionId: r.sessionId,
        viewOnly: !!this.session.viewOnly,
        expiresAt: this.session.expiresAt,
      };
    }
    if (r.state === 'pending') {
      const left = Math.max(0, r.expiresAt - Date.now());
      if (!left) {
        r.state = 'expired';
        return { ok: true, state: 'expired' };
      }
      return { ok: true, state: 'pending', rid: r.rid, device: r.device, viewOnly: !!r.viewOnly, expiresAt: r.expiresAt, msLeft: left };
    }
    return { ok: true, state: r.state };
  }

  async approve(id) {
    const rid = String(id || '');
    const r = this.requests.get(rid);
    if (!r || r.state !== 'pending' || !this.pending || this.pending.id !== rid) throw err(404, '请求不存在或已过期');
    if (Date.now() > r.expiresAt) {
      r.state = 'expired';
      this.pending = null;
      throw err(410, '请求已过期');
    }
    if (this.session) throw err(409, '当前已有远程控制会话');
    try {
      await this.ensureWorker();
      try { await this.callWorker('wake', { hold: true }, 3000); } catch (e2) { /* noop */ }
    } catch (e) {
      r.state = 'denied';
      this.pending = null;
      this.addAudit('deny', '远程控制组件未就绪，请求取消');
      throw e;
    }
    const now = Date.now();
    const token = randHex(32);
    const sessionId = randHex(8);
    r.state = 'approved';
    r.sessionToken = token;
    r.sessionId = sessionId;
    this.pending = null;
    this.session = {
      id: sessionId, token, rid,
      device: r.device, ip: r.ip, ua: r.ua, viewOnly: !!r.viewOnly,
      createdAt: now, lastSeenAt: now, expiresAt: now + this.sessionTtlMs,
      frames: 0, inputs: 0, inputTimes: [],
    };
    this.lastFrame = null;
    this.addAudit('approve', `已允许 ${r.device}${r.ip ? '（' + r.ip + '）' : ''} ${this.session.viewOnly ? '进入观看模式' : '远程控制'}`);
    this.applyPrivacy();
    this.startScreenOffGuard();
    this.closePrompt();
    return this.localStatus();
  }

  deny(id) {
    const rid = String(id || '');
    const r = this.requests.get(rid);
    if (!r) throw err(404, '请求不存在');
    if (r.state === 'pending') r.state = 'denied';
    if (this.pending && this.pending.id === rid) this.pending = null;
    this.addAudit('deny', `已拒绝 ${r.device || ''} 的远程控制请求`);
    this.closePrompt();
    return this.localStatus();
  }

  startScreenOffGuard() {
    this.stopScreenOffGuard();
    const skipPower = process.env.HERMES_REMOTE_TEST_SKIP_POWER === '1';
    if (skipPower) {
      this.addAudit('screen', '远程控制开始，已关闭电脑显示屏电源（测试模式跳过）');
      return;
    }
    this.screenOffWarned = false;
    const tick = () => {
      if (!this.session) { this.stopScreenOffGuard(); return; }
      this.callWorker('screenoff', {}, 1600).then((res) => {
        if (this.session && res && res.ddc === false && !this.screenOffWarned) {
          this.screenOffWarned = true;
          this.addAudit('screen', '显示器不支持 DDC/CI 电源控制，无法关闭显示屏电源');
        }
      }).catch(() => {});
    };
    tick();
    this.screenOffTimer = setInterval(tick, 1800);
    if (this.screenOffTimer.unref) this.screenOffTimer.unref();
    this.addAudit('screen', '远程控制开始，已关闭电脑显示屏电源');
  }

  stopScreenOffGuard() {
    if (this.screenOffTimer) {
      try { clearInterval(this.screenOffTimer); } catch { /* noop */ }
      this.screenOffTimer = null;
    }
  }

  lockWorkstationNow(trigger) {
    const skipPower = process.env.HERMES_REMOTE_TEST_SKIP_POWER === '1';
    if (skipPower) {
      this.addAudit('lock', `远程控制结束，已锁定电脑屏幕（${trigger}，测试模式跳过）`);
      return;
    }
    const done = () => this.addAudit('lock', `远程控制结束，已打开显示器并锁定电脑屏幕（${trigger}）`);
    try {
      // 独立进程：先把显示器 DDC 电源打开，再调用 Windows LockWorkStation 直接锁屏
      const child = spawn(this.pythonExe(), [this.workerFile, '--monitor', 'on', '--lock'], { windowsHide: true, stdio: 'ignore', detached: true });
      child.on('error', () => {
        try {
          const py = spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true, stdio: 'ignore', detached: true });
          if (py.unref) py.unref();
          done();
        } catch (e2) {
          this.addAudit('lock', '锁屏失败：' + ((e2 && e2.message) || e2));
        }
      });
      if (child.unref) child.unref();
      done();
    } catch (e) {
      this.addAudit('lock', '锁屏失败：' + ((e && e.message) || e));
    }
  }

  stop(by, reason) {
    this.stopPrivacy();
    this.stopScreenOffGuard();
    const s = this.session;
    if (!s) {
      if (this.pending) {
        const r = this.requests.get(this.pending.id);
        if (r && r.state === 'pending') r.state = 'denied';
        this.pending = null;
        this.addAudit('deny', '已取消远程控制请求');
        this.closePrompt();
      }
      return this.localStatus();
    }
    this.session = null;
    this.frameBusy = null;
    this.lastFrame = null;
    const r = this.requests.get(s.rid);
    if (r && r.state === 'approved') r.state = 'stopped';
    this.stopWorker();
    this.addAudit('stop', `远程控制已断开（${by || 'system'}：${reason || '会话结束'}），设备 ${s.device || ''}`);
    this.lockWorkstationNow('stop');
    return this.localStatus();
  }

  setPolicy(autoAllow) {
    this.policy.autoAllow = !!autoAllow;
    this.addAudit('policy', `自动允许新连接：${this.policy.autoAllow ? '已开启' : '已关闭'}`);
    return this.localStatus();
  }

  pcPassFile() { return path.join(this.cacheDir, 'pc-pass.bin'); }
  pcKeyFile() { return path.join(this.cacheDir, 'pc-pass.key'); }

  pcCryptoKey(create) {
    try {
      let raw = null;
      try { raw = fs.readFileSync(this.pcKeyFile()); } catch { raw = null; }
      if ((!raw || raw.length < 32) && create) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        raw = crypto.randomBytes(32);
        fs.writeFileSync(this.pcKeyFile(), raw, { mode: 0o600 });
      }
      if (!raw || raw.length < 32) return null;
      return raw.subarray(0, 32);
    } catch { return null; }
  }

  hasSavedPcPassword() {
    try { return fs.existsSync(this.pcPassFile()) && fs.existsSync(this.pcKeyFile()); } catch { return false; }
  }

  savePcPassword(password) {
    const pwd = String(password || '');
    if (!pwd || pwd.length > 128) throw err(400, '请输入电脑密码');
    const key = this.pcCryptoKey(true);
    if (!key) throw err(500, '无法保存电脑密码');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(pwd, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const obj = { v: 1, iv: iv.toString('base64'), tag: tag.toString('base64'), ct: ct.toString('base64'), at: Date.now() };
    const tmp = this.pcPassFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, this.pcPassFile());
    this.addAudit('savepass', '手机端保存了电脑密码（加密存储）');
    return true;
  }

  loadPcPassword() {
    try {
      const key = this.pcCryptoKey(false);
      if (!key) return '';
      const obj = JSON.parse(fs.readFileSync(this.pcPassFile(), 'utf8'));
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(obj.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(obj.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(obj.ct, 'base64')), decipher.final()]).toString('utf8');
    } catch { return ''; }
  }

  clearPcPassword() {
    for (const f of [this.pcPassFile(), this.pcKeyFile()]) { try { fs.unlinkSync(f); } catch { /* noop */ } }
    this.addAudit('clearpass', '手机端清除了保存的电脑密码');
    return true;
  }

  async unlockUsingSaved() {
    const pwd = this.loadPcPassword();
    if (!pwd) throw err(404, '还没有保存电脑密码');
    return this.unlockPc(pwd);
  }

  helperDir() {
    const base = process.env.ProgramData || process.env.ALLUSERSPROFILE || 'C:\ProgramData';
    return path.join(base, 'HermesUnlock');
  }

  async unlockViaSystemHelper(password) {
    const dir = this.helperDir();
    const reqFile = path.join(dir, 'req.json');
    const resFile = path.join(dir, 'res.json');
    try {
      if (!fs.existsSync(path.join(dir, 'unlock-task.py'))) return null;
    } catch { return null; }
    this.log('[remote] 转交系统解锁助手：' + dir);
    const id = randHex(8);
    const tmp = path.join(dir, 'req.' + process.pid + '.tmp');
    try {
      await fs.promises.writeFile(tmp, JSON.stringify({ id, password, ts: Date.now() }), 'utf8');
      await fs.promises.rename(tmp, reqFile);
    } catch (e) {
      try { await fs.promises.unlink(tmp); } catch { /* noop */ }
      return { ok: false, unlocked: false, locked: true, need_system_helper: true,
        error: '无法写入系统解锁请求：' + (e.message || e) };
    }
    // 兼容任务存在但尚未启动的情况（普通权限下可能无权限，忽略错误）
    try { const st = spawn('schtasks.exe', ['/run', '/tn', 'HermesUnlockHelper'], { windowsHide: true, stdio: 'ignore' }); st.on('error', () => { /* noop */ }); } catch { /* noop */ }
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      try {
        const raw = await fs.promises.readFile(resFile, 'utf8');
        const obj = JSON.parse(raw);
        if (obj && obj.id === id) {
          try { await fs.promises.unlink(resFile); } catch { /* noop */ }
          if (obj.attempted || obj.ok || obj.unlocked) {
            return { ok: true, attempted: true, typed: !!obj.typed, unlocked: false, locked: true,
              message: obj.message || '已通过系统助手输入密码' };
          }
          return { ok: false, unlocked: false, locked: true, need_system_helper: true,
            error: obj.error || '系统解锁助手未能输入密码' };
        }
      } catch { /* 还没写入结果 */ }
    }
    try { await fs.promises.unlink(reqFile); } catch { /* noop */ }
    return { ok: false, unlocked: false, locked: true, need_system_helper: true,
      error: '系统解锁助手没有响应，请确认已在电脑上安装并启动解锁助手' };
  }

  async grantUnlockAccess() {
    // 只要手机通过密码或指纹成功解锁（或电脑已解锁但密码校验通过），就视为本人授权本次远程控制，
    // 不再要求电脑端二次确认；授权 5 分钟内有效、使用一次即消耗。
    if (this.session) return;
    this.unlockGrant = { until: Date.now() + 5 * 60 * 1000, at: Date.now() };
    this.addAudit('unlockgrant', '手机解锁成功，授权 5 分钟内自动进入远程控制');
    if (this.pending && this.pending.expiresAt > Date.now()) {
      try { await this.approve(this.pending.id); } catch { /* 交给客户端轮询状态 */ }
    }
  }

  async unlockPc(password) {
    const pwd = String(password || '');
    if (!pwd || pwd.length > 128) throw err(400, '请输入电脑密码');
    try {
      await this.ensureWorker();
      this.addAudit('unlock', '手机端请求解锁电脑');
      const first = await this.callWorker('unlock', { password: pwd }, 8000);
      this.log('[remote] 解锁检查：unlocked=' + !!(first && first.unlocked) + ' locked=' + !!(first && first.locked) + ' needHelper=' + !!(first && first.need_system_helper) + (first && first.error ? ' 说明=' + first.error : ''));
      if (first && first.unlocked) {
        if (!first.was_locked) {
          // 电脑原本就没有锁屏：先用保存的密码比对；不一致再尝试 Windows 登录校验（真实密码可通过，
          // PIN/Windows Hello 无法用 LogonUser 校验）。已保存密码时错误密码会被拒绝。
          const saved = this.loadPcPassword();
          let verified = !!(saved && safeEqual(saved, pwd));
          if (!verified) {
            let v = null;
            try { v = await this.callWorker('verifypass', { password: pwd }, 4000); } catch { v = null; }
            verified = !!(v && v.valid);
          }
          if (!verified && saved) {
            this.log('[remote] 已解锁状态下的密码校验失败：与保存的电脑密码不一致且系统校验未通过');
            return { ok: false, locked: false, unlocked: false, desktop: 'unlocked',
              error: '密码不正确，未获得远程控制授权' };
          }
        }
        await this.grantUnlockAccess();
        return Object.assign({}, first, { message: '电脑已解锁，已授权进入远程控制' });
      }
      const wasLocked = !!(first && (first.locked || first.need_system_helper));
      if (first && first.need_system_helper) {
        const sys = await this.unlockViaSystemHelper(pwd);
        this.log('[remote] 系统解锁助手结果：' + (sys ? ('attempted=' + !!sys.attempted + ' typed=' + !!sys.typed + (sys.error ? ' 错误=' + sys.error : '')) : '未安装'));
        if (sys && (sys.attempted || sys.ok)) {
          // 助手只负责在锁屏桌面输入密码；必须由用户会话进程重新读取真实锁屏状态确认是否真的解锁，
          // 避免之前 SYSTEM 子进程误判为 Default 桌面而谎报解锁成功。
          await new Promise((r) => setTimeout(r, 900));
          let chk = null;
          try { chk = await this.callWorker('wake', { hold: false }, 4000); } catch { /* noop */ }
          const nowLocked = !chk || chk.locked !== false;
          this.log('[remote] 解锁后复核：locked=' + nowLocked + ' desktop=' + (chk && chk.desktop));
          if (!nowLocked) {
            await this.grantUnlockAccess();
            return { ok: true, unlocked: true, locked: false, desktop: 'unlocked', message: '电脑已解锁' };
          }
          return { ok: false, unlocked: false, locked: true, need_system_helper: true,
            error: '密码未能解锁电脑：密码不正确，或电脑使用 PIN/Windows Hello 登录' };
        }
        return sys || { ok: false, locked: true, unlocked: false, need_system_helper: true,
          error: '电脑已锁屏：Windows 只允许系统服务在锁屏界面输入密码，需要在电脑上以管理员身份运行一次 scripts/install-unlock-helper.cmd 安装解锁助手' };
      }
      return first;
    } catch (e) {
      throw err((e && e.status) || 500, (e && e.message) || '解锁失败');
    }
  }

  async lockState() {
    try {
      await this.ensureWorker();
      return await this.callWorker('lockstate', {}, 4000);
    } catch (e) {
      throw err((e && e.status) || 500, (e && e.message) || '无法读取锁屏状态');
    }
  }

  async wakeDisplay(hold) {
    try {
      await this.ensureWorker();
      return await this.callWorker('wake', { hold: !!hold }, 4000);
    } catch (e) {
      throw err((e && e.status) || 500, (e && e.message) || '唤醒失败');
    }
  }

  validateSession(token) {
    const now = Date.now();
    if (!this.session) return null;
    if (!safeEqual(token, this.session.token)) return null;
    if (now > this.session.expiresAt) { this.stop('system', '会话过期'); return null; }
    if (now - this.session.lastSeenAt > this.idleMs) { this.stop('system', '手机端无操作超时'); return null; }
    this.session.lastSeenAt = now;
    return this.session;
  }

  async getFrame(token, w, q) {
    const s = this.validateSession(token);
    if (!s) throw err(401, '远程控制会话已失效');
    if (this.frameBusy) return this.frameBusy;
    const width = Math.max(480, Math.min(1920, Number(w) || 960));
    const quality = Math.max(25, Math.min(90, Number(q) || 55));
    this.frameBusy = (async () => {
      const meta = await this.callWorker('frame', { w: width, q: quality }, 5000);
      const file = path.join(this.cacheDir, 'frame.jpg');
      const buf = await fs.promises.readFile(file);
      if (!buf || !buf.length) throw err(500, '抓屏结果为空');
      s.frames++;
      const out = { buf, meta, at: Date.now() };
      this.lastFrame = { buf, meta, at: out.at };
      return out;
    })().finally(() => { this.frameBusy = null; });
    return this.frameBusy;
  }

  sanitizeInput(p) {
    const act = String((p && p.action) || '').toLowerCase();
    const out = { action: act };
    const hasCoord = p && (p.nx != null || p.ny != null);
    if (hasCoord) {
      const nx = Number(p.nx), ny = Number(p.ny);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw err(400, '坐标无效');
      if (nx < -1 || nx > 2 || ny < -1 || ny > 2) throw err(400, '坐标超出范围');
      out.nx = Math.max(0, Math.min(1, nx));
      out.ny = Math.max(0, Math.min(1, ny));
    }
    if (act === 'move') {
      if (!hasCoord) throw err(400, '缺少坐标');
      return out;
    }
    if (act === 'click' || act === 'down' || act === 'up') {
      const b = String((p && p.button) || 'left').toLowerCase();
      if (!['left', 'right', 'middle'].includes(b)) throw err(400, '按键无效');
      out.button = b;
      if (act === 'click') {
        const c = Math.max(1, Math.min(2, Number(p.count) || 1));
        out.count = Math.round(c);
      }
      return out;
    }
    if (act === 'wheel') {
      const d = Number(p && p.delta);
      if (!Number.isFinite(d)) throw err(400, '滚轮参数无效');
      out.delta = Math.max(-2400, Math.min(2400, Math.round(d)));
      return out;
    }
    if (act === 'key') {
      const k = String((p && p.key) || '');
      if (!k || k.length > 24) throw err(400, '按键无效');
      if (!/^[A-Za-z0-9 ]+$/.test(k)) throw err(400, '按键不在白名单');
      out.key = k;
      let mods = (p && p.mods) || [];
      if (typeof mods === 'string') mods = [mods];
      if (!Array.isArray(mods)) throw err(400, '组合键无效');
      out.mods = mods.slice(0, 4).map((m) => String(m).toLowerCase()).filter((m) => ['ctrl', 'alt', 'shift', 'win'].includes(m));
      return out;
    }
    if (act === 'text') {
      const t = String((p && p.text) || '');
      if (!t.length) throw err(400, '没有文本');
      if (t.length > 2000) throw err(400, '文本过长');
      out.text = t;
      return out;
    }
    throw err(400, '不支持的操作');
  }

  setViewOnly(token, viewOnly) {
    const s = this.validateSession(token);
    if (!s) throw err(401, '远程控制会话已失效');
    const next = !!viewOnly;
    if (!!s.viewOnly === next) return { ok: true, viewOnly: next };
    s.viewOnly = next;
    this.addAudit('mode', next ? '手机端切换为观看模式（只看画面，不向电脑发送操作）' : '手机端恢复控制模式');
    return { ok: true, viewOnly: next };
  }

  async sendInput(token, payload) {
    const s = this.validateSession(token);
    if (!s) throw err(401, '远程控制会话已失效');
    if (s.viewOnly) throw err(403, '当前是观看模式，不能操作电脑');
    const now = Date.now();
    s.inputTimes = (s.inputTimes || []).filter((t) => now - t < 10000);
    if (s.inputTimes.length > 150) throw err(429, '操作过于频繁');
    const clean = this.sanitizeInput(payload || {});
    s.inputTimes.push(now);
    s.inputs++;
    await this.callWorker('input', clean, 3000);
    return { ok: true, action: clean.action };
  }

  localStatus() {
    this.sweep();
    const now = Date.now();
    const pending = this.pending && this.pending.expiresAt > now ? {
      id: this.pending.id,
      device: this.pending.device,
      ip: this.pending.ip,
      viewOnly: !!this.pending.viewOnly,
      createdAt: this.pending.createdAt,
      expiresAt: this.pending.expiresAt,
      msLeft: this.pending.expiresAt - now,
    } : null;
    const s = this.session;
    const session = s ? {
      id: s.id,
      device: s.device,
      ip: s.ip,
      since: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      expiresAt: s.expiresAt,
      frames: s.frames,
      inputs: s.inputs,
      viewOnly: !!s.viewOnly,
      workerAlive: !!(this.worker && !this.worker.killed) && !!(this.inputWorker && !this.inputWorker.killed),
    } : null;
    return {
      ok: true,
      state: session ? 'active' : (pending ? 'pending' : 'idle'),
      autoAllow: !!this.policy.autoAllow,
      pending,
      session,
      audit: this.audit.slice(-8),
      serverTime: now,
    };
  }
}

module.exports = { RemoteControl };
