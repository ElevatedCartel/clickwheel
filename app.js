import { db } from './db.js';
import { readTags } from './tags.js';
import { songNames, artistKey } from './names.js';
import { levelSong } from './level.js';

const APP_VERSION = '15';
const ROWS = 7;
const TICK = (2 * Math.PI) / 28; // wheel angle per scroll step
const HOLD_MS = 450;

const $ = (s) => document.querySelector(s);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const ls = {
  get(k, d) { try { const v = localStorage.getItem('cw.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cw.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text; // always text, never HTML: tags come from files
  return e;
}

function clock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

// Fixed SVG strings (no user data goes in here).
const ICON = {
  chev: '<svg viewBox="0 0 10 16" aria-hidden="true"><path d="M2 1.5l6.5 6.5L2 14.5" fill="none" stroke="currentColor" stroke-width="2.8"/></svg>',
  check: '<svg viewBox="0 0 16 14" aria-hidden="true"><path d="M1.5 7.5l4.5 4.5L14.5 1.5" fill="none" stroke="currentColor" stroke-width="2.8"/></svg>',
  speaker: '<svg viewBox="0 0 24 20" aria-hidden="true"><path d="M1 6.5h4.5L12 1v18l-6.5-5.5H1z" fill="currentColor"/><path d="M15.5 6a5.5 5.5 0 010 8M18.5 3a9.5 9.5 0 010 14" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  grip: '<svg viewBox="0 0 16 12" aria-hidden="true"><path d="M0 1h16M0 6h16M0 11h16" stroke="currentColor" stroke-width="2"/></svg>',
  play: '<svg viewBox="0 0 10 12" aria-hidden="true"><path d="M0 0l10 6-10 6z" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 10 12" aria-hidden="true"><path d="M0 0h3.6v12H0zM6.4 0H10v12H6.4z" fill="currentColor"/></svg>',
  note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 17.5V5l11-2.5v12.5" fill="none" stroke="currentColor" stroke-width="1.6"/><ellipse cx="6.5" cy="17.5" rx="3" ry="2.4" fill="currentColor"/><ellipse cx="17.5" cy="15" rx="3" ry="2.4" fill="currentColor"/></svg>',
};

// ---------------------------------------------------------------- state

const S = {
  tracks: [],
  playlists: [],
  stack: [{ route: { t: 'main' }, sel: 0, top: 0 }],
  held: null,        // row being moved in Reorder
  scrubbing: false,
  showVolume: false,
  letter: null,      // big index letter while fast-scrolling
  queue: [],
  unshuffled: [],
  index: 0,
  playing: false,
  shuffle: ls.get('shuffle', false),
  repeat: ls.get('repeat', 'Off'),
  clicker: ls.get('clicker', true),
  haptics: ls.get('haptics', true),
  theme: ls.get('theme', 'silver'),
  volume: ls.get('volume', 0.8),
  soundCheck: ls.get('soundCheck', false),
  storageText: '…',
};

const pagesEl = $('#pages');
const audio = new Audio();
audio.preload = 'auto';
// Keep the player in the page: iOS ties lock-screen controls more reliably to an attached element.
document.body.append(audio);

// iOS fixes media volume at 1 (hardware buttons only); detect so the wheel scrubs instead.
const volumeSettable = (() => { const a = new Audio(); a.volume = 0.5; return a.volume === 0.5; })();
if (volumeSettable) audio.volume = S.volume;

// ---------------------------------------------------------------- library

const byId = (id) => S.tracks.find((t) => t.id === id);
const plById = (id) => S.playlists.find((p) => p.id === id);
const music = () => S.tracks.filter((t) => t.kind !== 'video');
const videos = () => S.tracks.filter((t) => t.kind === 'video').sort((a, b) => cmp(a.title, b.title));
const songs = () => music().sort((a, b) => cmp(a.title, b.title));
const artists = () => [...new Set(music().map((t) => t.artist))].sort(cmp);
function albums(artist) {
  const m = new Map();
  for (const t of music()) if (!artist || t.artist === artist) m.set(t.artist + '\u0000' + t.album, { title: t.album, artist: t.artist });
  return [...m.values()].sort((a, b) => cmp(a.title, b.title));
}
const albumOrder = (a, b) => (a.album !== b.album ? cmp(a.album, b.album) : (a.trackNo ?? 1e9) - (b.trackNo ?? 1e9) || cmp(a.title, b.title));
const artistTracks = (a) => music().filter((t) => t.artist === a).sort(albumOrder);
const albumTracks = (al) => music().filter((t) => t.album === al.title && t.artist === al.artist).sort(albumOrder);
const plTracks = (p) => p.trackIds.map(byId).filter(Boolean);

const artURLs = new Map();
async function artURL(t) {
  if (!t?.hasArt) return null;
  if (artURLs.has(t.id)) return artURLs.get(t.id);
  const blob = await db.get('art', t.id);
  const url = blob ? URL.createObjectURL(blob) : null;
  artURLs.set(t.id, url);
  return url;
}

const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|alac|mp4|wav|aif|aiff|caf|flac|ogg|oga|opus)$/i;
const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', m4b: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', alac: 'audio/mp4',
  wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', caf: 'audio/x-caf', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg' };

const VIDEO_EXT = /\.(m4v|mov)$/i;
const isVideoFile = (f) => f.type.startsWith('video/') || VIDEO_EXT.test(f.name);

// Songs are saved as raw bytes ({type, buf}), which iOS keeps inside its database file. Blobs
// (used before, and still for videos, which are too big to hold in memory) live as separate files
// that iOS has been known to lose, so every read is checked.
async function storeMedia(id, f) {
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  const type = f.type || MIME[ext] || 'audio/mpeg';
  if (isVideoFile(f)) await db.put('audio', new Blob([f], { type }), id);
  else await db.put('audio', { type, buf: await f.arrayBuffer() }, id);
}

async function readMedia(id) {
  try {
    const v = await db.get('audio', id);
    if (v?.buf) return new Blob([v.buf], { type: v.type });
    if (v instanceof Blob) { await v.slice(0, 1).arrayBuffer(); return v; } // throws if the file is gone
  } catch (err) {
    console.warn('Unreadable media', id, err);
  }
  return null;
}

// The last stretch of audio in an Opus/Ogg file, without the page headers in between: tag editors
// renumber or resize the pages but leave the audio itself alone.
async function oggAudioEnd(blob) {
  const b = new Uint8Array(await blob.slice(-512 * 1024).arrayBuffer());
  const page = (p) => b[p] === 0x4f && b[p + 1] === 0x67 && b[p + 2] === 0x67 && b[p + 3] === 0x53 && b[p + 4] === 0;
  let p = 0;
  while (p < b.length && !page(p)) p++;
  const bodies = [];
  while (p + 27 < b.length && page(p)) {
    const from = p + 27 + b[p + 26];
    let end = from;
    for (let i = p + 27; i < from; i++) end += b[i];
    bodies.push(b.subarray(from, end));
    p = end;
  }
  return new Blob([new Blob(bodies).slice(-128 * 1024)]);
}

// A fingerprint of the audio, from three spots counted back from the end of the file. Renaming a
// file or fixing its tags doesn't change it, so a corrected copy updates the song already here.
async function fingerprint(blob) {
  if ((await blob.slice(0, 4).text()) === 'OggS') blob = await oggAudioEnd(blob);
  const spots = [4096, 512 * 1024, 1024 * 1024].map((back) => {
    const end = Math.max(0, blob.size - back);
    return blob.slice(Math.max(0, end - 32768), end);
  });
  const b = new Uint8Array(await new Blob(spots).arrayBuffer());
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (const x of b) { h1 = Math.imul(h1 ^ x, 2654435761); h2 = Math.imul(h2 ^ x, 1597334677); h1 ^= h1 >>> 15; h2 ^= h2 >>> 13; }
  return (h1 >>> 0).toString(16) + '-' + (h2 >>> 0).toString(16);
}

async function findExisting(f, sig) {
  const hit = S.tracks.find((t) => t.sig === sig);
  if (hit) return hit;
  // Songs from before version 14 have no fingerprint yet.
  const old = S.tracks.filter((t) => !t.sig && t.size === f.size);
  const named = old.find((t) => t.fileName === f.name);
  if (named) return named;
  for (const t of old) {
    const blob = await readMedia(t.id);
    if (blob && (await fingerprint(blob)) === sig) return t;
  }
  return null;
}

// Measures and levels one stored song. If the app ever dies in here, the song itself is already
// saved, and the next launch marks it so it isn't tried again (see crashGuard).
async function levelTrack(t, f) {
  ls.set('leveling', t.id);
  try {
    const buf = await f.arrayBuffer();
    const r = await levelSong(buf, ls.get('opusGain', null));
    if (r.opusWorks != null) ls.set('opusGain', r.opusWorks);
    if (r.changed) {
      const ext = (f.name.split('.').pop() || '').toLowerCase();
      await db.put('audio', { type: f.type || MIME[ext] || 'audio/mpeg', buf }, t.id);
      const u = readyURLs.get(t.id);
      if (u && u !== audio.src) { URL.revokeObjectURL(u); readyURLs.delete(t.id); }
    }
    t.leveled = r.ok;
    if (r.ok) t.gainDb = r.gainDb; else delete t.gainDb;
  } catch (err) {
    console.warn('Could not level', f.name, err);
    t.leveled = false;
  }
  ls.set('leveling', null);
  await db.put('tracks', t);
  return t.leveled;
}

// Goes up when names or tags are read better, so Update Song Info knows which songs to redo.
const INFO_VERSION = 1;

// Settings → Update Song Info: rereads the name, tags and cover of songs already in the library,
// from the copy stored here. One song at a time, and nothing is decoded, so it stays light. Each
// song is saved as it's done: if the app closes partway, running it again carries on from there.
async function updateSongInfo() {
  if (importing) { toast('Still working…'); return; }
  const stuck = ls.get('updatingInfo', null); // the song it was on if the app closed unexpectedly
  const todo = music().filter((t) => t.infoV !== INFO_VERSION);
  if (!todo.length) { toast('Song info is up to date'); return; }
  importing = true;
  let updated = 0, unreadable = 0;
  const known = new Set(music().filter((t) => t.infoV === INFO_VERSION && t.album !== 'Unknown Album').map((t) => artistKey(t.artist)));
  try {
    for (const [i, t] of todo.entries()) {
      if (!byId(t.id)) continue; // deleted meanwhile
      if (t.id === stuck) { t.infoV = INFO_VERSION; await db.put('tracks', t); unreadable++; continue; }
      toast(`Updating ${i + 1} of ${todo.length}…`, 0);
      ls.set('updatingInfo', t.id);
      try {
        const blob = await readMedia(t.id);
        if (!blob) { unreadable++; continue; }
        const tags = await readTags(blob);
        const name = songNames(t.fileName || t.title, tags, known);
        if (tags.album && name.artist) known.add(artistKey(name.artist));
        const info = {
          title: name.title,
          artist: name.artist || 'Unknown Artist',
          album: name.album || t.album || 'Unknown Album',
          trackNo: tags.trackNo ?? t.trackNo ?? null,
        };
        let changed = Object.keys(info).some((k) => t[k] !== info[k]);
        const sig = t.sig ?? await fingerprint(blob);
        if (!byId(t.id)) continue;
        if (tags.art && !t.hasArt) {
          await db.put('art', tags.art, t.id);
          artURLs.delete(t.id);
          info.hasArt = changed = true;
        }
        Object.assign(t, info, { sig, infoV: INFO_VERSION });
        await db.put('tracks', t);
        if (changed) updated++;
      } catch (err) {
        console.warn('Could not update', t.fileName, err);
        unreadable++;
      }
    }
  } finally {
    importing = false;
    ls.set('updatingInfo', null);
  }
  updateSession();
  render();
  toast((updated ? `Updated ${plural(updated, 'song')}` : 'No changes needed') + (unreadable ? `\n${unreadable} couldn’t be read` : ''), 3500);
}

let importing = false;
async function importFiles(fileList) {
  if (importing) { toast('Still importing…'); return; }
  const files = [...fileList].filter((f) => f.type.startsWith('audio/') || isVideoFile(f) || AUDIO_EXT.test(f.name));
  if (!files.length) { toast('No audio or video files selected'); return; }
  importing = true;
  try { await importAll(files); } finally { importing = false; }
}

async function importAll(files) {
  let added = 0, skipped = 0, updated = 0, failed = 0, unleveled = 0;
  const known = new Set(music().filter((t) => t.album !== 'Unknown Album').map((t) => artistKey(t.artist)));
  for (const [i, f] of files.entries()) {
    toast(`Importing ${i + 1} of ${files.length}…`, 0);
    try {
      const video = isVideoFile(f);
      const sig = await fingerprint(f);
      const old = await findExisting(f, sig);
      const tags = video ? {} : await readTags(f);
      const name = video ? { title: f.name.normalize('NFC').replace(/\.[^.]+$/, '') } : songNames(f.name, tags, known);
      if (!video && tags.album && name.artist) known.add(artistKey(name.artist));
      const info = {
        title: name.title,
        artist: name.artist || 'Unknown Artist',
        album: name.album || 'Unknown Album',
        trackNo: tags.trackNo ?? null,
        fileName: f.name,
        size: f.size,
        sig,
        infoV: INFO_VERSION,
      };
      const t = old ?? { id: crypto.randomUUID(), kind: video ? 'video' : 'audio', duration: 0, hasArt: false, addedAt: Date.now() };
      const changed = !old || ['title', 'artist', 'album', 'trackNo'].some((k) => old[k] !== info[k]) || (!!tags.art && !old.hasArt);
      const unreadable = old && !(await readMedia(old.id));
      // Already leveled, or tried and not possible: nothing left to do for the sound.
      const needsLevel = !video && (unreadable || t.leveled == null);
      if (!old || unreadable) {
        await storeMedia(t.id, f);
        readyURLs.delete(t.id);
      }
      if (tags.art) {
        await db.put('art', tags.art, t.id);
        const u = artURLs.get(t.id);
        if (u) URL.revokeObjectURL(u);
        artURLs.delete(t.id);
        info.hasArt = true;
      }
      Object.assign(t, info);
      await db.put('tracks', t);
      if (!old) { S.tracks.push(t); added++; }
      else if (changed || unreadable || needsLevel) updated++;
      else skipped++;
      if (needsLevel && !(await levelTrack(t, f))) unleveled++;
    } catch (err) {
      console.error('Import failed', f.name, err);
      if (err?.name === 'QuotaExceededError') { toast('Out of storage space'); render(); return; }
      failed++;
    }
  }
  updateSession();
  render();
  const msg = [added ? `Imported ${plural(added, 'file')}` : updated ? '' : 'Nothing new imported'];
  if (updated) msg.push(`Updated ${plural(updated, 'file')}`);
  if (skipped) msg.push(`${skipped} already in library`);
  if (unleveled) msg.push(`${unleveled} couldn’t be leveled`);
  if (failed) msg.push(`${failed} failed`);
  toast(msg.filter(Boolean).join('\n'), 3500);
  navigator.storage?.persist?.();
}

async function deleteTrack(id) {
  removeFromQueue(id);
  S.tracks = S.tracks.filter((t) => t.id !== id);
  for (const p of S.playlists) {
    if (p.trackIds.includes(id)) { p.trackIds = p.trackIds.filter((x) => x !== id); savePl(p); }
  }
  const u = artURLs.get(id);
  if (u) URL.revokeObjectURL(u);
  artURLs.delete(id);
  await Promise.all([db.del('tracks', id), db.del('audio', id), db.del('art', id)]);
}

const savePl = (p) => db.put('playlists', p).catch((e) => console.error(e));
const cleanName = (s) => String(s ?? '').trim().slice(0, 80);
function createPl(name, ids = []) {
  const p = { id: crypto.randomUUID(), name: cleanName(name) || 'Untitled Playlist', trackIds: ids, createdAt: Date.now() };
  S.playlists.push(p);
  savePl(p);
  return p;
}
function editPl(id, fn) { const p = plById(id); if (p) { fn(p); savePl(p); } }
const togglePl = (pid, tid) => editPl(pid, (p) => {
  p.trackIds = p.trackIds.includes(tid) ? p.trackIds.filter((x) => x !== tid) : [...p.trackIds, tid];
});
const movePl = (pid, from, to) => editPl(pid, (p) => { const [x] = p.trackIds.splice(from, 1); p.trackIds.splice(to, 0, x); });
function deletePl(id) { S.playlists = S.playlists.filter((p) => p.id !== id); db.del('playlists', id); }

// ---------------------------------------------------------------- player

let loadSeq = 0;
let pendingSeek = null;
const current = () => S.queue[S.index];
const shuffled = (a) => { const r = a.slice(); for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; } return r; };

