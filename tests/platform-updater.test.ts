import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  compareSemver, isTrustedAssetUrl, parseSemver, parseSha256File, safeFileName, selectChecksumAsset, selectInstallerAsset, Updater,
  type Release, type ReleaseAsset, type UpdateProgress,
} from '../src/main/updater.ts';
import { tmp } from './helpers.ts';

const DL = 'https://github.com/ansh2807/project-bluered/releases/download/v2.1.0/';
const asset = (name: string, size = 100): ReleaseAsset => ({ name, size, browser_download_url: DL + encodeURIComponent(name) });

test('semver parse and compare follow semver precedence', () => {
  assert.deepEqual(parseSemver('v2.1.3-beta.2+build9'), { major: 2, minor: 1, patch: 3, pre: ['beta', 2] });
  assert.deepEqual(parseSemver('2.1'), { major: 2, minor: 1, patch: 0, pre: [] });
  assert.equal(parseSemver('two'), null);
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
  assert.equal(compareSemver('v2.0.1', '2.0.0'), 1);
  assert.equal(compareSemver('2.0.0', '2.10.0'), -1);
  assert.equal(compareSemver('10.0.0', '9.9.9'), 1);
  assert.equal(compareSemver('2.0.0-beta.1', '2.0.0'), -1);
  assert.equal(compareSemver('2.0.0-beta.2', '2.0.0-beta.10'), -1);
  assert.equal(compareSemver('2.0.0-beta', '2.0.0-alpha'), 1);
  assert.equal(compareSemver('2.0.0-1', '2.0.0-alpha'), -1);
  assert.equal(compareSemver('2.0.0-rc.1', '2.0.0-rc.1.1'), -1);
  assert.equal(compareSemver('2.0.0+abc', '2.0.0+def'), 0);
  assert.equal(compareSemver('garbage', '1.0.0'), -1);
});

test('installer asset selection prefers the setup exe for this arch and ignores untrusted links', () => {
  const assets = [
    asset('BlueRed-Setup-2.1.0.exe.blockmap'),
    asset('latest.yml'),
    asset('BlueRed-2.1.0-portable.exe'),
    asset('BlueRed-Setup-2.1.0-arm64.exe'),
    asset('BlueRed-Setup-2.1.0.exe'),
    { name: 'BlueRed-Setup-evil.exe', size: 5, browser_download_url: 'https://evil.example/BlueRed-Setup.exe' },
  ];
  assert.equal(selectInstallerAsset(assets, 'x64')?.name, 'BlueRed-Setup-2.1.0.exe');
  assert.equal(selectInstallerAsset(assets, 'arm64')?.name, 'BlueRed-Setup-2.1.0-arm64.exe');
  assert.equal(selectInstallerAsset([asset('notes.txt')], 'x64'), null);
  assert.equal(selectInstallerAsset([asset('BlueRed-Setup.exe', 0)], 'x64'), null, 'empty assets are skipped');
  assert.equal(isTrustedAssetUrl('https://github.com/ansh2807/project-bluered/releases/download/v1/x.exe'), true);
  assert.equal(isTrustedAssetUrl('http://github.com/ansh2807/project-bluered/releases/download/v1/x.exe'), false);
  assert.equal(isTrustedAssetUrl('https://github.com/someone/else/releases/download/v1/x.exe'), false);
  assert.equal(isTrustedAssetUrl('https://github.com/ansh2807/project-bluered/releases/download/../../../../evil'), false);
});

test('checksum asset and file parsing', () => {
  const inst = asset('BlueRed-Setup-2.1.0.exe');
  const sums = [asset('SHA256SUMS'), asset('BlueRed-Setup-2.1.0.exe.sha256')];
  assert.equal(selectChecksumAsset(sums, inst)?.name, 'BlueRed-Setup-2.1.0.exe.sha256');
  assert.equal(selectChecksumAsset([asset('SHA256SUMS.txt')], inst)?.name, 'SHA256SUMS.txt');
  assert.equal(selectChecksumAsset([], inst), null);
  const h1 = 'a'.repeat(64), h2 = 'B'.repeat(64);
  assert.equal(parseSha256File(`${h1}  other.exe\n${h2} *BlueRed-Setup-2.1.0.exe\n`, 'BlueRed-Setup-2.1.0.exe'), 'b'.repeat(64));
  assert.equal(parseSha256File(`${h1}\n`, 'x.exe'), h1);
  assert.equal(parseSha256File(`${h1}  BlueRed Setup 2.1.0.exe\n`, 'BlueRed.Setup.2.1.0.exe'), h1, 'single entry accepted even if GitHub renamed the file');
  assert.equal(parseSha256File(`${h1}  a.exe\n${h2}  b.exe`, 'c.exe'), null);
  assert.equal(parseSha256File('not a hash', 'x.exe'), null);
  assert.equal(safeFileName('../../evil\\x.exe'), 'x.exe');
  assert.equal(safeFileName('..'), 'BlueRed-Setup.exe');
});

