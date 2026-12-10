import { normalizePhone } from '../memory.ts';
import { resolveUserPath } from './files.ts';
import { clamp, num, str, type Tool, type ToolContext } from './types.ts';

/** Accepts a saved contact name or a raw number; returns digits with country code. */
function resolvePhone(to: string, ctx: ToolContext): { phone?: string; name: string; error?: string } {
  const raw = to.trim();
  if (/^[+\d][\d\s()-]{6,}$/.test(raw)) return { phone: normalizePhone(raw), name: raw };
  const p = ctx.memory.findPerson(raw);
  if (!p) return { name: raw, error: `I don't have a contact called "${raw}". Tell me their number and I'll remember it.` };
  if (!p.phone) return { name: p.name, error: `I know ${p.name} but don't have their phone number yet.` };
  return { phone: p.phone, name: p.name };
}

function resolveEmail(to: string, ctx: ToolContext): { email?: string; name: string; error?: string } {
  const raw = to.trim();
  if (/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(raw)) return { email: raw, name: raw };
  if (/[,;]/.test(raw) && raw.includes('@')) return { name: raw, error: 'Send to one address at a time.' };
  const p = ctx.memory.findPerson(raw);
  if (!p) return { name: raw, error: `I don't have a contact called "${raw}".` };
  if (!p.email) return { name: p.name, error: `I know ${p.name} but don't have their email address yet.` };
  return { email: p.email, name: p.name };
}

