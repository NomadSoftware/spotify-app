import assert from 'node:assert/strict';
import {
  normalizeName,
  normalizeArtist,
  artistKey,
  sameRecording,
  lastPlayedByRecording,
  unplayedLiked,
  findDuplicatePairs,
} from '../src/lib/duplicates.ts';
import { mergePlays, recentTrackIds, playKey, MAX_ENTRIES } from '../src/lib/historyCore.ts';
import { chunk, randomSample, neglectBalls, weightedSample } from '../src/lib/util.ts';
import { mapSavedTrack, type SavedTrackPageItem } from '../src/lib/mapping.ts';
import {
  decidePlaylist,
  parsePlaylistRef,
  MANAGED_DESCRIPTION,
  type PlaylistCandidate,
} from '../src/lib/playlistCore.ts';
import type { LikedTrack, PlayEntry } from '../src/lib/types.ts';

let passed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

function track(partial: Partial<LikedTrack> & { id: string }): LikedTrack {
  return {
    uri: `spotify:track:${partial.id}`,
    name: '',
    artist: 'Artist',
    album: 'Album',
    releaseYear: '2000',
    durationMs: 200_000,
    addedAt: '2026-01-01T00:00:00Z',
    imageUrl: null,
    ...partial,
  };
}

// ---- normalizeName ----

test('strips remaster suffixes after a dash', () => {
  assert.equal(normalizeName('Blinded by the Light - 2011 Remaster'), 'blinded by the light');
  assert.equal(normalizeName('Song Name - Mono / Stereo Version'), 'song name');
});

test('strips bracketed edition markers', () => {
  assert.equal(normalizeName('Song Name (2011 Remastered Version)'), 'song name');
  assert.equal(normalizeName('Song Name [Live]'), 'song name');
  assert.equal(normalizeName('Song Name (feat. Someone)'), 'song name');
});

test('keeps dash suffixes that are not edition markers', () => {
  // "Part II" is a subtitle, not an edition marker — don't cut it.
  assert.equal(normalizeName('A Song - Part II'), 'a song part ii');
});

test('strips chained dash suffixes repeatedly and bare years', () => {
  assert.equal(normalizeName('Song - Live - 2011 Remaster'), 'song');
  assert.equal(normalizeName('Song - 1999'), 'song');
});

test('is accent- and punctuation-insensitive', () => {
  assert.equal(normalizeName('Beyoncé — Héllô!'), 'beyonce hello');
});

test('tracks whose name normalizes to empty are never paired', () => {
  const tracks = [track({ id: 'a', name: '???' }), track({ id: 'b', name: '!!!' })];
  const { near, weak } = findDuplicatePairs(tracks);
  assert.equal(near.length + weak.length, 0);
});

test('a track with unknown (0) duration pairs with any duration of the same song', () => {
  const tracks = [
    track({ id: 'a', name: 'Song', durationMs: 0 }),
    track({ id: 'b', name: 'Song - Remaster', durationMs: 400_000 }),
  ];
  const { near } = findDuplicatePairs(tracks);
  assert.equal(near.length, 1);
  assert.equal(near[0].durationDiffMs, 400_000);
});

// ---- normalizeArtist ----

test('strips featured artists', () => {
  assert.equal(normalizeArtist('Artist A feat. Artist B'), 'artist a');
  assert.equal(normalizeArtist('Artist A ft. B'), 'artist a');
  assert.equal(normalizeArtist('Artist A (with C)'), 'artist a');
});

test('cuts a featured-artist credit only at the start of a word', () => {
  // Both of these used to come out as "so", i.e. as one artist.
  assert.equal(normalizeArtist('Soft Cell'), 'soft cell');
  assert.equal(normalizeArtist('Soft Machine'), 'soft machine');
  assert.equal(normalizeArtist('Taylor Swift'), 'taylor swift');
  assert.notEqual(artistKey({ id: '1', artist: 'Soft Cell' }), artistKey({ id: '2', artist: 'Soft Machine' }));
});

// ---- findDuplicatePairs ----