function fakeGitHub(release: Release, files: Record<string, Uint8Array | string>, status = 200) {
  const calls: string[] = [];
  const f = (async (url: string | URL) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://api.github.com/')) return new Response(JSON.stringify(release), { status });
    const name = decodeURIComponent(u.split('/').pop()!);
    if (!(name in files)) return new Response('nope', { status: 404 });
    return new Response(files[name] as any, { status: 200 });
  }) as typeof fetch;
  return { f, calls };
}

const payload = crypto.randomBytes(300_000);
const sha = crypto.createHash('sha256').update(payload).digest('hex');
const rel = (extra: ReleaseAsset[] = []): Release => ({
  tag_name: 'v2.1.0', body: 'Notes', html_url: 'https://github.com/ansh2807/project-bluered/releases/tag/v2.1.0',
  assets: [asset('BlueRed-Setup-2.1.0.exe', payload.length), ...extra],
});

test('updater: check reports a newer release, ignores older/prerelease ones', async () => {
  const { f } = fakeGitHub(rel([asset('BlueRed-Setup-2.1.0.exe.sha256', 80)]), {});
  const info = await new Updater({ currentVersion: '2.0.0', fetch: f, arch: 'x64' }).check();
  assert.equal(info.available, true);
  assert.equal(info.latestVersion, '2.1.0');
  assert.equal(info.assetName, 'BlueRed-Setup-2.1.0.exe');
  assert.equal(info.hasChecksum, true);
  assert.equal((await new Updater({ currentVersion: '2.1.0', fetch: f }).check()).available, false);
  const pre = fakeGitHub({ ...rel(), prerelease: true }, {});
  assert.equal((await new Updater({ currentVersion: '2.0.0', fetch: pre.f }).check()).available, false);
  await assert.rejects(new Updater({ currentVersion: '2.0.0', fetch: fakeGitHub(rel(), {}, 403).f }).check(), /rate-limiting/);
  await assert.rejects(new Updater({ currentVersion: '2.0.0', fetch: fakeGitHub(rel(), {}, 404).f }).check(), /No published releases/);
});

test('updater: downloads with progress, verifies sha256, launches installer', async () => {
  const dir = tmp();
  const events: UpdateProgress[] = [];
  const launched: string[] = [];
  const { f } = fakeGitHub(rel([asset('BlueRed-Setup-2.1.0.exe.sha256', 80)]), {
    'BlueRed-Setup-2.1.0.exe': payload,
    'BlueRed-Setup-2.1.0.exe.sha256': `${sha}  BlueRed-Setup-2.1.0.exe\n`,
  });
  const u = new Updater({ currentVersion: '2.0.0', fetch: f, arch: 'x64', tempDir: dir, onProgress: (p) => events.push(p), launch: (file, args) => launched.push(`${file} ${args.join(' ')}`.trim()) });
  assert.equal(u.install(), false, 'nothing to install before download');
  const file = await u.download();
  assert.equal(fs.readFileSync(file).length, payload.length);
  assert.ok(events.some((e) => e.state === 'downloading'));
  const last = events.at(-1)!;
  assert.equal(last.state, 'ready');
  assert.equal(last.state === 'ready' && last.verified, 'sha256');
  assert.equal(await u.download(), file, 'second call reuses the download');
  assert.equal(u.install({ silent: true }), true);
  assert.match(launched[0], /BlueRed-Setup-2\.1\.0\.exe \/S --updated/);
});

test('updater: rejects checksum mismatch and truncated downloads, leaving no file behind', async () => {
  const dir = tmp();
  const bad = fakeGitHub(rel([asset('BlueRed-Setup-2.1.0.exe.sha256', 80)]), {
    'BlueRed-Setup-2.1.0.exe': payload,
    'BlueRed-Setup-2.1.0.exe.sha256': `${'0'.repeat(64)}  BlueRed-Setup-2.1.0.exe`,
  });
  const events: UpdateProgress[] = [];
  await assert.rejects(new Updater({ currentVersion: '2.0.0', fetch: bad.f, tempDir: dir, onProgress: (p) => events.push(p) }).download(), /Checksum mismatch/);
  assert.equal(events.at(-1)?.state, 'error');
  const short = fakeGitHub(rel(), { 'BlueRed-Setup-2.1.0.exe': payload.subarray(0, 1000) });
  await assert.rejects(new Updater({ currentVersion: '2.0.0', fetch: short.f, tempDir: dir }).download(), /incomplete/);
  const big = fakeGitHub(rel(), { 'BlueRed-Setup-2.1.0.exe': Buffer.concat([payload, payload]) });
  await assert.rejects(new Updater({ currentVersion: '2.0.0', fetch: big.f, tempDir: dir }).download(), /larger/);
  const leftovers = fs.readdirSync(dir, { recursive: true }).map(String).filter((n) => n.endsWith('.exe') || n.endsWith('.part'));
  assert.deepEqual(leftovers, []);
});

test('updater: size-only verification when no checksum is published', async () => {
  const { f } = fakeGitHub(rel(), { 'BlueRed-Setup-2.1.0.exe': payload });
  const events: UpdateProgress[] = [];
  await new Updater({ currentVersion: '2.0.0', fetch: f, tempDir: tmp(), onProgress: (p) => events.push(p) }).download();
  const last = events.at(-1)!;
  assert.equal(last.state === 'ready' && last.verified, 'size');
});
