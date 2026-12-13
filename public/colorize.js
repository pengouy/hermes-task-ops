'use strict';
/**
 * 输出面板的语义着色。
 *
 * 整个文件包在 IIFE 里：它和 app.js 同为全局脚本，
 * 顶层 const 会共享同一个全局作用域而重名（esc 等）。
 *
 * 分两层：
 *   1. 整行角色 —— 这一行是错误、成功、警告、还是注释/调试噪音
 *   2. 行内片段 —— 数字、耗时、体积、路径、字符串、JSON 键
 *
 * 原则：
 *   · 错误 / 成功 / 警告是整行语义，此时不再做行内高亮，免得一行五颜六色
 *   · 注释、时间戳、日志级别前缀压暗，让真正的结果浮出来
 *   · 数字和带单位的量（耗时、体积、百分比）最抢眼 —— 它们通常就是"结果"
 */

(function () {

/* ---------------- 整行角色 ---------------- */

const LINE_RULES = [
  // 错误与失败
  { cls: 'r-err', re: /^\s*stderr\s*│|(?:^|\b)(?:error|errors|err|fatal|failed|failure|failing|exception|traceback|panic|assertionerror|refused|denied|timeout|timed out)\b|^\s*[✘✗×]|\berror\s*[:(]|\b(?:TS|E)\d{3,}\b|错误|失败|异常|拒绝|超时/i },
  // 成功与通过
  { cls: 'r-ok', re: /^\s*[✓✔√]|(?:^|\b)(?:passed|passing|success|succeeded|ok|done|complete|completed|built|installed|published)\b|成功|完成|通过|已就绪/i },
  // 警告
  { cls: 'r-warn', re: /(?:^|\b)(?:warn|warning|warnings|deprecated|deprecation|skipped|skipping|notice|caution)\b|^\s*[⚠!]|警告|已跳过|注意/i },
  // 注释 / 调试噪音 / 分隔线 —— 压暗
  { cls: 'r-dim', re: /^\s*(?:#|\/\/|\/\*|\*\s|--\s|;|>{2,})|^\s*\[(?:debug|trace|verbose|info)\]|^\s*(?:debug|trace|verbose)\s*[:|]|^\s*[-=_~─━]{4,}\s*$|^\s*$/i },
  // 小结 / 最终结果 —— 加亮
  { cls: 'r-key', re: /(?:^|\b)(?:total|totals|summary|result|results|report|coverage|overall)\b|^\s*[→⇒▸►]|合计|总计|小结|结果|产物|输出到|用时|耗时/i },
];

/*
 * "0 failed" / "错误 0" 这类零计数不是失败 —— 它们恰恰出现在成功小结里
 * （`24 passed, 0 failed`）。判定前先把零计数抹掉，再看还剩不剩失败信号。
 */
const ZERO_FAIL = /\b0+\s*(?:failed|failing|failures?|errors?|error|warnings?|problems?)\b|\b(?:failed|failures?|errors?|warnings?)\s*[:=]\s*0+\b|(?:失败|错误|异常|警告)\s*[:：]?\s*0+(?![1-9])/gi;

function lineRole(text, stream) {
  if (stream === 'err') return 'r-err';
  ZERO_FAIL.lastIndex = 0;
  const probe = text.replace(ZERO_FAIL, ' ');
  const hadZeroCount = probe !== text;
  for (const r of LINE_RULES) if (r.re.test(r.cls === 'r-err' ? probe : text)) return r.cls;
  // "errors: 0"、"0 warnings" 这类零计数报告本身就是好消息
  return hadZeroCount ? 'r-ok' : '';
}

/* ---------------- 行内片段 ---------------- */

/*
 * 单次扫描，按优先级排列的分支。在**原始文本**上分词，
 * 每个片段单独转义后再拼接 —— 避免在已转义的串上跑正则出错。
 */
const INLINE = new RegExp(
  [
    '("(?:[^"\\\\]|\\\\.)*")(\\s*:)',                       // 1,2 JSON 键
    '(https?://[^\\s"\'<>()]+)',                             // 3   URL
    '("(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\')',      // 4   字符串
    '((?:[A-Za-z]:[\\\\/]|\\.{1,2}/|/)[\\w.@\\-]+(?:[\\\\/][\\w.@\\-]+)*)', // 5 路径
    '([\\w.\\-]+\\.(?:[jt]sx?|mjs|cjs|py|go|rs|java|rb|php|css|scss|html|json|ya?ml|toml|md|txt|log|sh|ps1|sql|ipynb))\\b', // 6 文件名
    // 7 带单位的量。注意：`\b` 在 `%` 和中文单位后面是失效的
    // （两侧都不是 \w 字符，构不成词边界），所以拉丁字母单位用后行断言，
    // `%` 和中文单位直接收尾。
    '(\\b\\d[\\d,]*(?:\\.\\d+)?\\s*(?:(?:ms|s|m|h|[KMGTP]i?B|B|fps|req/s)(?![A-Za-z0-9])|%|个|行|次|条|项|处|张|秒|分钟|毫秒))',
    '(\\b\\d[\\d,]*(?:\\.\\d+)?\\b)',                        // 8   纯数字
    '(\\b(?:true|false|null|undefined|None|True|False|NaN)\\b)', // 9 字面量
  ].join('|'),
  'g'
);

const GROUP_CLS = { 3: 't-path', 4: 't-str', 5: 't-path', 6: 't-path', 7: 't-mag', 8: 't-num', 9: 't-lit' };

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function tag(cls, text) {
  return `<i class="${cls}">${esc(text)}</i>`;
}

function inlineHTML(text) {
  let out = '';
  let last = 0;
  INLINE.lastIndex = 0;
  let m;
  while ((m = INLINE.exec(text)) !== null) {
    if (m.index > last) out += esc(text.slice(last, m.index));
    if (m[1] !== undefined) {
      out += tag('t-key', m[1]) + esc(m[2]);           // JSON 键含冒号
    } else {
      let done = false;
      for (const g of [3, 4, 5, 6, 7, 8, 9]) {
        if (m[g] !== undefined) { out += tag(GROUP_CLS[g], m[g]); done = true; break; }
      }
      if (!done) out += esc(m[0]);
    }
    last = m.index + m[0].length;
    if (m[0].length === 0) INLINE.lastIndex++;         // 保险：防止零宽匹配死循环
  }
  out += esc(text.slice(last));
  return out;
}

/* ---------------- 前缀压暗 ---------------- */

// 行首的时间戳 / 日志级别 / 来源标签属于"脚手架"，不是内容，压暗处理
const PREFIX = /^(\s*(?:\[[^\]]{1,32}\]|\d{2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,3})?Z?)\s*)/;

/**
 * 给一行输出上色，返回 HTML。
 * @param {string} text 原始行
 * @param {string} stream 'out' | 'err'
 */
function colorizeLine(text, stream) {
  const role = lineRole(text, stream);

  let head = '';
  let body = text;
  const pm = PREFIX.exec(text);
  if (pm) { head = tag('t-pre', pm[1]); body = text.slice(pm[1].length); }

  // 错误/警告/注释是整行语义，不再打散上色
  const flat = role === 'r-err' || role === 'r-warn' || role === 'r-dim';
  const inner = flat ? esc(body) : inlineHTML(body);
  return `<span class="${role ? 'ln ' + role : 'ln'}">${head}${inner}\n</span>`;
}

/** 多行文本整体上色（用于一次性返回的输出、输入 JSON 等） */
function colorizeBlock(text, stream) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let out = '';
  for (const l of lines) out += colorizeLine(l, stream);
  return out;
}

const api = { colorizeLine, colorizeBlock, lineRole };
if (typeof window !== 'undefined') window.TVColor = api;
if (typeof module !== 'undefined' && module.exports) module.exports = api;

})();
