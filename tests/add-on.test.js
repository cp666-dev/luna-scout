// Runs against Luna.MockEngine: no LUNA needed. `npm test`.
import { sdk } from '../sdk.js';
import { createRequire } from 'node:module';
const { Luna } = createRequire(import.meta.url)(sdk + '/dist/index.cjs');
import { afterEach, describe, expect, it } from 'vitest';

globalThis.Luna = Luna; // logic.js and rules.js are classic scripts that read globals
await import('../app/rules.js');
await import('../app/logic.js');
const { Recorder, countNotes } = globalThis.ScoutLogic;
const Rules = globalThis.ScoutRules;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let recorder;
afterEach(() => recorder?.stop());

async function recording() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Private Song Name', tracks: ['Vocal', 'Bass'] });
  engine.addTrack('abc', 'keys', { name: 'Keys', trackType: 'instrument' });
  engine.addUndoEntry('abc', 'Something From Before');
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const events = [];
  recorder = new Recorder(luna, { emit: (e) => events.push(e), contextDebounceMs: 20 });
  await recorder.start();
  await engine.settled();
  const session = luna.sessions.current();
  return { engine, luna, session, events };
}

describe('Recorder', () => {
  it('opens the session without recording its name or older edits', async () => {
    const { events } = await recording();
    const open = events.find((e) => e.type === 'session');
    expect(open).toMatchObject({ action: 'open' });
    expect(JSON.stringify(events)).not.toContain('Private Song Name');
    expect(events.some((e) => e.type === 'edit')).toBe(false);
  });

  it('records each new undo entry once, by name', async () => {
    const { engine, events } = await recording();
    engine.addUndoEntry('abc', 'Quantize');
    await engine.settled();
    engine.addUndoEntry('abc', 'Change Velocity');
    await engine.settled();
    await wait(10);
    expect(events.filter((e) => e.type === 'edit').map((e) => e.name)).toEqual(['Quantize', 'Change Velocity']);
  });

  it('records an undo when LUNA steps back', async () => {
    const { engine, session, events } = await recording();
    engine.addUndoEntry('abc', 'Split');
    await engine.settled();
    await session.undo();
    await engine.settled();
    await wait(10);
    const undo = events.find((e) => e.type === 'undo');
    expect(undo).toMatchObject({ name: 'Split' });
  });

  it('records the selection as sizes and kinds, once it settles', async () => {
    const { engine, session, events } = await recording();
    const ctx = session.context.path;
    engine.setValue(ctx, 'selection_tracks', ['keys']);
    engine.setValue(ctx, 'last_selected_track', 'keys');
    const playlist = session.tracks.byId('keys').playlistUid.value;
    engine.setValue(ctx, 'selection_notes', [{ playlist_uid: playlist, notes: [[0, 1, 60, 100], [1, 1, 62, 90]] }]);
    await engine.settled();
    await wait(60);
    const last = events.filter((e) => e.type === 'context').at(-1);
    expect(last).toMatchObject({ tracks: 1, kinds: { instrument: 1 }, focusKind: 'instrument', notes: 2 });
  });

  it('records playing and recording', async () => {
    const { engine, events } = await recording();
    engine.setValue('/sessions/abc', 'playing', true);
    await engine.settled();
    await wait(10);
    expect(events.filter((e) => e.type === 'transport').at(-1)).toMatchObject({ playing: true, recording: false });
  });
});

describe('countNotes', () => {
  it('adds notes across playlists and survives junk', () => {
    expect(countNotes([{ notes: [[1], [2]] }, { notes: [[3]] }])).toBe(3);
    expect(countNotes(null)).toBe(0);
    expect(countNotes('null')).toBe(0);
  });
});

