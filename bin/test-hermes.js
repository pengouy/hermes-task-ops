'use strict';

/**
 * Hermes 版的模型自检：不用真的 Hermes，也不碰 state.db。
 * 把一条条消息喂给 Store，断言卡片/轮次的状态是否符合预期。
 *
 *   node bin/test-hermes.js
 */

const path = require('path');
const { Store } = require('../server/store');
const { HermesDB } = require('../server/hermesdb');

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ✔ ${name}`);
  } else {
    fail++;
    console.log(`  ✘ ${name}${extra ? '  ' + extra : ''}`);
  }
}

function mkStore() {
  const s = new Store({
    persist: false,
    hermesHome: path.join(__dirname, '..', '.no-such-hermes-home'),
    pollMs: 1e9,
    maxOutputChars: 6000,
    maxLogLinesPerTask: 400,
    staleBusyMs: 60000,
  });
  s.db.firstUserMessage = () => ({ content: '子任务目标：把质控跑完' });
  s.db.processCheckpoints = () => [];
  return s;
}

const sid = 'local-test-session';
const ts = Math.floor(Date.now() / 1000) - 100;

function userMsg(id, text, at = ts) {
  return { id, session_id: sid, role: 'user', content: text, tool_calls: null, tool_name: null, tool_call_id: null, timestamp: at, display_kind: null };
}

function asstMsg(id, calls, at = ts + 1, content = '') {
  return {
    id, session_id: sid, role: 'assistant',
    content,
    tool_calls: calls ? JSON.stringify(calls.map((c) => ({
      id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
    }))) : null,
    tool_name: null, tool_call_id: null, timestamp: at, display_kind: null,
  };
}

function toolMsg(id, callId, name, obj, at = ts + 5) {
  return {
    id, session_id: sid, role: 'tool',
    content: typeof obj === 'string' ? obj : JSON.stringify(obj),
    tool_calls: null, tool_name: name, tool_call_id: callId, timestamp: at, display_kind: null,
  };
}

function sess(store) {
  return store.session(sid, { cwd: 'D:\\demo', title: '测试会话', startedAt: ts * 1000, lastActivityAt: ts * 1000 });
}

/* ---------------- 1. 普通工具：开始 → 结束 ---------------- */
{
  console.log('— 普通工具 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(1, '跑一下质控'), {});
  store._ingestRow(asstMsg(2, [{ id: 'c1', name: 'terminal', args: { command: 'bwa index ref.fa' } }]), {});
  const t = store.tasks.get('c1');
  ok('assistant 的 tool_calls 建出卡片', !!t && t.status === 'running');
  ok('标题取命令', !!t && t.title.includes('bwa index'));
  store._ingestRow(toolMsg(3, 'c1', 'terminal', { output: 'index done', exit_code: 0 }, ts + 6), {});
  ok('工具结果结算为成功', t.status === 'success', t.status);
  ok('耗时按消息时间戳算', t.durationMs === 5000, String(t.durationMs));
  ok('输出进卡片', t.outputText.includes('index done'));
  ok('轮次收尾标记 answer 之外仍运行', store.sessions.get(sid).turns[0].status === 'running');
  store._ingestRow(asstMsg(4, null, ts + 7, '质控跑完了'), {});
  ok('最终回复让这一轮结束', store.sessions.get(sid).turns[0].status === 'done');
  store.close();
}

/* ---------------- 2. 后台进程 ---------------- */
{
  console.log('— 后台进程 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(11, '起一个后台服务'), {});
  store._ingestRow(asstMsg(12, [{ id: 'c2', name: 'terminal', args: { command: 'npm run dev', run_in_background: true } }]), {});
  ok('后台任务一开始就标 background', store.tasks.get('c2').background === true);
  store._ingestRow(toolMsg(13, 'c2', 'terminal', { output: 'Background process started', session_id: 'proc_abc', pid: 123, exit_code: 0, error: 'None' }, ts + 2), {});
  const bg = store.tasks.get('c2');
  ok('启动结果保持运行中', bg.status === 'running', bg.status);
  ok('记下后台 id', bg.backgroundId === 'proc_abc');
  ok('输出先显示已启动', /后台进程已启动/.test(bg.outputText));
  // 进程管理轮询带回输出
  store._ingestRow(asstMsg(14, [{ id: 'c3', name: 'process_manage', args: { action: 'poll', session_id: 'proc_abc' } }], ts + 20), {});
  store._ingestRow(toolMsg(15, 'c3', 'process_manage', { session_id: 'proc_abc', status: 'running', output_preview: 'VITE ready in 377 ms' }, ts + 21), {});
  ok('轮询输出并入后台卡片', bg.logs.some((l) => l.text.includes('VITE ready')));
  ok('process_manage 卡片隐藏', store.tasks.get('c3').hidden === true);
  // 完成通知
  const notice = '[IMPORTANT: Background process proc_abc completed normally (exit code 0).\nCommand: npm run dev\nOutput:\nserver listening on 5173\n]';
  store._ingestRow({ ...userMsg(16, notice, ts + 40), display_kind: 'process_complete' }, {});
  ok('完成通知结算为成功', bg.status === 'success', bg.status);
  ok('退出码写入卡片', bg.exitCode === 0);
  ok('完成输出追加到卡片', bg.logs.some((l) => l.text.includes('server listening')));
  // 重放同一条启动结果不能把卡拉回运行中
  store._ingestRow(toolMsg(17, 'c2', 'terminal', { output: 'Background process started', session_id: 'proc_abc', pid: 123, exit_code: 0, error: 'None' }, ts + 50), {});
  ok('重放的启动行不复活卡片', bg.status === 'success', bg.status);
  store.close();
}

/* ---------------- 3. 后台进程失联与迟到通知 ---------------- */
{
  console.log('— 后台失联 —');
  const store = mkStore();
  const s = sess(store);
  store._ingestRow(userMsg(101, '起一个后台服务'), {});
  store._ingestRow(asstMsg(102, [{ id: 'c9', name: 'terminal', args: { command: 'npm run build', run_in_background: true } }]), {});
  store._ingestRow(toolMsg(103, 'c9', 'terminal', { output: 'Background process started', session_id: 'proc_gone', pid: 999, exit_code: 0, error: 'None' }, ts + 2), {});
  const bg = store.tasks.get('c9');
  s.live = 'busy';
  store._lastProcScan = 0;
  store._scanProcesses();                     // 第一次：记下“看不见了”
  bg._missingSince = Date.now() - 61000;      // 假装已经过了一分钟
  store._lastProcScan = 0;
  store._scanProcesses();
  ok('忙会话里构建进程消失一分钟 = 先收尾', bg.status === 'cancelled', bg.status);
  ok('标记等待迟到通知纠正', bg.exitedUnnotified === true);
  // 开发服务器不判死：它本来就会脱离进程检查点继续跑
  store._ingestRow(asstMsg(105, [{ id: 'c10', name: 'terminal', args: { command: 'npm run dev', run_in_background: true } }], ts + 3), {});
  store._ingestRow(toolMsg(106, 'c10', 'terminal', { output: 'Background process started', session_id: 'proc_dev', pid: 1000, exit_code: 0, error: 'None' }, ts + 4), {});
  const dev = store.tasks.get('c10');
  dev._missingSince = Date.now() - 61000;
  store._lastProcScan = 0;
  store._scanProcesses();
  ok('开发服务器从检查点消失也不判死', dev.status === 'running', dev.status);
  const notice = '[IMPORTANT: Background process proc_gone completed normally (exit code 0).\nCommand: npm run build\nOutput:\nlistening 5173\n]';
  store._ingestRow({ ...userMsg(104, notice, ts + 90), display_kind: 'process_complete' }, {});
  ok('迟到的完成通知纠正为成功', bg.status === 'success', bg.status);
  ok('退出码被纠正', bg.exitCode === 0);
  ok('迟到通知的输出也补上', bg.logs.some((l) => l.text.includes('listening 5173')));
  store.close();
}

/* ---------------- 4. 错误判定 ---------------- */
{
  console.log('— 错误判定 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(21, '跑个会失败的命令'), {});
  store._ingestRow(asstMsg(22, [{ id: 'c4', name: 'terminal', args: { command: 'false' } }]), {});
  store._ingestRow(toolMsg(23, 'c4', 'terminal', { output: '', exit_code: 2, error: 'exit status 2' }, ts + 3), {});
  ok('非零退出码 = 异常', store.tasks.get('c4').status === 'error');
  store._ingestRow(asstMsg(24, [{ id: 'c5', name: 'patch', args: { path: 'a.py' } }], ts + 4), {});
  store._ingestRow(toolMsg(25, 'c5', 'patch', { success: false, error: 'Could not find a match' }, ts + 5), {});
  ok('success:false = 异常', store.tasks.get('c5').status === 'error');
  store._ingestRow(asstMsg(26, [{ id: 'c6', name: 'read_file', args: { path: 'b.txt' } }], ts + 6), {});
  store._ingestRow(toolMsg(27, 'c6', 'read_file', { not_found: true, path: 'b.txt' }, ts + 7), {});
  ok('not_found = 异常', store.tasks.get('c6').status === 'error');
  store.close();
}

/* ---------------- 5. 重复输入 / 压缩注入 ---------------- */
{
  console.log('— 输入去重 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(31, '同一句话'), {});
  store._ingestRow(userMsg(32, '同一句话', ts), {});   // 同秒同内容：库里偶发的重复行
  ok('同一条输入只开一轮', store.sessions.get(sid).turns.length === 1, String(store.sessions.get(sid).turns.length));
  store._ingestRow(userMsg(33, '[CONTEXT COMPACTION — REFERENCE ONLY] 摘要……', ts + 10), {});
  ok('压缩摘要不占轮次', store.sessions.get(sid).turns.length === 1, String(store.sessions.get(sid).turns.length));
  store._ingestRow(userMsg(34, '', ts + 12), {});
  ok('空输入不占轮次', store.sessions.get(sid).turns.length === 1);
  store.close();
}

/* ---------------- 6. 子代理挂到 delegate 卡片 ---------------- */
{
  console.log('— 子代理 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(41, '派两个子任务'), {});
  store._ingestRow(asstMsg(42, [{ id: 'c7', name: 'delegate_task', args: { tasks: [{ goal: 'a' }, { goal: 'b' }] } }]), {});
  const card = store.tasks.get('c7');
  ok('delegate_task 建出 agent 卡片', !!card && card.kind === 'agent');
  const child = '20261204_child_1';
  store._childParent = new Map([[child, sid]]);
  store._ingestChildRow(child, { id: 43, session_id: child, role: 'tool', tool_name: 'terminal', content: JSON.stringify({ output: 'ok' }), timestamp: ts + 3, display_kind: null });
  ok('子代理会话挂到父卡片', card.childCount === 1, String(card.childCount));
  ok('子任务目标写进 lastChild', /质控/.test(card.lastChild || ''), card.lastChild);
  store._ingestChildRow(child, { id: 44, session_id: child, role: 'tool', tool_name: 'read_file', content: JSON.stringify({ output: 'x' }), timestamp: ts + 4, display_kind: null });
  ok('同一个子代理不会重复计数', card.childCount === 1, String(card.childCount));
  store.close();
}

/* ---------------- 7. 重启后重复回放不会串状态 ---------------- */
{
  console.log('— 历史回放 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(51, '第一轮'), {});
  store._ingestRow(asstMsg(52, [{ id: 'c8', name: 'terminal', args: { command: 'echo hi' } }], ts + 1), {});
  store._ingestRow(toolMsg(53, 'c8', 'terminal', { output: 'hi', exit_code: 0 }, ts + 2), {});
  store._ingestRow(asstMsg(54, null, ts + 3, 'done'), {});
  const s = store.sessions.get(sid);
  ok('回放后轮次结束', s.turns[0].status === 'done');
  // 同一条结果再喂一遍（重启补历史时会遇到）
  store._ingestRow(toolMsg(55, 'c8', 'terminal', { output: 'hi', exit_code: 0 }, ts + 4), {});
  ok('重复结果不改变状态', store.tasks.get('c8').status === 'success');
  ok('重复结果不追加日志', store.tasks.get('c8').logs.length === 1, String(store.tasks.get('c8').logs.length));
  store.close();
}

/* ---------------- 8. 最终回复里的图片挂到收工卡 ---------------- */
{
  console.log('— 回合图片 —');
  const fs = require('fs');
  const os = require('os');
  const store = mkStore();
  const s0 = sess(store);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-img-'));
  const file = 'shot.png';
  s0.cwd = dir;
  fs.writeFileSync(path.join(dir, file), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  store._ingestRow(userMsg(61, '看一下这张图'), {});
  store._ingestRow(asstMsg(62, null, ts + 2, `做完了\nMEDIA:${path.join(dir, file)}`), {});
  const turn = store.sessions.get(sid).turns[0];
  ok('回复里的 MEDIA 图片挂到轮次', (turn.images || []).length === 1, JSON.stringify(turn.images));
  ok('图片文件名正确', turn.images[0] && turn.images[0].name === 'shot.png');
  const im = store.imageOf(turn.id, 0);
  ok('按轮次 id 取到图片字节', !!im && im.buf.length === 16, im ? String(im.buf.length) : 'null');

  // 工具调用的入参里带图片（vision_analyze 的 image_url）也要挂到卡片上
  store._ingestRow(userMsg(63, '识别这张图'), {});
  store._ingestRow(asstMsg(64, [{ id: 'v1', name: 'vision_analyze', args: { image_url: path.join(dir, file), question: 'q' } }], ts + 3), {});
  const vt = store.tasks.get('v1');
  ok('image_url 入参挂到工具卡', (vt.images || []).length === 1, JSON.stringify(vt.images));
  const fim = store.imageOf('v1', 0);
  ok('工具卡图片可取', !!fim && fim.buf.length === 16);
  fs.rmSync(dir, { recursive: true, force: true });
  store.close();
}

/* ---------------- 9. 同一 tool_call_id 出现在两个会话（fork/续聊） ---------------- */
{
  console.log('— 跨会话同名工具调用 —');
  const store = mkStore();
  const A = 'local-test-session-a';
  const B = 'local-test-session-b';
  const u = (id, s, text, at) => ({ ...userMsg(id, text, at), session_id: s });
  const a = (id, s, calls, at) => ({ ...asstMsg(id, calls, at), session_id: s });
  const r = (id, s, callId, name, obj, at) => ({ ...toolMsg(id, callId, name, obj, at), session_id: s });
  store.session(A, { cwd: 'D:\\sanger-qc', title: 'Sanger 质控', startedAt: ts * 1000, lastActivityAt: ts * 1000 });
  store.session(B, { cwd: 'D:\\pathogen-auto-typing', title: 'ALV 分型', startedAt: (ts + 100) * 1000, lastActivityAt: (ts + 100) * 1000 });

  store._ingestRow(u(71, A, 'Sanger 质控', ts), {});
  store._ingestRow(a(72, A, [{ id: 'dup1', name: 'terminal', args: { command: 'echo sanger' } }], ts + 1), {});
  store._ingestRow(u(73, B, 'ALV 分型', ts + 100), {});
  store._ingestRow(a(74, B, [{ id: 'dup1', name: 'terminal', args: { command: 'echo alv' } }], ts + 101), {});

  const tA = store.tasks.get('dup1');
  const keyB = store.callKey('dup1', B);
  const tB = store.tasks.get(keyB);
  ok('两个会话各自建卡，不互相覆盖', !!tA && !!tB && tA !== tB, `${!!tA}/${!!tB}`);
  ok('A 卡归属 A 会话', tA && tA.sessionId === A && tA.turnId.startsWith(A + '#'));
  ok('B 卡归属 B 会话', tB && tB.sessionId === B && tB.turnId.startsWith(B + '#'));
  ok('A 卡保留 A 的命令', tA && tA.title.includes('echo sanger'), tA && tA.title);
  ok('B 卡保留 B 的命令', tB && tB.title.includes('echo alv'), tB && tB.title);

  store._ingestRow(r(75, B, 'dup1', 'terminal', { output: 'ALV done', exit_code: 0 }, ts + 105), {});
  ok('B 的结果只结算 B 卡', tB.status === 'success' && tB.outputText.includes('ALV done'), tB.status);
  ok('A 卡不被 B 的结果结算', tA.status === 'running', tA.status);

  store._ingestRow(r(76, A, 'dup1', 'terminal', { output: 'Sanger done', exit_code: 0 }, ts + 6), {});
  ok('A 的结果结算 A 卡', tA.status === 'success' && tA.outputText.includes('Sanger done'), tA.status);
  ok('B 卡输出没有被 A 覆盖', tB.outputText.includes('ALV done') && !tB.outputText.includes('Sanger done'));
  store.close();
}

/* ---------------- 10. Agent 工作内容 + 自我提升记录 ---------------- */
{
  console.log('— 工作内容与自我提升 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(81, '更新一下记忆', ts), {});

  // 工具型 assistant：content 为空，思考在 reasoning_content 里
  const a1 = asstMsg(82, [{ id: 'mem1', name: 'memory', args: { target: 'memory', operations: [{ action: 'add', content: '新记住的一条经验' }] } }], ts + 1);
  a1.reasoning_content = '先判断这条经验值不值得记住，再写入个人笔记。';
  store._ingestRow(a1, {});
  const turn = store.sessions.get(sid).turns[0];
  ok('assistant 的思考挂到轮次', (turn.notes || []).length === 1 && turn.notes[0].kind === 'think', JSON.stringify(turn.notes));
  ok('思考正文完整可见', turn.notes[0].text.includes('值不值得记住'));
  ok('会话 lastWork 指向最新思考', !!(store.sessions.get(sid).lastWork || {}).text);
  ok('记忆写入生成成长事件', store.growth.length === 1 && store.growth[0].kind === 'memory', JSON.stringify(store.growth.map((g) => g.title)));
  ok('成长事件带操作类型', store.growth[0].actionText === '新增' && store.growth[0].title.includes('个人笔记'));
  ok('成长统计同步', store.growthStats.events === 1 && store.growthStats.memory === 1);

  store._ingestRow(toolMsg(83, 'mem1', 'memory', { ok: true }, ts + 2), {});
  ok('工具结果让成长事件变成成功', store.growth[0].status === 'success', store.growth[0].status);

  // 可见文字型 assistant + 技能修改
  const a2 = asstMsg(84, [{ id: 'sk1', name: 'skill_manage', args: { operations: [{ action: 'patch', name: 'hermes-task-ops', new_string: '补充一条规则' }] } }], ts + 3, '我把这次经验补进技能里。');
  store._ingestRow(a2, {});
  const notes = store.sessions.get(sid).turns[0].notes;
  ok('可见文字优先于思考', notes.length === 2 && notes[1].kind === 'note' && notes[1].text.includes('补进技能'));
  ok('技能修改生成成长事件', store.growth.some((g) => g.kind === 'skill' && g.name === 'hermes-task-ops' && g.actionText === '修改'));
  ok('技能事件计入统计', store.growthStats.skill >= 1 && store.growthStats.skills >= 1);

  const slim = store.slimSession(store.sessions.get(sid));
  ok('对外轮次带 notes', Array.isArray(slim.turns[0].notes) && slim.turns[0].notes.length === 2);
  ok('对外轮次 notes 有长度上限', slim.turns[0].notes.every((n) => n.text.length <= 1201));
  const gs = store._growthSnapshot();
  ok('成长快照有事件和统计', gs.events.length === 2 && gs.stats.events === 2, `${gs.events.length}/${gs.stats.events}`);
  store.close();
}

/* ---------------- 11. 按技能 / 用户画像分类 + 多子代理 ---------------- */
{
  console.log('— 技能分类与子代理 —');
  const store = mkStore();
  sess(store);

  store._ingestRow(userMsg(91, '记住新的偏好并改技能', ts), {});
  store._ingestRow(asstMsg(92, [{ id: 'm1', name: 'memory', args: { target: 'user', operations: [{ action: 'patch', old_text: '旧偏好', new_string: '喜欢直接执行' }] } }], ts + 1), {});
  store._ingestRow(asstMsg(93, [{ id: 's1', name: 'skill_manage', args: { operations: [{ action: 'patch', name: 'hermes-task-ops', new_string: '规则 A' }] } }], ts + 2), {});
  store._ingestRow(asstMsg(94, [{ id: 's2', name: 'skill_manage', args: { operations: [{ action: 'patch', name: 'poultry-bioinfo-platform', new_string: '规则 B' }] } }], ts + 3), {});
  const gs = store._growthSnapshot();
  const sk = gs.skills.find((x) => x.name === 'hermes-task-ops');
  const sk2 = gs.skills.find((x) => x.name === 'poultry-bioinfo-platform');
  const up = gs.profiles.find((x) => x.name === '用户画像');
  ok('成长快照按技能聚合', !!sk && sk.events === 1 && !!sk2 && sk2.events === 1, JSON.stringify(gs.skills.map((x) => x.name)));
  ok('每个技能有 30 天轨迹', !!sk && sk.daily.length === 30 && sk.daily.reduce((a, b) => a + b, 0) === 1);
  ok('用户画像单独聚合', !!up && up.events === 1 && gs.stats.user === 1, JSON.stringify(up));
  ok('个人笔记也在画像分类里', gs.profiles.some((x) => x.name === '个人笔记'));

  // 子代理：模拟数据库里正在运行的子代理，并喂一条实时消息
  const parent = 'local-parent-sub';
  const child = 'local-child-sub';
  store.session(parent, { title: '生成鸡弯脚报告', startedAt: ts * 1000, lastActivityAt: Date.now() });
  store._childParent = new Map([[child, parent]]);
  store.db.recentSubagents = () => [{
    id: child, parent_session_id: parent, title: 'Subagent: CONTEXT: #1',
    display_name: null, started_at: Date.now() / 1000 - 20, ended_at: null,
    last_activity_at: Date.now() / 1000, model: 'deepseek-flash',
  }];
  store.db.firstUserMessage = () => ({ content: 'CONTEXT:\n报告路径\nTASK:\nReviewer A：核对参考文献 [10]-[15]\n\nOUTPUT CONTRACT: json' });
  store.db.recentMessagesOf = () => [{
    id: 1, session_id: child, role: 'assistant', content: '', reasoning_content: '正在核对 DOI 和摘要。',
    tool_calls: JSON.stringify([{ id: 'x1', type: 'function', function: { name: 'terminal', arguments: '{}' } }]),
    tool_name: null, tool_call_id: null, timestamp: Date.now() / 1000, display_kind: null,
  }];
  store._indexSubagents();
  let subs = store._subSnapshot();
  ok('快照带子代理', subs.length === 1 && subs[0].parentId === parent, JSON.stringify(subs));
  ok('子代理目标从 TASK 提取', subs[0].goal.includes('Reviewer A') && !subs[0].goal.includes('OUTPUT CONTRACT'), subs[0].goal);
  ok('子代理显示最近工作内容', subs[0].note.includes('核对 DOI'), subs[0].note);
  ok('子代理带最近工具', subs[0].tool === 'terminal', subs[0].tool);
  ok('全量快照带 subagents', Array.isArray(store.snapshot().subagents) && store.snapshot().subagents.length === 1);

  const live = {
    ...asstMsg(95, [{ id: 'x2', name: 'web_extract', args: { urls: ['https://example.org'] } }], ts + 5),
    session_id: child,
  };
  live.reasoning_content = '已打开 [12] 的全文，正在核对板条地板结论。';
  store._ingestRow(live, {});
  subs = store._subSnapshot();
  ok('子代理实时消息更新内容', subs[0].note.includes('板条地板') && subs[0].tool === 'web_extract', `${subs[0].note}|${subs[0].tool}`);
  ok('子代理长时间无消息标可能丢失', store._subStatus({ endedAt: 0, lastAt: Date.now() - 31 * 60000 }) === 'lost');
  ok('子代理收到结束标记标已完成', store._subStatus({ endedAt: Date.now(), lastAt: Date.now() }) === 'done');
  store.close();
}

/* ---------------- 10. 回合结束时收掉没有结果的运行中任务 ---------------- */
{
  console.log('— 回合结束状态对账 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(101, '做一件事'), {});
  store._ingestRow(asstMsg(102, [{ id: 'stale1', name: 'terminal', args: { command: 'echo stale' } }], ts + 1), {});
  const t = store.tasks.get('stale1');
  ok('任务先进入运行中', t.status === 'running', t.status);
  store._ingestRow(asstMsg(103, null, ts + 2, '已完成'), {});
  ok('最终回复收尾后任务不再运行', t.status !== 'running', t.status);
  ok('轮次已经结束', store.sessions.get(sid).turns[0].status === 'done');
  // 即使最后一条 assistant 里还留着 tool_calls，只要回合已结束，左栏也不能继续亮
  store.sessions.get(sid)._lastMsg = { role: 'assistant', hasCalls: true, at: ts + 2 };
  store._updateBusy();
  ok('回合结束且没有运行任务时会话转空闲', store.sessions.get(sid).live === 'idle', store.sessions.get(sid).live);
  store.close();

  const store2 = mkStore();
  sess(store2);
  store2._ingestRow(userMsg(111, '第一轮'), {});
  store2._ingestRow(asstMsg(112, [{ id: 'stale2', name: 'terminal', args: { command: 'echo stale2' } }], ts + 3), {});
  const t2 = store2.tasks.get('stale2');
  store2._ingestRow(userMsg(113, '第二轮'), {});
  ok('新一轮开始时上一轮任务不再运行', t2.status !== 'running', t2.status);
  store2.close();
}

/* ---------------- 11. 最终交付文件：路径识别、去重、打开白名单 ---------------- */
{
  console.log('— 最终交付文件 —');
  const fs = require('fs');
  const os = require('os');
  const store = mkStore();
  const s0 = sess(store);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-deliver-'));
  const sub = path.join(dir, '交付');
  fs.mkdirSync(sub);
  const pdf = path.join(sub, '主报告 2026.pdf');
  const extra = path.join(sub, '附表.docx');
  const plain = path.join(sub, '另附 说明.txt');
  const folder = path.join(dir, '发布目录');
  fs.mkdirSync(folder);
  fs.writeFileSync(pdf, 'pdf');
  fs.writeFileSync(extra, 'docx');
  fs.writeFileSync(plain, 'txt');
  s0.cwd = dir;
  store._ingestRow(userMsg(81, '把报告交给我'), {});
  store._ingestRow(asstMsg(82, null, ts + 2, `已完成。\n\`${pdf}\`\n\`附表.docx\`\nMEDIA:${folder}\n另附 ${plain} 。\n\`不存在.pdf\``), {});
  const turn = store.sessions.get(sid).turns[0];
  const dels = turn.deliverables || [];
  const names = dels.map((d) => d.name);
  ok('最终回复里的绝对路径文件进入交付清单', names.includes('主报告 2026.pdf'), JSON.stringify(names));
  ok('同目录的相对文件名按已找到的交付目录解析', names.includes('附表.docx'), JSON.stringify(names));
  ok('MEDIA 标记的目录识别为目录', dels.some((d) => d.kind === 'dir' && d.path === folder), JSON.stringify(dels));
  ok('正文里的带空格绝对路径也能识别', names.includes('另附 说明.txt'), JSON.stringify(names));
  ok('不存在的路径不进入交付清单', !names.includes('不存在.pdf'), JSON.stringify(names));
  ok('同一个文件不会重复挂两次', dels.filter((d) => d.name === '主报告 2026.pdf').length === 1);
  ok('打开白名单只放行最终交付文件本身', store.isDeliverablePath(pdf) && store.isDeliverablePath(folder) && !store.isDeliverablePath(path.join(dir, '范围外.txt')));
  fs.rmSync(dir, { recursive: true, force: true });
  store.close();
}

