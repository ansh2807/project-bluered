// BlueRed phone companion — chat, voice, remote control, live screen, files, clipboard, camera, find-my-phone.
(() => {
  const $ = (id) => document.getElementById(id);
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: (k) => { try { localStorage.removeItem(k); } catch {} } };
  let token = store.get('br_token');
  let ws = null, wsOpen = false, retry = 0, vapidKey = null;
  const outbox = [];
  const pending = new Map();
  let seq = 0;

  const toast = (t, ms = 2600) => { const el = $('toast'); el.textContent = t; el.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hidden'), ms); };
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.url === '/#ring') startRing(); });

  // ── pairing ───────────────────────────────────────────────
  function show(view) { for (const v of ['pairView', 'appView']) $(v).classList.toggle('hidden', v !== view); }

  async function pair(body) {
    $('pairErr').textContent = '';
    try {
      const r = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, name: $('devName').value.trim() || guessName() }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Pairing failed');
      token = j.token; store.set('br_token', token);
      history.replaceState(null, '', '/');
      start();
      askNotifications();
    } catch (e) { $('pairErr').textContent = e.message; }
  }
  const guessName = () => (/iPhone/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? (navigator.userAgent.match(/;\s*([^;)]+)\s+Build/)?.[1] || 'Android phone') : 'Phone');
  $('btnPair').onclick = () => pair({ pin: $('pin').value.trim() });
  $('pin').addEventListener('input', () => { if ($('pin').value.length === 6) pair({ pin: $('pin').value }); });

  // ── connection ────────────────────────────────────────────
  function setConn(on, label) { const c = $('conn'); c.textContent = label || (on ? 'connected' : 'reconnecting…'); c.classList.toggle('on', on); }
  function send(obj) { if (wsOpen) ws.send(JSON.stringify(obj)); else outbox.push(obj); }
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => { wsOpen = true; retry = 0; setConn(true); while (outbox.length) ws.send(JSON.stringify(outbox.shift())); };
    ws.onclose = (e) => {
      wsOpen = false; setConn(false);
      if (e.code === 1006 && retry > 3) checkAuth();
      setTimeout(connect, Math.min(15000, 800 * 2 ** retry++));
    };
    ws.onmessage = (e) => { try { onMsg(JSON.parse(e.data)); } catch {} };
  }
  async function checkAuth() {
    const r = await fetch('/api/ping', { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    if (r && r.status === 401) { store.del('br_token'); token = null; ws?.close(); show('pairView'); $('pairErr').textContent = 'This phone was unpaired. Pair again.'; }
  }
  setInterval(() => wsOpen && send({ t: 'ping' }), 25000);

  function onMsg(m) {
    switch (m.t) {
      case 'hello': vapidKey = m.vapid; subscribePush(); break;
      case 'event': { const b = pending.get(m.id); if (b && m.ev?.type === 'tool') addStep(b, m.ev.name.replace(/_/g, ' ')); if (b && m.ev?.type === 'route') b.dataset.model = m.ev.label; break; }
      case 'reply': finish(m.id, m.text, m.label, m.cost); break;
      case 'error': if (pending.has(m.id)) finish(m.id, `⚠ ${m.message}`); else toast(m.message); break;
      case 'notify': toast(`${m.title}: ${m.body}`, 5000); if (document.hidden && Notification?.permission === 'granted') navigator.serviceWorker?.ready.then((r) => r.showNotification(m.title, { body: m.body, icon: '/icon-192.png' })); if (m.url) addBot(`🔗 ${m.title}\n${m.url}`, null, m.url); else addBot(`📩 ${m.title}\n${m.body}`); break;
      case 'file': addReceived(m); toast(`File from PC: ${m.name}`); break;
      case 'ring': startRing(); break;
      case 'frame': $('frame').src = `data:image/jpeg;base64,${m.data}`; break;
      case 'clipboard': if (m.hidden) toast('The PC clipboard looks like a password or code — not shown.'); else { $('clipText').value = m.text; navigator.clipboard?.writeText(m.text).then(() => toast('Copied from PC'), () => toast('Got PC clipboard')); } break;
      case 'clipboard-ok': toast('Sent to PC clipboard'); break;
      case 'remote-ok': if (m.result && m.result !== 'ok' && !/^Done|^Opened|^Volume|^lock/i.test(m.result)) toast(m.result); break;
    }
  }

  // ── chat ──────────────────────────────────────────────────
  const chat = $('chat');
  const scroll = () => (chat.scrollTop = chat.scrollHeight);
  function addMe(t) { chat.querySelector('.hello')?.remove(); const d = document.createElement('div'); d.className = 'msg me'; d.textContent = t; chat.append(d); scroll(); }
  function addBot(t, meta, link) { chat.querySelector('.hello')?.remove(); const d = document.createElement('div'); d.className = 'msg bot'; d.innerHTML = esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" style="color:#93c5fd">$1</a>') + (meta ? `<div class="meta">${esc(meta)}</div>` : ''); chat.append(d); scroll(); return d; }
  function addStep(b, t) { const s = document.createElement('div'); s.className = 'step'; s.textContent = `• ${t}`; b.querySelector('.steps').append(s); scroll(); }
  function ask(text, spoken) {
    if (!text.trim()) return;
    addMe(text);
    const id = `m${++seq}`;
    const b = addBot('');
    b.innerHTML = '<div class="steps"></div><div class="body">…</div>';
    b.dataset.spoken = spoken ? '1' : '';
    pending.set(id, b);
    send({ t: 'ask', id, text });
  }
  function finish(id, text, label, cost) {
    const b = pending.get(id);
    if (!b) { addBot(text, label); return; }
    pending.delete(id);
    b.querySelector('.body').innerHTML = esc(text);
    if (label) b.insertAdjacentHTML('beforeend', `<div class="meta">${esc(label)}${cost ? ` · $${Number(cost).toFixed(4)}` : ''}</div>`);
    if (b.dataset.spoken && 'speechSynthesis' in window) { const u = new SpeechSynthesisUtterance(text.replace(/[*_`#]/g, '').slice(0, 500)); speechSynthesis.cancel(); speechSynthesis.speak(u); }
    scroll();
  }
  $('send').onclick = () => { ask($('msg').value); $('msg').value = ''; };
  $('msg').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('send').click(); });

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
      navigator.vibrate?.(30);
    } catch { toast('Microphone blocked — allow it for this site (the BlueRed certificate must be installed).'); }
  }
  const micUp = () => { if (rec && rec.state === 'recording') rec.stop(); };
  $('mic').addEventListener('pointerdown', micDown);
  $('mic').addEventListener('pointerup', micUp);
  $('mic').addEventListener('pointerleave', micUp);
  $('mic').addEventListener('contextmenu', (e) => e.preventDefault());

  // ── remote ────────────────────────────────────────────────
  const remote = (cmd) => send({ t: 'remote', id: `r${++seq}`, cmd });
  document.querySelectorAll('[data-media]').forEach((b) => (b.onclick = () => remote({ op: 'media', action: b.dataset.media })));
  document.querySelectorAll('[data-key]').forEach((b) => (b.onclick = () => remote({ op: 'keys', combo: b.dataset.key })));
  let volT;
  $('vol').oninput = () => { $('volVal').textContent = $('vol').value; clearTimeout(volT); volT = setTimeout(() => remote({ op: 'volume', level: Number($('vol').value) }), 250); };
  $('lock').onclick = () => { if (confirm('Lock your PC?')) remote({ op: 'lock' }); };
  $('lclick').onclick = () => remote({ op: 'click', button: 'left' });
  $('rclick').onclick = () => remote({ op: 'click', button: 'right' });
  $('openApp').onclick = () => { const n = $('appName').value.trim(); if (n) { remote({ op: 'app', name: n }); toast(`Opening ${n}…`); } };
  $('typeBox').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const t = $('typeBox').value; if (t) remote({ op: 'type', text: t }); $('typeBox').value = ''; } });

  function touchSurface(el, mapTap) {
    const pts = new Map();
    let moved = 0, startT = 0, last = null, multi = false;
    el.addEventListener('pointerdown', (e) => { el.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 1) { moved = 0; startT = Date.now(); multi = false; } else multi = true; last = { x: e.clientX, y: e.clientY }; });
    el.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      const p = pts.get(e.pointerId);
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      moved += Math.abs(dx) + Math.abs(dy);
      if (pts.size >= 2) { if (Math.abs(dy) > 2) remote({ op: 'scroll', amount: dy > 0 ? -1 : 1 }); return; }
      const accel = Math.min(3, 1.4 + Math.hypot(dx, dy) / 12);
      if (!mapTap) remote({ op: 'move', dx: Math.round(dx * accel), dy: Math.round(dy * accel) });
      last = { x: e.clientX, y: e.clientY };
    });
    el.addEventListener('pointerup', (e) => {
      pts.delete(e.pointerId);
      if (pts.size) return;
      if (moved < 12 && Date.now() - startT < 350) {
        if (multi) remote({ op: 'click', button: 'right' });
        else if (mapTap) { const r = el.getBoundingClientRect(); remote({ op: 'tapAt', fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height }); }
        else remote({ op: 'click', button: 'left' });
        navigator.vibrate?.(10);
      }
    });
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
  $('filePick').onchange = async () => {
    for (const f of $('filePick').files) {
      const row = document.createElement('div');
      row.className = 'up';
      row.innerHTML = `${esc(f.name)} <span class="pct">0%</span><div class="bar"><i></i></div>`;
      $('uploads').prepend(row);
      const hash = await sha256(f);
      await new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open('POST', `/api/upload?name=${encodeURIComponent(f.name)}${hash ? `&sha256=${hash}` : ''}`);
        x.setRequestHeader('authorization', `Bearer ${token}`);
        x.upload.onprogress = (e) => { if (e.lengthComputable) { const p = Math.round((e.loaded / e.total) * 100); row.querySelector('i').style.width = `${p}%`; row.querySelector('.pct').textContent = `${p}%`; } };
        x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} row.querySelector('.pct').textContent = x.status === 200 ? '✓ on your PC' : `✗ ${j.error || x.status}`; resolve(); };
        x.onerror = () => { row.querySelector('.pct').textContent = '✗ failed'; resolve(); };
        x.send(f);
      });
    }
    $('filePick').value = '';
  };
  function addReceived(m) {
    const box = $('received');
    box.querySelector('.hint')?.remove();
    const d = document.createElement('div');
    d.className = 'file';
    d.innerHTML = `<span>${esc(m.name)} <small>${(m.size / 1048576).toFixed(1)} MB</small></span><a href="/api/download/${m.id}?token=${encodeURIComponent(token)}" download>Save</a>`;
    box.prepend(d);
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
    pending.set(id, { querySelector: () => null, dataset: {} });
    const handler = (m) => m.id === id;
    const orig = finish;
    finish = (fid, text, label) => { if (fid === id) { pending.delete(id); $('camAnswer').textContent = text; finish = orig; } else orig(fid, text, label); };
    send({ t: 'camera', id, image: camImage, mime: 'image/jpeg', question: $('camQ').value.trim() });
    void handler;
  };

  // ── find my phone ─────────────────────────────────────────
  let ringCtx = null, ringTimer = null;
  function startRing() {
    $('ringView').classList.remove('hidden');
    try {
      ringCtx = new (window.AudioContext || window.webkitAudioContext)();
      const beep = () => {
        const o = ringCtx.createOscillator(), g = ringCtx.createGain();
        o.type = 'square'; o.frequency.value = 1320;
        g.gain.setValueAtTime(0.0001, ringCtx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.9, ringCtx.currentTime + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ringCtx.currentTime + 0.35);
        o.connect(g).connect(ringCtx.destination); o.start(); o.stop(ringCtx.currentTime + 0.4);
      };
      beep(); ringTimer = setInterval(() => { beep(); navigator.vibrate?.([400, 150, 400]); }, 700);
    } catch {}
  }
  $('found').onclick = () => { $('ringView').classList.add('hidden'); clearInterval(ringTimer); ringCtx?.close(); ringCtx = null; send({ t: 'found' }); };

  // ── push notifications ────────────────────────────────────
  function askNotifications() { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().then(subscribePush); }
  async function subscribePush() {
    if (!vapidKey || !('serviceWorker' in navigator) || Notification?.permission !== 'granted') return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const key = Uint8Array.from(atob(vapidKey.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(vapidKey.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
      const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      send({ t: 'push-subscribe', subscription: sub.toJSON() });
    } catch {}
  }
  document.addEventListener('click', () => { if (Notification?.permission === 'default') askNotifications(); }, { once: true });

  // ── tabs ──────────────────────────────────────────────────
  document.querySelectorAll('nav button').forEach((b) => (b.onclick = () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== `tab-${b.dataset.tab}`));
    if (b.dataset.tab !== 'remote' && viewing) $('viewBtn').click();
  }));

  // ── boot ──────────────────────────────────────────────────
  function start() { show('appView'); connect(); if (location.hash === '#ring') startRing(); if (location.hash === '#files') document.querySelector('[data-tab=files]').click(); }
  const pairSecret = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (pairSecret && !token) { show('pairView'); $('devName').value = guessName(); pair({ secret: pairSecret }); }
  else if (token) start();
  else { show('pairView'); $('devName').value = guessName(); }
})();
