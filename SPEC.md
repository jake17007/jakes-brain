# Jake's Brain — personal iPhone app, backend on the Linux PC

Jake's Brain is Jake's personal iPhone app. It is a thin native shell (SwiftUI + WKWebView)
around a web app + JSON API that run on his Linux PC. Editing `web/` or `server/`
on the PC changes the app with no rebuild; only `ios/` changes need Xcode.

## Hosts and addresses (facts, do not invent others)

| thing | value |
|---|---|
| PC hostname | jacob-beauchamp-MS-7C02 (Ubuntu, kernel 7.0) |
| PC Tailscale IP | 100.106.249.89 |
| PC LAN IP | 192.168.1.81 |
| PC ssh alias (from the Mac) | `pcserver` (user jacob-beauchamp) |
| PC node | /home/jacob-beauchamp/.nvm/versions/node/v22.23.3/bin/node (v22.23.3) |
| PC repo path | /home/jacob-beauchamp/jakes-data-app |
| PC data dir | /home/jacob-beauchamp/jakes-data-app-data (SQLite lives here, NOT in the repo) |
| Server port | 4800 |
| Mac repo path | /Users/jacobbeauchamp/jakes-data-app |
| iOS bundle id | com.jakebeau.jakesdata |
| Apple team | 3VTHP9BHH6 (paid, Individual) |
| iPhone device selection | Set `JAKESDATA_DEVICE_UDID` locally; the pairing helper also accepts `--device`. Keep device identifiers out of Git. |

The iPhone uses `https://jakes-brain.tail7a4a30.ts.net` over ordinary internet.
The PC tunnel forwards to authenticated gateway :4801, which proxies signed-in app requests to
private :4800. No phone VPN is required. Native health discovery is public but returns only `{ok:true}`.
Native requests copy the WebKit session cookie and send the same-origin `Origin`; old private URL
caches are ignored. The desktop still uses localhost:4800.

## Repo layout

```
jakes-data-app/
  SPEC.md            this file (the contract)
  README.md          human docs: what it is, how to update, how to install on the phone
  CLAUDE.md          agent-facing rules (AGENTS.md is the same file for Codex)
  server/            Node 22, ZERO npm dependencies (node:http, node:sqlite, node:fs, node:child_process)
    index.js         entry: static files from ../web, /media + /cache, core /api routes, loads apps/*.js
    db.js            node:sqlite (DatabaseSync) open + migrations registry + settings
    router.js        register(method, pattern, handler), ':param' segments, 404/405 JSON
    http.js          sendJson/sendError, body readers, sendFile with Range support, CORS allow-list
    tools.js         ffmpeg/ffprobe resolution, execFile wrapper, concurrency-1 queue, fetchJson
    status.js        machine + service status collection
    config.json      services, tools, file roots, video channels, gpt, weather (see below)
    apps/<id>.js     one server module per app (see "Server (server/) — core contract")
  web/               plain HTML/CSS/JS, NO build step, mobile-first (390px), dark+light
    index.html  kit.js  launcher.js  styles.css  apps.json  manifest.webmanifest  icons/
    apps/<id>/       index.js + styles.css per app (see "Web (web/) — core contract")
  ios/               xcodegen project (project.yml) -> JakesData.xcodeproj (generated, gitignored)
    Jake's Brain/              Swift sources + Assets.xcassets + Info.plist
  deploy/
    jakes-data.service       systemd --user unit for the PC
    deploy.sh        Mac -> PC: commit + git push to the PC, hook restarts the service
    install-on-phone.sh   xcodegen + xcodebuild + devicectl install onto Jake's iPhone
    run-sim.sh       build + run in the booted simulator
```


## v2: a home screen inside the app

Jake's Brain v2 is a **launcher**: the first screen is an iPhone-style home screen (a grid of
app tiles + a dock). Tapping a tile opens one of Jake's own apps full-screen. Every app is a
small ES module under `web/apps/<id>/` plus (if it needs data) a server module
`server/apps/<id>.js`. Nothing native changes; the shell is a WKWebView with inline media
playback and photo/camera pickers enabled.

### The apps (ids are fixed — `web/apps.json` is written already, do not edit it)

| id | label | tile colour | what it is |
|---|---|---|---|
| `notes` | Notes | #ffcc00 | real notes: title + body, autosave, search, pin |
| `tasks` | Tasks | #5e5ce6 | the v1 checklist (the old `notes` table, renamed `tasks`); badge = open count |
| `calendar` | Calendar | white tile, red day number (like iOS) | month grid + day agenda + events |
| `jakestagram` | Jakestagram | #e1306c | private Instagram: post photos/videos from the phone, feed + grid profile, hearts |
| `jaketube` | JakeTube | #e62117 | YouTube feed of jvscholz, sentdex and Tina Huang (newest uploads, played in the app) |
| `jakegpt` | JakeGPT | #10a37f | private ChatGPT on the PC's Ollama (streaming), conversations saved |
| `habits` | Habits | #ff9f0a | daily habits, streaks, 7-day strip |
| `goals` | Goals | #6d28d9 | long-term goals: why, area, target date, milestones, check-ins, progress |
| `finances` | Finances | #047857 | net worth + chart, cash, credit-card debt, crypto, accounts and transactions from SimpleFIN Bridge (read-only) |
| `dashboard` | Dashboard | #334155 | rotating monitor with personal goals, daily activity, Instagram progress and workstreams |
| `meditation` | Meditation | #0f766e | a timer with a bell at the start and at the end (the end rings with the screen off) |
| `files` | Files | #0a84ff | read-only browser of PC folders with image/video/text preview |
| `weather` | Weather | #32ade6 | Open-Meteo forecast for a city set in Weather/Settings |
| `server` | Server | #34c759 | the v1 Home screen: PC stats + one row per service |
| `settings` | Settings | #8e8e93 | the v1 About screen + per-app settings (weather city, JakeGPT model) |

Dock (bottom, always visible on the home screen): `notes`, `jakestagram`, `jaketube`, `jakegpt`.
Grid order: `calendar`, `tasks`, `habits`, `weather`, `files`, `server`, `settings`.

## Web (web/) — core contract

```
web/
  index.html        shell: #home (launcher), #app (active app layer), #banner (offline), #toast, #sheet
  styles.css        core: launcher, nav bar, shared components, light+dark, safe areas
  kit.js            shared helpers (below) — every app imports from '../../kit.js'
  launcher.js       home screen, hash router, app lifecycle, badges, build-change reload
  apps.json         registry (fixed)
  icons/app-<id>.svg   tile glyphs: 64x64 viewBox, white strokes/fills on transparent, 2px-ish strokes,
                    simple geometric shapes (think SF Symbols), NO gradients, NO emoji, NO clip-art
  apps/<id>/index.js   export default { mount(root, ctx), unmount(), route(sub) }   (route optional)
  apps/<id>/styles.css every selector prefixed with `.app-<id> ` (the launcher adds that class to root)
```

- **No framework, no bundler.** ES modules, `import` relative paths. Each app's `index.js` is
  loaded with `import('./apps/<id>/index.js')` the first time it opens; its `styles.css` is
  injected once as a `<link>`.
- **Routing:** `location.hash` is the source of truth. `#/` = home. `#/<id>` opens an app;
  `#/<id>/<sub...>` is passed to the app as `sub` (`"42"`, `"2026-11"`, `"watch/abc"`). On a hash
  change inside the same app the launcher calls `app.route(sub)` if defined, otherwise
  unmount + mount. Browser back works (history). `ctx.nav.go('#/notes/42')`, `ctx.nav.back()`
  (history.back() if the previous entry was inside the same app, else home), `ctx.nav.home()`.
