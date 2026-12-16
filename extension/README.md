# LUMEN Chrome extension (MVP)

Notices when you watch a movie on any site (a `<video>` longer than 60 minutes)
and offers to track it in LUMEN: mark as watched, remind later, or rate it when
the movie ends.

## Build

```bash
cd extension
cp .env.example .env        # set VITE_API_URL to your backend (default http://localhost:3000)
npm install
npm run build               # -> dist/
```

`VITE_API_URL` is baked into the build and becomes the only entry in the
manifest's `host_permissions`. Rebuild after changing it.

## Load in Chrome

1. Open `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** -> select `extension/dist`.
3. Copy the extension ID shown on the card and set it on the backend:
   `CHROME_EXTENSION_ID=<id>` in `movie-backend/.env`, then restart the backend
   (adds `chrome-extension://<id>` to CORS).
4. Click the LUMEN icon in the toolbar and log in with your LUMEN account.

After code changes: `npm run build`, then the reload button on the extension card,
then reload the open tabs.

## Firefox / Zen (and other Gecko browsers)

```bash
npm run build:firefox       # -> dist-firefox/ (MV3 with background "scripts" + gecko id)
npm run lint:firefox        # Mozilla's add-on linter, same checks as addons.mozilla.org
npm run package:firefox     # -> artifacts/*.zip to upload to addons.mozilla.org
```

- Test without signing: `about:debugging` -> *This Firefox* (in Zen: *This Zen*) ->
  **Load Temporary Add-on** -> pick `dist-firefox/manifest.json`. It is removed
  when the browser restarts.
- The add-on ID (`browser_specific_settings.gecko.id`) defaults to
  `lumen@movietracker.ink` and can be overridden with `VITE_GECKO_ID`. It
  is permanent once uploaded to AMO.
- If Firefox didn't grant site access at install, the popup shows an
  **Allow access** button.
- No backend change is needed: Firefox doesn't apply CORS to background requests
  to hosts in `host_permissions` (the `moz-extension://` origin is random per
  install, so `CHROME_EXTENSION_ID` doesn't apply there).
- AMO asks for the source code because the build is bundled: upload a zip of
  this folder without `node_modules`, `dist*` and `artifacts`, e.g.
  `git archive -o lumen-extension-source.zip HEAD:extension`.

## How it works

- **Content script** (`src/content`, every frame): finds `<video>` elements
  (also ones added later), and reports only `{duration}` once a video is longer
  than `MIN_MOVIE_DURATION_SECONDS`, plus "finished" at 90% / `ended`. It never
  touches `chrome.storage` or the network.
- **Background worker** (`src/background.ts`): joins frames by `tabId`. After a
  long video is reported it asks the **top frame** for metadata (JSON-LD Movie ->
  `og:title` -> `h1` -> `document.title`), calls `POST /api/movies/resolve` with
  the raw title + hostname only, and tells the top frame to show the overlay.
  Pages with JSON-LD `TVEpisode`/`TVSeries` are skipped.
- **Overlay** (`src/content/overlay.ts`): closed Shadow DOM card at the top of the
  page. A movie is offered at most once per tab.
- **Remind me later**: `chrome.alarms` (2 h) -> notification -> click opens
  `rate.html` in a small window.
- **Auth**: access + refresh tokens in `chrome.storage.local`; the backend gets
  `X-Client-Platform: extension` and returns the refresh token in the body. The
  15-minute access token is refreshed automatically.
- **Popup**: login/logout and "Disable on this site" (applies after a page reload).

Tunables live in `src/config.ts`.

## Manual test

1. Backend running, extension loaded, logged in via the popup.
2. Open a page with a full-length movie (a site whose title/og:title names the
   movie, e.g. "Дюна (2021) дивитися онлайн"). Start playback.
3. Within a few seconds of the player loading, a card appears at the top:
   "Looks like you're watching Dune (2021)".
   - **Not this movie** -> pick an alternative or "None of these".
   - **Mark as watched** -> check LUMEN web: the movie is under Watched.
   - **Remind me later** -> in `chrome://extensions` -> *service worker* ->
     DevTools console run `chrome.alarms.getAll()` to see the alarm. To test the
     notification right away: `chrome.alarms.create('remind:<tmdbId>', { delayInMinutes: 0.1 })`.
4. Seek to ~92% of the video -> the rating card (1-10) appears; pick a rating ->
   it shows up in LUMEN with that rating.
5. Reload the same page -> no card again (same movie, same tab).
6. Popup -> "Disable on <site>" -> reload -> nothing happens on that site.
7. Trailers / videos under 60 minutes and TV-episode pages never trigger the card.

Debugging: background logs are in the service worker DevTools
(`chrome://extensions` -> "service worker"); content script logs are in the
page's DevTools console.
