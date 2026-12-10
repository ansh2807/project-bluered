import { inr, parseTransaction, periodStart } from '../expenses.ts';
import { clamp, num, str, type Tool } from './types.ts';

export const moneyTools: Tool[] = [
  {
    name: 'scan_expense_mails',
    description: 'Read bank, card and UPI alert emails from the last N days and record the money spent (stays on this PC). Run this before answering spending questions.',
    parameters: { type: 'object', properties: { days: { type: 'number', description: 'Default 30' } } },
    async run(a, { mail, expenses }) {
      if (!mail.configured()) return 'Email isn\'t set up yet — add it in Settings → Email.';
      const days = clamp(Math.round(num(a.days, 30)), 1, 365);
      const list = await mail.list({ search: 'debited OR spent OR "transaction" OR "payment of" OR UPI', limit: 200, days });
      const found = [];
      for (const m of list) {
        let parsed = parseTransaction(m.subject, m.snippet);
        if (!parsed && /debit|spent|upi|txn|transaction|payment/i.test(m.subject)) {
          try { const full = await mail.read(m.uid); parsed = parseTransaction(full.subject, full.text.slice(0, 3000)); } catch { /* skip */ }
        }
        if (parsed) found.push({ ...parsed, date: new Date(m.date).getTime() || Date.now(), source: m.from });
      }
      const added = expenses.addMany(found);
      return `Checked ${list.length} emails from the last ${days} days: found ${found.length} payments, ${added} new.`;
    },
  },
  {
    name: 'total_spending',
    description: 'Total money spent in a period ("this month", "last 7 days", "this week", "today", "this year", "last month").',
    parameters: { type: 'object', properties: { period: { type: 'string' } } },
    async run(a, { expenses }) {
      const { from, label } = periodStart(str(a.period) || undefined);
      const tx = expenses.inRange(from);
      return tx.length ? `You spent ${inr(expenses.total(from))} ${label} across ${tx.length} payments.` : `No payments recorded ${label}. Run scan_expense_mails first if email is set up.`;
    },
  },
  {
    name: 'top_merchants',
    description: 'Where the most money went in a period.',
    parameters: { type: 'object', properties: { period: { type: 'string' }, count: { type: 'number' } } },
    async run(a, { expenses }) {
      const { from, label } = periodStart(str(a.period) || undefined);
      const g = expenses.group(from, 'merchant').slice(0, clamp(Math.round(num(a.count, 5)), 1, 20));
      return g.length ? `Top ${label}:\n${g.map(([m, v], i) => `${i + 1}. ${m} — ${inr(v)}`).join('\n')}` : 'No payments recorded.';
    },
  },
  {
    name: 'spending_by_category',
    description: 'Spending split into Food, Travel, Shopping, Bills, Entertainment, Health, Transfers and Other.',
    parameters: { type: 'object', properties: { period: { type: 'string' } } },
    async run(a, { expenses }) {
      const { from, label } = periodStart(str(a.period) || undefined);
      const g = expenses.group(from, 'category');
      const total = g.reduce((s, [, v]) => s + v, 0);
      return g.length ? `By category ${label} (total ${inr(total)}):\n${g.map(([c, v]) => `- ${c}: ${inr(v)} (${Math.round((v / total) * 100)}%)`).join('\n')}` : 'No payments recorded.';
    },
  },
  {
    name: 'list_transactions',
    description: 'List individual recorded payments in a period.',
    parameters: { type: 'object', properties: { period: { type: 'string' }, count: { type: 'number' } } },
    async run(a, { expenses }) {
      const { from } = periodStart(str(a.period) || undefined);
      const tx = expenses.inRange(from).slice(0, clamp(Math.round(num(a.count, 20)), 1, 100));
      return tx.length ? tx.map((t) => `${new Date(t.date).toLocaleDateString('en-IN')}  ${inr(t.amount)}  ${t.merchant} (${t.category})`).join('\n') : 'No payments recorded.';
    },
  },
];
