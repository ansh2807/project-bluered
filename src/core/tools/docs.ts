import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { buildDocx, buildResumeDocx, buildXlsx, chunkText, editXlsx, readXlsx, resumeHtml, searchChunks, type Chunk, type Resume, type SheetSpec } from '../docs.ts';
import { reportPage, slugify } from '../markdown.ts';
import { resolveUserPath } from './files.ts';
import { isInside } from './safety.ts';
import { bool, num, str, type Tool, type ToolContext } from './types.ts';

async function outPath(ctx: ToolContext, given: string, title: string, ext: string): Promise<string> {
  let p = given ? resolveUserPath(given, ctx.host) : path.join(ctx.host.workDir, 'Documents', `${slugify(title)}.${ext}`);
  if (!p.toLowerCase().endsWith(`.${ext}`)) p += `.${ext}`;
  await fs.mkdir(path.dirname(p), { recursive: true });
  for (let i = 2; await fs.stat(p).then(() => true, () => false); i++) p = p.replace(new RegExp(`( \\(\\d+\\))?\\.${ext}$`), ` (${i}).${ext}`);
  return p;
}

const TEXT_EXT = /\.(txt|md|csv|json|log|ini|xml|html?|js|ts|py|java|c|cpp|cs|sql|yml|yaml)$/i;

/** Plain text from common document types. */
export async function extractText(file: string): Promise<string> {
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXT.test(file)) return (await fs.readFile(file, 'utf8')).replace(/<[^>]+>/g, ' ');
  if (ext === '.docx' || ext === '.pptx') {
    const zip = await JSZip.loadAsync(await fs.readFile(file));
    const names = Object.keys(zip.files).filter((n) => (ext === '.docx' ? /^word\/document\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/).test(n)).sort();
    const xml = (await Promise.all(names.map((n) => zip.file(n)!.async('string')))).join('\n');
    return xml.replace(/<\/w:p>|<\/a:p>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  }
  if (ext === '.xlsx') return readXlsx(file, undefined, 2000);
  if (ext === '.pdf') {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(await fs.readFile(file)));
    const { text } = await pdfText(pdf, { mergePages: true });
    return Array.isArray(text) ? text.join('\n') : text;
  }
  return '';
}

const INDEX_FILE = (ctx: ToolContext) => path.join(ctx.host.workDir, '.index', 'documents.json');

