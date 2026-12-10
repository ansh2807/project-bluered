import type { BlueRedApi } from '../main/preload.ts';
import { cameraFrames, recorderControl } from './media.ts';
import { Orb, type OrbState } from './orb.ts';
import { voiceprintFromBlob } from './voiceprint.ts';
import { WakeWord } from './wake.ts';

declare global {
  interface Window { bluered: BlueRedApi }
}

// ── theme (applied first so the page paints in the right colours) ──
const THEME_KEY = 'bluered.theme';
const applyTheme = (t: string) => {
  document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
  document.getElementById('btnTheme')?.setAttribute('aria-pressed', String(t === 'dark'));
};
applyTheme(localStorage.getItem(THEME_KEY) ?? 'light');

type Provider = 'openai' | 'gemini' | 'anthropic';
const api = window.bluered;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ── data: providers, suggestions, shortcuts (every list is rendered from one array) ──
const PROVIDERS: { id: Provider; name: string; short: string; keyUrl: string }[] = [
  { id: 'anthropic', name: 'Anthropic (Claude)', short: 'Claude', keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'openai', name: 'OpenAI (GPT)', short: 'GPT', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'gemini', name: 'Google (Gemini)', short: 'Gemini', keyUrl: 'https://aistudio.google.com/apikey' },
];
const providerOf = (id: string) => PROVIDERS.find((p) => p.id === id);
const PROVIDER_NAME = (id: string) => providerOf(id)?.name ?? id;

