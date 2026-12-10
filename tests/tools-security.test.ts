import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { GUEST_BLOCKED, isGuestAllowed } from '../src/core/guardian.ts';
import { runSkillCode } from '../src/core/skills.ts';
import { _test as automationTest } from '../src/core/tools/automation.ts';
import { resolveUserPath } from '../src/core/tools/files.ts';
import { ALL_TOOLS } from '../src/core/tools/index.ts';
import {
  assertPublicUrl, badFileName, isExecutable, isPrivateIp, isSecretPath, literalCommand, psQuote, readLimited, riskyWriteReason, safeFetch, splitArgs,
} from '../src/core/tools/safety.ts';
import { ctxFor, fakeHost, mailFake, tmp } from './helpers.ts';

const tool = (n: string) => ALL_TOOLS.find((t) => t.name === n)!;
const publicDns = async () => ['93.184.216.34'];
const privateDns = async () => ['10.0.0.5'];

/** A host whose BlueRed folder is a sub-folder of home, like the real app. */
function homeHost(confirm = true) {
  const home = tmp();
  const { host, calls } = fakeHost(home, confirm);
  host.workDir = path.join(home, 'BlueRed');
  fs.mkdirSync(host.workDir, { recursive: true });
  return { host, calls, home };
}

const response = (body: string, init: ResponseInit = {}) => new Response(body, init);

// ── SSRF ─────────────────────────────────────────────────────
test('private, loopback and metadata addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '224.0.0.1'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700::1111'])
    assert.equal(isPrivateIp(ip), false, ip);
});