export const docTools: Tool[] = [
  {
    name: 'create_word_document',
    description: 'Create a real Word (.docx) file from content written in Markdown (headings, bullets, numbered lists, tables, bold, links). Saved in BlueRed\\Documents unless a path is given.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string', description: 'Markdown body' }, path: { type: 'string' }, open: { type: 'boolean' } }, required: ['title', 'content'] },
    async run(a, ctx) {
      const p = await outPath(ctx, str(a.path), str(a.title), 'docx');
      await fs.writeFile(p, await buildDocx(str(a.title), str(a.content)));
      if (a.open === undefined || bool(a.open)) await ctx.host.openPath(p);
      return `Created ${p}`;
    },
  },
  {
    name: 'create_pdf',
    description: 'Create a nicely formatted PDF from Markdown content.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' }, path: { type: 'string' }, open: { type: 'boolean' } }, required: ['title', 'content'] },
    async run(a, ctx) {
      if (!ctx.host.htmlToPdf) return 'PDF export is not available here.';
      const p = await outPath(ctx, str(a.path), str(a.title), 'pdf');
      await ctx.host.htmlToPdf(reportPage(str(a.title), str(a.content)).replace('BlueRed research report', 'BlueRed'), p);
      if (a.open === undefined || bool(a.open)) await ctx.host.openPath(p);
      return `Created ${p}`;
    },
  },
  {
    name: 'create_excel_workbook',
    description: 'Create a real Excel (.xlsx) workbook. sheets_json: [{"name":"Budget","columns":["Item","Cost"],"rows":[["Rent",15000],["Total","=SUM(B2:B2)"]]}]. Numbers stay numbers; strings starting with = become formulas.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, sheets_json: { type: 'string' }, path: { type: 'string' }, open: { type: 'boolean' } }, required: ['title', 'sheets_json'] },
    async run(a, ctx) {
      let sheets: SheetSpec[];
      try { sheets = JSON.parse(str(a.sheets_json)); } catch { return 'sheets_json is not valid JSON.'; }
      if (!Array.isArray(sheets) || !sheets.length) return 'Provide at least one sheet.';
      const p = await outPath(ctx, str(a.path), str(a.title), 'xlsx');
      await fs.writeFile(p, await buildXlsx(str(a.title), sheets));
      if (a.open === undefined || bool(a.open)) await ctx.host.openPath(p);
      return `Created ${p} with ${sheets.length} sheet(s).`;
    },
  },
  {
    name: 'excel_read',
    description: 'Read the contents of an Excel workbook (first sheet or a named one).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, sheet: { type: 'string' } }, required: ['path'] },
    async run(a, ctx) {
      const p = resolveUserPath(str(a.path), ctx.host);
      const st = await fs.stat(p).catch(() => null);
      if (!st) return `${p} does not exist. Use search_files to find it.`;
      if (st.size > 50_000_000) return 'That workbook is over 50 MB — too large to read here.';
      return readXlsx(p, str(a.sheet) || undefined);
    },
  },
  {
    name: 'excel_add_row',
    description: 'Append a row to an Excel sheet. The workbook should be closed in Excel first.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, sheet: { type: 'string' }, values: { type: 'array', items: { type: 'string' } } }, required: ['path', 'values'] },
    async run(a, ctx) {
      const p = resolveUserPath(str(a.path), ctx.host);
      return editXlsx(p, (wb) => {
        const ws = a.sheet ? wb.getWorksheet(str(a.sheet)) : wb.worksheets[0];
        if (!ws) throw new Error(`No sheet "${a.sheet}".`);
        const vals = (a.values as unknown[]).map((v) => { const s = String(v); return /^-?[\d,]+(\.\d+)?$/.test(s) ? Number(s.replace(/,/g, '')) : /^=/.test(s) ? { formula: s.slice(1) } : s; });
        const row = ws.addRow(vals);
        return `Added row ${row.number} to ${ws.name}.`;
      });
    },
  },
  {
    name: 'excel_set_cell',
    description: 'Set one cell in an Excel sheet, e.g. cell "C5" to 1200 or "=SUM(C2:C4)".',
    parameters: { type: 'object', properties: { path: { type: 'string' }, sheet: { type: 'string' }, cell: { type: 'string' }, value: { type: 'string' } }, required: ['path', 'cell', 'value'] },
    async run(a, ctx) {
      const p = resolveUserPath(str(a.path), ctx.host);
      return editXlsx(p, (wb) => {
        const ws = a.sheet ? wb.getWorksheet(str(a.sheet)) : wb.worksheets[0];
        if (!ws) throw new Error(`No sheet "${a.sheet}".`);
        const v = str(a.value);
        ws.getCell(str(a.cell).toUpperCase()).value = /^-?[\d,]+(\.\d+)?$/.test(v) ? Number(v.replace(/,/g, '')) : /^=/.test(v) ? { formula: v.slice(1) } as any : v;
        return `Set ${ws.name}!${str(a.cell).toUpperCase()} = ${v}.`;
      });
    },
  },
  {
    name: 'create_resume',
    description: 'Build a professional, ATS-friendly résumé (Word + PDF) from the details the user gives. Ask for anything essential that is missing (name, experience) before calling.',
    parameters: { type: 'object', properties: { details: { type: 'string', description: 'Everything known about the person: roles, dates, achievements, education, skills, contact' }, target_role: { type: 'string' } }, required: ['details'] },
    async run(a, ctx) {
      const r = await ctx.runTask(`Details:\n${str(a.details)}${a.target_role ? `\nTarget role: ${a.target_role}` : ''}`, {
        system: 'Turn the details into a résumé. Output ONLY JSON: {"name","headline","contact":[],"summary","experience":[{"role","company","dates","location","bullets":[]}],"education":[{"degree","school","dates","detail"}],"skills":[],"projects":[{"name","detail"}],"certifications":[],"languages":[]}. ' +
          'Use strong action verbs and quantified results where the details support them. Never invent employers, dates, degrees or numbers that were not given. 3–5 bullets per role. Omit empty sections.',
        tools: [], category: 'creative', maxSteps: 1,
      });
      let resume: Resume;
      try { resume = JSON.parse(r.text.match(/\{[\s\S]*\}/)![0]); } catch { return 'Could not build the résumé structure — try giving the details again.'; }
      const docx = await outPath(ctx, '', `${resume.name} Resume`, 'docx');
      await fs.writeFile(docx, await buildResumeDocx(resume));
      let pdf = '';
      if (ctx.host.htmlToPdf) { pdf = docx.replace(/\.docx$/, '.pdf'); await ctx.host.htmlToPdf(resumeHtml(resume), pdf); }
      await ctx.host.openPath(pdf || docx);
      return `Résumé ready:\n${docx}${pdf ? `\n${pdf}` : ''}`;
    },
  },
  {
    name: 'index_folder',
    description: 'Read every document in a folder (PDF, Word, Excel, PowerPoint, text, code) so questions can be answered across them with ask_documents.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run(a, ctx) {
      const root = resolveUserPath(str(a.path), ctx.host);
      const { walkFiles } = await import('./files2.ts');
      const chunks: Chunk[] = [];
      let files = 0, skipped = 0;
      const todo: string[] = [];
      await walkFiles(root, (f, size) => { if (size < 30_000_000 && (TEXT_EXT.test(f) || /\.(docx|pptx|xlsx|pdf)$/i.test(f))) todo.push(f); }, 20_000);
      for (const f of todo.slice(0, 800)) {
        try { const t = await extractText(f); if (t.trim()) { chunks.push(...chunkText(f, t)); files++; } } catch { skipped++; }
      }
      const idxFile = INDEX_FILE(ctx);
      await fs.mkdir(path.dirname(idxFile), { recursive: true });
      let existing: Chunk[] = [];
      try { existing = JSON.parse(await fs.readFile(idxFile, 'utf8')); } catch { /* new */ }
      // isInside, not startsWith: re-indexing D:\\Docs must not wipe D:\\Docs2.
      const merged = [...existing.filter((c) => !isInside(c.file, root)), ...chunks];
      await fs.writeFile(idxFile, JSON.stringify(merged));
      if (!todo.length) return `No readable documents (PDF, Word, Excel, PowerPoint, text) found in ${root}.`;
      return `Indexed ${files} documents (${chunks.length} passages) from ${root}${skipped ? `; ${skipped} could not be read` : ''}. Ask me anything about them.`;
    },
  },
  {
    name: 'ask_documents',
    description: 'Answer a question using the indexed documents, citing which files the answer came from.',
    parameters: { type: 'object', properties: { question: { type: 'string' }, k: { type: 'number', description: 'How many passages to use (default 8, max 20)' } }, required: ['question'] },
    async run(a, ctx) {
      let chunks: Chunk[] = [];
      try { chunks = JSON.parse(await fs.readFile(INDEX_FILE(ctx), 'utf8')); } catch { return 'No documents indexed yet. Say "index my Documents folder" first.'; }
      const hits = searchChunks(chunks, str(a.question), Math.max(1, Math.min(20, Math.round(num(a.k, 8)))));
      if (!hits.length) return 'Nothing in the indexed documents matches that.';
      const context = hits.map((h, i) => `[${i + 1}] ${path.basename(h.file)}\n${h.text}`).join('\n\n');
      const r = await ctx.runTask(`Question: ${str(a.question)}\n\nPassages:\n${context}`, {
        system: 'Answer only from the passages. Cite them like [1] and name the files. If the passages do not contain the answer, say so.',
        tools: [], category: 'long_context', maxSteps: 1,
      });
      return `${r.text}\n\nSources: ${[...new Set(hits.map((h) => h.file))].join('; ')}`;
    },
  },
];