// Playable URLs for the current song and its neighbors, kept ready ahead of time. Lock-screen
// next/previous (and auto-advance while locked) must switch songs synchronously: iOS can stall
// storage reads in the background and won't start playback after an async gap.
const readyURLs = new Map();   // track id -> object URL
const pendingURLs = new Map(); // track id -> Promise<object URL | null>

function urlFor(t) {
  if (readyURLs.has(t.id)) return Promise.resolve(readyURLs.get(t.id));
  if (!pendingURLs.has(t.id)) {
    pendingURLs.set(t.id, readMedia(t.id).then((blob) => {
      pendingURLs.delete(t.id);
      if (!blob) return null;
      const u = URL.createObjectURL(blob);
      readyURLs.set(t.id, u);
      return u;
    }, () => { pendingURLs.delete(t.id); return null; }));
  }
  return pendingURLs.get(t.id);
}

function neighbors() {
  const q = S.queue, i = S.index, out = [];
  if (!q.length) return out;
  out.push(q[i]);
  if (i + 1 < q.length) out.push(q[i + 1]);
  else if (S.repeat === 'All') out.push(q[0]);
  if (i > 0) out.push(q[i - 1]);
  return out.filter(Boolean);
}

function prefetch() {
  const keep = neighbors();
  const ids = new Set(keep.map((t) => t.id));
  for (const [id, u] of readyURLs) {
    if (!ids.has(id) && u !== audio.src) { URL.revokeObjectURL(u); readyURLs.delete(id); }
  }
  for (const t of keep) urlFor(t);
}