describe('Rules', () => {
  const T0 = 1_000_000;
  const at = (s, e) => ({ t: T0 + s * 1000, ...e });

  it('reads quantizing with notes selected as MIDI', () => {
    const events = [
      at(0, { type: 'context', tracks: 1, notes: 12, focusKind: 'instrument' }),
      at(20, { type: 'edit', name: 'Quantize' }),
      at(40, { type: 'edit', name: 'Change Velocity' }),
    ];
    expect(Rules.classify(events, T0 + 60_000).label).toBe('midi');
  });

  it('reads a long stretch on the mixer with plugins as mixing', () => {
    const events = [
      at(0, { type: 'page', page: 'mixer' }),
      at(10, { type: 'plugin_window', action: 'open', pluginId: 'uaudio_qi' }),
      at(30, { type: 'edit', name: 'Volume Change' }),
      at(50, { type: 'edit', name: 'Pan Change' }),
    ];
    expect(Rules.classify(events, T0 + 120_000, { windowMs: 180_000 }).label).toBe('mixing');
  });

  it('reads a full default window untouched on the mixer as idle', () => {
    const events = [at(0, { type: 'page', page: 'mixer' }), at(10, { type: 'edit', name: 'Volume Change' })];
    expect(Rules.DEFAULTS.windowMs).toBe(60_000);
    expect(Rules.classify(events, T0 + 75_000).label).toBe('idle');
  });

  it('reads takes and several playlists selected as comping', () => {
    const events = [
      at(0, { type: 'context', tracks: 1, playlists: 3 }),
      at(15, { type: 'edit', name: 'Promote Take' }),
      at(30, { type: 'edit', name: 'Comp Swipe' }),
    ];
    expect(Rules.classify(events, T0 + 60_000).label).toBe('comping');
  });

  it('reads time spent recording as recording', () => {
    const events = [at(0, { type: 'transport', playing: true, recording: true }), at(90, { type: 'transport', playing: false, recording: false })];
    expect(Rules.classify(events, T0 + 120_000).label).toBe('recording');
  });

  it('says idle when almost nothing happened', () => {
    const g = Rules.classify([at(0, { type: 'heartbeat' })], T0 + 60_000);
    expect(g.label).toBe('idle');
    expect(g.reasons).toEqual([]); // the page iterates reasons
  });

  it('lists edit names no rule recognises, for writing new rules', () => {
    const f = Rules.features([at(0, { type: 'edit', name: 'Frobnicate' })], T0 + 10_000);
    expect(f.unmatchedEdits).toEqual(['Frobnicate']);
  });
});

describe('Recorder undo and redo', () => {
  it('records an edit, its undo and its redo, with no phantom redo', async () => {
    const { engine, session, events } = await recording();
    engine.addUndoEntry('abc', 'Split');
    await engine.settled();
    await session.undo();
    await engine.settled();
    await session.redo();
    await engine.settled();
    await wait(10);
    const seq = events.filter((e) => ['edit', 'undo', 'redo'].includes(e.type)).map((e) => `${e.type}:${e.name}`);
    expect(seq).toEqual(['edit:Split', 'undo:Split', 'redo:Split']);
  });
});

describe('Recorder, bugs found in the live test', () => {
  it('logs one undo per entry when LUNA undoes several steps at once, and one redo each back', async () => {
    const { engine, session, events } = await recording();
    for (const n of ['Create Note', 'Transpose', 'Set Velocity']) {
      engine.addUndoEntry('abc', n);
      await engine.settled();
    }
    await session.undo(3);
    await engine.settled();
    await wait(20);
    await session.redo(3);
    await engine.settled();
    await wait(20);
    const seq = events.filter((e) => ['undo', 'redo'].includes(e.type)).map((e) => `${e.type}:${e.name}`);
    expect(seq).toEqual(['undo:Set Velocity', 'undo:Transpose', 'undo:Create Note', 'redo:Create Note', 'redo:Transpose', 'redo:Set Velocity']);
  });

  it('counts a playlist selected twice as one', async () => {
    const { engine, session, events } = await recording();
    engine.setValue(session.context.path, 'selection_playlists', ['p1', 'p1', 'p2']);
    await engine.settled();
    await wait(60);
    expect(events.filter((e) => e.type === 'context').at(-1)).toMatchObject({ playlists: 2 });
  });
});