/** How long WhatsApp Desktop needs to open a chat / attach a pasted file (tests shorten these). */
export const WA_TIMING = { openChatMs: 2500, attachMs: 2200, retryMs: 800 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Focus WhatsApp Desktop through the native input helper (works with the Windows 11
 * "WhatsApp.Root" process and the foreground lock, unlike WScript AppActivate), retrying
 * while the chat opens. Returns false if the window never appeared.
 */
async function focusWhatsApp(ctx: ToolContext): Promise<boolean> {
  const input = ctx.host.input!;
  for (let i = 0; i < 3; i++) {
    const r = await input({ op: 'window', action: 'focus', title: 'WhatsApp' });
    if (!/^no window|^err/i.test(r.trim())) return true;
    await sleep(WA_TIMING.retryMs);
  }
  return false;
}

/** Legacy fallback when the native helper is unavailable: bring WhatsApp to the front and press Enter. */
const PRESS_SEND = `
Start-Sleep -Milliseconds 2500
$w = New-Object -ComObject WScript.Shell
$ok = $w.AppActivate('WhatsApp')
Start-Sleep -Milliseconds 600
$w.SendKeys('{ENTER}')
if ($ok) { 'sent' } else { 'nofocus' }`;

export const commsTools: Tool[] = [
  {
    name: 'send_whatsapp',
    description: 'Send a WhatsApp message through WhatsApp Desktop. "to" is a saved contact name or a phone number. The user confirms before it is sent. Set draft_only to just open the chat with the text typed in.',
    parameters: {
      type: 'object',
      properties: { to: { type: 'string' }, message: { type: 'string' }, draft_only: { type: 'boolean' } },
      required: ['to', 'message'],
    },
    async run(a, ctx) {
      if (ctx.host.platform !== 'win32') return 'WhatsApp sending works on Windows only.';
      const r = resolvePhone(str(a.to), ctx);
      if (r.error) return r.error;
      const message = str(a.message);
      if (!message.trim() && !a.draft_only) return 'The message is empty.';
      const ok = await ctx.host.confirm(`${a.draft_only ? 'Open a WhatsApp draft' : 'Send this WhatsApp message'} to ${r.name} (+${r.phone})?\n\n"${message}"`);
      if (!ok) return 'The user cancelled the message.';
      await ctx.host.openExternal(`whatsapp://send?phone=${r.phone}&text=${encodeURIComponent(message)}`);
      if (a.draft_only) return `Opened a draft to ${r.name} in WhatsApp.`;
      let sent: boolean;
      if (ctx.host.input) {
        await sleep(WA_TIMING.openChatMs);
        sent = await focusWhatsApp(ctx);
        if (sent) await ctx.host.input({ op: 'keys', combo: 'enter' });
      } else sent = (await ctx.host.powershell(PRESS_SEND)).stdout.includes('sent');
      return sent
        ? `Sent to ${r.name} on WhatsApp.`
        : `Opened the chat with ${r.name}, but couldn't focus WhatsApp to press send. The message is typed in — press Enter there.`;
    },
  },
  {
    name: 'check_email',
    description: 'List recent emails from the user\'s inbox (sender, subject, date, snippet). Optional search text and unread-only filter.',
    parameters: {
      type: 'object',
      properties: { unread_only: { type: 'boolean' }, limit: { type: 'number' }, search: { type: 'string', description: 'Text to search in sender/subject/body' } },
    },
    async run(a, { mail }) {
      if (!mail.configured()) return 'Email isn\'t set up yet. Add your address and app password in Settings → Email.';
      const list = await mail.list({ unreadOnly: !!a.unread_only, limit: clamp(Math.round(num(a.limit, 10)), 1, 30), search: a.search ? str(a.search) : undefined });
      if (!list.length) return a.unread_only ? 'No unread emails.' : 'No emails found.';
      return list.map((m) => `#${m.uid} ${m.unread ? '[unread] ' : ''}${m.date} — ${m.from}\n   ${m.subject}\n   ${m.snippet}`).join('\n');
    },
  },
  {
    name: 'read_email',
    description: 'Read the full text of one email by its number from check_email.',
    parameters: { type: 'object', properties: { uid: { type: 'number' } }, required: ['uid'] },
    async run(a, { mail }) {
      if (!mail.configured()) return 'Email isn\'t set up yet.';
      const m = await mail.read(Math.round(num(a.uid, 0)));
      return `From: ${m.from}\nTo: ${m.to}\nDate: ${m.date}\nSubject: ${m.subject}\n\n${m.text.slice(0, 10_000)}`;
    },
  },
  {
    name: 'send_email',
    description: 'Send an email from the user\'s account. "to" is an email address or a saved contact name. The user sees the full email and confirms before sending.',
    parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'subject', 'body'] },
    async run(a, ctx) {
      if (!ctx.mail.configured()) return 'Email isn\'t set up yet. Add your address and app password in Settings → Email.';
      const r = resolveEmail(str(a.to), ctx);
      if (r.error) return r.error;
      // Subjects are single-line: a CR/LF would let text inject extra mail headers.
      const subject = str(a.subject).replace(/[\r\n]+/g, ' ').trim();
      const body = str(a.body);
      const ok = await ctx.host.confirm(`Send this email?\n\nTo: ${r.name}${r.name !== r.email ? ` <${r.email}>` : ''}\nSubject: ${subject}\n\n${body.slice(0, 1500)}${body.length > 1500 ? `\n… (${body.length - 1500} more characters)` : ''}`);
      if (!ok) return 'The user cancelled the email.';
      return ctx.mail.send(r.email!, subject, body);
    },
  },

  {
    name: 'whatsapp_send_file',
    description: 'Send a file (photo, PDF, document) to a WhatsApp contact or number through WhatsApp Desktop. The user confirms.',
    parameters: { type: 'object', properties: { to: { type: 'string' }, path: { type: 'string' }, caption: { type: 'string' } }, required: ['to', 'path'] },
    async run(a, ctx) {
      if (ctx.host.platform !== 'win32') return 'Windows only.';
      const r = resolvePhone(str(a.to), ctx);
      if (r.error) return r.error;
      const file = resolveUserPath(str(a.path), ctx.host);
      const fsp = await import('node:fs/promises');
      if (!(await fsp.stat(file).then((s) => s.isFile(), () => false))) return `${file} does not exist. Use search_files to find it.`;
      if (!(await ctx.host.confirm(`Send this file to ${r.name} (+${r.phone}) on WhatsApp?\n\n${file}${a.caption ? `\n\nCaption: ${a.caption}` : ''}`))) return 'The user cancelled.';
      await ctx.host.openExternal(`whatsapp://send?phone=${r.phone}${a.caption ? `&text=${encodeURIComponent(str(a.caption))}` : ''}`);
      // Put the file on the clipboard as a file drop, paste it into the chat, then send.
      if (ctx.host.input) {
        await ctx.host.powershell('Set-Clipboard -LiteralPath $env:BR_FILE', { BR_FILE: file });
        await sleep(WA_TIMING.openChatMs);
        if (!(await focusWhatsApp(ctx))) return `Opened the chat with ${r.name} and copied the file — press Ctrl+V and Enter in WhatsApp.`;
        await ctx.host.input({ op: 'keys', combo: 'ctrl+v' });
        await sleep(WA_TIMING.attachMs);
        await ctx.host.input({ op: 'keys', combo: 'enter' });
        return `Sent ${file.split(/[\\/]/).pop()} to ${r.name}.`;
      }
      const res = await ctx.host.powershell(`
Set-Clipboard -LiteralPath $env:BR_FILE
Start-Sleep -Milliseconds 2500
$w = New-Object -ComObject WScript.Shell
$ok = $w.AppActivate('WhatsApp')
Start-Sleep -Milliseconds 700
$w.SendKeys('^v')
Start-Sleep -Milliseconds 2200
$w.SendKeys('{ENTER}')
if ($ok) { 'sent' } else { 'nofocus' }`, { BR_FILE: file });
      return res.stdout.includes('sent') ? `Sent ${file.split(/[\\/]/).pop()} to ${r.name}.` : `Opened the chat with ${r.name} and copied the file — press Ctrl+V and Enter in WhatsApp.`;
    },
  },
  {
    name: 'read_whatsapp_chats',
    description: 'Open WhatsApp Desktop (optionally a specific contact\'s chat) and read what is on screen — unread chats or recent messages.',
    parameters: { type: 'object', properties: { contact: { type: 'string' } } },
    async run(a, ctx) {
      if (a.contact) {
        const r = resolvePhone(str(a.contact), ctx);
        if (r.error) return r.error;
        await ctx.host.openExternal(`whatsapp://send?phone=${r.phone}`);
      } else await ctx.host.openExternal('whatsapp:');
      await new Promise((res) => setTimeout(res, 2500));
      const shot = await ctx.host.captureScreen();
      return ctx.askVision(a.contact
        ? 'This is a WhatsApp chat. Transcribe the most recent messages (who said what, with times if visible), newest last.'
        : 'This is the WhatsApp chat list. List the chats with unread messages (name, unread count, last message preview). If none look unread, list the 5 most recent chats.', shot);
    },
  },
  {
    name: 'whatsapp_call',
    description: 'Open a contact\'s WhatsApp chat ready for a call (WhatsApp has no API to start the call itself — the user taps the call button).',
    parameters: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
    async run(a, ctx) {
      const r = resolvePhone(str(a.to), ctx);
      if (r.error) return r.error;
      await ctx.host.openExternal(`whatsapp://send?phone=${r.phone}`);
      return `Opened ${r.name}'s chat — tap the call button at the top right.`;
    },
  },
  {
    name: 'reply_email',
    description: 'Reply to the most recent email (optionally from a specific sender or about a subject). The user sees the full reply and confirms.',
    parameters: { type: 'object', properties: { from: { type: 'string', description: 'Sender name/address or subject words to find the email' }, body: { type: 'string' } }, required: ['body'] },
    async run(a, ctx) {
      if (!ctx.mail.configured()) return 'Email isn\'t set up yet.';
      const list = await ctx.mail.list({ limit: 1, search: a.from ? str(a.from) : undefined });
      const m = list[0];
      if (!m) return 'I couldn\'t find that email.';
      const addr = m.from.match(/<([^>]+)>/)?.[1] ?? m.from.trim();
      const subject = (/^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`).replace(/[\r\n]+/g, ' ');
      if (!(await ctx.host.confirm(`Reply to ${m.from}?\nSubject: ${subject}\n\n${str(a.body).slice(0, 1500)}`))) return 'The user cancelled the reply.';
      return ctx.mail.send(addr, subject, str(a.body));
    },
  },
  {
    name: 'clear_junk_folder',
    description: 'Empty the Junk/Spam folder (moves it to Trash). The user confirms.',
    parameters: { type: 'object', properties: {} },
    dangerous: true,
    confirmText: () => 'Move everything in your Junk/Spam folder to Trash?',
    async run(_a, { mail }) {
      if (!mail.configured() || !mail.clearJunk) return 'Email isn\'t set up yet.';
      const n = await mail.clearJunk();
      return `Moved ${n} junk emails to Trash.`;
    },
  },
  {
    name: 'add_contact',
    description: 'Save a contact (name with phone and/or email) for WhatsApp and email.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, note: { type: 'string' } }, required: ['name'] },
    async run(a, { memory }) {
      const p = memory.upsert('person', str(a.name), { phone: a.phone, email: a.email, details: a.note });
      return `Saved ${p.name}${p.phone ? ` · +${p.phone}` : ''}${p.email ? ` · ${p.email}` : ''}.`;
    },
  },
  {
    name: 'list_contacts',
    description: 'List saved contacts.',
    parameters: { type: 'object', properties: { search: { type: 'string' } } },
    async run(a, { memory }) {
      const l = memory.search(str(a.search), 'person');
      return l.length ? l.map((p) => `${p.name}${p.phone ? ` · +${p.phone}` : ''}${p.email ? ` · ${p.email}` : ''}${p.details ? ` — ${p.details}` : ''}`).join('\n') : 'No contacts saved yet.';
    },
  },
];