function start(url, play) {
  audio.src = url;
  applyLevel();
  S.playing = play;
  if (play) { levelRun(true); audio.play().catch((e) => { if (e.name === 'NotAllowedError') { S.playing = false; render(); } }); }
  updateSession();
  render();
  saveResume();
  prefetch();
}

function load(play) {
  const t = current();
  if (!t) return;
  const seq = ++loadSeq;
  const ready = readyURLs.get(t.id);
  if (ready) { start(ready, play); return; }
  urlFor(t).then((u) => {
    if (seq !== loadSeq) return;
    if (!u) { toast('Can’t read this song.\nImport it again to repair it.', 3500); return; }
    start(u, play);
  });
}

function playList(list, start) {
  if (!list[start]) return;
  S.unshuffled = list.slice();
  if (S.shuffle) {
    const rest = list.slice();
    const [first] = rest.splice(start, 1);
    S.queue = [first, ...shuffled(rest)];
    S.index = 0;
  } else {
    S.queue = list.slice();
    S.index = start;
  }
  load(true);
}

function shuffleAll() {
  const all = music();
  if (!all.length) { toast('No songs yet'); return false; }
  S.unshuffled = all.slice();
  S.queue = shuffled(all);
  S.index = 0;
  load(true);
  return true;
}

function reshuffle() {
  const now = current();
  if (!now) return;
  if (S.shuffle) {
    const rest = S.queue.filter((_, i) => i !== S.index);
    S.queue = [now, ...shuffled(rest)];
    S.index = 0;
  } else {
    S.queue = S.unshuffled.slice();
    S.index = Math.max(0, S.queue.findIndex((t) => t.id === now.id));
  }
  prefetch();
}

function playNext(t) {
  if (!S.queue.length) { playList([t], 0); return; }
  S.queue.splice(S.index + 1, 0, t);
  S.unshuffled.push(t);
  prefetch();
  saveResume();
}

function playLater(t) {
  if (!S.queue.length) { playList([t], 0); return; }
  S.queue.push(t);
  S.unshuffled.push(t);
  prefetch();
  saveResume();
}

const upNextCount = () => Math.max(0, S.queue.length - S.index - 1);

// Positions are queue indexes after the current song; the same song can appear more than once.
function jumpTo(pos) {
  if (!S.queue[pos]) return;
  S.index = pos;
  load(true);
}

function removeQueueAt(pos) {
  const t = S.queue[pos];
  if (!t || pos === S.index) return;
  S.queue.splice(pos, 1);
  if (pos < S.index) S.index--;
  const u = S.unshuffled.indexOf(t);
  if (u >= 0) S.unshuffled.splice(u, 1);
  prefetch();
  saveResume();
}

function moveQueue(pos, where) {
  const t = S.queue[pos];
  if (!t || pos === S.index) return;
  S.queue.splice(pos, 1);
  if (pos < S.index) S.index--;
  if (where === 'next') S.queue.splice(S.index + 1, 0, t);
  else S.queue.push(t);
  prefetch();
  saveResume();
}

function clearUpNext() {
  const removed = S.queue.splice(S.index + 1);
  S.unshuffled = S.unshuffled.filter((t) => !removed.includes(t) || t === current());
  prefetch();
  saveResume();
}

function resume() {
  if (!current()) return;
  if (!audio.src || audio.src === SILENT_WAV) { load(true); return; }
  levelRun(true);
  audio.play().catch(() => {});
  S.playing = true;
  updateSession();
  render();
}
function pause() {
  audio.pause();
  levelRun(false);
  S.playing = false;
  updateSession();
  render();
  saveResume();
}
const togglePlay = () => { if (current()) (S.playing ? pause : resume)(); };

function next() {
  if (!S.queue.length) return;
  if (S.index + 1 < S.queue.length) S.index++;
  else if (S.repeat === 'All') S.index = 0;
  else { pause(); seek(0); return; } // end of the queue: stop at the top of the last song
  load(S.playing);
}
function prev() {
  if (!S.queue.length) return;
  if (audio.currentTime > 3 || S.index === 0) seek(0);
  else { S.index--; load(S.playing); }
}
function seek(t) {
  const d = audio.duration;
  if (!Number.isFinite(d)) return;
  audio.currentTime = clamp(t, 0, Math.max(0, d - 0.25));
  updatePosition();
  if (top().route.t === 'nowPlaying') updateNP();
}

function removeFromQueue(id) {
  S.unshuffled = S.unshuffled.filter((t) => t.id !== id);
  const i = S.queue.findIndex((t) => t.id === id);
  if (i < 0) return;
  const wasCurrent = i === S.index;
  S.queue.splice(i, 1);
  if (i < S.index) S.index--;
  if (!S.queue.length) {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    S.playing = false;
    S.index = 0;
    updateSession();
  } else if (wasCurrent) {
    S.index = Math.min(S.index, S.queue.length - 1);
    load(S.playing);
  } else prefetch();
  saveResume();
}

audio.addEventListener('ended', () => {
  if (unlocking || audio.src === SILENT_WAV) return;
  finishMeasuring();
  if (S.repeat === 'One') { audio.currentTime = 0; audio.play().catch(() => {}); } else next();
});
audio.addEventListener('play', () => {
  levelRun(true);
  if (!unlocking) { S.playing = true; registerControls(); render(); }
});
audio.addEventListener('pause', () => {
  // Phone calls, Siri, unplugged headphones: the system pauses us.
  if (!unlocking && !audio.ended && audio.src) { S.playing = false; levelRun(false); render(); }
});
audio.addEventListener('loadedmetadata', () => {
  const t = current();
  if (t && !t.duration && Number.isFinite(audio.duration)) { t.duration = audio.duration; db.put('tracks', t); }
  if (pendingSeek != null) { audio.currentTime = pendingSeek; pendingSeek = null; }
  updatePosition();
});
let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  if (top().route.t === 'nowPlaying') updateNP();
  const now = Date.now();
  if (now - lastSave > 5000) { lastSave = now; saveResume(); updatePosition(); }
});

function saveResume() {
  ls.set('resume', S.queue.length ? { ids: S.queue.map((t) => t.id), index: S.index, time: audio.currentTime || 0 } : null);
}
function restoreResume() {
  const r = ls.get('resume', null);
  if (!r?.ids) return;
  const q = r.ids.map(byId).filter(Boolean);
  if (!q.length) return;
  S.queue = q;
  S.unshuffled = q.slice();
  S.index = clamp(r.index | 0, 0, q.length - 1);
  pendingSeek = r.time || 0;
  load(false);
}

