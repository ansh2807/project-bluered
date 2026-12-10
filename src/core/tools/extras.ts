import { inr, periodStart } from '../expenses.ts';
import { clamp, num, str, type Tool, type ToolContext } from './types.ts';

const WMO: Record<number, string> = {
  0: 'clear sky', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 80: 'rain showers', 81: 'heavy showers', 82: 'violent showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'severe thunderstorm',
};

async function getJson(ctx: ToolContext, url: string): Promise<any> {
  const r = await ctx.host.fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 BlueRed' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function weatherReport(ctx: ToolContext, cityArg?: string, days = 3): Promise<string> {
  const city = (cityArg || ctx.prefs.get('city') || '').trim();
  if (!city) return 'Which city? Say "set my city to …" once and I\'ll remember it.';
  const geo = await getJson(ctx, `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en`);
  const place = geo?.results?.[0];
  if (!place) return `I couldn't find a place called "${city}".`;
  const f = await getJson(ctx, `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m' +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=${clamp(days, 1, 7)}`);
  const c = f.current;
  const lines = [`${place.name}${place.admin1 ? `, ${place.admin1}` : ''}: ${Math.round(c.temperature_2m)}°C (feels ${Math.round(c.apparent_temperature)}°C), ${WMO[c.weather_code] ?? 'mixed'}, humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} km/h.`];
  f.daily.time.forEach((d: string, i: number) => {
    const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : new Date(d).toLocaleDateString('en-IN', { weekday: 'long' });
    lines.push(`${label}: ${Math.round(f.daily.temperature_2m_min[i])}–${Math.round(f.daily.temperature_2m_max[i])}°C, ${WMO[f.daily.weather_code[i]] ?? 'mixed'}, rain chance ${f.daily.precipitation_probability_max[i] ?? 0}%.`);
  });
  return lines.join('\n');
}

async function quote(ctx: ToolContext, symbol: string, range = '5d') {
  const j = await getJson(ctx, `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`);
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`No data for ${symbol}`);
  return r;
}

export const extraTools: Tool[] = [
  {
    name: 'set_home_city',
    description: 'Remember the user\'s city for weather and briefings.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    async run(a, { prefs }) { prefs.set('city', str(a.city)); return `Got it — ${a.city} is home.`; },
  },
  {
    name: 'get_weather',
    description: 'Current weather and a short forecast for a city (defaults to the user\'s home city).',
    parameters: { type: 'object', properties: { city: { type: 'string' }, days: { type: 'number' } } },
    async run(a, ctx) { return weatherReport(ctx, str(a.city) || undefined, Math.round(num(a.days, 3))); },
  },
  {
    name: 'search_ticker',
    description: 'Find the stock ticker for a company name (Indian stocks end in .NS / .BO).',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    async run(a, ctx) {
      const j = await getJson(ctx, `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(str(a.query))}&quotesCount=6&newsCount=0`);
      const q = (j?.quotes ?? []).filter((x: any) => x.symbol);
      return q.length ? q.map((x: any) => `${x.symbol} — ${x.shortname ?? x.longname ?? ''} (${x.exchDisp ?? x.exchange ?? ''})`).join('\n') : 'No matches.';
    },
  },
  {
    name: 'get_stock_quote',
    description: 'Live-ish stock price and day change for a ticker, e.g. RELIANCE.NS, TCS.NS, AAPL.',
    parameters: { type: 'object', properties: { symbol: { type: 'string' } }, required: ['symbol'] },
    async run(a, ctx) {
      const r = await quote(ctx, str(a.symbol).toUpperCase());
      const m = r.meta;
      const prev = m.chartPreviousClose ?? m.previousClose;
      const chg = prev ? ((m.regularMarketPrice - prev) / prev) * 100 : 0;
      return `${m.symbol} (${m.longName ?? m.shortName ?? m.exchangeName}): ${m.currency === 'INR' ? '₹' : ''}${m.regularMarketPrice?.toLocaleString('en-IN')} ${m.currency !== 'INR' ? m.currency : ''} — ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}% vs previous close. Day range ${m.regularMarketDayLow}–${m.regularMarketDayHigh}.`;
    },
  },
  {
    name: 'get_price_history',
    description: 'Closing-price history for a ticker over 1mo, 3mo, 6mo, 1y or 5y, with high/low/change.',
    parameters: { type: 'object', properties: { symbol: { type: 'string' }, range: { type: 'string', enum: ['1mo', '3mo', '6mo', '1y', '5y'] } }, required: ['symbol'] },
    async run(a, ctx) {
      const r = await quote(ctx, str(a.symbol).toUpperCase(), str(a.range) || '3mo');
      const closes: number[] = (r.indicators?.quote?.[0]?.close ?? []).filter((x: any) => typeof x === 'number');
      if (closes.length < 2) return 'Not enough data.';
      const first = closes[0], last = closes[closes.length - 1];
      return `${r.meta.symbol} over ${str(a.range) || '3mo'}: ${first.toFixed(2)} → ${last.toFixed(2)} (${(((last - first) / first) * 100).toFixed(1)}%). High ${Math.max(...closes).toFixed(2)}, low ${Math.min(...closes).toFixed(2)}.`;
    },
  },
  {
    name: 'daily_briefing',
    description: 'The daily briefing: date, weather, today\'s schedule, unread email, open tasks, spending, background jobs and YouTube growth — gathered in one go. Speak the result naturally and briefly.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      const now = new Date();
      const endOfDay = new Date(now); endOfDay.setHours(23, 59, 59, 999);
      const part = async (label: string, fn: () => Promise<string>) => { try { const v = await fn(); return v ? `${label}: ${v}` : ''; } catch { return ''; } };
      const parts = await Promise.all([
        part('Weather', () => weatherReport(ctx, undefined, 1).then((w) => (w.startsWith('Which city') ? '' : w))),
        part('Today', async () => ctx.scheduler.upcoming(endOfDay.getTime()).map((i) => `${new Date(i.next).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} ${i.text}`).join('; ') || 'nothing scheduled'),
        part('Email', async () => {
          if (!ctx.mail.configured()) return '';
          const l = await ctx.mail.list({ unreadOnly: true, limit: 30 });
          return l.length ? `${l.length} unread — latest: ${l.slice(0, 3).map((m) => `"${m.subject}" from ${m.from.replace(/<.*>/, '').trim()}`).join('; ')}` : 'inbox zero';
        }),
        part('Tasks', async () => { const t = ctx.tasks.open(); return t.length ? `${t.length} open — ${t.slice(0, 4).map((x) => x.title).join('; ')}` : ''; }),
        part('Spending', async () => { const { from, label } = periodStart('this month'); const total = ctx.expenses.total(from); return total ? `${inr(total)} ${label}` : ''; }),
        part('Background jobs', async () => {
          const since = Date.now() - 24 * 3600_000;
          const j = ctx.jobs.list().filter((x) => x.status === 'running' || (x.finished ?? 0) > since);
          return j.map((x) => `${x.title} (${x.status})`).join('; ');
        }),
        part('YouTube', async () => (ctx.youtube.configured() ? ctx.youtube.snapshot() : '')),
      ]);
      return [`${now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}, ${now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}.`, ...parts.filter(Boolean)].join('\n');
    },
  },
];
