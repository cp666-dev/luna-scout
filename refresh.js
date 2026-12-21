// Fetch public release manifests only. Never execute marketplace code.
import { inflateRawSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
// ---------------------------------------------------------------------------------------
// A zip reader over a byte source: read(start, length) -> Buffer.

function remoteSource(url) {
  let size = null;
  let whole = null;
  const cache = new Map();
  return {
    url,
    async size() {
      if (size != null) return size;
      const res = await fetchRetry(url, { headers: { Range: 'bytes=0-0' } });
      if (res.status === 206) {
        size = Number(res.headers.get('content-range')?.split('/')[1]);
        await res.arrayBuffer();
      } else {
        whole = Buffer.from(await res.arrayBuffer());
        size = whole.length;
      }
      return size;
    },
    async read(start, length) {
      if (whole) return whole.subarray(start, start + length);
      const key = `${start}:${length}`;
      if (cache.has(key)) return cache.get(key);
      const res = await fetchRetry(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } });
      let buf = Buffer.from(await res.arrayBuffer());
      if (res.status === 200) {
        // The server ignored the range: keep the whole file and serve from it.
        whole = buf;
        buf = whole.subarray(start, start + length);
      }
      cache.set(key, buf);
      return buf;
    },
  };
}

async function fetchRetry(url, opts, tries = 3) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { ...opts, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      if (res.status >= 500 && i < tries - 1) throw new Error(`HTTP ${res.status}`);
      if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status} for ${url}`);
      return res;
    } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
}

/** The zip's central directory: [{ name, method, compSize, size, offset }]. */
async function listZip(src) {
  const size = await src.size();
  const tailLen = Math.min(size, 65_557);
  const tail = await src.read(size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip (no end of central directory)');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
    // Zip64: its locator sits just before the end record.
    const loc = eocd - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error('zip64 without locator');
    const z64Offset = Number(tail.readBigUInt64LE(loc + 8));
    const z64 = await src.read(z64Offset, 56);
    count = Number(z64.readBigUInt64LE(32));
    cdSize = Number(z64.readBigUInt64LE(40));
    cdOffset = Number(z64.readBigUInt64LE(48));
  }
  if (cdSize > 16777216) throw new Error("Oversized directory");
  const cd = await src.read(cdOffset, cdSize);
  const entries = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const method = cd.readUInt16LE(p + 10);
    let compSize = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let offset = cd.readUInt32LE(p + 42);
    const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    // Zip64 sizes and offset live in the extra field when the 32-bit ones are maxed.
    let x = p + 46 + nameLen;
    const xEnd = x + extraLen;
    while (x + 4 <= xEnd) {
      const id = cd.readUInt16LE(x);
      const len = cd.readUInt16LE(x + 2);
      if (id === 0x0001) {
        let q = x + 4;
        if (size === 0xffffffff) (size = Number(cd.readBigUInt64LE(q))), (q += 8);
        if (compSize === 0xffffffff) (compSize = Number(cd.readBigUInt64LE(q))), (q += 8);
        if (offset === 0xffffffff) offset = Number(cd.readBigUInt64LE(q));
      }
      x += 4 + len;
    }
    entries.push({ name, method, compSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readEntry(src, entry) {
  const head = await src.read(entry.offset, 30);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`bad local header for ${entry.name}`);
  const dataStart = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  const data = await src.read(dataStart, entry.compSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflateRawSync(data, {maxOutputLength: 1048576});
  throw new Error(`unsupported compression ${entry.method} for ${entry.name}`);
}

// ---------------------------------------------------------------------------------------
// Manifests: a single Add On, or the add_ons shape with top-level defaults.

const INHERITED = ['manufacturer', 'description', 'categories', 'requires_plugins', 'min_luna_version', 'network', 'engines'];

function addOnsOf(manifest) {
  if (Array.isArray(manifest?.add_ons)) {
    return manifest.add_ons.map((a) => {
      const merged = { ...a };
      for (const k of INHERITED) if (merged[k] === undefined && manifest[k] !== undefined) merged[k] = manifest[k];
      return merged;
    });
  }
  return [manifest];
}

export const TASKS = {
  recording: { label: 'Recording', categories: ['Recording'], words: ['record', 'take', 'punch', 'count-in', 'count in', 'click', 'metronome', 'input', 'monitor', 'cue', 'talkback', 'tracking'] },
  comping: { label: 'Comping', categories: ['Recording', 'Editing'], words: ['comp', 'take', 'playlist', 'swipe', 'lane', 'best take'] },
  editing: { label: 'Editing', categories: ['Editing'], words: ['edit', 'slice', 'chop', 'fade', 'clip', 'split', 'trim', 'timing', 'align', 'stretch', 'warp', 'nudge', 'arrange', 'marker', 'section'] },
  midi: { label: 'MIDI', categories: ['MIDI', 'Create'], words: ['midi', 'chord', 'arpegg', 'quantiz', 'humaniz', 'note', 'piano', 'drum', 'pattern', 'sequenc', 'melody', 'groove', 'scale'] },
  mixing: { label: 'Mixing', categories: ['Mixing & Mastering'], words: ['mix', 'eq', 'compress', 'level', 'meter', 'reference', 'loudness', 'gain', 'fader', 'balance', 'master', 'pan', 'stereo', 'channel strip', 'console'] },
  setup: { label: 'Setup', categories: ['Session Management', 'Workflow'], words: ['template', 'organi', 'rename', 'name', 'color', 'colour', 'session', 'folder', 'track', 'tempo', 'setup', 'prep'] },
  sound: { label: 'Sound design', categories: ['Create'], words: ['sound', 'synth', 'preset', 'sample', 'instrument', 'texture', 'design', 'patch', 'tone'] },
  export: { label: 'Bouncing', categories: ['Import & Export'], words: ['export', 'bounce', 'stem', 'render', 'deliver', 'batch', 'master', 'wav', 'mp3'] },
};
const NOT_FOR = { recording: /midi|fader|mixer/i, comping: /midi|fader|mixer|drum/i, editing: /midi|fader|mixer/i };

export function scoreAddOn(a, task) {
  const t = TASKS[task];
  const name = (a.name ?? '').toLowerCase();
  const desc = (a.description ?? '').toLowerCase();
  let score = 0;
  const terms = (name + ' ' + desc).split(/[^a-z0-9]+/);
  if (task === 'comping' && !terms.some(w => /^(comp|comping|comps|playlists?|swipe|lanes?)$/.test(w))) return 0;
  const matches = text => {
    const words = text.split(/[^a-z0-9]+/);
    return t.words.filter(w => w.includes(' ') ? text.includes(w) :
      words.some(word => word === w || (w.length >= 4 && word.startsWith(w))));
  };
  const inName = matches(name);
  const inDesc = matches(desc);
  if (!inName.length && !inDesc.length) return 0;
  const cats = a.categories.filter(c => t.categories.includes(c));
  if (cats.length) score += cats.includes(t.categories[0]) ? 4 : 3;
  return score + Math.min(inName.length, 2) * 2 + Math.min(inDesc.length, 4);
}
async function scanPackage(entry, file) {
  const [, owner, repo] = entry.github.match(/github\.com\/([^/]+)\/([^/#?]+)/) ?? [];
  const url = `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(entry.tag)}/${encodeURIComponent(file.name)}`;
  const src = remoteSource(url);
  const files = await listZip(src);
  const manifests = files
    .filter((f) => /(^|\/)manifest\.json$/i.test(f.name) && !/__MACOSX/.test(f.name))
    .sort((a, b) => a.name.split('/').length - b.name.split('/').length);
  if (!manifests.length) throw new Error('no manifest.json');
  const manifestEntry = manifests[0];
  if (manifestEntry.compSize > 1048576) throw new Error("Oversized manifest");
  const manifest = JSON.parse((await readEntry(src, manifestEntry)).toString('utf8').replace(/^﻿/, ''));
  return addOnsOf(manifest).map(item => {
    const id = String(item.id || '').toLowerCase();
    const name = String(item.title || item.name || '').replaceAll('->', '→').trim();
    if (!/^[a-z0-9_.-]{1,150}$/.test(id) || !name || /[<>@\p{C}]/u.test(name) || name.length > 100) {
      throw new Error('Invalid listing');
    }
    const description = [].concat(item.description || []).join('');
    const categories = Array.isArray(item.categories) ? item.categories : [];
    const scores = {};
    for (const task of Object.keys(TASKS)) {
      if (NOT_FOR[task]?.test(name)) continue;
      const score = scoreAddOn({name, description, categories}, task);
      if (score >= 4) scores[task] = score;
    }
    return { id, name, scores };
  });
}

const index = await (await fetchRetry('https://raw.githubusercontent.com/uaudio-labs/marketplace/main/manifest.json')).json();
const jobs = index.add_ons.flatMap(entry => entry.files.map(file => ({entry,file})));
const catalogue = new Map();
let failures = 0;
async function worker() {
  while (jobs.length) {
    const {entry,file} = jobs.pop();
    try {
      for (const item of await scanPackage(entry,file)) {
        if (item.id !== 'com.cp.scout') catalogue.set(item.id, item);
      }
    } catch {
      failures++;
      console.warn('Skipped unavailable package', file.name);
    }
  }
}
await Promise.all(Array.from({length: 5}, worker));
if (failures > 5 || catalogue.size < 100) throw new Error('Incomplete scan, retaining previous catalogue');
const rows = [...catalogue.values()].sort((a,b) => a.id.localeCompare(b.id));
writeFileSync('catalogue.json', JSON.stringify(rows, null, 2) + '\n');
console.log(rows.length, 'tools checked,', rows.filter(r => Object.keys(r.scores).length).length, 'with matches');
