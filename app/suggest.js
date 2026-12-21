// Scout suggestions: when to suggest an Add On, and which one.
//
// Pure: no SDK and no DOM, so tests drive it with a fake clock. main.js feeds it Scout's guess
// every few seconds and posts what it returns as a LUNA notice, whose button opens or installs
// the Add On (tested in LUNA 3.1.3.4723).
//
// The rules, kept deliberately quiet:
// - Only once a task has been steady: the same guess, not idle, for STEADY_MS.
// - At most one suggestion every COOLDOWN_MS, and one per task every TASK_COOLDOWN_MS.
// - Never an Add On that was dismissed or already taken up, or that is open now.
// - The best fit for the task, installed or not: Open when installed, Install (LUNA asks
//   first) when not.

(function (root) {
  const STEADY_MS = 60 * 1000;
  const COOLDOWN_MS = 10 * 60 * 1000;
  const TASK_COOLDOWN_MS = 30 * 60 * 1000;
  const NOTICE_CODE = 'error_code.scout_suggestion';

  function create({ table, memory = { dismissed: [], accepted: [] } } = {}) {
    let since, last, current;
    const taskShownAt = memory.taskShownAt ??= {};

    function observe(t, label) {
      // A sleeping computer or an interrupted connection breaks the streak.
      if (current !== label || t - last > 15000 || t < last) since = t;
      current = label;
      last = t;
    }

    function steadyTask(t) {
      return table?.tasks?.[current] && t - since >= STEADY_MS && t - last <= 15000 ? current : null;
    }

    /**
     * What to suggest at `t`, or null. `installed(id)` and `open(id)` say whether an Add On is
     * installed and showing now.
     */
    function decide(t, { installed = () => false, open = () => false } = {}) {
      if (t - (memory.lastShownAt ?? -Infinity) < COOLDOWN_MS) return null;
      const task = steadyTask(t);
      if (!task || t - (taskShownAt[task] ?? -Infinity) < TASK_COOLDOWN_MS) return null;
      const blocked = new Set([...(memory.dismissed ?? []), ...(memory.accepted ?? [])]);
      const candidates = table.tasks[task].filter((c) => !blocked.has(c.id) && !open(c.id));
      if (!candidates.length) return null;
      const pick = candidates[0]; // best fit first, installed or not
      return { task, ...pick, installed: installed(pick.id) };
    }

    /** Note that a suggestion was shown, so the cooldowns start. */
    function shown(t, suggestion) {
      memory.lastShownAt = t;
      taskShownAt[suggestion.task] = t;
    }

    return { observe, steadyTask, decide, shown, memory };
  }

  /** The LUNA notice for a suggestion: an info notice whose button opens or installs it. */
  function notice(s) {
    return {
      error_level: 'info',
      error_code: NOTICE_CODE,
      error_title: `Scout · ${s.name}`,
      error_payload: s.blurb || s.name,
      error_action_data: s.installed
        ? { error_path: '/gui/show_add_on', error_btn_title: `Open ${s.name}`, error_params: { id: s.id } }
        : { error_path: '/gui/install_add_on', error_btn_title: `Install ${s.name}`, error_params: { id: s.id } },
    };
  }

  root.ScoutSuggest = { create, notice, NOTICE_CODE, STEADY_MS, COOLDOWN_MS, TASK_COOLDOWN_MS };
})(globalThis);
