// Animated whiteboard: draws each lesson step stroke by stroke and narrates it.
import type { BlueRedApi } from '../main/preload.ts';
import type { Lesson, WhiteboardShape } from '../core/tools/creator.ts';

declare global { interface Window { bluered: BlueRedApi } }

const NS = 'http://www.w3.org/2000/svg';
const $ = (id: string) => document.getElementById(id)!;
const ink = $('ink') as unknown as SVGGElement;
const caption = $('caption');
const stepInfo = $('stepInfo');
const pauseBtn = $('pause');
let lesson: Lesson | null = null;
let step = -1;
let paused = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let voice: { rate: number; pitch: number; prefer: string[] } = { rate: 1, pitch: 1, prefer: [] };

// ── theme (shared with the HUD) ──────────────────────────────
const THEME_KEY = 'bluered.theme';
const isDark = () => document.documentElement.dataset.theme === 'dark';
function applyTheme(t: string | null) {
  document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
  $('theme').setAttribute('aria-pressed', String(t === 'dark'));
}
applyTheme(localStorage.getItem(THEME_KEY));
addEventListener('storage', (e) => { if (e.key === THEME_KEY) { applyTheme(e.newValue); redraw(); } });

/**
 * Lessons are authored with pastel colours that read well on a dark board. On the light paper
 * they are swapped for deeper shades of the same hue so every stroke keeps good contrast.
 */
const LIGHT_INK: Record<string, string> = {
  '#60a5fa': '#2563eb', '#3b82f6': '#1d4ed8', '#f87171': '#dc2626', '#ef4444': '#b91c1c', '#34d399': '#059669',
  '#fbbf24': '#d97706', '#e5e7eb': '#1e293b', '#ffffff': '#0f172a', '#fff': '#0f172a', 'white': '#0f172a', '#c084fc': '#9333ea',
};
const inkColor = (c: string | undefined, fallback = '#e5e7eb') => {
  const v = (c ?? fallback).toLowerCase();
  return isDark() ? v : LIGHT_INK[v] ?? v;
};

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function stroke(e: SVGGeometryElement, delay: number, dur = 800) {
  ink.append(e);
  const len = Math.ceil(e.getTotalLength?.() ?? 400);
  e.style.setProperty('--len', String(len));
  e.style.setProperty('--dur', `${dur}ms`);
  e.style.animationDelay = `${delay}ms`;
  e.classList.add('draw');
}

function label(x: number, y: number, text: string, color: string, size: number, delay: number, anchor = 'middle') {
  const t = el('text', { x, y, fill: color, 'font-size': size, 'text-anchor': anchor, 'dominant-baseline': 'middle' });
  t.textContent = text;
  t.classList.add('pop');
  t.style.setProperty('--delay', `${delay}ms`);
  ink.append(t);
}