describe('Rules, from the live test', () => {
  const T0 = 5_000_000;
  const at = (sec, e) => ({ t: T0 + sec * 1000, ...e });
  it('calls a short recording straight after MIDI work recording', () => {
    const events = [
      at(0, { type: 'context', notes: 8, focusKind: 'instrument' }),
      ...[1, 2, 3, 4, 5, 6].map((i) => at(i, { type: 'edit', name: 'Transpose' })),
      at(10, { type: 'transport', playing: true, recording: true }),
      at(12, { type: 'transport', playing: false, recording: false }),
      at(13, { type: 'edit', name: 'Recording' }),
    ];
    expect(Rules.classify(events, T0 + 20_000, { windowMs: 20_000 }).label).toBe('recording');
  });
  it('knows the undo names LUNA writes for clip edits and takes', () => {
    expect(Rules.kindsOfEdit('Separate')).toContain('editing');
    expect(Rules.kindsOfEdit('Import')).toContain('editing');
    expect(Rules.kindsOfEdit('New Track Version')).toContain('comping');
    expect(Rules.kindsOfEdit('Left Pan Change')).toContain('mixing');
    expect(Rules.kindsOfEdit('Set Legato')).toContain('midi');
  });
});

describe('Recorder, stale selection found in the live page test', () => {
  it('reports a focused uid that is no track or bus as unknown, not bus', async () => {
    const { engine, session, events } = await recording();
    engine.setValue(session.context.path, 'last_selected_track', 'deleted-track-uid');
    await engine.settled();
    await wait(60);
    expect(events.filter((e) => e.type === 'context').at(-1)).toMatchObject({ focusKind: 'unknown' });
  });

  it('ignores selected notes on a playlist that no longer exists', () => {
    const exists = (uid) => uid === 'live';
    expect(countNotes([{ playlist_uid: 'gone', notes: [[1], [2], [3], [4]] }, { playlist_uid: 'live', notes: [[5]] }], exists)).toBe(1);
  });
});

describe('Recorder, renders (bouncing leaves no undo entry)', () => {
  it('logs a bounce starting and finishing', async () => {
    const { engine, luna, session, events } = await recording();
    const track = session.tracks.items[0];
    const { render } = await session.bounce({ channelUids: [track.id], range: { startTick: 0, stopTick: Luna.TICKS_PER_BEAT * 4 } });
    await engine.settled();
    engine.finishRender(render.id, { state: 'completed' });
    await engine.settled();
    await wait(30);
    const r = events.filter((e) => e.type === 'render').map((e) => e.action);
    expect(r[0]).toBe('start');
    expect(r).toContain('done');
  });

  it('reads a bounce in the last 30 s as export, and an old one not', () => {
    const T = 9_000_000;
    const ev = [{ t: T, type: 'edit', name: 'Volume Change' }, { t: T + 1000, type: 'render', action: 'start' }];
    expect(Rules.classify(ev, T + 20_000).label).toBe('export');
    expect(Rules.classify([...ev, { t: T + 50_000, type: 'edit', name: 'Volume Change' }, { t: T + 52_000, type: 'edit', name: 'Left Pan Change' }], T + 60_000).label).toBe('mixing');
  });
});

