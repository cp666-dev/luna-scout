const editorial = {
  "tasks": {
    "recording": [
      {
        "id": "com.juanbru.recordinglevel",
        "name": "Recording Level",
        "blurb": "Check input levels before your next take."
      },
      {
        "id": "com.fedetrillo.cuemixes",
        "name": "Cue Mixes",
        "blurb": "Give each musician a separate headphone mix."
      }
    ],
    "comping": [
      {
        "id": "com.neilsattin.swipe_comp",
        "name": "Swipe Comping",
        "blurb": "Swipe across takes to build a comp with crossfades."
      }
    ],
    "editing": [
      {
        "id": "com.uaudio.markers",
        "name": "Markers",
        "blurb": "Name and jump between markers as you edit."
      },
      {
        "id": "com.auricleaudio.audio-aligner",
        "name": "Audio Aligner",
        "blurb": "Align tracks from the same performance down to the sample."
      },
      {
        "id": "com.rmcg.quantize",
        "name": "Quantize",
        "blurb": "Match the groove of audio loops and MIDI parts."
      }
    ],
    "midi": [
      {
        "id": "org.ghostmidieditor.luna",
        "name": "Ghost MIDI Editor",
        "blurb": "Edit several tracks together in one piano roll."
      },
      {
        "id": "com.denisb3142.midi-list-editor",
        "name": "MIDI List Editor",
        "blurb": "Inspect notes and controller changes in a list."
      },
      {
        "id": "com.studiomind.luna.drumgrid",
        "name": "StudioMind MIDI Drum Editor",
        "blurb": "Adjust drum hits and velocities in a grid."
      }
    ],
    "mixing": [
      {
        "id": "com.ranrun.mix_snapshots",
        "name": "Mix Snapshots",
        "blurb": "Save your mix settings and compare two versions."
      },
      {
        "id": "com.fedetrillo.compact_mixer",
        "name": "Compact Mixer",
        "blurb": "Fit more channels on screen while you balance the mix."
      },
      {
        "id": "com.hopefulmelody.mixer-remote",
        "name": "Mixer Remote",
        "blurb": "Control faders, pan and mute from a touch screen."
      }
    ],
    "setup": [
      {
        "id": "com.ahlstromaudio.auto_sort",
        "name": "Session Prep",
        "blurb": "Sort imported stems and merge left and right pairs."
      },
      {
        "id": "com.fourdogslong.batch_track_rename",
        "name": "Batch Track Rename",
        "blurb": "Rename several tracks at once and preview the changes."
      },
      {
        "id": "com.track_show_hide",
        "name": "Track Show/Hide",
        "blurb": "Show just the tracks you need with a shortcut."
      }
    ],
    "sound": [
      {
        "id": "com.noirlab.noir_synth_studio",
        "name": "Noir Synth Studio",
        "blurb": "Try cinematic synth textures in this arrangement."
      },
      {
        "id": "com.uaudio.moon_walker",
        "name": "Moon Walker",
        "blurb": "Audition a repeating pattern while you shape a sound."
      }
    ],
    "export": [
      {
        "id": "com.audioplanet.song_bounce",
        "name": "Song Bounce",
        "blurb": "Bounce each song between markers to a separate file."
      },
      {
        "id": "com.audioplanet.version_export",
        "name": "Import/Export",
        "blurb": "Export aligned files for every track version."
      }
    ]
  }
};

// Names and IDs come from the marketplace. Keep short, hand-written copy
// where available, but never retain an unlisted tool.
(function (root) {
  const url = 'https://raw.githubusercontent.com/cp666-dev/luna-scout/main/catalogue.json';
  const day = 86400000;
  const cacheKey = 'scout.catalogue.v1';
  const table = root.ScoutCatalogue = {};

  const contexts = {
    recording: 'recording', comping: 'comping takes', editing: 'editing audio',
    midi: 'working with MIDI', mixing: 'mixing', setup: 'setting up a session',
    sound: 'shaping sounds', export: 'exporting audio'
  };
  function rank(rows) {
    if (!Array.isArray(rows) || !rows.length || rows.length > 10000) throw Error('Invalid catalogue');
    const tasks = {};
    for (const [task, picks] of Object.entries(editorial.tasks)) {
      const list = [];
      for (const {id, name, scores} of rows) {
        if (id === 'com.cp.scout' || typeof id !== 'string' || !/^[a-z0-9_.-]{1,150}$/.test(id)) continue;
        if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[<>@\p{C}]/u.test(name)) continue;
        const index = picks.findIndex(p => p.id === id);
        const score = scores?.[task];
        if (score !== undefined && (!Number.isInteger(score) || score > 12 || score < 0)) continue;
        if (index < 0 && !(score >= 4)) continue;
        const weight = index < 0 ? score : Math.max(score || 0, 11 - index);
        list.push({ id, name, weight, blurb: picks[index]?.blurb || `A tool for ${contexts[task]}.` });
      }
      tasks[task] = list.sort((a,b) => b.weight - a.weight || a.name.localeCompare(b.name));
    }
    return tasks;
  }

  table.rank = rank;
  table.tasks = rank(root.ScoutSnapshot);
  let checked = 0;
  function use(rows) {
    const tasks = rank(rows);
    if (Object.values(tasks).some(list => !list.length)) throw Error('Incomplete catalogue');
    table.tasks = tasks;
  }
  try {
    const saved = JSON.parse(localStorage.getItem(cacheKey));
    if (saved && saved.time <= Date.now()) {
      use(saved.rows);
      checked = saved.time;
    }
  } catch { /* Storage can be disabled in a host web view. */ }

  table.update = async function (allowed) {
    if (!allowed || Date.now() - checked < day) return;
    checked = Date.now();
    try {
      const response = await fetch(url, {
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) return;
      const rows = await response.json();
      use(rows);
      localStorage.setItem(cacheKey, JSON.stringify({time:checked, rows}));
    } catch { /* Keep the last usable ranking when offline. */ }
  };
})(globalThis);
