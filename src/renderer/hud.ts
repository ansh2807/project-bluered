import type { BlueRedApi } from '../main/preload.ts';
import { cameraFrames, recorderControl } from './media.ts';
import { voiceprintFromBlob } from './voiceprint.ts';
import { WakeWord } from './wake.ts';

declare global {
  interface Window { bluered: BlueRedApi }
}

type Provider = 'openai' | 'gemini' | 'anthropic';
const api = window.bluered;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const PROVIDER_NAME: Record<Provider, string> = { openai: 'OpenAI (GPT)', gemini: 'Google (Gemini)', anthropic: 'Anthropic (Claude)' };
const KEY_URL: Record<Provider, string> = {
  openai: 'https://platform.openai.com/api-keys',
  gemini: 'https://aistudio.google.com/apikey',
  anthropic: 'https://console.anthropic.com/settings/keys',
};
const MODE_HELP: Record<string, string> = {
  cheapest: 'Always the lowest-cost model that can do the job. Escalates only on failure.',
  balanced: 'Best model per task — Claude for code, Gemini for screens and long docs, a fast model for quick commands — and shifts away from providers running low on budget.',
  quality: 'Strongest model for each task. Cost only breaks ties; budgets still apply.',
};

const chat = $('chat');
const input = $<HTMLTextAreaElement>('input');
const statusEl = $('status');
let settings: any = null;
let busy = false;
let pending: { mimeType: string; base64: string; url: string }[] = [];

// ── tiny, safe markdown ───────────────────────────────────────
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
function md(src: string): string {
  const blocks: string[] = [];
  let s = src.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_m, code) => { blocks.push(`<pre><code>${esc(code.trimEnd())}</code></pre>`); return `\u0000${blocks.length - 1}\u0000`; });
  s = esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank">$2</a>');
  const lines = s.split('\n');
  const out: string[] = [];
  let list: 'ul' | 'ol' | null = null;
  for (const line of lines) {
    const ul = line.match(/^\s*[-*•]\s+(.*)/), ol = line.match(/^\s*\d+[.)]\s+(.*)/);
    const kind = ul ? 'ul' : ol ? 'ol' : null;
    if (kind !== list) { if (list) out.push(`</${list}>`); if (kind) out.push(`<${kind}>`); list = kind; }
    if (kind) out.push(`<li>${(ul ?? ol)![1]}</li>`);
    else if (/^\u0000\d+\u0000$/.test(line.trim())) out.push(line.trim()); // code block: no extra line break
    else if (!line.trim()) { if (out.length && !/<br>$|<\/(ul|ol)>$|\u0000$/.test(out[out.length - 1])) out.push('<br>'); }
    else out.push(line.replace(/^#{1,6}\s+(.*)/, '<strong>$1</strong>') + '<br>');
  }
  if (list) out.push(`</${list}>`);
  return out.join('').replace(/(<br>)+$/, '').replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[+i]);
}

