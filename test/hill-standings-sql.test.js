import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readStandings, submitToHill } from '../worker/discord-hills.js';
import { resetStatement } from '../scripts/hill-reset.js';

test('hill migrations preserve entries and submissions publish a compact, versioned standings read', async t => {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite) return t.skip('requires Node SQLite');
  const db = new sqlite.DatabaseSync(':memory:');
  t.after(() => db.close());
  const migrate = name => db.exec(readFileSync(new URL('../worker/migrations/' + name + '.sql', import.meta.url), 'utf8'));
  migrate('0001_discord_hills');
  const entry = { id: 'a', name: 'First', source: 'jmp 0', joined: 0 };
  db.prepare('UPDATE discord_hills SET state = ? WHERE hill = ?').run(JSON.stringify({ revision: 1, entries: [entry], matches: [], receipts: [] }), 'tiny');
  migrate('0002_hill_standings');
  const queries = [];
  const d1 = { prepare(sql) {
    queries.push(sql);
    const statement = db.prepare(sql);
    return { bind: (...args) => ({ first: () => statement.get(...args), run: () => ({ meta: statement.run(...args) }) }) };
  } };
  assert.equal((await readStandings(d1, 'tiny'))[0].name, 'First');
  const reply = await submitToHill(d1, 'tiny', 'two', {}, async () => ({
    entry: { id: 'b', name: 'Second', source: 'dat 0,0' },
    matches: [{ first: 'a', second: 'b', rounds: 1, scores: [{ wins: 1, losses: 0, ties: 0, score: 3 }, { wins: 0, losses: 1, ties: 0, score: 0 }] }],
  }));
  assert.match(reply, /#2/);
  queries.length = 0;
  assert.deepEqual((await readStandings(d1, 'tiny')).map(r => r.pointsPerRound), [3, 0]);
  assert.deepEqual(queries, ['SELECT version, standings FROM discord_hills WHERE hill = ?']);
  db.exec(resetStatement(['tiny']));
  assert.deepEqual(await readStandings(d1, 'tiny'), []);
});
