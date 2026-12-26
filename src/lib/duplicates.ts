import type { DupPair, LikedTrack, PlayEntry, PlayedTrack, PlayedTracks } from './types';

/**
 * Duplicate detection for liked songs.
 *
 * Real-world duplicates are the same recording across album releases: the
 * original, a remaster ("Song - 2011 Remaster"), a compilation appearance, a
 * "deluxe edition" copy, or a version whose featured artist differs. We
 * normalize names to collapse edition markers, group by normalized
 * name + artist, and flag pairs whose durations are within a few seconds.
 */

const RE_BRACKETS = /[([{][^)\]}]*[)\]}]/g;
// Words that mark an edition/version suffix rather than part of the title.
const RE_EDITION_WORD =
  /\b(remaster|remastered|anniversary|deluxe|expanded|bonus|mono|stereo|remix|remixed|edit|single|version|live|acoustic|instrumental|radio|extended|high|resolution)\b/;
// Within those markers, the words that make a title another performance of
// the song rather than another release of the same recording.
const RE_PERFORMANCE =
  /\b(live|acoustic|a ?cappella|acapella|instrumental|inst|remixed|remix|demo|karaoke|unplugged|session|stripped|alternate|alternative|outtake|reprise|en vivo|no vocals|backing track)\b/g;
// A "Version" names the release when the same marker says which one (a release
// word or a year: "Remastered LP Version", "2011 Remastered Version", "Deluxe
// Version"). Any other version ("Taylor's Version", "Piano Version") is another
// performance.
const RE_RELEASE =
  /\b(?:remaster(?:ed)?|anniversary|deluxe|expanded|bonus|mono|stereo|edit(?:ed)?|single|radio|extended|high|resolution|lp|ep|inch|45|digital|album|original)\b|\b(?:19|20)\d{2}\b/;
const RE_VERSION = /\b(?:versions?|versi[oó]n|ver)\b/;
const PERFORMANCE_ALIASES: Record<string, string> = {
  instrumental: 'inst',
  remixed: 'remix',
  acapella: 'acappella',
};
// Two versions of a song count as the same recording when their lengths are
// within this. Shared by duplicate finding and by matching plays to liked songs.
const SAME_RECORDING_MS = 5000;

/**
 * A title split into the song name and the parts that only say which release
 * or version it is: bracketed text, and a trailing " - something" when the
 * something looks like an edition marker ("2011 Remaster", "Mono Version").
 */
function splitTitle(raw: string): { name: string; editions: string[] } {
  let s = raw.toLowerCase();
  const editions = Array.from(s.matchAll(RE_BRACKETS), (m) => m[0]);
  s = s.replace(RE_BRACKETS, ' ');
  // Cut trailing " - something" when the something looks like an edition
  // marker (e.g. "- 2011 Remaster", "- Mono Version"), repeatedly. The dash
  // may be a hyphen, an en dash or an em dash.
  for (;;) {
    const m = s.match(/^(.*?)\s+[-–\u2014]\s+(\S.*)$/);
    if (!m) break;
    if (RE_EDITION_WORD.test(m[2]) || /\b(19|20)\d{2}\b/.test(m[2])) {
      editions.push(m[2]);
      s = m[1];
    } else break;
  }
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  return { name: s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim(), editions };
}

/**
 * The kinds of performance a title marks it as: live, acoustic, instrumental,
 * remix. Empty for a plain studio recording. Two titles are the same
 * recording only when these agree, so "Song (Instrumental)" beside "Song" is
 * never one recording just because the lengths happen to match. A marker the
 * rule doesn't know is taken as naming the release, so the lengths decide.
 */
export function performancesOf(raw: string): string[] {
  const found = new Set<string>();
  for (const edition of splitTitle(raw).editions) {
    if (RE_VERSION.test(edition) && !RE_RELEASE.test(edition)) found.add('version');
    for (const m of edition.matchAll(RE_PERFORMANCE)) {
      const word = m[1].replace(/\s+/g, '');
      found.add(PERFORMANCE_ALIASES[word] ?? word);
    }
  }
  // "Acoustic Version" is already described as acoustic.
  if (found.size > 1) found.delete('version');
  return [...found].sort();
}

export function normalizeName(raw: string): string {
  return splitTitle(raw).name;
}

export function normalizeArtist(raw: string): string {
  let s = raw.toLowerCase();
  s = s.replace(RE_BRACKETS, ' ');
  // Cut a trailing "feat. X" / "ft. X" / "with X" credit. The word boundary
  // keeps the cut off names that merely contain those letters: without it
  // "Soft Cell" and "Soft Machine" both came out as "so", i.e. one artist.
  s = s.replace(/\s*\b(?:feat\.?|ft\.?|featuring|with)\s+.*$/, ' ');
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^\p{L}\p{N}]+/gu, ' ');
  return s.trim();
}

