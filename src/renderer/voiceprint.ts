/**
 * A compact spectral voiceprint: log energy in 28 log-spaced bands (90 Hz – 5 kHz)
 * measured with the Goertzel algorithm on voiced frames only, loudness-normalised.
 * Good enough to tell the owner from other people in the room for guest mode —
 * not a biometric lock, and never sent anywhere except this PC.
 */
const BANDS = 28;
const RATE = 16000;
const FRAME = 512;
const HOP = 256;

const FREQS = Array.from({ length: BANDS }, (_, i) => 90 * Math.pow(5000 / 90, i / (BANDS - 1)));

function goertzel(x: Float32Array, start: number, freq: number): number {
  const k = (2 * Math.cos((2 * Math.PI * freq) / RATE));
  let s1 = 0, s2 = 0;
  for (let i = 0; i < FRAME; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)); // Hann
    const s = x[start + i] * w + k * s1 - s2;
    s2 = s1; s1 = s;
  }
  return s1 * s1 + s2 * s2 - k * s1 * s2;
}

export function voiceprintFromSamples(x: Float32Array): number[] | null {
  const frames: number[] = [];
  for (let i = 0; i + FRAME <= x.length; i += HOP) {
    let e = 0;
    for (let j = 0; j < FRAME; j++) e += x[i + j] * x[i + j];
    frames.push(e / FRAME);
  }
  if (frames.length < 20) return null;
  const sorted = [...frames].sort((a, b) => a - b);
  const gate = Math.max(1e-6, sorted[Math.floor(sorted.length * 0.6)]);
  const acc = new Array(BANDS).fill(0);
  let used = 0;
  frames.forEach((e, fi) => {
    if (e < gate) return; // only the loudest (voiced) 40% of frames
    const start = fi * HOP;
    for (let b = 0; b < BANDS; b++) acc[b] += Math.log(1e-9 + goertzel(x, start, FREQS[b]));
    used++;
  });
  if (used < 8) return null;
  const v = acc.map((a) => a / used);
  const mean = v.reduce((s, a) => s + a, 0) / v.length;
  return v.map((a) => Math.round((a - mean) * 1000) / 1000);
}

/** Decode a recorded blob, resample to 16 kHz mono, and compute the voiceprint. */
export async function voiceprintFromBlob(blob: Blob): Promise<number[] | null> {
  try {
    const buf = await blob.arrayBuffer();
    const ctx = new OfflineAudioContext(1, 1, RATE);
    const decoded = await ctx.decodeAudioData(buf.slice(0));
    const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * RATE), RATE);
    const src = off.createBufferSource();
    src.buffer = decoded;
    src.connect(off.destination);
    src.start();
    const rendered = await off.startRendering();
    return voiceprintFromSamples(rendered.getChannelData(0));
  } catch {
    return null;
  }
}