// Lock screen / Control Center / headphone buttons.
const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
// iOS shows ±10 s skip buttons instead of track buttons unless the seek actions are explicitly
// cleared, and it can drop handlers when a new source starts, so they're re-registered on every play.
function registerControls() {
  if (!ms) return;
  const on = (a, f) => { try { ms.setActionHandler(a, f); } catch { /* unsupported action */ } };
  on('play', resume);
  on('pause', pause);
  on('nexttrack', next);
  on('previoustrack', prev);
  on('seekto', (e) => seek(e.seekTime));
  on('seekbackward', null);
  on('seekforward', null);
}
registerControls();
async function updateSession() {
  if (!ms) return;
  const t = current();
  ms.playbackState = t ? (S.playing ? 'playing' : 'paused') : 'none';
  if (!t) { ms.metadata = null; return; }
  const art = await artURL(t);
  ms.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album, artwork: art ? [{ src: art, sizes: '512x512' }] : [] });
}
function updatePosition() {
  const d = audio.duration;
  if (!ms?.setPositionState || !Number.isFinite(d) || d <= 0) return;
  try { ms.setPositionState({ duration: d, playbackRate: 1, position: clamp(audio.currentTime, 0, d) }); } catch { /* ignore */ }
}

// iOS only lets a media element play after a tap has played it once. Prime it on the first touch
// so later plays (which wait on IndexedDB) are allowed.
let unlocked = false;
let unlocking = false;
function unlockAudio() {
  if (unlocked || !audio.paused) return;
  unlocked = unlocking = true;
  audio.muted = true;
  if (!audio.getAttribute('src')) audio.src = SILENT_WAV;
  audio.play()
    .then(() => { if (!S.playing) audio.pause(); })
    .catch(() => { unlocked = false; })
    .finally(() => { audio.muted = false; unlocking = false; });
}
const SILENT_WAV = (() => {
  const n = 64, b = new Uint8Array(44 + n * 2), v = new DataView(b.buffer);
  const w = (o, s) => [...s].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  return 'data:audio/wav;base64,' + btoa(String.fromCharCode(...b));
})();

// ---------------------------------------------------------------- video

// In playlists and the queue a video plays like a song: sound only, through the song player, so it
// keeps going with the screen locked. Watching one (from Videos, or Watch Video in its menu) opens it
// inside the screen like a video iPod: wheel scrubs, center or ⏯ plays/pauses, ⏮/⏭ jump 30 s,
// hold center = full screen.
let videoEl = null, videoURL = null;

function playVideo(t) {
  if (S.playing) pause();
  push({ t: 'video', id: t.id });
}

function stopVideo() {
  if (!videoEl) return;
  videoEl.pause();
  videoEl.removeAttribute('src');
  videoEl.load();
  videoEl = null;
  if (videoURL) { URL.revokeObjectURL(videoURL); videoURL = null; }
}

function scanBy(sec) {
  if (top().route.t !== 'video') { seek(audio.currentTime + sec); return; }
  if (!videoEl || !Number.isFinite(videoEl.duration)) return;
  videoEl.currentTime = clamp(videoEl.currentTime + sec, 0, videoEl.duration);
  updateVideoBar();
}

function updateVideoBar() {
  const fill = pagesEl.lastElementChild?.querySelector('.vbar i');
  if (fill && videoEl?.duration) fill.style.width = (videoEl.currentTime / videoEl.duration) * 100 + '%';
}

function renderVideo(page, r) {
  if (page.dataset.kind === 'video') return;
  page.dataset.kind = 'video';
  const v = el('video', 'vid');
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  const bar = el('div', 'vbar');
  bar.append(el('i'));
  page.replaceChildren(v, bar);
  videoEl = v;
  v.addEventListener('timeupdate', updateVideoBar);
  readMedia(r.id).then((blob) => {
    if (videoEl !== v) return;
    if (!blob) { toast('Can’t read this video.\nImport it again to repair it.', 3500); return; }
    videoURL = URL.createObjectURL(blob);
    v.src = videoURL;
    v.play().catch(() => toast('Press ⏯ to play'));
  });
}

// ---------------------------------------------------------------- feedback

let ac = null, clickBuf = null;
function ensureClick() {
  if (ac) { if (ac.state === 'suspended') ac.resume(); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  ac = new AC();
  const n = 240;
  clickBuf = ac.createBuffer(1, n, ac.sampleRate);
  const d = clickBuf.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = Math.sin((2 * Math.PI * 3200 * i) / ac.sampleRate) * Math.exp(-i / 28) * 0.3;
}
function clickSound() {
  if (!S.clicker || !ac || ac.state !== 'running') return;
  const s = ac.createBufferSource();
  s.buffer = clickBuf;
  s.connect(ac.destination);
  s.start();
}
// ---------------------------------------------------------------- sound check (volume leveling)

// Songs are measured while they play: a few times a second the app samples the audio going out,
// and after about 5 seconds it eases the song toward a common loudness. After a minute the value
// is saved, so later plays are leveled from the first second. Nothing is decoded up front: decoding
// whole songs used too much memory and crashed the page on iPhone.
// iOS fixes media volume at 1, so the gain is applied by routing the player through Web Audio,
// with a limiter after it so a boosted song can never clip.
const TARGET_DB = -14;
// Sound Check gets its own audio context, separate from the wheel clicks: on iPhone a routed player
// keeps repeating its last fraction of a second while paused unless the context is suspended too,
// and the click context is woken by every tap.
let lc = null, levelGain = null, analyser = null, sampleBuf = null, meterTimer = null;
let meter = null; // { id, powers: [], peak } for the song being measured
const dbToGain = (db) => Math.pow(10, db / 20);

// Needs a tap (Web Audio can only start from one), so it's called from the input handlers.
function routeThroughGain() {
  if (levelGain || !S.soundCheck) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    lc = new AC();
    const src = lc.createMediaElementSource(audio);
    levelGain = lc.createGain();
    const limiter = lc.createDynamicsCompressor();
    limiter.threshold.value = -1;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.25;
    src.connect(levelGain).connect(limiter).connect(lc.destination);
    analyser = lc.createAnalyser();
    analyser.fftSize = 2048;
    sampleBuf = new Float32Array(analyser.fftSize);
    src.connect(analyser);
    meterTimer = setInterval(sampleLoudness, 250);
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* older Safari */ }
    levelRun(!audio.paused);
    applyLevel();
  } catch (err) {
    console.warn('Sound Check unavailable', err);
  }
}

function setLevel(db, smooth) {
  if (levelGain) levelGain.gain.setTargetAtTime(dbToGain(db), lc.currentTime, smooth);
}

// Run the Sound Check context only while the song is playing.
function levelRun(on) {
  if (!lc) return;
  if (on && lc.state !== 'running') lc.resume().catch(() => {});
  else if (!on && lc.state === 'running') lc.suspend().catch(() => {});
}

function applyLevel() {
  if (!levelGain) return;
  finishMeasuring();
  const t = current();
  setLevel(S.soundCheck && Number.isFinite(t?.gainDb) ? t.gainDb : 0, 0.05);
}

function gainFromPowers(powers, peak) {
  const audible = powers.filter((p) => p > 1e-7); // ignore silence below about -70 dB
  if (!audible.length) return null;
  const mean = audible.reduce((a, b) => a + b, 0) / audible.length;
  const body = audible.filter((p) => p > mean * 0.1); // ignore quiet passages 10 dB under the average
  const loudness = 10 * Math.log10(body.reduce((a, b) => a + b, 0) / body.length);
  const headroom = peak > 0 ? -20 * Math.log10(peak) : 0;
  return Math.round(clamp(TARGET_DB - loudness, -12, Math.min(8, Math.max(0, headroom))) * 10) / 10;
}

function sampleLoudness() {
  const t = current();
  if (!S.soundCheck || !t || t.kind === 'video' || Number.isFinite(t.gainDb) || audio.paused) return;
  if (meter?.id !== t.id) meter = { id: t.id, powers: [], peak: 0 };
  analyser.getFloatTimeDomainData(sampleBuf);
  // The player's own volume (computers only; iPhone keeps it at 1) is applied before this point.
  const vol = audio.volume > 0.01 ? audio.volume : 1;
  let sum = 0;
  for (const v of sampleBuf) { sum += v * v; const a = Math.abs(v) / vol; if (a > meter.peak) meter.peak = a; }
  meter.powers.push(sum / sampleBuf.length / (vol * vol));
  const n = meter.powers.length;
  if (n >= 20 && n % 8 === 0) { // after ~5 s, ease toward the estimate (slowly, so it doesn't pump)
    const g = gainFromPowers(meter.powers, meter.peak);
    if (g != null) setLevel(g, 1.5);
  }
  if (n >= 240) finishMeasuring(); // a minute of audio is plenty
}

