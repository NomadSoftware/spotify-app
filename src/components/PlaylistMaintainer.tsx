import { useEffect, useMemo, useState } from 'react';
import {
  adoptManagedPlaylist,
  createManagedPlaylist,
  replacePlaylistItems,
  resolveManagedPlaylist,
} from '../lib/playlist';
import type { PlaylistCandidate, Resolution, UnresolvedReason } from '../lib/playlistCore';
import { artistKey, lastPlayedByRecording, notPlayedSince, unplayedLiked } from '../lib/duplicates';
import { loadHistory, loadPlayedTracks, onHistoryChanged, recentTrackIds } from '../lib/history';
import { neglectBalls, randomSample, weightedSample } from '../lib/util';
import { getLikedTracks } from '../lib/likedCache';
import type { LikedTrack, PlayEntry } from '../lib/types';

const SETTINGS_KEY = 'sp.playlist.settings';

/** How the lottery weights candidates: by days unplayed, or one ball each. */
type Weighting = 'neglect' | 'equal';

interface Settings {
  name: string;
  size: number;
  windowDays: number;
  weighting: Weighting;
  maxPerArtist: number;
  lastRefreshTs: number;
}

/** Set when looking for the playlist didn't settle on exactly one. */
interface Unresolved {
  reason: UnresolvedReason;
  candidates: PlaylistCandidate[];
}

const DEFAULTS: Settings = {
  name: 'Not Recently Played',
  size: 50,
  windowDays: 7,
  weighting: 'neglect',
  maxPerArtist: 2,
  lastRefreshTs: 0,
};

function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<Settings> & { neglectFirst?: unknown }) : {};
    // Clamp/validate: a stale or hand-edited blob must not feed bad values
    // into the sliders or the selection logic.
    // neglectFirst is the checkbox that `weighting` replaced: its on/off
    // carries across, so an existing install keeps the choice it made.
    const legacy: Weighting | undefined =
      typeof parsed.neglectFirst === 'boolean' ? (parsed.neglectFirst ? 'neglect' : 'equal') : undefined;
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : DEFAULTS.name,
      size: clampNumber(parsed.size, 10, 200, DEFAULTS.size),
      windowDays: clampNumber(parsed.windowDays, 1, 30, DEFAULTS.windowDays),
      weighting:
        parsed.weighting === 'neglect' || parsed.weighting === 'equal'
          ? parsed.weighting
          : (legacy ?? DEFAULTS.weighting),
      maxPerArtist: clampNumber(parsed.maxPerArtist, 0, 4, DEFAULTS.maxPerArtist),
      lastRefreshTs: clampNumber(parsed.lastRefreshTs, 0, Number.MAX_SAFE_INTEGER, 0),
    };
  } catch (err) {
    console.error('[settings] failed to parse stored settings — using defaults', err);
    return DEFAULTS;
  }
}

