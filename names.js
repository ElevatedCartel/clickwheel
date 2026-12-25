// Works out a song's real title and artist from its file name and its tags.
// The file name wins, because that's the part people fix by hand. Tags fill in what it doesn't say.
// Downloaded files often carry the name of the channel that uploaded them as the "artist":
// "Tyla - Water (Official Music Video) - TylaVEVO.mp3" should come out as Water by Tyla.

// Stand-ins that downloaders use for characters that aren't allowed in file names.
const SWAPS = { '：': ':', '＂': '"', '｜': '|', '？': '?', '＊': '*', '／': '/', '⧸': '/', '＜': '<', '＞': '>' };
const tidy = (s) => String(s ?? '').normalize('NFC').replace(/[：＂｜？＊／⧸＜＞]/g, (c) => SWAPS[c]).replace(/\s+/g, ' ').trim();
// For comparing only: ignores case, accents, punctuation and spacing.
const key = (s) => tidy(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const same = (a, b) => !!key(a) && key(a) === key(b);

const NOISE = /\s*[([{]\s*(?:(?:the\s+)?official(?:\s+(?:music|lyrics?|hd|4k))*(?:\s+(?:video|audio|visuali[sz]er|clip))?|(?:music|lyrics?)\s+video|lyrics?|with lyrics|audio(?: only)?|visuali[sz]er|(?:hd|hq|4k|uhd)(?:\s+(?:audio|video))?|high quality|explicit|\d{3,4}p[^)\]}]*|\d{2,3}\s?kbps)\s*[)\]}]/gi;
const VERSION = /^(?:(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+\d{4})?|live\b.*|acoustic(?: version)?|instrumental|radio edit|extended(?: mix| version)?|original mix|demo|bonus track|single version|mono|stereo|.*\b(?:remix|mix|edit|version))$/i;
const TRACK_NO = /^\d{1,3}(?:\s*[._)]\s*|\s*-\s+|\s+)(?=\D)/;
const GENERIC = /^(?:(?:track|audio|aud|song|untitled|unknown|file|download|recording|voice|videoplayback)[\s_-]*)?[\d\s._-]*$/i;
const CHANNEL = /(?:\blyrics?\b|\blyrical\b|\bmusic (?:channel|world|hub|library)\b|\b(?:uploads?|uploader|channel|playlists?|archives?|videos)\b|lyrics$)/i;

function cleanTitle(s) {
  const t = tidy(s).replace(NOISE, '').replace(/\s*[|]\s*(?:official.*|lyrics?.*|audio)$/i, '')
    .replace(/\s+(?:official\s+)?(?:lyrics?|music)\s+video(?:\s+[\d.]+)?$/i, '').trim();
  return t || tidy(s);
}

// "TheFugeesVEVO" -> "The Fugees", "Erykah Badu - Topic" -> "Erykah Badu"
function cleanArtist(s) {
  let a = tidy(s).replace(/\s+-\s+Topic$/i, '');
  if (/VEVO$|\p{Ll}TV$/u.test(a)) {
    a = a.replace(/\s*(?:VEVO|TV)$/, '');
    if (!/\s/.test(a)) a = a.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
  }
  return a.replace(/\s*[([]?\bofficial(?:\s+(?:channel|music|audio|artist))?[)\]]?$/i, '').trim();
}

function baseName(fileName) {
  let s = tidy(fileName);
  while (/\.(?:mp3|m4a|m4b|aac|alac|mp4|wav|aiff?|caf|flac|og[ga]|opus|webm)$/i.test(s)) s = s.replace(/\.[^.]+$/, '');
  if (!/\s/.test(s)) s = s.replace(/_/g, ' ');
  s = s.replace(/^(?:y2mate|ytmp3|yt5s|yt1s|savefrom|snapsave|ssyoutube|x2download|tomp3)[\w.]*\s*[-_]\s*/i, '');
  s = s.replace(/-[\w-]{11}-\d{2,3}k(?:bps)?-\d{9,}$/i, '');                    // Y2Mate ending
  s = s.replace(/\s*\[(?=[\w-]{11}\])[\w-]*\]$/, '');                            // yt-dlp video id
  s = s.replace(/\s*\(\d{3,4}p[^)]*\)$/i, '').replace(/\s+-\s+Topic$/i, '');
  return s.trim();
}