const SUGGESTIONS: { q: string; label: string; tint: string; icon: string }[] = [
  { q: 'Open YouTube and play Believer', label: 'Play Believer on YouTube', tint: '#ef4444', icon: '<path d="M8 5v14l11-7z"/>' },
  { q: "What's on my screen right now?", label: "What's on my screen?", tint: '#3b82f6', icon: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>' },
  { q: 'Find my latest invoice PDF in Downloads', label: 'Find a file', tint: '#8b5cf6', icon: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>' },
  { q: 'Remind me in 30 minutes to drink water', label: 'Set a reminder', tint: '#f59e0b', icon: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M5 3L2 6M19 3l3 3"/>' },
  { q: 'Write a Python script that renames photos by date taken', label: 'Write some code', tint: '#10b981', icon: '<path d="M8 8l-5 4 5 4M16 8l5 4-5 4M14 4l-4 16"/>' },
  { q: 'Research the best budget EVs in India and compare them', label: 'Research something', tint: '#ec4899', icon: '<path d="M4 19V5a2 2 0 0 1 2-2h12v18H6a2 2 0 0 1-2-2zM8 7h6M8 11h6"/>' },
];

interface Shortcut { keys: string[]; label: string; combo?: string; run?: () => void }
const SHORTCUTS: Shortcut[] = [
  { keys: ['Ctrl', 'Shift', 'Space'], label: 'Talk to BlueRed from anywhere' },
  { keys: ['Enter'], label: 'Send message' },
  { keys: ['Shift', 'Enter'], label: 'New line' },
  { keys: ['Esc'], label: 'Close panel · stop · hide' },
  { keys: ['Ctrl', 'N'], label: 'New chat', combo: 'ctrl+n', run: () => newChat() },
  { keys: ['Ctrl', 'L'], label: 'Focus the message box', combo: 'ctrl+l', run: () => input.focus() },
  { keys: ['Ctrl', ','], label: 'Settings', combo: 'ctrl+,', run: () => $('btnSettings').click() },
  { keys: ['Ctrl', 'J'], label: 'Background jobs', combo: 'ctrl+j', run: () => $('btnJobs').click() },
  { keys: ['Ctrl', 'M'], label: 'Memory', combo: 'ctrl+m', run: () => $('btnMemory').click() },
  { keys: ['Ctrl', 'U'], label: 'Usage & credits', combo: 'ctrl+u', run: () => $('btnUsage').click() },
  { keys: ['Ctrl', 'D'], label: 'Toggle dark mode', combo: 'ctrl+d', run: () => toggleTheme() },
  { keys: ['Ctrl', 'P'], label: 'Pause / resume listening', combo: 'ctrl+p', run: () => setListeningPaused(!listeningPaused) },
  { keys: ['Ctrl', '/'], label: 'Show these shortcuts', combo: 'ctrl+/', run: () => openPanel('panelKeys') },
];

const MODE_HELP: Record<string, string> = {
  cheapest: 'Always the lowest-cost model that can do the job. Escalates only on failure.',
  balanced: 'Best model per task — Claude for code, Gemini for screens and long docs, a fast model for quick commands — and shifts away from providers running low on budget.',
  quality: 'Strongest model for each task. Cost only breaks ties; budgets still apply.',
};

const ICON = {
  info: '<svg viewBox="0 0 24 24"><path d="M12 8h.01M12 11v6"/></svg>',
  ok: '<svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 7v6M12 17h.01"/></svg>',
  bad: '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

const chat = $('chat');
const input = $<HTMLTextAreaElement>('input');
const shell = $('shell');
const statusText = $('statusText');
let settings: any = null;
let busy = false;
let pending: { mimeType: string; base64: string; url: string }[] = [];
const welcomeTpl = $('welcome').cloneNode(true) as HTMLElement;

const status = (t: string) => { statusText.textContent = t; };

// ── living orb + assistant state ──────────────────────────────
const orb = new Orb();
orb.attach($<HTMLCanvasElement>('miniOrb'));
let listening = false, transcribing = false, speakingNow = false, listeningPaused = false;
let appVersion = '';
function refreshState() {
  const s: OrbState = listening ? 'listening' : (transcribing || busy) ? 'thinking' : speakingNow ? 'speaking' : listeningPaused ? 'paused' : 'idle';
  shell.dataset.state = s;
  orb.setState(s);
}

// ── toasts (one array, reconciled into the DOM) ──────────────
type ToastKind = 'info' | 'ok' | 'warn' | 'bad';
interface Toast { id: number; text: string; kind: ToastKind; leaving?: boolean; onClick?: () => void }
let toasts: Toast[] = [];
let toastSeq = 0;
function toast(text: string, kind: ToastKind = 'info', ms = 3200, onClick?: () => void) {
  const t: Toast = { id: ++toastSeq, text, kind, onClick };
  toasts = [...toasts.slice(-2), t];
  renderToasts();
  setTimeout(() => dismissToast(t.id), ms);
}
function dismissToast(id: number) {
  const t = toasts.find((x) => x.id === id);
  if (!t || t.leaving) return;
  t.leaving = true;
  renderToasts();
  setTimeout(() => { toasts = toasts.filter((x) => x.id !== id); renderToasts(); }, 260);
}
function renderToasts() {
  const box = $('toasts');
  const existing = new Map([...box.children].map((c) => [(c as HTMLElement).dataset.id, c as HTMLElement]));
  for (const t of toasts) {
    let el = existing.get(String(t.id));
    if (!el) {
      el = document.createElement('div');
      el.dataset.id = String(t.id);
      el.setAttribute('role', t.kind === 'bad' ? 'alert' : 'status');
      el.innerHTML = `<span class="ti" aria-hidden="true">${ICON[t.kind]}</span><span></span>`;
      el.lastElementChild!.textContent = t.text;
      el.addEventListener('click', () => { t.onClick?.(); dismissToast(t.id); });
    }
    el.className = `toast ${t.kind}${t.onClick ? ' clickable' : ''}${t.leaving ? ' out' : ''}`;
    box.append(el);
    existing.delete(String(t.id));
  }
  existing.forEach((el) => el.remove());
}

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
const money = (n: number) => `$${n < 0.0001 ? n.toFixed(6) : n.toFixed(4)}`;
/** Model chip coloured by provider. With an explanation it becomes a button that reveals "why this model". */
const providerChip = (provider: string, label: string, why?: string) => why
  ? `<button class="badge pv pv-${esc(provider)} why-btn" title="${esc(why)}" aria-expanded="false" aria-label="${esc(label)} — why this model?"><span class="dot"></span>${esc(label)}<svg class="info" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg></button>`
  : `<span class="badge pv pv-${esc(provider)}"><span class="dot"></span>${esc(label)}</span>`;
const whyBox = (why?: string) => (why ? `<div class="why hidden">${esc(why)}</div>` : '');
// streamed replies: delta text arrives on a separate channel (optional — older preloads don't have it)
const onDelta: ((cb: (t: string) => void) => () => void) | undefined = (api as any).onDelta;

// ── chat rendering ────────────────────────────────────────────
function scroll() { chat.scrollTop = chat.scrollHeight; }
function hideWelcome() { $('welcome')?.remove(); }
function showWelcome() {
  if (document.getElementById('welcome')) return;
  const w = welcomeTpl.cloneNode(true) as HTMLElement;
  chat.append(w);
  $('welcomeName').textContent = settings?.userName || 'there';
  if (hotkey) $('hotkeyHint').textContent = hotkey;
  renderSuggestions();
  orb.attach($<HTMLCanvasElement>('heroOrb'));
}
function renderSuggestions() {
  const box = document.getElementById('suggest');
  if (!box) return;
  box.innerHTML = SUGGESTIONS.map((s, i) =>
    `<button data-q="${esc(s.q)}" style="--i:${i};--tc:${s.tint}"><span class="ico" aria-hidden="true"><svg viewBox="0 0 24 24">${s.icon}</svg></span>${esc(s.label)}</button>`).join('');
}

/** Swap in finished HTML with a soft top-to-bottom reveal, like the text is streaming in. */
function reveal(body: Element, html: string) {
  const el = body as HTMLElement;
  el.innerHTML = html;
  el.classList.remove('reveal');
  el.style.setProperty('--rd', `${Math.min(1.6, Math.max(0.45, el.textContent!.length / 500))}s`);
  void el.offsetWidth;
  el.classList.add('reveal');
}

function addUser(text: string, images: { url: string }[]) {
  hideWelcome();
  const el = document.createElement('div');
  el.className = 'msg user';
  el.innerHTML = images.map((i) => `<img class="thumb" src="${i.url}" alt="Attached image">`).join('') + esc(text).replace(/\n/g, '<br>');
  chat.append(el);
  scroll();
}

function addBotPending() {
  const el = document.createElement('div');
  el.className = 'msg bot';
  el.setAttribute('aria-busy', 'true');
  el.innerHTML = '<div class="route"></div><div class="steps"></div><div class="body"><span class="typing"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="shimmer">Thinking…</span></span></div>';
  chat.append(el);
  scroll();
  return el;
}

/** A finished assistant-side message (reminders, scheduled tasks, job results). */
function addBot(html: string, cls = 'notice') {
  hideWelcome();
  const el = document.createElement('div');
  el.className = `msg bot ${cls}`;
  el.innerHTML = '<div class="body"></div>';
  chat.append(el);
  reveal(el.firstElementChild!, html);
  scroll();
  return el;
}

function addStep(bubble: HTMLElement, text: string, cls = '') {
  const s = document.createElement('div');
  s.className = `step ${cls}`;
  s.textContent = text;
  bubble.querySelector('.steps')!.append(s);
  const label = bubble.querySelector('.shimmer');
  if (label) label.textContent = `${text}…`;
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
  refreshState();
  $<HTMLButtonElement>('btnSend').disabled = true;
  const images = pending;
  pending = [];
  renderAttachments();
  addUser(text, images);
  input.value = '';
  autosize();
  const bubble = addBotPending();
  const steps = new Map<string, HTMLElement>();
  const body = bubble.querySelector<HTMLElement>('.body')!;
  const typingHTML = body.innerHTML;
  let why: string | undefined;
  let streamed = '';
  let frame = 0;
  const nearBottom = () => chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
  const paintStream = () => {
    frame = 0;
    const stick = nearBottom();
    body.classList.add('streaming');
    body.innerHTML = md(streamed) + '<span class="caret" aria-hidden="true"></span>';
    if (stick) scroll();
  };
  const offDelta = onDelta?.call(api, (t: string) => {
    if (typeof t !== 'string' || !t) return;
    streamed += t;
    if (!frame) frame = requestAnimationFrame(paintStream);
  });
  status('Routing…');

  const off = api.onEvent((ev: any) => {
    if (ev.type === 'route') {
      status(`${ev.label} · ${ev.reason}`);
      if (ev.explanation) why = ev.explanation;
      bubble.querySelector('.route')!.innerHTML = `${providerChip(ev.provider, ev.label, ev.explanation)}<span class="cat">${esc(String(ev.category ?? '').replace('_', ' '))}</span>${whyBox(ev.explanation)}`;
      const label = bubble.querySelector('.shimmer');
      if (label) label.textContent = `${providerOf(ev.provider)?.short ?? ev.label} is thinking…`;
    } else if (ev.type === 'fallback') {
      addStep(bubble, `${ev.from} unavailable (${ev.error.split(':')[0]}) — switching`, 'warn');
    } else if (ev.type === 'tool') {
      steps.set(ev.name, addStep(bubble, toolLabel(ev.name, ev.args)));
    } else if (ev.type === 'tool_done') {
      steps.get(ev.name)?.classList.add('done');
    } else if (ev.type === 'stream_reset') {
      // the model failed over mid-reply: drop the partial text and go back to "thinking"
      streamed = '';
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      body.classList.remove('streaming');
      body.innerHTML = typingHTML;
      addStep(bubble, `${ev.from ?? 'Model'} stopped mid-reply — retrying`, 'warn');
    } else if (ev.type === 'compacted') {
      addStep(bubble, 'Tidied up older messages to save tokens', 'done');
    }
  });

  try {
    const r = await api.ask(text || 'What is in this image?', images.map(({ mimeType, base64 }) => ({ mimeType, base64 })), voiceProfile ?? undefined);
    bubble.querySelector('.route')!.innerHTML = '';
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    body.classList.remove('streaming');
    // the final text replaces whatever streamed in; only animate if nothing was shown yet
    if (streamed) body.innerHTML = md(r.text || streamed || 'Done.'); else reveal(body, md(r.text || 'Done.'));
    const explanation = r.explanation ?? why;
    const saved = r.cacheSavingsUsd > 0 ? `<span class="badge saved" title="Prompt caching saved this much on this reply">saved ${money(r.cacheSavingsUsd)}</span>` : '';
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `${r.guest ? '<span class="badge guest">guest</span>' : ''}${providerChip(r.provider, r.label, explanation)}<span class="cat">${esc(r.category.replace('_', ' '))}</span><span aria-hidden="true">·</span><span class="cost" title="Cost of this reply">${money(r.costUsd)}</span>${saved}`;
    bubble.append(meta);
    if (explanation) bubble.insertAdjacentHTML('beforeend', whyBox(explanation));
    status('');
    if (fromVoice && settings?.voiceReplies) speak(r.text);
  } catch (e) {
    logSafe('warn', `ask failed: ${cleanErr(e)}`);
    bubble.classList.add('error');
    bubble.querySelector('.route')!.innerHTML = '';
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    body.classList.remove('streaming');
    reveal(body, esc(cleanErr(e)).replace(/\n/g, '<br>'));
    status('');
  } finally {
    off();
    offDelta?.();
    bubble.removeAttribute('aria-busy');
    busy = false;
    refreshState();
    $<HTMLButtonElement>('btnSend').disabled = false;
    scroll();
    input.focus();
    refreshGauge();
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
  u.onstart = () => { speakingNow = true; refreshState(); };
  u.onboundary = () => orb.kick();
  u.onend = u.onerror = () => { speakingNow = false; refreshState(); if (!recorder) wake.pause(false); };
  speechSynthesis.speak(u);
}
api.onSpeak((t: string) => speak(t));
let persona: any = null;
api.onPersona((p: any) => {
  persona = p;
  toast(`${p.name} is here. ${p.greeting}`);
  document.documentElement.style.setProperty('--accent', p.accent);
});

// ── requests from the main process (camera, screen recorder) ──
api.onUiRequest(async (req: any) => {
  try {
    let data: unknown;
    if (req.kind === 'camera') {
      status('Using the camera…');
      data = await cameraFrames(req.payload.count);
      status('');
    } else if (req.kind === 'recorder') {
      data = await recorderControl(req.payload.action, req.payload.audio !== false, (b) => api.recChunk(b));
    } else throw new Error(`Unknown request ${req.kind}`);
    api.uiRespond(req.id, true, data);
  } catch (e) {
    status('');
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
  if (!info) { closePanel(card); return; }
  ($('pairQr') as HTMLImageElement).src = info.qr;
  $('pairPin').textContent = info.pin.replace(/(\d{3})(\d{3})/, '$1 $2');
  $('pairCa').textContent = info.caUrl;
  const fp = $('pairFp');
  fp.textContent = info.fingerprint ? `Cert SHA-256: ${String(info.fingerprint).slice(0, 23)}…` : '';
  fp.title = info.fingerprint ? `Certificate SHA-256 fingerprint: ${info.fingerprint}` : '';
  fp.classList.toggle('hidden', !info.fingerprint);
  openPanel('pairCard');
});
// something shared from the phone: toast with an Open action (links open in the browser, files in their app)
const openShared = (target: string) => { (api as any).openShared?.(target); };
(api as any).onPhoneShared?.((item: any) => {
  if (!item) return;
  const from = item.from ? `${item.from}` : 'Your phone';
  const what = item.title || item.text || item.url || (item.file ? String(item.file).split(/[\\/]/).pop() : '') || 'something';
  const target = item.file || item.url;
  toast(`${from} shared: ${String(what).slice(0, 80)}${target ? ' — click to open' : ''}`, 'info', 8000, target ? () => openShared(String(target)) : undefined);
  logSafe('info', `phone shared ${item.file ? 'a file' : item.url ? 'a link' : 'text'}`);
});
api.onViewing((on: boolean) => $('viewBanner').classList.toggle('hidden', !on));
api.onScheduled((s: any) => {
  const title = s.kind === 'briefing' ? 'Daily briefing' : s.kind === 'macro' ? `Macro “${esc(s.text)}”` : 'Scheduled task';
  addBot(`<strong>${title}:</strong><br>${md(s.result ?? '')}`);
});
api.onReminder((r: any) => {
  addBot(`<strong>Reminder:</strong> ${esc(r.text)}`);
  toast(`Reminder: ${r.text}`, 'warn', 6000);
});

// ── speech in: record until silence, then transcribe ─────────
let recorder: MediaRecorder | null = null;
async function startListening() {
  if (recorder || busy || !settings) return;
  if (!settings.providers.openai.hasKey && !settings.providers.gemini.hasKey) {
    toast('Voice input needs an OpenAI or Gemini key in Settings. You can also type your request.', 'warn', 6000);
    input.focus();
    return;
  }
  speechSynthesis.cancel();
  wake.pause(true);
  const mic = $('btnMic');
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    wake.pause(false);
    toast('Microphone blocked — allow it in Windows Settings → Privacy → Microphone.', 'bad', 6000);
    return;
  }
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const rec = new MediaRecorder(stream, { mimeType: mime });
  recorder = rec;
  const chunks: Blob[] = [];
  const started = performance.now();
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  // Silence detection: stop ~1.4s after the user stops talking (max 30s). The same loudness drives the orb.
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);
  let heard = false, quietSince = performance.now();
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const rms = Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length);
    const level = Math.min(1, rms * 9);
    orb.setLevel(level);
    mic.style.setProperty('--level', level.toFixed(3));
    const now = performance.now();
    if (rms > 0.02) { heard = true; quietSince = now; }
    if ((heard && now - quietSince > 1400) || now - started > 30_000 || (!heard && now - started > 7000)) stopListening();
  }, 80);

  rec.onstop = async () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    recorder = null;
    listening = false;
    orb.setLevel(0);
    mic.style.removeProperty('--level');
    shell.classList.remove('listening');
    mic.classList.remove('rec');
    mic.setAttribute('aria-pressed', 'false');
    if (!heard || !chunks.length) { status(''); refreshState(); toast('Didn\'t catch anything.', 'warn'); wake.pause(false); return; }
    mic.classList.add('busy');
    transcribing = true;
    refreshState();
    status('Transcribing…');
    try {
      const blob = new Blob(chunks, { type: mime });
      const [text, profile] = await Promise.all([
        api.transcribe(await blob.arrayBuffer(), mime, (performance.now() - started) / 1000) as Promise<string>,
        voiceprintFromBlob(blob),
      ]);
      status('');
      transcribing = false;
      if (text) send(text, true, profile);
      else toast('Didn\'t catch anything.', 'warn');
    } catch (e) {
      status('');
      toast(cleanErr(e), 'bad', 5000);
    } finally {
      transcribing = false;
      refreshState();
      mic.classList.remove('busy');
      if (!speechSynthesis.speaking) wake.pause(false);
    }
  };
  rec.start(250);
  mic.classList.add('rec');
  mic.setAttribute('aria-pressed', 'true');
  shell.classList.add('listening');
  listening = true;
  refreshState();
  status('Listening…');
}
function stopListening() { if (recorder?.state === 'recording') recorder.stop(); }