test('flags same song on different releases as a near pair', () => {
  const tracks = [
    track({ id: 'a', name: 'Song', album: 'Original Album', releaseYear: '1973', durationMs: 200_000 }),
    track({ id: 'b', name: 'Song - 2011 Remaster', album: 'The Very Best Of', releaseYear: '2011', durationMs: 201_400 }),
  ];
  const { near, weak } = findDuplicatePairs(tracks);
  assert.equal(near.length, 1);
  assert.equal(weak.length, 0);
  assert.equal(near[0].a.id, 'a'); // older release first
  assert.equal(near[0].b.id, 'b');
});

test('does not flag same-name songs with far-apart durations', () => {
  const tracks = [
    track({ id: 'a', name: 'Song', durationMs: 200_000 }),
    track({ id: 'b', name: 'Song (Extended Dance Mix)', durationMs: 400_000 }),
  ];
  const { near } = findDuplicatePairs(tracks, { durationToleranceMs: 5000 });
  assert.equal(near.length, 0);
});

test('respects the duration tolerance option', () => {
  const tracks = [
    track({ id: 'a', name: 'Song', durationMs: 200_000 }),
    track({ id: 'b', name: 'Song - Remaster', durationMs: 208_000 }),
  ];
  assert.equal(findDuplicatePairs(tracks, { durationToleranceMs: 5000 }).near.length, 0);
  assert.equal(findDuplicatePairs(tracks, { durationToleranceMs: 10000 }).near.length, 1);
});

test('flags same song under different artists as weak (compilation case)', () => {
  const tracks = [
    track({ id: 'a', name: 'Song', artist: 'The Who', durationMs: 200_000 }),
    track({ id: 'b', name: 'Song', artist: 'Various Artists', durationMs: 200_500 }),
  ];
  const { near, weak } = findDuplicatePairs(tracks);
  assert.equal(near.length, 0);
  assert.equal(weak.length, 1);
});

test('flags a featured-artist variant as a near pair', () => {
  const tracks = [
    track({ id: 'a', name: 'Song', artist: 'A', durationMs: 200_000 }),
    track({ id: 'b', name: 'Song', artist: 'A feat. B', durationMs: 200_300 }),
  ];
  const { near } = findDuplicatePairs(tracks);
  assert.equal(near.length, 1);
});

test('produces no pairs for a clean library', () => {
  const tracks = [
    track({ id: 'a', name: 'Alpha' }),
    track({ id: 'b', name: 'Beta' }),
    track({ id: 'c', name: 'Alpha', artist: 'Other', durationMs: 100_000 }),
  ];
  const { near, weak } = findDuplicatePairs(tracks);
  assert.equal(near.length + weak.length, 0);
});

// ---- history merge ----

test('mergePlays dedupes by trackId+playedAt and sorts newest first', () => {
  const existing = [
    { trackId: 't1', playedAt: '2026-01-02T10:00:00Z' },
    { trackId: 't2', playedAt: '2026-01-01T10:00:00Z' },
  ];
  const incoming = [
    { trackId: 't1', playedAt: '2026-01-02T10:00:00Z' }, // duplicate
    { trackId: 't3', playedAt: '2026-01-03T09:00:00Z' },
    { trackId: '', playedAt: '2026-01-03T09:00:00Z' }, // invalid, dropped
  ];
  const merged = mergePlays(existing, incoming);
  assert.deepEqual(merged.map((e) => e.trackId), ['t3', 't1', 't2']);
});

test('playKey is stable', () => {
  assert.equal(playKey({ trackId: 'x', playedAt: 'y' }), 'x|y');
});

test('recentTrackIds honors the window', () => {
  const now = Date.parse('2026-01-10T00:00:00Z');
  const entries = [
    { trackId: 'recent', playedAt: '2026-01-09T12:00:00Z' },
    { trackId: 'old', playedAt: '2026-01-01T00:00:00Z' },
    { trackId: 'boundary', playedAt: '2026-01-03T00:00:00Z' }, // exactly at cutoff → included
    { trackId: 'garbage', playedAt: 'not-a-date' }, // unparseable → excluded
  ];
  const ids = recentTrackIds(entries, 7 * 24 * 3600_000, now);
  assert.ok(ids.has('recent'));
  assert.ok(ids.has('boundary'));
  assert.ok(!ids.has('old'));
  assert.ok(!ids.has('garbage'));
});

