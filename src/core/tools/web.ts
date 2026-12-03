import { clamp, num, str, type Tool } from './types.ts';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36';

const decode = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ');

export function htmlToText(html: string): string {
  return decode(
    html
      .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

export function parseDuckResults(html: string): { title: string; url: string; snippet: string }[] {
  const out: { title: string; url: string; snippet: string }[] = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < 8) {
    let url = decode(m[1]);
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    if (url.startsWith('//')) url = 'https:' + url;
    out.push({ title: htmlToText(m[2]), url, snippet: htmlToText(m[3]) });
  }
  return out;
}

export const webTools: Tool[] = [
  {
    name: 'open_url',
    description: 'Open a website in the default browser. For YouTube songs/videos, pass a YouTube search URL.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    async run(a, { host }) {
      let url = str(a.url).trim();
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      await host.openExternal(url);
      return `Opened ${url}`;
    },
  },
  {
    name: 'web_search',
    description: 'Search the web and get the top results (title, link, snippet). Set open_in_browser to also show the results page to the user.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, open_in_browser: { type: 'boolean', description: 'Default false' } },
      required: ['query'],
    },
    async run(a, { host }) {
      const q = str(a.query);
      if (a.open_in_browser) await host.openExternal(`https://www.google.com/search?q=${encodeURIComponent(q)}`);
      try {
        const res = await host.fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15_000) });
        const results = parseDuckResults(await res.text());
        if (!results.length) return a.open_in_browser ? 'Opened the search in your browser.' : 'No results found.';
        return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n');
      } catch (e: any) {
        return `Search failed: ${e.message}`;
      }
    },
  },
  {
    name: 'fetch_webpage',
    description: 'Download a web page and return its readable text (for reading articles, docs, research).',
    parameters: { type: 'object', properties: { url: { type: 'string' }, max_chars: { type: 'number' } }, required: ['url'] },
    async run(a, { host }) {
      try {
        const res = await host.fetch(str(a.url), { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) return `Page returned HTTP ${res.status}.`;
        const type = res.headers.get('content-type') ?? '';
        const body = await res.text();
        const text = type.includes('html') ? htmlToText(body) : body;
        const max = clamp(num(a.max_chars, 12_000), 1000, 60_000);
        return text.length > max ? text.slice(0, max) + '\n…[truncated]' : text;
      } catch (e: any) {
        return `Could not fetch page: ${e.message}`;
      }
    },
  },
];
