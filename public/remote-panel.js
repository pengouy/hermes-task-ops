'use strict';
/* Hermes助手 · 电脑端远程控制授权面板（本机页面，仅调用 127.0.0.1 看板接口） */
(function () {
  var hud = document.querySelector('.hud-right');
  if (!hud) return;

  var pill = document.createElement('button');
  pill.type = 'button';
  pill.id = 'remote-pill';
  pill.className = 'remote-pill';
  pill.title = '远程控制';
  pill.innerHTML = '<i class="remote-dot"></i><span id="remote-pill-text">远程控制</span>';
  hud.insertBefore(pill, hud.firstChild);

  var pop = document.createElement('div');
  pop.className = 'remote-pop hidden';
  pop.innerHTML =
    '<div class="remote-pop-head">远程控制</div>' +
    '<div class="remote-pop-row"><span>状态</span><b id="rp-state">空闲</b></div>' +
    '<div class="remote-pop-row"><span>设备</span><b id="rp-device">—</b></div>' +
    '<div class="remote-pop-row"><span>画面</span><b id="rp-stats">—</b></div>' +
    '<div class="remote-pop-btns">' +
      '<button type="button" class="btn ghost" id="rp-auto">允许新连接：关</button>' +
      '<button type="button" class="btn ghost" id="rp-stop" hidden>断开远程控制</button>' +
    '</div>';
  document.body.appendChild(pop);

  var modal = document.createElement('div');
  modal.className = 'remote-modal hidden';
  modal.innerHTML =
    '<div class="remote-dialog" role="dialog" aria-modal="true">' +
      '<div class="remote-dialog-title">远程控制请求</div>' +
      '<div class="remote-dialog-device" id="rm-device">—</div>' +
      '<div class="remote-dialog-ip" id="rm-ip"></div>' +
      '<div class="remote-dialog-count" id="rm-count"></div>' +
      '<div class="remote-dialog-btns">' +
        '<button type="button" class="btn remote-allow" id="rm-allow">允许远程控制</button>' +
        '<button type="button" class="btn ghost" id="rm-deny">拒绝</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(modal);

  var last = null;
  var busy = false;
  var lastPendingId = '';

  function api(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hermes-local': '1' },
      body: JSON.stringify(body || {}),
    }).then(function (r) { return r.json(); });
  }

  function fmtClock(t) {
    if (!t) return '—';
    var d = new Date(t);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function render(st) {
    if (!st || !st.ok) return;
    last = st;
    var pillText = document.getElementById('remote-pill-text');
    pill.classList.toggle('active', st.state === 'active');
    pill.classList.toggle('pending', st.state === 'pending');
    pill.classList.toggle('auto', !!st.autoAllow);
    if (st.state === 'active') pillText.textContent = '远程控制中';
    else if (st.state === 'pending') pillText.textContent = '远程控制 · 待确认';
    else pillText.textContent = st.autoAllow ? '远程控制 · 自动允许' : '远程控制';

    var stateTxt = st.state === 'active' ? '远程控制进行中' : (st.state === 'pending' ? '等待电脑端确认' : '空闲');
    document.getElementById('rp-state').textContent = stateTxt;
    document.getElementById('rp-device').textContent = st.session
      ? (st.session.device || '手机端') + (st.session.ip ? ' · ' + st.session.ip : '')
      : (st.pending ? (st.pending.device || '手机端') + (st.pending.ip ? ' · ' + st.pending.ip : '') : '—');
    document.getElementById('rp-stats').textContent = st.session
      ? ('连接 ' + fmtClock(st.session.since) + ' · 画面 ' + (st.session.frames || 0) + ' 帧 · 操作 ' + (st.session.inputs || 0) + ' 次')
      : '—';
    document.getElementById('rp-auto').textContent = '允许新连接：' + (st.autoAllow ? '开' : '关');
    document.getElementById('rp-stop').hidden = st.state !== 'active';

    if (st.state === 'pending' && st.pending) {
      lastPendingId = st.pending.id;
      document.getElementById('rm-device').textContent = st.pending.device || '手机端';
      document.getElementById('rm-ip').textContent = st.pending.ip || '';
      var left = Math.max(0, Math.ceil((st.pending.msLeft || 0) / 1000));
      document.getElementById('rm-count').textContent = left + ' 秒后自动拒绝';
      modal.classList.remove('hidden');
    } else {
      lastPendingId = '';
      modal.classList.add('hidden');
    }
  }

  function poll() {
    fetch('/api/remote/status', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(render)
      .catch(function () { /* noop */ });
  }

  pill.addEventListener('click', function (e) {
    e.stopPropagation();
    pop.classList.toggle('hidden');
    var r = pill.getBoundingClientRect();
    pop.style.top = (r.bottom + 8) + 'px';
    pop.style.right = Math.max(10, window.innerWidth - r.right) + 'px';
  });
  document.addEventListener('click', function (e) {
    if (!pop.contains(e.target) && e.target !== pill) pop.classList.add('hidden');
  });

  document.getElementById('rp-auto').addEventListener('click', function () {
    if (busy || !last) return;
    busy = true;
    api('/api/remote/policy', { autoAllow: !last.autoAllow }).then(function (st) { render(st); }).catch(function () { }).then(function () { busy = false; });
  });
  document.getElementById('rp-stop').addEventListener('click', function () {
    if (busy) return;
    busy = true;
    api('/api/remote/stop', {}).then(function (st) { render(st); }).catch(function () { }).then(function () { busy = false; });
  });
  document.getElementById('rm-allow').addEventListener('click', function () {
    if (busy || !lastPendingId) return;
    busy = true;
    api('/api/remote/approve', { id: lastPendingId }).then(function (st) { render(st); }).catch(function () { }).then(function () { busy = false; });
  });
  document.getElementById('rm-deny').addEventListener('click', function () {
    if (busy || !lastPendingId) return;
    busy = true;
    api('/api/remote/deny', { id: lastPendingId }).then(function (st) { render(st); }).catch(function () { }).then(function () { busy = false; });
  });

  poll();
  setInterval(poll, 1200 + Math.floor(Math.random() * 300));
})();
