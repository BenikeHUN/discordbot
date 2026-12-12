import { config } from './config.js';

const ACCOUNTS = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
const LINK_RE = /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)(track|album|playlist)[/:]([A-Za-z0-9]+)/i;

// Node waits five minutes by default, with the person who asked left waiting.
const request = (url, options = {}) => fetch(url, {
  ...options,
  signal: AbortSignal.timeout(15_000),
});

let cachedToken = null;
let tokenExpiresAt = 0;

// The embed page never lists more than this, whatever the real length.
const EMBED_LIMIT = 100;

const PLAYLIST_REFUSED = 'Spotify would not hand out that playlist. It has to be public, and the '
  + 'playlists Spotify makes itself are not available to apps.';

export function isSpotifyUrl(value) {
  return LINK_RE.test(value);
}

export const isConfigured = () => Boolean(config.spotifyClientId && config.spotifyClientSecret);

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;

  const credentials = Buffer
    .from(`${config.spotifyClientId}:${config.spotifyClientSecret}`)
    .toString('base64');

  const response = await request(ACCOUNTS, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  if (!response.ok) {
    throw new Error(
      response.status === 400 || response.status === 401
        ? 'Spotify rejected the client ID or secret. Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.'
        : `Spotify token request failed with ${response.status}.`,
    );
  }

  const body = await response.json();
  cachedToken = body.access_token;
  // Renew a minute early so a request never races the expiry.
  tokenExpiresAt = Date.now() + (body.expires_in - 60) * 1000;
  return cachedToken;
}

/** Spotify puts the useful part in the body, not the status line. */
async function describeFailure(response) {
  let detail = '';
  try {
    const body = await response.json();
    detail = body?.error?.message || body?.error_description || '';
  } catch {
    // No JSON body, the status has to speak for itself.
  }

  if (response.status === 403 || response.status === 404) {
    if (response.url.includes('/playlists/')) return PLAYLIST_REFUSED;

    return `Spotify refused that link${detail ? `: ${detail}` : ''}. `
      + 'Check that it is public and still exists.';
  }

  if (response.status === 429) return 'Spotify is rate limiting the bot. Try again shortly.';

  return `Spotify request failed with ${response.status}${detail ? `: ${detail}` : ''}.`;
}

async function api(pathOrUrl) {
  const token = await getToken();
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${API}${pathOrUrl}`;
  let response = await request(url, { headers: { Authorization: `Bearer ${token}` } });

  // A token can lapse between being handed out and being used. One retry with
  // a fresh one costs little and saves the user a confusing failure.
  if (response.status === 401) {
    cachedToken = null;
    tokenExpiresAt = 0;
    const retryToken = await getToken();
    response = await request(url, { headers: { Authorization: `Bearer ${retryToken}` } });
  }

  if (!response.ok) throw new Error(await describeFailure(response));

  return response.json();
}

/** Walks a paged Spotify collection until the item cap is reached. */
async function collect(firstPath, limit) {
  const items = [];
  let next = firstPath;

  while (next && items.length < limit) {
    const page = await api(next);
    items.push(...(page.items ?? []));
    next = page.next;
  }

  return items.slice(0, limit);
}

function artistNames(artists) {
  return (artists ?? []).map((artist) => artist.name).filter(Boolean).join(', ') || 'Unknown artist';
}

/**
 * Spotify audio cannot be streamed by third parties, so a Spotify track is
 * carried as metadata plus a search query. The player looks up the matching
 * YouTube video the moment the track is about to play, not before, so queueing
 * a 200 track playlist costs one API call rather than 200 searches.
 */
function toTrack(raw, requestedBy, fallbackImage = null) {
  const artists = artistNames(raw.artists);
  const image = raw.album?.images?.[0]?.url ?? fallbackImage;

  return {
    id: raw.id ?? null,
    url: raw.external_urls?.spotify ?? `https://open.spotify.com/track/${raw.id}`,
    title: raw.name || 'Unknown title',
    author: artists,
    duration: Number.isFinite(raw.duration_ms) ? Math.round(raw.duration_ms / 1000) : null,
    isLive: false,
    thumbnail: image,
    source: 'spotify',
    searchQuery: `${artists} ${raw.name}`,
    streamUrl: null,
    requestedBy,
  };
}

