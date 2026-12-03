import fs from 'node:fs/promises';
import path from 'node:path';
import { clamp, num, str, type Host, type Tool } from './types.ts';

const KNOWN = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music', 'OneDrive'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'AppData', '$RECYCLE.BIN', 'System Volume Information', '.cache', '__pycache__']);

/** Expand "~", "Downloads/x.pdf" style shortcuts into absolute paths. */
export function resolveUserPath(p: string, host: Host): string {
  let s = p.trim().replace(/^["']|["']$/g, '');
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(host.homeDir, s.slice(1));
  const first = s.split(/[\\/]/)[0];
  const known = KNOWN.find((k) => k.toLowerCase() === first.toLowerCase());
  if (known && !path.isAbsolute(s)) s = path.join(host.homeDir, known, s.slice(first.length));
  if (!path.isAbsolute(s)) s = path.join(host.workDir, s);
  return path.normalize(s);
}

const within = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

async function walk(root: string, tokens: string[], out: { path: string; mtime: number; size: number }[], budget: { left: number }, depth = 0) {
  if (depth > 7 || budget.left <= 0 || out.length >= 200) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (--budget.left <= 0) return;
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const full = path.join(root, e.name);
    const lower = e.name.toLowerCase();
    if (tokens.every((t) => lower.includes(t))) {
      try {
        const st = await fs.stat(full);
        out.push({ path: full + (e.isDirectory() ? path.sep : ''), mtime: st.mtimeMs, size: st.size });
      } catch { /* unreadable */ }
    }
    if (e.isDirectory()) await walk(full, tokens, out, budget, depth + 1);
  }
}

export const fileTools: Tool[] = [
  {
    name: 'search_files',
    description: 'Find files or folders by name in the user\'s Desktop, Documents, Downloads, Pictures, Videos, Music and OneDrive. Returns newest matches first.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words that appear in the file name, e.g. "invoice november pdf"' },
        folder: { type: 'string', description: 'Optional folder to search instead, e.g. "D:\\\\projects"' },
      },
      required: ['query'],
    },
    async run(a, { host }) {
      const tokens = str(a.query).toLowerCase().split(/\s+/).filter(Boolean);
      if (!tokens.length) return 'Give me something to search for.';
      const roots = a.folder ? [resolveUserPath(str(a.folder), host)] : KNOWN.map((k) => path.join(host.homeDir, k));
      const found: { path: string; mtime: number; size: number }[] = [];
      const budget = { left: 60_000 };
      for (const r of roots) await walk(r, tokens, found, budget);
      if (!found.length) return `No files matching "${a.query}".`;
      found.sort((x, y) => y.mtime - x.mtime);
      return found.slice(0, 15).map((f) => `${f.path}  (${new Date(f.mtime).toLocaleDateString('en-IN')}, ${(f.size / 1024).toFixed(0)} KB)`).join('\n');
    },
  },
  {
    name: 'open_path',
    description: 'Open a file or folder with its default app.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      const err = await host.openPath(p);
      return err ? `Could not open ${p}: ${err}` : `Opened ${p}`;
    },
  },
  {
    name: 'list_folder',
    description: 'List what is inside a folder.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      try {
        const entries = await fs.readdir(p, { withFileTypes: true });
        const lines = entries.slice(0, 200).map((e) => (e.isDirectory() ? `[dir] ${e.name}` : e.name));
        return `${p} (${entries.length} items)\n${lines.join('\n')}`;
      } catch (e: any) {
        return `Cannot read ${p}: ${e.code ?? e.message}`;
      }
    },
  },
  {
    name: 'read_text_file',
    description: 'Read a text-based file (txt, md, csv, json, code, logs).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, max_chars: { type: 'number' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      try {
        const st = await fs.stat(p);
        if (st.size > 20 * 1024 * 1024) return 'File is too large to read (over 20 MB).';
        const text = await fs.readFile(p, 'utf8');
        const max = clamp(num(a.max_chars, 20_000), 500, 200_000);
        return text.length > max ? `${text.slice(0, max)}\n…[truncated, ${text.length} chars total]` : text;
      } catch (e: any) {
        return `Cannot read ${p}: ${e.code ?? e.message}`;
      }
    },
  },
  {
    name: 'write_text_file',
    description: 'Create or overwrite a text file. Relative paths go into the user\'s BlueRed folder. Overwriting an existing file asks the user first.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      if (!within(p, host.homeDir) && !p.toLowerCase().startsWith(host.workDir.toLowerCase())) {
        if (!(await host.confirm(`BlueRed wants to write a file outside your user folder:\n${p}\n\nAllow?`))) return 'User declined.';
      }
      const exists = await fs.stat(p).then(() => true, () => false);
      if (exists && !(await host.confirm(`Overwrite existing file?\n${p}`))) return 'User declined to overwrite.';
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(p, str(a.content), 'utf8');
      return `Saved ${p}`;
    },
  },
];