$('btnMic').addEventListener('click', () => (recorder ? stopListening() : startListening()));
api.onListen(() => (recorder ? stopListening() : startListening()));

// ── composer ──────────────────────────────────────────────────
function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; }
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(input.value); }
});
$('btnSend').addEventListener('click', () => send(input.value));
chat.addEventListener('click', (e) => {
  const wb = (e.target as HTMLElement).closest<HTMLElement>('.why-btn');
  if (wb) {
    const box = wb.closest('.msg')?.querySelector<HTMLElement>('.why:last-of-type') ?? null;
    if (box) { const open = box.classList.toggle('hidden') === false; wb.setAttribute('aria-expanded', String(open)); }
    return;
  }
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
  box.innerHTML = pending.map((p, i) => `<div class="att"><img src="${p.url}" alt="Attachment ${i + 1}"><button data-rm="${i}" aria-label="Remove attachment ${i + 1}">✕</button></div>`).join('');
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
async function newChat() {
  if (busy) return;
  await api.reset();
  chat.innerHTML = '';
  showWelcome();
  status('');
  toast('New chat started.', 'ok', 2000);
  input.focus();
}
$('btnNew').addEventListener('click', () => newChat());
$('btnPin').addEventListener('click', (e) => {
  const b = e.currentTarget as HTMLElement;
  const on = b.getAttribute('aria-pressed') !== 'true';
  b.setAttribute('aria-pressed', String(on));
  api.pin(on);
  toast(on ? 'Staying on top.' : 'No longer on top.', 'info', 1800);
});
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
}
$('btnTheme').addEventListener('click', toggleTheme);
applyTheme(localStorage.getItem(THEME_KEY) ?? 'light'); // sync aria-pressed now that the button exists

const MODES = ['cheapest', 'balanced', 'quality'];
$('modeChip').addEventListener('click', async () => {
  const next = MODES[(MODES.indexOf(settings.routingMode) + 1) % MODES.length];
  settings = await api.saveSettings({ routingMode: next });
  renderModeChip();
  const chip = $('modeChip');
  chip.classList.remove('bump'); void chip.offsetWidth; chip.classList.add('bump');
});
function renderModeChip() {
  const m = settings.routingMode as string;
  const pinned = settings.models.find((x: any) => x.id === settings.pinnedModel);
  const text = pinned ? `Pinned: ${pinned.label}` : m[0].toUpperCase() + m.slice(1);
  $('modeChip').textContent = text;
  $('modeChip').setAttribute('aria-label', `Routing mode: ${text}. Click to change.`);
}

// ── panels: spring in, ease out, focus kept inside ───────────
let lastFocus: HTMLElement | null = null;
const openPanels = () => [...document.querySelectorAll<HTMLElement>('.panel:not(.hidden):not(.closing)')];
function openPanel(id: string) {
  const target = $(id);
  document.querySelectorAll<HTMLElement>('.panel').forEach((p) => { if (p !== target && !p.classList.contains('hidden')) p.classList.add('hidden'); });
  if (!target.classList.contains('hidden') && !target.classList.contains('closing')) return;
  if (!lastFocus || !lastFocus.isConnected || target.contains(lastFocus)) lastFocus = document.activeElement as HTMLElement | null;
  target.classList.remove('closing', 'hidden');
  const first = target.querySelector<HTMLElement>('.panel-body input:not([type=checkbox]), .panel-body select, .panel-body button') ?? target.querySelector<HTMLElement>('.close');
  requestAnimationFrame(() => first?.focus({ preventScroll: true }));
}
function closePanel(p: HTMLElement) {
  if (p.classList.contains('hidden') || p.classList.contains('closing')) return;
  p.classList.add('closing');
  const done = () => { p.classList.add('hidden'); p.classList.remove('closing'); };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 200);
  if (!openPanels().length) (lastFocus?.isConnected ? lastFocus : input).focus({ preventScroll: true });
  lastFocus = null;
}
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closePanel(b.closest<HTMLElement>('.panel')!)));
$('pairClose').addEventListener('click', () => closePanel($('pairCard')));

