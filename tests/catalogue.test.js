import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const snapshot = JSON.parse(readFileSync('catalogue.json'));
const source = readFileSync('app/catalogue.js', 'utf8');
function load(fetch, localStorage = {}) {
  const root = { fetch, localStorage, AbortSignal, ScoutSnapshot: snapshot };
  runInNewContext(source, root);
  return root.ScoutCatalogue;
}

it('considers new tools, filters weak matches and removes delisted picks', () => {
  const { rank } = load();
  const tasks = rank([
    { id: 'new.mix', name: 'New Mixer', scores: { mixing: 8, midi: 1 } },
    { id: 'com.cp.scout', name: 'Scout', scores: { mixing: 10 } },
    { id: '../invalid', name: 'Invalid', scores: { mixing: 10 } }
  ]);
  expect(tasks.mixing.map(x => x.id)).toEqual(['new.mix']);
  expect(tasks.midi).toHaveLength(0);
});

it('requires permission and caches a daily refresh across launches', async () => {
  const rows = [...snapshot, { id: 'new.tool', name: 'New Tool', scores: { setup: 12 } }];
  const fetch = vi.fn(async () => ({ ok: true, json: async () => rows }));
  const cache = new Map();
  const storage = { getItem: key => cache.get(key), setItem: (k,v) => cache.set(k,v) };
  const first = load(fetch, storage);
  await first.update(false);
  expect(fetch).not.toHaveBeenCalled();
  await first.update(true);
  const second = load(fetch, storage);
  await second.update(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(second.tasks.setup[0].id).toBe('new.tool');
});

it('keeps the bundled rankings when a download is unusable', async () => {
  const table = load(async () => ({ok:true, json:async () => []}));
  const original = table.tasks;
  await table.update(true);
  expect(table.tasks).toBe(original);
});