async function fromApi(kind, id, requestedBy, limit) {
  if (!isConfigured()) {
    throw new Error(
      'Spotify links need SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env. '
      + 'Create an app at https://developer.spotify.com/dashboard to get them.',
    );
  }

  if (kind === 'track') {
    const raw = await api(`/tracks/${id}`);
    return { playlistTitle: null, tracks: [toTrack(raw, requestedBy)] };
  }

  if (kind === 'album') {
    const album = await api(`/albums/${id}`);
    const cover = album.images?.[0]?.url ?? null;
    const items = await collect(`/albums/${id}/tracks?limit=50`, limit);
    const tracks = items.filter(Boolean).map((raw) => toTrack(raw, requestedBy, cover));
    if (tracks.length === 0) throw new Error('That album has no playable tracks.');
    return { playlistTitle: `${album.name} by ${artistNames(album.artists)}`, tracks };
  }

  const playlist = await api(`/playlists/${id}?fields=name`);
  // /tracks was removed in February 2026 in favour of /items. The old path is
  // still tried as a fallback, since apps on extended quota kept it.
  const items = await collect(`/playlists/${id}/items?limit=100`, limit)
    .catch(() => collect(`/playlists/${id}/tracks?limit=100`, limit));

  const tracks = items
    // The entry wrapper was renamed from track to item in the same change.
    .map((entry) => entry?.item ?? entry?.track)
    // Local files and removed entries come back without an id and cannot be searched.
    .filter((raw) => raw && raw.id && raw.type !== 'episode')
    .map((raw) => toTrack(raw, requestedBy));

  if (tracks.length === 0) throw new Error(PLAYLIST_REFUSED);
  return { playlistTitle: playlist.name || 'Spotify playlist', tracks };
}

const EMBED = 'https://open.spotify.com/embed';
const NEXT_DATA = /<script id="__NEXT_DATA__" type="application\/json">(.+?)<\/script>/s;

/**
 * The page Spotify serves for embedding carries the whole track list as JSON,
 * with no credentials involved, and it covers the editorial playlists the Web
 * API refuses. It stops at EMBED_LIMIT tracks though, and it is undocumented, so
 * the official API covers long lists and stands in if the page changes shape.
 */
async function fetchEntity(kind, id) {
  const response = await request(`${EMBED}/${kind}/${id}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; discord-music-bot)',
      'Accept-Language': 'en',
    },
  });

  if (!response.ok) {
    throw new Error(response.status === 404
      ? 'That Spotify link does not exist, or it is private.'
      : `Spotify returned ${response.status} for that link.`);
  }

  const match = (await response.text()).match(NEXT_DATA);
  if (!match) throw new Error('Could not read that Spotify page.');

  const entity = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error('That Spotify link has nothing playable behind it.');
  return entity;
}

function coverOf(entity) {
  return entity?.coverArt?.sources?.at(-1)?.url
    ?? entity?.visualIdentity?.image?.at(-1)?.url
    ?? null;
}

function trackFromEmbed(raw, requestedBy, cover) {
  const id = String(raw.uri ?? '').split(':').pop() || raw.id || null;
  const title = raw.title || raw.name || 'Unknown title';
  const artists = raw.subtitle
    || (raw.artists ?? []).map((artist) => artist.name).filter(Boolean).join(', ')
    || 'Unknown artist';

  return {
    id,
    url: id ? `https://open.spotify.com/track/${id}` : null,
    title,
    author: artists,
    duration: Number.isFinite(raw.duration) ? Math.round(raw.duration / 1000) : null,
    isLive: false,
    thumbnail: coverOf(raw) ?? cover,
    source: 'spotify',
    searchQuery: `${artists} ${title}`,
    streamUrl: null,
    requestedBy,
  };
}

async function fromEmbed(kind, id, requestedBy, limit) {
  const entity = await fetchEntity(kind, id);

  if (kind === 'track') {
    return { playlistTitle: null, tracks: [trackFromEmbed(entity, requestedBy, coverOf(entity))] };
  }

  const cover = coverOf(entity);
  const tracks = (entity.trackList ?? [])
    .filter((raw) => raw && (raw.uri || raw.id))
    .slice(0, limit)
    .map((raw) => trackFromEmbed(raw, requestedBy, cover));

  if (tracks.length === 0) throw new Error('That Spotify link has no playable tracks.');
  return { playlistTitle: entity.name || 'Spotify', tracks };
}

export async function resolveSpotify(link, requestedBy, limit) {
  const [, rawKind, id] = link.match(LINK_RE);
  const kind = rawKind.toLowerCase();

  let result;
  try {
    result = await fromEmbed(kind, id, requestedBy, limit);
  } catch (error) {
    if (!isConfigured()) throw error;
    return fromApi(kind, id, requestedBy, limit);
  }

  if (result.tracks.length < EMBED_LIMIT || limit <= EMBED_LIMIT) return result;

  // A full page means the list probably goes on. Only the API can say, and
  // when it cannot be asked the first hundred still beat nothing.
  if (isConfigured()) {
    try {
      const full = await fromApi(kind, id, requestedBy, limit);
      return full.tracks.length > result.tracks.length ? full : result;
    } catch (error) {
      console.warn(`Could not read past ${EMBED_LIMIT} tracks of ${kind} ${id}: ${error.message}`);
    }
  }
  return { ...result, truncated: true };
}