const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function drawShape(s: WhiteboardShape, delay: number) {
  const c = inkColor(s.color);
  const common = { fill: 'none', stroke: c, 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  switch (s.type) {
    case 'text': label(n(s.x, 500), n(s.y, 300), s.text ?? s.label ?? '', c, n(s.size, 24), delay, n(s.x, 500) < 120 ? 'start' : 'middle'); break;
    case 'box': {
      const x = n(s.x, 100), y = n(s.y, 100), w = n(s.w, 160), h = n(s.h, 80);
      stroke(el('rect', { ...common, x, y, width: w, height: h, rx: 12 }), delay);
      if (s.label) label(x + w / 2, y + h / 2, s.label, c, Math.min(22, n(s.size, 20)), delay + 500);
      break;
    }
    case 'circle': {
      const x = n(s.x, 500), y = n(s.y, 300), r = n(s.r, 50);
      stroke(el('circle', { ...common, cx: x, cy: y, r }), delay);
      if (s.label) label(x, y, s.label, c, Math.min(22, n(s.size, 20)), delay + 500);
      break;
    }
    case 'arrow':
    case 'line': {
      const x = n(s.x, 100), y = n(s.y, 100), x2 = n(s.x2, 300), y2 = n(s.y2, 100);
      const ln = el('line', { ...common, x1: x, y1: y, x2, y2, ...(s.type === 'arrow' ? { 'marker-end': 'url(#arrow)' } : {}) });
      stroke(ln, delay, 600);
      if (s.label) label((x + x2) / 2, (y + y2) / 2 - 14, s.label, c, 16, delay + 400);
      break;
    }
    case 'path': {
      const pts = (s.points ?? []).filter((p) => Array.isArray(p) && p.length === 2);
      if (pts.length > 1) stroke(el('path', { ...common, d: `M${pts.map((p) => p.join(' ')).join(' L')}` }), delay, 1000);
      break;
    }
    case 'highlight': {
      const r = el('rect', { x: n(s.x, 100), y: n(s.y, 100), width: n(s.w, 200), height: n(s.h, 40), rx: 8, fill: s.color ?? '#fbbf24', 'fill-opacity': isDark() ? 0.18 : 0.28 });
      r.classList.add('pop');
      r.style.setProperty('--delay', `${delay}ms`);
      ink.prepend(r);
      break;
    }
  }
}

function speak(text: string, onEnd: () => void) {
  if (!text) { onEnd(); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const vs = speechSynthesis.getVoices();
  u.voice = vs.find((v) => voice.prefer.some((p) => v.name.includes(p))) ?? vs.find((v) => /en-IN/i.test(v.lang)) ?? null;
  u.rate = voice.rate; u.pitch = voice.pitch;
  u.onstart = () => document.body.classList.add('speaking');
  u.onend = u.onerror = () => { document.body.classList.remove('speaking'); onEnd(); };
  speechSynthesis.speak(u);
}

function setCaption(text: string) {
  caption.textContent = text;
  caption.classList.remove('fresh');
  void caption.offsetWidth;
  caption.classList.add('fresh');
}

// ── progress: step dots + bar, rendered from the lesson's steps array ──
function renderProgress() {
  const total = lesson?.steps.length ?? 0;
  $('steps').innerHTML = (lesson?.steps ?? []).map((s, i) =>
    `<li class="${i < step ? 'seen' : i === step ? 'now' : ''}" title="Step ${i + 1}: ${s.say.replace(/"/g, '&quot;').slice(0, 80)}" data-i="${i}"></li>`).join('');
  ($('progress') as HTMLElement).style.transform = `scaleX(${total ? (step + 1) / total : 0})`;
  ($('prev') as HTMLButtonElement).disabled = !lesson || step <= 0;
  ($('next') as HTMLButtonElement).disabled = !lesson || step + 1 >= total;
  document.body.classList.toggle('has-lesson', !!lesson || ink.childElementCount > 0);
}

function render(upTo: number) {
  ink.innerHTML = '';
  if (!lesson) return;
  for (let i = 0; i <= upTo; i++) lesson.steps[i].draw.forEach((s) => drawShape(s, 0));
}
/** Repaint what is on the board (e.g. after a theme switch) without replaying animations. */
function redraw() {
  if (!lesson || step < 0) return;
  render(step);
  ink.querySelectorAll<SVGElement>('.draw, .pop').forEach((e) => { e.style.animationDuration = '1ms'; e.style.animationDelay = '0ms'; });
}

function play(i: number) {
  if (!lesson || i < 0 || i >= lesson.steps.length) return;
  step = i;
  if (timer) clearTimeout(timer);
  const st = lesson.steps[i];
  st.draw.forEach((s, k) => drawShape(s, k * 450));
  setCaption(st.say);
  stepInfo.textContent = `Step ${i + 1} of ${lesson.steps.length}`;
  renderProgress();
  const drawTime = st.draw.length * 450 + 600;
  const started = Date.now();
  speak(st.say, () => {
    if (paused) return;
    const wait = Math.max(600, drawTime - (Date.now() - started));
    timer = setTimeout(() => { if (!paused && lesson && step + 1 < lesson.steps.length) play(step + 1); else if (lesson && step + 1 >= lesson.steps.length) stepInfo.textContent = 'Done ✓'; }, wait);
  });
}

function setPaused(on: boolean) {
  paused = on;
  pauseBtn.setAttribute('aria-pressed', String(on));
  pauseBtn.setAttribute('aria-label', on ? 'Play' : 'Pause');
}

window.bluered.onBoard((m: any) => {
  if (m.voice) voice = m.voice;
  if (m.action === 'open') {
    lesson = m.lesson;
    $('title').textContent = lesson!.title;
    ink.innerHTML = '';
    setPaused(false);
    play(0);
  } else if (m.action === 'draw') {
    (m.step?.draw ?? []).forEach((s: WhiteboardShape, k: number) => drawShape(s, k * 400));
    if (m.step?.say) { setCaption(m.step.say); speak(m.step.say, () => {}); }
    renderProgress();
  } else if (m.action === 'clear') {
    ink.innerHTML = ''; caption.textContent = ''; lesson = null; step = -1; stepInfo.textContent = '';
    $('title').textContent = 'Ready when you are';
    renderProgress();
  }
});

const next = () => { if (lesson && step + 1 < lesson.steps.length) { speechSynthesis.cancel(); render(step); play(step + 1); } };
const prev = () => { if (lesson && step > 0) { speechSynthesis.cancel(); render(step - 2); play(step - 1); } };
const togglePause = () => {
  setPaused(!paused);
  if (paused) { speechSynthesis.cancel(); document.body.classList.remove('speaking'); if (timer) clearTimeout(timer); }
  else if (lesson && step + 1 < lesson.steps.length) play(step + 1);
};
const toggleTheme = () => {
  const t = isDark() ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, t);
  applyTheme(t);
  redraw();
};

$('next').onclick = next;
$('prev').onclick = prev;
pauseBtn.onclick = togglePause;
$('theme').onclick = toggleTheme;
$('close').onclick = () => { speechSynthesis.cancel(); window.close(); };
$('steps').addEventListener('click', (e) => {
  const i = (e.target as HTMLElement).dataset.i;
  if (i !== undefined && lesson) { speechSynthesis.cancel(); render(+i - 1); play(+i); }
});

// keyboard: ← → step, Space pause/play, T theme
const KEYS: Record<string, () => void> = { ArrowRight: next, ArrowLeft: prev, ' ': togglePause, t: toggleTheme, T: toggleTheme };
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const fn = KEYS[e.key];
  if (!fn) return;
  if (e.key === ' ' && (e.target as HTMLElement).tagName === 'BUTTON') return; // let the focused button handle Space
  e.preventDefault();
  fn();
});

renderProgress();
window.bluered.boardReady();