test('assertPublicUrl blocks local targets in every disguise and allows public sites', async () => {
  for (const u of ['http://localhost/', 'http://127.0.0.1:8080/admin', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://router.local/', 'http://metadata.google.internal/'])
    await assert.rejects(assertPublicUrl(u, publicDns), /local or private/, u);
  await assert.rejects(assertPublicUrl('file:///C:/Windows/win.ini', publicDns), /Only http and https/);
  await assert.rejects(assertPublicUrl('https://user:pw@example.com/', publicDns), /usernames or passwords/);
  await assert.rejects(assertPublicUrl('https://sneaky.example/', privateDns), /local or private/);
  assert.equal((await assertPublicUrl('https://example.com/x', publicDns)).hostname, 'example.com');
});

test('safeFetch re-checks every redirect hop and caps the body', async () => {
  const seen: string[] = [];
  const host = {
    fetch: (async (u: string) => {
      seen.push(String(u));
      if (String(u).includes('start')) return response('', { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
      return response('x'.repeat(5000), { headers: { 'content-type': 'text/plain' } });
    }) as typeof fetch,
  };
  await assert.rejects(safeFetch(host, 'https://example.com/start', { resolve: publicDns }), /local or private/);
  assert.deepEqual(seen, ['https://example.com/start']);
  const r = await safeFetch(host, 'https://example.com/page', { resolve: publicDns, maxBytes: 1000 });
  assert.equal(r.text.length, 1000);
  assert.equal(r.truncated, true);
  const small = await readLimited(response('hello'), 100);
  assert.deepEqual(small, { text: 'hello', truncated: false });
});

test('fetch_webpage refuses LAN addresses and reads public pages as text', async () => {
  const { host } = fakeHost();
  let fetched = 0;
  host.fetch = (async () => { fetched++; return response('<html><body><p>Hello <b>world</b></p><script>x()</script></body></html>', { headers: { 'content-type': 'text/html' } }); }) as typeof fetch;
  const ctx = ctxFor(host);
  assert.match(await tool('fetch_webpage').run({ url: 'http://192.168.0.1/admin' }, ctx), /Blocked/);
  assert.match(await tool('fetch_webpage').run({ url: 'http://localhost:3000' }, ctx), /Blocked/);
  assert.equal(fetched, 0);
  const out = await tool('fetch_webpage').run({ url: 'http://93.184.216.34/' }, ctx);
  assert.match(out, /Hello world/);
  assert.doesNotMatch(out, /x\(\)/);
});

test('open_url only opens web links', async () => {
  const { host, calls } = fakeHost();
  const ctx = ctxFor(host);
  assert.match(await tool('open_url').run({ url: 'javascript:alert(1)' }, ctx), /Only web links/);
  assert.match(await tool('open_url').run({ url: 'ms-settings:privacy' }, ctx), /Only web links/);
  await tool('open_url').run({ url: 'example.com/a b' }, ctx);
  await tool('open_url').run({ url: 'localhost:3000' }, ctx);
  assert.deepEqual(calls.opened, ['https://example.com/a b', 'https://localhost:3000']);
});

// ── command injection ────────────────────────────────────────
test('shell quoting keeps arguments literal', () => {
  assert.equal(psQuote("it's $(evil)"), "'it''s $(evil)'");
  assert.deepEqual(splitArgs('a "b c" \'d e\' f\\"g'), ['a', 'b c', 'd e', 'f\\"g']);
  assert.equal(literalCommand('win32', 'python', ['C:\\My Files\\x.py', '; rm -rf']), "& 'python' 'C:\\My Files\\x.py' '; rm -rf'");
  assert.equal(literalCommand('linux', 'python3', ["it's"]), "'python3' 'it'\\''s'");
});

test('run_python_script passes path and args as literal words', async () => {
  const dir = tmp();
  const { host, calls } = fakeHost(dir);
  const file = path.join(dir, 'my $script.py');
  fs.writeFileSync(file, 'print(1)');
  await tool('run_python_script').run({ path: file, args: 'hello "two words" ; Remove-Item C:\\ $(whoami)' }, ctxFor(host));
  assert.equal(calls.runs[0].cmd, `& 'python' '${file}' 'hello' 'two words' ';' 'Remove-Item' 'C:\\' '$(whoami)'`);
  assert.match(await tool('run_python_script').run({}, ctxFor(host)), /either a script path or some code/);
  assert.match(tool('run_python_script').confirmText!({ path: 'x.py', args: '--delete' }), /--delete/);
});

test('close_app refuses empty names, wildcards and system processes', async () => {
  const { host, calls } = fakeHost();
  const ctx = ctxFor(host);
  for (const name of ['', ' ', '*', 'a', 'chr*', 'explorer', 'BlueRed.exe']) assert.doesNotMatch(await tool('close_app').run({ name }, ctx), /^Closed/, name);
  assert.equal(calls.ps.length, 0);
  host.powershell = async (s, env) => { calls.ps.push(`${s}|${env?.BR_NAME}`); return { stdout: 'closed:notepad', stderr: '', code: 0 }; };
  assert.equal(await tool('close_app').run({ name: 'Notepad.exe' }, ctx), 'Closed notepad.');
  assert.match(calls.ps[0], /\|Notepad$/);
  assert.match(calls.ps[0], /WildcardPattern\]::Escape/);
});

test('open_app asks before running a program by path', async () => {
  const { host, calls } = fakeHost(tmp(), false);
  assert.match(await tool('open_app').run({ name: 'C:\\Users\\x\\Downloads\\setup.exe' }, ctxFor(host)), /declined/);
  assert.equal(calls.ps.length, 0);
  host.powershell = async () => ({ stdout: 'ok', stderr: '', code: 0 });
  assert.match(await tool('open_app').run({ name: 'notepad' }, ctxFor(host)), /Opened notepad/);
});

test('email subjects cannot inject headers', async () => {
  const { host, calls } = fakeHost();
  const mail = mailFake();
  let subject = '';
  mail.send = async (_to, s) => { subject = s; return 'sent'; };
  await tool('send_email').run({ to: 'a@example.com', subject: 'Hi\r\nBcc: victim@example.com', body: 'x' }, ctxFor(host, { mail }));
  assert.equal(subject, 'Hi Bcc: victim@example.com');
  assert.match(calls.confirms[0], /Subject: Hi Bcc/);
  assert.match(await tool('send_email').run({ to: 'a@example.com, b@example.com', subject: 's', body: 'b' }, ctxFor(host, { mail })), /one address/);
});

// ── paths ────────────────────────────────────────────────────
test('path helpers: secrets, risky writes, executables, bad names', () => {
  const home = 'C:\\Users\\me';
  const h = { homeDir: home, workDir: `${home}\\BlueRed` };
  assert.equal(isSecretPath(`${home}\\.ssh\\id_rsa`, h), true);
  assert.equal(isSecretPath(`${home}\\AppData\\Roaming\\BlueRed\\settings.json`, h), true);
  assert.equal(isSecretPath('D:\\proj\\.env', h), true);
  assert.equal(isSecretPath(`${home}\\Documents\\notes.txt`, h), false);
  assert.match(riskyWriteReason(`${home}\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.txt`, h), /AppData/);
  assert.match(riskyWriteReason('C:\\Windows\\System32\\x.dll', h), /system/);
  assert.match(riskyWriteReason(`${home}\\Desktop\\run.bat`, h), /script/);
  assert.match(riskyWriteReason('D:\\x.txt', h), /outside/);
  assert.equal(riskyWriteReason('D:\\x.txt', h, { outsideHomeIsRisky: false }), '');
  assert.equal(riskyWriteReason(`${home}\\Documents\\x.txt`, h), '');
  assert.equal(riskyWriteReason(`${home}\\BlueRed\\Notes\\a.md`, h), '');
  assert.equal(isExecutable('setup.EXE'), true);
  assert.equal(isExecutable('report.pdf'), false);
  assert.match(badFileName('a:b.txt'), /not allow/);
  assert.match(badFileName('CON.txt'), /reserved/);
  assert.equal(badFileName('Invoice (2).pdf'), '');
});

test('resolveUserPath understands quotes, %USERPROFILE%, file:// URLs and OneDrive-redirected folders', () => {
  const { host, home } = homeHost();
  fs.mkdirSync(path.join(home, 'OneDrive', 'Desktop'), { recursive: true });
  assert.equal(resolveUserPath('"Desktop/a b.txt"', host), path.join(home, 'OneDrive', 'Desktop', 'a b.txt'));
  assert.equal(resolveUserPath(path.join(home, 'Desktop', 'x.txt'), host), path.join(home, 'OneDrive', 'Desktop', 'x.txt'));
  assert.equal(resolveUserPath('%USERPROFILE%\\Music\\ñ.mp3', host), path.join(home, 'Music', 'ñ.mp3'));
  assert.equal(resolveUserPath('notes.txt', host), path.join(host.workDir, 'notes.txt'));
  assert.equal(resolveUserPath('file:///C:/Some%20Folder/x.txt', host), path.normalize('C:/Some Folder/x.txt'));
});

test('write_text_file asks before writing to the Startup folder or making scripts, and can append', async () => {
  const { host, calls, home } = homeHost(false);
  const ctx = ctxFor(host);
  const startup = path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'evil.bat');
  assert.match(await tool('write_text_file').run({ path: startup, content: 'x' }, ctx), /declined/);
  assert.equal(fs.existsSync(startup), false);
  assert.match(calls.confirms[0], /AppData/);
  assert.match(await tool('write_text_file').run({ path: 'Desktop/run.ps1', content: 'x' }, ctx), /declined/);
  // ordinary file: no question; append adds a line
  assert.match(await tool('write_text_file').run({ path: 'Documents/log.txt', content: 'one' }, ctx), /Saved/);
  assert.match(await tool('write_text_file').run({ path: 'Documents/log.txt', content: 'two', append: true }, ctx), /Appended/);
  assert.equal(fs.readFileSync(path.join(home, 'Documents', 'log.txt'), 'utf8'), 'one\ntwo');
  assert.equal(calls.confirms.length, 2);
});

test('read_text_file: asks for secrets, spots binaries, truncates big files without loading them', async () => {
  const { host, calls, home } = homeHost(false);
  const ctx = ctxFor(host);
  fs.writeFileSync(path.join(home, '.env'), 'OPENAI_API_KEY=sk-test');
  assert.match(await tool('read_text_file').run({ path: path.join(home, '.env') }, ctx), /declined/);
  assert.equal(calls.confirms.length, 1);
  fs.writeFileSync(path.join(home, 'Documents.bin'), Buffer.from([1, 0, 2, 0, 3]));
  assert.match(await tool('read_text_file').run({ path: path.join(home, 'Documents.bin') }, ctx), /binary/);
  fs.writeFileSync(path.join(home, 'big.log'), 'é'.repeat(300_000));
  const out = await tool('read_text_file').run({ path: path.join(home, 'big.log'), max_chars: 1000 }, ctx);
  assert.ok(out.startsWith('é'.repeat(1000)));
  assert.match(out, /truncated/);
  assert.match(await tool('read_text_file').run({ path: path.join(home, 'missing.txt') }, ctx), /does not exist/);
  assert.match(await tool('read_text_file').run({ path: home }, ctx), /folder/);
});

test('open_path and fuzzy_find_and_open ask before running programs; names with "(2)" are parsed right', async () => {
  const { host, calls, home } = homeHost(false);
  const exe = path.join(home, 'Downloads', 'free-game.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, 'MZ');
  assert.match(await tool('open_path').run({ path: exe }, ctxFor(host)), /declined/);
  assert.equal(calls.opened.length, 0);
  const pdf = path.join(home, 'Downloads', 'Invoice (2).pdf');
  fs.writeFileSync(pdf, '%PDF');
  const ctx = ctxFor(host, { callTool: async () => `${pdf}  (1/12/2026, 1 KB)` });
  assert.equal(await tool('fuzzy_find_and_open').run({ query: 'invoice' }, ctx), `Opened ${pdf}`);
  assert.deepEqual(calls.opened, [pdf]);
});

test('delete, move and rename refuse dangerous targets and bad names', async () => {
  const { host, home } = homeHost();
  const ctx = ctxFor(host);
  assert.match(await tool('delete_file').run({ path: home }, ctx), /Refused/);
  assert.match(await tool('delete_file').run({ path: 'C:\\' }, ctx), /Refused/);
  assert.match(await tool('delete_file').run({ path: path.join(home, 'nope.txt') }, ctx), /does not exist/);
  const d = path.join(home, 'Documents', 'proj');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'a');
  assert.match(await tool('move_file').run({ from: d, to: path.join(d, 'sub') }, ctx), /into itself/);
  assert.match(await tool('copy_file').run({ from: d, to: path.join(d, 'sub') }, ctx), /into itself/);
  assert.match(await tool('rename_file').run({ path: path.join(d, 'a.txt'), new_name: 'b?.txt' }, ctx), /not allow/);
  assert.match(await tool('rename_file').run({ path: path.join(d, 'a.txt'), new_name: 'A.txt' }, ctx), /Renamed to A\.txt/);
  assert.match(await tool('move_file').run({ from: path.join(home, 'ghost.txt'), to: d }, ctx), /does not exist/);
});

test('moving a file into AppData asks first', async () => {
  const { host, calls, home } = homeHost(false);
  const f = path.join(home, 'Downloads', 'x.txt');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, 'x');
  assert.match(await tool('move_file').run({ from: f, to: path.join(home, 'AppData', 'Roaming') }, ctxFor(host)), /declined/);
  assert.ok(fs.existsSync(f));
  assert.match(calls.confirms[0], /AppData/);
});

// ── sandbox ──────────────────────────────────────────────────
test('skill code cannot reach the host realm through api, input, errors or promises', async () => {
  const api = {
    tool: async (n: string) => { if (n === 'boom') throw new Error('nope'); return `ok:${n}`; },
    fetch: async () => ({ status: 200, text: 'body' }), sleep: async () => {}, log: () => {},
  };
  const escapes = [
    "return api.tool.constructor.constructor('return process')().version",
    "return input.constructor.constructor('return process')().version",
    "return api.constructor.constructor('return process')().version",
    "const p = api.tool('x'); return p.constructor.constructor('return process')().version",
    "try { await api.tool('boom') } catch (e) { return e.constructor.constructor('return process')().version }",
    "const r = await api.fetch('https://x'); return r.constructor.constructor('return process')().version",
    "return console.log.constructor('return process')().version",
  ];
  for (const code of escapes) await assert.rejects(runSkillCode(code, { a: 1 }, api, 5000), /Code generation|disallowed|EvalError/i, code);
  assert.equal(await runSkillCode("const r = await api.fetch('https://x'); return r.status + ':' + r.text + ':' + input.a", { a: 7 }, api), '200:body:7');
  await assert.rejects(runSkillCode("await api.tool('boom')", {}, api), /nope/);
  assert.match(await runSkillCode("console.log('hi', {a:1}); return 'x'", {}, api), /x\n\[log\]\nhi \{"a":1\}/);
});

// ── guest mode ───────────────────────────────────────────────
test('guest mode is an allowlist: unknown tools, files and personal data are blocked', () => {
  assert.equal(isGuestAllowed('calculate'), true);
  assert.equal(isGuestAllowed('get_weather'), true);
  for (const n of ['read_text_file', 'list_contacts', 'clear_junk_folder', 'some_new_plugin_tool', 'my_learned_skill', 'take_note', 'set_radio'])
    assert.equal(GUEST_BLOCKED.has(n), true, n);
  for (const t of ALL_TOOLS) if (isGuestAllowed(t.name)) assert.ok(!t.dangerous, `${t.name} is dangerous but open to guests`);
});

// ── scheduling / documents ───────────────────────────────────
test('a bare date in at_iso is local time, not UTC midnight', () => {
  const w = automationTest.whenArgs({ at_iso: '2030-01-05', time: '6pm' });
  const d = new Date(w.at!);
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [2030, 0, 5, 18, 0]);
  assert.equal(new Date(automationTest.whenArgs({ at_iso: '2030-01-05' }).at!).getHours(), 9);
  assert.equal(new Date(automationTest.whenArgs({ at_iso: '2030-01-05 07:30' }).at!).getHours(), 7);
});

test('re-indexing a folder does not drop a sibling folder with the same prefix', async () => {
  const { host } = fakeHost();
  const ctx = ctxFor(host);
  for (const d of ['Docs', 'Docs2']) {
    fs.mkdirSync(path.join(host.workDir, d), { recursive: true });
    fs.writeFileSync(path.join(host.workDir, d, `${d}.txt`), `The ${d} passphrase is purple ${d}. `.repeat(5));
  }
  await tool('index_folder').run({ path: path.join(host.workDir, 'Docs2') }, ctx);
  await tool('index_folder').run({ path: path.join(host.workDir, 'Docs') }, ctx);
  const index = JSON.parse(fs.readFileSync(path.join(host.workDir, '.index', 'documents.json'), 'utf8')) as { file: string }[];
  assert.ok(index.some((c) => c.file.includes('Docs2')));
  assert.ok(index.some((c) => c.file.endsWith(`Docs${path.sep}Docs.txt`)));
});
