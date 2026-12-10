import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { formatError, Logger, redact, rotateIfNeeded, rotationMoves, type LogFs } from '../src/main/logger.ts';
import { fitToDisplays } from '../src/main/windowState.ts';
import { tmp } from './helpers.ts';

/** In-memory filesystem with just what the logger uses. */
function memFs() {
  const files = new Map<string, string>();
  const fsx: LogFs = {
    existsSync: (p) => files.has(p),
    statSync: (p) => { if (!files.has(p)) throw new Error('ENOENT'); return { size: Buffer.byteLength(files.get(p)!) }; },
    renameSync: (a, b) => { files.set(b, files.get(a)!); files.delete(a); },
    rmSync: (p) => { files.delete(p); },
    appendFileSync: (p, d) => { files.set(p, (files.get(p) ?? '') + d); },
    mkdirSync: () => undefined,
  };
  return { files, fsx };
}

test('rotation shifts main.log → main.1.log … and drops the oldest', () => {
  const base = path.join('L', 'main.log');
  assert.deepEqual(rotationMoves(base, 2), [[path.join('L', 'main.1.log'), path.join('L', 'main.2.log')], [base, path.join('L', 'main.1.log')]]);
  const { files, fsx } = memFs();
  files.set(base, 'x'.repeat(10));
  files.set(path.join('L', 'main.1.log'), 'one');
  files.set(path.join('L', 'main.2.log'), 'two');
  assert.equal(rotateIfNeeded(fsx, base, 100, 2), false, 'small file is left alone');
  assert.equal(rotateIfNeeded(fsx, base, 10, 2), true);
  assert.equal(files.has(base), false);
  assert.equal(files.get(path.join('L', 'main.1.log')), 'x'.repeat(10));
  assert.equal(files.get(path.join('L', 'main.2.log')), 'one');
  assert.equal(files.size, 2, 'oldest (two) was dropped');
  assert.equal(rotateIfNeeded(fsx, path.join('L', 'missing.log'), 1, 2), false);
});

test('logger writes timestamped, redacted lines and rotates by size', () => {
  const { files, fsx } = memFs();
  const log = new Logger({ dir: 'L', fs: fsx, maxBytes: 200, keep: 2, now: () => new Date('2026-12-10T10:00:00Z') });
  log.info('hello');
  assert.equal(files.get(log.file), '2026-12-10T10:00:00.000Z [INFO] hello\n');
  for (let i = 0; i < 100; i++) log.warn('line', i, 'x'.repeat(40));
  assert.ok(files.has(path.join('L', 'main.1.log')), 'rotated at least once');
  assert.ok(files.size <= 3, 'never more than main + 2 old files');
  log.error('key sk-ant-abcdefghijklmnop1234 and Bearer abcdefghijklmnopqrstuv and password=hunter22');
  const last = files.get(log.file)!.trim().split('\n').at(-1)!;
  assert.doesNotMatch(last, /abcdefghijklmnop1234|abcdefghijklmnopqrstuv|hunter22/);
});

test('logger survives a failing filesystem', () => {
  const broken: LogFs = { ...memFs().fsx, appendFileSync: () => { throw new Error('disk full'); } };
  assert.doesNotThrow(() => new Logger({ dir: 'L', fs: broken }).error('x'));
});

test('real-disk logger rotates into numbered files', () => {
  const dir = tmp();
  const log = new Logger({ dir, maxBytes: 300, keep: 3 });
  for (let i = 0; i < 400; i++) log.info(`entry ${i} ${'y'.repeat(30)}`);
  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ['main.1.log', 'main.2.log', 'main.3.log', 'main.log']);
});

test('error formatting and redaction helpers', () => {
  assert.match(formatError(new Error('boom')), /Error: boom/);
  assert.equal(formatError('plain'), 'plain');
  assert.equal(formatError({ a: 1 }), '{"a":1}');
  assert.equal(redact('AIzaSyA1234567890abcdefghijk'), 'AIza…[redacted]');
  assert.equal(redact('"apiKey": "abc123"'), '"apiKey": "[redacted]"');
});

test('saved window position is restored only when still on a screen', () => {
  const screens = [{ x: 0, y: 0, width: 1920, height: 1040 }, { x: 1920, y: 0, width: 1280, height: 1000 }];
  const min = { width: 360, height: 420 };
  assert.deepEqual(fitToDisplays({ x: 100, y: 100, width: 440, height: 680 }, screens, min), { x: 100, y: 100, width: 440, height: 680 });
  assert.deepEqual(fitToDisplays({ x: 3000, y: 800, width: 440, height: 680 }, screens, min), { x: 2760, y: 320, width: 440, height: 680 }, 'pulled fully onto the second monitor');
  assert.equal(fitToDisplays({ x: 5000, y: 5000, width: 440, height: 680 }, screens, min), null, 'monitor unplugged');
  assert.deepEqual(fitToDisplays({ x: 0, y: 0, width: 5000, height: 5000 }, screens, min), { x: 0, y: 0, width: 1920, height: 1040 });
  assert.deepEqual(fitToDisplays({ x: 10, y: 10, width: 100, height: 100 }, screens, min), { x: 10, y: 10, width: 360, height: 420 });
  assert.equal(fitToDisplays(null, screens, min), null);
  assert.equal(fitToDisplays({ x: 'a' }, screens, min), null);
  assert.equal(fitToDisplays({ x: 0, y: 0, width: 400, height: 400 }, [], min), null);
});

test('electron-builder hook writes <installer>.sha256 files', async () => {
  const { writeChecksums } = createRequire(import.meta.url)('../scripts/after-artifacts.cjs');
  const dir = tmp();
  const exe = path.join(dir, 'BlueRed-Setup-2.0.0.exe');
  fs.writeFileSync(exe, 'installer bytes');
  fs.writeFileSync(path.join(dir, 'latest.yml'), 'x');
  const out: string[] = await writeChecksums([exe, path.join(dir, 'latest.yml')]);
  assert.deepEqual(out, [`${exe}.sha256`]);
  assert.match(fs.readFileSync(out[0], 'utf8'), /^[a-f0-9]{64} {2}BlueRed-Setup-2\.0\.0\.exe\n$/);
});
