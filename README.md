# Spotify Personal Tools

A personal, fully client-side web app for two jobs:

1. **Duplicate finder** — Spotify's "you might like" suggestions often include the
   same recording from a remastered/reissued album, so liked songs accumulate
   near-duplicates. The app pairs them up (same song, similar duration, different
   release) and lets you decide: delete A, delete B, delete both, or keep both —
   with session undo.
2. **"Not recently played" playlist** — keeps a playlist filled with liked songs
   you haven't heard in ~7 days. Spotify's API only serves your most recent ~50
   plays, so the app accumulates its own play history locally (in localStorage)
   while it's open.

No backend, no playback — just Spotify's Web API from the browser via OAuth 2.0
Authorization Code + PKCE.

## Setup

1. **Create a Spotify app** at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard).
   - Per Spotify's February 2026 rules, Development Mode requires a **Premium**
     account and allows up to **5 users** besides the owner, each added on the
     app's User Management page.
2. **Register the redirect URI** in the app settings (exact match required):

   ```
   http://127.0.0.1:5173/callback
   ```

3. **Add your Client ID**:

   ```bash
   cp .env.local.example .env.local
   # edit .env.local → VITE_SPOTIFY_CLIENT_ID=...
   ```

4. **Run** (Node 26 LTS, pnpm 11 — the version is pinned in `packageManager`
   and CI uses it automatically; `npm i -g pnpm` if you don't have it):

   ```bash
   pnpm install
   pnpm dev           # http://127.0.0.1:5173 (use 127.0.0.1, not localhost)
   pnpm test          # unit tests for the pure logic
   pnpm build         # typecheck + static build in dist/
   pnpm run deploy    # build + deploy dist/ to Cloudflare Workers (wrangler)
   ```

Open **http://127.0.0.1:5173** (Spotify deprecated `localhost` redirect URIs) and log in.

## Deploying

Deployment target is Cloudflare Workers static assets (`wrangler.jsonc`, with
`not_found_handling: "single-page-application"` so Spotify's `/callback`
redirect serves the app). First deploy: `npx wrangler login`, then
`pnpm run deploy` → live at `https://spotify-app.<account>.workers.dev`.
Bind a custom subdomain in the Cloudflare dashboard if you prefer.
(`pnpm run deploy`, not bare `pnpm deploy` — pnpm has a built-in `deploy`
command for workspaces.)

For any non-local origin you must also register its redirect URI
(`https://<host>/callback`) in the
[Spotify dashboard](https://developer.spotify.com/dashboard) — the app derives
the redirect from wherever it's served, and Spotify requires an exact match.
`VITE_SPOTIFY_CLIENT_ID` is inlined at build time, so set it in the deploy
environment when building outside this machine.

## How it works

- **Auth**: PKCE flow — no client secret, tokens in `localStorage`, auto-refresh
  with 401 force-refresh and 429 `Retry-After` backoff. Requests scopes:
  `user-library-read`, `user-library-modify` (unlike/re-like),
  `playlist-modify-private`, `user-read-recently-played` — nothing for playback.
- **Duplicates**: track names are normalized (edition markers like
  "2011 Remaster", "(Deluxe)", "Mono" are stripped; accent-insensitive), grouped
  by normalized name + artist, and pairs within a configurable duration tolerance
  (default 5s) are flagged. A lower-confidence tier catches the same song under a
  different primary artist ("Various Artists" compilations).
- **Deletions**: `DELETE /me/library` (Feb 2026 consolidated endpoint, ≤40 URIs
  per call). Undo re-likes via `PUT /me/library` — note Spotify doesn't restore
  the original "added" date.
- **Play history**: on open + every 5 minutes while the tab is open, the app pulls
  `GET /me/player/recently-played` and merges `{trackId, playedAt}` tuples into
  localStorage (deduped, newest first, capped at 15 000 entries). The name,
  artist and length of each played track is kept once per track, so a play can
  be matched to a liked copy of the same recording. Gaps accumulate
  while the tab is closed — plays older than ~24h can't be backfilled, so the
  History tab shows your coverage window honestly.
- **Playlist**: candidates = liked songs − tracks played within the window. A
  play of another copy of the same recording counts as playing the liked one:
  same title and artist (after cleanup), same kind of performance, lengths
  within 5 seconds. So a remaster or compilation track counts, while a live,
  acoustic or instrumental version or a re-record does not, however close its
  length. A version marker the rule doesn't recognize is left to the length
  check. A "Various Artists" credit stands in for the real artist. A play
  whose track is known only by its id matches by id only.
  `PUT /playlists/{id}/items` replaces the playlist's contents (≤100 URIs per
  call). Candidates are drawn as a lottery. With **Weighted by neglect**
  (default) a song gets one ball on its first day outside the window and one
  more per day after, counted from the later of its like date and the end of
  its window; songs with no recorded play are capped at one more than the most
  neglected song that has one. **Equal odds** gives every candidate one ball.
  "Max per artist" (0 to 4, default 2) limits what one artist can contribute,
  and rises only when there aren't enough other candidates.
  Refreshes only when you press "Refresh playlist now"; the tab shows when the
  playlist was last updated.
- **Which playlist gets updated**: the app finds its playlist by name. It
  looks for a playlist you own that has the configured name *and* the
  description the app writes, through `GET /search` and `GET /me/playlists`.
  Exactly one match is used; otherwise you're asked to pick one, paste a
  Spotify link, or create a new one. (Spotify's playlist listing has been
  observed to omit app-created playlists entirely, and search only covers
  public playlists, so neither alone is trusted to find it.)
  The app never creates a playlist on its own. It remembers the id it resolved
  (per Spotify user, in localStorage `sp.playlistIds`, kept across logout) so
  later refreshes don't depend on search, and keeps working if the playlist is
  renamed or made private.

## Feb 2026 API notes

This app targets the post-February-2026 Web API: playlist writes go through the
new `/items` endpoints, library changes through `/me/library`, and playlist
creation through `POST /me/playlists`. If you're reading this after Spotify
changes the API again, check the
[changelog](https://developer.spotify.com/documentation/web-api/references/changes/february-2026)
and the migration guide first.