/* ---------------- 12. 最近对话框：排除内部自检、只留最近 N 个 ---------------- */
{
  console.log('— 最近对话框 —');
  const fake = { sql: '', params: [], _all(sql, ...params) { this.sql = sql; this.params = params; return []; } };
  HermesDB.prototype.recentDialogs.call(fake, 10);
  ok('查询排除 oneshot 内部自检会话', /NOT IN \('subagent', 'oneshot'\)/.test(fake.sql), fake.sql);
  ok('查询只取有消息的真实会话', /message_count,0\) > 0/.test(fake.sql));
  ok('查询不再按时间窗口过滤', !/last_activity_at.*>=/.test(fake.sql));
  ok('查询按最近活跃排序并限制 10 条', /ORDER BY[\s\S]*DESC[\s\S]*LIMIT \?/.test(fake.sql) && fake.params[0] === 10);

  // 会话被清掉时，旧卡片也要一起清掉，不能留在“全部”视图里
  const s = mkStore();
  sess(s);
  s.db.recentDialogs = () => [];
  s._syncSessions();
  ok('不再占榜的旧会话会被移除', s.sessions.size === 0, `sessions=${s.sessions.size}`);
  s.close();
}

/* ---------------- 13. 后台进程不把会话锁在“运行中” ---------------- */
{
  console.log('— 后台进程与忙碌状态 —');
  const store = mkStore();
  sess(store);
  store._ingestRow(userMsg(201, '启动后台服务'), {});
  store._ingestRow(asstMsg(202, [{ id: 'bg1', name: 'terminal', args: { command: 'node server/index.js', run_in_background: true } }]), {});
  store._ingestRow(toolMsg(203, 'bg1', 'terminal', { output: 'Background process started', session_id: 'proc_bg1', pid: 123, exit_code: 0, error: 'None' }, ts + 2), {});
  // 后台进程还活着：Hermes 的进程检查点里有它，回合结束时不会被误收尾
  store.db.processCheckpoints = () => [{ session_id: 'proc_bg1', pid: 123 }];
  store._ingestRow(asstMsg(204, null, ts + 3, '已经启动'), {});
  const st = store.sessions.get(sid);
  const bg = store.tasks.get('bg1');
  st.lastActivityAt = Date.now() - 3600000;
  store._updateBusy();
  ok('后台进程仍在运行时会话也能转空闲', bg.status === 'running' && st.live === 'idle', `${bg.status}/${st.live}/${st.status}`);
  bg.startedAt = Date.now() - 3 * 3600 * 1000;
  store.cfg.backgroundMaxMs = 7200000;
  st.live = 'busy';
  store._sweepAt = 0;
  store._sweep();
  ok('超龄后台任务即使会话亮着也会被收尾', bg.status === 'cancelled', bg.status);
  store.close();
}

