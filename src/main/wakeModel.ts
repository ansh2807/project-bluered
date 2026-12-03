import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const WAKE_MODEL_FILE = 'vosk-model-small-en-us-0.15.tar.gz';
const MODEL_URLS = [
  `https://raw.githubusercontent.com/ccoreilly/vosk-browser/gh-pages/models/${WAKE_MODEL_FILE}`,
  `https://ccoreilly.github.io/vosk-browser/models/${WAKE_MODEL_FILE}`,
];
const MIN_BYTES = 30_000_000; // the real model is ~41 MB; anything smaller is a broken download

/** Where the wake-word model can live: bundled with the installer, next to the dev checkout, or downloaded. */
export function modelCandidates(opts: { resourcesPath?: string; appPath: string; userData: string }): string[] {
  return [
    opts.resourcesPath && path.join(opts.resourcesPath, 'models', WAKE_MODEL_FILE),
    path.join(opts.appPath, 'models', WAKE_MODEL_FILE),
    path.join(opts.userData, 'models', WAKE_MODEL_FILE),
  ].filter(Boolean) as string[];
}

export function findModel(candidates: string[]): string | null {
  for (const c of candidates) {
    try {
      if (fs.statSync(c).size >= MIN_BYTES) return c;
    } catch { /* missing */ }
  }
  return null;
}

let inflight: Promise<string> | null = null;

/** Download the model once (≈41 MB), reporting progress 0–1. Concurrent callers share one download. */
export function downloadModel(dest: string, onProgress: (p: number) => void): Promise<string> {
  inflight ??= (async () => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.part`;
    let lastErr: unknown;
    for (const url of MODEL_URLS) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const total = Number(res.headers.get('content-length')) || 41_184_862;
        let got = 0;
        const counter = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, ctl) {
            got += chunk.byteLength;
            onProgress(Math.min(1, got / total));
            ctl.enqueue(chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body.pipeThrough(counter) as any), fs.createWriteStream(tmp));
        if (fs.statSync(tmp).size < MIN_BYTES) throw new Error('Download incomplete');
        fs.renameSync(tmp, dest);
        return dest;
      } catch (e) {
        lastErr = e;
        fs.rmSync(tmp, { force: true });
      }
    }
    throw new Error(`Could not download the wake-word model: ${(lastErr as Error)?.message ?? lastErr}`);
  })().finally(() => { inflight = null; });
  return inflight;
}