const split = (s) => s.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);

/** known: Set of artist keys already in the library (see artistKey). */
export function songNames(fileName, tags = {}, known = new Set()) {
  const isKnown = (s) => known.has(key(s));
  const tagArtist = tidy(tags.artist);
  const channel = cleanArtist(tagArtist);
  const album = tidy(tags.album) || undefined;
  const isTagArtist = (p) => same(p, tagArtist) || same(cleanArtist(p), channel);

  let base = baseName(fileName);
  // "1999 - Prince" and "99 Luftballons" are not track numbers unless the tags say so.
  const lead = base.match(TRACK_NO);
  if (lead) {
    const rest = base.slice(lead[0].length);
    const n = parseInt(base, 10);
    if (/^0/.test(base) || n === tags.trackNo || (tags.title && same(rest, tags.title)) || /^\d{1,2}(?:[.)]\s|\s*-\s+.+\s-\s)/.test(base)) base = rest;
  }

  let parts = split(base);
  const nameSaysNothing = !parts.length || (parts.length === 1 && GENERIC.test(parts[0]) && tags.title);
  if (nameSaysNothing) parts = split(tidy(tags.title));
  if (!parts.length) parts = [base || tidy(fileName)];

  // Title-and-channel names: the last part repeats the artist tag, so take it off first.
  let endedWithTag = false;
  if (parts.length > 1 && tagArtist && isTagArtist(parts.at(-1)) && !(parts.length === 2 && isTagArtist(parts[0]))) {
    parts = parts.slice(0, -1);
    endedWithTag = true;
  }
  // A file name with only the title: the title tag may still say "Artist - Title".
  if (parts.length === 1) {
    const fromTag = split(tidy(tags.title));
    if (fromTag.length > 1 && !VERSION.test(cleanTitle(fromTag[1])) && same(cleanTitle(fromTag.slice(1).join(' - ')), cleanTitle(parts[0]))) parts = fromTag;
  }
  // "Artist: Title", for known artists or a short name on a file whose tags name no album.
  if (parts.length === 1) {
    const m = parts[0].match(/^([^:]+):\s+(.+)$/);
    if (m && (isKnown(m[1]) || same(m[1], channel) || (!album && tagArtist && m[1].split(' ').length <= 3))) parts = [m[1], m[2]];
  }

  let title, artist;
  const versionOnly = parts.length === 2 && tagArtist && VERSION.test(cleanTitle(parts[1])) && !isTagArtist(parts[0]) && !isKnown(parts[0]);
  if (parts.length > 1 && !versionOnly) {
    let rest = parts.slice(1);
    artist = parts[0];
    if (album && same(artist, album) && channel && !same(album, channel)) artist = channel;  // "Album - Title"
    else if (!endedWithTag && rest.length === 1 && isKnown(rest[0]) && !isKnown(artist) && !isTagArtist(artist)) {
      [artist, rest] = [rest[0], [artist]];                                                   // "Title - Artist"
    }
    if (rest.length > 1 && album && same(rest[0], album)) rest = rest.slice(1);               // "Artist - Album - Title"
    if (rest.length > 1 && /^\d{1,3}$/.test(rest[0])) rest = rest.slice(1);
    title = rest.join(' - ');
    // The tag may list every artist ("Charif Megarbane, Ali"); keep it when it starts with this one.
    if (album && key(channel).startsWith(key(artist)) && key(artist)) artist = channel;
    artist = cleanArtist(artist);
  } else {
    title = parts.join(' - ');
    artist = CHANNEL.test(channel) && !album && !isKnown(channel) ? undefined : channel || undefined;
    if (artist) {
      const by = title.match(/^(.+?)\s+by\s+(.+)$/i);
      if (by && key(by[2]).startsWith(key(artist))) title = by[1];
    }
  }

  title = cleanTitle(title);
  // Same words as the tag: use the tag's spelling (file names lose characters like ? and /).
  if (tags.title && same(title, cleanTitle(tags.title))) title = cleanTitle(tags.title);
  return { title, artist: artist || undefined, album };
}

export const artistKey = key;
