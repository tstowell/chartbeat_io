/* chartbeat screen page. Plain ES2017, no framework, no outside scripts. Text goes in only through textContent. */
(function () {
  'use strict';
  var CFG = window.CHARTBEAT_CONFIG || {};
  var API = CFG.api;             // e.g. https://api.example.com/v1
  var WS = CFG.ws;               // e.g. wss://ws.example.com
  var TOKEN_KEY = 'chartbeat.token';
  var ISSUED_KEY = 'chartbeat.tokenIssuedAt';
  var RANK = { info: 0, immediate: 1, warning: 2, critical: 3 };

  function $(id) { return document.getElementById(id); }
  function show(id, on) { $(id).classList[on ? 'remove' : 'add']('hidden'); }
  function now() { return Date.now(); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function setText(id, t) { $(id).textContent = t == null ? '' : String(t); }

  function size() {
    var dpr = window.devicePixelRatio || 1;
    return {
      width: Math.max(320, Math.min(7680, Math.round(window.innerWidth * dpr))),
      height: Math.max(240, Math.min(4320, Math.round(window.innerHeight * dpr))),
      browser: (navigator.userAgent || 'unknown').slice(0, 200)
    };
  }

  // ---------- HTTP ----------

  function Unpaired() { this.unpaired = true; }

  async function call(method, path, body, auth) {
    var headers = { 'content-type': 'application/json' };
    var token = localStorage.getItem(TOKEN_KEY);
    if (auth) {
      if (!token) throw new Unpaired();
      headers.authorization = 'Bearer ' + token;
    }
    var res = await fetch(API + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (auth && (res.status === 401 || res.status === 403)) throw new Unpaired();
    if (!res.ok) { var err = new Error((data && data.error) || ('HTTP ' + res.status)); err.status = res.status; err.data = data; err.retryAfter = Number(res.headers.get('retry-after')) || 0; throw err; }
    return data;
  }

  // ---------- pairing ----------

  var pairingRun = 0;

  function forgetToken() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ISSUED_KEY);
  }

  async function startPairing() {
    var run = ++pairingRun;
    stopSocket();
    stopCarousel();
    endTakeover(true);
    queue = [];
    show('pairing', true);
    while (run === pairingRun) {
      var start;
      try {
        start = await call('POST', '/pair/start', size(), false);
      } catch (e) {
        setText('pairCode', '----');
        setText('pairNumber', '--');
        setText('pairTell', '');
        setText('pairRun', '');
        setText('pairNote', e.status !== 429 ? 'Can’t reach chartbeat. Trying again in a minute.'
          : e.message === 'too_many_waiting' ? 'Too many screens waiting to pair. Trying again in a minute.'
          : 'Too many pairing tries from this network. Trying again in a minute.');
        await sleep(60000);
        continue;
      }
      var code = start.userCode, number = start.number, interval = (start.interval || 5) * 1000;
      var ends = now() + start.expiresIn * 1000, total = start.expiresIn * 1000;
      setText('pairCode', code);
      setText('pairNumber', number);
      setText('pairTell', 'Tell Claude: pair screen ' + code.replace('-', ' ') + ', number ' + number);
      setText('pairRun', 'or run: chartbeat pair approve ' + code + ' ' + number + ' --name NAME');
      setText('pairNote', '');
      while (run === pairingRun && now() < ends) {
        $('pairFill').style.width = Math.max(0, (ends - now()) / total * 100) + '%';
        await sleep(interval);
        if (run !== pairingRun) return;
        try {
          var got = await call('POST', '/pair/poll', { userCode: code, deviceCode: start.deviceCode }, false);
          localStorage.setItem(TOKEN_KEY, got.screenToken);
          localStorage.setItem(ISSUED_KEY, String(now()));
          pairingRun++;
          show('pairing', false);
          message('Paired as ' + (got.title || got.name), 'room ' + got.room, 10000);
          await sleep(10000);
          begin();
          return;
        } catch (e) {
          var why = e.message;
          if (why === 'slow_down') interval += 5000;
          else if (why === 'authorization_pending') continue;
          else if (why === 'expired_token' || why === 'access_denied') break; // ended or wrong numbers: start over
          else await sleep(5000);
        }
      }
    }
  }

  // ---------- messages ----------

  var messageTimer = null;
  function message(text, sub, ms) {
    setText('messageText', text);
    setText('messageSub', sub || '');
    show('message', true);
    clearTimeout(messageTimer);
    messageTimer = setTimeout(function () { show('message', false); }, ms || 10000);
  }

  var identifyTimer = null;
  function identify() {
    setText('identifyName', state ? (state.title || state.name) : '');
    setText('identifyRoom', state ? (state.name + ' · room ' + (state.roomTitle || state.room)) : '');
    show('identify', true);
    clearTimeout(identifyTimer);
    identifyTimer = setTimeout(function () { show('identify', false); }, 10000);
  }

  // ---------- state ----------

  var state = null;
  var images = {}; // "name@version" -> loaded <img> src kept in memory
  var fetching = null;

  async function refresh() {
    if (fetching) return fetching;
    fetching = (async function () {
      try {
        var s = await call('GET', '/screen/state', null, true);
        state = s;
        clockSkew = s.serverTime ? s.serverTime - now() : 0;
        applyState(s);
        maybeRotate(s);
      } catch (e) {
        if (e && e.unpaired) { forgetToken(); startPairing(); }
      } finally { fetching = null; }
    })();
    return fetching;
  }

  var clockSkew = 0;
  function serverNow() { return now() + clockSkew; }

  function applyState(s) {
    // keep only images still in the rotation
    var keep = {};
    (s.dashboard || []).forEach(function (d) { keep[d.name + '@' + d.version] = true; });
    Object.keys(images).forEach(function (k) { if (!keep[k]) delete images[k]; });
    setText('emptyRoom', 'room ' + (s.roomTitle || s.room));
    ensureCarousel();
    // a push still showing or waiting in this room
    if (s.activePush) offerPush(s.activePush, true);
    (s.waiting || []).forEach(function (p) { offerPush(p, false); });
  }

  function load(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.referrerPolicy = 'no-referrer';
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('image failed')); };
      img.src = src;
    });
  }

  async function imageFor(item) {
    var key = item.name + '@' + item.version;
    if (images[key]) {
      // A cached picture loads from memory. If the browser dropped it and its 15-minute address has run out,
      // this fails and the fresh address from the latest state is used instead.
      try { await load(images[key]); return images[key]; } catch (e) { delete images[key]; }
    }
    if (!item.url) return null;
    try {
      var img = await load(item.url);
      images[key] = img.src;
      return img.src;
    } catch (e) {
      refresh(); // the presigned address may have run out
      return null;
    }
  }

  // ---------- carousel ----------

  var carouselTimer = null, carouselIndex = -1, front = 'slideA', running = false;

  function stopCarousel() { running = false; clearTimeout(carouselTimer); carouselTimer = null; }
  function ensureCarousel() { if (!running) { running = true; nextSlide(); } }

  async function nextSlide() {
    clearTimeout(carouselTimer);
    if (!running || !state) return;
    var items = state.dashboard || [];
    if (!items.length) {
      show('empty', true); $('slideA').classList.remove('on'); $('slideB').classList.remove('on'); show('stale', false);
      carouselTimer = setTimeout(nextSlide, 5000);
      return;
    }
    show('empty', false);
    carouselIndex = (carouselIndex + 1) % items.length;
    var item = items[carouselIndex];
    var src = await imageFor(item);
    if (src && !takeover) {
      var back = front === 'slideA' ? 'slideB' : 'slideA';
      $(back).src = src;
      $(back).classList.add('on');
      $(front).classList.remove('on');
      front = back;
      // staleAt is server time; serverNow() corrects for this device's clock.
      show('stale', item.staleAt != null && item.staleAt <= serverNow());
      // preload the next one
      var next = items[(carouselIndex + 1) % items.length];
      if (next && next !== item) imageFor(next);
    }
    var secs = Math.max(5, Number(state.rotateSeconds) || 30);
    carouselTimer = setTimeout(nextSlide, secs * 1000);
  }

  // ---------- takeover (order on screen) ----------

  var takeover = null; // {id, priority, endsAt, timer}
  var queue = [];      // waiting push events
  var ended = {};      // ids already shown or dismissed

  function rank(p) { return RANK[p] || 0; }

  function offerPush(ev, alreadyShowing) {
    if (!ev || !ev.id || ended[ev.id]) return;
    if (takeover && takeover.id === ev.id) return;
    for (var i = 0; i < queue.length; i++) if (queue[i].id === ev.id) return;
    if (!takeover) { startTakeover(ev); return; }
    if (!alreadyShowing && ev.priority !== 'info' && rank(ev.priority) >= rank(takeover.priority)) {
      ended[takeover.id] = true; // a replaced push ends
      endTakeover(true);
      startTakeover(ev);
      return;
    }
    queue.push(ev);
  }

  async function startTakeover(ev) {
    var mine = { id: ev.id, priority: ev.priority, timer: null };
    takeover = mine;
    var src = null;
    try { if (ev.url) src = (await load(ev.url)).src; } catch (e) { src = null; }
    if (takeover !== mine) return;
    if (!src) { ended[ev.id] = true; endTakeover(false); return; }
    var secs = Math.max(1, Math.min(300, Number(ev.seconds) || 60));
    $('pushImg').src = src;
    setText('pushTitle', ev.title || '');
    var t = $('takeover');
    t.className = ev.priority === 'warning' || ev.priority === 'critical' ? ev.priority : '';
    var fill = $('pushFill');
    fill.style.transition = 'none';
    fill.style.width = '100%';
    void fill.offsetWidth;
    fill.style.transition = 'width ' + secs + 's linear';
    fill.style.width = '0%';
    mine.timer = setTimeout(function () { if (takeover === mine) { ended[mine.id] = true; endTakeover(false); } }, secs * 1000);
  }

  function endTakeover(quiet) {
    if (takeover && takeover.timer) clearTimeout(takeover.timer);
    takeover = null;
    $('pushImg').removeAttribute('src'); // the pushed image never joins the rotation
    $('takeover').className = 'hidden';
    if (quiet) return;
    // next waiting: highest priority first, then oldest; drop any past its expiresIn
    var t = serverNow();
    queue = queue.filter(function (p) { return !ended[p.id] && !(p.dropAt && p.dropAt < t); });
    queue.sort(function (a, b) { return rank(b.priority) - rank(a.priority) || (a.sentAt || 0) - (b.sentAt || 0); });
    var next = queue.shift();
    if (next) startTakeover(next);
  }

  function dismiss(id) {
    ended[id] = true;
    queue = queue.filter(function (p) { return p.id !== id; });
    if (takeover && takeover.id === id) endTakeover(false);
  }

  // ---------- WebSocket ----------

  var sock = null, pingTimer = null, recycleTimer = null, backoff = 1000, wantSocket = false;

  function setDot(ok) { $('dot').className = ok ? 'ok' : ''; }

  function stopSocket() {
    wantSocket = false;
    clearInterval(pingTimer); clearTimeout(recycleTimer);
    if (sock) { try { sock.onclose = null; sock.close(); } catch (e) { /* closed */ } }
    sock = null;
    setDot(false);
  }

  async function connect() {
    wantSocket = true;
    var ticket;
    try {
      ticket = await call('POST', '/screen/ws-ticket', size(), true);
    } catch (e) {
      if (e && e.unpaired) { forgetToken(); startPairing(); return; }
      return reconnectLater();
    }
    var ws = new WebSocket(WS + '/?ticket=' + encodeURIComponent(ticket.ticket));
    sock = ws;
    ws.onopen = function () {
      backoff = 1000;
      setDot(true);
      refresh();
      clearInterval(pingTimer);
      pingTimer = setInterval(function () { try { ws.send(JSON.stringify({ action: 'ping' })); } catch (e) { /* closing */ } }, 5 * 60 * 1000);
      clearTimeout(recycleTimer);
      // API Gateway ends a connection at 2 hours; reconnect a little before.
      recycleTimer = setTimeout(function () { if (sock === ws) { ws.onclose = null; ws.close(); sock = null; connect(); } }, (110 * 60 - Math.random() * 120) * 1000);
    };
    ws.onmessage = function (m) {
      var ev;
      try { ev = JSON.parse(m.data); } catch (e) { return; }
      handle(ev);
    };
    ws.onclose = function () {
      if (sock !== ws) return;
      sock = null;
      setDot(false);
      clearInterval(pingTimer);
      reconnectLater();
    };
  }

  function reconnectLater() {
    if (!wantSocket) return;
    var wait = Math.min(60000, backoff) * (0.5 + Math.random() * 0.5);
    backoff = Math.min(60000, backoff * 2);
    setTimeout(function () { if (wantSocket && !sock) connect(); }, wait);
  }

  var refreshTimer = null;
  function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 300); }

  function handle(ev) {
    switch (ev.type) {
      case 'push': offerPush(ev, false); break;
      case 'dismiss': dismiss(ev.id); break;
      case 'dashboard': refreshSoon(); break; // new version swaps in on that item's next turn
      case 'room': carouselIndex = -1; refresh().then(function () { nextSlide(); }); break;
      case 'unpaired': forgetToken(); startPairing(); break;
      case 'command':
        if (ev.action === 'next') nextSlide();
        else if (ev.action === 'reload') location.reload();
        else if (ev.action === 'identify') identify();
        break;
      default: break;
    }
  }

  // ---------- optional token rotation ----------

  async function maybeRotate(s) {
    if (!s.rotateAfterDays) return;
    var issued = Number(localStorage.getItem(ISSUED_KEY)) || 0;
    if (issued && now() - issued < s.rotateAfterDays * 86400000) return;
    try {
      var r = await call('POST', '/screen/rotate', {}, true);
      localStorage.setItem(TOKEN_KEY, r.screenToken);
      localStorage.setItem(ISSUED_KEY, String(now()));
    } catch (e) { /* tries again on the next state fetch */ }
  }

  // ---------- screen hygiene ----------

  var wakeLock = null;
  async function keepAwake() {
    try { if (navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', function () { wakeLock = null; }); } } catch (e) { wakeLock = null; }
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { keepAwake(); refresh(); } });
  document.addEventListener('click', function () {
    var el = document.documentElement;
    if (!document.fullscreenElement && el.requestFullscreen) el.requestFullscreen().catch(function () {});
    keepAwake();
  });

  // ---------- start ----------

  // Fetch the state every 10 minutes even when no event arrives, so picture addresses stay fresh
  // and nothing waits for the socket's reconnect to catch up.
  var periodic = null;
  function begin() {
    show('pairing', false);
    refresh();
    connect();
    clearInterval(periodic);
    periodic = setInterval(function () { if (localStorage.getItem(TOKEN_KEY)) refresh(); }, 10 * 60 * 1000);
  }

  if (!API || !WS) { message('Not configured', 'config.js is missing the API and WebSocket addresses', 3600000); return; }
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* not supported */ }
  keepAwake();
  if (localStorage.getItem(TOKEN_KEY)) begin(); else startPairing();

  // for the local test page only
  window.__chartbeat = { handle: handle, state: function () { return state; }, queue: function () { return queue; }, takeover: function () { return takeover; } };
})();