/* ---------------- 14. 并发写入漏掉的最终回复按会话补回 ---------------- */
{
  console.log('— 兜底补回漏掉的最终回复 —');
  const fs = require('fs');
  const os = require('os');
  const store = mkStore();
  const s = sess(store);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tail-'));
  const outDir = path.join(dir, '输出目录');
  fs.mkdirSync(outDir);
  s.cwd = dir;
  store.db.ok = true;
  store._ingestRow(userMsg(301, '跑完给结果'), {});
  store._ingestRow(asstMsg(302, [{ id: 'tail1', name: 'terminal', args: { command: 'echo done' } }], ts + 1), {});
  store._ingestRow(toolMsg(303, 'tail1', 'terminal', { output: 'done', exit_code: 0 }, ts + 2), {});
  const turn = s.turns[0];
  ok('漏掉最终回复时轮次仍是运行中', turn.status === 'running' && !turn.answer, `${turn.status}/${turn.answer}`);
  // 模拟按全局 id 游标漏掉、但按会话能查到（id 比 _lastMsg.id 新）的最终回复
  store.db.messagesForSessionAfter = () => [asstMsg(304, null, ts + 5, `完成，输出目录在这里\nMEDIA:${outDir}`)];
  store._reconcileTails();
  ok('按会话补回漏掉的最终回复并结束轮次', turn.status === 'done' && String(turn.answer || '').includes('完成'), `${turn.status}/${turn.answer}`);
  ok('补回的最终回复同时带出交付目录', (turn.deliverables || []).some((d) => d.kind === 'dir' && d.path === outDir), JSON.stringify(turn.deliverables));
  fs.rmSync(dir, { recursive: true, force: true });
  store.close();
}

