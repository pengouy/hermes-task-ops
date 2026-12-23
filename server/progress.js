'use strict';

/**
 * 从任务输出行里识别进度信息。
 *
 * 覆盖常见形态：
 *   百分比      Downloading... 45%          /  Progress: 45.2 %
 *   字节量      3.2MB / 10.0MB              /  1,024KiB of 8,192KiB
 *   计数        [test] 用例 8/10 通过        /  Step 3 of 12
 *   字符进度条  [=========>          ] 47%  /  ###------
 *   wget/curl   45%[=====>      ] 3,145,728
 *
 * 计数型最容易误伤（日期 03/29、路径 src/2024/03 都长得像），
 * 所以对它要求「同一 total 连续出现两次且 done 单调不减」才认账。
 */

const PCT = /(?:^|[^\d.])(\d{1,3}(?:\.\d+)?)\s*%/;
const BYTES = /(\d+(?:[.,]\d+)?)\s*([KMGT]i?B)\s*(?:\/|of|,)\s*(\d+(?:[.,]\d+)?)\s*([KMGT]i?B)/i;
const COUNT_KW = /(\d{1,7})\s*(?:\/|of|、|之)\s*(\d{1,7})/;
const BAR = /[[(【]([=#>*▉▓█━#.\- ]{6,})[\])】]/;
const KEYWORDS = /(进度|下载|上传|安装|编译|构建|分析|处理|扫描|导入|导出|训练|同步|progress|download|upload|install|build|compil|analy|process|scan|import|export|train|sync|fetch|step|task|test|用例|阶段|批次)/i;
/* 资源占用、相似度、准确率之类的百分数不是任务进度，别把进度条卡在这些数字上 */
const NEG_PCT = /(cpu|gpu|内存|mem(?:ory)?|磁盘|disk|占用|usage|used|available|可用|剩余空间|电量|battery|accuracy|准确率|相似度|similarity|identity|覆盖度|coverage|命中率|cache hit|\bgc\b|负载|load\s*avg|温度|temp|湿度|humidity|百分位|percentile)/i;
const PROG_HINT = /(进度|下载|上传|安装|编译|构建|处理|扫描|导入|导出|训练|同步|progress|download|upload|install|build|compil|analy[sz]|process|scan|import|export|train|sync|fetch|step|阶段|批次|remaining|\beta\b|\bleft\b|完成)/i;

const UNIT = { B: 1, KB: 1e3, KIB: 1024, MB: 1e6, MIB: 1024 ** 2, GB: 1e9, GIB: 1024 ** 3, TB: 1e12, TIB: 1024 ** 4 };

function num(s) {
  return parseFloat(String(s).replace(/,/g, ''));
}

function toBytes(v, unit) {
  return num(v) * (UNIT[String(unit).toUpperCase()] || 1);
}

/** 原样回显工具打印的数值与单位 —— 不做单位换算，免得和日志里的数字对不上 */
function asPrinted(v, unit) {
  return String(v).replace(/,/g, '') + unit.toUpperCase().replace('I', 'i');
}

/** 从字符画进度条推算比例，如 [====>     ] */
function barRatio(inner) {
  const filled = (inner.match(/[=#>*▉▓█━]/g) || []).length;
  const total = inner.length;
  if (total < 6 || filled === 0) return null;
  return Math.min(1, filled / total);
}

/**
 * 解析一行输出。
 * @param {string} line
 * @param {object} state 该任务的解析状态（跨行记忆，用于计数型的确认）
 * @returns {{pct:number, label:string, kind:string}|null}
 */
function parseLine(line, state) {
  if (!line) return null;
  const text = String(line);
  if (text.length > 600) return null;

  // 1) 显式百分比 —— 最可信
  const mp = PCT.exec(text);
  const negPct = NEG_PCT.test(text) && !PROG_HINT.test(text);
  if (mp) {
    const pct = num(mp[1]);
    if (!negPct && pct >= 0 && pct <= 100) {
      // 同一行若还带字节量，把它作为副标题一起显示
      const mb = BYTES.exec(text);
      const label = mb
        ? `${asPrinted(mb[1], mb[2])} / ${asPrinted(mb[3], mb[4])}`
        : pct.toFixed(pct % 1 ? 1 : 0) + '%';
      return { pct, label, kind: 'percent' };
    }
  }

  // 2) 字节量
  const mb = BYTES.exec(text);
  if (mb) {
    const done = toBytes(mb[1], mb[2]);
    const total = toBytes(mb[3], mb[4]);
    if (total > 0 && done <= total * 1.02) {
      return {
        pct: Math.min(100, (done / total) * 100),
        label: `${asPrinted(mb[1], mb[2])} / ${asPrinted(mb[3], mb[4])}`,
        kind: 'bytes',
      };
    }
  }

  // 3) 字符画进度条
  const mbar = BAR.exec(text);
  if (mbar && !negPct) {
    const r = barRatio(mbar[1]);
    if (r != null) return { pct: r * 100, label: Math.round(r * 100) + '%', kind: 'bar' };
  }

  // 4) 计数型 —— 需要上下文确认，防止把日期/路径当进度
  const mc = COUNT_KW.exec(text);
  if (mc) {
    const done = num(mc[1]);
    const total = num(mc[2]);
    const sane = total >= 2 && total <= 1e6 && done >= 0 && done <= total;
    if (sane) {
      const hinted = KEYWORDS.test(text);
      const same = state.countTotal === total;
      const forward = same && done >= (state.countDone || 0);

      if (hinted || forward) {
        state.countTotal = total;
        state.countDone = done;
        return { pct: (done / total) * 100, label: `${done} / ${total}`, kind: 'count' };
      }
      // 首次出现且没有关键词提示：先记下来，等下一行同 total 再确认
      state.countTotal = total;
      state.countDone = done;
    }
  }

  return null;
}

/**
 * 跟踪一个任务的进度，带速率与 ETA 估算。
 */
class ProgressTracker {
  constructor() {
    this.state = {};
    this.pct = null;
    this.label = '';
    this.kind = '';
    this.updatedAt = 0;
    this.samples = []; // [{t, pct}]
  }

  /** 喂一批新输出行，返回是否有更新 */
  feed(lines) {
    let hit = null;
    for (const l of lines) {
      const r = parseLine(l, this.state);
      if (r) hit = r;              // 同一批里以最后一条为准
    }
    if (!hit) return false;

    // 百分比回退超过 5 个点视为新一轮任务，重置采样
    if (this.pct != null && hit.pct < this.pct - 5) this.samples.length = 0;

    this.pct = hit.pct;
    this.label = hit.label;
    this.kind = hit.kind;
    this.updatedAt = Date.now();

    this.samples.push({ t: this.updatedAt, pct: hit.pct });
    if (this.samples.length > 12) this.samples.shift();
    return true;
  }

  /** 基于最近采样线性外推剩余时间(ms)，数据不足返回 null */
  eta() {
    if (this.samples.length < 3 || this.pct == null || this.pct >= 100) return null;
    const a = this.samples[0];
    const b = this.samples[this.samples.length - 1];
    const dp = b.pct - a.pct;
    const dt = b.t - a.t;
    if (dp <= 0.5 || dt <= 0) return null;
    const remain = ((100 - b.pct) / dp) * dt;
    return remain > 0 && remain < 24 * 3600 * 1000 ? Math.round(remain) : null;
  }

  snapshot() {
    if (this.pct == null) return null;
    return {
      pct: Math.max(0, Math.min(100, this.pct)),
      label: this.label,
      kind: this.kind,
      etaMs: this.eta(),
      updatedAt: this.updatedAt,
    };
  }
}

module.exports = { ProgressTracker, parseLine, asPrinted };
