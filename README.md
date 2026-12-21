# Scout - Add On Recommender

Scout suggests an Add On when you’ve been working on the same task for a minute. For example, after a stretch of mixing, it might suggest Mix Snapshots so you can compare two balances. The suggestion appears as a native LUNA notice. Choose **Open** for an installed tool or **Install** to review the installation in LUNA.

## Install

1. [Download Scout.lunaaddon](https://github.com/cp666-dev/luna-scout/releases/latest/download/Scout.lunaaddon) and double-click it. Use LUNA 3.1.3 or later.
2. Open **Add Ons → Scout - Add On Recommender** if LUNA hasn’t opened it for you. Suggestions start enabled.
3. Close Scout’s window. It keeps running while LUNA stays open. If you quit LUNA with Scout closed, open Scout again next time. LUNA controls which windows it restores.

![Scout’s settings window](app/screenshot.png)

Turn off **Suggest Add Ons** to stop monitoring. The setting survives restarts. To remove Scout, uninstall it in LUNA’s Add Ons settings.

## When a suggestion appears

Scout looks for sustained recording, comping, editing, MIDI work, mixing, session setup, sound design or exporting. It waits through playback, recording and active renders. Brief tasks may finish without a suggestion.

- At most one suggestion every 10 minutes, and one per task every 30 minutes.
- Open tools and tools you previously accepted or dismissed are skipped.
- A notice expires when you change tasks, become idle, start playback or reach three minutes.
- Scout checks the [marketplace index](https://github.com/uaudio-labs/marketplace) for every published package. It scores readable listings by category, title and description. Only relevant matches enter the [rankings](catalogue.json). Unavailable packages are skipped. Availability depends on LUNA’s marketplace. Scout never installs anything on its own.

## Privacy

Scout processes recent undo actions, selection sizes and types, page changes, plug-in window activity, transport state and render events in memory. It does not capture audio, write activity logs or send session data off your computer. Only your on/off setting, cooldown times and accepted or dismissed Add On IDs are saved in LUNA preferences under `com.cp.scout.suggest`. LUNA handles marketplace requests when you choose to install a tool.

## Catalogue updates

Scout ships with a complete offline snapshot of the readable listings. A daily GitHub Actions job checks the public marketplace. The feed contains only Add On IDs, titles and task scores. Scout uses short editorial descriptions for selected tools and gives those picks a ranking boost while they remain listed.

Allow **raw.githubusercontent.com** in LUNA to check for a new snapshot once a day while Scout is on. This requests a public JSON file from GitHub, which receives ordinary connection information such as your IP address. The latest usable feed is cached locally. Decline access to stay offline.

## Development

Use Node.js 22.12 or newer and the LUNA Builder SDK (built with 3.1.3.101). The default SDK location is `~/Library/Application Support/LUNA Builder SDK`. Set `LUNA_SDK` to an absolute SDK directory to override it.

```sh
npm ci
npm test
npm run build
```

Run `node refresh.js` to regenerate the snapshot from marketplace releases. The build stages only runtime files and the SDK browser bundle with its notices. Open `dist/Scout.lunaaddon` in LUNA. The tests use the SDK mock engine and simulated notices. For a manual check, change track names repeatedly for over a minute with playback stopped, then switch to another task. Check that the notice clears and that disabling Scout stops further suggestions.

The native notice action uses LUNA’s low-level notice service, tested during development on macOS with LUNA 3.1.3.4723. Host changes may affect it. Scout is an independent Add On.
