/**
 * Self-updater with no extra dependencies: asks the GitHub Releases API for the
 * latest release of ansh2807/project-bluered, compares versions, downloads the
 * Windows installer to a temp folder with progress, verifies its size (and its
 * SHA-256 when the release ships a .sha256 file), and finally runs it.
 * Pure helpers are exported for unit tests; network and fs are injectable.
 */
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const UPDATE_REPO = 'ansh2807/project-bluered';
const API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${UPDATE_REPO}/releases/download/`;

// ── semver ────────────────────────────────────────────────────
export interface SemVer { major: number; minor: number; patch: number; pre: (string | number)[] }

/** Parse "v2.1.0", "2.1", "2.1.0-beta.2+build5". Returns null for anything else. */
export function parseSemver(v: string): SemVer | null {
  const m = String(v).trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x)) : [];
  return { major: Number(m[1]), minor: Number(m[2] ?? 0), patch: Number(m[3] ?? 0), pre };
}

/** Standard semver precedence: -1 if a < b, 0 if equal, 1 if a > b. Unparseable versions sort lowest. */
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (const k of ['major', 'minor', 'patch'] as const) if (x[k] !== y[k]) return x[k] > y[k] ? 1 : -1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === 'number' && typeof q === 'number') return p > q ? 1 : -1;
    if (typeof p === 'number') return -1;
    if (typeof q === 'number') return 1;
    return p > q ? 1 : -1;
  }
  return 0;
}

// ── release / asset selection ─────────────────────────────────
export interface ReleaseAsset { name: string; size: number; browser_download_url: string; content_type?: string }
export interface Release { tag_name: string; name?: string; body?: string; draft?: boolean; prerelease?: boolean; html_url?: string; published_at?: string; assets: ReleaseAsset[] }

/** Only accept download links that point at this repository's own release files. */
export function isTrustedAssetUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.href.startsWith(DOWNLOAD_PREFIX) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Pick the Windows installer: a trusted .exe that is not a blockmap/uninstaller, preferring "Setup" and the machine's arch. */
export function selectInstallerAsset(assets: ReleaseAsset[], arch: string = process.arch): ReleaseAsset | null {
  const exes = assets.filter((a) => /\.exe$/i.test(a.name) && !/uninstall|\.blockmap$/i.test(a.name) && isTrustedAssetUrl(a.browser_download_url) && a.size > 0);
  if (!exes.length) return null;
  const otherArch = arch === 'arm64' ? /(x64|ia32|x86)/i : /(arm64|ia32|x86(?!_64))/i;
  const score = (a: ReleaseAsset) =>
    (/setup|install/i.test(a.name) ? 4 : 0) + (new RegExp(arch, 'i').test(a.name) ? 2 : 0) - (otherArch.test(a.name) ? 5 : 0) - (/portable/i.test(a.name) ? 3 : 0);
  return [...exes].sort((a, b) => score(b) - score(a))[0];
}

/** Find a checksum file for `installer`: "<name>.sha256" first, then a SHA256SUMS-style list. */
export function selectChecksumAsset(assets: ReleaseAsset[], installer: ReleaseAsset): ReleaseAsset | null {
  const trusted = assets.filter((a) => isTrustedAssetUrl(a.browser_download_url));
  return trusted.find((a) => a.name.toLowerCase() === `${installer.name.toLowerCase()}.sha256`)
    ?? trusted.find((a) => /^sha256sums(\.txt)?$/i.test(a.name) || /\.sha256$/i.test(a.name))
    ?? null;
}

/**
 * Read a checksum file. Accepts a bare hash, "hash  filename", "hash *filename" lines,
 * and picks the line for `fileName` when there are several.
 */
export function parseSha256File(text: string, fileName: string): string | null {
  const entries: { hash: string; name?: string }[] = [];
  for (const l of text.split(/\r?\n/)) {
    const m = l.trim().match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
    if (m) entries.push({ hash: m[1].toLowerCase(), name: m[2]?.trim() });
  }
  const named = entries.find((e) => e.name && path.basename(e.name.replace(/\\/g, '/')).toLowerCase() === fileName.toLowerCase());
  if (named) return named.hash;
  // A file holding a single hash is taken to be for this installer (GitHub may have renamed
  // the asset, e.g. spaces → dots). A wrong hash still fails verification, so this is safe.
  return entries.length === 1 ? entries[0].hash : null;
}

/** Safe local file name for a downloaded asset (no folders, no odd characters). */
export function safeFileName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/')).replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '');
  return base || 'BlueRed-Setup.exe';
}

// ── updater ───────────────────────────────────────────────────
export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  notes: string;
  url: string;
  publishedAt?: string;
  assetName?: string;
  size?: number;
  hasChecksum?: boolean;
}

export type UpdateProgress =
  | { state: 'checking' }
  | { state: 'downloading'; received: number; total: number; percent: number }
  | { state: 'verifying' }
  | { state: 'ready'; file: string; version: string; verified: 'sha256' | 'size' }
  | { state: 'error'; message: string };

export interface UpdaterDeps {
  currentVersion: string;
  fetch?: typeof fetch;
  tempDir?: string;
  arch?: string;
  onProgress?: (p: UpdateProgress) => void;
  /** Launch the installer; the caller quits the app afterwards. */
  launch?: (file: string, args: string[]) => void;
}

export class Updater {
  private release: Release | null = null;
  private installer: ReleaseAsset | null = null;
  private downloaded: { file: string; version: string } | null = null;
  private downloading: Promise<string> | null = null;
  private fetchFn: typeof fetch;
  private tempDir: string;

  constructor(private deps: UpdaterDeps) {
    this.fetchFn = deps.fetch ?? globalThis.fetch;
    this.tempDir = deps.tempDir ?? path.join(os.tmpdir(), 'bluered-update');
  }

  private emit(p: UpdateProgress) { try { this.deps.onProgress?.(p); } catch { /* listener errors are not ours */ } }

  async check(): Promise<UpdateInfo> {
    this.emit({ state: 'checking' });
    const r = await this.fetchFn(API, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'BlueRed-Updater', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 404) throw new Error('No published releases yet.');
    if (r.status === 403 || r.status === 429) throw new Error('GitHub is rate-limiting update checks. Try again in an hour.');
    if (!r.ok) throw new Error(`Update check failed (HTTP ${r.status}).`);
    const rel = (await r.json()) as Release;
    if (!rel || typeof rel.tag_name !== 'string' || !Array.isArray(rel.assets)) throw new Error('Unexpected reply from GitHub.');
    const latest = rel.tag_name.replace(/^v/i, '');
    const installer = selectInstallerAsset(rel.assets, this.deps.arch);
    const newer = !rel.draft && !rel.prerelease && compareSemver(latest, this.deps.currentVersion) > 0;
    this.release = rel;
    this.installer = installer;
    return {
      available: newer && !!installer,
      currentVersion: this.deps.currentVersion,
      latestVersion: latest,
      notes: String(rel.body ?? '').slice(0, 4000),
      url: rel.html_url ?? `https://github.com/${UPDATE_REPO}/releases`,
      publishedAt: rel.published_at,
      assetName: installer?.name,
      size: installer?.size,
      hasChecksum: installer ? !!selectChecksumAsset(rel.assets, installer) : false,
    };
  }

  /** Download (once) and verify the installer. Resolves to the local file path. */
  download(): Promise<string> {
    if (this.downloaded) return Promise.resolve(this.downloaded.file);
    this.downloading ??= this.doDownload().finally(() => { this.downloading = null; });
    return this.downloading;
  }

  private async doDownload(): Promise<string> {
    try {
      if (!this.release) await this.check();
      const rel = this.release!, asset = this.installer;
      const version = rel.tag_name.replace(/^v/i, '');
      if (!asset) throw new Error('This release has no Windows installer.');
      if (compareSemver(version, this.deps.currentVersion) <= 0) throw new Error('You already have the latest version.');

      // Expected checksum first, so a tampered installer is never even kept.
      let expectedSha: string | null = null;
      const sumAsset = selectChecksumAsset(rel.assets, asset);
      if (sumAsset) {
        const sr = await this.fetchFn(sumAsset.browser_download_url, { headers: { 'user-agent': 'BlueRed-Updater' }, signal: AbortSignal.timeout(30_000) });
        if (!sr.ok) throw new Error(`Could not download the checksum (HTTP ${sr.status}).`);
        expectedSha = parseSha256File(await sr.text(), asset.name);
        if (!expectedSha) throw new Error('The release checksum file does not list this installer.');
      }

      const dir = path.join(this.tempDir, safeFileName(version));
      nodeFs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, safeFileName(asset.name));
      const tmp = `${dest}.part`;
      const res = await this.fetchFn(asset.browser_download_url, { headers: { 'user-agent': 'BlueRed-Updater', accept: 'application/octet-stream' }, signal: AbortSignal.timeout(30 * 60_000) });
      if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
      const total = asset.size;
      const hash = crypto.createHash('sha256');
      let received = 0, lastEmit = 0;
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, ctl) => {
          received += chunk.byteLength;
          if (received > total) { ctl.error(new Error('Download is larger than the release says — aborting.')); return; }
          hash.update(chunk);
          const now = Date.now();
          if (now - lastEmit > 150 || received === total) {
            lastEmit = now;
            this.emit({ state: 'downloading', received, total, percent: Math.round((received / total) * 1000) / 10 });
          }
          ctl.enqueue(chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(res.body.pipeThrough(counter) as any), nodeFs.createWriteStream(tmp));
        this.emit({ state: 'verifying' });
        const size = nodeFs.statSync(tmp).size;
        if (size !== total) throw new Error(`Download incomplete (${size} of ${total} bytes).`);
        const actual = hash.digest('hex');
        if (expectedSha && actual !== expectedSha) throw new Error('Checksum mismatch — the download was corrupted or tampered with, so it was deleted.');
        nodeFs.rmSync(dest, { force: true });
        nodeFs.renameSync(tmp, dest);
      } catch (e) {
        nodeFs.rmSync(tmp, { force: true });
        throw e;
      }
      this.downloaded = { file: dest, version };
      this.emit({ state: 'ready', file: dest, version, verified: expectedSha ? 'sha256' : 'size' });
      return dest;
    } catch (e) {
      this.emit({ state: 'error', message: (e as Error).message });
      throw e;
    }
  }

  /** Run the downloaded installer. Returns false when nothing has been downloaded. */
  install(opts: { silent?: boolean } = {}): boolean {
    if (!this.downloaded || !nodeFs.existsSync(this.downloaded.file)) return false;
    // NSIS (electron-builder): /S = silent; --updated tells it this is an update so it relaunches.
    const args = opts.silent ? ['/S', '--updated', '--force-run'] : [];
    this.deps.launch?.(this.downloaded.file, args);
    return true;
  }

  status() {
    return { downloaded: this.downloaded?.version ?? null, latest: this.release?.tag_name.replace(/^v/i, '') ?? null, busy: !!this.downloading };
  }
}