function finishMeasuring() {
  const m = meter;
  meter = null;
  if (!m || m.powers.length < 20) return;
  const t = byId(m.id);
  const g = gainFromPowers(m.powers, m.peak);
  if (!t || g == null) return;
  t.gainDb = g;
  db.put('tracks', t).catch(() => {});
  if (top().route.t === 'about') render();
}

function toggleSoundCheck() {
  S.soundCheck = !S.soundCheck;
  ls.set('soundCheck', S.soundCheck);
  if (S.soundCheck) {
    routeThroughGain();
    toast('Sound Check on.\nMP3 and Opus are already leveled;\nthis covers other formats.', 3500);
  }
  applyLevel();
}

// Safari 18+ gives a haptic tap when a switch-style checkbox toggles; it's the only haptic a web app can trigger.
const hapticLabel = $('#haptic');
function haptic() { if (S.haptics) hapticLabel.click(); }
function tick() { haptic(); clickSound(); }

// ---------------------------------------------------------------- navigation

const top = () => S.stack[S.stack.length - 1];

function go(dir, mutate) {
  if (top().route.t === 'video') stopVideo();
  S.held = null;
  S.scrubbing = false;
  S.showVolume = false;
  mutate();
  const old = pagesEl.lastElementChild;
  const page = el('div', 'page');
  page.style.transform = `translateX(${dir * 100}%)`;
  pagesEl.append(page);
  render();
  void page.offsetWidth; // commit the start position before animating
  page.classList.add('anim');
  page.style.transform = 'translateX(0)';
  if (old) {
    old.classList.add('anim');
    old.style.transform = `translateX(${-dir * 100}%)`;
    setTimeout(() => old.remove(), 260);
  }
}
const push = (route, sel = 0) => go(1, () => S.stack.push({ route, sel, top: Math.max(0, sel - ROWS + 1) }));
const pop = () => { if (S.stack.length > 1) go(-1, () => S.stack.pop()); };
const popUntil = (keep) => go(-1, () => { while (S.stack.length > 1 && !keep(top().route)) S.stack.pop(); });

function sel() {
  const n = menuFor(top().route).items.length;
  return Math.min(top().sel, Math.max(0, n - 1));
}
function setSel(i) {
  const l = top();
  l.sel = i;
  if (i < l.top) l.top = i;
  if (i >= l.top + ROWS) l.top = i - ROWS + 1;
}

// ---------------------------------------------------------------- input

let lastTick = 0, streak = 0, letterTimer, volTimer;
const scrubMode = () => S.scrubbing || !volumeSettable;

function rotate(d) {
  const now = performance.now();
  streak = now - lastTick < 70 ? streak + 1 : 0;
  lastTick = now;
  const r = top().route;

  if (r.t === 'video') { scanBy(d * 5); tick(); return; }

  if (r.t === 'nowPlaying') {
    if (!current()) return;
    if (scrubMode()) {
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      seek(audio.currentTime + d * Math.max(1, dur / 120));
    } else {
      S.volume = clamp(S.volume + d * 0.025, 0, 1);
      audio.volume = S.volume;
      ls.set('volume', S.volume);
      S.showVolume = true;
      clearTimeout(volTimer);
      volTimer = setTimeout(() => { S.showVolume = false; render(); }, 1500);
    }
    tick();
    render();
    return;
  }

  const spec = menuFor(r);
  const n = spec.items.length;
  if (!n) return;
  const accel = n > 40 && S.held == null ? (streak > 30 ? 6 : streak > 12 ? 3 : 1) : 1;
  const old = sel();
  const nw = clamp(old + d * accel, 0, n - 1);
  if (nw === old) return;
  if (S.held != null && r.t === 'plReorder') { movePl(r.id, S.held, nw); S.held = nw; }
  setSel(nw);
  tick();
  if (accel > 1 && spec.alpha) {
    S.letter = (spec.items[nw].title[0] || '').toUpperCase();
    clearTimeout(letterTimer);
    letterTimer = setTimeout(() => { S.letter = null; renderOverlays(); }, 600);
  }
  render();
}

function press(b) {
  haptic();
  if (top().route.t === 'video' && b !== 'menu') {
    if (b === 'next' || b === 'previous') scanBy(b === 'next' ? 30 : -30);
    else if (videoEl) (videoEl.paused ? videoEl.play().catch(() => {}) : videoEl.pause());
    return;
  }
  if (b === 'center') select();
  else if (b === 'menu') back();
  else if (b === 'playPause') togglePlay();
  else if (b === 'next') next();
  else if (b === 'previous') prev();
}

function select() {
  const r = top().route;
  if (r.t === 'nowPlaying') {
    if (volumeSettable) { S.scrubbing = !S.scrubbing; S.showVolume = false; render(); }
    // On iPhone the wheel already scrubs, so a plain center click opens the song menu (Repeat etc.).
    else if (current()) push({ t: 'songActions', id: current().id });
    return;
  }
  if (r.t === 'plReorder') {
    if (menuFor(r).items.length) S.held = S.held == null ? sel() : null;
    render();
    return;
  }
  menuFor(r).items[sel()]?.action?.();
  render();
}

function back() {
  if (S.scrubbing) { S.scrubbing = false; render(); return; }
  if (S.held != null) { S.held = null; render(); return; }
  pop();
}

function hold() {
  const r = top().route;
  if (r.t === 'video') { // full screen (iPhone's own player; rotate the phone for landscape)
    if (videoEl?.webkitEnterFullscreen) videoEl.webkitEnterFullscreen();
    else videoEl?.requestFullscreen?.().catch(() => {});
    return;
  }
  if (r.t === 'nowPlaying') {
    const t = current();
    if (t) { haptic(); push({ t: 'songActions', id: t.id }); }
    return;
  }
  const it = menuFor(r).items[sel()];
  if (it?.hold) { haptic(); it.hold(); }
}

function tapRow(i) {
  if (S.held != null) return;
  setSel(i);
  haptic();
  select();
}

// ---- the wheel

const wheel = $('#wheel');
let g = null;

function buttonAt(dx, dy, centerR) {
  if (Math.hypot(dx, dy) < centerR) return 'center';
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI; // 0 = right, 90 = down
  if (deg >= -45 && deg < 45) return 'next';
  if (deg >= 45 && deg < 135) return 'playPause';
  if (deg >= -135 && deg < -45) return 'menu';
  return 'previous';
}
function showPressed(b) { wheel.dataset.pressed = b || ''; }

wheel.addEventListener('pointerdown', (e) => {
  if (g) return;
  e.preventDefault();
  unlockAudio();
  ensureClick();
  routeThroughGain();
  try { wheel.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  const r = wheel.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2, R = r.width / 2;
  const dx = e.clientX - cx, dy = e.clientY - cy;
  if (Math.hypot(dx, dy) > R) return;
  const btn = buttonAt(dx, dy, R * 0.38);
  // Rotation only counts from the ring, never from the center button.
  g = { id: e.pointerId, cx, cy, R, btn, pressed: btn, last: btn === 'center' ? null : Math.atan2(dy, dx), acc: 0, trav: 0, held: false };
  showPressed(btn);
  const mine = g;
  g.timer = setTimeout(() => {
    if (g !== mine || !g.pressed) return;
    g.held = true;
    if (btn === 'next' || btn === 'previous') {
      g.scan = setInterval(() => scanBy(btn === 'next' ? 4 : -4), 180);
    } else if (btn === 'center') hold();
  }, HOLD_MS);
});

wheel.addEventListener('pointermove', (e) => {
  if (!g || e.pointerId !== g.id || g.last == null) return;
  const dx = e.clientX - g.cx, dy = e.clientY - g.cy;
  if (Math.hypot(dx, dy) < g.R * 0.27) return; // too close to the middle to read an angle
  const a = Math.atan2(dy, dx);
  let delta = a - g.last;
  if (delta > Math.PI) delta -= 2 * Math.PI;
  if (delta < -Math.PI) delta += 2 * Math.PI;
  g.last = a;
  g.acc += delta;
  g.trav += Math.abs(delta);
  if (g.trav > TICK * 0.6 && g.pressed && !g.held) {
    g.pressed = null; // it's a scroll, not a press
    clearTimeout(g.timer);
    showPressed(null);
  }
  // Screen y grows downward, so a positive delta is clockwise: move down the list.
  while (g.acc >= TICK) { g.acc -= TICK; rotate(1); }
  while (g.acc <= -TICK) { g.acc += TICK; rotate(-1); }
});

function endGesture(e) {
  if (!g || e.pointerId !== g.id) return;
  clearTimeout(g.timer);
  clearInterval(g.scan);
  const fire = e.type === 'pointerup' && g.pressed && !g.held ? g.pressed : null;
  g = null;
  showPressed(null);
  if (fire) press(fire);
}
wheel.addEventListener('pointerup', endGesture);
wheel.addEventListener('pointercancel', endGesture);
wheel.addEventListener('contextmenu', (e) => e.preventDefault());
// Stop iOS from claiming a held finger for its own long-press gestures, which cancels the press
// (pointercancel) before the hold timer fires. Pointer events still arrive.
wheel.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
wheel.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });

