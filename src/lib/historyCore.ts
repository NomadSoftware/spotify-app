import type { PlayEntry } from './types';

// Cap stored entries (~15000 plays ≈ a year of heavy listening) to keep
// localStorage inside its ~5 MB budget. Each entry also carries its track's
// name, artist and length (for matching plays to liked songs), which puts a
// full cap near 2.4 MB for typical titles, 4 MB for very long ones.
export const MAX_ENTRIES = 15000;

export function playKey(e: PlayEntry): string {
  return `${e.trackId}|${e.playedAt}`;
}

export function mergePlays(existing: PlayEntry[], incoming: PlayEntry[]): PlayEntry[] {
  const seen = new Set(existing.map(playKey));
  const merged = [...existing];
  for (const e of incoming) {
    if (!e.trackId || !e.playedAt || seen.has(playKey(e))) continue;
    seen.add(playKey(e));
    merged.push(e);
  }
  merged.sort((a, b) => b.playedAt.localeCompare(a.playedAt)); // newest first
  return merged.slice(0, MAX_ENTRIES);
}

export function recentTrackIds(entries: PlayEntry[], windowMs: number, now = Date.now()): Set<string> {
  const cutoff = now - windowMs;
  const ids = new Set<string>();
  for (const e of entries) {
    if (Date.parse(e.playedAt) >= cutoff) ids.add(e.trackId);
  }
  return ids;
}