- **Launcher look (iPhone-like, calm):** plain background (light #f2f2f7 / dark #000, same as
  v1), a small date line at the top ("Sunday, November 2"), a 4-column grid of 60×60 tiles with
  14px corner radius and 11px labels, a dock (4 tiles, rounded 24px bar, slightly tinted
  background) pinned to the bottom above the safe area. Tile = solid colour + the SVG glyph
  (white) at 56% size, except `calendar` which draws the current weekday (red, small caps) and
  day number (large, black/white) on a white (dark: #1c1c1e) tile. Tap → the #app layer scales
  in from the tile (transform-origin at the tile centre, 220 ms) and the home dims; back → reverse.
  Badges: an entry in apps.json may have `"badge": "/api/tasks/badge"`; the launcher fetches it
  when the home screen is shown and draws a red count badge (hidden when 0).
- **App nav bar** (via `kit.navbar`): fixed at top with safe-area padding; left = `‹ Home`
  (or `‹ Back` when the app is deeper than its root — the app passes `back: true`), centre
  title, right = optional action buttons. Content scrolls under it; apps pad their content with
  `var(--nav-h)` (the kit sets it).
- **Build-change reload** (from v1) stays: poll `/api/version` every 30 s and on
  `jakesdata:foreground`; reload when `build` changes, but NOT while `kit.holdReload(key)` is
  held (typing in a field, an upload in flight, a video playing, a chat streaming). Apps must
  hold/release around those.
- **Offline banner + backoff** (from v1) stays and is global.
- **Native bridge** (from v1): `window.JakesData = { native, version }` and
  `window.webkit?.messageHandlers?.native?.postMessage({type:'haptic', style})` — only via
  `kit.haptic()`. App 1.5 adds `canTimer: true` and `{type:'timer', action:'start'|'finish'|'stop',
  end, label, title, body}` for the Workout rest/hold timer (only via `nativeTimer` in
  `web/apps/workout/lib.js`; see `ios/JakesData/WorkoutTimer.swift`).
- **Confirm dialogs:** never `window.confirm`/`alert`/`prompt` (the shell has no WKUIDelegate —
  they silently return false). Use `kit.confirmSheet(...)`.
- Design rules: system font stack, light + dark via `prefers-color-scheme`, solid colours only,
  no gradients, no emoji as icons, no decorative illustration, 44px tap targets, inputs ≥ 16px
  font (no zoom), `env(safe-area-inset-*)` everywhere it matters. Jake rejects AI-looking UI.

### kit.js (the core builder writes this; apps rely on exactly these names)

```js
export async function api(path, { method='GET', body, timeout=8000, headers={}, raw=false } = {})
  // JSON in/out, relative /api paths, AbortController timeout, throws ApiError { status, message }
  // raw=true returns the Response (for streams)
export function upload(path, file, { onProgress, headers={}, timeout=180000 } = {})
  // XHR PUT of the raw file body (Content-Type = file.type, X-Filename header), resolves JSON; onProgress(0..1)
export function el(tag, attrs = {}, ...children)   // attrs: class, text, html(escaped already), on:click, dataset..., style object
export function esc(str)
export const fmt = { relTime(iso), date(iso|Date, {weekday,month,day,year,time}), time(iso), duration(seconds), bytes(n), dayKey(Date) /* 'YYYY-MM-DD' local */ }
export function toast(message, { kind='info'|'error', ms=2200 } = {})
export function haptic(style)                           // 'light'|'medium'|'success'|'error'
export function confirmSheet({ title, message, confirmLabel='OK', destructive=false }) // Promise<boolean>, bottom sheet
export function navbar({ title, back=false, right=[] /* array of elements */, onBack }) // returns element; the app puts it first in root
export function section(title)                          // small caps header like v1 "SERVICES"
export function emptyState(text)
export function holdReload(key) / releaseReload(key)
export const store = { get(key, fallback), set(key, value), del(key) }   // localStorage JSON, try/catch
export function debounce(fn, ms)
export function renderMarkdownLite(text) // escapes, then **bold**, `code`, ```blocks```, - lists, paragraphs → HTML string
```

`ctx` passed to `mount(root, ctx)`: `{ id, sub, nav: {go, back, home}, kit }` (kit = the whole
module, so apps can also just import it). `root` is an empty `<div class="app-<id>">` already
inside `#app`. `unmount()` must clear timers/listeners/holds.

## Server (server/) — core contract

```
server/
  index.js      http server; static web/; /media/*; router; loads server/apps/*.js; SIGTERM
  db.js         DatabaseSync (WAL, busy_timeout 250) + migrations registry; applies CORE migrations
                first, then each module's migrations in module-id alphabetical order; table
                `migrations(id TEXT PRIMARY KEY, applied_at)`; ids are strings like 'core-2', 'notes-1'
  router.js     register(method, pattern, handler); ':param' segments; query parsing; 404/405 JSON
  http.js       sendJson(res, status, obj), sendError(res, status, msg), readJsonBody(req, {limit=65536}),
                readRawBody(req, {limit}), sendFile(req, res, absPath, {cacheControl, download}) with
                HTTP Range support (206, Accept-Ranges, Content-Range, HEAD), cors(res)
  tools.js      resolve ffmpeg/ffprobe: env JAKESDATA_FFMPEG / JAKESDATA_FFPROBE, else config.tools, else
                PATH, else null; run(cmd, args, {timeout, maxBuffer}) → {stdout, stderr, code};
                fetchJson(url, {timeout}) via global fetch (Node 22)
  status.js     v1 machine status (unchanged)
  config.json   see below; env JAKESDATA_CONFIG overrides the path (tests use a scratch copy)
  apps/<id>.js  export default { id, migrations: [{ id, sql }], register(r, ctx) }
                ctx = { db, cfg, dataDir, mediaDir(appId) /* DATA/media/<id>, created */, cacheDir, tools, log, homeDir }
```

- Still **zero npm dependencies**, Node 22 only (`node:http`, `node:sqlite`, `node:fs`,
  `node:path`, `node:os`, `node:child_process`, global `fetch`).
- Env: `JAKESDATA_PORT` 4800, `JAKESDATA_DATA` `$HOME/jakes-data-app-data`, `JAKESDATA_WEB`,
  `JAKESDATA_BIND`, `JAKESDATA_CONFIG`, `JAKESDATA_OLLAMA` (default `http://127.0.0.1:11434`),
  `JAKESDATA_FFMPEG`, `JAKESDATA_FFPROBE`.
- Data layout: `DATA/jakesdata.db`, `DATA/media/<app>/…` (uploads), `DATA/cache/<app>/…`
  (regenerable: thumbnails). `GET /media/<app>/<file>` serves `DATA/media/<app>/<file>` with
  Range support; `GET /cache/<app>/<file>` likewise. Both reject traversal (realpath must stay
  inside), hide dotfiles.
- Core routes (unchanged shapes from v1): `GET /api/health` (name "jakes-data"),
  `GET /api/version`, `GET /api/status`. New core: `GET /api/settings` → `{ settings: {k: v} }`,
  `PATCH /api/settings` body `{k: v, ...}` (values are JSON, strings/numbers/booleans/null;
  null deletes) — table `settings(key TEXT PRIMARY KEY, value TEXT, updated_at)`.
  Core migration `core-2`: `ALTER TABLE notes RENAME TO tasks` (only if `notes` exists and
  `tasks` does not), so the v1 checklist data survives under the Tasks app.
- Static rules from v1 stay (no-store for html/js/css/json/webmanifest/svg, max-age for png/jpg,
  SPA fallback only for paths without a file extension, traversal/symlink rejection).
- Errors: `{ "error": "message" }`; never crash on a bad request; log `METHOD path status ms`.
- Shelling out: always `execFile` with an args array (never a shell string), timeouts, and a
  concurrency cap of 1 for ffmpeg jobs (a tiny in-process queue in tools.js: `tools.queue(fn)`).

### config.json (core builder writes this; app builders READ it and may rely on these keys)

```json
{
  "services": [ ...v1 list unchanged, with "jakes-data.service" labelled "Jake's Brain (this app)" ],
  "tools": { "ffmpeg": "/home/jacob-beauchamp/pocket3-vlog/bin/ffmpeg", "ffprobe": "/home/jacob-beauchamp/pocket3-vlog/bin/ffprobe" },
  "fileRoots": [
    { "name": "Videos",     "path": "~/Videos" },
    { "name": "Pictures",   "path": "~/Pictures" },
    { "name": "Downloads",  "path": "~/Downloads" },
    { "name": "Boost data", "path": "~/boost_data" }
  ],
  "videoChannels": [
    { "id": "vlogs", "name": "Daily Vlogs",   "paths": ["~/Videos/pocket3-vlog/vlogs"], "recursive": false },
    { "id": "raw",   "name": "Pocket 3 raw",  "paths": ["~/Videos/pocket3-vlog"],       "recursive": false },
    { "id": "games", "name": "Game captures", "paths": ["~/Videos/Fortnite", "~/Videos/Call of Duty  Modern Warfare 2019", "~/Videos/Captures"], "recursive": true },
    { "id": "boost", "name": "Boost",         "paths": ["~/Videos/boost"], "recursive": true }
  ],
  "gpt": { "defaultModel": "qwen3.5:9b", "system": "You are JakeGPT, Jake's private assistant running on his own PC. Be direct and concise." },
  "weather": { "units": "fahrenheit" }
}
```
`~` expands to the server user's home. Missing folders are skipped silently (on the Mac none
of them exist). Note `~/Videos/pocket3-vlog/vlogs` holds symlinks (`2026-10-14.mp4 → …/.work/vlog-2026-10-14.mp4`,
plus `latest.mp4` pointing at the newest): follow symlinks, dedupe by realpath, and drop the
`latest.mp4` alias.