test('mergePlays caps at MAX_ENTRIES, dropping the oldest entries', () => {
  const base = Date.parse('2020-01-01T00:00:00Z');
  const existing = Array.from({ length: MAX_ENTRIES }, (_, i) => ({
    trackId: `t${i}`,
    playedAt: new Date(base + i * 60_000).toISOString(),
  }));
  const merged = mergePlays(existing, [
    { trackId: 'old', playedAt: '2019-01-01T00:00:00Z' }, // sorts last → sliced off
    { trackId: 'new', playedAt: '2026-12-01T00:00:00Z' }, // sorts first → survives
  ]);
  assert.equal(merged.length, MAX_ENTRIES);
  assert.ok(!merged.some((e) => e.trackId === 'old'));
  assert.equal(merged[0].trackId, 'new');
});

test('mergePlays dedupes repeated entries inside one incoming batch', () => {
  const merged = mergePlays([], [
    { trackId: 't1', playedAt: '2026-01-01T00:00:00Z' },
    { trackId: 't1', playedAt: '2026-01-01T00:00:00Z' }, // duplicate within batch
    { trackId: 't1', playedAt: '2026-01-01T00:00:01Z' },
  ]);
  assert.equal(merged.length, 2);
});

// ---- chunk ----

test('chunk splits into batches', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 40), []);
  assert.equal(chunk(new Array(100).fill(0), 40).length, 3);
});

test('chunk rejects non-positive sizes (would loop forever)', () => {
  assert.throws(() => chunk([1, 2], 0), /positive/);
  assert.throws(() => chunk([1, 2], -3), /positive/);
});

// ---- randomSample ----

test('randomSample returns the right count without duplicates', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const picked = randomSample(items, 3, () => 0.3);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked).size, 3);
  for (const p of picked) assert.ok(items.includes(p));
  assert.equal(randomSample(items, 100, () => 0.5).length, 8); // capped at pool size
  assert.deepEqual(randomSample([], 3), []);
});

// ---- lottery: balls ----

function negTrack(id: string, addedAt: string) {
  return { id, addedAt };
}

const DAY = 24 * 3600_000;
const NOW = Date.parse('2026-11-20T12:00:00Z');
const LONG_AGO = '2010-01-01T00:00:00Z'; // a like date old enough never to matter

test('neglectBalls: one ball on the first eligible day, one more per day after', () => {
  const now = Date.parse('2026-11-20T00:00:00Z');
  const tracks = [negTrack('first-day', LONG_AGO), negTrack('day-3', LONG_AGO), negTrack('day-9', LONG_AGO)];
  const lastPlayed = new Map([
    ['first-day', '2026-11-13T00:00:00Z'], // window ends exactly now
    ['day-3', '2026-11-11T00:00:00Z'], // window ended 2 days ago
    ['day-9', '2026-11-05T00:00:00Z'], // window ended 8 days ago
  ]);
  const balls = neglectBalls(tracks, lastPlayed, 7 * DAY, now);
  assert.equal(balls.get('first-day'), 1);
  assert.equal(balls.get('day-3'), 3);
  assert.equal(balls.get('day-9'), 9);
});

test('neglectBalls: a song liked after its window ended counts from the like date', () => {
  const tracks = [negTrack('late-like', '2026-11-18T00:00:00Z')]; // liked 2.5 days ago
  const lastPlayed = new Map([['late-like', '2026-10-01T00:00:00Z']]); // window ended Oct 8
  assert.equal(neglectBalls(tracks, lastPlayed, 7 * DAY, NOW).get('late-like'), 3);
});

test('neglectBalls: never-played songs count from the like date, capped at the most neglected played song + 1', () => {
  const tracks = [
    negTrack('played', LONG_AGO),
    negTrack('never-new', '2026-11-18T00:00:00Z'), // under the cap on its own
    negTrack('never-old', '2015-01-01T00:00:00Z'), // thousands of days: capped
  ];
  const lastPlayed = new Map([['played', '2026-11-05T00:00:00Z']]); // 9 balls
  const balls = neglectBalls(tracks, lastPlayed, 7 * DAY, NOW);
  assert.equal(balls.get('played'), 9);
  assert.equal(balls.get('never-new'), 3);
  assert.equal(balls.get('never-old'), 10);
});

