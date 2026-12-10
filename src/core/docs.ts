/** Real Office files from markdown-ish content: Word (.docx), Excel (.xlsx), résumés, and a local document index. */
import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, HeadingLevel, LevelFormat, Packer, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import ExcelJS from 'exceljs';

// ── Word ─────────────────────────────────────────────────────
const FONT = 'Calibri';

function runs(text: string, base: { bold?: boolean; size?: number; color?: string } = {}): (TextRun | ExternalHyperlink)[] {
  const out: (TextRun | ExternalHyperlink)[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push(new TextRun({ text: text.slice(last, m.index), font: FONT, ...base }));
    const t = m[0];
    if (t.startsWith('**')) out.push(new TextRun({ text: t.slice(2, -2), bold: true, font: FONT, size: base.size, color: base.color }));
    else if (t.startsWith('`')) out.push(new TextRun({ text: t.slice(1, -1), font: 'Consolas', size: base.size, color: base.color }));
    else if (t.startsWith('[')) {
      const [, label, url] = t.match(/\[([^\]]+)\]\(([^)]+)\)/)!;
      out.push(new ExternalHyperlink({ link: url, children: [new TextRun({ text: label, style: 'Hyperlink', font: FONT, size: base.size })] }));
    } else out.push(new TextRun({ text: t.slice(1, -1), italics: true, font: FONT, ...base }));
    last = m.index! + t.length;
  }
  if (last < text.length) out.push(new TextRun({ text: text.slice(last), font: FONT, ...base }));
  return out;
}

function tableFrom(lines: string[]): Table {
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const head = cells(lines[0]);
  const body = lines.slice(2).map(cells);
  const width = Math.floor(9000 / head.length);
  const row = (c: string[], header: boolean) => new TableRow({
    tableHeader: header,
    children: head.map((_, i) => new TableCell({
      width: { size: width, type: WidthType.DXA },
      shading: header ? { type: ShadingType.CLEAR, color: 'auto', fill: 'DCE6F2' } : undefined,
      margins: { top: 60, bottom: 60, left: 100, right: 100 },
      children: [new Paragraph({ children: runs(c[i] ?? '', { bold: header, size: 20 }) })],
    })),
  });
  return new Table({ columnWidths: head.map(() => width), width: { size: 9000, type: WidthType.DXA }, rows: [row(head, true), ...body.map((b) => row(b, false))] });
}

