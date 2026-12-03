import { normalizePhone } from '../memory.ts';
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
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return { email: raw, name: raw };
  const p = ctx.memory.findPerson(raw);
  if (!p) return { name: raw, error: `I don't have a contact called "${raw}".` };
  if (!p.email) return { name: p.name, error: `I know ${p.name} but don't have their email address yet.` };
  return { email: p.email, name: p.name };
}

/** Bring WhatsApp Desktop to the front and press Enter in the chat it just opened. */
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
      const ok = await ctx.host.confirm(`${a.draft_only ? 'Open a WhatsApp draft' : 'Send this WhatsApp message'} to ${r.name} (+${r.phone})?\n\n"${message}"`);
      if (!ok) return 'The user cancelled the message.';
      await ctx.host.openExternal(`whatsapp://send?phone=${r.phone}&text=${encodeURIComponent(message)}`);
      if (a.draft_only) return `Opened a draft to ${r.name} in WhatsApp.`;
      const res = await ctx.host.powershell(PRESS_SEND);
      return res.stdout.includes('sent')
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
      const ok = await ctx.host.confirm(`Send this email?\n\nTo: ${r.name}${r.name !== r.email ? ` <${r.email}>` : ''}\nSubject: ${str(a.subject)}\n\n${str(a.body).slice(0, 1500)}`);
      if (!ok) return 'The user cancelled the email.';
      return ctx.mail.send(r.email!, str(a.subject), str(a.body));
    },
  },
];
