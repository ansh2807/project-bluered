import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fsError, isExecutable, isInside, isSecretPath, riskyWriteReason } from './safety.ts';
import { bool, clamp, num, str, type Host, type Tool } from './types.ts';

const KNOWN = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music', 'OneDrive'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'AppData', '$RECYCLE.BIN', 'System Volume Information', '.cache', '__pycache__']);

/** A known folder, following Windows' OneDrive redirection when the plain one is missing. */
function knownFolder(host: Host, name: string): string {
  const plain = path.join(host.homeDir, name);
  if (name === 'OneDrive' || existsSync(plain)) return plain;
  const redirected = path.join(host.homeDir, 'OneDrive', name);
  return existsSync(redirected) ? redirected : plain;
}

/**
 * Expand the ways people and models name files into one absolute path:
 * "~\\x", "Downloads/x.pdf", "%USERPROFILE%\\x", "file:///C:/x", quoted paths, a bare
 * "x.txt" (goes into the BlueRed folder). Desktop/Documents follow OneDrive redirection.
 */
export function resolveUserPath(p: string, host: Host): string {
  let s = p.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  if (/^file:\/\//i.test(s)) {
    try { s = decodeURIComponent(new URL(s).pathname); if (/^\/[a-z]:/i.test(s)) s = s.slice(1); } catch { /* keep as typed */ }
  }
  s = s.replace(/^%(userprofile|homepath)%/i, host.homeDir).replace(/^\$(env:)?(userprofile|home)\b/i, host.homeDir);
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(host.homeDir, s.slice(1));
  const first = s.split(/[\\/]/)[0];
  const known = KNOWN.find((k) => k.toLowerCase() === first.toLowerCase() || `my ${k.toLowerCase()}` === first.toLowerCase());
  if (known && !path.isAbsolute(s)) s = path.join(knownFolder(host, known), s.slice(first.length));
  else if (!path.isAbsolute(s)) s = path.join(host.workDir, s);
  else {
    // "C:\\Users\\me\\Desktop\\x" when Desktop really lives under OneDrive.
    const rel = isInside(s, host.homeDir) ? path.relative(host.homeDir, s) : '';
    const top = rel.split(/[\\/]/)[0];
    const k = KNOWN.find((x) => x !== 'OneDrive' && x.toLowerCase() === top.toLowerCase());
    if (k && !existsSync(path.join(host.homeDir, k))) s = path.join(knownFolder(host, k), rel.slice(top.length));
  }
  return path.normalize(s);
}

/** Ask before reading credential stores and BlueRed's own settings (API keys). */
export async function allowSecretRead(p: string, host: Host): Promise<boolean> {
  if (!isSecretPath(p, host)) return true;
  return host.confirm(`BlueRed wants to read a file that may contain passwords or keys:\n${p}\n\nAllow?`);
}

/** Ask before opening something that would run a program. */
export async function allowOpen(p: string, host: Host): Promise<boolean> {
  if (!isExecutable(p)) return true;
  return host.confirm(`Opening this file runs a program:\n${p}\n\nOnly allow it if you trust where it came from. Open it?`);
}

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
      const roots = a.folder ? [resolveUserPath(str(a.folder), host)] : [...new Set(KNOWN.map((k) => knownFolder(host, k)))];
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
    description: 'Open a file or folder with its default app (PDF viewer, Word, Explorer…). Opening a program or script asks the user first.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Full path, or shortcuts like "Downloads/report.pdf" or "~/Desktop"' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      if (!existsSync(p)) return `${p} does not exist. Use search_files to find the right path.`;
      if (!(await allowOpen(p, host))) return 'The user declined to open it.';
      const err = await host.openPath(p);
      return err ? `Could not open ${p}: ${err}` : `Opened ${p}`;
    },
  },
  {
    name: 'list_folder',
    description: 'List what is inside a folder (sub-folders first, marked [dir]).',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Folder path, e.g. "Downloads" or "D:\\\\Projects"' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      try {
        const entries = (await fs.readdir(p, { withFileTypes: true }))
          .sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
        const lines = entries.slice(0, 200).map((e) => (e.isDirectory() ? `[dir] ${e.name}` : e.name));
        return `${p} (${entries.length} items)\n${lines.join('\n')}${entries.length > 200 ? `\n… ${entries.length - 200} more not shown` : ''}`;
      } catch (e: any) {
        return `Cannot list ${fsError(e, p)}`;
      }
    },
  },
  {
    name: 'read_text_file',
    description: 'Read a plain-text file (txt, md, csv, json, code, logs). For PDF/Word/Excel use ask_documents or excel_read.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, max_chars: { type: 'number', description: 'Default 20000, max 200000' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      try {
        const st = await fs.stat(p);
        if (st.isDirectory()) return `${p} is a folder — use list_folder.`;
        if (!(await allowSecretRead(p, host))) return 'The user declined to share that file.';
        const max = clamp(num(a.max_chars, 20_000), 500, 200_000);
        // Read only what we need (UTF-8 is at most 4 bytes per char), never the whole of a huge log.
        const fh = await fs.open(p, 'r');
        let buf: Buffer;
        try {
          const want = Math.min(st.size, max * 4);
          buf = Buffer.alloc(want);
          const { bytesRead } = await fh.read(buf, 0, want, 0);
          buf = buf.subarray(0, bytesRead);
        } finally { await fh.close(); }
        if (buf.subarray(0, 8000).includes(0) && !(buf[0] === 0xff && buf[1] === 0xfe)) return `${p} is a binary file, not text. Use open_path to open it, or ask_documents for PDF/Word files.`;
        let text = buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2).toString('utf16le') : buf.toString('utf8').replace(/^\uFEFF/, '');
        const more = text.length > max || st.size > buf.length;
        if (text.length > max) text = text.slice(0, max);
        return more ? `${text}\n…[truncated — file is ${Math.round(st.size / 1024)} KB; showing the first ${max} characters]` : text;
      } catch (e: any) {
        return `Cannot read ${fsError(e, p)}`;
      }
    },
  },
  {
    name: 'write_text_file',
    description: 'Create, overwrite or append to a text file. A bare file name goes into the user\'s BlueRed folder. Overwriting an existing file, or writing to system/AppData/startup locations or script files, asks the user first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'e.g. "notes.txt", "Documents/plan.md" or a full path' },
        content: { type: 'string' },
        append: { type: 'boolean', description: 'Add to the end instead of replacing (default false)' },
      },
      required: ['path', 'content'],
    },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      const risk = riskyWriteReason(p, host) || (isSecretPath(p, host) ? 'it is a credentials or settings file' : '');
      if (risk && !(await host.confirm(`BlueRed wants to write a file where ${risk}:\n${p}\n\nAllow?`))) return 'The user declined.';
      const st = await fs.stat(p).catch(() => null);
      if (st?.isDirectory()) return `${p} is a folder. Give a file name inside it.`;
      const append = bool(a.append);
      if (st && !append && !risk && !(await host.confirm(`Overwrite existing file?\n${p}`))) return 'The user declined to overwrite.';
      try {
        await fs.mkdir(path.dirname(p), { recursive: true });
        if (append) await fs.appendFile(p, (st && st.size ? '\n' : '') + str(a.content), 'utf8');
        else await fs.writeFile(p, str(a.content), 'utf8');
      } catch (e: any) {
        return `Could not save: ${fsError(e, p)}`;
      }
      return `${append ? 'Appended to' : 'Saved'} ${p}`;
    },
  },
];