## App contracts

Every app: its own `web/apps/<id>/index.js` + `styles.css`, and `server/apps/<id>.js` if it
has data. Routes are all under `/api/<id>/…`. Tables are prefixed with the app id unless noted.
Timestamps ISO strings. Lists newest-first unless noted. Every list endpoint is fast (< 200 ms
without media work). All inputs validated (400), missing rows 404.

### notes
- Table `notes(id, title TEXT, body TEXT, pinned INTEGER 0/1, created_at, updated_at)` (migration `notes-1`; it runs after core-2, so the name is free).
- `GET /api/notes?q=` (q searches title+body, LIKE), `POST /api/notes {title?, body?}` → 201,
  `GET /api/notes/:id`, `PATCH /api/notes/:id {title?, body?, pinned?}`, `DELETE /api/notes/:id` → 204.
- UI: list (pinned first, then updated desc) with title (or "Untitled"), first line preview,
  relative time; search field; `+` creates and opens the editor; editor = title input + body
  textarea (auto-growing), autosave debounced 600 ms with a tiny "Saved · 2s ago" line, pin and
  delete in the nav bar right slot (delete via confirmSheet). Sub-route `#/notes/<id>`.
  holdReload while the editor has focus.

### tasks
- Table `tasks` = the renamed v1 table (id, text, done, created_at, updated_at). Migration id
  `tasks-1` may be a no-op or add an index.
- `GET /api/tasks`, `POST /api/tasks {text}`, `PATCH /api/tasks/:id {text?, done?}`,
  `DELETE /api/tasks/:id`, `GET /api/tasks/badge` → `{ count: <open> }`.
- UI = the v1 Notes tab moved here unchanged in behaviour (input + Add, Open / Done sections,
  two-tap delete), title "Tasks".

### calendar
- Table `calendar_events(id, title, date TEXT 'YYYY-MM-DD', start_time TEXT 'HH:MM' | NULL, end_time TEXT | NULL, all_day INTEGER, notes TEXT, created_at, updated_at)`.
- `GET /api/calendar/events?from=YYYY-MM-DD&to=YYYY-MM-DD` (inclusive, max 62 days),
  `POST`, `PATCH /:id`, `DELETE /:id`.
- UI: month header with ‹ › and a "Today" button; 7-column grid (Sunday first) with the
  selected day highlighted, today ringed, a small dot under days with events; below the grid a
  list of the selected day's events (all-day first, then by start time) with time + title; tap
  → edit sheet; `+` → add sheet (title, date default selected day, all-day toggle, start/end
  `<input type=time>`, notes). Sub-route `#/calendar/YYYY-MM` keeps the month on reload.
  Swipe left/right on the grid changes month (touch events, 50px threshold).

### jakestagram
- Table `gram_posts(id, kind 'image'|'video', file TEXT, thumb TEXT|NULL, width, height, caption TEXT, liked INTEGER, created_at)`.
- `PUT /api/jakestagram/upload` raw body (≤ 300 MB; Content-Type image/* or video/*,
  header `X-Filename`), saves to `DATA/media/jakestagram/<id>.<ext>`; makes a thumb via ffmpeg
  (image → 720px-wide JPEG `<id>_t.jpg`; video → poster frame at 1 s) when ffmpeg exists,
  else `thumb = null` (client falls back to the original); reads dimensions with ffprobe when
  available. → `201 { upload: { file, thumb, kind, width, height } }`.
- `POST /api/jakestagram/posts { file, thumb, kind, width, height, caption }` → 201,
  `GET /api/jakestagram/posts?before=<id>&limit=20`, `PATCH /:id { caption?, liked? }`,
  `DELETE /:id` → 204 and removes the files.
- UI: two segments in the nav bar: **Feed** and **Profile**. Feed: cards = media (image via
  `/media/jakestagram/<thumb or file>`, video via `<video playsinline controls poster>`),
  heart toggle (filled red when liked) + relative time, caption below; infinite scroll by
  `before`. Profile: 3-column square grid of thumbs; tap → feed scrolled to that post
  (`#/jakestagram/p/<id>`). `+` in the nav bar → compose: `<input type=file accept="image/*,video/*">`
  (iOS shows the library/camera picker), preview, caption field, Post button with a progress
  bar (kit.upload onProgress); holdReload during upload. Delete via confirmSheet in a post's
  `…` menu (a small sheet with Delete / Copy caption? keep: Delete only).

### jaketube
- Home = a YouTube feed, not the PC's files. Channels = `cfg.youtubeChannels`
  (`[{ "id": "UC…", "name": "…", "handle": "@…" }]`), default jvscholz (UCcaTUtGzOiS4cqrgtcsHYWg),
  sentdex (UCfzlCWGWYyIQ0aLC5w48gBQ) and Tina Huang (@TinaHuang1, UC2UXDak6o7rBm23k3Vv5dww).
  To add one, get the channel id from the `<link rel="canonical">` of `youtube.com/@handle`.
- Table `tube_feed(id /* YouTube video id */, channel_id, title, description, published, views, short 0|1, seen_at)`.
  Each channel's public RSS (`youtube.com/feeds/videos.xml?channel_id=`, no API key, newest 15
  uploads) is read at most every 15 min (every minute while the last read failed, and the
  floor for `refresh=1`); entries are kept, so the feed grows past 15 per channel and still
  shows when YouTube is unreachable (`stale: true`). An entry missing from a feed that still
  covers its date was taken down and is dropped. Shorts = the feed links to `/shorts/`.
- `GET /api/jaketube/feed?channel=&refresh=1` → `{ channels, videos, fetched_at, stale }` (newest
  first, max 300), `GET /api/jaketube/feed/:id` → `{ video }`.
- UI: home = channel chips (All + each channel) + a Refresh button + cards (16:9 thumb from
  i.ytimg.com, a "Short" pill, subtitle = channel · views · age). Watch page
  (`#/jaketube/v/<id>`): the youtube-nocookie embed (9:16 for a Short; the iframe needs
  `referrerpolicy="strict-origin-when-cross-origin"` because the gateway sends
  `Referrer-Policy: same-origin` and the embed will not play without a referrer), title, meta,
  "Open in YouTube" (target=_blank: the iOS shell hands it to the YouTube app), the
  description (4 lines, Show more), then more from the same channel. holdReload while open.