/**
 * Artist identity for grouping: the normalized primary artist, so "Artist",
 * "ARTIST" and "Artist feat. Someone" count as one. A name with no letters or
 * digits ("!!!") keeps its raw form, since normalization leaves nothing to
 * group by. A blank artist is its own group: unknown artists are no evidence
 * of being the same artist.
 */
export function artistKey(track: { id: string; artist: string }): string {
  const raw = track.artist.trim().toLowerCase();
  return normalizeArtist(raw) || raw || `track:${track.id}`;
}

export interface FindOptions {
  /** Max duration difference for two versions to be considered the same recording. */
  durationToleranceMs?: number;
}

interface Group {
  key: string;
  tracks: LikedTrack[];
}

function groupBy(tracks: LikedTrack[], keyOf: (t: LikedTrack) => string): Group[] {
  const map = new Map<string, LikedTrack[]>();
  for (const t of tracks) {
    const key = keyOf(t);
    if (!key) continue;
    const list = map.get(key);
    if (list) list.push(t);
    else map.set(key, [t]);
  }
  return Array.from(map, ([key, groupTracks]) => ({ key, tracks: groupTracks }));
}

function pairKey(t: LikedTrack): string {
  return `${t.id}`;
}

function pairsWithin(
  tracks: LikedTrack[],
  kind: DupPair['kind'],
  toleranceMs: number,
): DupPair[] {
  const pairs: DupPair[] = [];
  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i];
      const b = tracks[j];
      if (pairKey(a) === pairKey(b)) continue;
      const diff = Math.abs(a.durationMs - b.durationMs);
      if (a.durationMs > 0 && b.durationMs > 0 && diff > toleranceMs) continue;
      // Order the pair by release year so "A" is the original and "B" the re-release.
      const [first, second] = orderPair(a, b);
      pairs.push({ kind, a: first, b: second, durationDiffMs: diff });
    }
  }
  return pairs;
}

function orderPair(a: LikedTrack, b: LikedTrack): [LikedTrack, LikedTrack] {
  const cmp =
    a.releaseYear.localeCompare(b.releaseYear) ||
    a.album.localeCompare(b.album) ||
    a.addedAt.localeCompare(b.addedAt);
  return cmp <= 0 ? [a, b] : [b, a];
}

export function findDuplicatePairs(
  tracks: LikedTrack[],
  opts: FindOptions = {},
): { near: DupPair[]; weak: DupPair[] } {
  const tolerance = opts.durationToleranceMs ?? SAME_RECORDING_MS;

  // A name that normalizes to empty carries no song identity — exclude such
  // tracks up front so they can't form false groups in either tier.
  const usable = tracks.filter((t) => normalizeName(t.name) !== '');

  // Tier 1: same song + same primary artist.
  const near: DupPair[] = [];
  for (const group of groupBy(usable, (t) => `${normalizeName(t.name)}||${normalizeArtist(t.artist)}`)) {
    if (group.tracks.length < 2) continue;
    near.push(...pairsWithin(group.tracks, 'near', tolerance));
  }

  // Tier 2 (low confidence): same song name + similar duration but different
  // primary artist — catches "Various Artists" compilations. Scans all tracks
  // so a track already paired in tier 1 can still pair up across artists here.
  const weak: DupPair[] = [];
  for (const group of groupBy(usable, (t) => normalizeName(t.name))) {
    if (group.tracks.length < 2) continue;
    for (const pair of pairsWithin(group.tracks, 'weak', tolerance)) {
      if (normalizeArtist(pair.a.artist) !== normalizeArtist(pair.b.artist)) weak.push(pair);
    }
  }

  near.sort(byPair);
  weak.sort(byPair);
  return { near, weak };
}

function byPair(p1: DupPair, p2: DupPair): number {
  return (
    p1.a.name.localeCompare(p2.a.name) ||
    p1.a.artist.localeCompare(p2.a.artist) ||
    p1.b.name.localeCompare(p2.b.name)
  );
}

// ---- plays of another copy of a liked song ----

const VARIOUS_ARTISTS = normalizeArtist('Various Artists');

/** The parts of a track that decide whether two titles are one recording. */
interface Identity {
  title: string;
  performances: string[];
  artist: string;
}