// Desktop conveniences: scroll wheel / trackpad and keyboard.
let wheelAcc = 0;
wheel.addEventListener('wheel', (e) => {
  e.preventDefault();
  ensureClick();
  wheelAcc += e.deltaY;
  while (wheelAcc >= 30) { wheelAcc -= 30; rotate(1); }
  while (wheelAcc <= -30) { wheelAcc += 30; rotate(-1); }
}, { passive: false });

document.addEventListener('keydown', (e) => {
  if (!$('#modal').hidden || e.metaKey || e.ctrlKey || e.altKey) return;
  const map = { ArrowDown: () => rotate(1), j: () => rotate(1), ArrowUp: () => rotate(-1), k: () => rotate(-1),
    Enter: () => press('center'), Escape: () => press('menu'), Backspace: () => press('menu'),
    ' ': () => press('playPause'), ArrowRight: () => press('next'), ArrowLeft: () => press('previous') };
  const f = map[e.key];
  if (!f) return;
  e.preventDefault();
  unlockAudio();
  ensureClick();
  routeThroughGain();
  f();
});

// ---------------------------------------------------------------- menus

const item = (title, action, more = {}) => ({ title, action, acc: 'chev', ...more });

const label = (t) => (t.kind === 'video' ? t.title + ' (Video)' : t.title);

function songRows(list, name = label) {
  const playingId = current()?.id;
  return list.map((t, i) => ({
    title: name(t),
    acc: t.id === playingId ? 'speaker' : null,
    action: () => { playList(list, i); push({ t: 'nowPlaying' }); },
    hold: () => push({ t: 'songActions', id: t.id }),
  }));
}

function cycle(list, v) { return list[(list.indexOf(v) + 1) % list.length]; }

function showNowPlaying() {
  if (S.stack.some((l) => l.route.t === 'nowPlaying')) popUntil((x) => x.t === 'nowPlaying');
  else push({ t: 'nowPlaying' });
}
const upNextItem = () => item('Up Next', () => push({ t: 'upNext' }), { detail: upNextCount() });

function menuFor(r) {
  switch (r.t) {
    case 'main': {
      const items = [
        item('Music', () => push({ t: 'music' })),
        item('Videos', () => push({ t: 'videos' })),
        item('Playlists', () => push({ t: 'playlists' })),
        item('Shuffle Songs', () => { if (shuffleAll()) push({ t: 'nowPlaying' }); }, { acc: null }),
        item('Import Songs', () => $('#picker').click(), { acc: null }),
        item('Import Folder', () => $('#folder-picker').click(), { acc: null }),
        item('Settings', () => push({ t: 'settings' })),
      ];
      if (current()) items.push(item('Now Playing', () => push({ t: 'nowPlaying' })), upNextItem());
      return { title: 'iPod', items };
    }
    case 'music':
      return { title: 'Music', items: [
        item('Playlists', () => push({ t: 'playlists' })),
        item('Artists', () => push({ t: 'artists' })),
        item('Albums', () => push({ t: 'albums' })),
        item('Songs', () => push({ t: 'songs' })),
      ] };
    case 'songs':
      return { title: 'Songs', items: songRows(songs()), alpha: true, empty: 'No songs.\nChoose Import Songs\nfrom the main menu.' };
    case 'artists':
      return { title: 'Artists', items: artists().map((a) => item(a, () => push({ t: 'artist', name: a }))), alpha: true, empty: 'No artists' };
    case 'artist':
      return { title: r.name, items: [
        item('All Songs', () => { const ts = artistTracks(r.name); if (ts.length) { playList(ts, 0); push({ t: 'nowPlaying' }); } }),
        ...albums(r.name).map((al) => item(al.title, () => push({ t: 'album', title: al.title, artist: al.artist }))),
      ] };
    case 'albums':
      return { title: 'Albums', items: albums().map((al) => item(al.title, () => push({ t: 'album', title: al.title, artist: al.artist }))), alpha: true, empty: 'No albums' };
    case 'album':
      return { title: r.title, items: songRows(albumTracks(r)), empty: 'No songs' };

    case 'playlists':
      return { title: 'Playlists', items: [
        item('New Playlist…', () => ask('New Playlist', '', (name) => { const p = createPl(name); push({ t: 'plAdd', id: p.id }); }), { acc: null }),
        ...S.playlists.map((p) => item(p.name, () => push({ t: 'playlist', id: p.id }, p.trackIds.length ? 1 : 0), { detail: p.trackIds.length })),
      ] };
    case 'playlist': {
      const p = plById(r.id);
      if (!p) return { title: 'Playlist', items: [] };
      const empty = !p.trackIds.length;
      return { title: p.name, items: [
        item(empty ? 'Add Songs…' : 'Edit Playlist', () => push({ t: empty ? 'plAdd' : 'plEdit', id: p.id })),
        ...songRows(plTracks(p)),
      ] };
    }
    case 'plEdit': {
      const p = plById(r.id);
      return { title: 'Edit', items: [
        item('Add Songs', () => push({ t: 'plAdd', id: r.id })),
        item('Remove Songs', () => push({ t: 'plRemove', id: r.id })),
        item('Reorder Songs', () => push({ t: 'plReorder', id: r.id })),
        item('Rename', () => ask('Rename Playlist', p?.name, (name) => editPl(r.id, (x) => { x.name = cleanName(name) || x.name; })), { acc: null }),
        item('Delete Playlist', () => push({ t: 'plDelete', id: r.id })),
      ] };
    }
    case 'plAdd': {
      const p = plById(r.id);
      return { title: 'Add Songs', alpha: true, empty: 'No songs to add.\nImport some first.',
        items: S.tracks.slice().sort((a, b) => cmp(a.title, b.title)).map((t) => ({ title: label(t), acc: { check: !!p?.trackIds.includes(t.id) }, action: () => togglePl(r.id, t.id) })) };
    }
    case 'plRemove': {
      const p = plById(r.id);
      return { title: 'Remove Songs', empty: 'Playlist is empty',
        items: (p ? plTracks(p) : []).map((t, i) => ({ title: label(t), acc: { value: 'Remove' },
          action: () => { editPl(r.id, (x) => x.trackIds.splice(i, 1)); toast('Removed'); } })) };
    }
    case 'plReorder': {
      const p = plById(r.id);
      return { title: S.held == null ? 'Reorder' : 'Moving…', empty: 'Playlist is empty',
        items: (p ? plTracks(p) : []).map((t, i) => ({ title: label(t), acc: S.held === i ? 'grip' : null })) };
    }
    case 'plDelete':
      return { title: 'Delete?', items: [
        item('Cancel', pop, { acc: null }),
        item('Delete Playlist', () => { deletePl(r.id); popUntil((x) => x.t === 'playlists'); }, { acc: null }),
      ] };

    case 'songActions': {
      const t = byId(r.id);
      if (!t) return { title: 'Song', items: [] };
      // For the song that's playing, Repeat and Up Next come first so they're reachable from Now Playing.
      const isCurrent = current()?.id === t.id;
      const lead = isCurrent
        ? [item('Repeat', () => { S.repeat = cycle(['Off', 'One', 'All'], S.repeat); ls.set('repeat', S.repeat); prefetch(); }, { acc: { value: S.repeat } }),
          upNextItem()]
        : [item('Play Next', () => { playNext(t); toast('Playing next'); pop(); }, { acc: null }),
          item('Play Later', () => { playLater(t); toast('Added to end of Up Next'); pop(); }, { acc: null })];
      return { title: t.title, items: [
        ...lead,
        item('Add to Playlist', () => push({ t: 'addTo', id: t.id })),
        ...(t.kind === 'video' ? [item('Watch Video', () => playVideo(t))] : [
          item('Go to Album', () => push({ t: 'album', title: t.album, artist: t.artist })),
          item('Go to Artist', () => push({ t: 'artist', name: t.artist }))]),
        item('Delete from Library', () => push({ t: 'songDelete', id: t.id })),
      ] };
    }
    case 'upNext': {
      const items = [];
      for (let i = S.index + 1; i < S.queue.length; i++) {
        const t = S.queue[i];
        items.push({ title: label(t), acc: null,
          action: () => { jumpTo(i); showNowPlaying(); },
          hold: () => push({ t: 'queueItem', pos: i, id: t.id }) });
      }
      if (items.length) items.push(item('Clear Up Next', () => { clearUpNext(); toast('Up Next cleared'); }, { acc: null }));
      return { title: 'Up Next', items, empty: 'Nothing up next' };
    }
    case 'queueItem': {
      const pos = S.queue[r.pos]?.id === r.id && r.pos > S.index ? r.pos : S.queue.findIndex((t, i) => i > S.index && t.id === r.id);
      const t = S.queue[pos];
      if (!t) return { title: 'Up Next', items: [], empty: 'No longer in Up Next' };
      return { title: t.title, items: [
        item('Play Now', () => { jumpTo(pos); showNowPlaying(); }, { acc: null }),
        item('Play Next', () => { moveQueue(pos, 'next'); toast('Playing next'); pop(); }, { acc: null }),
        item('Move to End', () => { moveQueue(pos, 'end'); toast('Moved to end'); pop(); }, { acc: null }),
        item('Remove from Up Next', () => { removeQueueAt(pos); toast('Removed'); pop(); }, { acc: null }),
      ] };
    }
    case 'addTo':
      return { title: 'Add to Playlist', items: [
        item('New Playlist…', () => ask('New Playlist', '', (name) => { const p = createPl(name, [r.id]); toast(`Added to ${p.name}`); render(); }), { acc: null }),
        ...S.playlists.map((p) => ({ title: p.name, acc: { check: p.trackIds.includes(r.id) }, action: () => togglePl(p.id, r.id) })),
      ] };
    case 'songDelete':
      return { title: 'Delete?', items: [
        item('Cancel', pop, { acc: null }),
        item(byId(r.id)?.kind === 'video' ? 'Delete Video' : 'Delete Song', async () => {
          const video = byId(r.id)?.kind === 'video';
          await deleteTrack(r.id);
          toast(video ? 'Video deleted' : 'Song deleted');
          popUntil((x) => x.t !== 'nowPlaying' && !(['songActions', 'songDelete', 'addTo'].includes(x.t) && x.id === r.id));
        }, { acc: null }),
      ] };

    case 'settings':
      return { title: 'Settings', items: [
        item('About', () => { refreshStorage(); push({ t: 'about' }); }),
        item('Shuffle', () => { S.shuffle = !S.shuffle; ls.set('shuffle', S.shuffle); reshuffle(); }, { acc: { value: S.shuffle ? 'Songs' : 'Off' } }),
        item('Repeat', () => { S.repeat = cycle(['Off', 'One', 'All'], S.repeat); ls.set('repeat', S.repeat); prefetch(); }, { acc: { value: S.repeat } }),
        item('Sound Check', toggleSoundCheck, { acc: { value: S.soundCheck ? 'On' : 'Off' } }),
        item('Clicker', () => { S.clicker = !S.clicker; ls.set('clicker', S.clicker); }, { acc: { value: S.clicker ? 'On' : 'Off' } }),
        item('Haptics', () => { S.haptics = !S.haptics; ls.set('haptics', S.haptics); }, { acc: { value: S.haptics ? 'On' : 'Off' } }),
        item('Finish', () => { S.theme = cycle(['white', 'silver', 'black'], S.theme); ls.set('theme', S.theme); applyTheme(); },
          { acc: { value: S.theme[0].toUpperCase() + S.theme.slice(1) } }),
        item('Update Song Info', updateSongInfo, { acc: null }),
        item('Back Up Playlists', backup, { acc: null }),
        item('Restore Playlists', () => $('#restore').click(), { acc: null }),
      ] };
    case 'about': {
      const total = music().reduce((s, t) => s + (t.duration || 0), 0);
      const info = (title, value) => ({ title, acc: { value: String(value) } });
      return { title: 'About', items: [
        info('Songs', music().length),
        info('Videos', videos().length),
        info('Playlists', S.playlists.length),
        info('Total Time', clock(total)),
        info('Storage Used', S.storageText),
        ...(S.soundCheck ? [info('Sound Check', `${music().filter((t) => t.gainDb != null).length} of ${music().length} measured`)] : []),
        ...(ls.get('restarts', 0) ? [info('Unexpected Restarts', ls.get('restarts', 0))] : []),
        info('Version', APP_VERSION),
      ] };
    }
    case 'nowPlaying':
      return { title: 'Now Playing', items: [] };
    case 'videos':
      return { title: 'Videos', alpha: true, empty: 'No videos.\nImport MP4 files\nfrom the main menu.',
        items: videos().map((t) => ({ title: t.title, acc: null, action: () => playVideo(t), hold: () => push({ t: 'songActions', id: t.id }) })) };
    case 'video':
      return { title: byId(r.id)?.title ?? 'Video', items: [] };
  }
  return { title: '', items: [] };
}

