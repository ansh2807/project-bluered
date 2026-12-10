import { str, type Tool } from './types.ts';

export const REPO = 'ansh2807/project-bluered';
const cmp = (a: string, b: string) => {
  const pa = a.replace(/^v/, '').split('.').map(Number), pb = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

export const updateTools: Tool[] = [
  {
    name: 'check_for_updates',
    description: 'Check GitHub for a newer BlueRed release.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      const current = ctx.prefs.get('appVersion') ?? '0.0.0';
      const r = await ctx.host.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'BlueRed' }, signal: AbortSignal.timeout(15_000) });
      if (r.status === 404) return `You're on ${current}. No published releases yet.`;
      if (!r.ok) return `Couldn't check (HTTP ${r.status}).`;
      const j: any = await r.json();
      const latest = str(j.tag_name).replace(/^v/, '');
      if (cmp(latest, current) <= 0) return `You're up to date (${current}).`;
      ctx.prefs.set('updateUrl', j.html_url);
      return `BlueRed ${latest} is available (you have ${current}).\n${str(j.name)}\n${str(j.body).slice(0, 600)}\nSay "install the update" to open the download.`;
    },
  },
  {
    name: 'install_update',
    description: 'Open the latest BlueRed release download page.',
    parameters: { type: 'object', properties: {} },
    async run(_a, ctx) {
      const url = ctx.prefs.get('updateUrl') ?? `https://github.com/${REPO}/releases/latest`;
      await ctx.host.openExternal(url);
      return 'Opened the release page — download the installer and run it; your settings and memory are kept.';
    },
  },
];
