import type { DupPair, LikedTrack, PlayEntry } from './types';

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
// Two versions of a song count as the same recording when their lengths are
// within this. Shared by duplicate finding and by matching plays to liked songs.
const SAME_RECORDING_MS = 5000;

export function normalizeName(raw: string): string {
  let s = raw.toLowerCase();
  s = s.replace(RE_BRACKETS, ' ');
  // Cut trailing " - something" when the something looks like an edition
  // marker (e.g. "- 2011 Remaster", "- Mono Version"), repeatedly.
  for (;;) {
    const m = s.match(/^(.*?)\s+[-–]\s+(\S.*)$/);
    if (!m) break;
    if (RE_EDITION_WORD.test(m[2]) || /\b(19|20)\d{2}\b/.test(m[2])) s = m[1];
    else break;
  }
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^\p{L}\p{N}]+/gu, ' ');
  return s.trim();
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

/** What a play records about its track. A length of 0 means unknown. */
export interface PlayedTrack {
  id: string;
  name: string;
  artist: string;
  durationMs: number;
}

const VARIOUS_ARTISTS = normalizeArtist('Various Artists');

/**
 * Whether `played` is another copy of the recording the liked `track` holds:
 * same title and same primary artist after cleanup, and lengths within
 * SAME_RECORDING_MS unless one is unknown. That is what lets a remaster or a
 * compilation copy count while a remix or a live take (usually a different
 * length) stays a different song. A "Various Artists" credit on either side
 * stands in for the real artist, as it does in the duplicate finder.
 */
export function sameRecording(played: PlayedTrack, track: LikedTrack): boolean {
  const title = normalizeName(track.name);
  if (!title || normalizeName(played.name) !== title) return false;
  const artist = normalizeArtist(track.artist);
  const playedArtist = normalizeArtist(played.artist);
  // No artist on either side is no evidence of being the same artist.
  if (!artist && !playedArtist) return false;
  if (artist !== playedArtist && artist !== VARIOUS_ARTISTS && playedArtist !== VARIOUS_ARTISTS) {
    return false;
  }
  if (played.durationMs > 0 && track.durationMs > 0) {
    return Math.abs(played.durationMs - track.durationMs) <= SAME_RECORDING_MS;
  }
  return true;
}

/** The track details a play was stored with; null for plays kept before that. */
function playedTrackOf(e: PlayEntry): PlayedTrack | null {
  if (typeof e.name !== 'string' || typeof e.artist !== 'string') return null;
  const ms = typeof e.durationMs === 'number' && e.durationMs > 0 ? e.durationMs : 0;
  return { id: e.trackId, name: e.name, artist: e.artist, durationMs: ms };
}

/**
 * Latest play per liked track, counting a play of another copy of the same
 * recording (a remaster, a compilation track) as a play of the liked one.
 * Plays stored without track details match by id only.
 */
export function lastPlayedByRecording(
  liked: readonly LikedTrack[],
  entries: readonly PlayEntry[],
): Map<string, string> {
  const last = new Map<string, string>();
  const note = (id: string, playedAt: string) => {
    if (!last.has(id) || playedAt > (last.get(id) ?? '')) last.set(id, playedAt);
  };
  // Liked tracks grouped by title, so a play only ever compares against
  // same-titled songs.
  const byTitle = new Map<string, LikedTrack[]>();
  for (const t of liked) {
    const title = normalizeName(t.name);
    if (!title) continue;
    const group = byTitle.get(title);
    if (group) group.push(t);
    else byTitle.set(title, [t]);
  }
  // One track is played many times; clean its title once.
  const titles = new Map<string, string>();
  for (const e of entries) {
    note(e.trackId, e.playedAt);
    const played = playedTrackOf(e);
    if (!played) continue;
    let title = titles.get(played.id);
    if (title === undefined) {
      title = normalizeName(played.name);
      titles.set(played.id, title);
    }
    for (const t of byTitle.get(title) ?? []) {
      if (t.id !== played.id && sameRecording(played, t)) note(t.id, e.playedAt);
    }
  }
  return last;
}

/** Liked tracks with no play, in any copy of their recording, within `windowMs`. */
export function unplayedLiked(
  liked: readonly LikedTrack[],
  entries: readonly PlayEntry[],
  windowMs: number,
  now = Date.now(),
): LikedTrack[] {
  const last = lastPlayedByRecording(liked, entries);
  const cutoff = now - windowMs;
  return liked.filter((t) => !(Date.parse(last.get(t.id) ?? '') >= cutoff));
}