/* ---------------- 15. 全部对话：不受最近 10 个限制，历史对话按需打开 ---------------- */
{
  console.log('— 全部对话与历史对话按需加载 —');
  const store = mkStore();
  const cur = sess(store);
  store.db.ok = true;
  const oldSid = 'local-old-dialog';
  const catalogRows = [];
  for (let i = 0; i < 12; i++) {
    const id = i === 11 ? oldSid : `local-row-${i}`;
    catalogRows.push({
      id, source: 'local', title: i === 11 ? '旧对话' : `对话 ${i}`, display_name: '',
      cwd: 'D:\\demo', model: 'demo', started_at: ts - 2000 + i, ended_at: ts - 1000 + i,
      last_activity_at: ts - 1000 + i, message_count: i === 11 ? 18 : 6, tool_call_count: 1,
      archived: 0, hidden: 0,
    });
  }
  catalogRows.unshift({
    id: sid, source: 'local', title: '测试会话', display_name: '', cwd: 'D:\\demo', model: 'demo',
    started_at: ts, ended_at: ts + 20, last_activity_at: ts + 20, message_count: 4, tool_call_count: 0,
    archived: 0, hidden: 0,
  });
  let askedLimit = 0;
  store.db.recentDialogs = (limit = 10) => {
    if (limit >= 200) askedLimit = limit;
    return catalogRows;
  };
  store.db.recentUserContents = (id) => (id === oldSid
    ? [{ content: '把旧对话里的图表重新排一下', display_kind: null }]
    : []);
  store.refreshDialogCatalog(true);
  const cat = store.dialogCatalog();
  ok('全部对话目录不再只查最近 10 个', askedLimit >= 200 && cat.length === catalogRows.length, `limit=${askedLimit}/n=${cat.length}`);
  ok('目录里带上历史对话的提问预览', cat.some((d) => d.id === oldSid && String(d.prompt).includes('旧对话')), JSON.stringify(cat.find((d) => d.id === oldSid)));

  // 按需加载一条不在最近 10 个里的历史对话
  store.db.dialogRow = (id) => (id === oldSid ? catalogRows.find((r) => r.id === oldSid) : null);
  const oldMsgs = [
    { ...userMsg(701, '把旧对话里的图表重新排一下'), session_id: oldSid },
    { ...asstMsg(702, [{ id: 'old-call', name: 'terminal', args: { command: 'echo old' } }], ts + 1), session_id: oldSid },
    { ...toolMsg(703, 'old-call', 'terminal', { output: 'old done', exit_code: 0 }, ts + 5), session_id: oldSid },
    { ...asstMsg(704, null, ts + 6, '旧对话处理完了'), session_id: oldSid },
  ];
  store.db.recentMessagesOf = (id) => (id === oldSid ? oldMsgs.slice() : []);
  store.db.processCheckpoints = () => [];
  const activeBefore = cur.id;
  store.activeSessionId = activeBefore;
  const beforeN = store.sessions.size;
  const activeEvents = [];
  const onDelta = (d) => { if (d && d.type === 'active') activeEvents.push(d); };
  store.on('delta', onDelta);
  const got = store.ensureDialog(oldSid);
  store.off('delta', onDelta);
  const os = store.sessions.get(oldSid);
  ok('历史对话按需加载成功', !!got && !!os && os.loadedOnDemand === true && store.sessions.size === beforeN + 1);
  ok('历史对话加载出轮次、任务和结果', !!os && os.turns.length === 1 && os.turns[0].status === 'done'
    && store.tasksOf(oldSid).length === 1 && String(os.turns[0].answer || '').includes('旧对话处理完了'),
    os ? `${os.turns.length}/${store.tasksOf(oldSid).length}/${os.turns[0] && os.turns[0].status}` : 'null');
  ok('按需加载历史对话不会抢走当前对话', store.activeSessionId === activeBefore, `${activeBefore} -> ${store.activeSessionId}`);
  ok('按需加载历史对话不会发出抢焦点的 active 事件', activeEvents.length === 0, JSON.stringify(activeEvents.map((e) => e.sessionId)));
  ok('没有任务的旧对话按结束处理而不是一直运行中', !!os && os.live === 'idle' && os.status === 'ended', os ? `${os.live}/${os.status}` : 'null');
  ok('按需打开的历史对话不写入重启存档', !store._snapshotForSave().sessions.some((x) => x.id === oldSid));

  // 最近 10 个列表刷新时，用户正打开的历史对话要保留；过期后才回收
  store.db.recentDialogs = () => catalogRows.filter((r) => r.id !== oldSid);
  store._syncSessions();
  ok('按需打开的历史对话不会被最近 10 个列表立刻挤掉', store.sessions.has(oldSid));
  os.keepUntil = Date.now() - 1;
  store._syncSessions();
  ok('历史对话保留时间到期后会回收', !store.sessions.has(oldSid));

  // 手机端状态：对话列表带全部对话；指定历史对话会按需加载并给出详情
  store.db.recentDialogs = (limit = 10) => (limit >= 200 ? catalogRows : catalogRows.filter((r) => r.id !== oldSid));
  store.db.dialogRow = (id) => (id === oldSid ? catalogRows.find((r) => r.id === oldSid) : null);
  store.refreshDialogCatalog(true);
  const { buildState } = require('../server/mobile');
  const st = buildState({ store, version: 'test', sysmon: null }, oldSid);
  ok('手机端状态携带全部对话目录', Array.isArray(st.dialogs) && st.dialogs.length === catalogRows.length, `dialogs=${st.dialogs && st.dialogs.length}`);
  ok('指定历史对话时详情切换到该对话', !!st.detail && st.detail.id === oldSid && st.detail.turns.length === 1, JSON.stringify(st.detail && { id: st.detail.id, turns: st.detail.turns.length }));
  ok('手机端当前对话仍是原来正在用的对话', st.activeSessionId === cur.id, `${st.activeSessionId}/${cur.id}`);
  store.close();
}

