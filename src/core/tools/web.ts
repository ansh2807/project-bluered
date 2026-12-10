import { safeFetch } from './safety.ts';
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
    description: 'Open a website in the default browser. For YouTube songs/videos, pass a YouTube search URL like https://www.youtube.com/results?search_query=lofi+beats.',
    parameters: { type: 'object', properties: { url: { type: 'string', description: 'http(s) address; "example.com" is fine' } }, required: ['url'] },
    async run(a, { host }) {
      let url = str(a.url).trim();
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^https?:\/\//i.test(url) && !/^[^:/]+:\d+(\/|$)/.test(url)) return `Only web links (http/https) can be opened this way, not "${url.split(':')[0]}:" links. Use open_app or open_settings_page instead.`;
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      try { new URL(url); } catch { return `"${a.url}" is not a valid web address.`; }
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
      const q = str(a.query).trim();
      if (!q) return 'Give me something to search for.';
      if (a.open_in_browser === true || a.open_in_browser === 'true') await host.openExternal(`https://www.google.com/search?q=${encodeURIComponent(q)}`);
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
    description: 'Download a public web page and return its readable text (articles, docs, research). Local-network and localhost addresses are blocked.',
    parameters: { type: 'object', properties: { url: { type: 'string', description: 'Full http(s) URL' }, max_chars: { type: 'number', description: 'Default 12000, max 60000' } }, required: ['url'] },
    async run(a, { host }) {
      let url = str(a.url).trim();
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'https://' + url;
      try {
        const res = await safeFetch(host, url, { headers: { 'user-agent': UA, accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.5' }, maxBytes: 3_000_000 });
        if (!res.ok) return `The page returned HTTP ${res.status}${res.status === 403 || res.status === 429 ? ' (the site blocks automated readers — try another source)' : ''}.`;
        const type = res.contentType.toLowerCase();
        if (/^(image|video|audio)\/|application\/(pdf|zip|octet-stream)/.test(type)) return `That link is a ${type.split(';')[0]} file, not a web page — it can't be read as text.`;
        const text = type.includes('html') || /^\s*<(!doctype|html)/i.test(res.text) ? htmlToText(res.text) : res.text;
        const max = clamp(num(a.max_chars, 12_000), 1000, 60_000);
        if (!text.trim()) return 'The page has no readable text (it may need JavaScript). Try another source.';
        return text.length > max ? text.slice(0, max) + '\n…[truncated]' : text;
      } catch (e: any) {
        return `Could not fetch page: ${e?.name === 'TimeoutError' ? 'it took too long to respond' : e.message}`;
      }
    },
  },
];