function identityOf(t: PlayedTrack): Identity {
  return {
    title: normalizeName(t.name),
    performances: performancesOf(t.name),
    artist: normalizeArtist(t.artist),
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function isSameRecording(played: Identity, playedMs: number, track: LikedTrack, liked: Identity): boolean {
  if (!liked.title || played.title !== liked.title) return false;
  // Another performance of the song is not another copy of this recording,
  // however close the lengths: an instrumental or acoustic version, a
  // re-record, a live take.
  if (!sameList(played.performances, liked.performances)) return false;
  // Without an artist on both sides there is nothing to tie the two together.
  if (!played.artist || !liked.artist) return false;
  // A "Various Artists" credit hides the real artist, so it can stand in for
  // one. Two such credits say nothing about each other, even though they are
  // the same text. This is looser than the duplicate finder, which only
  // offers such a pair for review.
  if (played.artist === VARIOUS_ARTISTS && liked.artist === VARIOUS_ARTISTS) return false;
  if (played.artist !== liked.artist && played.artist !== VARIOUS_ARTISTS && liked.artist !== VARIOUS_ARTISTS) {
    return false;
  }
  if (playedMs > 0 && track.durationMs > 0) {
    return Math.abs(playedMs - track.durationMs) <= SAME_RECORDING_MS;
  }
  return true;
}

/**
 * Whether `played` is another copy of the recording the liked `track` holds:
 * same title, same kind of performance (see performancesOf), same primary
 * artist after cleanup, and lengths within SAME_RECORDING_MS unless one is
 * unknown. That is what lets a remaster or a compilation copy count as the
 * liked version. A "Various Artists" credit on either side stands in for the
 * real artist.
 */
export function sameRecording(played: PlayedTrack, track: LikedTrack): boolean {
  return isSameRecording(identityOf(played), played.durationMs, track, identityOf(track));
}

/**
 * Latest play per liked track, counting a play of another copy of the same
 * recording (a remaster, a compilation track) as a play of the liked one.
 * A played track is identified from `details` (the per-track table), or from
 * the liked library when its id is a liked track. A play whose track is known
 * neither way matches by id only.
 */
export function lastPlayedByRecording(
  liked: readonly LikedTrack[],
  entries: readonly PlayEntry[],
  details: Readonly<PlayedTracks> = {},
): Map<string, string> {
  const last = new Map<string, string>();
  const latestMs = new Map<string, number>();
  const note = (id: string, playedAt: string) => {
    // A timestamp that isn't one must not outrank real plays.
    const at = Date.parse(playedAt);
    if (Number.isNaN(at)) return;
    if (at > (latestMs.get(id) ?? Number.NEGATIVE_INFINITY)) {
      latestMs.set(id, at);
      last.set(id, playedAt);
    }
  };
  // Liked tracks with the parts of their identity that don't change, grouped
  // by title so a play only ever compares against same-titled songs.
  const likedById = new Map<string, { track: LikedTrack; ident: Identity }>();
  const byTitle = new Map<string, { track: LikedTrack; ident: Identity }[]>();
  for (const track of liked) {
    const entry = { track, ident: identityOf(track) };
    likedById.set(track.id, entry);
    if (!entry.ident.title) continue;
    const group = byTitle.get(entry.ident.title);
    if (group) group.push(entry);
    else byTitle.set(entry.ident.title, [entry]);
  }
  // One track is played many times: work out what it is once.
  const known = new Map<string, { played: PlayedTrack; ident: Identity } | null>();
  const identify = (trackId: string) => {
    if (known.has(trackId)) return known.get(trackId) ?? null;
    const played = Object.prototype.hasOwnProperty.call(details, trackId)
      ? details[trackId]
      : likedById.get(trackId)?.track;
    const found = played ? { played, ident: identityOf(played) } : null;
    known.set(trackId, found);
    return found;
  };
  for (const e of entries) {
    note(e.trackId, e.playedAt);
    const found = identify(e.trackId);
    if (!found) continue;
    for (const { track, ident } of byTitle.get(found.ident.title) ?? []) {
      if (track.id !== e.trackId && isSameRecording(found.ident, found.played.durationMs, track, ident)) {
        note(track.id, e.playedAt);
      }
    }
  }
  return last;
}

/** Liked tracks whose latest play (`last`, from lastPlayedByRecording) is older than `cutoff`, or absent. */
export function notPlayedSince(
  liked: readonly LikedTrack[],
  last: ReadonlyMap<string, string>,
  cutoff: number,
): LikedTrack[] {
  return liked.filter((t) => !(Date.parse(last.get(t.id) ?? '') >= cutoff));
}

/** Liked tracks with no play, in any copy of their recording, within `windowMs`. */
export function unplayedLiked(
  liked: readonly LikedTrack[],
  entries: readonly PlayEntry[],
  windowMs: number,
  details: Readonly<PlayedTracks> = {},
  now = Date.now(),
): LikedTrack[] {
  return notPlayedSince(liked, lastPlayedByRecording(liked, entries, details), now - windowMs);
}