test('neglectBalls: with no recorded plays there is no cap, so older likes weigh more', () => {
  const tracks = [negTrack('old', '2026-11-01T00:00:00Z'), negTrack('new', '2026-11-19T00:00:00Z')];
  const balls = neglectBalls(tracks, new Map(), 7 * DAY, NOW);
  assert.equal(balls.get('old'), 20);
  assert.equal(balls.get('new'), 2);
});

test('neglectBalls: never fewer than one ball, even with a future or unknown date', () => {
  const tracks = [negTrack('future', '2027-01-01T00:00:00Z'), negTrack('no-date', 'not-a-date')];
  const balls = neglectBalls(tracks, new Map(), 7 * DAY, NOW);
  assert.equal(balls.get('future'), 1);
  assert.equal(balls.get('no-date'), 1);
});

// ---- plays of another copy of the same recording ----

const ORIGINAL = track({ id: 'orig', name: 'Blinded by the Light', artist: 'Manfred Mann', durationMs: 240_000 });
const REMASTER = track({
  id: 'rem',
  name: 'Blinded by the Light - 2011 Remaster',
  artist: 'Manfred Mann',
  durationMs: 241_200,
});
const COMPILATION = track({
  id: 'comp',
  name: 'Blinded by the Light',
  artist: 'Various Artists',
  durationMs: 240_300,
});
const LIVE = track({ id: 'live', name: 'Blinded by the Light - Live', artist: 'Manfred Mann', durationMs: 300_000 });
const OTHER = track({ id: 'other', name: 'Other Song', artist: 'Someone', durationMs: 100_000 });

/** A play as syncHistory stores it; `withDetails: false` gives an older entry. */
function play(of: LikedTrack, playedAt: string, withDetails = true): PlayEntry {
  return withDetails
    ? { trackId: of.id, playedAt, name: of.name, artist: of.artist, durationMs: of.durationMs }
    : { trackId: of.id, playedAt };
}

test('sameRecording: a remaster or a compilation copy is the same recording', () => {
  assert.ok(sameRecording(REMASTER, ORIGINAL));
  assert.ok(sameRecording(COMPILATION, ORIGINAL));
  // An unknown length on either side is not held against it.
  assert.ok(sameRecording({ ...REMASTER, durationMs: 0 }, ORIGINAL));
  assert.ok(sameRecording(REMASTER, { ...ORIGINAL, durationMs: 0 }));
});

test('sameRecording: another length, title or artist is another recording', () => {
  assert.ok(!sameRecording(LIVE, ORIGINAL));
  assert.ok(!sameRecording({ ...LIVE, name: 'Do Wah Diddy Diddy', durationMs: 240_000 }, ORIGINAL));
  // Springsteen wrote it; that doesn't make his recording the same one.
  assert.ok(!sameRecording({ ...LIVE, name: 'Blinded by the Light', artist: 'Bruce Springsteen' }, ORIGINAL));
  // No artist on either side is no evidence of anything.
  assert.ok(!sameRecording({ ...COMPILATION, artist: '' }, { ...ORIGINAL, artist: '' }));
});

test('sameRecording: a "Various Artists" credit stands in for the real artist on either side', () => {
  assert.ok(sameRecording(COMPILATION, ORIGINAL));
  assert.ok(sameRecording({ ...COMPILATION, artist: 'Manfred Mann' }, { ...ORIGINAL, artist: 'Various Artists' }));
});

test('mergePlays keeps the track details stored with a play', () => {
  const [kept] = mergePlays([], [play(REMASTER, '2026-12-20T10:00:00Z')]);
  assert.equal(kept.name, REMASTER.name);
  assert.equal(kept.artist, REMASTER.artist);
  assert.equal(kept.durationMs, REMASTER.durationMs);
});

test('lastPlayedByRecording counts a play of a remaster as a play of the liked original', () => {
  const last = lastPlayedByRecording([ORIGINAL, OTHER], [play(REMASTER, '2026-12-20T10:00:00Z')]);
  assert.equal(last.get('orig'), '2026-12-20T10:00:00Z');
  assert.equal(last.get('rem'), '2026-12-20T10:00:00Z'); // its own id is kept too
  assert.ok(!last.has('other'));
});

