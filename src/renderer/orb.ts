// The living BlueRed orb: two soft blobs (blue + red) drawn on canvas that breathe, merge,
// swirl and pulse depending on what the assistant is doing. One renderer drives every orb
// canvas on the page so they stay in sync and share a single requestAnimationFrame loop.

export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'paused' | 'error';

interface Params {
  speed: number;   // orbit speed (radians / s)
  sep: number;     // how far apart the blobs sit, as a fraction of blob radius
  wobble: number;  // surface wobble amplitude
  glow: number;    // halo strength
  rings: number;   // listening ripples
  arc: number;     // thinking spinner
  pulse: number;   // speaking pulse
  dim: number;     // 0 = full colour, 1 = faded "asleep" look (listening paused)
}

const PRESETS: Record<OrbState, Params> = {
  idle:      { speed: 0.35, sep: 0.62, wobble: 0.035, glow: 0.35, rings: 0, arc: 0, pulse: 0, dim: 0 },
  listening: { speed: 0.9,  sep: 0.32, wobble: 0.07,  glow: 0.7,  rings: 1, arc: 0, pulse: 0, dim: 0 },
  thinking:  { speed: 2.6,  sep: 0.72, wobble: 0.05,  glow: 0.55, rings: 0, arc: 1, pulse: 0, dim: 0 },
  speaking:  { speed: 0.8,  sep: 0.45, wobble: 0.08,  glow: 0.65, rings: 0, arc: 0, pulse: 1, dim: 0 },
  paused:    { speed: 0.08, sep: 0.95, wobble: 0.01,  glow: 0.1,  rings: 0, arc: 0, pulse: 0, dim: 1 },
  error:     { speed: 0.2,  sep: 0.85, wobble: 0.02,  glow: 0.25, rings: 0, arc: 0, pulse: 0, dim: 0.3 },
};
const KEYS = Object.keys(PRESETS.idle) as (keyof Params)[];

const BLUE = { hi: '#dbeafe', mid: '#3b82f6', lo: '#1d4ed8' };
const RED = { hi: '#fee2e2', mid: '#ef4444', lo: '#b91c1c' };

interface Surface { el: HTMLCanvasElement; ctx: CanvasRenderingContext2D }

export class Orb {
  private surfaces: Surface[] = [];
  private p: Params = { ...PRESETS.idle };
  private target: Params = PRESETS.idle;
  private phase = 0;
  private level = 0;       // smoothed microphone level 0..1
  private levelIn = 0;
  private kickV = 0;       // decaying impulse (speech word boundaries)
  private last = 0;
  private raf = 0;
  private reduce = matchMedia('(prefers-reduced-motion: reduce)');
  state: OrbState = 'idle';

  constructor() {
    document.addEventListener('visibilitychange', () => (document.hidden ? this.stop() : this.start()));
    this.reduce.addEventListener('change', () => { this.stop(); this.start(); });
    addEventListener('resize', () => this.frameOnce());
  }

  attach(el: HTMLCanvasElement | null) {
    if (!el) return;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    this.surfaces.push({ el, ctx });
    this.start();
  }

  setState(s: OrbState) {
    if (s === this.state) return;
    this.state = s;
    this.target = PRESETS[s];
    if (s !== 'listening') this.levelIn = 0;
    if (this.reduce.matches) { this.p = { ...this.target }; this.frameOnce(); }
  }

  /** Microphone loudness, 0..1. */
  setLevel(v: number) { this.levelIn = Math.max(0, Math.min(1, v)); }

  /** A small bump, e.g. on each spoken word. */
  kick(amount = 0.18) { this.kickV = Math.min(0.4, this.kickV + amount); }

  private start() {
    if (this.raf || document.hidden) return;
    if (this.reduce.matches) { this.frameOnce(); return; }
    this.last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      this.step(dt);
      this.draw(now / 1000);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  private stop() { cancelAnimationFrame(this.raf); this.raf = 0; }

  private frameOnce() { this.draw(1.7); }

  /** Critically-damped-ish easing of every parameter toward the current preset. */
  private step(dt: number) {
    const k = 1 - Math.exp(-dt * 5);
    for (const key of KEYS) this.p[key] += (this.target[key] - this.p[key]) * k;
    this.phase += this.p.speed * dt;
    this.level += (this.levelIn - this.level) * (1 - Math.exp(-dt * 14));
    this.kickV *= Math.exp(-dt * 6);
  }

  private draw(t: number) {
    this.surfaces = this.surfaces.filter((s) => s.el.isConnected);
    for (const s of this.surfaces) {
      const w = s.el.clientWidth, h = s.el.clientHeight;
      if (!w || !h) continue; // hidden
      const dpr = Math.min(2, devicePixelRatio || 1);
      const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
      if (s.el.width !== pw || s.el.height !== ph) { s.el.width = pw; s.el.height = ph; }
      const c = s.ctx;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, w, h);
      this.paint(c, Math.min(w, h), w / 2, h / 2, t);
      const dim = this.p.dim;
      s.el.style.filter = dim > 0.01 ? `saturate(${(1 - 0.85 * dim).toFixed(3)})` : '';
      s.el.style.opacity = dim > 0.01 ? (1 - 0.35 * dim).toFixed(3) : '';
    }
  }

