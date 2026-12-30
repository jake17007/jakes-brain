# Jake's Brain

Jake's personal app. On the iPhone it is a thin native shell; on the Linux PC it is a
chromeless browser window. Both show the same web app served by the PC, so editing the files
on the PC changes the app everywhere within about 30 seconds. Nothing goes through the App Store.

```
iPhone (JakesData.app, WKWebView) ──public HTTPS + sign-in──▶ PC :4801 gateway → :4800
PC desktop window (Brave --app)   ──localhost──────────────▶   ├── web/      launcher + apps (plain HTML/CSS/JS)
                                                               ├── server/   JSON API + SQLite + media
                                                               └── jakes-data.service (systemd --user)
```

## What's inside

The first screen is a home screen: a grid of tiles plus a dock. Each tile is one of Jake's own apps:

| app | what it is |
|---|---|
| Dashboard | one screen for the PC's monitor: today's calories and protein, smoothed weight and body fat from a Withings scale against their plan, the last 14 days of workouts (by kind), reels posted (from Meta, with each reel's views) and meditation, net worth against the net-worth goal's plan line, and the Instagram account's last 14 days from Meta (views, interactions, new followers, the newest posts' numbers). `deploy/desktop/open.sh --fullscreen dashboard` (or the "Dashboard" launcher) shows it full screen |
| Notes | title + body notes with autosave, search, pin, `#tags` and `[[links]]` |
| Tasks | checklist (open / done), badge on the tile |
| Groceries | shopping list grouped by aisle, check items into the cart, "Buy again" chips, badge on the tile |
| Cameras | Switch between Fridge and Cupboard to see the latest full photo, battery level and grocery detections. Tap to add an item to Groceries. |
| Activity | Switch between Camera 1 and Camera 2 to see each camera’s private timeline, battery and photo storage status. Each camera checks every minute. Pause, resume or switch to 30-second checks for ten minutes on the selected camera. Only the signed-in app and local desktop can access observations. |
| Workout | Daily training program with ordered exercises, prescriptions, assessments and progress; live workout logging with the time pinned on top, weight suggestions, per-exercise history, form-video links, hold timers, rest timers that ding and stay on the lock screen, personal records |
| Food | calorie + macro log: today against goals, entries by meal, 30-day history, one-tap usuals. Claude logs to it through the connector |
| Calendar | month grid, day agenda, events |
| Jakestagram | private Instagram: post photos and videos from the phone, feed + grid, hearts |
| JakeTube | YouTube feed of jvscholz, sentdex and Tina Huang (newest uploads, played in the app) |
| JakeGPT | private ChatGPT on the PC's Ollama, streaming, conversations saved |
| Habits | daily check-ins, streaks, 7-day strip |
| Meditation | a timer with a bell when it starts and when it ends; the end still rings with the screen off (a lock-screen countdown and notification on the iPhone); finished sessions tick the Meditate habit |
| Goals | long-term goals with a why, target date, milestones, check-ins and progress; Claude can check in for you |
| Finances | net worth over time, cash, credit-card debt and crypto from SimpleFIN Bridge (Chase, Wells Fargo, Coinbase), with transactions; read-only |
| Files | read-only browser of PC folders with previews |
| Weather | Open-Meteo forecast for a chosen city |
| Reminders | timed reminders that pop up as iPhone notifications, even with the app closed |
| Reels | today's proposed reels, hook ideas and top performers from the reels tracker |
| Deals | brand deals, deliverables, invoices and what's owed; due dates appear in Calendar |
| People | contact list; `@handle` in any note or deal links that person in the Graph |
| Graph | Obsidian-style graph of everything above, linked by day, tag, note links and @mentions |
| Server | the PC at a glance: uptime, load, memory, disk, one row per service |
| Settings | address in use, deployed build, Reload, per-app settings |

## Claude connector

Claude (the app, claude.ai, Claude Code) can use Jake's Brain like it uses Notion: log food, check
today's totals, add tasks, groceries and notes. It is a custom connector served by the PC through a
tunnel. The same public HTTPS address also serves the iPhone app behind a separate device sign-in.
The PC stores all data; the phone needs internet access and no Tailscale app or VPN.
Claude can do everything the app does, and anything you add shows up by itself after a deploy.
Setup: `deploy/connector/README.md`. Manage the password and Claude connection in Settings → Claude
connector on the PC. Public app sessions last 90 days and can be signed out from Settings.

## Making changes

**From Claude on your phone:** open this repo in Claude Code and ask for the change. When it pushes,
a GitHub Action merges its `claude/*` branch into `main`, the PC pulls within about 45 seconds, and
the app reloads itself. Your laptop can be closed; only the PC has to be on.

**From the Mac:** `deploy/deploy.sh "what changed"` commits, pushes to GitHub, and tells the PC to
pull right away.

Don't edit files on the PC directly. GitHub is the source of truth and the PC only fast-forwards.

**Adding an app:** add an entry to `web/apps.json`, create `web/apps/<id>/index.js` (export
`{ mount(root, ctx), unmount(), route(sub) }`) and `styles.css` (every selector prefixed
`.app-<id>`), an icon `web/icons/app-<id>.svg`, and, if it needs data, `server/apps/<id>.js`
(export `{ id, migrations, register(r, ctx) }`). The server picks modules up on restart; the
launcher picks tiles up on reload. Claude's connector picks it up too, so describe the routes and
request bodies in the module's header comment. `SPEC.md` has the full contract and `web/apps/tasks/` plus
`server/apps/tasks.js` are the smallest complete example.

**Native shell** (`ios/`): rarely needed. Plug the phone in, unlock it, and run
`JAKESDATA_DEVICE_UDID='your-device-udid' deploy/install-on-phone.sh`. Keep the actual device
identifier in local shell configuration, outside Git. `deploy/launch-paired-phone.py` uses the
same environment variable or an explicit `--device` argument. Simulator: `deploy/run-sim.sh`.

## Desktop version (on the PC)

```bash
deploy/desktop/install-desktop.sh      # once: adds "Jake's Brain" to the GNOME app grid
deploy/desktop/open.sh graph           # opens a window straight to the Graph
```

The window is Brave in app mode pointed at `http://localhost:4800`, so it is the same app.

## First-time PC setup

```bash
deploy/setup-pc.sh
```

## Where things live

| | |
|---|---|
| Public iPhone app | https://jakes-brain.tail7a4a30.ts.net (sign-in required) |
| PC over Tailscale | http://100.106.249.89:4800 |
| PC on home WiFi | http://192.168.1.81:4800 |
| Database | `~/jakes-data-app-data/jakesdata.db` on the PC (never in the repo) |
| Uploads | `~/jakes-data-app-data/media/<app>/` |
| Thumbnails (regenerable) | `~/jakes-data-app-data/cache/<app>/` |
| Core API | `/api/health` · `/api/version` · `/api/status` · `/api/settings` · `/api/apps` |
| App APIs | `/api/<app>/…` (see SPEC.md) |