/* ---------------- 16. 左侧栏：项目与全部对话、分支归属 ---------------- */
{
  console.log('— 左侧栏项目与分支归类 —');
  const store = mkStore();
  store.db.ok = true;
  const mk = (id, title, cwd, extra = {}) => ({
    id, source: 'local', title, display_name: '', cwd, model: 'demo',
    started_at: ts - 600 + (extra.n || 0), ended_at: ts - 200 + (extra.n || 0),
    last_activity_at: ts - 200 + (extra.n || 0), message_count: 4, tool_call_count: 0,
    archived: 0, hidden: 0, pinned: 0, parent_session_id: null, model_config: null, project_id: null,
    ...extra,
  });
  const rows = [
    mk('a1', '项目甲的对话一', 'D:\\work\\alpha', { n: 1 }),
    mk('a2', '项目甲的对话二', 'D:\\work\\alpha\\sub', { n: 2 }),
    mk('a1-b', '项目甲的分支', 'D:\\work\\alpha', { n: 3, model_config: JSON.stringify({ _branched_from: 'a1' }) }),
    mk('u1', '未归项目对话', 'E:\\misc\\loose', { n: 4 }),
  ];
  store.db.recentDialogs = () => rows;
  store.db.dialogRow = (id) => rows.find((r) => r.id === id) || null;
  store.db.recentUserContents = () => [];
  store.db.projectRows = () => ({
    projects: [
      { id: 'p_alpha', name: '阿尔法项目', slug: 'alpha', primary_path: 'D:\\work\\alpha', archived: 0 },
      { id: 'p_empty', name: '空项目', slug: 'empty', primary_path: 'D:\\work\\empty', archived: 0 },
      { id: 'p_gone', name: '归档项目', slug: 'gone', primary_path: 'D:\\work\\alpha', archived: 1 },
    ],
    folders: [
      { project_id: 'p_alpha', path: 'D:\\work\\alpha', label: '主目录', is_primary: 1 },
      { project_id: 'p_empty', path: 'D:\\work\\empty', label: '主目录', is_primary: 1 },
    ],
  });
  store.refreshDialogCatalog(true);
  const sd = store.sidebarData();
  const a1 = sd.dialogs.find((d) => d.id === 'a1');
  const a2 = sd.dialogs.find((d) => d.id === 'a2');
  const ab = sd.dialogs.find((d) => d.id === 'a1-b');
  const u1 = sd.dialogs.find((d) => d.id === 'u1');
  ok('侧边栏目录包含全部对话', sd.dialogs.length === 4, `n=${sd.dialogs.length}`);
  ok('项目名取自 Hermes 项目表并按目录归属（含子目录）', sd.projects.some((p) => p.id === 'p_alpha' && p.name === '阿尔法项目' && p.count === 3), JSON.stringify(sd.projects.find((p) => p.id === 'p_alpha')));
  ok('主目录与子目录的对话都归到同一项目', a1 && a2 && ab && a1.projectId === 'p_alpha' && a2.projectId === 'p_alpha' && ab.projectId === 'p_alpha');
  ok('没有项目的目录按目录名单独成组', !!u1 && String(u1.projectId).startsWith('cwd:') && sd.projects.some((p) => p.id === u1.projectId && p.name === 'loose'), u1 && u1.projectId);
  ok('空项目也列出，归档项目不列', sd.projects.some((p) => p.id === 'p_empty' && p.count === 0) && !sd.projects.some((p) => p.id === 'p_gone'));
  ok('model_config 的 _branched_from 识别为分支', !!ab && ab.branchedFrom === 'a1', ab && ab.branchedFrom);
  store.close();
}

console.log(fail ? `\n✘ 模型自检未通过（${fail} 项失败 / ${pass} 项通过）` : `\n✔ 模型自检全部通过（${pass} 项）`);
process.exit(fail ? 1 : 0);