// keyboard: shortcuts, Esc, and Tab trapped inside an open panel
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const open = openPanels()[0];
    if (open) closePanel(open);
    else if (recorder) stopListening();
    else if (busy) api.cancel();
    else if (speechSynthesis.speaking) speechSynthesis.cancel();
    else api.hide();
    e.preventDefault();
    return;
  }
  if (e.key === 'Tab') {
    const open = openPanels()[0];
    if (!open) return;
    const f = [...open.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href]')].filter((x) => !(x as HTMLButtonElement).disabled && x.offsetParent !== null);
    if (!f.length) return;
    const i = f.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
    return;
  }
  if (!e.ctrlKey || e.altKey || e.metaKey) return;
  const combo = `ctrl+${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`;
  const sc = SHORTCUTS.find((s) => s.combo === combo);
  if (sc?.run) { e.preventDefault(); sc.run(); }
});
function renderShortcuts() {
  $('keysBody').innerHTML = SHORTCUTS.map((s) => `<dt>${s.keys.map((k) => `<kbd>${esc(k)}</kbd>`).join('')}</dt><dd>${esc(s.label)}</dd>`).join('');
}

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
  $<HTMLInputElement>('setListenPause').checked = listeningPaused;
  renderUpdate();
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
  $('providerCards').innerHTML = PROVIDERS.map((p) => {
    const s = settings.providers[p.id];
    return `<div class="card pv pv-${p.id}" data-p="${p.id}">
      <div class="card-head"><strong><span class="dot" aria-hidden="true"></span>${esc(p.name)}</strong>
        <button class="small-btn" data-test="${p.id}" aria-label="Test ${esc(p.name)} key">Test</button></div>
      <div class="row">
        <input type="password" data-key aria-label="${esc(p.name)} API key" placeholder="${s.hasKey ? `Saved key ${esc(s.keyHint)}${s.fromEnv ? ' (from .env)' : ''} — paste to replace` : 'Paste API key'}" autocomplete="off" />
        <div class="money"><input type="number" min="0" step="1" data-budget value="${s.monthlyBudgetUsd}" title="Monthly budget in USD (0 = no limit)" aria-label="${esc(p.name)} monthly budget in US dollars" /></div>
      </div>
      <label class="toggle"><input type="checkbox" data-free ${s.freeTier ? 'checked' : ''} /><span>Free-tier key (treat as no cost)</span></label>
      <div class="test-result" data-result role="status"><a href="${p.keyUrl}" target="_blank">Get a key</a> · monthly budget in USD, 0 = no limit</div>
    </div>`;
  }).join('');
}
function syncSeg() {
  document.querySelectorAll<HTMLElement>('#setMode button').forEach((b) => {
    b.classList.toggle('on', b.dataset.v === draftMode);
    b.setAttribute('aria-pressed', String(b.dataset.v === draftMode));
  });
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
  closePanel($('panelSettings'));
  toast('Settings saved.', 'ok');
  refreshGauge();
});
$('btnSettings').addEventListener('click', async () => {
  settings = await api.getSettings();
  renderSettings();
  openPanel('panelSettings');
});