export default function PlaylistMaintainer() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [liked, setLiked] = useState<LikedTrack[] | null>(null);
  const [history, setHistory] = useState<PlayEntry[]>(() => loadHistory());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playlistUrl, setPlaylistUrl] = useState<string | null>(null);
  // A playlist only becomes usable by being found or explicitly chosen —
  // looking for it never creates one. `unresolved` holds the question to ask
  // when that lookup didn't settle on exactly one.
  const [unresolved, setUnresolved] = useState<Unresolved | null>(null);

  // Persist settings in an effect, not inside the state updater: updaters
  // must stay pure (StrictMode double-invokes them, and a quota throw there
  // would crash the React tree).
  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (err) {
      console.error('[settings] persist failed', err);
    }
  }, [settings]);

  const update = (patch: Partial<Settings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  };

  const applyResolution = (r: Resolution): void => {
    if (r.kind === 'resolved') {
      setUnresolved(null);
      setPlaylistUrl(r.playlist.url);
      return;
    }
    setUnresolved({ reason: r.kind, candidates: 'candidates' in r ? r.candidates : [] });
  };

  // Find the playlist by name before anything else.
  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    resolveManagedPlaylist(settings.name)
      .then((r) => {
        if (!cancelled) applyResolution(r);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void getLikedTracks(false)
      .then((c) => setLiked(c.tracks))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  // Follow history syncs, so the stats below don't freeze at the numbers from
  // when this tab was opened.
  useEffect(() => onHistoryChanged(() => setHistory(loadHistory())), []);

  const windowMs = settings.windowDays * 24 * 60 * 60_000;
  const recent = useMemo(() => recentTrackIds(history, windowMs), [history, windowMs]);
  // Track details and the candidate count both follow the history, so they are
  // worked out when it changes rather than on every keystroke. Counted the way
  // the refresh counts: a play of another copy of the same recording counts
  // as a play of the liked one.
  const details = useMemo(() => loadPlayedTracks(), [history]);
  const candidates = useMemo(
    () => (liked ? unplayedLiked(liked, history, windowMs, details) : []),
    [liked, history, windowMs, details],
  );

  const refreshPlaylist = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const r = await resolveManagedPlaylist(settings.name);
      if (r.kind !== 'resolved') {
        applyResolution(r); // asks the user which playlist to use
        return;
      }
      const playlist = r.playlist;
      // Fresh history and track details at refresh time, not the mount-time snapshot.
      const historyNow = loadHistory();
      // A play of another copy of the same recording (a remaster, a
      // compilation track) counts as a play of the liked one, for the window
      // and for the days-unplayed weighting alike.
      const detailsNow = loadPlayedTracks();
      const lastPlayed = lastPlayedByRecording(liked ?? [], historyNow, detailsNow);
      const pool = notPlayedSince(liked ?? [], lastPlayed, Date.now() - windowMs);

      // Every candidate is in the hopper; the weighting only decides how many
      // balls it holds. Draw order favours the most neglected, so the picks
      // are shuffled to keep the playlist's order random.
      const balls = settings.weighting === 'neglect' ? neglectBalls(pool, lastPlayed, windowMs) : null;
      const { picked: drawn, largestGroup } = weightedSample(
        pool,
        (t) => balls?.get(t.id) ?? 1,
        settings.size,
        Math.random,
        { max: settings.maxPerArtist, groupOf: artistKey },
      );
      const picked = randomSample(drawn, drawn.length);
      await replacePlaylistItems(playlist.id, picked.map((t) => t.uri));
      update({ lastRefreshTs: Date.now() });
      setPlaylistUrl(playlist.url);
      setUnresolved(null);
      // The limit rises when the other candidates can't fill the playlist, so
      // report what happened rather than what the slider says.
      const perArtist =
        settings.maxPerArtist === 0
          ? ''
          : largestGroup <= settings.maxPerArtist
            ? `, at most ${settings.maxPerArtist} per artist`
            : `, with the per-artist limit raised to ${largestGroup} to fill the playlist`;
      if (picked.length === 0) {
        setStatus('No candidates available — every liked song was played within the window.');
      } else if (settings.weighting === 'neglect') {
        setStatus(
          `Playlist "${playlist.name}" updated with ${picked.length} song(s), weighted by days unplayed${perArtist}.`,
        );
      } else {
        setStatus(
          `Playlist "${playlist.name}" updated with ${picked.length} random song(s) not played in the last ${settings.windowDays} day(s)${perArtist}.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const searchAgain = async () => {
    setBusy(true);
    setError(null);
    try {
      applyResolution(await resolveManagedPlaylist(settings.name));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const useExisting = async (ref: string) => {
    setBusy(true);
    try {
      const playlist = await adoptManagedPlaylist(ref);
      setUnresolved(null);
      setPlaylistUrl(playlist.url);
      setStatus(`Now keeping "${playlist.name}" updated.`);
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    try {
      const playlist = await createManagedPlaylist(settings.name);
      setUnresolved(null);
      setPlaylistUrl(playlist.url);
      setStatus(`Created "${playlist.name}".`);
      // Fill the new playlist right away. This used to ride on the auto-refresh
      // that fired when the tab opened; now it's part of the explicit create.
      if (liked) await refreshPlaylist();
    } finally {
      setBusy(false);
    }
  };

  const oldestCovered = history.length > 0 ? history[history.length - 1].playedAt : null;

  return (
    <section className="card">
      <h2>Not recently played</h2>
      <p className="muted">
        Keeps a playlist filled with liked songs you haven't heard in a while. Which songs count as
        "heard" comes from the local play history — see the <strong>Play history</strong> tab for
        coverage. Hearing another copy of the same recording, such as a remaster or a compilation
        track, counts as hearing the version you liked.
      </p>

      <div className="settings-grid">
        <label>
          Playlist name
          <input
            type="text"
            value={settings.name}
            onChange={(e) => update({ name: e.target.value })}
            disabled={busy}
          />
        </label>
        <label>
          Playlist size: {settings.size}
          <input
            type="range"
            min={10}
            max={200}
            step={10}
            value={settings.size}
            onChange={(e) => update({ size: Number(e.target.value) })}
          />
        </label>
        <label>
          "Played recently" window: {settings.windowDays} day(s)
          <input
            type="range"
            min={1}
            max={30}
            value={settings.windowDays}
            onChange={(e) => update({ windowDays: Number(e.target.value) })}
          />
        </label>
        <label>
          Max per artist: {settings.maxPerArtist === 0 ? 'no limit' : settings.maxPerArtist}
          <input
            type="range"
            min={0}
            max={4}
            step={1}
            value={settings.maxPerArtist}
            onChange={(e) => update({ maxPerArtist: Number(e.target.value) })}
          />
        </label>
        <fieldset className="odds">
          <legend>Odds</legend>
          <label className="checkbox">
            <input
              type="radio"
              name="playlist-odds"
              checked={settings.weighting === 'neglect'}
              onChange={() => update({ weighting: 'neglect' })}
            />
            Weighted by neglect: the longer a song goes unplayed, the better its chances
          </label>
          <label className="checkbox">
            <input
              type="radio"
              name="playlist-odds"
              checked={settings.weighting === 'equal'}
              onChange={() => update({ weighting: 'equal' })}
            />
            Equal odds: every not-recently-played song gets one ball
          </label>
        </fieldset>
      </div>
      {settings.weighting === 'neglect' && (
        <p className="muted hint">
          A song gets 1 ball on its first day outside the window and 1 more for each day after,
          counted from the later of when you liked it and when it stopped counting as recently
          played. Songs with no recorded play get at most one ball more than the most neglected
          song that has one, so this sharpens as your history coverage grows.
        </p>
      )}
      {settings.maxPerArtist > 0 && (
        <p className="muted hint">
          "Max per artist" rises only when there aren't enough other candidates to fill the
          playlist.
        </p>
      )}

      <div className="stats">
        <Stat label="Liked songs" value={liked?.length ?? '…'} />
        <Stat label="Plays in history" value={history.length} />
        <Stat label={`Played in last ${settings.windowDays}d`} value={recent.size} />
        <Stat label="Candidates" value={liked ? candidates.length : '…'} />
      </div>
      {oldestCovered && (
        <p className="muted">
          History covers plays since {new Date(oldestCovered).toLocaleString()}; anything older is
          treated as "not played".
        </p>
      )}
      {history.length === 0 && (
        <p className="warning">
          No play history stored yet. Keep this tab open a while (or press Sync in the Play history
          tab) — until then the playlist may include songs you just heard.
        </p>
      )}

      {error && <p className="error">{error}</p>}
      {status && <p className="status">{status}</p>}
      {playlistUrl && !unresolved && (
        <p>
          <a href={playlistUrl} target="_blank" rel="noreferrer">
            Open playlist in Spotify ↗
          </a>
        </p>
      )}

      {unresolved ? (
        <PlaylistSetup
          name={settings.name}
          unresolved={unresolved}
          busy={busy}
          onUse={useExisting}
          onCreate={create}
          onSearchAgain={() => void searchAgain()}
        />
      ) : (
        <>
          <p className="muted">
            {settings.lastRefreshTs > 0
              ? `Last updated ${new Date(settings.lastRefreshTs).toLocaleString()}.`
              : 'This playlist has not been refreshed yet.'}
          </p>
          <button className="btn btn-primary" onClick={() => void refreshPlaylist()} disabled={busy || !liked}>
            {busy ? 'Working…' : 'Refresh playlist now'}
          </button>
        </>
      )}
    </section>
  );
}

function PlaylistSetup({
  name,
  unresolved,
  busy,
  onUse,
  onCreate,
  onSearchAgain,
}: {
  name: string;
  unresolved: Unresolved;
  busy: boolean;
  onUse: (ref: string) => Promise<void>;
  onCreate: () => Promise<void>;
  onSearchAgain: () => void;
}) {
  const [paste, setPaste] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);

  // Choosing and creating both fail with a message the user can act on (bad
  // link, not the owner…), so they report here rather than as a general error.
  const attempt = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const n = unresolved.candidates.length;
  const heading =
    unresolved.reason === 'ambiguous'
      ? `Which "${name}" playlist should the app keep updated?`
      : unresolved.reason === 'unmanaged'
        ? 'Use an existing playlist, or create a new one?'
        : `Couldn't find a "${name}" playlist.`;
  const body =
    unresolved.reason === 'ambiguous'
      ? `This app created ${n} playlists with that name, probably leftovers from earlier duplicates. Pick the one to keep updated — the others can be deleted in Spotify.`
      : unresolved.reason === 'unmanaged'
        ? `You have ${n} playlist${n === 1 ? '' : 's'} with that name that this app didn't create. Using one replaces its contents on every refresh.`
        : `Create one below. If you already have one, paste its Spotify link so the app updates that one instead of adding another. (The app finds its playlist by name through Spotify search, which only sees public playlists, so a private or renamed one has to be pasted.)`;

  return (
    <div className="setup-panel">
      <h3>{heading}</h3>
      <p>{body}</p>

      {n > 0 && (
        <ul className="candidate-list">
          {unresolved.candidates.map((c) => (
            <li key={c.id}>
              <span>
                {c.name} <span className="muted">· {c.trackTotal ?? '?'} tracks</span>
              </span>
              <div className="spacer" />
              <a href={c.url} target="_blank" rel="noreferrer">
                Open in Spotify ↗
              </a>
              <button className="btn" disabled={busy} onClick={() => void attempt(() => onUse(c.id))}>
                Use this one
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* With several app-made playlists to choose from, creating another is
          refused (that is how the duplicates arose), so it isn't offered. */}
      {unresolved.reason !== 'ambiguous' && (
        <>
          <button className="btn btn-primary" disabled={busy} onClick={() => void attempt(onCreate)}>
            {unresolved.reason === 'none' ? `Create "${name}"` : `Create a new "${name}"`}
          </button>

          <form
            className="paste-form"
            onSubmit={(e) => {
              e.preventDefault();
              void attempt(() => onUse(paste));
            }}
          >
            <input
              type="text"
              placeholder="…or paste a Spotify playlist link"
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              disabled={busy}
              aria-label="Spotify playlist link"
            />
            <button className="btn" type="submit" disabled={busy || !paste.trim()}>
              Use that playlist
            </button>
          </form>
        </>
      )}

      {actionError && <p className="error">{actionError}</p>}

      <p className="muted hint">
        Changed the name above? <button className="btn btn-ghost" disabled={busy} onClick={onSearchAgain}>Search again</button>
      </p>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="stat">
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}
