import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { sdk } from '../sdk.js';
import '../app/logic.js';
import '../app/suggest.js';
import '../app/rules.js';
globalThis.ScoutSnapshot = JSON.parse(readFileSync('catalogue.json'));
await import('../app/catalogue.js');

const { Luna } = createRequire(import.meta.url)(sdk + '/dist/index.cjs');

it('runs from startup through a native suggestion and a user pause', async () => {
  const engine = new Luna.MockEngine();
  engine.addSession('demo', { tracks: ['Vocal'] });
  const host = await Luna.connect({ port_: engine.port() });
  const notices = [];
  const preferences = {};
  const store = {
    get: async key => preferences[key],
    set: async (key, value) => { preferences[key] = structuredClone(value); }
  };
  const luna = {
    sessions: host.sessions, status: host.status,
    storage: { context: () => store },
    errors: { items: notices, watch: () => ({ ready: Promise.resolve() }) },
    raw: { post: async (path, data) => {
      if (path === '/errors/add_error') notices.push({code: { value: data.error_code }, data});
      if (path === '/errors/remove_error') notices.pop();
    }}
  };
  const input = {disabled: true};
  let poll;
  vi.useFakeTimers({toFake: ['Date']});
  try {
    await runInNewContext(readFileSync('app/main.js', 'utf8'), {
      Luna: {connect: async () => luna, bindShortcuts() {}},
      ScoutLogic, ScoutRules, ScoutSuggest, ScoutCatalogue, Date,
      document: {querySelector: () => input, getElementById: () => ({})},
      setTimeout: fn => { poll = fn; }
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 10));
    await vi.waitFor(() => expect(input.checked).toBe(true));
    async function work() {
      for (let i = 0; i < 16; i++) {
        vi.setSystemTime(Date.now() + 5000);
        engine.addUndoEntry('demo', 'Volume Change');
        await engine.settled();
        await settle();
        poll();
        await settle();
      }
    }
    await work();
    expect(notices).toHaveLength(1);
    expect(notices[0].data.error_action_data.error_btn_title).toBe('Install Mix Snapshots');
    input.checked = false;
    input.onchange();
    await settle();
    expect(preferences.enabled).toBe(false);
    expect(notices).toHaveLength(0);
    vi.setSystemTime(Date.now() + 3600000);
    await work();
    expect(notices).toHaveLength(0);
    expect(JSON.stringify(preferences)).not.toContain('Volume Change');
  } finally {
    vi.useRealTimers();
  }
});
