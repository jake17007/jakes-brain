// Private Linux-side account Insights. The credential lives outside the app and its database.
import fs from 'node:fs';
import path from 'node:path';
import { localDay } from './_lib.js';
import { readMeta } from './_meta.js';

export const metaMigration = {
  id: 'workstreams-7',
  sql: `
    CREATE TABLE workstreams_meta_sync (
      username TEXT PRIMARY KEY, attempt TEXT, success TEXT, error TEXT, renew_by INTEGER
    );
    CREATE TABLE workstreams_meta_daily (
      username TEXT NOT NULL, day TEXT NOT NULL,
      followers INTEGER CHECK (followers >= 0), taken TEXT,
      views INTEGER CHECK (views >= 0), updated TEXT,
      PRIMARY KEY (username, day)
    );`,
};
const HOUR = 3600000;
const errors = {
  auth: 'Renew Meta access', permissions: 'Check Meta permissions', profile: 'Check linked profile',
  storage: 'Check Meta credentials', limit: 'Meta rate limit', unavailable: 'Meta unavailable',
  missing: 'Views pending',
};

function load(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || (st.mode & 0o077) || st.size > 16384) throw Error();
    const { token, accountId, login = 'facebook', expires, accessExpires } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof token !== 'string' || !/^[\x21-\x7e]{16,8192}$/.test(token)
        || !['instagram', 'facebook'].includes(login) || typeof accountId !== 'string'
        || !/^[1-9]\d{0,29}$/.test(accountId)) throw Error();
    const deadlines = [expires, accessExpires].filter(n => Number.isSafeInteger(n) && n > 0 && n <= 253402300799);
    return { token, accountId, login, renew: deadlines.length ? Math.min(...deadlines) : null };
  } catch { throw Error('storage'); }
}

// Server-local calendar dates, including 23- and 25-hour days.
function offset(day, n) {
  const d = new Date(day + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return localDay(d);
}
const midnight = day => Date.parse(day + 'T00:00:00') / 1000;
// A partial reading is useful today. It must never become a completed day's total.
const complete = row => row.views !== null && localDay(new Date(row.updated)) > row.day;

export function metaSync({ db, dir, username, clock, meta = readMeta }) {
  const file = path.join(dir, 'meta.json');
  const state = () => db.prepare('SELECT * FROM workstreams_meta_sync WHERE username = ?').get(username);
  let selected = Boolean(state()), busy = false;
  // Sticky even if the token expires, is removed, or fails validation. A Meta issue must
  // never silently restart metered Apify jobs. A file can be installed between restarts.
  function active() {
    if (!selected && fs.existsSync(file)) {
      db.prepare('INSERT OR IGNORE INTO workstreams_meta_sync (username) VALUES (?)').run(username);
      selected = true;
    }
    return selected;
  }
  const rows = (from, today) => db.prepare(`SELECT day, followers, taken, views, updated
    FROM workstreams_meta_daily WHERE username = ? AND day BETWEEN ? AND ? ORDER BY day`).all(username, from, today);
  const putViews = db.prepare(`INSERT INTO workstreams_meta_daily (username, day, views, updated)
    VALUES (?, ?, ?, ?) ON CONFLICT(username, day) DO UPDATE SET views = excluded.views, updated = excluded.updated`);
  const putFollowers = db.prepare(`INSERT INTO workstreams_meta_daily (username, day, followers, taken)
    VALUES (?, ?, ?, ?) ON CONFLICT(username, day) DO UPDATE SET followers = excluded.followers, taken = excluded.taken`);

  async function sync() {
    const ms = clock(), at = new Date(ms).toISOString(), today = localDay(new Date(ms));
    const last = state();
    if (busy || !last || (last.attempt && ms - Date.parse(last.attempt) < 6 * HOUR)) return;
    busy = true;
    try {
      db.prepare('UPDATE workstreams_meta_sync SET attempt = ? WHERE username = ?').run(at, username);
      const { renew, ...auth } = load(file);
      // Data-access deadlines can move on Meta's side. Only a rejected token stops a read.
      const existing = new Set(rows(offset(today, -30), today).filter(complete).map(r => r.day));
      const windows = [];
      // Fill gaps once and revisit the last three completed days to pick up late reports.
      for (let n = 0; n <= 30; n++) {
        const day = offset(today, -n);
        if (n > 3 && existing.has(day)) continue;
        const since = midnight(day);
        const until = n === 0 ? Math.floor(ms / 1000) : midnight(offset(day, 1)) - 1;
        if (until > since) windows.push({ day, since, until });
      }
      const result = await meta({ ...auth, username, windows });
      if (result.accountId !== auth.accountId || !Number.isSafeInteger(result.followers)
          || result.followers < 0 || result.views.length !== windows.length) throw Error('profile');
      db.exec('BEGIN IMMEDIATE');
      try {
        putFollowers.run(username, today, result.followers, at);
        for (const [i, value] of result.views.entries()) {
          if (value !== null) putViews.run(username, windows[i].day, value, at);
        }
        const error = result.views.every(v => v === null) ? 'missing' : null;
        db.prepare('UPDATE workstreams_meta_sync SET success = ?, error = ?, renew_by = ? WHERE username = ?')
          .run(at, error, renew, username);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    } catch (e) {
      const code = Object.hasOwn(errors, e.message) ? e.message : 'unavailable';
      db.prepare('UPDATE workstreams_meta_sync SET error = ? WHERE username = ?').run(code, username);
    } finally { busy = false; }
  }

  function series(today, plan) {
    const key = today.slice(0, 7);
    const start = plan?.start?.slice(0, 7) === key ? plan.start : key + '-01';
    const end = plan?.end?.slice(0, 7) === key ? plan.end : '9999-12-31';
    // Never add public Reel plays or bridge unknown days in an account total.
    let expected = start, sum = 0;
    const history = [], daily = [], priorViews = [];
    let latest, updated = null;
    const before = offset(today, -30);
    for (const row of rows(before, today)) {
      const { day, followers } = row;
      const views = day === today || complete(row) ? row.views : null;
      if (views !== null && day > before) daily.push({ day, views });
      if (day.slice(0, 7) !== key) continue;
      // The dashboard can plot the whole calendar month even when the plan starts
      // mid-month. These days are context only and never count toward the plan.
      if (day < start && views !== null) priorViews.push({ day, views });
      const point = { day };
      if (followers !== null) { latest = followers; point.followers = followers; }
      if (day === expected && day < end && views !== null) {
        point.views = sum += views;
        updated = row.updated;
        expected = offset(day, 1);
      }
      if (point.views != null || point.followers != null) history.push(point);
    }
    return { history, daily, priorViews, followers: latest ?? null, views: updated ? sum : null, since: updated ? start : null, viewsUpdated: updated };
  }

  function status(today, plan) {
    const s = state();
    const stale = s.success && clock() - Date.parse(s.success) > 8 * HOUR;
    const mode = busy ? 'syncing' : s.error || stale ? s.success ? 'stale' : 'error' : s.success ? 'ready' : 'syncing';
    const { followers, views, since, viewsUpdated } = series(today, plan);
    return { provider: 'meta', username, state: mode, lastSuccess: s.success, canConfigure: false,
      error: errors[s.error] || null, renewBy: s.renew_by ? new Date(s.renew_by * 1000).toISOString() : null,
      followers, views, since, viewsUpdated };
  }
  return { active, sync, status, series };
}