const plain = (s: string) => s.replace(/```[\s\S]*?```/g, ' (code is on screen) ').replace(/[*_`#>]/g, '').replace(/https?:\/\/\S+/g, 'the link').trim();

// ── chat rendering ────────────────────────────────────────────
function scroll() { chat.scrollTop = chat.scrollHeight; }
function hideWelcome() { $('welcome')?.remove(); }

function addUser(text: string, images: { url: string }[]) {
  hideWelcome();
  const el = document.createElement('div');
  el.className = 'msg user';
  el.innerHTML = images.map((i) => `<img class="thumb" src="${i.url}">`).join('') + esc(text).replace(/\n/g, '<br>');
  chat.append(el);
  scroll();
}

function addBotPending() {
  const el = document.createElement('div');
  el.className = 'msg bot';
  el.innerHTML = '<div class="steps"></div><div class="body"><span class="typing"><i></i><i></i><i></i></span></div>';
  chat.append(el);
  scroll();
  return el;
}

function addStep(bubble: HTMLElement, text: string, cls = '') {
  const s = document.createElement('div');
  s.className = `step ${cls}`;
  s.textContent = text;
  bubble.querySelector('.steps')!.append(s);
  scroll();
  return s;
}

const cleanErr = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function toolLabel(name: string, args: Record<string, any>): string {
  const a = args ?? {};
  const map: Record<string, string> = {
    open_app: `Opening ${a.name}`, open_url: `Opening ${a.url}`, web_search: `Searching “${a.query}”`, fetch_webpage: `Reading ${a.url}`,
    search_files: `Looking for “${a.query}”`, open_path: `Opening ${a.path}`, read_text_file: `Reading ${a.path}`, write_text_file: `Saving ${a.path}`,
    list_folder: `Listing ${a.path}`, look_at_screen: 'Looking at your screen', set_volume: `Volume → ${a.level}`, set_brightness: `Brightness → ${a.level}`,
    media_control: `Media: ${a.action}`, set_reminder: 'Setting a reminder', power_action: `Power: ${a.action}`, system_status: 'Checking system status',
    clipboard_read: 'Reading clipboard', clipboard_write: 'Copying to clipboard', get_datetime: 'Checking the time', list_reminders: 'Checking reminders',
    remember: `Remembering ${a.name}`, recall: `Checking memory for “${a.query}”`, forget: 'Forgetting',
    send_whatsapp: `WhatsApp → ${a.to}`, check_email: 'Checking email', read_email: 'Reading email', send_email: `Emailing ${a.to}`,
    start_research: `Starting research: ${a.topic}`, start_coding_project: `Starting coding agent: ${a.name ?? 'project'}`, list_jobs: 'Checking jobs', cancel_job: 'Cancelling job',
  };
  return map[name] ?? name.replace(/_/g, ' ');
}

// ── asking ────────────────────────────────────────────────────
async function send(text: string, fromVoice = false, voiceProfile?: number[] | null) {
  text = text.trim();
  if ((!text && !pending.length) || busy) return;
  busy = true;
  $<HTMLButtonElement>('btnSend').disabled = true;
  const images = pending;
  pending = [];
  renderAttachments();
  addUser(text, images);
  input.value = '';
  autosize();
  const bubble = addBotPending();
  const steps = new Map<string, HTMLElement>();
  statusEl.textContent = 'Routing…';

  const off = api.onEvent((ev: any) => {
    if (ev.type === 'route') {
      statusEl.textContent = `${ev.label} · ${ev.reason}`;
    } else if (ev.type === 'fallback') {
      addStep(bubble, `${ev.from} unavailable (${ev.error.split(':')[0]}) — switching`, 'warn');
    } else if (ev.type === 'tool') {
      steps.set(ev.name, addStep(bubble, toolLabel(ev.name, ev.args)));
    } else if (ev.type === 'tool_done') {
      steps.get(ev.name)?.classList.add('done');
    }
  });

  try {
    const r = await api.ask(text || 'What is in this image?', images.map(({ mimeType, base64 }) => ({ mimeType, base64 })), voiceProfile ?? undefined);
    const body = bubble.querySelector('.body')!;
    body.innerHTML = md(r.text || 'Done.');
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `${r.guest ? '<span class="badge guest">guest</span>' : ''}<span class="badge"><span class="dot ${r.provider}"></span>${esc(r.label)}</span><span>${r.category.replace('_', ' ')}</span><span>$${r.costUsd < 0.0001 ? r.costUsd.toFixed(6) : r.costUsd.toFixed(4)}</span>`;
    bubble.append(meta);
    statusEl.textContent = '';
    if (fromVoice && settings?.voiceReplies) speak(r.text);
  } catch (e) {
    bubble.classList.add('error');
    bubble.querySelector('.body')!.innerHTML = esc(cleanErr(e)).replace(/\n/g, '<br>');
    statusEl.textContent = '';
  } finally {
    off();
    busy = false;
    $<HTMLButtonElement>('btnSend').disabled = false;
    scroll();
    input.focus();
  }
}

// ── speech out ────────────────────────────────────────────────
function speak(text: string) {
  const t = plain(text);
  if (!t) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(t.slice(0, 600));
  const voices = speechSynthesis.getVoices();
  const pv = persona?.voice;
  u.voice = (pv && voices.find((v) => pv.prefer.some((n: string) => v.name.includes(n)) && /^en/i.test(v.lang)))
    ?? voices.find((v) => /en-IN/i.test(v.lang)) ?? voices.find((v) => /en-(US|GB)/i.test(v.lang) && /natural|neural|aria|jenny/i.test(v.name)) ?? null;
  u.rate = pv?.rate ?? 1.05;
  u.pitch = pv?.pitch ?? 1;
  wake.pause(true);
  u.onend = u.onerror = () => { if (!recorder) wake.pause(false); };
  speechSynthesis.speak(u);
}
api.onSpeak((t: string) => speak(t));
let persona: any = null;
api.onPersona((p: any) => { persona = p; statusEl.textContent = `${p.name} is here. ${p.greeting}`; document.documentElement.style.setProperty('--accent', p.accent); });

// ── requests from the main process (camera, screen recorder) ──
api.onUiRequest(async (req: any) => {
  try {
    let data: unknown;
    if (req.kind === 'camera') {
      statusEl.textContent = 'Using the camera…';
      data = await cameraFrames(req.payload.count);
      statusEl.textContent = '';
    } else if (req.kind === 'recorder') {
      data = await recorderControl(req.payload.action, req.payload.audio !== false, (b) => api.recChunk(b));
    } else throw new Error(`Unknown request ${req.kind}`);
    api.uiRespond(req.id, true, data);
  } catch (e) {
    statusEl.textContent = '';
    api.uiRespond(req.id, false, cleanErr(e));
  }
});
api.onRecState((s: string) => setRec(s));
function setRec(state: string) {
  const r = document.getElementById('recDot');
  if (r) { r.classList.toggle('hidden', state === 'idle'); r.textContent = state === 'paused' ? 'PAUSED' : 'REC'; }
}

// ── phone companion: pairing card + "phone is viewing" banner ──
api.onPairing((info: any) => {
  const card = $('pairCard');
  if (!info) { card.classList.add('hidden'); return; }
  ($('pairQr') as HTMLImageElement).src = info.qr;
  $('pairPin').textContent = info.pin.replace(/(\d{3})(\d{3})/, '$1 $2');
  $('pairCa').textContent = info.caUrl;
  openPanel('pairCard');
});
api.onViewing((on: boolean) => $('viewBanner').classList.toggle('hidden', !on));
api.onScheduled((s: any) => {
  hideWelcome();
  const el = addBotPending();
  el.querySelector('.body')!.innerHTML = `<strong>${s.kind === 'briefing' ? 'Daily briefing' : s.kind === 'macro' ? `Macro “${esc(s.text)}”` : 'Scheduled task'}:</strong><br>${md(s.result ?? '')}`;
});
api.onReminder((r: any) => { hideWelcome(); const el = addBotPending(); el.querySelector('.body')!.innerHTML = `<strong>Reminder:</strong> ${esc(r.text)}`; });

// ── speech in: record until silence, then transcribe ─────────
let recorder: MediaRecorder | null = null;
async function startListening() {
  if (recorder || busy) return;
  speechSynthesis.cancel();
  wake.pause(true);
  const mic = $('btnMic');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    wake.pause(false);
    statusEl.textContent = 'Microphone blocked — allow it in Windows Settings → Privacy → Microphone.';
    return;
  }
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const rec = new MediaRecorder(stream, { mimeType: mime });
  recorder = rec;
  const chunks: Blob[] = [];
  const started = performance.now();
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  // Silence detection: stop ~1.4s after the user stops talking (max 30s).
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  let heard = false, quietSince = performance.now();
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const rms = Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length);
    const now = performance.now();
    if (rms > 0.02) { heard = true; quietSince = now; }
    if ((heard && now - quietSince > 1400) || now - started > 30_000 || (!heard && now - started > 7000)) stopListening();
  }, 100);

  rec.onstop = async () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    recorder = null;
    $('shell').classList.remove('listening');
    mic.classList.remove('rec');
    if (!heard || !chunks.length) { statusEl.textContent = 'Didn\'t catch anything.'; wake.pause(false); return; }
    mic.classList.add('busy');
    statusEl.textContent = 'Transcribing…';
    try {
      const blob = new Blob(chunks, { type: mime });
      const [text, profile] = await Promise.all([
        api.transcribe(await blob.arrayBuffer(), mime, (performance.now() - started) / 1000) as Promise<string>,
        voiceprintFromBlob(blob),
      ]);
      statusEl.textContent = '';
      if (text) send(text, true, profile);
      else statusEl.textContent = 'Didn\'t catch anything.';
    } catch (e) {
      statusEl.textContent = cleanErr(e);
    } finally {
      mic.classList.remove('busy');
      if (!speechSynthesis.speaking) wake.pause(false);
    }
  };
  rec.start(250);
  mic.classList.add('rec');
  $('shell').classList.add('listening');
  statusEl.textContent = 'Listening…';
}
function stopListening() { if (recorder?.state === 'recording') recorder.stop(); }

$('btnMic').addEventListener('click', () => (recorder ? stopListening() : startListening()));
api.onListen(() => (recorder ? stopListening() : startListening()));

// ── composer ──────────────────────────────────────────────────
function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; }
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input.value); }
  if (e.key === 'Escape') { if (busy) api.cancel(); else api.hide(); }
});
$('btnSend').addEventListener('click', () => send(input.value));
chat.addEventListener('click', (e) => {
  const q = (e.target as HTMLElement).closest<HTMLElement>('[data-q]')?.dataset.q;
  if (q) send(q);
});

function addImageFile(file: File) {
  if (!file.type.startsWith('image/') || pending.length >= 4) return;
  const reader = new FileReader();
  reader.onload = () => {
    const url = String(reader.result);
    pending.push({ mimeType: file.type, base64: url.split(',')[1], url });
    renderAttachments();
  };
  reader.readAsDataURL(file);
}
function renderAttachments() {
  const box = $('attachments');
  box.innerHTML = pending.map((p, i) => `<div class="att"><img src="${p.url}"><button data-rm="${i}">✕</button></div>`).join('');
}
$('attachments').addEventListener('click', (e) => {
  const i = (e.target as HTMLElement).dataset.rm;
  if (i !== undefined) { pending.splice(+i, 1); renderAttachments(); }
});
input.addEventListener('paste', (e) => { for (const it of e.clipboardData?.files ?? []) addImageFile(it); });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); for (const f of e.dataTransfer?.files ?? []) addImageFile(f); });

// ── header buttons ────────────────────────────────────────────
$('btnHide').addEventListener('click', () => api.hide());
$('btnNew').addEventListener('click', async () => {
  if (busy) return;
  await api.reset();
  chat.innerHTML = '';
  statusEl.textContent = 'New chat started.';
});
$('btnPin').addEventListener('click', (e) => {
  const b = e.currentTarget as HTMLElement;
  const on = b.getAttribute('aria-pressed') !== 'true';
  b.setAttribute('aria-pressed', String(on));
  api.pin(on);
});
const MODES = ['cheapest', 'balanced', 'quality'];
$('modeChip').addEventListener('click', async () => {
  const next = MODES[(MODES.indexOf(settings.routingMode) + 1) % MODES.length];
  settings = await api.saveSettings({ routingMode: next });
  renderModeChip();
});
function renderModeChip() {
  const m = settings.routingMode as string;
  const pinned = settings.models.find((x: any) => x.id === settings.pinnedModel);
  $('modeChip').textContent = pinned ? `Pinned: ${pinned.label}` : m[0].toUpperCase() + m.slice(1);
}

function openPanel(id: string) {
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('hidden', p.id !== id));
}
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('.panel')!.classList.add('hidden')));

// ── settings panel ────────────────────────────────────────────
let draftMode = 'balanced';
function renderSettings() {
  $<HTMLInputElement>('setName').value = settings.userName;
  $<HTMLInputElement>('setVoice').checked = settings.voiceReplies;
  $<HTMLInputElement>('setWake').checked = settings.wakeWord;
  $<HTMLInputElement>('setAutostart').checked = settings.startWithWindows;
  $<HTMLInputElement>('setEmail').value = settings.email?.address ?? '';
  $<HTMLInputElement>('setEmailPass').value = '';
  $<HTMLInputElement>('setEmailPass').placeholder = settings.email?.hasPassword ? 'App password saved — paste to replace' : 'App password (16 letters)';
  $('emailResult').textContent = '';
  $('wakeStatus').textContent = wake.running ? 'Listening for “Hey BlueRed”.' : '';
  draftPersona = settings.persona ?? 'blue';
  renderPersonas();
  $<HTMLInputElement>('setPhone').checked = !!settings.phoneEnabled;
  renderPhones();
  $<HTMLInputElement>('setYtId').value = settings.youtube?.clientId ?? '';
  $<HTMLInputElement>('setYtSecret').value = '';
  $<HTMLInputElement>('setYtSecret').placeholder = settings.youtube?.hasSecret ? 'Client secret saved — paste to replace' : 'Client secret';
  $('ytResult').textContent = settings.youtube?.linked ? 'Channel linked ✓' : '';
  draftMode = settings.routingMode;
  syncSeg();
  const pin = $<HTMLSelectElement>('setPin');
  pin.innerHTML = `<option value="">Auto (recommended)</option>` + settings.models.map((m: any) => `<option value="${esc(m.id)}">${esc(m.label)} — $${m.inputPrice}/$${m.outputPrice} per 1M</option>`).join('');
  pin.value = settings.pinnedModel ?? '';
  $('providerCards').innerHTML = (['anthropic', 'openai', 'gemini'] as Provider[]).map((p) => {
    const s = settings.providers[p];
    return `<div class="card" data-p="${p}">
      <div class="card-head"><strong><span class="badge"><span class="dot ${p}"></span></span>${PROVIDER_NAME[p]}</strong>
        <button class="small-btn" data-test="${p}">Test</button></div>
      <div class="row">
        <input type="password" data-key placeholder="${s.hasKey ? `Saved key ${s.keyHint}${s.fromEnv ? ' (from .env)' : ''} — paste to replace` : 'Paste API key'}" autocomplete="off" />
        <div class="money"><input type="number" min="0" step="1" data-budget value="${s.monthlyBudgetUsd}" title="Monthly budget in USD (0 = no limit)" /></div>
      </div>
      <label class="toggle"><input type="checkbox" data-free ${s.freeTier ? 'checked' : ''} /><span>Free-tier key (treat as no cost)</span></label>
      <div class="test-result" data-result><a href="${KEY_URL[p]}" target="_blank">Get a key</a> · monthly budget in USD, 0 = no limit</div>
    </div>`;
  }).join('');
}
function syncSeg() {
  document.querySelectorAll<HTMLElement>('#setMode button').forEach((b) => b.classList.toggle('on', b.dataset.v === draftMode));
  $('modeHelp').textContent = MODE_HELP[draftMode];
}
$('setMode').addEventListener('click', (e) => {
  const v = (e.target as HTMLElement).dataset.v;
  if (v) { draftMode = v; syncSeg(); }
});
$('providerCards').addEventListener('click', async (e) => {
  const p = (e.target as HTMLElement).dataset.test;
  if (!p) return;
  const card = (e.target as HTMLElement).closest('.card')!;
  const res = card.querySelector<HTMLElement>('[data-result]')!;
  const key = card.querySelector<HTMLInputElement>('[data-key]')!.value.trim();
  if (key) settings = await api.saveSettings({ providers: { [p]: { key } } });
  res.className = 'test-result';
  res.textContent = 'Testing…';
  const r = await api.testProvider(p);
  res.className = `test-result ${r.ok ? 'ok' : 'bad'}`;
  res.textContent = r.message;
});
$('btnSaveSettings').addEventListener('click', async () => {
  const providers: Record<string, any> = {};
  document.querySelectorAll<HTMLElement>('#providerCards .card').forEach((c) => {
    const key = c.querySelector<HTMLInputElement>('[data-key]')!.value.trim();
    providers[c.dataset.p!] = {
      ...(key ? { key } : {}),
      monthlyBudgetUsd: parseFloat(c.querySelector<HTMLInputElement>('[data-budget]')!.value) || 0,
      freeTier: c.querySelector<HTMLInputElement>('[data-free]')!.checked,
    };
  });
  settings = await api.saveSettings({
    userName: $<HTMLInputElement>('setName').value,
    routingMode: draftMode,
    voiceReplies: $<HTMLInputElement>('setVoice').checked,
    wakeWord: $<HTMLInputElement>('setWake').checked,
    startWithWindows: $<HTMLInputElement>('setAutostart').checked,
    pinnedModel: $<HTMLSelectElement>('setPin').value || null,
    email: emailPatch(),
    persona: draftPersona,
    phoneEnabled: $<HTMLInputElement>('setPhone').checked,
    youtube: ytPatch(),
    providers,
  });
  syncWake();
  renderModeChip();
  const wn = document.getElementById('welcomeName');
  if (wn) wn.textContent = settings.userName || 'there';
  $('panelSettings').classList.add('hidden');
  statusEl.textContent = 'Settings saved.';
});
$('btnSettings').addEventListener('click', async () => {
  settings = await api.getSettings();
  renderSettings();
  openPanel('panelSettings');
});

// ── usage panel ───────────────────────────────────────────────
const STATE_LABEL: Record<string, string> = { ok: 'ready', cooldown: 'cooling down', budget_exhausted: 'budget used up', no_key: 'no key' };
$('btnUsage').addEventListener('click', async () => {
  const { ledger, health } = await api.getUsage();
  const total = Object.values(ledger.spend as Record<string, number>).reduce((a, b) => a + b, 0);
  const label = (id: string) => settings.models.find((m: any) => m.id === id)?.label ?? id;
  $('usageBody').innerHTML = `
    <div class="u-total"><div><b>$${total.toFixed(3)}</b><div class="fine">${ledger.requests} requests in ${ledger.month}</div></div></div>
    ${health.map((h: any) => {
      const pct = h.budgetUsd > 0 ? Math.min(100, (h.spentUsd / h.budgetUsd) * 100) : 0;
      return `<div class="u-prov">
        <div class="u-line"><span><span class="badge"><span class="dot ${h.provider}"></span>${PROVIDER_NAME[h.provider as Provider]}</span></span>
          <span class="state ${h.status}" title="${esc(h.detail ?? '')}">${STATE_LABEL[h.status]}</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="u-line fine"><span>$${h.spentUsd.toFixed(4)} spent</span><span>${h.budgetUsd > 0 ? `of $${h.budgetUsd}` : 'no limit'}</span></div>
      </div>`;
    }).join('')}
    <h3>Recent</h3>
    <div class="recent">${ledger.recent.slice(0, 20).map((r: any) => `<div><span>${new Date(r.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span><span>${esc(label(r.model))} · ${r.category.replace('_', ' ')}</span><span>$${r.costUsd.toFixed(4)}</span></div>`).join('') || '<p class="fine">Nothing yet.</p>'}</div>`;
  openPanel('panelUsage');
});

// ── boot ──────────────────────────────────────────────────────
(async () => {
  settings = await api.getSettings();
  const info = await api.info();
  $('hotkeyHint').textContent = info.hotkey;
  $('welcomeName').textContent = settings.userName || 'there';
  renderModeChip();
  const anyKey = Object.values(settings.providers).some((p: any) => p.hasKey);
  if (!anyKey) { renderSettings(); $('panelSettings').classList.remove('hidden'); }
  speechSynthesis.getVoices(); // warm up voice list
  input.focus();
  syncWake();
  refreshJobBadge();
})();

// ── wake word ─────────────────────────────────────────────────
const wake = new WakeWord(() => {
  if (busy || recorder) return;
  api.show();
  startListening();
});
api.onWakeProgress((p: number) => {
  $('wakeStatus').innerHTML = `Downloading the offline voice model… ${Math.round(p * 100)}%<div class="progress"><i style="width:${p * 100}%"></i></div>`;
});
async function syncWake() {
  const dot = $('wakeDot');
  if (!settings?.wakeWord) { wake.stop(); dot.classList.add('hidden'); return; }
  if (wake.running) return;
  try {
    statusEl.textContent = 'Preparing wake word…';
    await api.ensureWakeModel();
    await wake.start();
    dot.classList.remove('hidden');
    $('wakeStatus').textContent = 'Listening for “Hey BlueRed”.';
    statusEl.textContent = 'Say “Hey BlueRed” any time.';
  } catch (e) {
    dot.classList.add('hidden');
    const msg = cleanErr(e);
    $('wakeStatus').textContent = `Wake word unavailable: ${msg}`;
    statusEl.textContent = 'Wake word unavailable — see Settings.';
  }
}

// ── email settings ────────────────────────────────────────────
function emailPatch() {
  const address = $<HTMLInputElement>('setEmail').value.trim();
  const password = $<HTMLInputElement>('setEmailPass').value.trim();
  if (!address) return settings.email ? null : undefined;
  return { address, ...(password ? { password } : {}) };
}
$('btnTestEmail').addEventListener('click', async () => {
  const res = $('emailResult');
  const patch = emailPatch();
  if (!patch) { res.className = 'test-result bad'; res.textContent = 'Enter your email address first.'; return; }
  settings = await api.saveSettings({ email: patch });
  res.className = 'test-result';
  res.textContent = 'Connecting…';
  const r = await api.testEmail();
  res.className = `test-result ${r.ok ? 'ok' : 'bad'}`;
  res.textContent = r.message;
});

// ── jobs panel ────────────────────────────────────────────────
const JOB_STATE: Record<string, string> = { running: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled' };
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t).toLocaleDateString('en-IN');
};
function jobCard(j: any): string {
  const log = j.status === 'running' ? `<div class="job-log">${[...j.log].slice(-5).reverse().map((l: string) => `<div>${esc(l)}</div>`).join('')}</div>` : '';
  const summary = j.status !== 'running' && j.summary ? `<div class="job-summary">${esc(j.summary)}</div>` : '';
  const actions = [
    j.status === 'running' ? `<button class="small-btn" data-cancel="${j.id}">Cancel</button>` : '',
    j.output && j.status === 'done' ? `<button class="small-btn" data-open="${j.id}">${j.kind === 'research' ? 'Open report' : 'Open folder'}</button>` : '',
  ].join('');
  return `<div class="job" data-job="${j.id}">
    <div class="job-head"><div style="min-width:0"><div class="job-kind">${j.kind}</div><div class="job-title" title="${esc(j.title)}">${esc(j.title)}</div></div><span class="state ${JOB_STATE[j.status]}">${j.status}</span></div>
    ${log}${summary}
    <div class="job-actions">${actions}<span class="fine">${ago(j.started)} · $${j.costUsd.toFixed(3)}</span></div>
  </div>`;
}
async function renderJobs() {
  const jobs = await api.listJobs();
  $('jobsBody').innerHTML = jobs.length ? jobs.map(jobCard).join('') : '<p class="fine">No jobs yet. Try “research the best laptops under 60k and write a report” or “build me a Flask todo app”.</p>';
}
async function refreshJobBadge() {
  const n = (await api.listJobs()).filter((j: any) => j.status === 'running').length;
  const c = $('jobCount');
  c.textContent = String(n);
  c.classList.toggle('hidden', !n);
}
$('btnJobs').addEventListener('click', async () => { await renderJobs(); openPanel('panelJobs'); });
$('panelJobs').addEventListener('click', async (e) => {
  const t = e.target as HTMLElement;
  if (t.dataset.cancel) await api.cancelJob(t.dataset.cancel);
  if (t.dataset.open) await api.openJob(t.dataset.open);
  if (t.dataset.folder) await api.openFolder(t.dataset.folder as any);
});
api.onJob((j: any) => {
  refreshJobBadge();
  if (!$('panelJobs').classList.contains('hidden')) {
    const el = document.querySelector(`[data-job="${j.id}"]`);
    if (el) el.outerHTML = jobCard(j); else renderJobs();
  }
  if (j.status === 'done' || j.status === 'failed') {
    hideWelcome();
    const b = addBotPending();
    b.querySelector('.body')!.innerHTML = `<strong>${j.status === 'done' ? 'Finished' : 'Failed'}:</strong> ${esc(j.title)}<br>${md((j.summary ?? '').slice(0, 600))}`;
    if (j.output && j.status === 'done') {
      const btn = document.createElement('button');
      btn.className = 'small-btn';
      btn.style.marginTop = '8px';
      btn.textContent = j.kind === 'research' ? 'Open report' : 'Open folder';
      btn.onclick = () => api.openJob(j.id);
      b.append(btn);
    }
    scroll();
  }
});

// ── memory panel ──────────────────────────────────────────────
async function renderMemory() {
  const items = await api.listMemory();
  $('memoryBody').innerHTML = items.length
    ? items.map((m: any) => `<div class="mem"><span class="tag">${m.kind}</span><div class="body"><strong>${esc(m.name)}</strong>${m.details ? ` — ${esc(m.details)}` : ''}${m.phone || m.email ? `<small>${[m.phone && '+' + m.phone, m.email].filter(Boolean).map((x: string) => esc(x)).join(' · ')}</small>` : ''}</div><button data-del="${m.id}" title="Forget">✕</button></div>`).join('')
    : '<p class="fine">Nothing remembered yet.</p>';
}
$('btnMemory').addEventListener('click', async () => { await renderMemory(); openPanel('panelMemory'); });
$('memoryBody').addEventListener('click', async (e) => {
  const id = (e.target as HTMLElement).dataset.del;
  if (id) { await api.deleteMemory(id); renderMemory(); }
});
$('btnAddMem').addEventListener('click', async () => {
  const name = $<HTMLInputElement>('memName').value.trim();
  if (!name) return;
  await api.addMemory({
    kind: $<HTMLSelectElement>('memKind').value, name,
    details: $<HTMLInputElement>('memDetails').value.trim() || undefined,
    phone: $<HTMLInputElement>('memPhone').value.trim() || undefined,
    email: $<HTMLInputElement>('memEmail').value.trim() || undefined,
  });
  for (const id of ['memName', 'memDetails', 'memPhone', 'memEmail']) $<HTMLInputElement>(id).value = '';
  renderMemory();
});

// ── personas / phone / YouTube settings ───────────────────────
let personaList: any[] = [];
let draftPersona = 'blue';
async function renderPersonas() {
  if (!personaList.length) personaList = await api.personas();
  const seg = $('setPersona');
  seg.innerHTML = personaList.map((p) => `<button data-p="${p.id}" class="${p.id === draftPersona ? 'on' : ''}">${esc(p.name)}</button>`).join('');
  $('personaHelp').textContent = personaList.find((p) => p.id === draftPersona)?.greeting ?? '';
}
$('setPersona').addEventListener('click', (e) => {
  const id = (e.target as HTMLElement).dataset.p;
  if (id) { draftPersona = id; renderPersonas(); }
});
async function renderPhones() {
  const s = await api.phoneStatus();
  $('phoneList').innerHTML = s.paired.length
    ? s.paired.map((p: any) => `<div class="phone-row"><span>${esc(p.name)} · ${p.online ? '<b style="color:var(--ok)">online</b>' : 'offline'}</span><button class="small-btn" data-unpair="${p.id}">Remove</button></div>`).join('')
    : (s.enabled ? `Running at ${esc(s.url ?? '')}. No phones paired yet.` : 'Off.');
}
$('phoneList').addEventListener('click', async (e) => {
  const id = (e.target as HTMLElement).dataset.unpair;
  if (id) { await api.phoneUnpair(id); renderPhones(); }
});
$('btnPair').addEventListener('click', async () => {
  $<HTMLInputElement>('setPhone').checked = true;
  settings = await api.saveSettings({ phoneEnabled: true });
  try { await api.phonePair(); } catch (e) { $('phoneList').textContent = cleanErr(e); }
});
$('pairClose').addEventListener('click', () => $('pairCard').classList.add('hidden'));
function ytPatch() {
  const clientId = $<HTMLInputElement>('setYtId').value.trim();
  const clientSecret = $<HTMLInputElement>('setYtSecret').value.trim();
  if (!clientId && !clientSecret) return undefined;
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}
$('btnYt').addEventListener('click', async () => {
  const patch = ytPatch();
  if (patch) settings = await api.saveSettings({ youtube: patch });
  const res = $('ytResult');
  res.className = 'test-result';
  res.textContent = 'Opening Google sign-in in your browser…';
  const r = await api.youtubeConnect();
  res.className = `test-result ${r.ok ? 'ok' : 'bad'}`;
  res.textContent = r.message;
});
api.info().then((i: any) => { if (i.persona) persona = i.persona; });
