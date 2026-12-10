// Dashboard: one read-only screen, made for the PC's monitor. Today's calories and protein, the
// smoothed weight and body fat against their plan, the last 14 days of workouts (by kind), reels
// posted and meditation, and net worth against the net-worth goal. It owns no data: every number comes from another app.
// Routes:
//   GET /api/dashboard?days=14&today=YYYY-MM-DD
//       -> { today, dates, generated_at, food, body, workouts, reels, meditation, networth }
//          days 7..31 (default 14); today defaults to the PC's local date; dates ascend to today
//
// food:       { calories, protein, goals: { calories, protein } }           (Food's day totals and goals)
// body:       { connected, sync_error, latest, change, plan, points: [{ t, weight_lb, fat_pct, weight_trend_lb,
//             fat_trend_pct }] }   the Body app's readings (up to 1500 days back) with their smoothed trend,
//             and its plan ({ start, waypoints }) for the plan lines; latest is null with no readings
// workouts:   { days: { 'YYYY-MM-DD': [{ id, title, kind, minutes }] } }    kind = the title without its
//             "Week 3 · " style prefix, e.g. "Upper B"
// reels:      { days: { 'YYYY-MM-DD': <reels posted> }, checked_at, known_through, stale }
//             from the reels tracker on this PC (cfg.tracker.url / cfg.tracker.username, the same as
//             the Reels app). checked_at = the tracker's last successful look at the account; when
//             that is over 36 hours old, stale is true and days after known_through are unknown,
//             not "nothing posted".
// meditation: { days: { 'YYYY-MM-DD': { seconds, checked } } }   seconds from the Meditation app's
//             finished sessions, checked = the Habits habit named "Meditate…" is ticked that day
// networth:   { net_worth, as_of, points: [{ date, value }], goal: { id, title, start_value, start_date,
//               target_value, target_date } | null }   goal = the goal Finances is linked to
//             or { locked: true } while Finances is locked, or { empty: true } with no accounts.
// hide_money: true unless the setting `dashboard.hide_money` is false (PATCH /api/settings). While it is
//             true networth is just { hidden: true }: no figure, no history, no goal amounts leave the server,
//             and the Dashboard shows the same fixed placeholder whatever the numbers are.
// A part whose app is missing or unreachable is { unavailable: true }; the rest still answers.
//
// Finances lock: this route follows it. The caller's X-Finances-Unlock token is passed on, so a
// phone sees net worth here only while Finances is unlocked there. The one exception is the PC's
// own screen (a browser on this machine talking to this port directly), which is not asked for the
// PIN: a wall display cannot type one every five minutes. The public gateway forwards a fixed
// list of headers that leaves Sec-Fetch-Site out, and every other device is not loopback, so
// neither can pass for the PC's screen.
import { HttpError } from '../http.js';
import { cached, day, localDay } from './_lib.js';

const MAIN_PORT = Number(process.env.JAKESDATA_PORT) || 4800;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const OWN_HOSTS = new Set([`localhost:${MAIN_PORT}`, `127.0.0.1:${MAIN_PORT}`, `[::1]:${MAIN_PORT}`]);
const STALE_MS = 36 * 3600_000;
const PREFIX = /^(week|wk|day|phase|block|cycle)\s*\d+$/i;

