// One window owns both the setting and the background worker.
(async () => {
  const toggle = document.querySelector('input');
  const status = document.getElementById('status');
  const say = text => { status.textContent = text; };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let luna;
  while (!luna) {
    try { luna = await Luna.connect(); }
    catch {
      say('Waiting for LUNA to reconnect…');
      await wait(3000);
    }
  }
  Luna.bindShortcuts(luna);
  const storage = luna.storage.context('com.cp.scout.suggest');
  const suggestions = new ScoutLogic.Suggester(luna, { table: ScoutCatalogue, emit() {} });
  function updateCatalogue() {
    const host = luna.gui?.addOns?.byId("com.cp.scout");
    const allowed = host?.networkAllowed?.value?.includes("raw.githubusercontent.com");
    if (recorder) void ScoutCatalogue.update(allowed);
  }
  let recorder;
  let events = [];
  let changed = false;

  function receive(event) {
    if (event.type === 'session') {
      events = [{ type: 'page', page: recorder.state.page, t: event.t }];
      changed = true;
    }
    events.push(event);
    if (events.length > 4096) events.shift();
  }

  function classify(now) {
    // Retain the last state preceding the window even during a long take.
    const baseline = new Map();
    const recent = [];
    for (const e of events) {
      if (e.t >= now - 60000) recent.push(e);
      else if (['page', 'context', 'transport'].includes(e.type)) baseline.set(e.type, e);
    }
    events = [...Array.from(baseline.values()).sort((a,b) => a.t - b.t), ...recent];
    return ScoutRules.classify(events, now).label;
  }

  async function tick() {
    if (!recorder) return;
    const session = recorder.session;
    if (changed || !session || luna.status.value !== 'connected') {
      changed = false;
      await suggestions.tick('idle', true);
      return;
    }
    const quiet = recorder.state.playing || recorder.state.recording ||
      luna.renders?.items.some(render => !render.isTerminal);
    await suggestions.tick(classify(Date.now()), quiet);
  }

  async function apply(enabled) {
    if (enabled) {
      recorder = new ScoutLogic.Recorder(luna, { emit: receive });
      await recorder.start();
      updateCatalogue();
    } else {
      recorder?.stop();
      recorder = null;
      events = [];
      await suggestions.tick('idle', true);
    }
    toggle.checked = enabled;
    say(enabled ? 'You can close this window. Scout will keep running in the background.' : 'Scout is off. Activity monitoring has stopped.');
  }

  // Serialize host calls so a slow notice cannot race a pause or a second tick.
  let pending = Promise.resolve();
  function run(operation) {
    pending = pending.then(operation).catch(() => {
      recorder?.stop();
      recorder = null;
      events = [];
      toggle.disabled = true;
      toggle.checked = false;
      say('Scout stopped. Retrying the connection…');
      setTimeout(() => location.reload(), 10000);
    });
  }
  run(async () => {
    await suggestions.start();
    await apply((await storage.get('enabled')) !== false);
    toggle.disabled = false;
    toggle.onchange = () => {
      toggle.disabled = true;
      const enabled = toggle.checked;
      run(async () => {
        await storage.set('enabled', enabled);
        await apply(enabled);
        toggle.disabled = false;
      });
    };
    // Schedule the next tick after completion, never queue a backlog while disconnected.
    function poll() {
      run(async () => {
        await tick();
        setTimeout(poll, 5000);
      });
    }
    poll();
    globalThis.setInterval?.(updateCatalogue, 3600000);
  });
})();