export function markdownToDocxChildren(md: string): (Paragraph | Table)[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: (Paragraph | Table)[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    const h = l.match(/^(#{1,3})\s+(.*)/);
    if (h) {
      out.push(new Paragraph({ heading: [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3][h[1].length - 1], spacing: { before: 240, after: 120 }, children: runs(h[2]) }));
      continue;
    }
    if (l.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) {
      const block = [l, lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) block.push(lines[i++]);
      i--;
      out.push(tableFrom(block));
      out.push(new Paragraph({ children: [] }));
      continue;
    }
    const b = l.match(/^\s*[-*•]\s+(.*)/);
    if (b) { out.push(new Paragraph({ numbering: { reference: 'bullets', level: 0 }, children: runs(b[1]) })); continue; }
    const n = l.match(/^\s*\d+[.)]\s+(.*)/);
    if (n) { out.push(new Paragraph({ numbering: { reference: 'numbers', level: 0 }, children: runs(n[1]) })); continue; }
    if (/^```/.test(l)) {
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i])) code.push(lines[i]);
      for (const c of code) out.push(new Paragraph({ shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' }, children: [new TextRun({ text: c || ' ', font: 'Consolas', size: 19 })] }));
      continue;
    }
    out.push(new Paragraph({ spacing: { after: 120 }, children: runs(l.replace(/^>\s?/, '')) }));
  }
  return out;
}

const numbering = {
  config: [
    { reference: 'bullets', levels: [{ level: 0, format: LevelFormat.BULLET, text: '•', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] },
    { reference: 'numbers', levels: [{ level: 0, format: LevelFormat.DECIMAL, text: '%1.', alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] },
  ],
};
const page = { size: { width: 11906, height: 16838 }, margin: { top: 1300, right: 1300, bottom: 1300, left: 1300 } }; // A4

export async function buildDocx(title: string, markdown: string): Promise<Buffer> {
  const body = markdown.replace(/^#\s+.*\n/, '');
  const doc = new Document({
    creator: 'BlueRed', title,
    styles: { default: { document: { run: { font: FONT, size: 22 } } } },
    numbering,
    sections: [{
      properties: { page },
      children: [
        new Paragraph({ heading: HeadingLevel.TITLE, spacing: { after: 240 }, children: [new TextRun({ text: title, font: FONT, size: 44, bold: true, color: '1F2A44' })] }),
        ...markdownToDocxChildren(body),
      ],
    }],
  });
  return Packer.toBuffer(doc);
}

// ── Résumé ───────────────────────────────────────────────────
export interface Resume {
  name: string; headline?: string; contact?: string[]; summary?: string;
  experience?: { role: string; company: string; dates?: string; location?: string; bullets?: string[] }[];
  education?: { degree: string; school: string; dates?: string; detail?: string }[];
  skills?: string[]; projects?: { name: string; detail: string }[]; certifications?: string[]; languages?: string[];
}

export async function buildResumeDocx(r: Resume): Promise<Buffer> {
  const accent = '2563EB';
  const section = (t: string) => new Paragraph({
    spacing: { before: 220, after: 80 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: accent, space: 2 } },
    children: [new TextRun({ text: t.toUpperCase(), bold: true, size: 22, color: accent, font: FONT })],
  });
  const kids: Paragraph[] = [
    new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.name, bold: true, size: 40, font: FONT, color: '111827' })] }),
  ];
  if (r.headline) kids.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: r.headline, size: 22, color: '4B5563', font: FONT })] }));
  if (r.contact?.length) kids.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 120 }, children: [new TextRun({ text: r.contact.join('  |  '), size: 19, color: '4B5563', font: FONT })] }));
  if (r.summary) { kids.push(section('Summary'), new Paragraph({ children: runs(r.summary, { size: 21 }) })); }
  if (r.experience?.length) {
    kids.push(section('Experience'));
    for (const e of r.experience) {
      kids.push(new Paragraph({ spacing: { before: 100 }, children: [new TextRun({ text: e.role, bold: true, font: FONT, size: 22 }), new TextRun({ text: ` — ${e.company}${e.location ? `, ${e.location}` : ''}`, font: FONT, size: 22 }), ...(e.dates ? [new TextRun({ text: `\t${e.dates}`, font: FONT, size: 20, color: '6B7280' })] : [])], tabStops: [{ type: 'right' as any, position: 9300 }] }));
      for (const b of e.bullets ?? []) kids.push(new Paragraph({ numbering: { reference: 'bullets', level: 0 }, children: runs(b, { size: 21 }) }));
    }
  }
  if (r.projects?.length) { kids.push(section('Projects')); for (const p of r.projects) kids.push(new Paragraph({ children: [new TextRun({ text: `${p.name}: `, bold: true, font: FONT, size: 21 }), ...runs(p.detail, { size: 21 })] })); }
  if (r.education?.length) {
    kids.push(section('Education'));
    for (const e of r.education) kids.push(new Paragraph({ tabStops: [{ type: 'right' as any, position: 9300 }], children: [new TextRun({ text: e.degree, bold: true, font: FONT, size: 22 }), new TextRun({ text: ` — ${e.school}${e.detail ? ` · ${e.detail}` : ''}`, font: FONT, size: 22 }), ...(e.dates ? [new TextRun({ text: `\t${e.dates}`, font: FONT, size: 20, color: '6B7280' })] : [])] }));
  }
  if (r.skills?.length) { kids.push(section('Skills'), new Paragraph({ children: [new TextRun({ text: r.skills.join(' · '), font: FONT, size: 21 })] })); }
  if (r.certifications?.length) { kids.push(section('Certifications')); for (const c of r.certifications) kids.push(new Paragraph({ numbering: { reference: 'bullets', level: 0 }, children: runs(c, { size: 21 }) })); }
  if (r.languages?.length) { kids.push(section('Languages'), new Paragraph({ children: [new TextRun({ text: r.languages.join(' · '), font: FONT, size: 21 })] })); }
  const doc = new Document({ creator: 'BlueRed', title: `${r.name} — Résumé`, numbering, styles: { default: { document: { run: { font: FONT, size: 21 } } } }, sections: [{ properties: { page: { ...page, margin: { top: 900, right: 1000, bottom: 900, left: 1000 } } }, children: kids }] });
  return Packer.toBuffer(doc);
}

export function resumeHtml(r: Resume): string {
  const e = (s = '') => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
body{font:10.5pt/1.45 Calibri,"Segoe UI",Arial,sans-serif;color:#111827;margin:0;padding:34px 44px}
h1{font-size:24pt;text-align:center;margin:0}.hl{text-align:center;color:#4b5563}.ct{text-align:center;color:#4b5563;font-size:9.5pt;margin-bottom:8px}
h2{font-size:11pt;color:#2563eb;letter-spacing:.08em;border-bottom:1.5px solid #2563eb;margin:14px 0 6px;padding-bottom:2px}
.row{display:flex;justify-content:space-between}.d{color:#6b7280;font-size:9.5pt}ul{margin:3px 0 6px 18px;padding:0}li{margin:1px 0}
</style></head><body><h1>${e(r.name)}</h1>${r.headline ? `<div class="hl">${e(r.headline)}</div>` : ''}${r.contact?.length ? `<div class="ct">${r.contact.map(e).join(' &nbsp;|&nbsp; ')}</div>` : ''}
${r.summary ? `<h2>SUMMARY</h2><div>${e(r.summary)}</div>` : ''}
${r.experience?.length ? `<h2>EXPERIENCE</h2>${r.experience.map((x) => `<div class="row"><div><b>${e(x.role)}</b> — ${e(x.company)}${x.location ? `, ${e(x.location)}` : ''}</div><div class="d">${e(x.dates)}</div></div><ul>${(x.bullets ?? []).map((b) => `<li>${e(b)}</li>`).join('')}</ul>`).join('')}` : ''}
${r.projects?.length ? `<h2>PROJECTS</h2>${r.projects.map((p) => `<div><b>${e(p.name)}:</b> ${e(p.detail)}</div>`).join('')}` : ''}
${r.education?.length ? `<h2>EDUCATION</h2>${r.education.map((x) => `<div class="row"><div><b>${e(x.degree)}</b> — ${e(x.school)}${x.detail ? ` · ${e(x.detail)}` : ''}</div><div class="d">${e(x.dates)}</div></div>`).join('')}` : ''}
${r.skills?.length ? `<h2>SKILLS</h2><div>${r.skills.map(e).join(' · ')}</div>` : ''}
${r.certifications?.length ? `<h2>CERTIFICATIONS</h2><ul>${r.certifications.map((c) => `<li>${e(c)}</li>`).join('')}</ul>` : ''}
${r.languages?.length ? `<h2>LANGUAGES</h2><div>${r.languages.map(e).join(' · ')}</div>` : ''}
</body></html>`;
}

// ── Excel ────────────────────────────────────────────────────
export interface SheetSpec { name: string; columns: string[]; rows: (string | number | null)[][] }

const coerce = (v: unknown) => {
  if (typeof v === 'number' || v === null) return v;
  const s = String(v ?? '').trim();
  if (/^-?[\d,]+(\.\d+)?$/.test(s) && !/^0\d/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^=/.test(s)) return { formula: s.slice(1) };
  return s;
};

export async function buildXlsx(title: string, sheets: SheetSpec[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'BlueRed';
  wb.title = title;
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name.slice(0, 31).replace(/[\\/?*[\]:]/g, ' ') || 'Sheet1', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.addRow(s.columns);
    for (const r of s.rows) ws.addRow(r.map(coerce));
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
    head.alignment = { vertical: 'middle' };
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: s.columns.length } };
    s.columns.forEach((c, i) => {
      const lens = [c.length, ...s.rows.map((r) => String(r[i] ?? '').length)];
      ws.getColumn(i + 1).width = Math.min(60, Math.max(10, Math.max(...lens) + 2));
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function editXlsx(file: string, edit: (wb: ExcelJS.Workbook) => string | void): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const msg = edit(wb) ?? 'Saved.';
  await wb.xlsx.writeFile(file);
  return msg;
}

export async function readXlsx(file: string, sheet?: string, maxRows = 60): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = sheet ? wb.getWorksheet(sheet) : wb.worksheets[0];
  if (!ws) return `No sheet "${sheet}". Sheets: ${wb.worksheets.map((w) => w.name).join(', ')}`;
  const rows: string[] = [];
  ws.eachRow((row, n) => {
    if (n > maxRows) return;
    const vals = (row.values as unknown[]).slice(1).map((v: any) => (v && typeof v === 'object' ? (v.result ?? v.text ?? (v.formula ? `=${v.formula}` : JSON.stringify(v))) : (v ?? '')));
    rows.push(`${n}: ${vals.join(' | ')}`);
  });
  return `${ws.name} (${ws.rowCount} rows; sheets: ${wb.worksheets.map((w) => w.name).join(', ')})\n${rows.join('\n')}`;
}

// ── document index (RAG-lite) ────────────────────────────────
export interface Chunk { file: string; text: string; terms: Record<string, number> }
const STOP = new Set('the a an and or of to in on for is are was were be by with as at from that this it its into your you we our not but have has had can will'.split(' '));
export const tokenize = (s: string) => s.toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]{2,}/gu)?.filter((w) => !STOP.has(w)) ?? [];

export function chunkText(file: string, text: string, size = 1400): Chunk[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  const out: Chunk[] = [];
  for (let i = 0; i < clean.length; i += size - 200) {
    const t = clean.slice(i, i + size);
    if (t.length < 40) continue;
    const terms: Record<string, number> = {};
    for (const w of tokenize(t)) terms[w] = (terms[w] ?? 0) + 1;
    out.push({ file, text: t, terms });
  }
  return out;
}

/** BM25 ranking over chunks. */
export function searchChunks(chunks: Chunk[], query: string, k = 8): Chunk[] {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !chunks.length) return [];
  const N = chunks.length;
  const avg = chunks.reduce((s, c) => s + Object.values(c.terms).reduce((a, b) => a + b, 0), 0) / N;
  const df = Object.fromEntries(q.map((t) => [t, chunks.filter((c) => c.terms[t]).length]));
  return chunks
    .map((c) => {
      const len = Object.values(c.terms).reduce((a, b) => a + b, 0);
      const score = q.reduce((s, t) => {
        const f = c.terms[t] ?? 0;
        if (!f) return s;
        const idf = Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));
        return s + idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (len / avg))));
      }, 0);
      return { c, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((x) => x.c);
}