// ── usage: header gauge + panel ───────────────────────────────
const STATE_LABEL: Record<string, string> = { ok: 'ready', cooldown: 'cooling down', budget_exhausted: 'budget used up', no_key: 'no key' };
const gaugeColor = (pct: number) => (pct >= 85 ? 'var(--red-2)' : pct >= 60 ? '#f59e0b' : '#10b981');
const compactMoney = (n: number) => (n >= 100 ? `$${Math.round(n)}` : n >= 10 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`);
function budgetSummary(health: any[]) {
  const spent = health.reduce((a, h) => a + (h.spentUsd ?? 0), 0);
  const budget = health.reduce((a, h) => a + (h.budgetUsd > 0 ? h.budgetUsd : 0), 0);
  const pct = budget > 0 ? Math.min(100, (spent / budget) * 100) : 0;
  return { spent, budget, pct };
}
async function refreshGauge() {
  try {
    const { health } = await api.getUsage();
    const { spent, budget, pct } = budgetSummary(health);
    const g = $('btnUsage');
    g.style.setProperty('--pct', String(budget > 0 ? Math.max(pct, 2) : 0));
    g.style.setProperty('--g', gaugeColor(pct));
    $('gaugeText').textContent = compactMoney(spent);
    const label = budget > 0 ? `${money(spent)} of $${budget} monthly budget used (${Math.round(pct)}%)` : `${money(spent)} spent this month, no budget set`;
    g.title = `${label} — Ctrl+U`;
    g.setAttribute('aria-label', `Usage and credits: ${label}`);
  } catch { /* usage not available yet */ }
}
$('btnUsage').addEventListener('click', async () => {
  const { ledger, health } = await api.getUsage();
  const total = Object.values(ledger.spend as Record<string, number>).reduce((a, b) => a + b, 0);
  const { budget, pct } = budgetSummary(health);
  const label = (id: string) => settings.models.find((m: any) => m.id === id)?.label ?? id;
  const providerOfModel = (id: string) => settings.models.find((m: any) => m.id === id)?.provider ?? '';
  $('usageBody').innerHTML = `
    <div class="u-hero">
      <div class="ring" role="img" aria-label="${budget > 0 ? `${Math.round(pct)}% of total budget used` : 'No budget set'}" style="--g:${gaugeColor(pct)}">
        <svg viewBox="0 0 36 36" aria-hidden="true"><circle class="track" cx="18" cy="18" r="15" fill="none" /><circle class="fill" cx="18" cy="18" r="15" fill="none" pathLength="100" data-pct="${budget > 0 ? pct : 0}" /></svg>
        <b>${budget > 0 ? `${Math.round(pct)}%` : '∞'}</b>
      </div>
      <div class="u-total"><div class="big">$${total.toFixed(3)}</div><div class="fine">${ledger.requests} requests in ${esc(ledger.month)}${budget > 0 ? ` · budget $${budget}` : ''}</div>${ledger.cacheSavingsUsd > 0 || ledger.cachedTokens > 0 ? `<div class="u-saved"><span class="badge saved">cache saved $${(ledger.cacheSavingsUsd ?? 0).toFixed(3)}</span><span class="fine">${Number(ledger.cachedTokens ?? 0).toLocaleString('en-IN')} cached tokens</span></div>` : ''}</div>
    </div>
    ${health.map((h: any) => {
      const p = h.budgetUsd > 0 ? Math.min(100, (h.spentUsd / h.budgetUsd) * 100) : 0;
      return `<div class="u-prov pv-${esc(h.provider)}">
        <div class="u-line">${providerChip(h.provider, PROVIDER_NAME(h.provider))}
          <span class="state ${h.status}" title="${esc(h.detail ?? '')}">${STATE_LABEL[h.status] ?? h.status}</span></div>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(p)}" aria-label="${esc(PROVIDER_NAME(h.provider))} budget used"><i data-pct="${p}"></i></div>
        <div class="u-line fine"><span>$${h.spentUsd.toFixed(4)} spent${typeof h.avgLatencyMs === 'number' ? ` · ~${h.avgLatencyMs < 1000 ? `${h.avgLatencyMs} ms` : `${(h.avgLatencyMs / 1000).toFixed(1)} s`} avg` : ''}</span><span>${h.budgetUsd > 0 ? `of $${h.budgetUsd}` : 'no limit'}</span></div>
      </div>`;
    }).join('')}
    <h3>Recent</h3>
    <div class="recent">${ledger.recent.slice(0, 20).map((r: any) => `<div><span>${new Date(r.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span><span><span class="dot ${esc(providerOfModel(r.model))}" aria-hidden="true"></span>${esc(label(r.model))} · ${esc(r.category.replace('_', ' '))}</span><span>$${r.costUsd.toFixed(4)}</span></div>`).join('') || '<p class="fine">Nothing yet.</p>'}</div>`;
  openPanel('panelUsage');
  // grow the bars and ring after the sheet has started moving in
  requestAnimationFrame(() => requestAnimationFrame(() => {
    $('usageBody').querySelectorAll<HTMLElement>('.bar i').forEach((b) => (b.style.transform = `scaleX(${+b.dataset.pct! / 100})`));
    const ring = $('usageBody').querySelector<SVGCircleElement>('.ring .fill');
    if (ring) ring.style.setProperty('--pct', String(ring.dataset.pct));
  }));
  refreshGauge();
});

// ── boot ──────────────────────────────────────────────────────
let hotkey = '';
(async () => {
  renderSuggestions();
  renderShortcuts();
  orb.attach($<HTMLCanvasElement>('heroOrb'));
  settings = await api.getSettings();
  const info = await api.info();
  hotkey = info.hotkey;
  applyListeningPaused(!!info.listeningPaused, false);
  if (info.version) appVersion = String(info.version);
  $('hotkeyHint').textContent = info.hotkey;
  SHORTCUTS[0].keys = String(info.hotkey).split('+');
  renderShortcuts();
  $('welcomeName').textContent = settings.userName || 'there';
  renderModeChip();
  const anyKey = Object.values(settings.providers).some((p: any) => p.hasKey);
  if (!anyKey) { renderSettings(); openPanel('panelSettings'); }
  speechSynthesis.getVoices(); // warm up voice list
  if (anyKey) input.focus();
  syncWake();
  refreshJobBadge();
  refreshGauge();
})();

// ── wake word ─────────────────────────────────────────────────
const wake = new WakeWord(() => {
  if (busy || recorder) return;
  api.show();
  startListening();
});
api.onWakeProgress((p: number) => {
  $('wakeStatus').innerHTML = `Downloading the offline voice model… ${Math.round(p * 100)}%<div class="progress" role="progressbar" aria-valuenow="${Math.round(p * 100)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${p * 100}%"></i></div>`;
});
async function syncWake() {
  const dot = $('wakeDot');
  if (!settings?.wakeWord || listeningPaused) { wake.stop(); dot.classList.add('hidden'); return; }
  if (wake.running) return;
  try {
    status('Preparing wake word…');
    await api.ensureWakeModel();
    await wake.start();
    if (listeningPaused) { wake.stop(); status(''); return; } // paused while the model was loading
    dot.classList.remove('hidden');
    $('wakeStatus').textContent = 'Listening for “Hey BlueRed”.';
    status('');
    toast('Say “Hey BlueRed” any time.', 'ok');
  } catch (e) {
    dot.classList.add('hidden');
    const msg = cleanErr(e);
    $('wakeStatus').textContent = `Wake word unavailable: ${msg}`;
    status('');
    toast('Wake word unavailable — see Settings.', 'warn', 5000);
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
  return `<div class="job ${esc(j.status)}" data-job="${j.id}">
    <div class="job-head"><div style="min-width:0"><div class="job-kind">${esc(j.kind)}</div><div class="job-title" title="${esc(j.title)}">${esc(j.title)}</div></div><span class="state ${JOB_STATE[j.status]}">${j.status}</span></div>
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
  $('btnJobs').setAttribute('aria-label', n ? `Background jobs, ${n} running` : 'Background jobs');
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
    const b = addBot(`<strong>${j.status === 'done' ? 'Finished' : 'Failed'}:</strong> ${esc(j.title)}<br>${md((j.summary ?? '').slice(0, 600))}`, j.status === 'done' ? 'notice' : 'notice error');
    if (j.output && j.status === 'done') {
      const btn = document.createElement('button');
      btn.className = 'small-btn';
      btn.textContent = j.kind === 'research' ? 'Open report' : 'Open folder';
      btn.onclick = () => api.openJob(j.id);
      b.append(btn);
    }
    toast(`${j.status === 'done' ? 'Finished' : 'Failed'}: ${j.title}`, j.status === 'done' ? 'ok' : 'bad', 5000);
    scroll();
    refreshGauge();
  }
});