export default {
  id: 'dashboard',
  migrations: [],
  register(r, ctx) {
    const { db, cfg, tools, log } = ctx;

    // Another app's route, over loopback, so that app keeps its own rules.
    async function local(path, headers = {}) {
      const res = await fetch(`http://127.0.0.1:${MAIN_PORT}${path}`, { headers, signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        const err = new Error(`GET ${path.split('?')[0]} -> HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }

    // One part failing (an app not installed, the tracker down) must not blank the screen.
    // The same complaint is logged once, not on every refresh.
    const complaints = new Map();
    async function part(name, load) {
      try {
        const value = await load();
        complaints.delete(name);
        return value;
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        if (complaints.get(name) !== message) {
          complaints.set(name, message);
          log.warn(`${name}: ${message}`);
        }
        return { unavailable: true };
      }
    }

    async function food(today) {
      const { totals = {}, goals = {} } = await local(`/api/food/day/${today}`);
      return {
        calories: Math.round(totals.calories || 0),
        protein: Math.round(totals.protein || 0),
        goals: { calories: goals.calories ?? null, protein: goals.protein ?? null },
      };
    }

    let sessions = null;
    function workouts(dates) {
      // Prepared on first use: on a new database Workout's table is created after this module loads.
      sessions = sessions || db.prepare('SELECT id, title, started_at, ended_at FROM workout_sessions WHERE started_at >= ? ORDER BY started_at');
      const wanted = new Set(dates);
      const days = {};
      // A day early on purpose: started_at is UTC, the window is local days.
      for (const row of sessions.all(new Date(Date.parse(`${dates[0]}T00:00:00`) - 86_400_000).toISOString())) {
        const date = localDay(new Date(row.started_at));
        if (!wanted.has(date)) continue;
        const minutes = Math.max(0, Math.round((Date.parse(row.ended_at) - Date.parse(row.started_at)) / 60_000)) || 0;
        (days[date] = days[date] || []).push({ id: Number(row.id), title: row.title, kind: kindOf(row.title), minutes });
      }
      return { days };
    }

    const tracker = String(cfg.tracker?.url || 'http://127.0.0.1:3000').replace(/\/$/, '');
    const username = cfg.tracker?.username || 'jakebeau_';
    const posted = cached(300_000, async () => {
      const creators = await tools.fetchJson(`${tracker}/api/creators`, { timeout: 8000 });
      const me = (Array.isArray(creators) ? creators : creators.creators || []).find((c) => c.username === username);
      if (!me) throw new Error(`${username} is not in the reels tracker`);
      const list = await tools.fetchJson(`${tracker}/api/reels?creator=${encodeURIComponent(me.id)}`, { timeout: 8000 });
      return {
        checked_at: trackerTime(me.last_polled_at),
        posts: (Array.isArray(list) ? list : []).map((reel) => Date.parse(reel.posted_at)).filter(Number.isFinite),
      };
    });
    async function reels(dates) {
      const { checked_at, posts } = await posted();
      const wanted = new Set(dates);
      const days = {};
      for (const ms of posts) {
        const date = localDay(new Date(ms));
        if (wanted.has(date)) days[date] = (days[date] || 0) + 1;
      }
      const checked = checked_at ? Date.parse(checked_at) : NaN;
      return {
        days,
        checked_at,
        known_through: Number.isFinite(checked) ? localDay(new Date(checked)) : null,
        stale: !Number.isFinite(checked) || Date.now() - checked > STALE_MS,
      };
    }

    async function meditation(dates, today) {
      const query = `?days=${dates.length}&today=${today}`;
      const [timer, habits] = await Promise.allSettled([local(`/api/meditation${query}`), local(`/api/habits${query}`)]);
      if (timer.status === 'rejected' && habits.status === 'rejected') throw timer.reason;
      const days = {};
      const at = (date) => (days[date] = days[date] || { seconds: 0, checked: false });
      if (timer.status === 'fulfilled') {
        for (const [date, seconds] of Object.entries(timer.value.days || {})) if (Number(seconds) > 0) at(date).seconds = Number(seconds);
      }
      if (habits.status === 'fulfilled') {
        const habit = (habits.value.habits || []).find((h) => !h.archived && /^meditat/i.test(h.name));
        for (const date of (habit && habit.checks) || []) at(date).checked = true;
      }
      return { days };
    }

    // Every reading there is (the longest chart range shows the whole history).
    async function body() {
      const data = await local('/api/body?days=1500');
      return {
        connected: data.connected,
        sync_error: (data.sync && data.sync.last_error) || '',
        latest: data.latest,
        change: data.change,
        plan: data.plan,
        points: (data.points || []).map(({ t, weight_lb, fat_pct, weight_trend_lb, fat_trend_pct }) => ({ t, weight_lb, fat_pct, weight_trend_lb, fat_trend_pct })),
      };
    }

    async function networth(req) {
      const trusted = ownScreen(req) || req.headers['x-jakesdata-connector'] === '1';
      const headers = trusted ? { 'X-JakesData-Connector': '1' } : { 'X-Finances-Unlock': String(req.headers['x-finances-unlock'] || '') };
      let overview;
      let history;
      try {
        [overview, history] = await Promise.all([local('/api/finances', headers), local('/api/finances/history?days=all', headers)]);
      } catch (err) {
        if (err.status === 423) return { locked: true };
        throw err;
      }
      if (!(overview.accounts || []).some((a) => !a.hidden)) return { empty: true };
      let goal = null;
      if (overview.goal_link) {
        const g = (await local(`/api/goals/${overview.goal_link.goal_id}`)).goal;
        if (g && g.target_value !== null && g.target_date) {
          goal = {
            id: g.id, title: g.title, start_value: g.start_value ?? 0, start_date: localDay(new Date(g.created_at)),
            target_value: g.target_value, target_date: g.target_date,
          };
        }
      }
      return {
        net_worth: overview.summary.net_worth,
        as_of: overview.sync ? overview.sync.last_success : null,
        points: (history.points || []).map((p) => ({ date: p.date, value: p.net_worth })),
        goal,
      };
    }

    r.get('/api/dashboard', async (req, res, { query }) => {
      const today = day(query.today, 'today') || localDay();
      const count = query.days === undefined || query.days === '' ? 14 : Number(query.days);
      if (!Number.isInteger(count) || count < 7 || count > 31) throw new HttpError(400, 'days must be 7..31');
      const dates = datesEnding(today, count);
      // Hidden money is not sent at all, so nothing on the screen or in the page can give it away.
      const hideMoney = ctx.settings.get('dashboard.hide_money', true) !== false;
      const [f, b, w, p, m, n] = await Promise.all([
        part('food', () => food(today)),
        part('body', () => body()),
        part('workouts', () => workouts(dates)),
        part('reels', () => reels(dates)),
        part('meditation', () => meditation(dates, today)),
        part('net worth', () => (hideMoney ? { hidden: true } : networth(req))),
      ]);
      return { today, dates, generated_at: new Date().toISOString(), hide_money: hideMoney, food: f, body: b, workouts: w, reels: p, meditation: m, networth: n };
    });
  },
};

// The PC's own screen: see "Finances lock" in the header.
function ownScreen(req) {
  return LOOPBACK.has(req.socket.remoteAddress)
    && req.headers['sec-fetch-site'] === 'same-origin'
    && OWN_HOSTS.has(String(req.headers.host || ''));
}

// "Week 3 · Upper B" -> "Upper B": a leading "Week 3" / "Day 2" part says when, not what.
export function kindOf(title) {
  const whole = String(title || '').trim();
  const parts = whole.split(/\s+[·•|:–—-]\s+/).map((s) => s.trim()).filter(Boolean);
  const kept = parts.filter((s) => !PREFIX.test(s));
  if (!kept.length) return whole || 'Workout';
  return kept.length === parts.length ? whole : kept.join(' · ');
}

// The tracker stores SQLite UTC times ('2026-11-11 17:07:45'); ISO strings pass through.
function trackerTime(value) {
  if (!value) return null;
  const text = String(value);
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function datesEnding(today, count) {
  const out = [];
  const d = new Date(`${today}T12:00:00`);
  d.setDate(d.getDate() - (count - 1));
  for (let i = 0; i < count; i++) {
    out.push(localDay(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
}
