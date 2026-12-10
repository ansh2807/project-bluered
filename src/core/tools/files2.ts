import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveUserPath } from './files.ts';
import { bool, clamp, num, str, type Tool } from './types.ts';

/** Undo log for copy / move / rename (kept in memory for this session). */
const history: { op: 'move' | 'copy' | 'rename'; from: string; to: string; at: number }[] = [];

const exists = (p: string) => fs.stat(p).then(() => true, () => false);
const kb = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

async function uniqueTarget(p: string): Promise<string> {
  if (!(await exists(p))) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; ; i++) { const c = path.join(dir, `${name} (${i})${ext}`); if (!(await exists(c))) return c; }
}

async function walkFiles(root: string, cb: (file: string, size: number) => void | Promise<void>, limit = 50_000) {
  let seen = 0;
  const go = async (d: string, depth: number) => {
    if (depth > 12 || seen > limit) return;
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('$')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) await go(full, depth + 1);
      else if (e.isFile()) { seen++; try { await cb(full, (await fs.stat(full)).size); } catch { /* unreadable */ } }
    }
  };
  await go(root, 0);
}

const hashFile = (file: string) => new Promise<string>((resolve, reject) => {
  const h = createHash('sha256');
  createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

const TYPE_FOLDERS: [string, RegExp][] = [
  ['Images', /\.(jpe?g|png|gif|webp|heic|bmp|svg|tiff?|raw)$/i], ['Videos', /\.(mp4|mkv|mov|avi|webm|wmv|flv)$/i],
  ['Audio', /\.(mp3|wav|m4a|flac|aac|ogg|opus)$/i], ['Documents', /\.(pdf|docx?|txt|rtf|odt|md|pptx?|xlsx?|csv|ods)$/i],
  ['Archives', /\.(zip|rar|7z|tar|gz|bz2|xz)$/i], ['Installers', /\.(exe|msi|apk|dmg)$/i], ['Code', /\.(js|ts|py|java|c|cpp|cs|html|css|json|sh|bat|ps1)$/i],
];

const SENSITIVE = /\b(otp|password|passcode|pin)\b|^\d{4,8}$|^\d{12,19}$|-----BEGIN|sk-[a-z0-9]|AIza[\w-]{20}/i;

export const fileTools2: Tool[] = [
  {
    name: 'copy_file',
    description: 'Copy a file or folder to another folder or path.',
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
    async run(a, { host }) {
      const from = resolveUserPath(str(a.from), host);
      let to = resolveUserPath(str(a.to), host);
      if ((await fs.stat(to).catch(() => null))?.isDirectory()) to = path.join(to, path.basename(from));
      to = await uniqueTarget(to);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.cp(from, to, { recursive: true });
      history.push({ op: 'copy', from, to, at: Date.now() });
      return `Copied to ${to}`;
    },
  },
  {
    name: 'move_file',
    description: 'Move a file or folder. Can be undone with undo_file_operation.',
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
    async run(a, { host }) {
      const from = resolveUserPath(str(a.from), host);
      let to = resolveUserPath(str(a.to), host);
      if ((await fs.stat(to).catch(() => null))?.isDirectory()) to = path.join(to, path.basename(from));
      to = await uniqueTarget(to);
      await fs.mkdir(path.dirname(to), { recursive: true });
      try { await fs.rename(from, to); } catch { await fs.cp(from, to, { recursive: true }); await fs.rm(from, { recursive: true }); }
      history.push({ op: 'move', from, to, at: Date.now() });
      return `Moved to ${to}`;
    },
  },
  {
    name: 'rename_file',
    description: 'Rename a file or folder (new name only, same folder).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, new_name: { type: 'string' } }, required: ['path', 'new_name'] },
    async run(a, { host }) {
      const from = resolveUserPath(str(a.path), host);
      const to = await uniqueTarget(path.join(path.dirname(from), path.basename(str(a.new_name))));
      await fs.rename(from, to);
      history.push({ op: 'rename', from, to, at: Date.now() });
      return `Renamed to ${path.basename(to)}`;
    },
  },
  {
    name: 'delete_file',
    description: 'Send a file or folder to the Recycle Bin (recoverable). The user confirms.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    dangerous: true,
    confirmText: (a) => `Move this to the Recycle Bin?\n${a.path}`,
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      await fs.access(p);
      if (!host.trash) return 'Recycle Bin is not available here.';
      await host.trash(p);
      return `Moved ${path.basename(p)} to the Recycle Bin.`;
    },
  },
  {
    name: 'undo_file_operation',
    description: 'Undo the last copy, move or rename BlueRed did.',
    parameters: { type: 'object', properties: {} },
    async run(_a, { host }) {
      const h = history.pop();
      if (!h) return 'Nothing to undo.';
      if (h.op === 'copy') { if (!host.trash) return 'Cannot undo here.'; await host.trash(h.to); return `Removed the copy ${h.to}.`; }
      await fs.rename(h.to, h.from);
      return `Put ${path.basename(h.from)} back where it was.`;
    },
  },
  {
    name: 'file_info',
    description: 'Size, dates and type of a file or folder.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      const st = await fs.stat(p);
      let size = st.size, count = 1;
      if (st.isDirectory()) { size = 0; count = 0; await walkFiles(p, (_f, s) => { size += s; count++; }); }
      return `${p}\n${st.isDirectory() ? `Folder with ${count} files` : 'File'} · ${kb(size)}\nCreated ${st.birthtime.toLocaleString('en-IN')} · Modified ${st.mtime.toLocaleString('en-IN')}`;
    },
  },
  {
    name: 'folder_size',
    description: 'How big a folder is, and its 10 largest files.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      let total = 0;
      const big: [string, number][] = [];
      await walkFiles(p, (f, s) => { total += s; big.push([f, s]); if (big.length > 200) { big.sort((x, y) => y[1] - x[1]); big.length = 50; } });
      big.sort((x, y) => y[1] - x[1]);
      return `${p}: ${kb(total)}\nLargest:\n${big.slice(0, 10).map(([f, s]) => `  ${kb(s)}  ${path.relative(p, f)}`).join('\n')}`;
    },
  },
  {
    name: 'find_duplicates',
    description: 'Find duplicate files (same content) in a folder and how much space they waste.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const root = resolveUserPath(str(a.path), host);
      const bySize = new Map<number, string[]>();
      await walkFiles(root, (f, s) => { if (s > 0) bySize.set(s, [...(bySize.get(s) ?? []), f]); }, 20_000);
      const groups: string[][] = [];
      let wasted = 0;
      for (const [size, files] of bySize) {
        if (files.length < 2) continue;
        const byHash = new Map<string, string[]>();
        for (const f of files) { try { const h = await hashFile(f); byHash.set(h, [...(byHash.get(h) ?? []), f]); } catch { /* skip */ } }
        for (const g of byHash.values()) if (g.length > 1) { groups.push(g); wasted += size * (g.length - 1); }
      }
      if (!groups.length) return 'No duplicates found.';
      return `${groups.length} sets of duplicates, ${kb(wasted)} wasted:\n${groups.slice(0, 15).map((g) => g.map((f) => `  ${path.relative(root, f)}`).join('\n')).join('\n  —\n')}`;
    },
  },
  {
    name: 'reveal_in_explorer',
    description: 'Open File Explorer with a file selected.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) { const p = resolveUserPath(str(a.path), host); host.reveal ? host.reveal(p) : await host.openPath(path.dirname(p)); return `Showing ${p}`; },
  },
  {
    name: 'fuzzy_find_and_open',
    description: 'Find the best-matching file by loose words ("last month invoice pdf") and open it.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run(a, ctx) {
      const res = await ctx.callTool('search_files', { query: str(a.query) });
      const first = res.split('\n')[0]?.replace(/\s+\(.*\)$/, '').trim();
      if (!first || res.startsWith('No files')) {
        // retry with fewer words
        const words = str(a.query).split(/\s+/).filter((w) => w.length > 2).slice(0, 2).join(' ');
        const r2 = words ? await ctx.callTool('search_files', { query: words }) : '';
        const f2 = r2.split('\n')[0]?.replace(/\s+\(.*\)$/, '').trim();
        if (!f2 || r2.startsWith('No files')) return `Nothing matches "${a.query}".`;
        await ctx.host.openPath(f2);
        return `Opened ${f2}`;
      }
      await ctx.host.openPath(first);
      return `Opened ${first}`;
    },
  },
  {
    name: 'zip_folder',
    description: 'Compress a file or folder into a .zip next to it.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      const out = await uniqueTarget(`${p.replace(/[\\/]$/, '')}.zip`);
      const r = await host.powershell('Compress-Archive -LiteralPath $env:BR_SRC -DestinationPath $env:BR_DST -CompressionLevel Optimal; if ($?) { "ok" }', { BR_SRC: p, BR_DST: out });
      return r.stdout.includes('ok') ? `Created ${out}` : `Zip failed: ${r.stderr.slice(0, 200)}`;
    },
  },
  {
    name: 'unzip_archive',
    description: 'Extract a .zip into a folder next to it.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const p = resolveUserPath(str(a.path), host);
      const out = await uniqueTarget(p.replace(/\.zip$/i, ''));
      const r = await host.powershell('Expand-Archive -LiteralPath $env:BR_SRC -DestinationPath $env:BR_DST; if ($?) { "ok" }', { BR_SRC: p, BR_DST: out });
      return r.stdout.includes('ok') ? `Extracted to ${out}` : `Unzip failed: ${r.stderr.slice(0, 200)}`;
    },
  },
  {
    name: 'sort_folder_by_type',
    description: 'Tidy a messy folder: move files into Images, Videos, Audio, Documents, Archives, Installers, Code and Other subfolders. Shows a preview and asks first.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, { host }) {
      const root = resolveUserPath(str(a.path), host);
      const files = (await fs.readdir(root, { withFileTypes: true })).filter((e) => e.isFile());
      if (!files.length) return 'No loose files to sort.';
      const plan = files.map((f) => ({ f: f.name, to: TYPE_FOLDERS.find(([, re]) => re.test(f.name))?.[0] ?? 'Other' }));
      const counts = plan.reduce<Record<string, number>>((m, p) => ((m[p.to] = (m[p.to] ?? 0) + 1), m), {});
      if (!(await host.confirm(`Sort ${files.length} files in ${root}?\n\n${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join('\n')}`))) return 'Cancelled.';
      for (const p of plan) {
        const dir = path.join(root, p.to);
        await fs.mkdir(dir, { recursive: true });
        const to = await uniqueTarget(path.join(dir, p.f));
        await fs.rename(path.join(root, p.f), to);
        history.push({ op: 'move', from: path.join(root, p.f), to, at: Date.now() });
      }
      return `Sorted ${files.length} files: ${Object.entries(counts).map(([k, v]) => `${v} → ${k}`).join(', ')}.`;
    },
  },
  {
    name: 'batch_rename',
    description: 'Rename many files at once in a folder: find/replace text in names, or number them with a prefix. Shows a preview and asks first.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' }, match: { type: 'string', description: 'Only files whose name contains this (or *.jpg style)' },
        find: { type: 'string' }, replace: { type: 'string' }, prefix: { type: 'string', description: 'Rename to "<prefix> 001.ext", "<prefix> 002.ext"…' },
      },
      required: ['path'],
    },
    async run(a, { host }) {
      const root = resolveUserPath(str(a.path), host);
      const m = str(a.match);
      const re = m.includes('*') ? new RegExp(`^${m.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i') : null;
      const files = (await fs.readdir(root, { withFileTypes: true })).filter((e) => e.isFile() && (!m || (re ? re.test(e.name) : e.name.toLowerCase().includes(m.toLowerCase())))).map((e) => e.name).sort();
      if (!files.length) return 'No files match.';
      const pad = String(files.length).length < 3 ? 3 : String(files.length).length;
      const plan = files.map((f, i) => {
        const { name, ext } = path.parse(f);
        const next = a.prefix ? `${str(a.prefix)} ${String(i + 1).padStart(pad, '0')}${ext}` : a.find ? `${name.split(str(a.find)).join(str(a.replace))}${ext}` : f;
        return { f, next };
      }).filter((p) => p.next !== p.f);
      if (!plan.length) return 'Nothing would change.';
      if (!(await host.confirm(`Rename ${plan.length} files?\n\n${plan.slice(0, 8).map((p) => `${p.f} → ${p.next}`).join('\n')}${plan.length > 8 ? `\n… and ${plan.length - 8} more` : ''}`))) return 'Cancelled.';
      for (const p of plan) {
        const to = await uniqueTarget(path.join(root, p.next));
        await fs.rename(path.join(root, p.f), to);
        history.push({ op: 'rename', from: path.join(root, p.f), to, at: Date.now() });
      }
      return `Renamed ${plan.length} files.`;
    },
  },
  {
    name: 'clean_temp_files',
    description: 'Free space by deleting temporary files older than a day from the user\'s Temp folder. The user confirms.',
    parameters: { type: 'object', properties: {} },
    dangerous: true,
    confirmText: () => 'Delete temporary files older than 1 day from your Temp folder? Files in use are skipped.',
    async run(_a) {
      const tmp = os.tmpdir();
      let freed = 0, count = 0;
      const cutoff = Date.now() - 86_400_000;
      for (const e of await fs.readdir(tmp, { withFileTypes: true })) {
        const p = path.join(tmp, e.name);
        try {
          const st = await fs.stat(p);
          if (st.mtimeMs > cutoff) continue;
          let size = st.size;
          if (st.isDirectory()) { size = 0; await walkFiles(p, (_f, s) => { size += s; }, 5000); }
          await fs.rm(p, { recursive: true, force: true });
          freed += size; count++;
        } catch { /* in use */ }
      }
      return `Cleaned ${count} items, freed about ${kb(freed)}.`;
    },
  },
  {
    name: 'clipboard_history',
    description: 'Show recent things the user copied (newest first). Passwords and one-time codes are never kept.',
    parameters: { type: 'object', properties: { count: { type: 'number' } } },
    async run(a, { ui }) {
      const h = ui.clipboardHistory().slice(0, clamp(Math.round(num(a.count, 10)), 1, 50));
      return h.length ? h.map((t, i) => `${i + 1}. ${t.replace(/\s+/g, ' ').slice(0, 140)}`).join('\n') : 'Clipboard history is empty.';
    },
  },
  {
    name: 'copy_from_clipboard_history',
    description: 'Put an earlier clipboard item back on the clipboard (1 = most recent).',
    parameters: { type: 'object', properties: { index: { type: 'number' } }, required: ['index'] },
    async run(a, { ui, host }) {
      const t = ui.clipboardHistory()[Math.round(num(a.index, 1)) - 1];
      if (!t) return 'No item at that position.';
      await host.clipboardWrite(t);
      return `Copied: ${t.slice(0, 80)}`;
    },
  },
];

export const isSensitiveClip = (t: string) => SENSITIVE.test(t.trim());
export const _hist = history;
export { uniqueTarget, walkFiles, bool };
