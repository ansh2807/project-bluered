// BlueRed phone companion — chat, voice, remote control, live screen, files, clipboard, camera,
// phone actions requested by the PC (call / text / flashlight / battery & network), share target, find-my-phone.
(() => {
  const $ = (id) => document.getElementById(id);
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: (k) => { try { localStorage.removeItem(k); } catch {} } };
  const UA = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  let token = store.get('br_token');
  let ws = null, wsOpen = false, retry = 0, retryTimer = null, retryAt = 0, vapidKey = null;
  const outbox = [];
  const pending = new Map();
  const camWaits = new Map();
  let seq = 0;

  /** Tiny DOM builder: el('div', { class: 'x', text: 'hi' }, child…). Never uses innerHTML for data. */
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null) continue;
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    for (const c of kids) if (c != null) n.append(c);
    return n;
  }
  const svg = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', d); s.append(p); return s; };
  const ICON = { call: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z', sms: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z', torch: 'M8 2h8l-1 6H9zM9 8h6v13H9zM12 12v3', share: 'M12 16V4M7 9l5-5 5 5M5 20h14' };
  const safeUrl = (u) => { try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; } };
  /** Text with clickable http(s) links, built as nodes (safe against quotes/markup in model output). */
  function linkify(text) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of String(text).matchAll(/https?:\/\/[^\s<>"']+/g)) {
      frag.append(text.slice(last, m.index));
      const href = safeUrl(m[0]);
      frag.append(href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: m[0] }) : m[0]);
      last = m.index + m[0].length;
    }
    frag.append(String(text).slice(last));
    return frag;
  }

  const toast = (t, ms = 2800) => { const e = $('toast'); e.textContent = t; e.classList.remove('hidden'); e.style.animation = 'none'; void e.offsetWidth; e.style.animation = ''; clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.add('hidden'), ms); };
  const buzz = (p) => { try { navigator.vibrate?.(p); } catch {} };

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.url) route(String(e.data.url)); });

  // ── pairing ───────────────────────────────────────────────
  function show(view) { for (const v of ['pairView', 'appView']) $(v).classList.toggle('hidden', v !== view); if (view === 'appView') requestAnimationFrame(moveInd); }
  async function pair(body) {
    $('pairErr').textContent = '';
    $('btnPair').disabled = true;
    try {
      const r = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, name: $('devName').value.trim() || guessName() }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Pairing failed');
      token = j.token; store.set('br_token', token);
      history.replaceState(null, '', '/' + (location.hash.includes('shared') ? '#shared' : ''));
      buzz(30);
      start();
      askNotifications();
    } catch (e) { $('pairErr').textContent = e.message === 'Failed to fetch' ? 'Can’t reach your PC — is it on the same Wi-Fi?' : e.message; $('pin').value = ''; }
    finally { $('btnPair').disabled = false; }
  }
  const guessName = () => (/iPhone/.test(UA) ? 'iPhone' : /Android/.test(UA) ? (UA.match(/;\s*([^;)]+)\s+Build/)?.[1] || 'Android phone') : 'Phone');
  $('btnPair').onclick = () => pair({ pin: $('pin').value.trim() });
  $('pin').addEventListener('input', () => { $('pin').value = $('pin').value.replace(/\D/g, ''); if ($('pin').value.length === 6) pair({ pin: $('pin').value }); });

  // ── connection: backoff with jitter, offline awareness ─────
  function setConn(state, label) {
    const c = $('conn');
    c.classList.toggle('on', state === 'on'); c.classList.toggle('off', state === 'off');
    c.lastChild.textContent = label || (state === 'on' ? 'connected' : state === 'off' ? 'offline' : 'connecting…');
  }
  function banner(text, cls, btn) {
    const b = $('banner');
    if (!text) { b.classList.add('hidden'); return; }
    b.className = `banner ${cls || ''}`; $('bannerText').textContent = text;
    $('bannerBtn').classList.toggle('hidden', !btn);
  }
  function send(obj) {
    if (wsOpen) { ws.send(JSON.stringify(obj)); return true; }
    // Live-control messages are meaningless later; everything else waits for the connection.
    if (!['remote', 'view', 'ping', 'info'].includes(obj.t) && outbox.length < 50) outbox.push(obj);
    return false;
  }
  function connect() {
    clearTimeout(retryTimer); clearInterval(connect.tick);
    if (!token || (ws && ws.readyState <= 1)) return;
    if (!navigator.onLine) { setConn('off'); banner('You’re offline. BlueRed will reconnect when you’re back on Wi-Fi.', 'offline'); return; }
    setConn('wait', retry ? 'reconnecting…' : 'connecting…');
    let opened = false;
    // Token goes in the subprotocol header, not the URL (keeps it out of logs and history).
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`, ['bluered', `tok.${token}`]);
    ws.onopen = () => {
      opened = true; wsOpen = true; retry = 0; setConn('on'); banner(null);
      while (outbox.length) ws.send(JSON.stringify(outbox.shift()));
      sendInfo();
    };
    ws.onclose = (e) => {
      wsOpen = false; ws = null;
      if (e.code === 4001) return unpaired();
      if (!opened) checkAuth();
      if (!token) return;
      const delay = Math.round(Math.min(20000, 700 * 2 ** retry++) * (0.75 + Math.random() * 0.5));
      retryAt = Date.now() + delay;
      setConn(navigator.onLine ? 'wait' : 'off', navigator.onLine ? 'reconnecting…' : 'offline');
      if (navigator.onLine) {
        const tick = () => banner(`Can’t reach your PC. Retrying in ${Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))}s…`, '', true);
        if (retry > 1) { tick(); connect.tick = setInterval(tick, 1000); }
        retryTimer = setTimeout(connect, delay);
      } else banner('You’re offline. BlueRed will reconnect when you’re back on Wi-Fi.', 'offline');
    };
    ws.onerror = () => {};
    ws.onmessage = (e) => { try { onMsg(JSON.parse(e.data)); } catch {} };
  }
  const reconnectNow = () => { retry = 0; clearTimeout(retryTimer); clearInterval(connect.tick); banner(null); connect(); };
  $('bannerBtn').onclick = reconnectNow;
  addEventListener('online', reconnectNow);
  addEventListener('offline', () => { setConn('off'); banner('You’re offline. BlueRed will reconnect when you’re back on Wi-Fi.', 'offline'); ws?.close(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && token && !wsOpen) reconnectNow(); });
  async function checkAuth() {
    const r = await fetch('/api/ping', { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    if (r && r.status === 401) unpaired();
  }
  function unpaired() { store.del('br_token'); token = null; ws?.close(); show('pairView'); $('pairErr').textContent = 'This phone was unpaired. Pair again.'; }
  setInterval(() => wsOpen && send({ t: 'ping' }), 25000);

  function onMsg(m) {
    switch (m.t) {
      case 'hello': vapidKey = m.vapid; subscribePush(); break;
      case 'event': { const b = pending.get(m.id); if (b && m.ev?.type === 'tool') addStep(b, String(m.ev.name).replace(/_/g, ' ')); break; }
      case 'reply': if (camWaits.has(m.id)) { camWaits.get(m.id)(m.text); camWaits.delete(m.id); } else finish(m.id, m.text, m.label, m.cost); break;
      case 'error': if (camWaits.has(m.id)) { camWaits.get(m.id)(`⚠ ${m.message}`); camWaits.delete(m.id); } else if (pending.has(m.id)) finish(m.id, `⚠ ${m.message}`); else toast(m.message); break;
      case 'notify': {
        toast(`${m.title}: ${m.body}`, 5000);
        if (document.hidden && window.Notification?.permission === 'granted') navigator.serviceWorker?.ready.then((r) => r.showNotification(m.title, { body: m.body, icon: '/icon-192.png', data: { url: m.url || '/' } }));
        addBot(`${m.url ? '🔗' : '📩'} ${m.title}\n${m.url || m.body}`);
        break;
      }
      case 'file': addReceived(m); toast(`File from PC: ${m.name}`); break;
      case 'ring': startRing(); break;
      case 'ring-stop': stopRing(false); break;
      case 'frame': $('frame').src = `data:image/jpeg;base64,${m.data}`; break;
      case 'clipboard': if (m.hidden) toast('The PC clipboard looks like a password or code — not shown.'); else { $('clipText').value = m.text; navigator.clipboard?.writeText(m.text).then(() => toast('Copied from PC'), () => toast('Got PC clipboard')); } break;
      case 'clipboard-ok': toast('Sent to PC clipboard'); break;
      case 'remote-ok': if (m.result && m.result !== 'ok' && !/^Done|^Opened|^Volume|^lock|^did /i.test(m.result)) toast(m.result); break;
      case 'action': addAction(m); break;
      case 'action-clear': removeAction(m.id); break;
      case 'torch': setTorch(!!m.on, false).then((r) => send({ t: 'torch-result', id: m.id, ...r })); break;
      case 'info-req': sendInfo(m.id); break;
      case 'share-ok': break;
    }
  }

  // ── chat ──────────────────────────────────────────────────
  const chat = $('chat');
  const scroll = () => requestAnimationFrame(() => (chat.scrollTop = chat.scrollHeight));
  const clearHello = () => chat.querySelector('.hello')?.remove();
  function addMe(t) { clearHello(); chat.append(el('div', { class: 'msg me', text: t })); scroll(); }
  function addBot(t, meta) { clearHello(); const d = el('div', { class: 'msg bot' }, linkify(t)); if (meta) d.append(el('div', { class: 'meta', text: meta })); chat.append(d); scroll(); return d; }
  function addStep(b, t) { b.querySelector('.steps').append(el('div', { class: 'step', text: `• ${t}` })); scroll(); }
  function ask(text, spoken) {
    if (!text.trim()) return;
    addMe(text);
    const id = `m${++seq}`;
    clearHello();
    const b = el('div', { class: 'msg bot' }, el('div', { class: 'steps' }), el('div', { class: 'body' }, el('span', { class: 'typing' }, el('i'), el('i'), el('i'))));
    chat.append(b); scroll();
    b.dataset.spoken = spoken ? '1' : '';
    pending.set(id, b);
    if (!send({ t: 'ask', id, text })) addStep(b, 'waiting for your PC…');
  }
  function finish(id, text, label, cost) {
    const b = pending.get(id);
    if (!b) { addBot(text, label); return; }
    pending.delete(id);
    b.querySelector('.body').replaceChildren(linkify(text));
    if (label) b.append(el('div', { class: 'meta', text: `${label}${cost ? ` · $${Number(cost).toFixed(4)}` : ''}` }));
    if (b.dataset.spoken && 'speechSynthesis' in window) { const u = new SpeechSynthesisUtterance(String(text).replace(/[*_`#]/g, '').slice(0, 500)); speechSynthesis.cancel(); speechSynthesis.speak(u); }
    scroll();
  }
  $('send').onclick = () => { ask($('msg').value); $('msg').value = ''; $('msg').focus(); };
  $('msg').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('send').click(); });
  chat.addEventListener('click', (e) => { const s = e.target.closest('[data-say]'); if (s) ask(s.dataset.say); });

  // hold-to-talk
  let rec = null, recStart = 0, chunks = [];
  async function micDown(e) {
    e.preventDefault();
    if (rec) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
      rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunks = []; recStart = Date.now();
      rec.ondataavailable = (ev) => ev.data.size && chunks.push(ev.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        $('mic').classList.remove('rec');
        const secs = (Date.now() - recStart) / 1000;
        rec = null;
        if (secs < 0.6) return toast('Hold the mic button while you talk');
        const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
        try {
          const r = await fetch(`/api/transcribe?seconds=${secs.toFixed(1)}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': blob.type }, body: blob });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error);
          if (j.text) ask(j.text, true); else toast('Didn’t catch that');
        } catch (err) { toast(err.message || 'Voice failed'); }
      };
      rec.start();
      $('mic').classList.add('rec');
      buzz(30);
    } catch { toast('Microphone blocked — allow it for this site (the BlueRed certificate must be installed).'); }
  }
  const micUp = () => { if (rec && rec.state === 'recording') rec.stop(); };
  $('mic').addEventListener('pointerdown', micDown);
  $('mic').addEventListener('pointerup', micUp);
  $('mic').addEventListener('pointerleave', micUp);
  $('mic').addEventListener('contextmenu', (e) => e.preventDefault());

  // ── remote ────────────────────────────────────────────────
  const remote = (cmd) => { if (!send({ t: 'remote', id: `r${++seq}`, cmd })) toast('Not connected to your PC'); };
  document.querySelectorAll('[data-media]').forEach((b) => (b.onclick = () => { remote({ op: 'media', action: b.dataset.media }); buzz(8); }));
  document.querySelectorAll('[data-key]').forEach((b) => (b.onclick = () => { remote({ op: 'keys', combo: b.dataset.key }); buzz(8); }));
  let volT;
  $('vol').oninput = () => { $('volVal').textContent = $('vol').value; clearTimeout(volT); volT = setTimeout(() => remote({ op: 'volume', level: Number($('vol').value) }), 250); };
  $('lock').onclick = () => { if (confirm('Lock your PC?')) remote({ op: 'lock' }); };
  $('lclick').onclick = () => remote({ op: 'click', button: 'left' });
  $('rclick').onclick = () => remote({ op: 'click', button: 'right' });
  $('openApp').onclick = () => { const n = $('appName').value.trim(); if (n) { remote({ op: 'app', name: n }); toast(`Opening ${n}…`); } };
  $('typeBox').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const t = $('typeBox').value; if (t) remote({ op: 'type', text: t }); $('typeBox').value = ''; } });

  function touchSurface(surface, mapTap) {
    const pts = new Map();
    let moved = 0, startT = 0, multi = false, acc = { dx: 0, dy: 0 }, raf = 0;
    // Coalesce pointer moves into one message per frame (smooth, and kind to the PC).
    const flush = () => { raf = 0; if (acc.dx || acc.dy) remote({ op: 'move', dx: Math.round(acc.dx), dy: Math.round(acc.dy) }); acc = { dx: 0, dy: 0 }; };
    surface.addEventListener('pointerdown', (e) => { surface.setPointerCapture(e.pointerId); surface.classList.add('active'); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 1) { moved = 0; startT = Date.now(); multi = false; } else multi = true; });
    surface.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      const p = pts.get(e.pointerId);
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved += Math.abs(dx) + Math.abs(dy);
      if (pts.size >= 2) { if (Math.abs(dy) > 2) remote({ op: 'scroll', amount: dy > 0 ? -1 : 1 }); return; }
      if (mapTap) return;
      const accel = Math.min(3, 1.4 + Math.hypot(dx, dy) / 12);
      acc.dx += dx * accel; acc.dy += dy * accel;
      if (!raf) raf = requestAnimationFrame(flush);
    });
    const up = (e) => {
      pts.delete(e.pointerId);
      if (pts.size) return;
      surface.classList.remove('active');
      if (e.type === 'pointerup' && moved < 12 && Date.now() - startT < 350) {
        if (multi) remote({ op: 'click', button: 'right' });
        else if (mapTap) { const r = surface.getBoundingClientRect(); remote({ op: 'tapAt', fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height }); }
        else remote({ op: 'click', button: 'left' });
        buzz(10);
      }
    };
    surface.addEventListener('pointerup', up);
    surface.addEventListener('pointercancel', up);
  }
  touchSurface($('pad'), false);
  touchSurface($('frame'), true);
  let viewing = false;
  $('viewBtn').onclick = () => {
    viewing = !viewing;
    $('viewer').classList.toggle('hidden', !viewing);
    $('viewBtn').textContent = viewing ? 'Stop viewing' : 'View screen';
    send({ t: 'view', on: viewing, interval: 500 });
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden && viewing) $('viewBtn').click(); });

  // ── files ─────────────────────────────────────────────────
  async function sha256(file) {
    if (!crypto?.subtle || file.size > 200 * 1024 * 1024) return '';
    const h = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  function uploadFile(f, shared) {
    const pct = el('span', { class: 'pct', text: '0%' });
    const fill = el('i');
    const row = el('div', { class: 'up' }, el('div', { class: 'row' }, el('span', { class: 'name', text: f.name || 'file' }), pct), el('div', { class: 'bar' }, fill));
    $('uploads').prepend(row);
    return sha256(f).then((hash) => new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open('POST', `/api/upload?name=${encodeURIComponent(f.name || 'file')}${hash ? `&sha256=${hash}` : ''}${shared ? '&shared=1' : ''}`);
      x.setRequestHeader('authorization', `Bearer ${token}`);
      x.upload.onprogress = (e) => { if (e.lengthComputable) { const p = e.loaded / e.total; fill.style.transform = `scaleX(${p})`; pct.textContent = `${Math.round(p * 100)}%`; } };
      x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} fill.style.transform = 'scaleX(1)'; pct.textContent = x.status === 200 ? '✓ on your PC' : `✗ ${j.error || x.status}`; resolve(x.status === 200); };
      x.onerror = () => { pct.textContent = '✗ failed — check Wi-Fi'; resolve(false); };
      x.send(f);
    }));
  }
  $('filePick').onchange = async () => {
    for (const f of $('filePick').files) await uploadFile(f, false);
    $('filePick').value = '';
  };
  function addReceived(m) {
    const box = $('received');
    box.querySelector('.hint')?.remove();
    const href = `/api/download/${encodeURIComponent(m.id)}?token=${encodeURIComponent(token)}`;
    box.prepend(el('div', { class: 'file' }, el('span', {}, `${m.name} `, el('small', { text: `${(m.size / 1048576).toFixed(1)} MB` })), el('a', { href, download: m.name, text: 'Save' })));
  }
  $('clipSend').onclick = () => { const t = $('clipText').value; if (t) send({ t: 'clipboard', text: t }); };
  $('clipGet').onclick = () => send({ t: 'clip-get' });

  // ── camera ────────────────────────────────────────────────
  let camImage = null;
  $('camPick').onchange = async () => {
    const f = $('camPick').files[0];
    if (!f) return;
    const img = await createImageBitmap(f);
    const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/jpeg', 0.82);
    camImage = url.split(',')[1];
    $('camPreview').src = url; $('camPreview').classList.remove('hidden');
    $('camAsk').disabled = false;
  };
  $('camAsk').onclick = () => {
    if (!camImage) return;
    const id = `c${++seq}`;
    $('camAnswer').textContent = 'Looking…';
    camWaits.set(id, (text) => { $('camAnswer').textContent = text; });
    if (!send({ t: 'camera', id, image: camImage, mime: 'image/jpeg', question: $('camQ').value.trim() })) $('camAnswer').textContent = 'Waiting for your PC…';
  };

  // ── phone: battery & network ──────────────────────────────
  let battery = null;
  async function readInfo() {
    const info = { standalone: standalone(), torch: torch.on };
    try {
      if (!battery && navigator.getBattery) {
        battery = await navigator.getBattery();
        for (const ev of ['levelchange', 'chargingchange']) battery.addEventListener(ev, () => { renderInfo(); sendInfo(); });
      }
      if (battery) info.battery = { level: battery.level, charging: battery.charging, chargingTime: Number.isFinite(battery.chargingTime) ? battery.chargingTime : null, dischargingTime: Number.isFinite(battery.dischargingTime) ? battery.dischargingTime : null };
    } catch { /* not exposed (Safari, Firefox) */ }
    const c = navigator.connection;
    info.network = { online: navigator.onLine, type: c?.type, effectiveType: c?.effectiveType, downlinkMbps: c?.downlink, rttMs: c?.rtt, saveData: !!c?.saveData };
    return info;
  }
  async function renderInfo() {
    const i = await readInfo();
    const g = $('batGauge');
    if (i.battery) {
      const pct = Math.round(i.battery.level * 100);
      $('batPct').textContent = `${pct}%`;
      $('batFill').style.strokeDashoffset = String(97.4 * (1 - i.battery.level));
      g.className = `gauge ${i.battery.charging ? 'charging' : pct <= 15 ? 'low' : pct <= 35 ? 'mid' : ''}`;
      $('batSub').textContent = i.battery.charging ? 'Charging' : 'On battery';
    } else { $('batPct').textContent = '–'; $('batSub').textContent = 'Not shared by this browser'; }
    const n = i.network;
    const bars = !n.online ? 0 : ({ 'slow-2g': 1, '2g': 1, '3g': 2, '4g': 4 })[n.effectiveType] ?? 3;
    $('netIcon').dataset.bars = String(bars);
    $('netSub').textContent = !n.online ? 'Offline' : [n.type && n.type !== 'unknown' ? n.type[0].toUpperCase() + n.type.slice(1) : null, n.effectiveType ? n.effectiveType.toUpperCase() : null, n.downlinkMbps ? `${n.downlinkMbps} Mbps` : null].filter(Boolean).join(' · ') || 'Online';
    return i;
  }
  let infoT = 0;
  async function sendInfo(id) {
    const i = await renderInfo();
    if (!id && Date.now() - infoT < 3000) return; // throttle unsolicited updates
    infoT = Date.now();
    send({ t: 'info', id, info: i });
  }
  navigator.connection?.addEventListener?.('change', () => sendInfo());

  // ── phone: flashlight ─────────────────────────────────────
  const torch = { on: false, stream: null, track: null, video: null };
  async function setTorch(on, fromTap) {
    try {
      if (!on) {
        if (torch.track) { try { await torch.track.applyConstraints({ advanced: [{ torch: false }] }); } catch {} }
        torch.stream?.getTracks().forEach((t) => t.stop());
        torch.video?.remove();
        Object.assign(torch, { on: false, stream: null, track: null, video: null });
        renderTorch();
        return { ok: true };
      }
      if (!navigator.mediaDevices?.getUserMedia) return { ok: false, error: 'This browser has no camera access here.' };
      if (!torch.track) {
        torch.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
        torch.track = torch.stream.getVideoTracks()[0];
        // Some Android camera stacks only light the torch while frames flow — keep a tiny muted video playing.
        torch.video = el('video', { muted: '', playsinline: '', autoplay: '', class: 'hidden' });
        torch.video.muted = true; torch.video.srcObject = torch.stream; document.body.append(torch.video);
        torch.video.play().catch(() => {});
      }
      const caps = torch.track.getCapabilities?.() || {};
      if ('getCapabilities' in torch.track && !('torch' in caps) && !isIOS) { await setTorch(false); return { ok: false, error: 'this phone’s browser doesn’t expose the flashlight (Chrome on Android does)' }; }
      await torch.track.applyConstraints({ advanced: [{ torch: true }] });
      torch.on = true; renderTorch(); buzz(15);
      return { ok: true };
    } catch (e) {
      const needsTap = !fromTap && (e?.name === 'NotAllowedError' || e?.name === 'SecurityError');
      await setTorch(false).catch(() => {});
      if (needsTap) showSheet({ kind: 'torch', title: 'Turn on the flashlight?', body: 'Your PC asked for the flashlight. Tap below and allow the camera once.', go: 'Turn on', onGo: () => setTorch(true, true) });
      return { ok: false, needsTap, error: needsTap ? undefined : e?.message || String(e) };
    }
  }
  function renderTorch() {
    $('torchBtn').setAttribute('aria-pressed', String(torch.on));
    $('torchLbl').textContent = torch.on ? 'Flashlight on' : 'Flashlight';
    $('torchSub').textContent = torch.on ? 'Tap to turn off' : 'Tap to turn on';
  }
  $('torchBtn').onclick = async () => { const r = await setTorch(!torch.on, true); if (!r.ok && r.error) toast(`Flashlight: ${r.error}`); };
  document.addEventListener('visibilitychange', () => { if (document.hidden && torch.on) setTorch(false); });

  // ── phone: call / text requests from the PC ───────────────
  const actions = new Map();
  const telHref = (n) => `tel:${String(n).replace(/#/g, '%23')}`;
  const smsHref = (n, body) => `sms:${String(n).replace(/#/g, '%23')}${body ? `${isIOS ? '&' : '?'}body=${encodeURIComponent(body)}` : ''}`;
  function actionHref(a) { return a.kind === 'call' ? telHref(a.number) : smsHref(a.number, a.body); }
  function addAction(a) {
    if (actions.has(a.id) || !/^[+\d*#]{2,26}$/.test(String(a.number))) return;
    actions.set(a.id, a);
    const done = (result) => { send({ t: 'action-done', id: a.id, result }); removeAction(a.id); };
    const card = el('div', { class: `act ${a.kind}`, id: `act-${a.id}` },
      el('span', { class: 'ic' }, svg(ICON[a.kind])),
      el('span', { class: 'tx' }, el('b', { text: a.kind === 'call' ? `Call ${a.label}` : `Text ${a.label}` }), el('small', { text: a.kind === 'sms' ? a.body || a.number : a.number })),
      el('a', { href: actionHref(a), text: a.kind === 'call' ? 'Call' : 'Open', onclick: () => setTimeout(() => done('opened'), 50) }),
      el('button', { class: 'x', 'aria-label': 'Dismiss', text: '✕', onclick: () => done('dismissed') }));
    $('actions').prepend(card);
    updateBadge();
    buzz([120, 80, 120]);
    showSheet({
      kind: a.kind, title: a.kind === 'call' ? `Call ${a.label}?` : `Text ${a.label}?`,
      body: a.kind === 'call' ? `${a.number}\nYour PC asked this phone to place the call.` : a.number,
      extra: a.kind === 'sms' && a.body ? el('div', { class: 'smsBody', text: a.body }) : null,
      go: a.kind === 'call' ? 'Call now' : 'Open Messages', href: actionHref(a),
      onGo: () => done('opened'), onNo: () => {},
    });
  }
  function removeAction(id) { actions.delete(id); $(`act-${id}`)?.remove(); updateBadge(); if (sheet.id === id || sheet.kind === 'call' || sheet.kind === 'sms') { if (!actions.size) hideSheet(); } }
  function updateBadge() { $('actBadge').classList.toggle('hidden', !actions.size); }

  // ── bottom sheet ──────────────────────────────────────────
  const sheet = { kind: null, id: null };
  function showSheet(o) {
    sheet.kind = o.kind; sheet.id = o.id ?? null;
    $('sheetIcon').className = `sheetIcon ${o.kind}`; $('sheetIcon').replaceChildren(svg(ICON[o.kind] || ICON.share));
    $('sheetTitle').textContent = o.title; $('sheetBody').textContent = o.body || '';
    $('sheetExtra').replaceChildren(...(o.extra ? [o.extra] : []));
    const go = $('sheetGo');
    go.textContent = o.go || 'OK';
    if (o.href) go.setAttribute('href', o.href); else go.removeAttribute('href');
    go.onclick = (e) => { if (!o.href) e.preventDefault(); setTimeout(() => { o.onGo?.(); hideSheet(); }, 30); };
    $('sheetNo').onclick = () => { o.onNo?.(); hideSheet(); };
    $('scrim').onclick = $('sheetNo').onclick;
    $('scrim').classList.remove('hidden'); $('sheet').classList.remove('hidden');
  }
  function hideSheet() { $('scrim').classList.add('hidden'); $('sheet').classList.add('hidden'); sheet.kind = sheet.id = null; }

  // ── find my phone ─────────────────────────────────────────
  // Browsers only allow sound after the user has touched the page once, so the audio engine is
  // unlocked on the first tap and kept around for the alarm.
  let audio = null, ringTimer = null, ringStop = null, wake = null;
  const unlockAudio = () => { try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume(); } catch {} };
  document.addEventListener('pointerdown', unlockAudio, { capture: true });
  function siren() {
    if (!audio || audio.state !== 'running') return;
    const t = audio.currentTime, o = audio.createOscillator(), o2 = audio.createOscillator(), g = audio.createGain();
    o.type = 'square'; o2.type = 'sawtooth';
    o.frequency.setValueAtTime(880, t); o.frequency.linearRampToValueAtTime(1760, t + 0.45); o.frequency.linearRampToValueAtTime(880, t + 0.9);
    o2.frequency.setValueAtTime(1320, t); o2.frequency.linearRampToValueAtTime(2200, t + 0.45); o2.frequency.linearRampToValueAtTime(1320, t + 0.9);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.9, t + 0.03); g.gain.setValueAtTime(0.9, t + 0.82); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.92);
    o.connect(g); o2.connect(g); g.connect(audio.destination);
    o.start(t); o2.start(t); o.stop(t + 0.95); o2.stop(t + 0.95);
  }
  async function startRing() {
    if (ringTimer) return;
    $('ringView').classList.remove('hidden');
    unlockAudio();
    const tick = () => { siren(); buzz([500, 150, 300]); $('ringHint').textContent = audio && audio.state === 'running' ? 'Your PC is looking for this phone.' : 'Tap anywhere to sound the alarm.'; };
    tick();
    ringTimer = setInterval(tick, 1000);
    try { wake = await navigator.wakeLock?.request('screen'); } catch {}
    clearTimeout(ringStop);
    ringStop = setTimeout(() => stopRing(false), 3 * 60_000); // save battery if nobody finds it
  }
  function stopRing(found) {
    $('ringView').classList.add('hidden');
    clearInterval(ringTimer); ringTimer = null; clearTimeout(ringStop);
    buzz(0);
    wake?.release().catch(() => {}); wake = null;
    if (found) send({ t: 'found' });
  }
  $('ringView').addEventListener('pointerdown', () => { unlockAudio(); siren(); });
  $('found').onclick = (e) => { e.stopPropagation(); stopRing(true); };

  // ── push notifications ────────────────────────────────────
  function askNotifications() { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().then(subscribePush); }
  async function subscribePush() {
    if (!vapidKey || !('serviceWorker' in navigator) || window.Notification?.permission !== 'granted') return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const key = Uint8Array.from(atob(vapidKey.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(vapidKey.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      send({ t: 'push-subscribe', subscription: sub.toJSON() });
    } catch {}
  }
  document.addEventListener('click', () => { if (window.Notification?.permission === 'default' && token) askNotifications(); }, { once: true });

  // ── install prompt ────────────────────────────────────────
  let installEvt = null;
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('installChip').classList.remove('hidden'); $('installCard').classList.remove('hidden'); });
  addEventListener('appinstalled', () => { installEvt = null; $('installChip').classList.add('hidden'); $('installCard').classList.add('hidden'); toast('Installed — find BlueRed on your home screen'); });
  async function install() {
    if (installEvt) { installEvt.prompt(); const r = await installEvt.userChoice.catch(() => null); if (r?.outcome === 'accepted') { installEvt = null; $('installChip').classList.add('hidden'); $('installCard').classList.add('hidden'); } return; }
    if (isIOS) toast('Tap the Share button, then “Add to Home Screen”.', 5000);
  }
  $('installChip').onclick = install; $('installBtn').onclick = install;
  if (isIOS && !standalone() && !store.get('br_ios_hint')) { $('installHint').textContent = 'Tap Share, then “Add to Home Screen” to use BlueRed like an app.'; $('installBtn').textContent = 'Show me how'; $('installCard').classList.remove('hidden'); store.set('br_ios_hint', '1'); }

  // ── share target: things shared to BlueRed from other apps ─
  async function takeShared() {
    if (!('caches' in window)) return;
    const c = await caches.open('bluered-share');
    const metaRes = await c.match('/__share/meta');
    if (!metaRes) { if (location.hash === '#shared') toast('Nothing to send.'); return; }
    const meta = await metaRes.json().catch(() => null);
    await c.delete('/__share/meta');
    history.replaceState(null, '', '/');
    if (!meta) return;
    document.querySelector('[data-tab=files]').click();
    const has = meta.title || meta.text || meta.url;
    if (has) { send({ t: 'share', id: `s${++seq}`, title: meta.title, text: meta.text, url: meta.url }); toast(wsOpen ? 'Sent to your PC (and copied to its clipboard)' : 'Will send to your PC when connected'); }
    for (const f of meta.files || []) {
      const r = await c.match(f.key);
      await c.delete(f.key);
      if (!r) continue;
      const blob = await r.blob();
      await uploadFile(new File([blob], f.name || 'shared', { type: f.type || blob.type }), true);
    }
  }

  // ── tabs with sliding indicator ───────────────────────────
  const tabs = [...document.querySelectorAll('nav button')];
  function moveInd() {
    const on = tabs.find((b) => b.classList.contains('on')); if (!on) return;
    $('navInd').style.width = `${on.offsetWidth}px`;
    $('navInd').style.transform = `translateX(${on.offsetLeft - 6}px)`;
  }
  function openTab(name) {
    const b = tabs.find((x) => x.dataset.tab === name); if (!b) return;
    const from = tabs.findIndex((x) => x.classList.contains('on')), to = tabs.indexOf(b);
    tabs.forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach((t) => { const show = t.id === `tab-${name}`; t.classList.toggle('hidden', !show); if (show) t.style.setProperty('--dir', `${to >= from ? 14 : -14}px`); });
    if (name !== 'remote' && viewing) $('viewBtn').click();
    if (name === 'phone') renderInfo();
    moveInd();
  }
  tabs.forEach((b) => (b.onclick = () => openTab(b.dataset.tab)));
  addEventListener('resize', moveInd);

  // ── routing & boot ────────────────────────────────────────
  function route(hash) {
    const h = hash.replace(/^.*#/, '#');
    if (h === '#ring') startRing();
    else if (h === '#files' || h === '#remote') openTab(h.slice(1));
    else if (h === '#actions') openTab('phone');
    else if (h === '#shared') takeShared().catch(() => toast('Couldn’t read what you shared.'));
    else if (h === '#share-failed') toast('Open BlueRed once, then try sharing again.', 4500);
  }
  addEventListener('hashchange', () => { if (token) route(location.hash); });
  function start() { show('appView'); connect(); renderInfo(); route(location.hash); }
  const pairSecret = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (pairSecret && !token) { show('pairView'); $('devName').value = guessName(); pair({ secret: pairSecret }); }
  else if (token) start();
  else { show('pairView'); $('devName').value = guessName(); if (location.hash === '#shared') $('pairErr').textContent = 'Pair this phone first — then what you shared will be sent.'; }
})();