test('lastPlayedByRecording keeps the latest play across all versions', () => {
  const entries = [
    play(REMASTER, '2026-12-10T10:00:00Z'),
    play(ORIGINAL, '2026-12-18T10:00:00Z'), // by id: newest so far
    play(COMPILATION, '2026-12-15T10:00:00Z'),
  ];
  assert.equal(lastPlayedByRecording([ORIGINAL], entries).get('orig'), '2026-12-18T10:00:00Z');
  entries[1].playedAt = '2026-12-12T10:00:00Z'; // now the compilation play is the newest
  assert.equal(lastPlayedByRecording([ORIGINAL], entries).get('orig'), '2026-12-15T10:00:00Z');
});

test('lastPlayedByRecording: plays stored without track details match by id only', () => {
  const last = lastPlayedByRecording([ORIGINAL], [play(REMASTER, '2026-12-20T10:00:00Z', false)]);
  assert.ok(!last.has('orig'));
  assert.equal(last.get('rem'), '2026-12-20T10:00:00Z');
});

test('lastPlayedByRecording gives both liked copies of one recording the play', () => {
  const secondCopy = track({ id: 'dup', name: 'Blinded by the Light', artist: 'Manfred Mann', durationMs: 240_100 });
  const last = lastPlayedByRecording([ORIGINAL, secondCopy], [play(REMASTER, '2026-12-20T10:00:00Z')]);
  assert.equal(last.get('orig'), '2026-12-20T10:00:00Z');
  assert.equal(last.get('dup'), '2026-12-20T10:00:00Z');
});

test('unplayedLiked leaves out a liked song whose other version was played in the window', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const week = 7 * DAY;
  assert.deepEqual(unplayedLiked([ORIGINAL, OTHER], [play(REMASTER, '2026-12-24T10:00:00Z')], week, now).map((t) => t.id), ['other']);
  // Outside the window it is a candidate again, and a live take never counted.
  assert.equal(unplayedLiked([ORIGINAL, OTHER], [play(REMASTER, '2026-12-01T10:00:00Z')], week, now).length, 2);
  assert.equal(unplayedLiked([ORIGINAL, OTHER], [play(LIVE, '2026-12-24T10:00:00Z')], week, now).length, 2);
});

// ---- lottery: the draw ----

// Deterministic PRNG (mulberry32), so the statistical check below can't flake.
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// "a1", "a2", "b1"… → items in group A, A, B…: the first letter is the group.
function inGroups(...ids: string[]): { id: string; g: string }[] {
  return ids.map((id) => ({ id, g: id[0].toUpperCase() }));
}

test('weightedSample returns the right count without duplicates', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const { picked, largestGroup } = weightedSample(items, () => 1, 3, () => 0.3);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked).size, 3);
  for (const p of picked) assert.ok(items.includes(p));
  assert.equal(largestGroup, 0); // no limit given, so nothing was counted
  assert.equal(weightedSample(items, () => 1, 100, () => 0.5).picked.length, 8); // capped at pool size
  assert.deepEqual(weightedSample([], () => 1, 3).picked, []);
  assert.deepEqual(weightedSample(items, () => 1, 0).picked, []);
  assert.deepEqual(weightedSample(items, () => 1, -1).picked, []);
});

test('weightedSample draws the heaviest item first', () => {
  // A constant rand() makes a key depend only on its weight, so draw order is weight order.
  const weight: Record<string, number> = { light: 1, mid: 5, heavy: 100 };
  const { picked } = weightedSample(['light', 'heavy', 'mid'], (s) => weight[s], 3, () => 0.5);
  assert.deepEqual(picked, ['heavy', 'mid', 'light']);
});

test('weightedSample gives heavy items a larger share of the sample', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ w: i < 20 ? 9 : 1 }));
  let heavy = 0;
  const rounds = 200;
  for (let round = 1; round <= rounds; round++) {
    heavy += weightedSample(items, (t) => t.w, 20, seeded(round)).picked.filter((t) => t.w === 9).length;
  }
  const share = heavy / (rounds * 20);
  // Equal odds would give 0.5; this setup measures about 0.82. A range rather
  // than an exact number: the point is the direction and rough size of the
  // effect, not the precise odds.
  assert.ok(share > 0.75 && share < 1, `heavy share of the sample was ${share}`);
});

test('weightedSample never draws an item without a ball', () => {
  const { picked } = weightedSample(['x', 'y', 'z'], (s) => (s === 'y' ? 0 : 1), 3, () => 0.5);
  assert.deepEqual(picked, ['x', 'z']);
});

