import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, DEFAULT_SETTINGS } from '../src/engine/index.js';
import { runTournament } from '../web/tournament.js';
import { createPythonGenerator } from '../web/python.js';
import { deliverDiscordReply } from '../src/engine/discord-reply.js';
import { fetchWarriorText } from '../cli/remote.js';

test('archive imports validate each redirect and share one deadline', async t => {
  const visited = [];
  const responses = [
    new Response(null, { status: 302, headers: { location: '/second.red' } }),
    new Response(';name Example'),
  ];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    visited.push([url.href, options]);
    return responses.shift();
  });
  const result = await fetchWarriorText('https://corewar.co.uk/first.red');
  assert.equal(result.url, 'https://corewar.co.uk/second.red');
  assert.equal(result.text, ';name Example');
  assert.equal(visited.length, 2);
  assert.ok(visited.every(([, options]) => options.redirect === 'manual' && options.signal === visited[0][1].signal));
  responses.push(new Response(null, { status: 301, headers: { location: 'https://example.org/third.red' } }));
  await assert.rejects(fetchWarriorText('https://corewar.co.uk/first.red'), /not a known/);
  assert.equal(visited.length, 3);
});

test('default arena tournament carries P-space across round 25', async () => {
  const settings = { ...DEFAULT_SETTINGS, coreSize: 200, minDistance: 10, maxLength: 10, maxCycles: 20 };
  const programs = [';name Memory\nldp.ab #0, val\nseq.b val, #-1\njmp keep\ndat 0,0\nkeep jmp keep\nval dat 0,0', ';name Wait\njmp 0'];
  const state = { settings, slots: programs.map(source => ({ compiled: compile(source, 'redcode', settings) })) };
  const controls = new Map();
  const element = id => {
    if (!controls.has(id)) controls.set(id, { style: {}, value: '50', insertAdjacentHTML(_, html) { this.innerHTML += html; } });
    return controls.get(id);
  };
  runTournament(state, element);
  while (state.tournament) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(element('tourResults').innerHTML, /Memory<\/td><td>0<\/td><td>1<\/td><td>49<\/td>/);
});

test('a Python timeout releases the interpreter and queued work gets a fresh worker', async () => {
  const workers = [];
  const python = createPythonGenerator({
    runTimeout: 30,
    createWorker() {
      const worker = {
        terminate() { this.terminated = true; },
        postMessage({ type, source }) {
          if (source !== 'slow') queueMicrotask(() => this.onmessage({ data: { redcode: type === 'init' ? undefined : source } }));
        },
      };
      workers.push(worker);
      return worker;
    },
  });
  await Promise.all([python.load(), python.load()]);
  assert.ok(python.ready());
  const stalled = python.generate('slow', {});
  const next = python.generate('MOV 0, 1', {});
  await assert.rejects(stalled, /timed out/);
  assert.equal(await next, 'MOV 0, 1');
  assert.equal(workers.length, 2);
  assert.ok(workers[0].terminated);
});

test('Discord delivery retries transient failures and stops on a permanent response', async () => {
  const delays = [], requests = [];
  const replies = [new Error('offline'), new Response(null, { status: 429, headers: { 'Retry-After': '1' } }), new Response(null, { status: 204 })];
  const send = async (url, options) => {
    requests.push([url, options.body]);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const options = { send, wait: async ms => delays.push(ms) };
  assert.equal(await deliverDiscordReply('1', 'token', 'Won', options), 204);
  assert.deepEqual(delays, [250, 1000]);
  assert.deepEqual(requests, Array(3).fill(requests[0]));
  replies.push(new Response(null, { status: 404 }));
  assert.equal(await deliverDiscordReply('1', 'token', 'Won', options), 404);
  assert.equal(requests.length, 4);
});