describe('suggestions', async () => {
  await import('../app/suggest.js');
  const S = globalThis.ScoutSuggest;
  const table = { tasks: {
    setup: [{ id: 'a.prep', name: 'Session Prep', blurb: 'Preps sessions.' }, { id: 'b.rename', name: 'Batch Track Rename' }],
    mixing: [{ id: 'c.mixer', name: 'Console Mixer' }],
  } };
  const feed = (s, from, to, label) => { for (let t = from; t <= to; t += 5000) s.observe(t, label); };

  it('waits for a steady task, then suggests the best fit even if a lesser one is installed', () => {
    const s = S.create({ table });
    feed(s, 0, 30_000, 'setup');
    expect(s.decide(30_000)).toBeNull(); // not a minute yet
    feed(s, 35_000, 70_000, 'setup');
    const pick = s.decide(70_000, { installed: (id) => id === 'b.rename' });
    expect(pick).toMatchObject({ task: 'setup', id: 'a.prep', installed: false });
  });

  it('opens the best fit when it is installed', () => {
    const s = S.create({ table });
    feed(s, 0, 70_000, 'setup');
    const pick = s.decide(70_000, { installed: (id) => id === 'a.prep' });
    expect(pick).toMatchObject({ id: 'a.prep', installed: true });
    expect(S.notice(pick).error_action_data).toMatchObject({ error_path: '/gui/show_add_on', error_params: { id: 'a.prep' } });
  });

  it('offers an install when nothing suitable is installed', () => {
    const s = S.create({ table });
    feed(s, 0, 70_000, 'setup');
    const pick = s.decide(70_000);
    expect(pick).toMatchObject({ id: 'a.prep', installed: false });
    expect(S.notice(pick).error_action_data.error_path).toBe('/gui/install_add_on');
  });

  it('stays quiet when the task changes, after a suggestion, and for idle', () => {
    const s = S.create({ table });
    feed(s, 0, 40_000, 'setup');
    feed(s, 45_000, 70_000, 'mixing');
    expect(s.decide(70_000)).toBeNull(); // mixed minute
    feed(s, 75_000, 140_000, 'mixing');
    const p = s.decide(140_000);
    expect(p?.task).toBe('mixing');
    s.shown(140_000, p);
    feed(s, 145_000, 400_000, 'setup');
    expect(s.decide(400_000)).toBeNull(); // within ten minutes of the last one
    const idle = S.create({ table });
    feed(idle, 0, 70_000, 'idle');
    expect(idle.decide(70_000)).toBeNull();
  });

  it('never suggests what was dismissed, taken up, or is open', () => {
    const s = S.create({ table, memory: { dismissed: ['a.prep'], accepted: [] } });
    feed(s, 0, 70_000, 'setup');
    expect(s.decide(70_000, { open: (id) => id === 'b.rename' })).toBeNull();
    expect(s.decide(70_000)?.id).toBe('b.rename');
  });
});