test('weightedSample respects the per-group limit', () => {
  // Constant rand() with equal weights: draw order is the input order.
  const items = inGroups('a1', 'a2', 'a3', 'b1', 'b2', 'c1');
  const { picked, largestGroup } = weightedSample(items, () => 1, 5, () => 0.5, { max: 2, groupOf: (t) => t.g });
  assert.deepEqual(picked.map((t) => t.id), ['a1', 'a2', 'b1', 'b2', 'c1']); // a3 is passed over
  assert.equal(largestGroup, 2); // the limit held
});

test('weightedSample skips past a capped group to the next-drawn items', () => {
  const items = [
    { id: 'a1', w: 100 },
    { id: 'a2', w: 90 },
    { id: 'a3', w: 80 },
    { id: 'b1', w: 1 },
  ];
  const { picked } = weightedSample(items, (t) => t.w, 3, () => 0.5, { max: 2, groupOf: (t) => t.id[0] });
  assert.deepEqual(picked.map((t) => t.id), ['a1', 'a2', 'b1']);
});

test("weightedSample raises the limit when the groups alone can't fill the sample", () => {
  const items = inGroups('a1', 'a2', 'a3', 'b1', 'b2', 'b3');
  const { picked, largestGroup } = weightedSample(items, () => 1, 6, () => 0.5, { max: 2, groupOf: (t) => t.g });
  // Two from each group first, then the leftovers once the limit rises.
  assert.deepEqual(picked.map((t) => t.id), ['a1', 'a2', 'b1', 'b2', 'a3', 'b3']);
  // Above the limit asked for, so the caller can report the raise.
  assert.equal(largestGroup, 3);
});

test('weightedSample with a limit of 0 applies none', () => {
  const items = inGroups('a1', 'a2', 'a3', 'b1');
  const { picked, largestGroup } = weightedSample(items, () => 1, 3, () => 0.5, { max: 0, groupOf: (t) => t.g });
  assert.deepEqual(picked.map((t) => t.id), ['a1', 'a2', 'a3']);
  assert.equal(largestGroup, 0);
});

test('weightedSample ignores a limit that has nothing to group by', () => {
  const items = inGroups('a1', 'a2', 'a3', 'a4');
  const { picked, largestGroup } = weightedSample(items, () => 1, 3, () => 0.5, { max: 2 });
  assert.deepEqual(picked.map((t) => t.id), ['a1', 'a2', 'a3']);
  assert.equal(largestGroup, 0);
});

test('artistKey groups name variants of one artist and keeps blank artists apart', () => {
  assert.equal(
    artistKey({ id: '1', artist: 'Radiohead' }),
    artistKey({ id: '2', artist: 'RADIOHEAD feat. Someone' }),
  );
  assert.equal(artistKey({ id: '3', artist: '!!!' }), artistKey({ id: '4', artist: ' !!! ' })); // no letters to normalize
  assert.notEqual(artistKey({ id: '1', artist: '' }), artistKey({ id: '2', artist: '' }));
});

test('randomSample returns empty for zero or negative size', () => {
  assert.deepEqual(randomSample([1, 2, 3], 0), []);
  assert.deepEqual(randomSample([1, 2, 3], -1), []);
});

// ---- mapSavedTrack (pure wire→domain mapper) ----

function savedItem(partial: Partial<SavedTrackPageItem['track']> = {}): SavedTrackPageItem {
  return {
    added_at: '2026-01-01T00:00:00Z',
    track: {
      id: 'x',
      uri: 'spotify:track:x',
      name: 'Song',
      is_local: false,
      album: { name: 'Album', release_date: '2020-03-05', images: [{ url: 'big.jpg' }] },
      artists: [{ name: 'A' }],
      duration_ms: 200_000,
      ...partial,
    },
  };
}

test('mapSavedTrack drops local files and id-less entries', () => {
  assert.equal(mapSavedTrack(savedItem({ id: null })), null);
  assert.equal(mapSavedTrack(savedItem({ is_local: true })), null);
});

