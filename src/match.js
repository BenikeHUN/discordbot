// Decides whether a YouTube result really is a given Spotify track. Length on
// its own is not enough, since another song by the same artist is often closer
// than the right one with a video intro, so title and artist have to agree too.

const LENGTH_TOLERANCE_S = 3;

// Versions nobody means unless the Spotify title says so as well. Not \b, which
// does not count accented letters as part of a word.
const OTHER_VERSION_RE = /(?<!\p{L})(live|cover|karaoke|instrumental|remix|nightcore|sped up|slowed|reaction|tutorial|koncert|élő|élőben)(?!\p{L})/iu;

/** Letters and digits only, without accents, so spelling habits do not matter. */
function compact(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** The title without "(feat. X)", "[Remastered]" or " - 2009 Remaster". */
function coreTitle(title) {
  const core = compact(String(title ?? '').replace(/[([].*?[)\]]/g, ' ').replace(/\s-\s.*$/, ' '));
  return core || compact(title);
}

function pairs(text) {
  return new Set(Array.from({ length: Math.max(text.length - 1, 0) }, (_, i) => text.slice(i, i + 2)));
}

/** Share of letter pairs two strings have in common, to forgive a typo. */
function similarity(a, b) {
  if (a === b) return 1;
  const left = pairs(a);
  const right = pairs(b);
  if (left.size + right.size === 0) return 0;
  const shared = [...left].filter((pair) => right.has(pair)).length;
  return (2 * shared) / (left.size + right.size);
}

function titleMatches(wanted, found) {
  const a = coreTitle(wanted);
  return similarity(a, coreTitle(found)) >= 0.6 || (a.length >= 3 && compact(found).includes(a));
}

function artistMatches(wanted, found) {
  const haystack = compact(found);
  return String(wanted ?? '')
    .split(', ')
    .map(compact)
    .some((name) => name && haystack.includes(name));
}

function lengthGap(wanted, found) {
  if (!Number.isFinite(wanted) || !Number.isFinite(found)) return null;
  return Math.abs(wanted - found);
}

function isOtherVersion(wanted, found) {
  return OTHER_VERSION_RE.test(found) && !OTHER_VERSION_RE.test(wanted);
}

/** Whether a YouTube Music song is the track itself, with no doubt left. */
export function isSameSong(track, candidate) {
  if (!titleMatches(track.title, candidate.title)) return false;
  if (!artistMatches(track.author, candidate.author)) return false;
  if (isOtherVersion(track.title, candidate.title)) return false;
  return (lengthGap(track.duration, candidate.duration) ?? 0) <= LENGTH_TOLERANCE_S;
}

/** Best of a list of ordinary YouTube results, or null when none has the title. */
export function pickClosest(track, candidates) {
  const score = (candidate) => {
    // Nobody misses a few seconds, and past a minute it is simply wrong.
    let penalty = Math.min(lengthGap(track.duration, candidate.duration) ?? 30, 60);
    if (!artistMatches(track.author, `${candidate.title} ${candidate.author}`)) penalty += 40;
    // A stranger's upload is often a concert recording that does not say so.
    if (!artistMatches(track.author, candidate.author)) penalty += 15;
    if (isOtherVersion(track.title, candidate.title)) penalty += 60;
    return penalty;
  };

  return candidates
    .filter((candidate) => titleMatches(track.title, candidate.title))
    .map((candidate) => ({ candidate, penalty: score(candidate) }))
    // Sorting is stable, so a tie goes to whatever YouTube ranked higher.
    .sort((a, b) => a.penalty - b.penalty)[0]?.candidate ?? null;
}
