import { spawn } from 'node:child_process';
import { config, ytDlpEnv } from './config.js';
import { isSameSong, pickClosest } from './match.js';
import { isSpotifyUrl, resolveSpotify } from './spotify.js';

// A lookup that hangs would hold up the whole queue behind it.
const LOOKUP_TIMEOUT_MS = 90_000;

const URL_RE = /^https?:\/\//i;

// yt-dlp exposes a search for each of these. Anything else has to be a link.
const SEARCH_SOURCES = {
  yt: 'ytsearch',
  youtube: 'ytsearch',
  sc: 'scsearch',
  soundcloud: 'scsearch',
};
const SOURCE_PREFIX_RE = /^(yt|youtube|sc|soundcloud):\s*/i;

function baseArgs() {
  const args = [
    '--ignore-config',
    '--no-warnings',
    '--no-cache-dir',
    '--no-part',
    '--retries', '3',
    '--socket-timeout', '15',
  ];
  if (config.cookiesPath) args.push('--cookies', config.cookiesPath);
  return args;
}

/**
 * Asks nicely first: yt-dlp unpacks itself into a scratch directory on every run
 * and only removes it when it is allowed to exit cleanly.
 */
function terminate(child) {
  const running = () => child.exitCode === null && child.signalCode === null;
  if (!running()) return;
  child.kill('SIGTERM');
  setTimeout(() => { if (running()) child.kill('SIGKILL'); }, 3_000).unref();
}