async function refreshStorage() {
  try {
    const { usage } = await navigator.storage.estimate();
    S.storageText = usage > 1e9 ? `${(usage / 1e9).toFixed(1)} GB` : `${Math.round(usage / 1e6)} MB`;
  } catch { S.storageText = '—'; }
  render();
}

// ---------------------------------------------------------------- playlist backup

async function backup() {
  if (!S.playlists.length) { toast('No playlists yet'); return; }
  const data = {
    app: 'ClickWheel', version: 1, exported: new Date().toISOString(),
    playlists: S.playlists.map((p) => ({ name: p.name, songs: plTracks(p).map((t) => ({ title: t.title, artist: t.artist, album: t.album })) })),
  };
  const file = new File([JSON.stringify(data, null, 2)], 'clickwheel-playlists.json', { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = el('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function restore(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  if (!Array.isArray(data?.playlists)) { toast('Not a playlist backup'); return; }
  const key = (t, a) => `${t}\u0000${a}`.toLowerCase();
  const index = new Map(S.tracks.map((t) => [key(t.title, t.artist), t.id]));
  let made = 0, missing = 0;
  for (const p of data.playlists) {
    if (typeof p?.name !== 'string' || !Array.isArray(p.songs)) continue;
    const ids = [];
    for (const s of p.songs) {
      const id = index.get(key(String(s?.title), String(s?.artist)));
      if (id) { if (!ids.includes(id)) ids.push(id); } else missing++;
    }
    const existing = S.playlists.find((x) => x.name === p.name);
    if (existing) editPl(existing.id, (x) => { for (const id of ids) if (!x.trackIds.includes(id)) x.trackIds.push(id); });
    else createPl(p.name, ids);
    made++;
  }
  toast(`Restored ${plural(made, 'playlist')}` + (missing ? `\n${missing} songs not in library` : ''));
  render();
}

// ---------------------------------------------------------------- rendering

const stTitle = $('#st-title');
const stPlay = $('#st-play');

function render() {
  const page = pagesEl.lastElementChild;
  if (!page) return;
  const r = top().route;
  const spec = menuFor(r);
  stTitle.textContent = spec.title;
  const playState = current() ? (S.playing ? 'play' : 'pause') : '';
  if (stPlay.dataset.state !== playState) {
    stPlay.dataset.state = playState;
    stPlay.innerHTML = playState ? ICON[playState] : '';
  }
  if (r.t === 'nowPlaying') renderNP(page);
  else if (r.t === 'video') renderVideo(page, r);
  else if (r.t === 'main') renderMain(page, spec);
  else { page.dataset.kind = 'list'; page.replaceChildren(listEl(spec)); }
  renderOverlays();
}

function accEl(acc) {
  if (!acc) return null;
  const a = el('span', 'acc');
  if (typeof acc === 'string') a.innerHTML = ICON[acc];
  else if ('check' in acc) { a.innerHTML = ICON.check; a.classList.toggle('off', !acc.check); }
  else if ('value' in acc) { a.textContent = acc.value; a.classList.add('val'); }
  return a;
}

function listEl(spec) {
  const wrap = el('div', 'listwrap');
  const n = spec.items.length;
  if (!n) { wrap.append(el('div', 'empty', spec.empty || 'No items')); return wrap; }
  const s = sel();
  const start = Math.min(top().top, Math.max(0, n - ROWS));
  const list = el('div', 'list' + (n > ROWS ? ' has-bar' : ''));
  for (let i = start; i < Math.min(n, start + ROWS); i++) {
    const it = spec.items[i];
    const row = el('div', 'row' + (i === s ? ' sel' : '') + (S.held === i ? ' held' : ''));
    row.append(el('span', 't', it.title));
    if (it.detail != null) row.append(el('span', 'd', String(it.detail)));
    const a = accEl(it.acc);
    if (a) row.append(a);
    row.addEventListener('click', () => { unlockAudio(); ensureClick(); routeThroughGain(); tapRow(i); });
    list.append(row);
  }
  wrap.append(list);
  if (n > ROWS) {
    const bar = el('div', 'scrollbar');
    const thumb = el('div', 'thumb');
    const h = Math.max((ROWS / n) * 100, 8);
    thumb.style.height = h + '%';
    thumb.style.top = ((100 - h) * start) / (n - ROWS) + '%';
    bar.append(thumb);
    wrap.append(bar);
  }
  return wrap;
}

function setArt(box, t) {
  const id = t?.hasArt ? t.id : '';
  if (box.dataset.id === id && box.firstChild) return;
  box.dataset.id = id;
  const ph = el('div', 'ph');
  ph.innerHTML = ICON.note;
  box.replaceChildren(ph);
  if (!id) return;
  artURL(t).then((u) => {
    if (!u || box.dataset.id !== id) return;
    const img = el('img');
    img.alt = '';
    img.src = u;
    box.replaceChildren(img);
  });
}

function renderMain(page, spec) {
  if (page.dataset.kind !== 'main') {
    page.dataset.kind = 'main';
    page.replaceChildren(el('div', 'half'), el('div', 'side'));
    page.classList.add('split');
  }
  page.firstChild.replaceChildren(listEl(spec));
  setArt(page.lastChild, current());
}

function renderNP(page) {
  if (page.dataset.kind !== 'np') {
    page.dataset.kind = 'np';
    page.innerHTML = `
      <div class="np">
        <div class="np-count"></div>
        <div class="np-main">
          <div class="np-art"><div class="cover"></div><div class="refl"></div></div>
          <div class="np-text"><div class="np-title"></div><div class="np-artist"></div><div class="np-album"></div></div>
        </div>
        <div class="np-bottom">
          <div class="np-progress">
            <div class="bar"><div class="fill"></div><div class="diamond"></div></div>
            <div class="times"><span class="el"></span><span class="rem"></span></div>
          </div>
          <div class="np-volume"><span class="vi lo"></span><div class="bar"><div class="fill"></div></div><span class="vi hi"></span></div>
        </div>
      </div>`;
    page.querySelector('.vi.lo').innerHTML = ICON.speaker;
    page.querySelector('.vi.hi').innerHTML = ICON.speaker;
  }
  updateNP(page);
}

function updateNP(page = pagesEl.lastElementChild) {
  if (page?.dataset.kind !== 'np') return;
  const t = current();
  const q = (s) => page.querySelector(s);
  q('.np').classList.toggle('empty-np', !t);
  q('.np-count').textContent = t ? `${S.index + 1} of ${S.queue.length}` : 'Nothing playing';
  q('.np-title').textContent = t?.title ?? '';
  q('.np-artist').textContent = t?.artist ?? '';
  q('.np-album').textContent = t?.album ?? '';
  setArt(q('.cover'), t);
  setArt(q('.refl'), t);
  const dur = Number.isFinite(audio.duration) ? audio.duration : t?.duration || 0;
  const pos = audio.currentTime || 0;
  const frac = dur ? clamp(pos / dur, 0, 1) : 0;
  q('.np-progress .fill').style.width = frac * 100 + '%';
  q('.diamond').style.left = frac * 100 + '%';
  q('.np-progress').classList.toggle('scrub', S.scrubbing || (!volumeSettable && !!t));
  q('.el').textContent = clock(pos);
  q('.rem').textContent = '-' + clock(Math.max(0, dur - pos));
  q('.np-volume .fill').style.width = S.volume * 100 + '%';
  q('.np-bottom').classList.toggle('vol', S.showVolume);
}

let toastTimer;
function toast(msg, ms = 1600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function renderOverlays() {
  const l = $('#letter');
  l.hidden = !S.letter;
  l.textContent = S.letter ?? '';
}

// ---------------------------------------------------------------- name prompt

let onName = null;
function ask(title, prefill, cb) {
  $('#modal-title').textContent = title;
  const input = $('#modal-input');
  input.value = prefill ?? '';
  $('#modal').hidden = false;
  input.focus();
  input.select();
  onName = cb;
}
function closeModal() { $('#modal').hidden = true; $('#modal-input').blur(); onName = null; }
$('#modal-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const cb = onName;
  const v = $('#modal-input').value;
  closeModal();
  cb?.(v);
  render();
});
$('#modal-cancel').addEventListener('click', closeModal);

// ---------------------------------------------------------------- file pickers

// Folder import picks a whole folder (and its subfolders); non-audio files are skipped.
for (const id of ['#picker', '#folder-picker']) {
  $(id).addEventListener('change', async (e) => {
    const files = e.target.files;
    if (files?.length) await importFiles(files);
    e.target.value = '';
  });
}
$('#restore').addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (f) await restore(f);
  e.target.value = '';
});

// ---------------------------------------------------------------- layout & theme

function applyTheme() {
  $('#ipod').className = 'theme-' + S.theme;
  const color = { white: '#f4f4f5', silver: '#cfd0d4', black: '#151517' }[S.theme];
  document.querySelector('meta[name="theme-color"]').content = color;
}

function layout() {
  const ip = $('#ipod');
  const cs = getComputedStyle(ip);
  const W = ip.clientWidth;
  const H = ip.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const gap = W * 0.07;
  const wheelD = Math.min(W * 0.78, 400, H * 0.47);
  const bezelPad = W * 0.018;
  const screenW = Math.min(W * 0.86, 520, ((H - wheelD - gap * 2) / 0.75) - bezelPad * 2);
  const screenH = screenW * 0.75;
  const screen = $('#screen');
  screen.style.width = screenW + 'px';
  screen.style.height = screenH + 'px';
  screen.style.setProperty('--u', screenH / 100 + 'px');
  $('#bezel').style.padding = bezelPad + 'px';
  $('#bezel').style.marginTop = gap * 0.6 + 'px';
  wheel.style.width = wheel.style.height = wheelD + 'px';
}
addEventListener('resize', layout);

// ---------------------------------------------------------------- boot

// Crash guard: a flag is set while the app starts and cleared after 8 s or on a normal close.
// If it's still set at the next launch, the last one crashed early; Sound Check is the only
// heavy feature, so it's switched off to let the app open.
// 'alive' is set while the app is on screen and cleared when it goes to the background or closes,
// so it's only still set at launch if the page crashed while you were using it (Safari then reloads
// it, which looks like the whole screen flashing). Those crashes are counted in About, and since
// they've only been reported with Sound Check on, it's switched off.
let leveledLast = null; // the song being leveled when the app last closed, if any
function crashGuard() {
  const crashed = ls.get('launching', false) || ls.get('alive', false);
  leveledLast = ls.get('leveling', null);
  ls.set('leveling', null);
  ls.set('launching', true);
  ls.set('alive', true);
  setTimeout(() => ls.set('launching', false), 8000);
  if (crashed) ls.set('restarts', ls.get('restarts', 0) + 1);
  if (crashed && !leveledLast && S.soundCheck) {
    S.soundCheck = false;
    ls.set('soundCheck', false);
    return true;
  }
  return false;
}

async function boot() {
  const recovered = crashGuard();
  applyTheme();
  layout();
  pagesEl.append(el('div', 'page'));
  try {
    const [tracks, playlists] = await Promise.all([db.all('tracks'), db.all('playlists')]);
    S.tracks = tracks;
    const stuck = leveledLast && byId(leveledLast);
    if (stuck) { stuck.leveled = false; db.put('tracks', stuck).catch(() => {}); }
    S.playlists = playlists.sort((a, b) => a.createdAt - b.createdAt);
    restoreResume();
  } catch (err) {
    console.error(err);
    toast('Storage unavailable.\nPrivate Browsing?', 4000);
  }
  render();
  if (recovered) toast('The app restarted unexpectedly,\nso Sound Check was turned off.', 4000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}
addEventListener('pagehide', () => { saveResume(); ls.set('launching', false); ls.set('alive', false); ls.set('leveling', null); ls.set('updatingInfo', null); });
document.addEventListener('visibilitychange', () => ls.set('alive', document.visibilityState === 'visible'));
boot();