// ── memory panel ──────────────────────────────────────────────
async function renderMemory() {
  const items = await api.listMemory();
  $('memoryBody').innerHTML = items.length
    ? items.map((m: any, i: number) => `<div class="mem" style="animation-delay:${Math.min(i, 10) * 30}ms"><span class="tag ${esc(m.kind)}">${esc(m.kind)}</span><div class="body"><strong>${esc(m.name)}</strong>${m.details ? ` — ${esc(m.details)}` : ''}${m.phone || m.email ? `<small>${[m.phone && '+' + m.phone, m.email].filter(Boolean).map((x: string) => esc(x)).join(' · ')}</small>` : ''}</div><button data-del="${m.id}" title="Forget" aria-label="Forget ${esc(m.name)}">${ICON.x}</button></div>`).join('')
    : '<p class="fine">Nothing remembered yet.</p>';
}
$('btnMemory').addEventListener('click', async () => { await renderMemory(); openPanel('panelMemory'); });
$('memoryBody').addEventListener('click', async (e) => {
  const id = (e.target as HTMLElement).dataset.del;
  if (id) { await api.deleteMemory(id); renderMemory(); toast('Forgotten.', 'info', 1800); }
});
$('btnAddMem').addEventListener('click', async () => {
  const name = $<HTMLInputElement>('memName').value.trim();
  if (!name) { $('memName').focus(); return; }
  await api.addMemory({
    kind: $<HTMLSelectElement>('memKind').value, name,
    details: $<HTMLInputElement>('memDetails').value.trim() || undefined,
    phone: $<HTMLInputElement>('memPhone').value.trim() || undefined,
    email: $<HTMLInputElement>('memEmail').value.trim() || undefined,
  });
  for (const id of ['memName', 'memDetails', 'memPhone', 'memEmail']) $<HTMLInputElement>(id).value = '';
  renderMemory();
  toast(`Remembered ${name}.`, 'ok');
});

