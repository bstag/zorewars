import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { compile, DEFAULT_SETTINGS, RULESETS, VM, pSpaceSizeFor } from '../src/engine/index.js';
import { battlefieldSettings } from '../web/battlefield.js';
import { compileSource, invalidateCompilation, publishCompilation } from '../web/compile-source.js';
import { initLadder, initSpecies } from '../web/ladder.js';
import { deliverDiscordReply } from '../src/engine/discord-reply.js';

function arena(t) {
  const nodes = new Map();
  const stored = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      open: true, style: {}, value: '2', listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
    });
    return nodes.get(id);
  }
  const originals = [Object.getOwnPropertyDescriptor(globalThis, 'document'), Object.getOwnPropertyDescriptor(globalThis, 'localStorage')];
  const replace = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, value });
  replace('document', { getElementById: element });
  replace('localStorage', { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) });
  t.after(() => ['document', 'localStorage'].forEach((key, i) => {
    if (originals[i]) Object.defineProperty(globalThis, key, originals[i]);
    else delete globalThis[key];
  }));
  return { element, stored };
}

test('an edited challenger must finish the current compile before the ladder accepts it', async t => {
  const { element, stored } = arena(t);
  const slot = { token: 1, status: 'ok', language: 'redcode', source: 'JMP 0', compiled: compile('JMP 0') };
  const settings = { ...DEFAULT_SETTINGS, maxCycles: 10 };
  const panel = initLadder({ settings: () => settings, library: () => [], activeSlot: () => slot });
  panel.refresh();
  const oldToken = slot.token;
  const current = invalidateCompilation(slot);
  slot.source = ';name New\nDAT 0';
  assert.equal(publishCompilation(slot, oldToken, compile('JMP 0')), false);
  panel.refreshChallenge();
  assert.equal(element('ladderChallenge').disabled, true);
  element('ladderChallenge').listeners.click();
  assert.equal(stored.size, 0);
  publishCompilation(slot, current, compile(slot.source));
  panel.refreshChallenge();
  assert.equal(element('ladderChallenge').disabled, false);
  element('ladderChallenge').listeners.click();
  for (let n = 0; n < 100 && !stored.size; n++) await new Promise(resolve => setTimeout(resolve, 5));
  const [ladder] = Object.values(JSON.parse(stored.get('zorewars.ladders.v2')));
  assert.equal(ladder.members[0].name, 'New');
  assert.equal(ladder.members[0].source, slot.source);
});

test('hill identity matches legacy wrapped code and retains legacy IDs in new matches', async () => {
  const score = (source, members) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../cli/discord-match.js', import.meta.url), {
      workerData: { files: [{ source, filename: 'warrior.red' }], rules: 'nano', rounds: 1, seed: 7, members },
    });
    worker.once('error', reject);
    worker.once('message', resolve);
  });
  const members = [{ id: 'legacy-id', source: 'jmp -CORESIZE' }];
  assert.deepEqual(await score('jmp 0', members), { duplicate: 'legacy-id' });
  const match = await score('dat 0', members);
  assert.ok([match.matches[0].first, match.matches[0].second].includes('legacy-id'));
});

test('default rules clear geometry and memory overrides supplied by an archive hill', () => {
  for (const preset of [RULESETS.modelwar, RULESETS['sal-mp']]) {
    const settings = { ...preset, ...battlefieldSettings('ring') };
    const warrior = compile('jmp 0');
    assert.equal(pSpaceSizeFor(settings), pSpaceSizeFor(DEFAULT_SETTINGS));
    assert.equal(new VM(settings).load([warrior, warrior, warrior], { seed: 1 }).length, 3);
    assert.equal(settings.hillMaxLength, undefined);
  }
});

test('overlapping Python compiles can complete without a persisted hang marker', async () => {
  const slot = { token: 0 };
  const resolvers = [];
  const deps = { compile, pythonReady: () => true, loadPython: async () => {}, getSettings: () => DEFAULT_SETTINGS,
    hung: true, generateFromPython: () => new Promise(resolve => resolvers.push(resolve)) };
  const run = async () => {
    const token = invalidateCompilation(slot);
    return publishCompilation(slot, token, await compileSource('same source', 'python', deps));
  };
  const old = run(), current = run();
  await Promise.resolve();
  resolvers[1](';name Current\njmp 0');
  assert.equal(await current, true);
  resolvers[0](';name Old\njmp 0');
  assert.equal(await old, false);
  assert.equal(slot.compiled.name, 'Current');
});

test('the ladder and species map load their own opponents and skip optional failures', async t => {
  const { element } = arena(t);
  const files = [
    { file: 'silk.red', name: 'Silk', language: 'redcode' },
    { file: 'missing.red', language: 'redcode' },
    { file: 'prototype.red', language: 'redcode', experimental: true },
  ];
  const requested = [];
  const ctx = { settings: () => DEFAULT_SETTINGS, library: () => files.filter(f => f.source !== undefined),
    catalog: () => files, activeSlot: () => null, slots: () => [],
    async loadSources(names) {
      requested.push(names);
      files[0].source = 'dat 0';
      return names.includes('missing.red') ? [new Error('404')] : [];
    } };
  const ladder = initLadder(ctx);
  ladder.refresh();
  await Promise.resolve();
  assert.deepEqual(requested, [['silk.red']]);
  assert.match(element('ladderTable').innerHTML, /Silk/);
  const map = initSpecies(ctx);
  await map.refresh();
  assert.deepEqual(requested[1], ['silk.red', 'missing.red']);
  assert.match(element('speciesMap').innerHTML, /class="sp-lib"/);
  assert.match(element('speciesInfo').innerHTML, /Reopen/);
});

test('Discord honours a longer rate limit and can hand the completed reply to an alarm', async () => {
  const requests = [], delays = [];
  const send = async (_, options) => {
    requests.push(options.body);
    return requests.length === 1 ? new Response(null, { status: 429, headers: { 'Retry-After': '3' } }) : new Response(null, { status: 204 });
  };
  assert.equal(await deliverDiscordReply('1', 'token', 'result', { send, wait: async ms => delays.push(ms) }), 204);
  assert.deepEqual(delays, [3000]);
  assert.equal(requests[0], requests[1]);
  let pending;
  const start = Date.now();
  const status = await deliverDiscordReply('1', 'token', 'result', {
    send: async () => Response.json({ retry_after: 65 }, { status: 429 }),
    defer: async payload => { pending = payload; },
  });
  assert.equal(status, 202);
  assert.equal(pending.content, 'result');
  assert.equal(pending.token, 'token');
  assert.ok(pending.retryAt >= start + 65_000 && pending.retryAt < pending.expiresAt);
});

