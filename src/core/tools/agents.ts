import fs from 'node:fs/promises';
import path from 'node:path';
import { reportPage, slugify } from '../markdown.ts';
import { webTools } from './web.ts';
import { clamp, num, str, type Tool, type ToolContext } from './types.ts';

const RESEARCH_SYSTEM = `You are BlueRed's research agent, working in the background.
Research the topic thoroughly using web_search and fetch_webpage:
- Run several differently-worded searches and read the most relevant, most authoritative sources (official sites, primary data, reputable outlets). Note publication dates; prefer recent information.
- Read at least {N} sources before writing. Never invent facts, numbers or links — only use what you actually read.
When finished, reply with ONLY the final report in Markdown:
# <clear title>
**Key findings** — 3 to 6 bullets.
Then well-organised sections. Use a comparison table when comparing options. Cite sources inline as [1], [2].
End with "## Sources" — a numbered list of "[n] Title — URL".`;

const CODING_SYSTEM = `You are BlueRed's coding agent, building a project in the background inside its own folder.
Use write_file / read_file / list_files to create the code and run_command to install dependencies, build and run tests (the working directory is the project folder).
- Plan briefly, then build working, complete code — no placeholders or TODO stubs.
- After writing code, actually run it or its tests. If something fails, read the error, fix it and run again.
- Keep commands non-interactive (pass -y / --yes flags) and short-running; never start servers that don't exit.
- Finish with a README.md explaining what it is, how to set it up and how to run it.
When done, reply with a short summary of what you built, how to run it, and anything the user must do (e.g. add an API key).`;

