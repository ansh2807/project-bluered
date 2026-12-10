/**
 * YouTube: link a channel with Google sign-in (OAuth "installed app" loopback
 * flow — the browser redirects back to a one-time local port), read channel
 * analytics and comments, and upload videos with a resumable upload.
 * The user supplies their own OAuth client ID/secret from Google Cloud Console.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { YouTubeBridge } from '../core/tools/types.ts';

export interface YouTubeCreds { clientId: string; clientSecret: string; refreshToken?: string }

const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/youtube.force-ssl'];
const API = 'https://www.googleapis.com/youtube/v3';
const fmt = (n: number | string) => Number(n).toLocaleString('en-IN');

export class YouTube implements YouTubeBridge {
  private access: { token: string; exp: number } | null = null;

  constructor(
    private creds: () => YouTubeCreds | null,
    private saveRefresh: (token: string) => void,
    private openBrowser: (url: string) => Promise<void>,
    private snapshotStore: { load(): { subs: number; views: number; at: number } | null; save(v: { subs: number; views: number; at: number }): void },
  ) {}

  configured(): boolean {
    return !!this.creds()?.refreshToken;
  }

  async connect(): Promise<string> {
    const c = this.creds();
    if (!c?.clientId || !c.clientSecret) {
      return 'First add a Google OAuth client in Settings → YouTube: in Google Cloud Console create a project, enable "YouTube Data API v3", create an OAuth client ID of type "Desktop app", and paste its client ID and secret.';
    }
    const code = await new Promise<{ code: string; redirect: string }>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const code = u.searchParams.get('code');
        const err = u.searchParams.get('error');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<body style="font:16px system-ui;background:#0b0d14;color:#e5e7eb;display:grid;place-items:center;height:100vh"><div>${code ? '✅ YouTube linked to BlueRed. You can close this tab.' : `Sign-in failed: ${err}`}</div></body>`);
        srv.close();
        if (code) resolve({ code, redirect });
        else reject(new Error(err ?? 'Sign-in was cancelled.'));
      });
      let redirect = '';
      srv.listen(0, '127.0.0.1', () => {
        redirect = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
        const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
          client_id: c.clientId, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent',
        })}`;
        this.openBrowser(url).catch(reject);
      });
      setTimeout(() => { srv.close(); reject(new Error('Timed out waiting for Google sign-in.')); }, 5 * 60_000);
    });
    const tok = await this.tokenRequest({ code: code.code, redirect_uri: code.redirect, grant_type: 'authorization_code' });
    if (!tok.refresh_token) throw new Error('Google did not return a refresh token — remove BlueRed from your Google account permissions and try again.');
    this.saveRefresh(tok.refresh_token);
    this.access = { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 };
    const s = await this.channel();
    return `Linked to "${s.snippet.title}" — ${fmt(s.statistics.subscriberCount)} subscribers.`;
  }

  private async tokenRequest(params: Record<string, string>) {
    const c = this.creds()!;
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, ...params }),
    });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`Google sign-in error: ${j.error_description ?? j.error ?? r.status}`);
    return j;
  }

  private async token(): Promise<string> {
    if (this.access && this.access.exp > Date.now()) return this.access.token;
    const c = this.creds();
    if (!c?.refreshToken) throw new Error('YouTube is not linked.');
    const j = await this.tokenRequest({ refresh_token: c.refreshToken, grant_type: 'refresh_token' });
    this.access = { token: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
    return this.access.token;
  }

  private async get(path: string, params: Record<string, string>): Promise<any> {
    const r = await fetch(`${API}/${path}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${await this.token()}` } });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`YouTube API: ${j.error?.message ?? r.status}`);
    return j;
  }

  private async channel() {
    const j = await this.get('channels', { part: 'snippet,statistics,contentDetails', mine: 'true' });
    if (!j.items?.length) throw new Error('This Google account has no YouTube channel.');
    return j.items[0];
  }

  async stats(): Promise<string> {
    const c = await this.channel();
    const subs = Number(c.statistics.subscriberCount), views = Number(c.statistics.viewCount);
    const prev = this.snapshotStore.load();
    this.snapshotStore.save({ subs, views, at: Date.now() });
    const growth = prev ? ` Since ${new Date(prev.at).toLocaleDateString('en-IN')}: ${subs - prev.subs >= 0 ? '+' : ''}${fmt(subs - prev.subs)} subscribers, +${fmt(views - prev.views)} views.` : '';
    return `${c.snippet.title}: ${fmt(subs)} subscribers, ${fmt(views)} views, ${fmt(c.statistics.videoCount)} videos.${growth}`;
  }

  async snapshot(): Promise<string> {
    const prev = this.snapshotStore.load();
    const c = await this.channel();
    const subs = Number(c.statistics.subscriberCount), views = Number(c.statistics.viewCount);
    this.snapshotStore.save({ subs, views, at: Date.now() });
    return prev ? `${fmt(subs)} subscribers (${subs - prev.subs >= 0 ? '+' : ''}${subs - prev.subs}), ${fmt(views - prev.views)} new views since last check` : `${fmt(subs)} subscribers`;
  }

  async recentUploads(limit: number): Promise<string> {
    const c = await this.channel();
    const pl = await this.get('playlistItems', { part: 'contentDetails,snippet', playlistId: c.contentDetails.relatedPlaylists.uploads, maxResults: String(limit) });
    const ids = pl.items.map((i: any) => i.contentDetails.videoId).join(',');
    if (!ids) return 'No uploads yet.';
    const v = await this.get('videos', { part: 'snippet,statistics', id: ids });
    return v.items.map((x: any) => `${x.snippet.title} (${new Date(x.snippet.publishedAt).toLocaleDateString('en-IN')}) — ${fmt(x.statistics.viewCount ?? 0)} views, ${fmt(x.statistics.likeCount ?? 0)} likes, ${fmt(x.statistics.commentCount ?? 0)} comments · https://youtu.be/${x.id}`).join('\n');
  }

  async comments(videoId: string, limit: number): Promise<string[]> {
    let id = videoId;
    if (!id) {
      const c = await this.channel();
      const pl = await this.get('playlistItems', { part: 'contentDetails', playlistId: c.contentDetails.relatedPlaylists.uploads, maxResults: '1' });
      id = pl.items?.[0]?.contentDetails?.videoId;
      if (!id) return [];
    }
    const j = await this.get('commentThreads', { part: 'snippet', videoId: id, maxResults: String(Math.min(100, limit)), textFormat: 'plainText', order: 'relevance' });
    return j.items.map((i: any) => i.snippet.topLevelComment.snippet.textDisplay as string);
  }

  async upload(file: string, title: string, description: string, privacy: string, onProgress?: (p: number) => void): Promise<string> {
    const size = fs.statSync(file).size;
    const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.token()}`, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size), 'x-upload-content-type': 'video/*' },
      body: JSON.stringify({ snippet: { title: title.slice(0, 100), description: description.slice(0, 5000), categoryId: '22' }, status: { privacyStatus: privacy, selfDeclaredMadeForKids: false } }),
    });
    if (!init.ok) throw new Error(`Upload could not start: ${(await init.text()).slice(0, 200)}`);
    const session = init.headers.get('location')!;
    const CHUNK = 8 * 1024 * 1024;
    const fd = fs.openSync(file, 'r');
    try {
      for (let start = 0; start < size; start += CHUNK) {
        const end = Math.min(size, start + CHUNK);
        const buf = Buffer.alloc(end - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        const r = await fetch(session, { method: 'PUT', headers: { authorization: `Bearer ${await this.token()}`, 'content-length': String(buf.length), 'content-range': `bytes ${start}-${end - 1}/${size}` }, body: buf });
        onProgress?.(end / size);
        if (r.status === 308) continue;
        if (r.ok) { const j: any = await r.json(); return `https://youtu.be/${j.id}`; }
        throw new Error(`Upload failed: ${(await r.text()).slice(0, 200)}`);
      }
    } finally {
      fs.closeSync(fd);
    }
    throw new Error('Upload ended without confirmation.');
  }
}
