export function chunk<T>(arr: T[], size: number): T[][] {
  if (size <= 0) throw new Error('chunk size must be positive');
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export interface NeglectItem {
  id: string;
  addedAt: string;
}

const DAY_MS = 24 * 60 * 60_000;

/** Partial Fisher–Yates: `size` random items (no duplicates), order shuffled. */
export function randomSample<T>(items: readonly T[], size: number, rand: () => number = Math.random): T[] {
  const arr = items.slice();
  const n = Math.min(Math.max(0, size), arr.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rand() * (arr.length - i));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, n);
}

/**
 * Lottery balls per track. Neglect is counted from the later of the day the
 * track was liked and the day it stopped counting as recently played
 * (`windowMs` after its last recorded play): one ball on that first day, one
 * more per whole day after. Tracks with no recorded play are capped at one
 * more than the most neglected track that has one, because the history can't
 * prove a longer neglect than that. With no recorded plays at all there is no
 * cap and days since liked decide.
 */
export function neglectBalls<T extends NeglectItem>(
  tracks: readonly T[],
  lastPlayedByTrack: ReadonlyMap<string, string>,
  windowMs: number,
  now = Date.now(),
): Map<string, number> {
  interface Start {
    hasPlay: boolean;
    fromPlay: number | null;
    fromLike: number | null;
  }
  // An unknown date is null rather than 0 or -Infinity on purpose: the helper
  // below needs to tell "no date" (nothing proven) from "a very old date".
  const starts = tracks.map((t): Start => {
    const lastMs = Date.parse(lastPlayedByTrack.get(t.id) ?? '');
    const likedMs = Date.parse(t.addedAt);
    return {
      hasPlay: !Number.isNaN(lastMs),
      fromPlay: Number.isNaN(lastMs) ? null : lastMs + windowMs,
      fromLike: Number.isNaN(likedMs) ? null : likedMs,
    };
  });
  const daysSince = (s: Start): number => {
    const latest = Math.max(s.fromPlay ?? -Infinity, s.fromLike ?? -Infinity);
    // No known date proves no neglect, but the track still gets its one ball.
    if (latest === -Infinity) return 1;
    return Math.max(1, Math.floor((now - latest) / DAY_MS) + 1);
  };

  let playedMax = 0;
  starts.forEach((s) => {
    if (s.hasPlay) playedMax = Math.max(playedMax, daysSince(s));
  });
  const cap = playedMax > 0 ? playedMax + 1 : Infinity;

  const balls = new Map<string, number>();
  tracks.forEach((t, i) => balls.set(t.id, Math.min(cap, daysSince(starts[i]))));
  return balls;
}

export interface SampleLimits<T> {
  /** Most items one group may contribute; 0 (or omitted) means no limit. */
  max?: number;
  /** Needed for `max` to apply: with nothing to group by, no limit is set. */
  groupOf?: (item: T) => string;
}

export interface WeightedSample<T> {
  /** The drawn items, in draw order. */
  picked: T[];
  /** Picks from the largest group. Above `max` when the limit had to rise. */
  largestGroup: number;
}

/**
 * Weighted sample without replacement, in draw order. Each item gets the key
 * log(u) / weight for a uniform u, and sorting by key gives exactly the order
 * of drawing balls from a hopper one at a time, in one pass and a sort.
 * Items without a positive weight have no ball and are never drawn.
 *
 * Items are taken in draw order unless their group already has `max` picks.
 * If that leaves the sample short, the limit is raised by one and the walk
 * repeats, so the sample still reaches `size` (or all items) whenever enough
 * items exist. `largestGroup` lets the caller report a raised limit instead
 * of the one it asked for.
 */
export function weightedSample<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  size: number,
  rand: () => number = Math.random,
  limits: SampleLimits<T> = {},
): WeightedSample<T> {
  const max = limits.max ?? 0;
  const capped = max > 0 && limits.groupOf !== undefined;
  const groupOf = limits.groupOf ?? (() => '');
  const keyed: { item: T; key: number; group: string }[] = [];
  for (const item of items) {
    const w = weightOf(item);
    if (!(w > 0) || !Number.isFinite(w)) continue;
    keyed.push({ item, key: Math.log(1 - rand()) / w, group: capped ? groupOf(item) : '' });
  }
  const n = Math.min(Math.max(0, Math.floor(size)), keyed.length);
  if (n === 0) return { picked: [], largestGroup: 0 };
  // Bigger key = drawn sooner. Equal keys keep their input order, which only
  // happens with a constant rand(), as in the tests; a real one gives every
  // item its own key.
  keyed.sort((a, b) => (b.key > a.key ? 1 : b.key < a.key ? -1 : 0));

  const perGroup = new Map<string, number>();
  const taken = new Array<boolean>(keyed.length).fill(false);
  const picked: T[] = [];
  let limit = max;
  while (picked.length < n) {
    for (let i = 0; i < keyed.length && picked.length < n; i++) {
      if (taken[i]) continue;
      const { item, group } = keyed[i];
      if (capped && (perGroup.get(group) ?? 0) >= limit) continue;
      taken[i] = true;
      picked.push(item);
      perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
    }
    // A group that hit the limit may contribute one more on the next walk, so
    // every walk that leaves anything unpicked takes at least one more item.
    limit += 1;
  }
  // Nothing was counted against a limit, so there is no group size to report.
  const largestGroup = capped ? Math.max(0, ...perGroup.values()) : 0;
  return { picked, largestGroup };
}