/** Tools for the coding agent, all locked to one project folder. */
export function projectTools(dir: string): Tool[] {
  const inside = (p: string) => {
    const full = path.resolve(dir, p);
    const rel = path.relative(dir, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path "${p}" is outside the project folder.`);
    return full;
  };
  return [
    {
      name: 'write_file',
      description: 'Create or overwrite a file in the project (path relative to project root).',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      async run(a) {
        const full = inside(str(a.path));
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, str(a.content), 'utf8');
        return `Wrote ${a.path} (${str(a.content).length} chars)`;
      },
    },
    {
      name: 'read_file',
      description: 'Read a file in the project.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      async run(a) {
        const t = await fs.readFile(inside(str(a.path)), 'utf8');
        return t.length > 30_000 ? t.slice(0, 30_000) + '\n…[truncated]' : t;
      },
    },
    {
      name: 'list_files',
      description: 'List all files in the project (skips node_modules, .git, virtualenvs).',
      parameters: { type: 'object', properties: {} },
      async run() {
        const out: string[] = [];
        const walk = async (d: string) => {
          for (const e of await fs.readdir(d, { withFileTypes: true })) {
            if (['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build'].includes(e.name)) continue;
            const full = path.join(d, e.name);
            if (e.isDirectory()) await walk(full);
            else out.push(path.relative(dir, full));
            if (out.length > 500) return;
          }
        };
        await walk(dir);
        return out.join('\n') || '(empty project)';
      },
    },
    {
      name: 'run_command',
      description: 'Run a shell command in the project folder (PowerShell on Windows). Returns exit code and output. Use for installs, builds and tests.',
      parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_sec: { type: 'number', description: 'Default 120, max 600' } }, required: ['command'] },
      async run(a, { host }) {
        const cmd = str(a.command);
        const blocked = /\b(format|diskpart|shutdown|reg\s+(add|delete)|bcdedit|Remove-Item\s+[^|;]*-Recurse[^|;]*[A-Za-z]:\\|rm\s+-rf\s+[/~])/i;
        const foreignPath = (cmd.match(/[A-Za-z]:[\\/][^\s"'|;]*/g) ?? []).find((p) => !path.resolve(p).toLowerCase().startsWith(dir.toLowerCase()));
        if (blocked.test(cmd) || foreignPath) return `Refused: the command touches system settings or files outside the project${foreignPath ? ` (${foreignPath})` : ''}.`;
        const r = await host.run(cmd, dir, clamp(num(a.timeout_sec, 120), 5, 600) * 1000);
        const out = `${r.stdout}\n${r.stderr}`.trim();
        return `exit code ${r.code}\n${out.length > 8000 ? '…' + out.slice(-8000) : out || '(no output)'}`;
      },
    },
  ];
}

async function uniqueDir(base: string, name: string): Promise<string> {
  let dir = path.join(base, name);
  for (let n = 2; await fs.stat(dir).then(() => true, () => false); n++) dir = path.join(base, `${name}-${n}`);
  return dir;
}

function startResearch(ctx: ToolContext, topic: string, deep: boolean) {
  return ctx.jobs.start('research', topic, async (h) => {
    h.log(`Researching (${deep ? 'deep' : 'quick'}): ${topic}`);
    const r = await ctx.runTask(`Research this and write the report: ${topic}`, {
      system: RESEARCH_SYSTEM.replace('{N}', deep ? '8' : '4'),
      tools: webTools.filter((t) => t.name !== 'open_url'),
      category: 'research',
      maxSteps: deep ? 40 : 20,
      signal: h.signal,
      onEvent: (e) => {
        if (e.type === 'tool') h.log(e.name === 'web_search' ? `Searching: ${e.args.query}` : e.name === 'fetch_webpage' ? `Reading: ${e.args.url}` : e.name);
        if (e.type === 'route') h.log(`Model: ${e.label}`);
        if (e.type === 'fallback') h.log(`${e.from} unavailable — switching`);
      },
    });
    h.addCost(r.costUsd);
    const md = r.text.trim();
    if (md.length < 200) throw new Error(`The research run ended without a full report: ${md.slice(0, 200)}`);
    const title = md.match(/^#\s+(.+)/m)?.[1]?.trim() ?? topic;
    const dir = path.join(ctx.host.workDir, 'Reports');
    await fs.mkdir(dir, { recursive: true });
    const base = path.join(dir, `${new Date().toISOString().slice(0, 10)}-${slugify(title)}`);
    await fs.writeFile(`${base}.md`, md, 'utf8');
    await fs.writeFile(`${base}.html`, reportPage(title, md), 'utf8');
    h.log(`Saved ${base}.html`);
    return { output: `${base}.html`, summary: `Report ready: ${title}` };
  });
}

function startCoding(ctx: ToolContext, description: string, name: string) {
  return ctx.jobs.start('coding', name, async (h) => {
    const dir = await uniqueDir(path.join(ctx.host.workDir, 'Projects'), slugify(name));
    await fs.mkdir(dir, { recursive: true });
    h.log(`Project folder: ${dir}`);
    const r = await ctx.runTask(`Build this project:\n${description}\n\nProject folder: ${dir}\nOS: ${ctx.host.platform === 'win32' ? 'Windows (PowerShell)' : ctx.host.platform}`, {
      system: CODING_SYSTEM,
      tools: projectTools(dir),
      category: 'coding',
      maxSteps: 45,
      signal: h.signal,
      onEvent: (e) => {
        if (e.type === 'tool') h.log(e.name === 'run_command' ? `$ ${e.args.command}` : `${e.name.replace('_', ' ')} ${e.args.path ?? ''}`);
        if (e.type === 'route') h.log(`Model: ${e.label}`);
        if (e.type === 'fallback') h.log(`${e.from} unavailable — switching`);
      },
    });
    h.addCost(r.costUsd);
    return { output: dir, summary: r.text.trim().slice(0, 1500) || 'Project finished.' };
  });
}

export const agentTools: Tool[] = [
  {
    name: 'start_research',
    description: 'Start a background research job. It searches the web, reads sources and saves a cited report (HTML + Markdown) in the BlueRed\\Reports folder, then notifies the user. Use for anything bigger than a quick lookup.',
    parameters: {
      type: 'object',
      properties: { topic: { type: 'string', description: 'What to research, with any specifics the user gave' }, depth: { type: 'string', enum: ['quick', 'deep'] } },
      required: ['topic'],
    },
    async run(a, ctx) {
      const job = startResearch(ctx, str(a.topic), a.depth === 'deep');
      return `Started research job ${job.id}. I'll notify the user when the report is ready.`;
    },
  },
  {
    name: 'start_coding_project',
    description: 'Start a background coding agent that builds a complete project (writes files, installs packages, runs and fixes it) in BlueRed\\Projects, then notifies the user.',
    parameters: {
      type: 'object',
      properties: { description: { type: 'string', description: 'Full spec of what to build, including language/framework if the user said' }, name: { type: 'string', description: 'Short project name' } },
      required: ['description'],
    },
    dangerous: true,
    confirmText: (a) => `Start a coding agent?\n\n"${str(a.name) || 'new project'}": ${str(a.description).slice(0, 400)}\n\nIt will create files and run build commands (npm, pip, etc.) inside your BlueRed\\Projects folder.`,
    async run(a, ctx) {
      const job = startCoding(ctx, str(a.description), str(a.name) || str(a.description).split(/\s+/).slice(0, 4).join(' '));
      return `Started coding job ${job.id}. I'll notify the user when it's done.`;
    },
  },
  {
    name: 'list_jobs',
    description: 'Show background jobs (research and coding) with their status.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { jobs }) {
      const l = jobs.list().slice(0, 10);
      if (!l.length) return 'No background jobs yet.';
      return l.map((j) => `${j.id} [${j.status}] ${j.kind}: ${j.title}${j.output ? ` → ${j.output}` : ''}${j.status === 'running' ? ` — ${j.log.at(-1) ?? ''}` : j.summary ? ` — ${j.summary.slice(0, 120)}` : ''}`).join('\n');
    },
  },
  {
    name: 'cancel_job',
    description: 'Cancel a running background job by id.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async run(a, { jobs }) {
      return jobs.cancel(str(a.id)) ? 'Cancelling.' : 'No running job with that id.';
    },
  },
];