function runJson(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ytDlpPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: ytDlpEnv(),
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      reject(new Error('YouTube took too long to answer.'));
      terminate(child);
    }, LOOKUP_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start yt-dlp (${config.ytDlpPath}): ${error.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(err.trim().split('\n').pop() || `yt-dlp exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error('yt-dlp returned a response that could not be parsed'));
      }
    });
  });
}

/** Readable stand in for a title, for sources whose listings omit one. */
function titleFromUrl(url) {
  try {
    const slug = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '');
    if (!slug || /^[0-9]+$/.test(slug)) return null;
    return slug.replace(/[-_]+/g, ' ').trim() || null;
  } catch {
    return null;
  }
}

function toTrack(info, requestedBy) {
  const id = info.id ?? null;
  const extractor = (info.extractor_key || info.ie_key || '').toLowerCase();
  const isYouTube = extractor.startsWith('youtube')
    || /(?:youtube\.com|youtu\.be)/i.test(info.webpage_url ?? info.url ?? '');

  const url = info.webpage_url
    || info.original_url
    || info.url
    || (isYouTube && id ? `https://www.youtube.com/watch?v=${id}` : null);

  return {
    id,
    url,
    title: info.title || titleFromUrl(url) || 'Unknown title',
    // SoundCloud set listings carry only a URL, so the real metadata has to be
    // fetched later. YouTube listings already include everything.
    needsMetadata: !info.title,
    author: info.uploader || info.channel || info.uploader_id || 'Unknown channel',
    duration: Number.isFinite(info.duration) ? Math.round(info.duration) : null,
    isLive: Boolean(info.is_live),
    source: extractor || (isYouTube ? 'youtube' : 'link'),
    streamUrl: url,
    thumbnail: info.thumbnail
      || info.thumbnails?.at(-1)?.url
      || (isYouTube && id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null),
    requestedBy,
  };
}

function isPlaylistUrl(query) {
  if (!URL_RE.test(query)) return false;
  try {
    const url = new URL(query);
    // YouTube marks a playlist with list=, SoundCloud with a /sets/ segment.
    return url.searchParams.has('list')
      || url.pathname.startsWith('/playlist')
      || url.pathname.includes('/sets/');
  } catch {
    return false;
  }
}

/**
 * Turns whatever the user typed into a list of playable tracks.
 * Accepts a video URL, a playlist URL, or free text to search for.
 */
export async function resolveQuery(query, requestedBy) {
  const trimmed = query.trim();

  if (isSpotifyUrl(trimmed)) {
    const { playlistTitle, tracks, truncated } = await resolveSpotify(trimmed, requestedBy, config.maxQueueSize);
    return {
      source: tracks.length > 1 ? 'playlist' : 'url',
      playlistTitle,
      tracks,
      truncated,
    };
  }

  if (isPlaylistUrl(trimmed)) {
    const info = await runJson([
      ...baseArgs(),
      '--dump-single-json',
      '--flat-playlist',
      '--yes-playlist',
      trimmed,
    ]);
    const entries = (info.entries ?? []).filter((entry) => entry && entry.id);
    if (entries.length === 0) throw new Error('That playlist is empty or private.');
    return {
      source: 'playlist',
      playlistTitle: info.title || 'Playlist',
      tracks: entries.map((entry) => toTrack(entry, requestedBy)),
    };
  }

  if (URL_RE.test(trimmed)) {
    const info = await runJson([
      ...baseArgs(),
      '--dump-single-json',
      '--no-playlist',
      trimmed,
    ]);
    return { source: 'url', playlistTitle: null, tracks: [toTrack(info, requestedBy)] };
  }

  const results = await search(trimmed, 1, requestedBy);
  if (results.length === 0) throw new Error(`No results for "${trimmed}".`);
  return { source: 'search', playlistTitle: null, tracks: results };
}

/** Splits an optional "sc:" or "yt:" prefix off a search query. */
export function splitSearchSource(query) {
  const match = query.match(SOURCE_PREFIX_RE);
  if (!match) return { engine: 'ytsearch', terms: query };
  return {
    engine: SEARCH_SOURCES[match[1].toLowerCase()],
    terms: query.slice(match[0].length).trim(),
  };
}

export async function search(query, limit, requestedBy) {
  const { engine, terms } = splitSearchSource(query);
  if (!terms) throw new Error('Type something to search for.');

  const info = await runJson([
    ...baseArgs(),
    '--dump-single-json',
    '--flat-playlist',
    `${engine}${limit}:${terms}`,
  ]);
  return (info.entries ?? [])
    .filter((entry) => entry && entry.id)
    .map((entry) => toTrack(entry, requestedBy));
}

/**
 * The top song on YouTube Music. Its songs shelf holds the album recordings,
 * the same ones Spotify has, where ordinary YouTube leads with music videos and
 * their intros. It also finds songs the ordinary search returns nothing for.
 */
async function searchMusic(track) {
  const info = await runJson([
    ...baseArgs(),
    '--dump-single-json',
    '--playlist-items', '1',
    `https://music.youtube.com/search?q=${encodeURIComponent(track.searchQuery)}#songs`,
  ]);
  const song = info.entries?.find(Boolean);
  if (!song) return null;
  return {
    ...toTrack(song, track.requestedBy),
    author: [...(song.artists ?? []), song.channel ?? song.uploader].filter(Boolean).join(', '),
  };
}

/** Finds the audio for a track that only came with a title, artist and length. */
export async function findSong(track) {
  const song = await searchMusic(track).catch(() => null);
  if (song && isSameSong(track, song)) return song;

  const results = await search(track.searchQuery, 10, track.requestedBy);
  const match = pickClosest(track, results) ?? results[0] ?? song;
  if (!match) throw new Error(`Found nothing on YouTube for "${track.searchQuery}".`);
  return match;
}

/** Fills in the fields a flat listing left out, just before playback. */
export async function hydrateTrack(track) {
  const info = await runJson([
    ...baseArgs(),
    '--dump-single-json',
    '--no-playlist',
    track.streamUrl ?? track.url,
  ]);

  const fresh = toTrack(info, track.requestedBy);
  Object.assign(track, {
    title: fresh.title,
    author: fresh.author,
    duration: fresh.duration,
    thumbnail: fresh.thumbnail ?? track.thumbnail,
    isLive: fresh.isLive,
    url: fresh.url ?? track.url,
    streamUrl: fresh.streamUrl ?? track.streamUrl,
    needsMetadata: false,
  });
  return track;
}

/**
 * Spawns yt-dlp and pipes its output through ffmpeg, producing signed 16 bit
 * little endian PCM at 48 kHz stereo. PCM rather than Ogg/Opus because inline
 * volume has to scale the samples before they are encoded.
 *
 * thorough lets yt-dlp run YouTube's own player code, using the Node this bot
 * already runs on. That avoids the odd HTTP 403 (none in 50 tracks, against
 * around one in twelve) but takes about six seconds longer to start.
 */
export function createTrackStream(track, { thorough = false } = {}) {
  const ytdlp = spawn(config.ytDlpPath, [
    ...baseArgs(),
    ...(thorough ? ['--js-runtimes', `node:${process.execPath}`] : []),
    '--no-playlist',
    '--quiet',
    '--format', 'bestaudio[acodec=opus]/bestaudio/best',
    '--output', '-',
    track.streamUrl ?? track.url,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: ytDlpEnv() });

  const ffmpeg = spawn(config.ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-analyzeduration', '0',
    '-i', 'pipe:0',
    '-vn',
    '-ar', '48000',
    '-ac', '2',
    '-f', 's16le',
    'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  let ytDlpError = '';
  ytdlp.stderr.setEncoding('utf8');
  ytdlp.stderr.on('data', (chunk) => { ytDlpError += chunk; });
  ffmpeg.stderr.resume();

  // Broken pipes are normal when a track is skipped, so they are swallowed here.
  const ignore = () => {};
  ytdlp.stdout.on('error', ignore);
  ffmpeg.stdin.on('error', ignore);
  ytdlp.on('error', ignore);
  ffmpeg.on('error', ignore);

  ytdlp.stdout.pipe(ffmpeg.stdin);

  const destroy = () => {
    terminate(ytdlp);
    terminate(ffmpeg);
  };

  ytdlp.on('close', (code) => {
    if (code !== 0 && code !== null) {
      ffmpeg.stdin.end();
    }
  });
  ffmpeg.on('close', () => {
    if (ytdlp.exitCode === null) ytdlp.kill('SIGTERM');
  });

  return {
    stream: ffmpeg.stdout,
    destroy,
    /** What yt-dlp complained about, or null when it finished cleanly. */
    getError: () => {
      if (ytdlp.exitCode === 0) return null;
      return ytDlpError.trim().split('\n').filter(Boolean).pop() || null;
    },
  };
}
