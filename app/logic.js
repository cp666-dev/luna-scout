// Observe session activity in memory and manage native LUNA notices.
const ScoutLogic = (() => {
  const CONTEXT_DEBOUNCE_MS = 500;

  /**
   * How many notes LUNA's selection holds, across playlists. `exists(playlistUid)`, when
   * given, drops playlists that are gone: LUNA keeps a deleted track's note selection.
   */
  function countNotes(selectionNotes, exists = () => true) {
    if (!Array.isArray(selectionNotes)) return 0;
    return selectionNotes.reduce((n, p) => n + (Array.isArray(p?.notes) && exists(p.playlist_uid) ? p.notes.length : 0), 0);
  }

  /** The edit context, reduced to what the rules use. */
  function contextSnapshot(session) {
    const ctx = session.context;
    // A uid that is neither a track nor a bus is stale (LUNA keeps a deleted track as the
    // focused one): report it as unknown rather than guess.
    const busUids = new Set((session.channelsInOrder ?? []).filter((c) => !session.tracks.byId(c.id)).map((c) => c.id));
    const trackType = (uid) => session.tracks.byId(uid)?.trackType.value ?? (busUids.has(uid) ? 'bus' : 'unknown');
    const playlistExists = (uid) => !session.playlists?.items?.length || !!session.playlists.byId(uid);
    const selected = ctx.selectionTracks.value ?? [];
    const kinds = {};
    for (const uid of selected) {
      const k = trackType(uid);
      kinds[k] = (kinds[k] ?? 0) + 1;
    }
    const start = ctx.selectionStart.value;
    const stop = ctx.selectionStop.value;
    const focused = ctx.lastSelectedTrack.value;
    return {
      tracks: selected.length,
      kinds,
      focusKind: focused ? trackType(focused) : null,
      rangeBeats: start != null && stop != null ? Math.round(((stop - start) / Luna.TICKS_PER_BEAT) * 100) / 100 : null,
      notes: countNotes(ctx.selectionNotes.value, playlistExists),
      playlists: new Set(ctx.selectionPlaylists.value ?? []).size,
      focus: ctx.focus.value ?? null,
    };
  }

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // Observe LUNA state in memory while suggestions are enabled.
  class Recorder {
    constructor(luna, { emit, now = () => Date.now(), contextDebounceMs = CONTEXT_DEBOUNCE_MS } = {}) {
      this.luna = luna;
      this.emitFn = emit;
      this.now = now;
      this.contextDebounceMs = contextDebounceMs;
      this.session = null;
      this.releases = [];
      this.globalReleases = [];
      this.state = { page: null, playing: false, recording: false };
      this.lastContext = null;
      this.lastTransport = null;
      this.knownRowid = -Infinity;
      this.currentRowid = null;
      this.undone = new Set();
      this.openWindows = new Map();
      this.contextTimer = null;
    }

    emit(event) {
      this.emitFn({ t: this.now(), ...event });
    }

    async start() {
      const { luna } = this;
      await luna.sessions.ready();
      this.globalReleases.push(luna.sessions.focused.onChange(() => this.bindSession()));
      this.globalReleases.push(luna.sessions.onChange(() => this.bindSession()));
      await this.watchGui();
      await this.watchRenders();
      await this.bindSession();
    }

    stop() {
      this.unbindSession();
      this.session = null;
      for (const r of this.globalReleases) r?.();
      this.globalReleases = [];
      clearTimeout(this.contextTimer);
    }

    // ---- LUNA's window: page and plugin windows (only inside LUNA, where /gui exists) ----

    async watchGui() {
      const gui = this.luna.gui;
      if (!gui || !(await gui.available().catch(() => false))) return;
      const main = gui.main;
      const watched = main.watch();
      await watched.ready;
      this.globalReleases.push(() => watched.release?.());
      const paintPage = () => {
        const page = main.page.value ?? null;
        if (page === this.state.page) return;
        this.state.page = page;
        this.emit({ type: 'page', page });
      };
      paintPage();
      this.globalReleases.push(main.page.onChange(paintPage));

      await gui.watchPluginWindows();
      const onWindows = () => this.pluginWindowsChanged(gui.pluginWindows.value ?? []);
      onWindows();
      this.globalReleases.push(gui.pluginWindows.onChange(onWindows));
    }

    pluginWindowsChanged(windows) {
      const key = (w) => `${w.sessionUid}/${w.channelUid}/${w.slot}`;
      const now = new Map(windows.map((w) => [key(w), w]));
      for (const [k, w] of now) {
        if (!this.openWindows.has(k)) this.emit({ type: 'plugin_window', action: 'open', ...this.describeWindow(w) });
      }
      for (const [k, info] of this.openWindows) {
        if (!now.has(k)) this.emit({ type: 'plugin_window', action: 'close', ...info });
      }
      const next = new Map();
      for (const [k, w] of now) next.set(k, this.openWindows.get(k) ?? this.describeWindow(w));
      this.openWindows = next;
    }

    describeWindow(w) {
      const session = this.session?.uid === w.sessionUid ? this.session : null;
      const channel = session?.channelsInOrder.find((c) => c.id === w.channelUid);
      return {
        channelKind: channel ? (channel.trackType?.value ?? 'bus') : null,
        slot: w.slot,
      };
    }

    // ---- Renders: bounces and exports leave no undo entry, so watch LUNA's render jobs ----

    async watchRenders() {
      const renders = this.luna.renders;
      if (!renders?.watch) return;
      try {
        const w = renders.watch();
        await w?.ready;
        if (w?.release) this.globalReleases.push(() => w.release());
      } catch {
        return; // a LUNA without /renders
      }
      const seen = new Map();
      const watchers = new Map();
      let disposed = false;
      this.globalReleases.push(() => {
        disposed = true;
        for (const release of watchers.values()) release();
        watchers.clear();
      });
      const describe = (r) => ({ renderType: r.renderType?.value ?? null, offline: r.isOffline?.value ?? null });
      for (const r of renders.items) seen.set(r.id, r.isTerminal ? 'done' : 'running'); // already there: not this visit's work
      const check = () => {
        if (disposed) return;
        const now = new Set();
        for (const r of renders.items) {
          now.add(r.id);
          const was = seen.get(r.id);
          if (was === undefined) {
            seen.set(r.id, 'running');
            this.emit({ type: 'render', action: 'start', ...describe(r) });
            // The collection can report a change before the render's own state has moved:
            // follow the state itself too, so the finish is never missed.
            // Watching the collection brings new renders but not their later state, so watch
            // each render too (seen live on LUNA 3.1.3.4723).
            const rw = r.watch?.();
            const off = r.state?.onChange?.(soon);
            watchers.set(r.id, () => {
              off?.();
              rw?.release?.();
            });
          }
          if (r.isTerminal && seen.get(r.id) !== 'done') {
            seen.set(r.id, 'done');
            watchers.get(r.id)?.();
            watchers.delete(r.id);
            this.emit({ type: 'render', action: 'done', state: r.state?.value ?? null, ...describe(r) });
          }
        }
        for (const [id, was] of seen) {
          if (now.has(id)) continue;
          seen.delete(id);
          watchers.get(id)?.();
          watchers.delete(id);
          if (was !== 'done') {
            this.emit({ type: 'render', action: 'done', state: 'removed' });
          }
        }
      };
      const soon = () => {
        check();
        setTimeout(check, 100);
      };
      this.globalReleases.push(renders.onChange(soon));
      if (renders.onAnyChange) this.globalReleases.push(renders.onAnyChange(soon));
    }

    // ---- The focused session: undo history, edit context, transport ----

    unbindSession() {
      for (const r of this.releases) r?.();
      this.releases = [];
      clearTimeout(this.contextTimer);
    }

    async bindSession() {
      const next = this.luna.sessions.current() ?? null;
      if (next === this.session) return;
      this.unbindSession();
      if (this.session) this.emit({ type: 'session', action: 'close' });
      this.session = next ?? null;
      this.lastContext = null;
      this.lastTransport = null;
      if (!next) return;

      const generation = this.generation = Symbol();
      await next.ready();
      await next.playlists?.load?.().catch(() => {}); // to tell stale note selections apart
      if (this.session !== next || this.generation !== generation) return; // focus moved while loading
      this.emit({ type: 'session', action: 'open' });

      // Undo history: entries already there are the past, not this visit's work.
      await next.undoHistory.load();
      if (this.session !== next || this.generation !== generation) return;
      this.knownRowid = Math.max(-Infinity, ...next.undoHistory.items.map((e) => e.rowid.value ?? -Infinity));
      this.currentRowid = this.currentEntryRowid(next) ?? null;
      this.undone.clear();
      this.releases.push(next.undoHistory.onChange(() => this.undoChanged(next)));
      this.releases.push(next.undoUid.onChange(() => this.undoChanged(next)));

      // Edit context: selection and focus, debounced so a drag is one event.
      const ctx = next.context;
      const onContext = () => {
        clearTimeout(this.contextTimer);
        this.contextTimer = setTimeout(() => this.contextChanged(next), this.contextDebounceMs);
      };
      for (const prop of [ctx.selectionTracks, ctx.selectionStart, ctx.selectionStop, ctx.selectionNotes, ctx.selectionPlaylists, ctx.lastSelectedTrack, ctx.focus]) {
        this.releases.push(prop.onChange(onContext));
      }
      this.contextChanged(next);

      // Transport: playing and recording, not the playhead.
      const t = next.transport;
      const onTransport = () => this.transportChanged(next);
      this.releases.push(t.playing.onChange(onTransport));
      this.releases.push(t.recordEnabled.onChange(onTransport));
      onTransport();
    }

    /** Row id of the current entry: null at the origin, undefined while it is still loading. */
    currentEntryRowid(session) {
      const uid = session.undoUid.value;
      if (uid == null) return null;
      return session.undoHistory.byId(uid)?.rowid.value ?? undefined;
    }

    undoChanged(session) {
      if (session !== this.session) return;
      const fresh = session.undoHistory.items
        .filter((e) => (e.rowid.value ?? -Infinity) > this.knownRowid)
        .sort((a, b) => a.rowid.value - b.rowid.value);
      for (const e of fresh) {
        this.emit({ type: 'edit', name: e.name.value ?? '' });
        this.knownRowid = e.rowid.value;
        // A new entry is the current one, whenever LUNA's pointer catches up.
        this.currentRowid = e.rowid.value;
        this.undone.clear();
      }
      if (fresh.length) return;

      const current = this.currentEntryRowid(session);
      // LUNA moves its pointer before the entry it points at has loaded: wait for that.
      if (current === undefined || current === this.currentRowid) return;
      const rowidOf = (e) => e.rowid.value ?? -Infinity;
      const prev = this.currentRowid ?? -Infinity;
      const now = current ?? -Infinity;
      if (now < prev) {
        // Stepped back, perhaps several entries at once: each entry between is undone,
        // newest first, as LUNA's Edit menu would undo them one by one.
        const undone = session.undoHistory.items
          .filter((e) => rowidOf(e) > now && rowidOf(e) <= prev && rowidOf(e) > -Infinity && e.name.value !== 'origin')
          .sort((a, b) => rowidOf(b) - rowidOf(a));
        for (const e of undone) {
          this.undone.add(rowidOf(e));
          this.emit({ type: 'undo', name: e.name.value ?? '' });
        }
      } else {
        // Stepped forward over entries that were undone: each is redone, oldest first.
        const redone = session.undoHistory.items
          .filter((e) => rowidOf(e) > prev && rowidOf(e) <= now && this.undone.has(rowidOf(e)))
          .sort((a, b) => rowidOf(a) - rowidOf(b));
        for (const e of redone) {
          this.undone.delete(rowidOf(e));
          this.emit({ type: 'redo', name: e.name.value ?? '' });
        }
      }
      this.currentRowid = current;
    }

    contextChanged(session) {
      if (session !== this.session) return;
      const snap = contextSnapshot(session);
      if (same(snap, this.lastContext)) return;
      this.lastContext = snap;
      this.emit({ type: 'context', ...snap });
    }

    transportChanged(session) {
      if (session !== this.session) return;
      const playing = session.transport.playing.value === true;
      const recording = playing && session.transport.recordEnabled.value === true;
      const snap = { playing, recording };
      if (same(snap, this.lastTransport)) return;
      this.lastTransport = snap;
      this.state.playing = playing;
      this.state.recording = recording;
      this.emit({ type: 'transport', ...snap });
    }
  }

  /**
   * Shows ScoutSuggest's picks as LUNA notices and follows what happens to them: taken up (the
   * Add On opens), dismissed (the notice goes without Scout removing it), or expired (the task
   * changed, or SHOW_MS passed). Taken-up and dismissed Add Ons are kept in LUNA's storage, so
   * they are never suggested again. Emits { type: 'suggestion', action, id, task }.
   */
  class Suggester {
    constructor(luna, { table, emit, now = () => Date.now(), showMs = 3 * 60 * 1000 }) {
      this.luna = luna;
      this.table = table;
      this.emitFn = emit;
      this.now = now;
      this.showMs = showMs;
      this.active = null;
      this.retryAt = 0;
      this.store = luna.storage?.context?.('com.cp.scout.suggest') ?? null;
      this.engine = null;
    }

    emit(e) {
      this.emitFn({ t: this.now(), type: 'suggestion', ...e });
    }

    async start() {
      const saved = await this.store?.get('memory');
      const memory = {
        dismissed: Array.isArray(saved?.dismissed) ? saved.dismissed : [],
        accepted: Array.isArray(saved?.accepted) ? saved.accepted : [],
        lastShownAt: saved?.lastShownAt,
        taskShownAt: saved?.taskShownAt ?? {},
      };
      this.engine = globalThis.ScoutSuggest.create({ table: this.table, memory });
      await this.luna.errors?.watch?.().ready;
      await this.luna.gui?.addOns?.watch?.().ready;
      if (this.ourNotices().length) await this.clear();
    }

    addOn(id) {
      return this.luna.gui?.addOns?.byId(id);
    }

    ourNotices() {
      return (this.luna.errors?.items ?? []).filter((n) => n.code?.value === globalThis.ScoutSuggest.NOTICE_CODE);
    }

    async clear() {
      await this.luna.raw.post('/errors/remove_error', { error_code: globalThis.ScoutSuggest.NOTICE_CODE }).catch(() => {});
    }

    async remember(kind, id) {
      const m = this.engine.memory;
      if (!m[kind].includes(id)) m[kind].push(id);
      await this.store?.set('memory', m).catch(() => {});
    }

    /** Call with Scout's latest guess. */
    async tick(label, quiet = false) {
      if (!this.engine) return;
      const t = this.now();
      this.engine.observe(t, label);
      const a = this.active;
      if (a) {
        if ((this.addOn(a.id)?.instances?.items?.length ?? 0) > 0) {
          await this.remember('accepted', a.id);
          await this.clear();
          this.active = null;
          return this.emit({ action: 'accepted', id: a.id, task: a.task });
        }
        if (t - a.at > 3000 && !this.ourNotices().length) {
          await this.remember('dismissed', a.id);
          this.active = null;
          return this.emit({ action: 'dismissed', id: a.id, task: a.task });
        }
        if (quiet || t - a.at > this.showMs || label !== a.task) {
          await this.clear();
          this.active = null;
          return this.emit({ action: 'expired', id: a.id, task: a.task });
        }
        return;
      }
      if (quiet || this.luna.errors?.items?.some(n => n.level?.value !== 'info') || t < this.retryAt) return;
      const s = this.engine.decide(t, {
        installed: (id) => !!this.addOn(id),
        open: (id) => (this.addOn(id)?.instances?.items?.length ?? 0) > 0,
      });
      if (!s) return;
      try {
        await this.luna.raw.post('/errors/add_error', globalThis.ScoutSuggest.notice(s));
      } catch (e) {
        this.retryAt = t + 60000;
        return this.emit({ action: 'failed', id: s.id, task: s.task, error: String(e?.message ?? e) });
      }
      this.engine.shown(t, s);
      this.active = { id: s.id, task: s.task, at: t };
      await this.store?.set('memory', this.engine.memory).catch(() => {});
      this.emit({ action: 'shown', id: s.id, task: s.task, installed: s.installed });
    }
  }

  return { Recorder, Suggester, contextSnapshot, countNotes };
})();

globalThis.ScoutLogic = ScoutLogic;
