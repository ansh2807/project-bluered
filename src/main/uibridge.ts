/** Request/response over IPC: the main process asks the HUD to do something (camera, recorder…) and awaits the result. */
import type { WebContents } from 'electron';

export class UiRequests {
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private seq = 0;

  constructor(private target: () => WebContents | null) {}

  request<T = unknown>(kind: string, payload: unknown = {}, timeoutMs = 30_000): Promise<T> {
    const wc = this.target();
    if (!wc) return Promise.reject(new Error('BlueRed window is not ready.'));
    const id = `u${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${kind} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      wc.send('ui:request', { id, kind, payload });
    });
  }

  respond(id: string, ok: boolean, data: unknown) {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (ok) p.resolve(data);
    else p.reject(new Error(String(data ?? 'failed')));
  }
}