  private paint(c: CanvasRenderingContext2D, size: number, cx: number, cy: number, t: number) {
    const p = this.p;
    const R = size * 0.25;
    const speech = p.pulse * (0.5 + 0.5 * Math.sin(t * 8.3) * Math.sin(t * 3.1)) * 0.16;
    const swell = 1 + 0.04 * Math.sin(t * 1.4) + this.level * 0.32 + this.kickV + speech;

    // listening ripples
    if (p.rings > 0.02) {
      for (let i = 0; i < 3; i++) {
        const f = ((t * 0.55 + i / 3) % 1);
        const rr = R * (1.25 + f * 0.75 + this.level * 0.4);
        c.beginPath();
        c.arc(cx, cy, Math.min(rr, size * 0.49), 0, Math.PI * 2);
        c.strokeStyle = i % 2 ? `rgba(239,68,68,${(1 - f) * 0.45 * p.rings})` : `rgba(59,130,246,${(1 - f) * 0.5 * p.rings})`;
        c.lineWidth = Math.max(1, size * 0.012);
        c.stroke();
      }
    }

    // thinking spinner
    if (p.arc > 0.02) {
      const a0 = t * 3.2;
      const g = c.createConicGradient(a0, cx, cy);
      g.addColorStop(0, 'rgba(59,130,246,0)');
      g.addColorStop(0.35, `rgba(59,130,246,${0.9 * p.arc})`);
      g.addColorStop(0.7, `rgba(239,68,68,${0.9 * p.arc})`);
      g.addColorStop(0.71, 'rgba(239,68,68,0)');
      c.beginPath();
      c.arc(cx, cy, size * 0.44, a0, a0 + Math.PI * 1.4);
      c.strokeStyle = g;
      c.lineWidth = Math.max(1.2, size * 0.022);
      c.lineCap = 'round';
      c.stroke();
    }

    // blobs
    const d = R * p.sep;
    const ang = this.phase;
    const bx = cx + Math.cos(ang + Math.PI) * d, by = cy + Math.sin(ang + Math.PI) * d * 0.55;
    const rx = cx + Math.cos(ang) * d, ry = cy + Math.sin(ang) * d * 0.55;
    c.globalCompositeOperation = 'source-over';
    this.blob(c, bx, by, R * swell, BLUE, t, 0);
    c.globalCompositeOperation = 'screen';
    this.blob(c, rx, ry, R * swell * 0.96, RED, t, 2.1);

    // soft halo behind everything
    c.globalCompositeOperation = 'destination-over';
    const halo = c.createRadialGradient(cx, cy, R * 0.4, cx, cy, size * 0.5);
    const a = 0.08 + 0.22 * p.glow + this.level * 0.15;
    halo.addColorStop(0, `rgba(139,92,246,${a})`);
    halo.addColorStop(0.55, `rgba(96,165,250,${a * 0.45})`);
    halo.addColorStop(1, 'rgba(248,113,113,0)');
    c.fillStyle = halo;
    c.fillRect(cx - size / 2, cy - size / 2, size, size);
    c.globalCompositeOperation = 'source-over';
  }

  private blob(c: CanvasRenderingContext2D, x: number, y: number, r: number, col: typeof BLUE, t: number, seed: number) {
    const amp = this.p.wobble + this.level * 0.05;
    const N = 28;
    c.beginPath();
    for (let i = 0; i <= N; i++) {
      const th = (i / N) * Math.PI * 2;
      const k = 1 + amp * (Math.sin(th * 3 + t * 1.9 + seed) * 0.6 + Math.sin(th * 2 - t * 1.3 + seed * 2) * 0.4);
      const px = x + Math.cos(th) * r * k, py = y + Math.sin(th) * r * k;
      if (i) c.lineTo(px, py); else c.moveTo(px, py);
    }
    c.closePath();
    const g = c.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.05, x, y, r * 1.08);
    g.addColorStop(0, col.hi);
    g.addColorStop(0.45, col.mid);
    g.addColorStop(1, col.lo);
    c.fillStyle = g;
    c.fill();
  }
}
