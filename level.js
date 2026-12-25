// Volume leveling at import, one song at a time.
//
// Measure: the song is decoded at a low sample rate (a tenth of the memory of normal playback
// quality). Anything longer than 6 minutes is measured from four 45-second samples instead.
// Apply: MP3 and Opus have a volume setting inside the file, so the change is written there. It's
// lossless, the file stays the same length, and playback needs no extra processing.
// Other formats have no such setting; their gain is returned for Sound Check to use.

const TARGET_DB = -14;
const RATE = 16000;
const LONG = 6 * 60, SAMPLES = 4, SAMPLE_SEC = 45;
const MB = 1024 * 1024;

const u32le = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const tag = (b, o, s) => { for (let i = 0; i < s.length; i++) if (b[o + i] !== s.charCodeAt(i)) return false; return true; };

// ---------- MP3

const KBPS1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBPS2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mp3Header(b, p) {
  if (p + 4 > b.length || b[p] !== 0xff || (b[p + 1] & 0xe6) !== 0xe2) return null; // sync + Layer III
  const ver = (b[p + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const br = b[p + 2] >> 4, sr = (b[p + 2] >> 2) & 3;
  if (ver === 1 || br === 0 || br === 15 || sr === 3) return null;
  const v1 = ver === 3;
  const rate = [44100, 48000, 32000][sr] / (v1 ? 1 : ver === 2 ? 2 : 4);
  const size = Math.floor(((v1 ? 144 : 72) * (v1 ? KBPS1 : KBPS2)[br] * 1000) / rate) + ((b[p + 2] >> 1) & 1);
  return { v1, size, crc: !(b[p + 1] & 1), mono: b[p + 3] >> 6 === 3, seconds: (v1 ? 1152 : 576) / rate };
}

function mp3Frames(b) {
  let p = 0;
  while (tag(b, p, 'ID3')) p += 10 + ((b[p + 6] << 21) | (b[p + 7] << 14) | (b[p + 8] << 7) | b[p + 9]) + (b[p + 5] & 0x10 ? 10 : 0);
  const at = [];
  let seconds = 0, synced = false;
  while (p + 4 <= b.length) {
    const h = mp3Header(b, p);
    // After a gap, two headers in a row are needed: audio data can look like one header by chance.
    if (h && (synced ? p + h.size <= b.length : mp3Header(b, p + h.size))) {
      at.push(p); seconds += h.seconds; p += h.size; synced = true;
    } else { p++; synced = false; }
  }
  return { at, seconds };
}

function crc16(b, crc, from, to) {
  for (let i = from; i < to; i++) {
    crc ^= b[i] << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

// Every MP3 frame holds a "global gain" number per channel; one step is 1.5 dB.
function mp3Gain(b, frames, db) {
  const step = 20 * Math.log10(2) / 4;
  let steps = Math.round(db / step);
  const fields = (p, visit) => {
    const h = mp3Header(b, p);
    const side = p + 4 + (h.crc ? 2 : 0);
    const ch = h.mono ? 1 : 2;
    const first = h.v1 ? (h.mono ? 18 : 20) : (h.mono ? 9 : 10);
    const each = h.v1 ? 59 : 63;
    for (let i = 0; i < (h.v1 ? 2 : 1) * ch; i++) visit(side * 8 + first + i * each + 21);
    return { h, side, end: side + (h.v1 ? (h.mono ? 17 : 32) : (h.mono ? 9 : 17)) };
  };
  const read = (bit) => { const i = bit >> 3, s = bit & 7; return (((b[i] << 8) | b[i + 1]) >> (8 - s)) & 0xff; };
  const write = (bit, v) => {
    const i = bit >> 3, s = 8 - (bit & 7);
    const w = (((b[i] << 8) | b[i + 1]) & ~(0xff << s)) | (v << s);
    b[i] = (w >> 8) & 0xff; b[i + 1] = w & 0xff;
  };
  if (steps > 0) { // never past the top of the scale, or the song would change shape
    let max = 0;
    for (const p of frames) fields(p, (bit) => { max = Math.max(max, read(bit)); });
    steps = Math.min(steps, 255 - max);
  }
  if (!steps) return 0;
  for (const p of frames) {
    const { h, side, end } = fields(p, (bit) => { const v = read(bit); if (v) write(bit, Math.max(1, v + steps)); });
    if (h.crc) {
      const c = crc16(b, crc16(b, 0xffff, p + 2, p + 4), side, end);
      b[p + 4] = c >> 8; b[p + 5] = c & 0xff;
    }
  }
  return steps * step;
}

// ---------- Opus

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let r = i << 24; for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1; t[i] = r >>> 0; }
  return t;
})();

const isOpus = (b) => tag(b, 0, 'OggS') && tag(b, 27 + b[26], 'OpusHead');

function oggPages(b) {
  const pages = [];
  let p = 0;
  while (p + 27 <= b.length && tag(b, p, 'OggS')) {
    let end = p + 27 + b[p + 26];
    for (let i = 0; i < b[p + 26]; i++) end += b[p + 27 + i];
    if (end > b.length) break;
    pages.push({ p, end, time: (u32le(b, p + 6) + u32le(b, p + 10) * 2 ** 32) / 48000 });
    p = end;
  }
  return pages;
}

// The Opus header has an "output gain" that players must apply, in 1/256 dB.
function opusGain(b, db) {
  const at = 27 + b[26] + 16;
  const old = ((b[at] | (b[at + 1] << 8)) << 16) >> 16;
  const val = Math.max(-32768, Math.min(32767, Math.round(old + db * 256)));
  b[at] = val & 0xff; b[at + 1] = (val >> 8) & 0xff;
  b.fill(0, 22, 26);
  const { end } = oggPages(b.subarray(0, 27 + 255 + 255 * 255))[0];
  let c = 0;
  for (let i = 0; i < end; i++) c = ((c << 8) ^ CRC[(c >>> 24) ^ b[i]]) >>> 0;
  for (let i = 0; i < 4; i++) b[22 + i] = (c >>> (8 * i)) & 0xff;
  return (val - old) / 256;
}

// ---------- measuring

// Pieces of the file to decode: the whole thing, or samples spread through a long one.
function pieces(b, frames, opus) {
  const starts = (total) => Array.from({ length: SAMPLES }, (_, i) => (total * (i + 0.5)) / SAMPLES - SAMPLE_SEC / 2);
  if (frames) {
    if (frames.seconds <= LONG) return [b];
    const per = frames.at.length / frames.seconds;
    return starts(frames.seconds).map((s) => b.subarray(frames.at[Math.floor(s * per)], frames.at[Math.floor((s + SAMPLE_SEC) * per)]));
  }
  if (opus) {
    const pages = oggPages(b);
    const total = pages.at(-1).time;
    if (total <= LONG) return [b];
    const firstAudio = pages.findIndex((g, i) => i > 1 && g.time > 0 && g.time < 1e9);
    const head = b.subarray(0, pages[firstAudio].p);
    return starts(total).map((s) => {
      const inside = pages.slice(firstAudio).filter((g) => g.time >= s && g.time < s + SAMPLE_SEC);
      return [head, b.subarray(inside[0].p, inside.at(-1).end)];
    });
  }
  // No cheap way to cut these up, so very long ones are left alone.
  const limit = tag(b, 0, 'RIFF') || tag(b, 0, 'FORM') || tag(b, 0, 'fLaC') ? 70 * MB : 14 * MB;
  return b.length <= limit ? [b] : null;
}

async function decode(piece) {
  const buf = await new Blob([piece].flat()).arrayBuffer(); // a copy: decoding consumes it
  const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new AC(1, 1, RATE);
  return new Promise((ok, no) => { ctx.decodeAudioData(buf, ok, no)?.catch?.(no); });
}

// Loudness as the ear hears it (the broadcast standard, ITU-R BS.1770): treble counts for more and
// deep bass for less, so a bass-heavy song isn't mistaken for a loud one.
function earFilters(rate) {
  const shelf = (() => {
    const K = Math.tan((Math.PI * 1681.974450955533) / rate), Q = 0.7071752369554196;
    const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    const a0 = 1 + K / Q + K * K;
    return [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0];
  })();
  const K = Math.tan((Math.PI * 38.13547087602444) / rate), Q = 0.5003270373238773;
  const a0 = 1 + K / Q + K * K;
  return [shelf, [1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0]];
}

async function measure(list) {
  const powers = []; // one value per 0.4 s, both channels together
  let peak = 0;
  const win = Math.round(RATE * 0.4);
  const [f, g] = earFilters(RATE);
  for (const piece of list) {
    const audio = await decode(piece);
    const chans = Math.min(2, audio.numberOfChannels);
    const sums = new Float64Array(Math.floor(audio.length / win));
    for (let c = 0; c < chans; c++) {
      const d = audio.getChannelData(c);
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
      for (let i = 0, w = 0; w < sums.length; w++) {
        let sum = 0;
        for (const end = i + win; i < end; i++) {
          const x = d[i];
          if (x > peak) peak = x; else if (-x > peak) peak = -x;
          const y = f[0] * x + f[1] * x1 + f[2] * x2 - f[3] * y1 - f[4] * y2;
          const z = g[0] * y + g[1] * y1 + g[2] * y2 - g[3] * z1 - g[4] * z2;
          x2 = x1; x1 = x; y2 = y1; y1 = y; z2 = z1; z1 = z;
          sum += z * z;
        }
        sums[w] += (sum / win) * (chans === 1 ? 2 : 1); // mono plays from both sides
      }
    }
    powers.push(...sums);
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const db = (p) => -0.691 + 10 * Math.log10(p);
  const audible = powers.filter((p) => db(p) > -70); // ignore silence
  if (!audible.length) return null;
  const avg = mean(audible);
  return { loudness: db(mean(audible.filter((p) => p > avg * 0.1))), peak }; // ignore quiet passages
}

/**
 * Levels one song. `buf` (ArrayBuffer) is changed in place when the format allows it.
 * opusWorks: whether this phone obeys Opus volume settings (null = not tested yet).
 * Returns { ok, changed, gainDb, opusWorks }; gainDb is what's still left for Sound Check to apply.
 */
export async function levelSong(buf, opusWorks = null) {
  const b = new Uint8Array(buf);
  const opus = isOpus(b);
  let frames = null;
  if (!opus && (tag(b, 0, 'ID3') || mp3Header(b, 0))) {
    frames = mp3Frames(b);
    if (frames.at.length < 10) frames = null;
  }
  const list = pieces(b, frames, opus);
  if (!list) return { ok: false, changed: false, opusWorks };
  const m = await measure(list);
  if (!m) return { ok: true, changed: false, gainDb: 0, opusWorks };

  // Quiet songs come up only as far as their loudest moment allows, so nothing distorts.
  // A sampled song may have louder moments than the samples showed, so it gets a wider margin.
  const margin = list.length > 1 ? 3 : 1;
  const headroom = Math.max(0, -20 * Math.log10(m.peak || 1) - margin);
  const want = Math.max(-12, Math.min(TARGET_DB - m.loudness, 12, headroom));
  if (Math.abs(want) < 0.75) return { ok: true, changed: false, gainDb: 0, opusWorks };
  if (frames) {
    const did = mp3Gain(b, frames.at, want);
    return { ok: true, changed: did !== 0, gainDb: 0, opusWorks };
  }
  if (opus && opusWorks !== false) {
    const did = opusGain(b, want);
    if (opusWorks == null && Math.abs(did) >= 2) {
      const after = await measure(pieces(b, null, true));
      opusWorks = Math.abs(after.loudness - m.loudness - did) < 1;
      if (!opusWorks) { opusGain(b, -did); return { ok: true, changed: false, gainDb: want, opusWorks }; }
    }
    return { ok: true, changed: true, gainDb: 0, opusWorks };
  }
  return { ok: true, changed: false, gainDb: Math.round(want * 10) / 10, opusWorks };
}