- PC files: still served for Graph video nodes, which
  open `#/jaketube/watch/<id>` (the old player, now without Up next); the home no longer lists them.
  Table `tube_videos(id TEXT PRIMARY KEY /* sha1(realpath) first 16 */, channel, path /* realpath */, name, size, mtime, duration REAL|NULL, width, height, thumb TEXT|NULL, probed_at)`,
  `tube_progress(video_id PRIMARY KEY, seconds REAL, duration REAL, updated_at)`.
  Scan: `GET /api/jaketube/videos?channel=&q=` lists videos (newest mtime first) from a scan of
  `cfg.videoChannels` (extensions mp4 mov m4v mkv webm; cache the directory scan 60 s; upsert
  rows; rows whose file vanished are dropped). Probing (duration/dims via ffprobe) and thumbs
  (ffmpeg frame at min(10 % of duration, 30 s), 480px wide JPEG into `DATA/cache/jaketube/<id>.jpg`)
  happen lazily in the background queue after a list call.
  `GET /api/jaketube/videos/:id`, `GET /api/jaketube/stream/:id` → the file with Range support
  (this is what `<video src>` uses), `GET /api/jaketube/channels` → `[{id,name,count}]`,
  `GET/PUT /api/jaketube/progress/:id` ({seconds, duration}). Watch page: `<video controls
  playsinline autoplay>`, title = the file name made readable (`2026-10-15.mp4` → "Oct 15,
  2026"), meta, "Resume from 12:34", progress saved every 5 s and on pause/unmount.

### jakegpt
- Tables `gpt_conversations(id, title, model, created_at, updated_at)`, `gpt_messages(id, conversation_id, role 'user'|'assistant'|'system', content, created_at)`.
- `GET /api/jakegpt/models` → `{ models: [{name, size}] , default }` from Ollama `/api/tags`
  (503 `{error:"Ollama is not running"}` when unreachable). `GET /api/jakegpt/conversations`,
  `POST` {model?} → 201, `GET /:id` (with messages), `DELETE /:id`, `PATCH /:id {title}`.
  `POST /api/jakegpt/conversations/:id/messages { content }` → saves the user message, calls
  Ollama `POST /api/chat` with `stream: true` (system prompt from cfg.gpt.system + full history),
  and streams back `application/x-ndjson`, one JSON object per line: `{ "delta": "text" }` …
  `{ "done": true, "message_id": n }`; saves the assistant message when done (or what was
  received if the client aborts — handle `req` 'close'). Auto-title the conversation from the
  first user message (first 40 chars) if untitled. Timeouts: 120 s idle.
- UI: conversation list (title, model, relative time; swipe-free: `…` → Delete via sheet);
  `+` new chat; chat view: bubbles (user right/tinted, assistant left/plain, assistant content
  through `kit.renderMarkdownLite`), a streaming cursor, composer pinned to the bottom above the
  keyboard (textarea auto-grow, Send button, Stop while streaming → aborts the fetch), model
  picker in the nav bar right slot (a sheet listing models; default from `/api/settings`
  `gpt.model` else cfg default). First token can take ~10 s while the model loads: show
  "Loading model…" after 2 s with no delta. holdReload while streaming.

### habits
- Tables `habits(id, name, color TEXT, created_at, archived INTEGER)`, `habit_checks(habit_id, date 'YYYY-MM-DD', PRIMARY KEY(habit_id, date))`.
- `GET /api/habits?days=7` → habits with `checks: ['2026-11-01', …]` for the window and
  `streak` (consecutive days ending today or yesterday), `POST {name, color}`, `PATCH /:id`,
  `DELETE /:id`, `PUT /api/habits/:id/checks/:date` (toggle on) / `DELETE …/:date` (off).
- UI: one row per habit: colour dot, name, streak ("12 days"), and a 7-day strip of small
  circles (today rightmost, tap today to toggle; past days read-only... allow toggling
  yesterday too). `+` → sheet with name + 6 colour swatches. Archive/delete via `…` sheet.

### files
- No tables. `GET /api/files/list?root=<name>&path=<relative>` → `{ root, path, entries: [{name, kind 'dir'|'file', size, mtime, ext}] }` (dirs first, alphabetical, dotfiles hidden),
  `GET /api/files/roots` → `[{name, exists}]`, `GET /api/files/get?root=&path=` → the file with
  Range support (inline), `GET /api/files/text?root=&path=` → first 200 KB as `{ text, truncated }`
  for text-ish extensions. Containment: resolve `realpath(root)` and `realpath(root/path)`;
  the latter must start with the former + sep; 400 otherwise; 404 if missing.
- UI: roots list → folder view with a breadcrumb in the nav bar title and `‹ Back` going up
  one level (`#/files/<root>/<path>`); rows with a folder/file glyph, name, size or item count;
  previews: image (full width), video (`<video controls playsinline>`), text/md/json/log/csv
  (monospace, scrollable), otherwise name + size + "No preview".

### weather
- Settings keys: `weather.city` (string), `weather.lat`, `weather.lon`, `weather.units`.
- `GET /api/weather/search?q=` → Open-Meteo geocoding top 5 `[{name, admin1, country, lat, lon}]`;
  `GET /api/weather?lat=&lon=&units=` → proxied Open-Meteo forecast trimmed to
  `{ current: {temp, feels, code, wind, humidity, time}, hourly: [{time, temp, code, precip}] (next 24 h), daily: [{date, min, max, code, precip}] (7 d) }`,
  cached 10 min per lat/lon. Weather codes → short labels + a small set of inline SVG glyphs
  (sun, cloud, rain, snow, storm, fog) drawn by the app — simple strokes, no emoji.
- UI: if no city set → a search field with results to pick; else: city + current temp (large),
  condition, feels like, wind; an hourly strip (horizontal scroll); a 7-day list with min/max
  bars. Nav right: "Change" (search again). Units toggle °F/°C writes `weather.units`.
- Family (added 2026-11-02): under the hero, a "Family" card with one row per person in the
  app's `FAMILY` list (Mom & Dad — Chicago, JM — Richmond VA, T — Seattle): name, city, local
  time, glyph, current temp, today's high/low. A row opens `#/weather/family/<id>` (that city's
  full forecast). `/api/weather` also returns `utcOffset` (seconds) for the local time.


### graph  (added 2026-11-02 — "an Obsidian-like graph of all my data")
- Tile: id `graph`, label "Graph", colour #bf5af2, glyph = three dots joined by lines. The graph
  builder also writes `web/icons/app-graph.svg`.
- `GET /api/graph` → `{ nodes: [...], edges: [...], generated_at }`, cached 30 s. Built READ-ONLY
  from the other apps' tables (they are all defined in this SPEC; tolerate a missing table —
  an app not built yet — by skipping it):
  - item nodes: `note` (notes: label = title or first line), `task` (tasks: text, done),
    `event` (calendar_events: title, date), `post` (gram_posts: caption or "Photo"/"Video",
    thumb), `video` (tube_videos: readable name per the JakeTube rule, channel), `chat`
    (gpt_conversations: title), `habit` (habits: name). Node shape:
    `{ id: '<type>:<rowid>', type, label, app: '<app id>', route: '#/notes/42', date: 'YYYY-MM-DD'|null, meta: {...small} }`.
  - hub nodes: `day` (`id: 'day:2026-11-02'`, label "Nov 2", route `#/calendar/2026-11`) for every
    date that has ≥ 1 item; `tag` (`id: 'tag:focus'`, label "#focus") for every `#tag` found in
    note title/body, task text, event title/notes, post caption, chat title.
  - edges `{ source, target, kind }`: `day` item↔day (notes/tasks/posts/chats by created_at local
    date, events by date, videos by mtime date, habits ↔ each day they were checked in the last
    60 days); `tag` item↔tag; `link` note→note for `[[Title]]` (case-insensitive match on note
    title); `app`-less (no app hub nodes — colour carries the app).
  - Caps: at most 2000 nodes; if exceeded drop the oldest day clusters first and set
    `truncated: true`.
