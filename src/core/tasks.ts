/** A small personal task board: tasks grouped by project, with optional due dates. */

export interface Task { id: string; title: string; project: string; due?: string; done: boolean; created: number; doneAt?: number }
export interface TaskPersistence { load(): Task[]; save(t: Task[]): void }

export class TaskBoard {
  private tasks: Task[];
  constructor(private store: TaskPersistence, private now: () => number = Date.now) {
    this.tasks = store.load();
  }
  private save() { this.store.save(this.tasks); }

  add(title: string, project = 'General', due?: string): Task {
    const t: Task = { id: `t${this.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`, title: title.trim(), project: project.trim() || 'General', due, done: false, created: this.now() };
    this.tasks.push(t);
    this.save();
    return t;
  }

  find(idOrTitle: string): Task | undefined {
    const q = idOrTitle.trim().toLowerCase();
    return this.tasks.find((t) => t.id === idOrTitle) ?? this.tasks.find((t) => !t.done && t.title.toLowerCase().includes(q));
  }

  complete(idOrTitle: string): Task | undefined {
    const t = this.find(idOrTitle);
    if (t) { t.done = true; t.doneAt = this.now(); this.save(); }
    return t;
  }

  remove(idOrTitle: string): boolean {
    const t = this.find(idOrTitle);
    if (!t) return false;
    this.tasks = this.tasks.filter((x) => x !== t);
    this.save();
    return true;
  }

  open(project?: string): Task[] {
    return this.tasks.filter((t) => !t.done && (!project || t.project.toLowerCase() === project.toLowerCase()))
      .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.created - b.created);
  }

  summary(): string {
    const open = this.open();
    if (!open.length) return 'No open tasks.';
    const byProject = new Map<string, Task[]>();
    for (const t of open) byProject.set(t.project, [...(byProject.get(t.project) ?? []), t]);
    return [...byProject].map(([p, ts]) => `${p}:\n${ts.map((t) => `  - ${t.title}${t.due ? ` (due ${t.due})` : ''} [${t.id}]`).join('\n')}`).join('\n');
  }
}
