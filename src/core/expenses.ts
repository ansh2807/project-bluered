/** Pulls spending out of bank / UPI / card alert emails so you can ask "how much did I spend this month?". */

export interface Transaction { id: string; date: number; amount: number; merchant: string; category: string; source: string }

const CATEGORIES: [string, RegExp][] = [
  ['Food', /swiggy|zomato|domino|pizza|restaurant|cafe|kfc|mcdonald|starbucks|eatsure|blinkit|zepto|instamart|bigbasket|grocer/i],
  ['Travel', /uber|ola|rapido|irctc|makemytrip|indigo|air ?india|goibibo|redbus|metro|fastag|petrol|fuel|hpcl|iocl|bpcl/i],
  ['Shopping', /amazon|flipkart|myntra|ajio|meesho|nykaa|croma|reliance digital|decathlon/i],
  ['Bills', /electricity|airtel|jio|vodafone|vi |broadband|recharge|bescom|torrent power|gas|water|dth|tata play/i],
  ['Entertainment', /netflix|spotify|hotstar|prime video|bookmyshow|youtube premium|steam|playstation/i],
  ['Health', /pharm|apollo|medplus|1mg|hospital|clinic|diagnostic/i],
  ['Transfers', /upi|transfer|neft|imps|sent to/i],
];

export const categorise = (merchant: string) => CATEGORIES.find(([, re]) => re.test(merchant))?.[0] ?? 'Other';

/** Finds a debit in an alert email. Ignores credits, refunds, OTP mails and balance-only messages. */
export function parseTransaction(subject: string, body: string): { amount: number; merchant: string } | null {
  const text = `${subject}\n${body}`.replace(/\s+/g, ' ');
  if (/\b(otp|one time password)\b/i.test(text)) return null;
  if (!/\b(debited|spent|paid|purchase|payment of|sent|withdrawn|txn|transaction)\b/i.test(text)) return null;
  if (/\b(credited|refund(ed)?|received|cashback)\b/i.test(text) && !/\bdebited\b/i.test(text)) return null;
  const amt = text.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i) ?? text.match(/([\d,]+(?:\.\d{1,2})?)\s*(?:rs|inr)\b/i);
  if (!amt) return null;
  const amount = Number(amt[1].replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return null;
  // Prefer "at/to/towards <merchant>", then "on/for <merchant>"; skip dates, account numbers and amounts.
  const stop = String.raw`(?=\s+(?:on|via|using|ref|upi|from|for|at|avl|avail|info|towards)\b|[.,;]|$)`;
  const looksWrong = (c: string) => /^[\d\-/:. ]+$/.test(c) || /^(a\/c|ac|acct|account|your|card|xx)/i.test(c) || /^(rs|inr)\b/i.test(c);
  let merchant = 'Unknown';
  for (const lead of ['at|to|towards', 'on|for']) {
    for (const m of text.matchAll(new RegExp(String.raw`\b(?:${lead})\s+([A-Za-z0-9&.'\- ]{2,40}?)${stop}`, 'gi'))) {
      const c = m[1].trim();
      if (!looksWrong(c)) { merchant = c; break; }
    }
    if (merchant !== 'Unknown') break;
  }
  if (merchant === 'Unknown') merchant = text.match(/\bVPA\s+([\w.\-@]+)/i)?.[1] ?? 'Unknown';
  merchant = merchant.replace(/\s+/g, ' ');
  return { amount, merchant };
}

export interface ExpensePersistence { load(): Transaction[]; save(t: Transaction[]): void }

export class ExpenseBook {
  private tx: Transaction[];
  constructor(private store: ExpensePersistence) { this.tx = store.load(); }

  addMany(items: Omit<Transaction, 'id' | 'category'>[]): number {
    let added = 0;
    for (const it of items) {
      const id = `${it.date}-${it.amount}-${it.merchant}`.toLowerCase();
      if (this.tx.some((t) => t.id === id)) continue;
      this.tx.push({ ...it, id, category: categorise(it.merchant) });
      added++;
    }
    this.store.save(this.tx);
    return added;
  }

  inRange(fromMs: number, toMs = Date.now()) {
    return this.tx.filter((t) => t.date >= fromMs && t.date <= toMs).sort((a, b) => b.date - a.date);
  }

  total(fromMs: number) { return this.inRange(fromMs).reduce((s, t) => s + t.amount, 0); }

  group(fromMs: number, key: 'merchant' | 'category') {
    const m = new Map<string, number>();
    for (const t of this.inRange(fromMs)) m.set(t[key], (m.get(t[key]) ?? 0) + t.amount);
    return [...m].sort((a, b) => b[1] - a[1]);
  }
}

/** "this month", "last 7 days", "this week", "today", "this year" → start timestamp. */
export function periodStart(period: string | undefined, now = new Date()): { from: number; label: string } {
  const p = (period ?? 'this month').toLowerCase();
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const days = p.match(/(\d+)\s*day/);
  if (days) return { from: d.getTime() - (Number(days[1]) - 1) * 86_400_000, label: `the last ${days[1]} days` };
  if (p.includes('today')) return { from: d.getTime(), label: 'today' };
  if (p.includes('week')) { d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return { from: d.getTime(), label: 'this week' }; }
  if (p.includes('year')) { d.setMonth(0, 1); return { from: d.getTime(), label: 'this year' }; }
  if (p.includes('last month')) {
    const s = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    return { from: s.getTime(), label: 'since the start of last month' };
  }
  d.setDate(1);
  return { from: d.getTime(), label: 'this month' };
}

export const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