// ── personas / phone / YouTube settings ───────────────────────
let personaList: any[] = [];
let draftPersona = 'blue';
async function renderPersonas() {
  if (!personaList.length) personaList = await api.personas();
  const seg = $('setPersona');
  seg.innerHTML = personaList.map((p) => `<button data-p="${esc(p.id)}" class="${p.id === draftPersona ? 'on' : ''}" aria-pressed="${p.id === draftPersona}">${esc(p.name)}</button>`).join('');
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

// ── diagnostics: renderer errors go to the main log ──────────
function logSafe(level: 'info' | 'warn' | 'error', message: string) {
  try { api.log?.(level, message)?.catch?.(() => {}); } catch { /* logging must never break the HUD */ }
}
addEventListener('error', (e) => logSafe('error', `renderer: ${e.message} @ ${e.filename}:${e.lineno}`));
addEventListener('unhandledrejection', (e) => logSafe('error', `renderer promise: ${cleanErr(e.reason)}`));
$('btnLogs').addEventListener('click', async () => {
  try { await api.openLogFolder(); } catch (e) { toast(`Couldn't open logs: ${cleanErr(e)}`, 'bad'); }
});

// ── listening pause (shared with the tray menu) ───────────────
/** Reflect the pause in the UI and stop/resume the wake-word loop. `announce` shows a toast. */
function applyListeningPaused(paused: boolean, announce = true) {
  const changed = paused !== listeningPaused;
  listeningPaused = paused;
  $('pausedChip').classList.toggle('hidden', !paused);
  const box = document.getElementById('setListenPause') as HTMLInputElement | null;
  if (box) box.checked = paused;
  if (paused) { wake.stop(); $('wakeDot').classList.add('hidden'); }
  else if (changed) syncWake();
  refreshState();
  if (announce && changed) toast(paused ? 'Listening paused. Press Ctrl+P or use the tray to resume.' : 'Listening resumed.', paused ? 'warn' : 'ok');
}
async function setListeningPaused(paused: boolean) {
  try { applyListeningPaused(!!(await api.setListeningPaused(paused))); }
  catch (e) { toast(`Couldn't change listening: ${cleanErr(e)}`, 'bad'); }
}
api.onListeningPaused((p: boolean) => applyListeningPaused(!!p));
$('pausedChip').addEventListener('click', () => setListeningPaused(false));
$('setListenPause').addEventListener('change', (e) => setListeningPaused((e.target as HTMLInputElement).checked));

// ── updates: check → download (progress) → install ────────────
interface UpdateView { phase: 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'verifying' | 'ready' | 'error'; latest?: string; notes?: string; percent?: number; message?: string; size?: number }
let upd: UpdateView = { phase: 'idle' };
const mb = (n?: number) => (n ? `${(n / 1048576).toFixed(1)} MB` : '');
function setUpdate(patch: Partial<UpdateView>) { upd = { ...upd, ...patch }; renderUpdate(); }
function renderUpdate() {
  const st = $('updStatus'), bar = $('updBar'), fill = $('updFill');
  $('updVersion').textContent = appVersion ? `BlueRed ${appVersion}` : 'BlueRed';
  const text: Record<UpdateView['phase'], string> = {
    idle: 'Check for a newer version.',
    checking: 'Checking for updates…',
    none: 'You’re on the latest version.',
    available: `Version ${upd.latest} is available${upd.size ? ` (${mb(upd.size)})` : ''}.`,
    downloading: `Downloading ${upd.latest ?? 'update'}… ${Math.round(upd.percent ?? 0)}%`,
    verifying: 'Verifying the download…',
    ready: `Version ${upd.latest ?? ''} is ready to install.`,
    error: `Update failed: ${upd.message ?? 'unknown error'}`,
  };
  st.textContent = text[upd.phase];
  st.className = `fine ${upd.phase === 'error' ? 'test-result bad' : upd.phase === 'ready' || upd.phase === 'none' ? 'test-result ok' : ''}`;
  const showBar = upd.phase === 'downloading' || upd.phase === 'verifying' || upd.phase === 'checking';
  bar.classList.toggle('hidden', !showBar);
  bar.classList.toggle('indeterminate', upd.phase !== 'downloading');
  fill.style.width = `${upd.phase === 'downloading' ? upd.percent ?? 0 : 35}%`;
  bar.setAttribute('aria-valuenow', String(Math.round(upd.percent ?? 0)));
  $('updBadge').classList.toggle('hidden', !(upd.phase === 'available' || upd.phase === 'ready'));
  const notes = $('updNotes');
  notes.textContent = upd.notes ?? '';
  notes.classList.toggle('hidden', !(upd.notes && (upd.phase === 'available' || upd.phase === 'ready')));
  const busyNow = upd.phase === 'checking' || upd.phase === 'downloading' || upd.phase === 'verifying';
  $<HTMLButtonElement>('btnUpdCheck').disabled = busyNow;
  $('btnUpdDownload').classList.toggle('hidden', upd.phase !== 'available' && upd.phase !== 'error');
  $<HTMLButtonElement>('btnUpdDownload').disabled = !upd.latest;
  $('btnUpdInstall').classList.toggle('hidden', upd.phase !== 'ready');
}
const openUpdates = async () => {
  settings = await api.getSettings();
  renderSettings();
  openPanel('panelSettings');
  requestAnimationFrame(() => $('updateCard').scrollIntoView({ block: 'center', behavior: 'smooth' }));
};
function onAvailable(info: any, announce: boolean) {
  setUpdate({ phase: 'available', latest: info.latestVersion, notes: info.notes, size: info.size });
  if (announce) toast(`BlueRed ${info.latestVersion} is available — click to update.`, 'info', 8000, openUpdates);
}
$('btnUpdCheck').addEventListener('click', async () => {
  setUpdate({ phase: 'checking', message: undefined });
  try {
    const info = await api.checkForUpdate();
    if (info.currentVersion) appVersion = info.currentVersion;
    if (info.available) onAvailable(info, false); else setUpdate({ phase: 'none', latest: info.latestVersion });
  } catch (e) { setUpdate({ phase: 'error', message: cleanErr(e) }); }
});
$('btnUpdDownload').addEventListener('click', async () => {
  setUpdate({ phase: 'downloading', percent: 0 });
  try {
    const r = await api.downloadUpdate();
    if (!r.ok) setUpdate({ phase: 'error', message: r.message });
    else if (upd.phase !== 'ready') setUpdate({ phase: 'ready' });
  } catch (e) { setUpdate({ phase: 'error', message: cleanErr(e) }); }
});
$('btnUpdInstall').addEventListener('click', async () => {
  try {
    const r = await api.installUpdate();
    if (r && !r.ok) toast(r.message, 'warn', 5000);
  } catch (e) { setUpdate({ phase: 'error', message: cleanErr(e) }); }
});
api.onUpdateAvailable((info: any) => onAvailable(info, true));
api.onUpdateProgress((p: any) => {
  if (p.state === 'checking') { if (upd.phase !== 'downloading') setUpdate({ phase: 'checking' }); }
  else if (p.state === 'downloading') setUpdate({ phase: 'downloading', percent: p.percent ?? (p.total ? (p.received / p.total) * 100 : 0) });
  else if (p.state === 'verifying') setUpdate({ phase: 'verifying' });
  else if (p.state === 'ready') {
    setUpdate({ phase: 'ready', latest: p.version ?? upd.latest });
    toast(`Update ${p.version ?? ''} downloaded${p.verified ? ' and verified' : ''}. Install from Settings.`, 'ok', 6000, openUpdates);
  } else if (p.state === 'error') setUpdate({ phase: 'error', message: p.message });
});
api.updateStatus().then((s: any) => {
  if (s?.downloaded) setUpdate({ phase: 'ready', latest: s.downloaded });
}).catch(() => {});
