import { createVoskClient, type VoskClient } from '@lichess-org/vosk-browser';

/**
 * Offline "Hey BlueRed" detection. A grammar-restricted Vosk recognizer only knows the wake
 * phrases plus [unk], so normal speech maps to [unk] and nothing leaves the PC.
 */
const MODEL = 'models/vosk-model-small-en-us-0.15.tar.gz';
const PHRASES = ['hey blue red', 'hi blue red', 'okay blue red', 'blue red'];

export class WakeWord {
  private client: VoskClient | null = null;
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: ScriptProcessorNode | null = null;
  private paused = false;
  private lastFire = 0;

  constructor(private onWake: () => void) {}

  get running() {
    return !!this.ctx;
  }

  async start() {
    if (this.ctx) return;
    const abs = (p: string) => new URL(p, location.href).href;
    this.client ??= await createVoskClient({ modelUrl: abs(MODEL), workerUrl: abs('vosk/vosk.worker.js'), wasmUrl: abs('vosk/vosk.wasm'), logLevel: -1 });
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    const ctx = new AudioContext();
    const rec = new this.client.KaldiRecognizer(ctx.sampleRate, JSON.stringify([...PHRASES, '[unk]']));
    rec.on('result', (m: any) => {
      const text: string = m.result?.text ?? '';
      if (!PHRASES.some((p) => text.includes(p))) return;
      const now = Date.now();
      if (this.paused || now - this.lastFire < 2500) return;
      this.lastFire = now;
      this.onWake();
    });
    const node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => {
      if (!this.paused) rec.acceptWaveform(e.inputBuffer);
    };
    ctx.createMediaStreamSource(this.stream).connect(node);
    node.connect(ctx.destination); // ScriptProcessor only runs when connected; it outputs silence
    this.ctx = ctx;
    this.node = node;
  }

  /** Ignore audio while BlueRed itself is recording or speaking. */
  pause(on: boolean) {
    this.paused = on;
  }

  stop() {
    this.node?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.ctx = null;
    this.node = null;
    this.stream = null;
  }
}