test('mapSavedTrack maps missing artist/images/release date defensively', () => {
  const t = mapSavedTrack(savedItem({ artists: [], album: { name: 'A', release_date: '', images: [] } }));
  assert.ok(t);
  assert.equal(t.artist, '');
  assert.equal(t.imageUrl, null);
  assert.equal(t.releaseYear, '');
  assert.equal(t.uri, 'spotify:track:x');
});

test('mapSavedTrack takes the largest image and trims the release year', () => {
  const t = mapSavedTrack(
    savedItem({ album: { name: 'A', release_date: '1999-12-31', images: [{ url: 'big' }, { url: 'small' }] } }),
  );
  assert.ok(t);
  assert.equal(t.imageUrl, 'big');
  assert.equal(t.releaseYear, '1999');
});

// ---- playlist link parsing ----

test('parsePlaylistRef accepts links, share links, URIs and bare ids', () => {
  const id = '7DXw12o5mskRLlc3HbGKEa';
  assert.equal(parsePlaylistRef(`https://open.spotify.com/playlist/${id}`), id);
  assert.equal(parsePlaylistRef(`https://open.spotify.com/playlist/${id}?si=abc123`), id);
  assert.equal(parsePlaylistRef(`  https://open.spotify.com/intl-de/playlist/${id}?utm_source=copy  `), id);
  assert.equal(parsePlaylistRef(`open.spotify.com/playlist/${id}`), id);
  assert.equal(parsePlaylistRef(`spotify:playlist:${id}`), id);
  assert.equal(parsePlaylistRef(id), id);
});

test('parsePlaylistRef rejects anything that is not a playlist reference', () => {
  assert.equal(parsePlaylistRef(''), null);
  assert.equal(parsePlaylistRef('   '), null);
  assert.equal(parsePlaylistRef('https://open.spotify.com/album/' + '7DXw12o5mskRLlc3HbGKEa'), null);
  assert.equal(parsePlaylistRef('spotify:album:7DXw12o5mskRLlc3HbGKEa'), null);
  assert.equal(parsePlaylistRef('not a link'), null);
  assert.equal(parsePlaylistRef('https://example.com/no-playlist-here'), null);
});

// ---- which playlist to manage ----

const NAME = 'Not Recently Played';
const ME = 'user-me';

function playlist(id: string, overrides: Partial<PlaylistCandidate> = {}): PlaylistCandidate {
  return {
    id,
    name: NAME,
    description: MANAGED_DESCRIPTION,
    ownerId: ME,
    url: `https://open.spotify.com/playlist/${id}`,
    trackTotal: 50,
    ...overrides,
  };
}

test('a single playlist this app created is adopted', () => {
  const r = decidePlaylist([playlist('a'), playlist('b', { name: 'Roadtrip' })], NAME, ME);
  assert.equal(r.kind, 'resolved');
  assert.ok(r.kind === 'resolved');
  assert.equal(r.playlist.id, 'a');
});

test('the same playlist found by two sources counts once', () => {
  const r = decidePlaylist([playlist('a'), playlist('a')], NAME, ME);
  assert.equal(r.kind, 'resolved');
});

test('several app-created playlists with the name: ask, never guess', () => {
  const r = decidePlaylist([playlist('a'), playlist('b'), playlist('c')], NAME, ME);
  assert.ok(r.kind === 'ambiguous');
  assert.deepEqual(r.candidates.map((c) => c.id).sort(), ['a', 'b', 'c']);
});

test('a playlist the app did not create is never adopted on its own', () => {
  const r = decidePlaylist([playlist('mine', { description: 'hand-made' })], NAME, ME);
  assert.ok(r.kind === 'unmanaged');
  assert.equal(r.candidates[0].id, 'mine');
});

test("another account's playlist or another name is ignored", () => {
  const r = decidePlaylist(
    [playlist('theirs', { ownerId: 'someone-else' }), playlist('other', { name: NAME + ' 2' })],
    NAME,
    ME,
  );
  assert.equal(r.kind, 'none');
});

test('an app-created match wins over unrelated same-name playlists', () => {
  const r = decidePlaylist([playlist('handmade', { description: '' }), playlist('app')], NAME, ME);
  assert.ok(r.kind === 'resolved');
  assert.equal(r.playlist.id, 'app');
});

test('nothing matches', () => {
  assert.equal(decidePlaylist([], NAME, ME).kind, 'none');
});

console.log(`\n${passed} tests passed`);