- UI (`web/apps/graph/`): a full-bleed `<canvas>` under the nav bar, Obsidian-like: dark canvas
  (#161616) in dark mode, #f2f2f7 in light; nodes = filled circles sized by degree (4–14 px),
  coloured by app (tile colours from `web/apps.json`; day = #8e8e93, tag = #64d2ff); edges thin
  low-alpha lines. Own force simulation (no library, no CDN): repulsion (grid-bucketed
  approximation is fine), spring edges, centre gravity, cooling; ~300 ticks then idle; re-heat
  on drag. Interactions: drag empty space = pan, pinch / wheel = zoom (0.2–4), drag a node,
  tap/click a node = select: highlight its neighbours (dim the rest), show a bottom card (label,
  type, date, app) with an **Open** button → `ctx.nav.go(node.route)`. Labels: shown for
  selected + neighbours always, and for all nodes when zoom ≥ 1.6 (day/tag labels at ≥ 1.0).
  Nav bar right: a filter button → sheet with type toggles (notes, tasks, events, posts,
  videos, chats, habits, days, tags; persisted in kit.store `graph.filters`) and a search field
  that highlights matching labels. Sub-route `#/graph/<nodeId>` selects and centres that node.
  Devices: must stay smooth on an iPhone with ~800 nodes (cap simulation work per frame,
  use devicePixelRatio, `touch-action: none` on the canvas, no scrolling of the page).
  Must also work with a mouse at desktop sizes (hover shows the label).
- Empty state: "Nothing to connect yet — add some notes, tasks or posts." when < 2 nodes.
- Core 4 view (nav bar button, kept in kit.store 'graph.view'): only four pillars, all connected —
  physical and mental health, supportive relationships, clear personal goals, daily habits that align
  with core values — and nothing else. All returns to the full graph.

### Added apps (2026-11-02)
`reels`, `deals`, `people`. Each module's header comment lists its routes. `reels` is a
read-only view of other PC data. Shared edit form: `web/form.js`.
Removed 2026-11-19: `period`, `saved`, `voice`, `focus`, `daylog`, `bots` (their tables stay in the
database, untouched). The native recorder (`ios/JakesData/VoiceRecorder.swift`) is now unused.

### grocery  (added 2026-11-02)
- Tile: id `grocery`, label "Groceries", colour #65a30d, glyph = shopping cart, badge = items still needed.
- Tables `grocery_items(id, name, qty TEXT, aisle TEXT, got INTEGER, created_at, updated_at)` and
  `grocery_history(key = lower-cased name PRIMARY KEY, name, qty, aisle, times, last_added)` (migration `grocery-1`).
- Aisles (fixed, store order): Produce, Bakery, Meat & Seafood, Dairy & Eggs, Pantry, Frozen, Snacks, Drinks, Household, Other.
  A POST without `aisle` uses the aisle that name had last time, else a keyword guess, else Other.
- Routes are listed in the header of `server/apps/grocery.js`.
- UI: add field; "Buy again" chips (past items not on the list); needed items grouped by aisle;
  tap the circle = in the cart, tap the name = edit sheet (item, quantity, aisle, delete);
  "In the cart" section; nav bar "Clear" empties the cart via confirmSheet.

### workout  (added 2026-11-02 — "a workout app sort of like Hevy")
- Tile: id `workout`, label "Workout", colour #2563eb, glyph = dumbbell, badge = 1 while a workout is in progress.
- Tables (migration `workout-1`): `workout_exercises` (library, ~75 built-ins seeded + custom),
  `workout_sessions`, `workout_entries` (an exercise inside a workout), `workout_sets`,
  `workout_routines` (JSON template), `workout_active` (the in-progress draft, one row).
  Weights are stored in kg, distances in metres; settings key `workout.units` ('lb' | 'kg', default lb) picks the display.
- Routes are listed in the header of `server/apps/workout.js`.
- UI: tabs Workout (start empty / resume, routines) · History (workouts-per-week chart, workout
  cards) · Exercises (library). The logger (`#/workout/active`) has a set table per exercise
  (SET · PREVIOUS · weight/reps/time/distance · check), set types (warm-up, drop, failure), a rest
  timer bar, Finish → saved workout with new records. Workouts can be edited, repeated, saved as routines.
- Logger additions (2026-11-19, Jake's "To update in workout app" note):
  - Duration · Volume · Sets is `position: sticky` under the nav bar, so the time stays visible.
  - Each exercise card has a video button: the exercise's `video_url` (migration `workout-4`, set
    from "Form Video Link" in the exercise menu or the exercise page, https only, any exercise
    including built-ins) or else a YouTube search for "<name> proper form" (target=_blank).
  - History line from `GET /api/workout/recent` (last 5 workouts, warm-ups left out): a computed
    one-line trend ("Top set 125 lb → 135 lb over 3 workouts · best est. 1RM 171 lb"), tap to list
    each workout's sets. Not an LLM summary.
  - Weight & reps exercises in an active workout show "Suggested 140 lb × 8" with the reason and a
    Use button that fills every normal set not yet checked off. Rule (`suggestNext` in lib.js): with a
    rep range in the prescription ("8–12 reps", "3 × 8–12", "3x10"), all sets at the top weight
    reached the top → add a step at the bottom of the range; under the bottom two workouts running
    → about −10%; else same weight, +1 rep. Without a range: every set at the top weight matched the
    first set's reps → add a step, else stay. Steps (lb/kg): barbell and machine 5/2.5 (legs 10/5),
    dumbbell 5/2, kettlebell 9/4, other 5/2.5.
  - Swapped exercises (2026-12-30): `recent` and exercise history return each workout's exercise
    `note`. When Jake's own part of that note (after the "Prescription:" line) says he did something
    else there — words like instead, used/using, subbed, swapped, switched, replaced, taken, busy,
    broken (`swapNote` in lib.js) — that workout is left out of the suggestion and the history
    trend, the reason says which date was skipped and quotes the note, and the history list marks
    it "different exercise". If every recent workout was a swap, no weight is suggested.
  - Carries (2026-12-30): exercise kind `carry` = weight + distance (lb/kg and the exercise's
    distance unit, e.g. "50 lb · 40 yd"). Migration `workout-5` moved the suitcase carries (were
    distance & time) and an unused Farmer's Walk to it. Records: heaviest weight, longest distance.
  - Time exercises get a Timer column: play counts down the set's time (else the previous time,
    else a 15 s–2 min choice), then logs it, checks the set and starts the rest. The bottom bar
    shows Hold with Cancel / Done (Done = log the time held so far). `draft.hold` keeps it across reloads.
  - Rest and hold timers ding at the end: Web Audio in a browser; in the iPhone app (1.5+) the
    notification sound instead. The app also keeps the countdown on the lock screen and in the
    Dynamic Island (Live Activity, `ios/RestTimer` widget extension) and notifies when it ends.
- Routines also preserve instructions, optional weekdays, source IDs/links and exact exercise
  prescriptions independently from numeric set targets. Ranges, alternatives and circuit instructions
  stay readable when logging. Only checked sets become recorded workout results.
- Migration `workout-2` adds an optional ordered program. `GET/PUT /api/workout/program` reads or
  imports the program; `PATCH` updates its position, training weekdays or assessment results.
  Routine IDs are ordered; the program opens to the next workout and supports previewing any
  workout without changing position. Optional training days are hints and never skip missed workouts.
- Original imported checklists, confirmed completions before import, and dated workouts logged in
  the app remain separate. Source checklists are immutable snapshots. Assessment results are editable.
  Saving a completed program workout advances its position atomically; saving a partial workout
  can retain the current position. The existing active workout survives program import.
- Personal program imports and source exports belong in the data directory or an external migration
  workspace, never committed to this repository. The module header documents the exact API contract.

### food  (added 2026-11-02 — "my calorie tracker, instead of Notion")
- Tile: id `food`, label "Food", colour #ca8a04, glyph = fork and knife.
- Table `food_entries(id, date 'YYYY-MM-DD', meal 'breakfast'|'lunch'|'dinner'|'snack', name, calories,
  protein, carbs, fat (grams, nullable), notes, ext_id UNIQUE (import source id), created_at, updated_at)`
  (migration `food-1`). Goals are settings `food.goal.calories|protein|carbs|fat`.
- Routes are listed in the header of `server/apps/food.js`. "Today" is the PC's local date.
- UI: Day (‹ date ›, calories against goal + P/C/F bars, entries grouped by meal, tap to edit,
  `+` to add, "Usuals" chips) and History (30-day bar chart, averages, per-day list).
  Sub-routes `#/food/YYYY-MM-DD`, `#/food/history`. Refreshes every 30 s (Claude logs from elsewhere).

### goals  (added 2026-11-19 — "a thing for tracking long term goals")
- Tile: id `goals`, label "Goals", colour #6d28d9, glyph = flag. Grid: right after Habits.
- Tables (migration `goals-1`): `goals(id, title, why, area, status, target_date, unit, start_value,
  target_value, current_value, done_at, created_at, updated_at)`, `goals_milestones(id, goal_id, text,
  done, due_date, position, done_at, created_at)`, `goals_checkins(id, goal_id, date, note, value,
  created_at)`; children cascade on delete.
- Areas: health, career, money, relationships, personal, other. Status: active, paused, done (Achieved),
  dropped (kept with its history; delete is separate and final).
- Progress: a goal with `target_value` is measured from `start_value` to `target_value` by
  `current_value`, which follows the latest-dated check-in that has a value; otherwise milestones done /
  total; otherwise none. A done goal is 100%.
- Routes are listed in the header of `server/apps/goals.js`. When Jake mentions progress on a goal,
  Claude adds a check-in (with `value` for measured goals) rather than editing `current_value`.
- UI: list grouped Active / Paused / Achieved / Dropped with progress bar, area, time left, the next
  milestone or "x of y", and an amber nudge when an active goal has had no check-in for 30 days.
  Goal page `#/goals/<id>`: progress, why, milestones (tap circle = done, tap text = edit, inline add),
  Check in (note + number + date), check-in history (tap = delete), Achieved / Pause / Drop.

### finances  (added 2026-11-19 — "a net worth tracker … like Monarch")
- Tile: id `finances`, label "Finances", colour #047857, glyph = rising line. Grid: right after Goals.
- Data source: SimpleFIN Bridge (bridge.simplefin.org, ~$15/yr), which reads Chase, Wells Fargo,
  Coinbase and most US institutions. Read-only; nothing in the app can move money.
- Connecting: the app's Connect form takes a SimpleFIN setup token (or an access URL). The server
  claims it once and keeps the access URL in `DATA/finances/simplefin` (mode 600). It is never stored in
  the database, returned by a route or logged. Only `*.simplefin.org` hosts are accepted.
  `POST/DELETE /api/finances/connect` are in the connector's DENY list: Claude can read finances but
  never sets or replaces the bank connection.
- Sync: 20 s after start and every 4 hours, plus the refresh button (at most every 10 minutes;
  SimpleFIN allows ~24 pulls a day). First pull asks for 40 days of transactions, later pulls the days
  since the last success plus 5. Bridge warnings (e.g. a bank needing re-login) show as notes.
- Tables (migration `finances-1`): `finances_accounts` (id = sha1(org id + account id)[:16]; balance,
  available, balance_date, holdings_value, type_override, hidden, nickname), `finances_balances`
  (one row per account per day), `finances_transactions` (PK account_id + id; pending rows in the
  pulled window are replaced each pull), `finances_sync` (last attempt / success / error, messages).
- Types: cash, credit, investment, crypto, loan, other. Automatic from the institution and account
  name (Coinbase → crypto, "card"/"Freedom"/"Active Cash" → credit, "checking"/"savings" → cash);
  the account page can override it, rename the account, or hide it from net worth.
- Net worth = sum of visible balances (SimpleFIN sign: owed is negative). Totals show cash, credit-card
  debt and crypto always, investments/loans/other when non-zero.
- History: one snapshot per account per day; days without a pull carry the balance forward, days
  before an account's first snapshot use its first balance. When a cash/credit/loan account first
  appears, its past ~40 days are rebuilt from its settled transactions; investments and crypto start flat.
- UI: home = net worth, change over the chosen range (1M / 3M / 1Y / All) and a scrubbable chart,
  totals, accounts grouped by type, recent transactions; `#/finances/a/<id>` = one account (chart,
  details, transactions, options); `#/finances/transactions` = everything, Load More.
- Net-worth goal: after every successful pull, today's net worth is checked in (note "Net worth from
  Finances", one per day, replaced on later pulls) on the linked Goals goal through the Goals routes on
  127.0.0.1, so the goal's progress follows the money. Setting `finances.goal` = goal id | 0 (off) |
  unset (automatic: the one active Money goal measured in "$" with a target). Only "$" goals can be
  linked. Home shows the linked goal as a card under net worth; ⋯ > Net Worth Goal changes it.
- Runway card: (cash + crypto + the cards' available credit) ÷ monthly spending; available credit = limit − owed
  (limits are set per card on its page, since SimpleFIN does not report them). Also shows cash alone.
  Spending = settled outflows on cash and card accounts over the last 90 days of data, minus transfers
  between Jake's own accounts (an outflow matched by an equal inflow on another connected account within
  5 days, e.g. card payments), scaled to a month. Income is ignored.
- Lock: ⋯ > PIN / Face ID Lock sets a 4–8 digit PIN; then every Finances route answers 423 until the tab
  holds an unlock token (5 min, extended on use, in memory). The iPhone app (1.7+) can unlock with Face ID /
  the passcode: a device key kept in the Keychain (`.userPresence`, `DeviceKeyStore.swift`, bridge message
  `devicekey`). Claude's connector is not locked (header X-JakesData-Connector, never forwarded by the public
  gateway); lock/unlock/connect routes are in its DENY list. Each account row shows when it was last updated.
