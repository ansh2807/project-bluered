import { ImapFlow, type SearchObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import type { MailClient, MailSummary } from '../core/tools/types.ts';

export interface MailConfig {
  address: string;
  password: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
}

/** Sensible defaults from the address domain; Gmail/Outlook/Yahoo need an app password. */
export function mailDefaults(address: string): Pick<MailConfig, 'imapHost' | 'imapPort' | 'smtpHost' | 'smtpPort'> {
  const domain = address.split('@')[1]?.toLowerCase() ?? '';
  if (/(outlook|hotmail|live)\./.test(domain)) return { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587 };
  if (domain.startsWith('yahoo.')) return { imapHost: 'imap.mail.yahoo.com', imapPort: 993, smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465 };
  if (domain === 'gmail.com' || domain === 'googlemail.com') return { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 };
  return { imapHost: `imap.${domain}`, imapPort: 993, smtpHost: `smtp.${domain}`, smtpPort: 465 };
}

const fmtAddr = (a?: { name?: string; address?: string }[]) => (a ?? []).map((x) => (x.name ? `${x.name} <${x.address}>` : x.address)).join(', ');
const fmtDate = (d?: Date | string) => (d ? new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const strip = (html: string) => html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export class ImapMailClient implements MailClient {
  constructor(private cfg: () => MailConfig | null) {}

  configured(): boolean {
    return !!this.cfg();
  }

  private async withInbox<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const cfg = this.cfg();
    if (!cfg) throw new Error('Email is not set up.');
    const client = new ImapFlow({ host: cfg.imapHost, port: cfg.imapPort, secure: true, auth: { user: cfg.address, pass: cfg.password }, logger: false });
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      return await fn(client);
    } finally {
      lock.release();
      await client.logout().catch(() => {});
    }
  }

  async list(opts: { unreadOnly?: boolean; limit?: number; search?: string; days?: number }): Promise<MailSummary[]> {
    return this.withInbox(async (c) => {
      const isGmail = this.cfg()!.imapHost.includes('gmail');
      let query: SearchObject = opts.unreadOnly ? { seen: false } : { all: true };
      if (opts.search) {
        query = isGmail
          ? { ...(opts.unreadOnly ? { seen: false } : {}), gmraw: opts.search }
          : { ...(opts.unreadOnly ? { seen: false } : {}), or: [{ from: opts.search }, { subject: opts.search }, { body: opts.search }] };
      }
      if (opts.days) query = { ...query, since: new Date(Date.now() - opts.days * 86_400_000) };
      const uids = ((await c.search(query, { uid: true })) || []).slice(-(opts.limit ?? 10));
      if (!uids.length) return [];
      const out: MailSummary[] = [];
      for await (const m of c.fetch(uids, { uid: true, envelope: true, flags: true, source: { maxLength: 6000 } }, { uid: true })) {
        let snippet = '';
        try {
          const parsed = await simpleParser(m.source!);
          snippet = (parsed.text || strip(String(parsed.html || ''))).replace(/\s+/g, ' ').slice(0, 160);
        } catch { /* partial source */ }
        out.push({
          uid: m.uid,
          from: fmtAddr(m.envelope?.from as any),
          subject: m.envelope?.subject ?? '(no subject)',
          date: fmtDate(m.envelope?.date),
          unread: !m.flags?.has('\\Seen'),
          snippet,
        });
      }
      return out.reverse();
    });
  }

  async read(uid: number) {
    return this.withInbox(async (c) => {
      const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
      if (!m || !m.source) throw new Error(`No email #${uid}`);
      const p = await simpleParser(m.source);
      const addr = (v: any) => (Array.isArray(v) ? v.map((x) => x.text).join(', ') : v?.text ?? '');
      return { from: addr(p.from), to: addr(p.to), subject: p.subject ?? '', date: fmtDate(p.date), text: p.text || strip(String(p.html || '')) };
    });
  }

  async send(to: string, subject: string, body: string): Promise<string> {
    const cfg = this.cfg();
    if (!cfg) throw new Error('Email is not set up.');
    const t = nodemailer.createTransport({ host: cfg.smtpHost, port: cfg.smtpPort, secure: cfg.smtpPort === 465, auth: { user: cfg.address, pass: cfg.password } });
    const info = await t.sendMail({ from: cfg.address, to, subject, text: body });
    return `Email sent to ${to} (id ${info.messageId}).`;
  }

  async clearJunk(): Promise<number> {
    const cfg = this.cfg();
    if (!cfg) throw new Error('Email is not set up.');
    const client = new ImapFlow({ host: cfg.imapHost, port: cfg.imapPort, secure: true, auth: { user: cfg.address, pass: cfg.password }, logger: false });
    await client.connect();
    try {
      const boxes = await client.list();
      const junk = boxes.find((b) => b.specialUse === '\\Junk') ?? boxes.find((b) => /junk|spam/i.test(b.path));
      const trash = boxes.find((b) => b.specialUse === '\\Trash') ?? boxes.find((b) => /trash|bin|deleted/i.test(b.path));
      if (!junk) return 0;
      const lock = await client.getMailboxLock(junk.path);
      try {
        const count = client.mailbox ? client.mailbox.exists : 0;
        if (count) {
          if (trash) await client.messageMove('1:*', trash.path);
          else await client.messageFlagsAdd('1:*', ['\\Deleted']);
        }
        return count;
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => {});
    }
  }

  /** Used by Settings → Test. */
  async test(): Promise<string> {
    const n = await this.withInbox(async (c) => (c.mailbox ? c.mailbox.exists : 0));
    return `Connected — ${n} emails in your inbox.`;
  }
}
