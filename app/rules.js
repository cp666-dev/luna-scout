// Score activity in a rolling minute using edit names and LUNA state.

(function (root) {
  // setup: building or organising the session (tracks, names, markers, folders, tempo, key).
  // sound: sound design and selection, shaping instruments and effects outside a mix.
  // export: bouncing, exporting and printing stems, seen from LUNA's render jobs.
  const LABELS = ['recording', 'comping', 'editing', 'midi', 'mixing', 'setup', 'sound', 'export'];

  // Words in an undo entry's name that point at a kind of work. Matched case-insensitively.
  // Names seen from LUNA 3.1.3.4723: New Track, Volume
  // Change, Mute Change, Left Pan Change, Set Track Name, Set Inserts, Import, Separate,
  // Set Fade, Move Clips, New Track Version, Create Note, Transpose, Set Velocity, Set Legato,
  // Input Assignment, Recording.
  const EDIT_PATTERNS = {
    recording: /record|punch/i,
    comping: /comp\b|comping|promote|playlist|lane|swipe|track version/i,
    midi: /note|velocit|quantiz|transpos|midi|humaniz|legato|staccato|set duration|reverse time|chord|controller|program change/i,
    mixing: /volume|gain|pan|mute|solo|send|output|plugin|insert|bypass|effect|automation|fader|bus|preset|level|controls change/i,
    editing: /split|separate|import|trim|move|cut|paste|duplicate|crossfade|fade|delete|nudge|slip|clip|heal|consolidate|stretch|warp/i,
    setup: /new track|track name|marker|key signature|time signature|tempo|folder|delete tracks/i,
    sound: /(?!)/, // never by name alone: see pluginish below
    export: /bounce|export|freeze/i,
  };

  // Plugin edits read the same whether a producer is shaping a synth or an engineer is EQing
  // a vocal: inserts, bypasses and parameter changes ("Attack Change"). They are routed by
  // context in features(): sound design on an instrument away from the mixer, else mixing.
  const PLUGINISH = /set inserts|bypass|power change|controls change|^(?!.*(volume|pan|mute|solo|send|gain|level|input assignment|velocity|duration|pitch|automation)).* change$/i;
  const CORE = /volume|pan|mute|solo|send|fader|level|automation|clip gain|output/i;

  // 60 s: chosen on the scripted tuning batch (45 to 180 s tried), confirmed on the held-out
  // batch. Longer windows lag behind a change of task.
  const DEFAULTS = { windowMs: 60 * 1000, minActivity: 2 };

  /** Which kinds an undo entry name matches by name alone, in LABELS order. */
  function kindsOfEdit(name) {
    if (/folder/i.test(name || '')) return ['setup']; // "Move To Folder" is organising, not editing
    if (PLUGINISH.test(name || '') && !CORE.test(name || '')) return ['plugin'];
    return LABELS.filter((k) => EDIT_PATTERNS[k].test(name || ''));
  }

  /**
   * Features of the events in [now - windowMs, now]. `events` is the whole log (or its tail),
   * oldest first; state events before the window set the state the window starts in.
   */
  function features(events, now, windowMs = DEFAULTS.windowMs) {
    const from = now - windowMs;
    const f = {
      edits: 0,
      undos: 0,
      editKinds: { recording: 0, comping: 0, midi: 0, mixing: 0, editing: 0, setup: 0, sound: 0, export: 0 },
      // The same, weighted by how recent each edit is (half-life a third of the window), so
      // what someone does now outweighs what they did a few minutes ago.
      editWeights: { recording: 0, comping: 0, midi: 0, mixing: 0, editing: 0, setup: 0, sound: 0, export: 0 },
      renders: 0,
      renderWeight: 0,
      sinceRenderMs: Infinity,
      pluginOpenWeight: 0,
      soundOpenWeight: 0,
      unmatchedEdits: [],
      pluginOpens: 0,
      mixerMs: 0,
      playingMs: 0,
      recordingMs: 0,
      notesSelectedMs: 0,
      instrumentFocusMs: 0,
      playlistsSelectedMax: 0,
      contextChanges: 0,
      // Time actually observed: less than the window just after Scout starts.
      activeMs: Math.max(1000, Math.min(windowMs, now - (events[0]?.t ?? from))),
    };

    // State carried across events: the latest value of each, timed from `from`.
    let page = null;
    let playing = false;
    let recording = false;
    let notes = 0;
    let focusKind = null;
    let pluginKind = null; // the channel kind of the last plugin window opened
    let at = from;
    const soundContext = () => page !== 'mixer' && (pluginKind === 'instrument' || ((focusKind === 'instrument' || focusKind === 'midi_matrix') && notes === 0));
    let lastRecordingAt = -Infinity;
    const halfLife = windowMs / 3;
    const recency = (t) => Math.pow(0.5, Math.max(0, now - t) / halfLife);
    const advance = (t) => {
      const dt = Math.max(0, Math.min(t, now) - Math.max(at, from));
      if (dt > 0) {
        if (page === 'mixer') f.mixerMs += dt;
        if (playing) f.playingMs += dt;
        if (recording) {
          f.recordingMs += dt;
          lastRecordingAt = Math.max(lastRecordingAt, Math.min(t, now));
        }
        if (notes > 0) f.notesSelectedMs += dt;
        if (focusKind === 'instrument' || focusKind === 'midi_matrix') f.instrumentFocusMs += dt;
      }
      at = Math.max(at, t);
    };

    for (const e of events) {
      if (e.t > now) break;
      const inWindow = e.t >= from;
      if (inWindow) advance(e.t);
      switch (e.type) {
        case 'page':
          page = e.page;
          break;
        case 'transport':
          playing = !!e.playing;
          recording = !!e.recording;
          break;
        case 'context':
          notes = e.notes || 0;
          focusKind = e.focusKind || null;
          if (inWindow) {
            f.contextChanges++;
            f.playlistsSelectedMax = Math.max(f.playlistsSelectedMax, e.playlists || 0);
          }
          break;
        case 'edit':
        case 'redo':
          if (inWindow) {
            f.edits++;
            const kinds = kindsOfEdit(e.name).map((k) => (k === 'plugin' ? (soundContext() ? 'sound' : 'mixing') : k));
            for (const k of kinds) {
              f.editKinds[k]++;
              f.editWeights[k] += recency(e.t);
            }
            if (!kinds.length) f.unmatchedEdits.push(e.name);
          }
          break;
        case 'undo':
          if (inWindow) f.undos++;
          break;
        case 'render':
          if (e.action === 'start') {
            if (inWindow) {
              f.renders++;
              f.renderWeight += recency(e.t);
            }
            f.sinceRenderMs = Math.min(f.sinceRenderMs, now - e.t);
          }
          break;
        case 'plugin_window':
          if (e.action === 'open') pluginKind = e.channelKind ?? null;
          if (inWindow && e.action === 'open') {
            f.pluginOpens++;
            if (soundContext()) f.soundOpenWeight += recency(e.t);
            else f.pluginOpenWeight += recency(e.t);
          }
          break;
        case 'session':
          if (e.action === 'close') {
            page = null;
            playing = recording = false;
            notes = 0;
          }
          break;
      }
    }
    advance(now);
    f.sinceRecordingMs = now - lastRecordingAt;
    f.pageNow = page; // the page LUNA shows at `now`, seen directly
    return f;
  }

  /** Score each label from features; higher is more likely. Reasons explain the score. */
  function score(f) {
    const share = (ms) => ms / f.activeMs; // 0..1 of the window
    const s = { recording: 0, comping: 0, editing: 0, midi: 0, mixing: 0, setup: 0, sound: 0, export: 0 };
    const why = { recording: [], comping: [], editing: [], midi: [], mixing: [], setup: [], sound: [], export: [] };
    const add = (label, points, reason) => {
      if (points <= 0) return;
      s[label] += points;
      why[label].push(reason);
    };

    add('recording', share(f.recordingMs) * 10, `recording ${pct(share(f.recordingMs))} of the time`);
    add('recording', f.editWeights.recording * 1, `${f.editKinds.recording} record edits`);

    add('comping', f.editWeights.comping * 2, `${f.editKinds.comping} comp or take edits`);
    // Take lanes left selected say little on their own: count them only with take activity.
    add('comping', f.playlistsSelectedMax > 1 && f.editWeights.comping > 0 ? 2 : 0, `${f.playlistsSelectedMax} playlists selected at once`);

    add('editing', f.editWeights.editing * 1.5, `${f.editKinds.editing} clip edits`);

    add('midi', f.editWeights.midi * 2, `${f.editKinds.midi} MIDI edits`);
    add('midi', share(f.notesSelectedMs) * 4, `notes selected ${pct(share(f.notesSelectedMs))} of the time`);
    // An instrument track merely selected (renaming it, bouncing it) is not MIDI work: count
    // the focus only alongside notes or MIDI edits.
    const midiEvidence = f.editWeights.midi > 0 || f.notesSelectedMs > 0;
    add('midi', midiEvidence ? share(f.instrumentFocusMs) * 1.5 : 0, `instrument track focused ${pct(share(f.instrumentFocusMs))} of the time`);

    add('mixing', f.editWeights.mixing * 1.5, `${f.editKinds.mixing} mix edits`);
    add('mixing', share(f.mixerMs) * 4, `mixer open ${pct(share(f.mixerMs))} of the time`);
    add('mixing', f.pageNow === 'mixer' ? 2 : 0, 'on the mixer page now');
    add('mixing', f.pluginOpenWeight * 1.5, `${f.pluginOpens} plugin windows opened`);

    add('setup', f.editWeights.setup * 1.5, `${f.editKinds.setup} setup edits`);

    add('sound', f.editWeights.sound * 1.5, `${f.editKinds.sound} plugin edits on instruments`);
    add('sound', f.soundOpenWeight * 1.5, 'instrument plugin windows opened');

    add('export', f.renderWeight * 3, `${f.renders} bounces or exports`);
    add('export', f.editWeights.export * 1.5, `${f.editKinds.export} export edits`);

    return { scores: s, reasons: why };
  }

  /**
   * Best guess for the window ending at `now`: { label, confidence, scores, reasons, features }.
   * `label` is 'idle' when there is too little activity to judge.
   */
  function classify(events, now, options = {}) {
    const { windowMs, minActivity } = { ...DEFAULTS, ...options };
    const f = features(events, now, windowMs);
    const { scores, reasons } = score(f);
    const activity = f.edits + f.undos + f.pluginOpens + f.contextChanges + f.renders * 2 + (f.recordingMs > 0 ? 2 : 0) + (f.mixerMs > 0 ? 1 : 0);
    const ranked = LABELS.slice().sort((a, b) => scores[b] - scores[a]);
    const top = ranked[0];
    const total = LABELS.reduce((sum, l) => sum + scores[l], 0);
    // Recording is seen directly, not inferred: recording in the last 20 s wins outright.
    // Older recording time only adds to the score, so the next task can take over.
    if (f.recordingMs >= 1000 && f.sinceRecordingMs <= 20_000) {
      return { label: 'recording', confidence: 1, scores, reasons: reasons.recording, features: f };
    }
    // A bounce or export is also seen directly: one started in the last 30 s wins.
    if (f.sinceRenderMs <= 30_000) {
      return { label: 'export', confidence: 1, scores, reasons: reasons.export, features: f };
    }
    if (activity < minActivity || scores[top] === 0) {
      return { label: 'idle', confidence: 0, scores, reasons: [], features: f };
    }
    return { label: top, confidence: total ? scores[top] / total : 0, scores, reasons: reasons[top], features: f };
  }

  function pct(x) {
    return `${Math.round(x * 100)}%`;
  }

  root.ScoutRules = { LABELS, EDIT_PATTERNS, DEFAULTS, kindsOfEdit, features, score, classify };
})(globalThis);