- Routes are listed in the header of `server/apps/finances.js`.

### dashboard  (added 2026-12-06 — "a dashboard for my Linux machine")
- Tile: id `dashboard`, label "Dashboard", colour #334155, glyph = three panels. First in the grid.
- No tables. `GET /api/dashboard?days=14&today=YYYY-MM-DD` gathers everything from the other apps
  (Food's day route, the workout table, Instagram (Meta) or else the reels tracker, Meditation + the
  "Meditate" habit). Shapes are in the header of `server/apps/dashboard.js`. A part
  whose app is missing or down is `{ unavailable: true }` and the rest still answers.
- The general dashboard response always returns `networth: {hidden: true}` and `hide_money: true`.
  Even the wall display needs a separate four-digit PIN to request a chart snapshot. Finances
  handles `POST /api/dashboard/networth/unlock` with a JSON body `{pin}` and returns `{networth}`
  containing the amount, timestamp, daily points and linked goal, or `{empty: true}` inside
  `networth`. No unlock token is issued. The connector cannot call this route.
  Five failed attempts pause access for five minutes. Missing or invalid configuration keeps the chart locked.
  On the PC, pipe the PIN over private stdin to `node deploy/set-dashboard-pin.mjs` to set or change it.
  Only a salted scrypt hash and salt are stored in `DATA/dashboard/networth-pin.json` (mode 600).
