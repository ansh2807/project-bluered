import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractFacts, MemoryStore, scoreItem, tokens } from '../src/core/memory.ts';
import { ALL_TOOLS } from '../src/core/tools/index.ts';
import { ctxFor, fakeHost, mem } from './helpers.ts';

const tool = (n: string) => ALL_TOOLS.find((t) => t.name === n)!;
let clock = 1_000;
const store = () => new MemoryStore(mem([]), () => ++clock);

test('tokens drop filler words but keep them if that is all there is', () => {
  assert.deepEqual(tokens("What's my landlord's phone number?"), ['landlord']);
  assert.deepEqual(tokens('the coffee order'), ['coffee', 'order']);
  assert.deepEqual(tokens('who is'), ['who', 'is']);
});

test('recall ranks name matches over detail matches and tolerates a mis-heard letter', () => {
  const m = store();
  m.upsert('person', 'Alex Sample', { details: 'the user\'s wife', phone: '98765 43210' });
  m.upsert('fact', 'Car insurance', { details: 'renews in March, policy with Alex as nominee' });
  m.upsert('preference', 'Coffee', { details: 'oat milk flat white, no sugar' });
  assert.equal(m.search('alex')[0].name, 'Alex Sample');
  assert.equal(m.search('Simple')[0].name, 'Alex Sample', 'one-letter typo');
  assert.equal(m.search('flat white')[0].name, 'Coffee');
  assert.equal(m.search('43210')[0].name, 'Alex Sample', 'phone digits');
  assert.equal(m.search('what is my coffee order')[0].name, 'Coffee', 'filler words ignored');
  assert.equal(m.search('volcano').length, 0);
  assert.equal(m.search('').length, 3, 'empty query lists everything');
  assert.ok(scoreItem(m.search('alex')[0], 'alex') > scoreItem(m.search('car insurance')[0], 'alex'));
});

test('repeated details are not duplicated; a fuller detail replaces the shorter one; details stay bounded', () => {
  const m = store();
  m.upsert('preference', 'Music', { details: 'likes lofi' });
  m.upsert('preference', 'music', { details: 'Likes lofi.' });
  assert.equal(m.all()[0].details, 'likes lofi');
  m.upsert('preference', 'Music', { details: 'likes lofi while coding' });
  assert.equal(m.all()[0].details, 'likes lofi while coding');
  m.upsert('preference', 'Music', { details: 'hates country' });
  assert.equal(m.all()[0].details, 'likes lofi while coding; hates country');
  for (let i = 0; i < 200; i++) m.upsert('preference', 'Music', { details: `band number ${i} is good` });
  assert.ok(m.all()[0].details.length <= 1200);
  assert.match(m.all()[0].details, /band number 199/);
});

test('people saved under a short and a full name with the same phone become one memory', () => {
  const m = store();
  m.upsert('person', 'Alex', { phone: '9000000001' });
  m.upsert('person', 'Alex Sample', { phone: '+91 90000 00001', email: 'alex@example.com' });
  assert.equal(m.all().length, 1);
  assert.equal(m.all()[0].name, 'Alex Sample');
  assert.equal(m.all()[0].email, 'alex@example.com');
  assert.throws(() => m.upsert('fact', '  ', {}), /needs a name/);
});

test('promptSummary puts memories relevant to the request first', () => {
  const m = store();
  m.upsert('fact', 'Wi-Fi password', { details: 'guest network key is on the fridge' });
  for (let i = 0; i < 40; i++) m.upsert('fact', `Trivia ${i}`, { details: 'x'.repeat(60) });
  assert.doesNotMatch(m.promptSummary(600), /Wi-Fi/);
  assert.match(m.promptSummary(600, 'what is the wifi password').split('\n')[0], /Wi-Fi password/);
});

test('facts stated outright are extracted; questions and chit-chat are not', () => {
  assert.deepEqual(extractFacts("My wife's name is Alex."), [{ kind: 'person', name: 'Alex', details: "the user's wife" }]);
  assert.deepEqual(extractFacts('Sam Demo\'s number is +91 98765 43210'), [{ kind: 'person', name: 'Sam Demo', phone: '+91 98765 43210' }]);
  assert.deepEqual(extractFacts('Test Person email is test.person@example.com'), [{ kind: 'person', name: 'Test Person', email: 'test.person@example.com' }]);
  assert.deepEqual(extractFacts('My name is Casey Example'), [{ kind: 'fact', name: "User's name", details: 'Casey Example' }]);
  assert.deepEqual(extractFacts('I live in Exampleville, near the station'), [{ kind: 'fact', name: 'Home city', details: 'Exampleville' }]);
  assert.deepEqual(extractFacts("I'm allergic to peanuts."), [{ kind: 'fact', name: 'Allergies', details: 'allergic to peanuts' }]);
  assert.equal(extractFacts('I prefer dark mode in every app')[0].details, 'prefers dark mode in every app');
  assert.equal(extractFacts('remember that the spare key is under the plant')[0].details, 'the spare key is under the plant');
  assert.deepEqual(extractFacts("what's my wife's name?"), []);
  assert.deepEqual(extractFacts('My number is 98765 43210'), [], 'no person called "My"');
  assert.deepEqual(extractFacts('open chrome and play some music'), []);
  const m = store();
  assert.equal(m.learnFrom("My boss is Jordan Example. Jordan Example's phone is 98111 22233").length, 2);
  assert.equal(m.all().length, 1);
  assert.equal(m.findPerson('jordan example')?.phone, '919811122233');
});

test('remember / recall / forget tools validate input and forget by name', async () => {
  const ctx = ctxFor(fakeHost().host, { memory: store() });
  assert.match(await tool('remember').run({ kind: 'person', name: 'Dev', email: 'not-an-email' }, ctx), /doesn't look like an email/);
  assert.match(await tool('remember').run({ kind: 'person', name: 'Dev', phone: '12' }, ctx), /doesn't look like a phone/);
  assert.match(await tool('remember').run({ kind: 'project', name: 'BlueRed', details: 'voice assistant' }, ctx), /Remembered project "BlueRed": voice assistant/);
  assert.match(await tool('recall').run({ query: 'bluerd' }, ctx), /\[project\] BlueRed/);
  assert.match(await tool('recall').run({ query: 'zebra' }, ctx), /Nothing in memory matches "zebra"/);
  assert.equal(await tool('forget').run({ id: 'bluered' }, ctx), 'Forgot "BlueRed".');
  assert.match(await tool('forget').run({ id: 'nothing' }, ctx), /No memory/);
});