describe('Suggester against a fake LUNA', async () => {
  await import('../app/suggest.js');
  const S = globalThis.ScoutSuggest;
  function fakeLuna() {
    const notices = [];
    const instances = { 'x.open': [] };
    const stored = {};
    return {
      notices, instances, stored,
      errors: { items: notices, watch: () => ({ ready: Promise.resolve() }) },
      gui: { addOns: { watch: () => ({ ready: Promise.resolve() }), byId: (id) => (id in instances ? { instances: { items: instances[id] } } : undefined) } },
      storage: { context: () => ({ get: async (k) => stored[k], set: async (k, v) => { stored[k] = v; } }) },
      raw: { post: async (path, body) => {
        if (path === '/errors/add_error') notices.push({ code: { value: body.error_code } });
        if (path === '/errors/remove_error') notices.splice(0, notices.length);
      } },
    };
  }
  const table = { tasks: { mixing: [{ id: 'x.open', name: 'Mixer X' }] } };

  it('shows, then marks the suggestion taken up when the Add On opens, and removes the notice', async () => {
    const luna = fakeLuna();
    let now = 0;
    const events = [];
    const sg = new ScoutLogic.Suggester(luna, { table, emit: (e) => events.push(e), now: () => now });
    await sg.start();
    for (; now <= 70_000; now += 5000) await sg.tick('mixing');
    expect(events.map((e) => e.action)).toEqual(['shown']);
    expect(luna.notices).toHaveLength(1);
    luna.instances['x.open'].push({}); // the user pressed Open
    now += 5000;
    await sg.tick('mixing');
    expect(events.at(-1)).toMatchObject({ action: 'accepted', id: 'x.open' });
    expect(luna.notices).toHaveLength(0);
    expect(luna.stored.memory.accepted).toEqual(['x.open']);
  });

  it('expires the notice when the task changes', async () => {
    const luna = fakeLuna();
    let now = 0;
    const events = [];
    const sg = new ScoutLogic.Suggester(luna, { table, emit: (e) => events.push(e), now: () => now });
    await sg.start();
    for (; now <= 70_000; now += 5000) await sg.tick('mixing');
    now += 5000;
    await sg.tick('editing');
    expect(events.at(-1)).toMatchObject({ action: 'expired' });
    expect(luna.notices).toHaveLength(0);
  });

  it('waits for transport to stop and clears the notice when it starts again', async () => {
    const luna = fakeLuna();
    let now = 0;
    const sg = new ScoutLogic.Suggester(luna, { table, emit() {}, now: () => now });
    await sg.start();
    for (; now <= 70000; now += 5000) await sg.tick('mixing', true);
    expect(luna.notices).toHaveLength(0);
    await sg.tick('mixing');
    expect(luna.notices).toHaveLength(1);
    now += 5000;
    await sg.tick('mixing', true);
    expect(luna.notices).toHaveLength(0);
    expect(luna.stored.memory.dismissed).toEqual([]);
  });

  it('keeps dismissed tools out of later sessions', async () => {
    const luna = fakeLuna();
    let now = 0;
    const options = { table, emit() {}, now: () => now };
    const first = new ScoutLogic.Suggester(luna, options);
    await first.start();
    for (; now <= 70000; now += 5000) await first.tick('mixing');
    luna.notices.pop();
    await first.tick('mixing');
    expect(luna.stored.memory.dismissed).toEqual(['x.open']);
    const second = new ScoutLogic.Suggester(luna, options);
    await second.start();
    for (now = 2000000; now <= 2080000; now += 5000) await second.tick('mixing');
    expect(luna.notices).toHaveLength(0);
  });

  it('holds back during host warnings and retries after they clear', async () => {
    const luna = fakeLuna();
    let now = 0;
    const sg = new ScoutLogic.Suggester(luna, { table, emit() {}, now: () => now });
    await sg.start();
    luna.notices.push({ level: { value: 'warning' } });
    for (; now <= 70000; now += 5000) await sg.tick('mixing');
    expect(luna.notices).toHaveLength(1);
    luna.notices.pop();
    await sg.tick('mixing');
    expect(luna.notices[0].code.value).toBe(S.NOTICE_CODE);
  });
});

it('requires continuous observations and restores cooldowns on restart', () => {
  const table = { tasks: { midi: [{ id: 'x' }], mixing: [{ id: 'y' }] } };
  const first = ScoutSuggest.create({ table });
  first.observe(0, 'midi');
  first.observe(120000, 'midi');
  expect(first.decide(120000)).toBeNull();
  first.shown(120000, {task:'midi'});
  const next = ScoutSuggest.create({ table, memory: structuredClone(first.memory) });
  for (let t = 130000; t <= 220000; t += 5000) next.observe(t, 'mixing');
  expect(next.decide(220000)).toBeNull();
  for (let t = 720000; t <= 800000; t += 5000) next.observe(t, 'midi');
  expect(next.decide(800000)).toBeNull();
  for (let t = 805000; t <= 885000; t += 5000) next.observe(t, 'mixing');
  expect(next.decide(885000).id).toBe('y');
});

it('has local picks for every task and only offers LUNA actions', async () => {
  globalThis.ScoutSnapshot = (await import('../catalogue.json')).default;
  await import('../app/catalogue.js');
  for (const label of Rules.LABELS) {
    const picks = ScoutCatalogue.tasks[label];
    expect(picks.length).toBeGreaterThan(0);
    for (const pick of picks) {
      expect(pick.id).toMatch(/^[a-z0-9_.-]+$/i);
      expect(ScoutSuggest.notice(pick).error_action_data.error_params).toEqual({id:pick.id});
    }
  }
});
