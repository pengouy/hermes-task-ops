'use strict';

/**
 * Hermes 数据源：只读访问 ~/.hermes/state.db（SQLite，WAL）。
 *
 * 看板不认识 Hermes 的任何钩子，只读它自己写进数据库的东西：
 *   sessions  一行 = 一个会话（标题、目录、模型、最后活跃时间、父会话）
 *   messages  一行 = 一条消息（user / assistant / tool；assistant 里带 tool_calls）
 * 因此不需要装插件、不需要重启网关，Hermes 照常写库，看板照常读。
 *
 * 读取用 node:sqlite（Node ≥ 22.5 内置），零第三方依赖。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

let DatabaseSync = null;
let sqliteError = '';
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  sqliteError = e && e.message ? e.message : String(e);
}

function dbFileUsable(home) {
  try {
    const st = fs.statSync(path.join(home, 'state.db'));
    return st.isFile() && st.size > 4096;
  } catch { return false; }
}

function resolveHome(cfg) {
  if (cfg && cfg.hermesHome) return cfg.hermesHome;
  const candidates = [];
  if (process.env.HERMES_HOME) candidates.push(process.env.HERMES_HOME);
  candidates.push(path.join(os.homedir(), '.hermes'));
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'hermes'));
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'hermes'));
  // 优先选真正存在且非空的 state.db，避免计划任务/开机脚本没带 HERMES_HOME 时读到空库
  for (const h of candidates) if (dbFileUsable(h)) return h;
  return candidates[0] || path.join(os.homedir(), '.hermes');
}

class HermesDB {
  constructor(cfg) {
    this.cfg = cfg || {};
    this.home = resolveHome(this.cfg);
    this.file = path.join(this.home, 'state.db');
    this.processFile = path.join(this.home, 'processes.json');
    this.db = null;
    this.ok = false;
    this.lastError = '';
    this._stmts = new Map();
    this.open();
  }

  open() {
    if (!DatabaseSync) {
      this.lastError = '当前 Node 不支持 node:sqlite（需要 22.5 及以上）：' + sqliteError;
      return false;
    }
    try {
      if (!fs.existsSync(this.file)) {
        this.lastError = '找不到 Hermes 会话数据库：' + this.file;
        return false;
      }
      this.db = new DatabaseSync(this.file, { readOnly: true });
      try { this.db.exec('PRAGMA busy_timeout = 2000'); } catch { /* noop */ }
      this.ok = true;
      this.lastError = '';
      this._stmts.clear();
      return true;
    } catch (e) {
      this.ok = false;
      this.lastError = e && e.message ? e.message : String(e);
      this.db = null;
      return false;
    }
  }

  /** 连接断开（数据库被移动 / 句柄失效）时重开，读库永远不抛给上层 */
  ensure() {
    if (this.ok && this.db) return true;
    return this.open();
  }

  _stmt(sql) {
    let st = this._stmts.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this._stmts.set(sql, st);
    }
    return st;
  }

  _all(sql, ...params) {
    if (!this.ensure()) return [];
    try {
      return this._stmt(sql).all(...params);
    } catch (e) {
      this.lastError = e && e.message ? e.message : String(e);
      return [];
    }
  }

  _get(sql, ...params) {
    if (!this.ensure()) return null;
    try {
      return this._stmt(sql).get(...params) || null;
    } catch (e) {
      this.lastError = e && e.message ? e.message : String(e);
      return null;
    }
  }

  maxMessageId() {
    const r = this._get('SELECT MAX(id) AS id FROM messages');
    return r && r.id ? Number(r.id) : 0;
  }

  /** 最近 N 个真实对话框。oneshot 是内部自检（例如定时发“1+1?”），
   *  子代理不显示在左栏，只有消息的会话才算用户对话框。 */
  recentDialogs(limit = 10) {
    return this._all(
      `SELECT id, source, title, display_name, cwd, model, started_at, ended_at,
              last_activity_at, archived, hidden, pinned, parent_session_id,
              message_count, tool_call_count, profile_name, model_config, project_id
         FROM sessions
        WHERE COALESCE(source,'') NOT IN ('subagent', 'oneshot')
          AND COALESCE(archived,0) = 0
          AND COALESCE(hidden,0) = 0
          AND COALESCE(message_count,0) > 0
        ORDER BY COALESCE(last_activity_at, started_at, 0) DESC
        LIMIT ?`,
      limit
    );
  }

  /** Hermes 的项目清单（projects.db，只读）。项目里可以有多个文件夹；
   *  会话按 cwd 归属到项目，匹配不到的由上层按目录名兜底。 */
  projectRows() {
    const t = Date.now();
    if (this._projectsCache && t - (this._projectsAt || 0) < 5000) return this._projectsCache;
    const file = path.join(this.home, 'projects.db');
    let out = { projects: [], folders: [] };
    if (!DatabaseSync || !fs.existsSync(file)) return (this._projectsCache = out);
    let db = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 1500'); } catch { /* noop */ }
      out.projects = db.prepare('SELECT id, name, slug, primary_path, archived FROM projects').all();
      out.folders = db.prepare('SELECT project_id, path, label, is_primary FROM project_folders').all();
    } catch { out = { projects: [], folders: [] }; }
    try { if (db) db.close(); } catch { /* noop */ }
    this._projectsCache = out;
    this._projectsAt = t;
    return out;
  }

  /** 单个对话框的会话行：用于按需打开不在最近 N 个里的历史对话 */
  dialogRow(sessionId) {
    if (!sessionId) return null;
    return this._get(
      `SELECT id, source, title, display_name, cwd, model, started_at, ended_at,
              last_activity_at, archived, hidden, pinned, parent_session_id,
              message_count, tool_call_count, profile_name, model_config, project_id
         FROM sessions
        WHERE id = ?
          AND COALESCE(source,'') NOT IN ('subagent', 'oneshot')
          AND COALESCE(archived,0) = 0
          AND COALESCE(hidden,0) = 0
        LIMIT 1`,
      sessionId
    );
  }

  /** 某个会话最近的几条用户输入，给「全部对话」列表补一句预览 */
  recentUserContents(sessionId, limit = 8) {
    if (!sessionId) return [];
    return this._all(
      `SELECT content, display_kind
         FROM messages
        WHERE session_id = ? AND role = 'user'
        ORDER BY id DESC
        LIMIT ?`,
      sessionId,
      limit
    );
  }

  /** 窗口内的子代理会话：父会话 id + 起止时间 */
  recentSubagents(sinceSec, limit = 300) {
    return this._all(
      `SELECT id, parent_session_id, title, display_name, started_at, ended_at,
              last_activity_at, model
         FROM sessions
        WHERE COALESCE(source,'') = 'subagent'
          AND COALESCE(last_activity_at, started_at, 0) >= ?
        ORDER BY COALESCE(last_activity_at, started_at, 0) DESC
        LIMIT ?`,
      sinceSec,
      limit
    );
  }

  messagesAfter(id, limit = 1000) {
    return this._all(
      `SELECT id, session_id, role, content, tool_calls, tool_name, tool_call_id,
              timestamp, display_kind, display_metadata, reasoning_content, reasoning
         FROM messages
        WHERE id > ?
        ORDER BY id ASC
        LIMIT ?`,
      id,
      limit
    );
  }

  /** 某个会话在 afterId 之后的消息（按 id 升序）；用于兜底补回被并发写入跳过的末条回复 */
  messagesForSessionAfter(sessionId, afterId, limit = 50) {
    return this._all(
      `SELECT id, session_id, role, content, tool_calls, tool_name, tool_call_id,
              timestamp, display_kind, display_metadata, reasoning_content, reasoning
         FROM messages
        WHERE session_id = ? AND id > ?
        ORDER BY id ASC
        LIMIT ?`,
      sessionId,
      afterId,
      limit
    );
  }

  /** 某个会话最近 limit 条消息（返回时按 id 升序） */
  recentMessagesOf(sessionId, limit = 300) {
    const rows = this._all(
      `SELECT id, session_id, role, content, tool_calls, tool_name, tool_call_id,
              timestamp, display_kind, display_metadata, reasoning_content, reasoning
         FROM messages
        WHERE session_id = ?
        ORDER BY id DESC
        LIMIT ?`,
      sessionId,
      limit
    );
    rows.reverse();
    return rows;
  }

  /** 子代理会话的第一条用户消息 = 这个子任务的目标 */
  firstUserMessage(sessionId) {
    return this._get(
      `SELECT id, content, timestamp
         FROM messages
        WHERE session_id = ? AND role = 'user' AND COALESCE(display_kind,'') = ''
        ORDER BY id ASC LIMIT 1`,
      sessionId
    );
  }

  /** 某个工具调用（tool_call_id）的结果行，重启对账用。
   *  tool_call_id 在续聊/fork 后的两个会话里可能重复，必须带会话限定，否则会把
   *  另一个会话的结果结算到这张卡上（看板里就会串会话）。 */
  toolResult(toolCallId, sessionId) {
    if (!toolCallId) return null;
    if (sessionId) {
      return this._get(
        `SELECT id, session_id, content, tool_name, tool_call_id, timestamp
           FROM messages
          WHERE role = 'tool' AND tool_call_id = ? AND session_id = ?
          ORDER BY id DESC LIMIT 1`,
        toolCallId, sessionId
      );
    }
    return this._get(
      `SELECT id, session_id, content, tool_name, tool_call_id, timestamp
         FROM messages
        WHERE role = 'tool' AND tool_call_id = ?
        ORDER BY id DESC LIMIT 1`,
      toolCallId
    );
  }

  /** 子代理会话的父会话 id（不是子代理就返回 ''） */
  parentOf(sessionId) {
    if (!sessionId) return '';
    const r = this._get('SELECT parent_session_id, source FROM sessions WHERE id = ?', sessionId);
    if (!r || r.source !== 'subagent' || !r.parent_session_id) return '';
    return String(r.parent_session_id);
  }

  /** 后台进程检查点（Hermes 自己维护，只用来判断“还在跑”和拿 pid/命令） */
  processCheckpoints() {
    try {
      const raw = fs.readFileSync(this.processFile, 'utf8');
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  /**
   * 一次取回全部成长候选消息（最多 limit 条），比按 4 千 id 分页查十几次快，
   * 也避免 Hermes 网关频繁写库时每页都被锁等待拖慢启动。
   */
  growthRows(limit = 4000) {
    return this._all(
      `SELECT m.id, m.session_id, m.timestamp, m.tool_calls, s.title AS session_title
         FROM messages m
         LEFT JOIN sessions s ON s.id = m.session_id
        WHERE m.role = 'assistant' AND m.tool_calls IS NOT NULL
          AND (m.tool_calls LIKE '%"memory"%' OR m.tool_calls LIKE '%"skill_manage"%')
        ORDER BY m.id DESC
        LIMIT ?`,
      limit
    );
  }

  /**
   * 成长记录分页扫描：只找带 memory / skill_manage 的 assistant 消息。
   * 用 id 区间而不是全表 LIKE，启动时按 4 千条一页读，页与页之间让出事件循环，
   * 不会把看板卡住几秒。
   */
  growthPage(hi, lo, limit = 1200) {
    return this._all(
      `SELECT m.id, m.session_id, m.timestamp, m.tool_calls, s.title AS session_title
         FROM messages m
         LEFT JOIN sessions s ON s.id = m.session_id
        WHERE m.id > ? AND m.id <= ?
          AND m.role = 'assistant' AND m.tool_calls IS NOT NULL
          AND (m.tool_calls LIKE '%"memory"%' OR m.tool_calls LIKE '%"skill_manage"%')
        ORDER BY m.id DESC
        LIMIT ?`,
      lo,
      hi,
      limit
    );
  }

  /** 累计工作量：会话 / 消息 / 工具调用 / 最早会话时间 */
  totals() {
    return this._get(
      `SELECT COUNT(*) AS sessions,
              COALESCE(SUM(message_count), 0) AS messages,
              COALESCE(SUM(tool_call_count), 0) AS tools,
              MIN(started_at) AS firstAt
         FROM sessions`
    );
  }

  /** 最近 N 天每天的工具调用数（成长曲线里的“工作积累”底色） */
  dailyActivity(sinceSec) {
    return this._all(
      `SELECT strftime('%Y-%m-%d', timestamp, 'unixepoch', 'localtime') AS d,
              COUNT(*) AS n
         FROM messages
        WHERE role = 'tool' AND timestamp >= ?
        GROUP BY d
        ORDER BY d ASC`,
      sinceSec
    );
  }
}

module.exports = { HermesDB, resolveHome, dbFileUsable };
