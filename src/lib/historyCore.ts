import type { PlayEntry, PlayedTracks } from './types';

// Cap stored entries (~15000 plays ≈ a year of heavy listening) so localStorage
// never overflows its ~5 MB budget.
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

/**
 * The played-track details still needed by `entries`. Called once the
 * history is at its cap, so the per-track table shrinks along with the
 * history it serves. `changed` is false when nothing was dropped.
 */
export function retainPlayedTracks(
  details: PlayedTracks,
  entries: readonly PlayEntry[],
): { kept: PlayedTracks; changed: boolean } {
  const wanted = new Set(entries.map((e) => e.trackId));
  const kept: PlayedTracks = {};
  let changed = false;
  for (const [id, info] of Object.entries(details)) {
    if (wanted.has(id)) kept[id] = info;
    else changed = true;
  }
  return { kept, changed };
}
