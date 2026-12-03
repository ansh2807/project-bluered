/** Background jobs: long research and coding runs that keep going while the user carries on. */

export type JobKind = 'research' | 'coding';
export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface Job {
  id: string;
  kind: JobKind;
  title: string;
  status: JobStatus;
  started: number;
  finished?: number;
  /** Folder or file the user should open when it's done. */
  output?: string;
  summary?: string;
  costUsd: number;
  log: string[];
}

export interface JobPersistence { load(): Job[]; save(jobs: Job[]): void }

export interface JobHandle {
  job: Job;
  signal: AbortSignal;
  log(line: string): void;
  addCost(usd: number): void;
}

export type JobRunner = (h: JobHandle) => Promise<{ output?: string; summary: string }>;

export class JobManager {
  private jobs: Job[];
  private controllers = new Map<string, AbortController>();
  private listeners = new Set<(j: Job) => void>();

  constructor(private store: JobPersistence, private now: () => number = Date.now) {
    // Anything still "running" from a previous session died with the app.
    this.jobs = store.load().map((j) => (j.status === 'running' ? { ...j, status: 'failed', summary: 'BlueRed was closed while this job ran.' } : j));
  }

  onChange(fn: (j: Job) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(j: Job) {
    this.store.save(this.jobs.slice(0, 50));
    for (const l of this.listeners) l(structuredClone(j));
  }

  list(): Job[] {
    return structuredClone(this.jobs);
  }

  get(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  running(): Job[] {
    return this.jobs.filter((j) => j.status === 'running');
  }

  start(kind: JobKind, title: string, runner: JobRunner): Job {
    const job: Job = { id: `j${this.now().toString(36)}`, kind, title, status: 'running', started: this.now(), costUsd: 0, log: [] };
    this.jobs.unshift(job);
    const ac = new AbortController();
    this.controllers.set(job.id, ac);
    const handle: JobHandle = {
      job,
      signal: ac.signal,
      log: (line) => { job.log.push(line.slice(0, 300)); if (job.log.length > 200) job.log.shift(); this.emit(job); },
      addCost: (usd) => { job.costUsd += usd; },
    };
    this.emit(job);
    runner(handle)
      .then((r) => { job.status = 'done'; job.output = r.output; job.summary = r.summary; })
      .catch((e: any) => {
        job.status = ac.signal.aborted ? 'cancelled' : 'failed';
        job.summary = ac.signal.aborted ? 'Cancelled.' : String(e?.message ?? e).slice(0, 500);
      })
      .finally(() => {
        job.finished = this.now();
        this.controllers.delete(job.id);
        this.emit(job);
      });
    return job;
  }

  cancel(id: string): boolean {
    const c = this.controllers.get(id);
    if (!c) return false;
    c.abort();
    return true;
  }
}
