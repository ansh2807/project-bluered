// Animated whiteboard: draws each lesson step stroke by stroke and narrates it.
import type { BlueRedApi } from '../main/preload.ts';
import type { Lesson, WhiteboardShape } from '../core/tools/creator.ts';

declare global { interface Window { bluered: BlueRedApi } }

const NS = 'http://www.w3.org/2000/svg';
const ink = document.getElementById('ink') as unknown as SVGGElement;
const caption = document.getElementById('caption')!;
const stepInfo = document.getElementById('stepInfo')!;
let lesson: Lesson | null = null;
let step = -1;
let paused = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let voice: { rate: number; pitch: number; prefer: string[] } = { rate: 1, pitch: 1, prefer: [] };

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
  const c = s.color ?? '#e5e7eb';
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
      const r = el('rect', { x: n(s.x, 100), y: n(s.y, 100), width: n(s.w, 200), height: n(s.h, 40), rx: 8, fill: s.color ?? '#fbbf24', 'fill-opacity': 0.18 });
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
  u.onend = u.onerror = () => onEnd();
  speechSynthesis.speak(u);
}

function render(upTo: number) {
  ink.innerHTML = '';
  if (!lesson) return;
  for (let i = 0; i <= upTo; i++) lesson.steps[i].draw.forEach((s) => drawShape(s, 0));
}

function play(i: number) {
  if (!lesson || i < 0 || i >= lesson.steps.length) return;
  step = i;
  if (timer) clearTimeout(timer);
  const st = lesson.steps[i];
  st.draw.forEach((s, k) => drawShape(s, k * 450));
  caption.textContent = st.say;
  stepInfo.textContent = `Step ${i + 1} of ${lesson.steps.length}`;
  const drawTime = st.draw.length * 450 + 600;
  const started = Date.now();
  speak(st.say, () => {
    if (paused) return;
    const wait = Math.max(600, drawTime - (Date.now() - started));
    timer = setTimeout(() => { if (!paused && lesson && step + 1 < lesson.steps.length) play(step + 1); else if (lesson && step + 1 >= lesson.steps.length) stepInfo.textContent = 'Done'; }, wait);
  });
}

window.bluered.onBoard((m: any) => {
  if (m.voice) voice = m.voice;
  if (m.action === 'open') {
    lesson = m.lesson;
    document.getElementById('title')!.textContent = lesson!.title;
    ink.innerHTML = '';
    paused = false;
    play(0);
  } else if (m.action === 'draw') {
    (m.step?.draw ?? []).forEach((s: WhiteboardShape, k: number) => drawShape(s, k * 400));
    if (m.step?.say) { caption.textContent = m.step.say; speak(m.step.say, () => {}); }
  } else if (m.action === 'clear') {
    ink.innerHTML = ''; caption.textContent = ''; lesson = null; step = -1; stepInfo.textContent = '';
  }
});

document.getElementById('next')!.onclick = () => { if (lesson && step + 1 < lesson.steps.length) { speechSynthesis.cancel(); render(step); play(step + 1); } };
document.getElementById('prev')!.onclick = () => { if (lesson && step > 0) { speechSynthesis.cancel(); render(step - 2); play(step - 1); } };
document.getElementById('pause')!.onclick = (e) => {
  paused = !paused;
  (e.currentTarget as HTMLElement).textContent = paused ? '▶︎' : '❚❚';
  if (paused) { speechSynthesis.cancel(); if (timer) clearTimeout(timer); } else if (lesson && step + 1 < lesson.steps.length) play(step + 1);
};
document.getElementById('close')!.onclick = () => { speechSynthesis.cancel(); window.close(); };
window.bluered.boardReady();