- UI (`web/apps/dashboard/`, full-bleed): the four pillars in large bold type (the same four as the
  Graph's Core 4 view); Today = calories and protein as meters against the Food goals, then "To hit it": the one
  or two foods he logs most that would close both gaps and where the day would end (or "Done for the day"); Body = weight
  and body fat, each with the readings as faint dots, the smoothed trend as the line and the Body plan
  as a dashed line ending at the goal (the plan's last waypoint, which the card names as "Goal");
  Net worth =
  the figure, "against the plan" / "needed from here" / time left, and a chart (first balance → the
  goal's target date, the dashed plan line from the goal's start value on its creation date to its
  target, and the net-worth line so far); Instagram = the last 14 days from Meta: views and
  interactions (each with the change from the 14 days before), new followers (follows minus unfollows,
  with the total), reels posted, then the newest posts with their views, likes, comments, shares and
  saves, and reach / profile visits / link taps underneath (see `### instagram`); Last 14 days = one row
  each for workouts (cell = the kind, e.g. "Upper B", coloured by its first word), reels posted (from
  Meta, each box showing the views of each reel that day, two or three reels stacked as separate
  numbers and never summed; a reel posted before 4 AM counts for the day before, the night it went
  up; the reels tracker only without a Meta key) and
  meditation (minutes). A reels day nobody has looked at (the last successful look is over 36 hours
  old) is drawn as an outline, "no data", never as "nothing posted".
- On the monitor the four cards share one row (Today | Body | Net worth | Instagram). Body and Net worth
  follow the same range, so only Body shows the range buttons there (Net worth shows them when there is
  no scale). The Instagram card drops its oldest posts whole when they do not fit.
- Net worth starts hidden on each screen. Show asks for a masked PIN. The snapshot stays in memory
  on that screen only, for at most five minutes. Hide, leaving the dashboard or putting the app in
  the background clears it. The previous `dashboard.hide_money` setting has no effect.
- Goal and plan lines are red and dotted on every chart, and are drawn in every range (the net-worth
  scale always reaches up to its goal line).
- Chart ranges: Goal (everything there is, out to the goal date), 1 year, 1 month. On an untouched
  screen every chart walks through them together, longest first, 15 s each, and a small ring beside
  the range buttons fills up until the next change. Clicking a range holds it for two minutes; moving
  the pointer over a chart card restarts the wait at 30 s. Nothing is stored.
- At 1000×620 and up it is one screen with no scrolling, type scaled to the window; below that the
  cards stack. Refreshes every minute and at midnight, and within about 2 s of any change to its data on
  the PC (it polls the cheap `GET /api/dashboard/stamp` every 2 s); redraws only when a number changed.
- Chart colours are fixed slots (`--s1`…`--s8` in the app's styles.css, separate light and dark steps):
  a workout kind keeps its colour from week to week; reels = slot 3, meditation = slot 4.

### workstreams
- A second Dashboard view (`#/dashboard/work`). The four pillars stay visible. The monitor adds
  20 seconds of Work after the three 15-second chart ranges. The Work and Goals buttons switch
  views for two minutes on desktop. Smaller screens switch by hand. Editing pauses rotation.
- Work uses separate tables for items, monthly views and follower metrics. The Goals, Tasks
  and Deals apps are independent. See `server/apps/workstreams.js` for the routes.
- The Instagram charts show cumulative monthly views and total followers as solid lines,
  with dashed target lines from the plan start. For a partial first month, an unbroken
  history of earlier account views raises both ends of the target line by the same
  amount. This shows calendar totals while keeping the incremental goal and gap intact.
  Without that history, views cover the plan period only. The pace badge compares
  the latest reading with its checkpoint, prorating today at the reading time.
  Tap a chart for its daily values and checkpoints. Update saves manual Insights
  readings for the current day. Changes to targets alone never add observations.
  A proposed target is labeled until confirmed. New follows, net growth and total followers
  each retain their own values. A missing reading stays unknown. Daily pace includes today.
- Total followers → History shows up to 30 prior days across month boundaries. A dated
  import stays separate from manual entries and scheduled readings. The latest
  timestamped reading for each day wins. The expanded chart shows the change from
  the previous day when available. The target line starts at the plan window.
- For Meta, privately install a verified read token in DATA/instagram/meta.json (0600).
  Use JSON fields `token`, `accountId` (a string), `login` (facebook or instagram), and
  optional Unix-second `expires` and `accessExpires` deadlines. Only the verified token
  belongs on the PC. Keep app secrets, tokens and account details out of this repo.
  The first selection is persistent. Losing Meta access never restarts paid Apify jobs.
  Renew by replacing the file with a verified token. The next scheduled run picks it up.
- Meta checks the handle, account ID and follower count every six hours. It fills the
  last 31 days of account views, then refreshes today, the three previous days and gaps.
  Days use server-local boundaries. The cumulative line stops at the first missing day
  in the goal period. Tap Monthly views → Daily views for the last 30 days and rolling
  totals. Only complete windows show totals.
  The two-week warning uses the earliest reported nonzero access deadline.
- On installations without Meta, optional Apify updates use only the configured Instagram username. They run independently
  of the creator tracker. Connect, replace or pause in Work on the PC via localhost.
  The token lives in DATA/instagram/apify.key (0600), outside SQLite and the repository.
  The connector and public gateway exclude the settings endpoint. A rejected token stops retries.
- The server schedules a refresh every six hours, starting when a new key is saved.
  The profile run requests a $0.01 cap and an optional Reels run requests a $0.04 cap.
  Refreshing the screen reads cached data only. Followers are public totals. Plays are
  estimated increases on up to 12 recent Reels, recorded on the day observed. Older Reels
  start at their first observed count. Private Insights and public plays remain separate.
- A dated 30-day Instagram-only Insights snapshot is shown for comparison for up to
  30 days. Tap Views for the optional 14-day total. Neither is calendar-month progress.
- The optional follower plan in workstreams_plan uses the starting count, final count,
  date range and follows per thousand views. The Work view proposes checkpoints using
  only the days in each month within the plan, including a partial first and last month.
  The dates indicate the period to enter from Insights. Confirmed targets stay fixed.
  The percentage beside total followers compares them with the final goal.
- Video items dated today count toward the video plan. Unfinished items carry forward.
  Tap a circle to complete an item or tap its text to edit. Completed work can be reopened.

### instagram  (added 2026-12-18 — "my actual Instagram analytics … use that for the Reels posted habit and backfill it for the past 14 days")
- No tile: the Dashboard's Instagram card and its Reels posted row show it. Read-only toward Meta.
- Uses the Work view's Meta key (DATA/instagram/meta.json, mode 600; see `### workstreams`). The key is
  read on each run, never stored in the database, returned or logged; stored errors are bare codes.
- Tables `instagram_posts` (each post: time, local date, REELS or FEED, caption, permalink and Meta's
  numbers) and `instagram_state` (one row: username, followers, times, last error, pause, Meta usage,
  the 14-day totals now and before as JSON). `GET /api/instagram?days=14&today=` only reads them.
- Calls (Jake: "make sure you're not hitting any rate limits or coming even close"): every 15 minutes one
  call (followers + the newest 25 posts); every 2 hours and after midnight a refresh of about 10 calls (the
  14-day totals now and before, and the numbers of each post from the last 14 days plus the newest 3, each
  at most once per 90 minutes, 20 at most); about 10 calls an hour in all. Every answer's usage headers
  are read: from 25% of any Meta limit the 15-minute checks stop and refreshes drop to every 6 hours; at
  50%, when Meta names a wait, or on a rate-limit error nothing is called for 6 hours (or Meta's wait). A
  failed run waits 15 minutes; a rejected key waits until the file is replaced. The times are in the
  database, so restarts never cause extra calls. Page loads never call Meta.
- Follows and unfollows reach Meta's numbers about two days late; a post deleted on Instagram drops out
  at the next look.

### body  (added 2026-12-06 — "line charts of my weight with some smoothing, and my body fat, with goal lines")
- No tile of its own yet: its readings show on the Dashboard's Body card.
- Tables (migration `body-1`): `body_measurements(id, taken_at, date, weight_kg, fat_pct, fat_kg, lean_kg,
  muscle_kg, source 'withings'|'manual', ext_id UNIQUE, created_at)` and `body_state` (one row: last sync
  attempt / success / error, and the plan as JSON).
- Source: a Withings scale through the Withings API (measurements only). The OAuth application and its
  tokens live in `DATA/body/withings.json` (mode 600), written by the setup and rewritten on every token
  refresh (Withings rotates the refresh token, so nothing else may share it). Never in the database, a
  route or the log. Pulled 25 s after start and every 3 hours; the first pull takes the whole history,
  later ones what changed since. A reading can also be typed in (`POST /api/body/measurements`).
- Trend: an exponential moving average with a 7-day time constant weighted by the time between
  readings, so the hour of the weigh-in and one heavy evening barely move it.
- Plan: `{ start: {date, weight_lb, fat_pct}, waypoints: [{date, weight_lb, fat_pct}], note }` set with
  `PUT /api/body/plan`; the plan line runs straight from each mark to the next.
- Routes are listed in the header of `server/apps/body.js`.

### voice  (added 2026-12-07 — "a little convo area on the dashboard")
- No tile. `server/apps/voice.js` keeps what the "Hey Claude" voice assistant (a separate program on
  the Mac) heard, the tasks it is working on and what it said: tables `voice_turns` and `voice_state`
  (migration `voice-assistant-1`; `voice-1` belonged to the removed Voice Memos app). The assistant writes with `PUT /api/voice/state` and `PUT /api/voice/turns/:id`;
  routes and shapes are in the module header.
- The Dashboard's "Hey Claude" card (beside Last 14 days) reads `GET /api/voice` every 2 s: a state
  line (Ready / Listening / Working on it), then the last few turns, newest at the bottom: what was
  heard, each task with a turning ring while it runs and a tick when done, and the reply.

### meditation  (added 2026-12-06 — "a ding when it starts and a ding when it's done")
- Tile: id `meditation`, label "Meditation", colour #0f766e, glyph = lotus. Grid: right after Habits.
- Table `meditation_sessions(id, date 'YYYY-MM-DD' /* local day of the start */, started_at, seconds
  /* the length that counts: planned, or elapsed when ended early */, ended_early, habit_synced,
  created_at, updated_at)` (migration `meditation-1`). A session is done once `started_at + seconds`
  has passed, so it counts even if the phone was locked and the page never ran again.
- Routes are listed in the header of `server/apps/meditation.js`. A done session of a minute or more
  ticks the Habits habit whose name starts with "Meditat" for that day, through the Habits route on
  loopback.
- The bells: a soft bowl tone made with Web Audio. Start rings on the Start tap. End: in a browser it
  is scheduled on the audio clock at Start, so it rings with the tab hidden or the monitor asleep; in
  the iPhone app (1.5+) the page posts the same native `timer` message as the Workout rest timer
  (`label: 'Meditation'`), so a notification dings at the end with the screen locked and the lock
  screen shows the countdown.
- UI: a duration (presets and one-minute steps, remembered), Start, a 14-day strip with the streak and
  a short recent list; while running, a large countdown and End Early.

### connector  (added 2026-11-02 — "Claude should update my app like it updates Notion")
- `server/apps/connector.js`: a remote MCP server (Streamable HTTP, stateless, JSON responses) on a
  second listener, 127.0.0.1:4801, answering `POST /mcp` for a signed-in client. Other paths go
  through `_app_gateway.js`, which requires a separate app cookie before proxying pages, APIs and
  media. Tools call the app's own API over loopback.
- Claude can do everything in the app with no upkeep: `app_catalog` lists the live routes from the
  router, explained by each module's header comment and SPEC section (plus its source when the header
  is thin), and `app_read` / `app_write` call any of them. New modules and routes appear when they
  deploy; connector.js does not change. Held back: `/api/connector*` (who may sign in), writes under
  `/api/bots*` (real money), raw `/upload` routes (a JSON tool can't carry a file), `connector.*`
  settings. The dedicated tools (food_log/day/history/search/update/delete/goals, tasks_list/add/
  set_done, grocery_list/add, notes_search/create) tune the things Jake does most.
- `deploy/connector/`: the tunnel (Tailscale Funnel by default; ngrok or Cloudflare also work) as `jakes-brain-tunnel.service`, and
  `setup-connector.sh` (run from the Mac). Only :4801 is tunnelled; :4800 stays LAN/tailnet-only.
- `server/apps/_connector_auth.js`: the sign-in, an OAuth 2.1 authorization server (discovery,
  dynamic client registration, PKCE S256, refresh rotation) with one user: Jake's password, an scrypt
  hash in `DATA/connector/password`, settable only from the private app. Redirects are limited to
  Claude's callback and loopback. Tables `connector_clients`, `connector_tokens` (hashes only,
  migration `connector-1`), so a deploy restart keeps Claude signed in.
- On the private desktop, Settings → Claude connector shows status, address, password controls,
  signed-in clients and "Sign everything out". Password changes and sign-out revoke app sessions too.
- App sign-in reuses the existing password, with 90-day Secure/HttpOnly/SameSite device cookies.
  Private loopback-only pairing can mint a short-lived, one-use token; native installation passes
  it through a protected file/process environment and redeems it in a POST body. Never a URL.
- Public Settings offers "Sign out this device"; credential administration stays on the PC.

## Desktop version (added 2026-11-02)

Jake also uses the app on the Linux PC itself, opened to the Graph. The desktop version is the
same web app in a chromeless browser window (Chrome/Chromium `--app=` mode), plus a GNOME
launcher entry, so it behaves like an installed app.

- **Core CSS for wide screens** (the `desktop` builder owns these edits in `web/styles.css`
  and, if needed, `web/launcher.js`; nothing else in core):
  `@media (min-width: 700px)`: the launcher is centred with max-width 760px, 6-column grid,
  76px tiles with 16px radius, labels 12px, dock centred with the same tile size, hover state
  (tile scales 1.04, cursor pointer); the `#app` layer centres a column of max-width 980px with
  the page background on both sides, and the nav bar spans that column — EXCEPT an app whose
  root has the class `full-bleed` (graph and the JakeTube watch page may add it), which gets the
  whole window. Keyboard: Escape = back/home. No layout change below 700px.
- `deploy/desktop/` (the `desktop` builder owns it):
  - `jakes-data.desktop` — `Name=Jake's Brain`, `Exec=<home>/jakes-data-app/deploy/desktop/open.sh %u`,
    `Icon=jakes-data`, `StartupWMClass=JakesData`, `Categories=Utility;`.
  - `open.sh [route]` — opens `http://localhost:4800/#/<route or empty>` in an app window:
    `BROWSER --app=URL --class=JakesData --user-data-dir=$HOME/.config/jakes-data-app-window --window-size=1280,860`
    where BROWSER is the first of `google-chrome`, `google-chrome-stable`, `chromium`,
    `chromium-browser`, `brave-browser` found on PATH (also look in /snap/bin and flatpak
    exports); if none, fall back to `firefox --kiosk`-less plain `firefox --new-window URL` and
    print a note. If a JakesData window is already open, just focus it (wmctrl if present,
    else open anyway).
  - `install-desktop.sh` — run ON THE PC: copies the .desktop file (with `<home>` expanded) to
    `~/.local/share/applications/`, the icon (`web/icons/icon-512.png`) to
    `~/.local/share/icons/hicolor/512x512/apps/jakes-data.png`, runs `update-desktop-database`
    and `gtk-update-icon-cache` when present, and prints how to pin it to the dash.
  - `open.sh --fullscreen <route>` — the route full screen (`--start-fullscreen`) in its own browser
    profile and window class `JakesDataFull`, because a window opened by an already-running profile
    ignores that flag; asking again replaces the one that is up. `jakes-dashboard.desktop` is the
    "Dashboard" launcher for it, installed by `install-desktop.sh` beside the main one.
  - Everything must be plain bash, no sudo.

### server / settings
- `server` = the v1 Home view moved into `web/apps/server/` (no server changes).
- `settings` = the v1 About view moved into `web/apps/settings/` + rows for: Weather city
  (read-only, "set it in Weather"), JakeGPT default model (picker from `/api/jakegpt/models`
  → writes settings `gpt.model`), units. Keep "Reload" and the "How to update" blurb.

## Testing conventions (all builders)

- Local server for tests: `JAKESDATA_PORT=<your port> JAKESDATA_DATA=<scratch>/data JAKESDATA_WEB=<repo>/web JAKESDATA_CONFIG=<scratch>/config.json node server/index.js`
  — copy `server/config.json` to the scratch dir and point `fileRoots`/`videoChannels` at
  scratch folders you populate (for JakeTube make two short test MP4s with ffmpeg:
  `ffmpeg -f lavfi -i testsrc=size=640x360:rate=30 -t 8 -pix_fmt yuv420p out.mp4`).
  ffmpeg on the Mac: use `which ffmpeg` (Homebrew); if absent, say so and skip thumb tests.
- Browser checks: Playwright is at `/Users/jacobbeauchamp/.pyenv/versions/devika_python_virtual_env/bin/python`
  (`channel="chrome"`, viewport 390×844, deviceScaleFactor 2, both colour schemes, `is_mobile=True`).
  Open `http://localhost:<port>/#/<app>` and LOOK at the screenshots with the Read tool.
- Ollama on the Mac: `/opt/homebrew/bin/ollama` (`ollama serve` if not running; `ollama list`;
  pull `llama3.2:3b` if there is no model). Point tests at it with `JAKESDATA_OLLAMA`.
- Never `git commit`/`push`, never ssh to the PC, never edit files outside the directories you own.

## Deploy (deploy/) — already written by Jake's assistant, read before changing

- The PC copy at `~/jakes-data-app` is a normal git clone with
  `receive.denyCurrentBranch = updateInstead`; the Mac repo has remote `pc`.
  `deploy/deploy.sh "msg"` commits everything and `git push pc HEAD:main`; the PC's
  `.git/hooks/post-update` restarts `jakes-data.service` if `server/` or `deploy/` changed
  (web-only pushes need no restart — the server reads files from disk every request).
- `deploy/jakes-data.service` runs `node server/index.js` with the nvm node path, `Restart=always`.
