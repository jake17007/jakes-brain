// Only the Linux app schedules billed requests. Reloads, API reads and dashboard rotation are free.
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, readJsonBody } from '../http.js';
import { localDay } from './_lib.js';
import { metaSync } from './_meta_sync.js';
import { scrapeInstagram } from './_apify.js';

const HOUR = 3600000;
const ERRORS = {
  auth: 'Apify rejected the key', budget: 'Apify usage limit reached', profile: 'Profile unavailable',
  unavailable: 'Apify unavailable', partial: 'Reel data incomplete', storage: 'Check local key permissions',
};
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const port = Number(process.env.JAKESDATA_PORT) || 4800;
const hosts = new Set(['localhost', '127.0.0.1', '[::1]'].map(host => host + ':' + port));
export function localBrowser(req) {
  return LOOPBACK.has(req.socket?.remoteAddress) && hosts.has(req.headers.host)
    && req.headers['sec-fetch-site'] === 'same-origin' && !req.headers['x-jakesdata-connector'];
}

export const instagramMigration = {
  id: 'workstreams-3',
  sql: `
    CREATE TABLE workstreams_sync (
      username TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, attempt TEXT,
      success TEXT, last_reels TEXT, error TEXT
    );
    CREATE TABLE workstreams_readings (
      username TEXT NOT NULL, taken TEXT NOT NULL, day TEXT NOT NULL, followers INTEGER NOT NULL,
      plays_added INTEGER, reel_count INTEGER NOT NULL, PRIMARY KEY (username, taken)
    );
    CREATE TABLE workstreams_reels (
      username TEXT NOT NULL, reel TEXT NOT NULL, published TEXT NOT NULL, peak INTEGER NOT NULL,
      PRIMARY KEY (username, reel)
    );
    CREATE INDEX workstreams_reading_day ON workstreams_readings(username, day);`,
};

// Older reels start at their first observed play count. Only subsequent growth counts.
// New public reels posted since tracking began can contribute their initial plays, too.
export function record(db, username, at, { followers, complete, reels }) {
  const today = localDay(new Date(at));
  const first = db.prepare('SELECT MIN(day) AS day FROM workstreams_readings WHERE username = ? AND plays_added IS NOT NULL')
    .get(username).day || today;
  const from = first > today.slice(0, 7) + '-01' ? first : today.slice(0, 7) + '-01';
  const old = db.prepare('SELECT peak FROM workstreams_reels WHERE username = ? AND reel = ?');
  const upsert = db.prepare(`INSERT INTO workstreams_reels (username, reel, published, peak)
    VALUES (?, ?, ?, ?) ON CONFLICT(username, reel) DO UPDATE SET peak = MAX(peak, excluded.peak)`);
  const haveReels = reels.length > 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    let added = 0;
    for (const { id, postedAt, plays } of reels) {
      const last = old.get(username, id);
      const published = localDay(new Date(postedAt));
      const baseline = last?.peak ?? (published >= from ? 0 : plays);
      added += Math.max(0, plays - baseline);
      upsert.run(username, id, published, plays);
    }
    db.prepare('INSERT INTO workstreams_readings VALUES (?, ?, ?, ?, ?, ?)')
      .run(username, at, today, followers, haveReels ? added : null, reels.length);
    db.prepare(`UPDATE workstreams_sync SET success = ?, last_reels = COALESCE(?, last_reels), error = ?
      WHERE username = ?`).run(at, complete && haveReels ? at : null, complete && haveReels ? null : 'partial', username);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// This record is deliberately separate from the editable monthly Insights readings.
export function instagramSync({ db, dataDir, cfg }, { scrape = scrapeInstagram, clock = Date.now, meta } = {}) {
  const username = String(cfg?.tracker?.username || '').replace(/^@/, '').toLowerCase();
  if (!dataDir || !/^[a-z0-9._]{1,30}$/.test(username)) return null;
  const dir = path.join(dataDir, 'instagram');
  const insights = metaSync({ db, dir, username, clock, meta });
  const file = path.join(dir, 'apify.key');
  const configured = () => fs.existsSync(file);
  db.prepare('INSERT OR IGNORE INTO workstreams_sync (username) VALUES (?)').run(username);
  const state = () => db.prepare('SELECT * FROM workstreams_sync WHERE username = ?').get(username);
  let busy = false;

  async function sync() {
    if (insights.active()) return insights.sync();
    if (busy || !configured()) return;
    const last = state();
    if (last.paused || last.error === 'auth' || (last.attempt && clock() - Date.parse(last.attempt) < 6 * HOUR)) return;
    busy = true;
    try {
      db.prepare('UPDATE workstreams_sync SET attempt = ? WHERE username = ?').run(new Date(clock()).toISOString(), username);
      const st = fs.lstatSync(file);
      if (!st.isFile() || (st.mode & 0o077) || st.size > 1024) throw new Error('storage');
      const key = fs.readFileSync(file, 'utf8').trim();
      if (!key || /\s/.test(key)) throw new Error('auth');
      const batch = await scrape(key, username);
      record(db, username, new Date(clock()).toISOString(), batch);
    } catch (err) {
      const safe = Object.hasOwn(ERRORS, err.message) ? err.message : 'unavailable';
      db.prepare('UPDATE workstreams_sync SET error = ? WHERE username = ?').run(safe, username);
    } finally { busy = false; }
  }
  const requestSync = () => { sync().catch(() => {}); };
  function schedule() {
    setTimeout(requestSync, 3500).unref();
    setInterval(requestSync, 60_000).unref();
  }
  function status(req, today, plan) {
    if (insights.active()) return insights.status(today, plan);
    const row = state();
    const isOld = row.success && clock() - Date.parse(row.success) > 8 * HOUR;
    const mode = !configured() ? 'unconfigured' : row.paused ? 'paused' : busy ? 'syncing'
      : row.error || isOld ? row.success ? 'stale' : 'error' : row.success ? 'ready' : 'syncing';
    const left = today.slice(0, 7) + '-01';
    const from = plan?.start?.slice(0, 7) === today.slice(0, 7) ? plan.start : left;
    const end = plan?.end && plan.end.slice(0, 7) === today.slice(0, 7) ? plan.end : '9999-12-31';
    const latest = db.prepare(`SELECT taken, followers FROM workstreams_readings
      WHERE username = ? AND day BETWEEN ? AND ? ORDER BY taken DESC LIMIT 1`).get(username, left, today);
    const totals = db.prepare(`SELECT SUM(plays_added) AS plays, MIN(day) AS since, MAX(taken) AS last
      FROM workstreams_readings WHERE username = ? AND day BETWEEN ? AND ? AND day < ? AND plays_added IS NOT NULL`)
      .get(username, from, today, end);
    return { username, state: mode, lastSuccess: row.success, error: ERRORS[row.error] || null,
      canConfigure: localBrowser(req), followers: latest?.followers ?? null, views: totals.plays,
      since: totals.since, viewsUpdated: totals.last };
  }

  async function configure(req) {
    if (!localBrowser(req) || req.headers.origin !== 'http://' + req.headers.host ||
        req.headers['content-type']?.split(';')[0] !== 'application/json') {
      throw new HttpError(403, 'Configure Apify in the local dashboard on the PC.');
    }
    if (insights.active()) throw new HttpError(409, 'Meta sync is active on this PC.');
    const body = await readJsonBody(req, { limit: 2048 });
    if (Object.keys(body).length !== 1) throw new HttpError(400, 'Choose one change at a time.');
    if (typeof body.paused === 'boolean' && configured()) {
      db.prepare('UPDATE workstreams_sync SET paused = ? WHERE username = ?').run(Number(body.paused), username);
      if (!body.paused) requestSync();
    } else if (typeof body.token === 'string' && /^[\x21-\x7e]{16,512}$/.test(body.token.trim())) {
      if (busy) throw new HttpError(409, 'Wait until this refresh finishes.');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const key = body.token.trim();
      // Re-submitting the same token must not reset the spending limit or retry a rejected token.
      if (configured()) {
        const st = fs.lstatSync(file);
        if (st.isFile() && !(st.mode & 0o077) && st.size <= 1024 && fs.readFileSync(file, 'utf8').trim() === key) {
          db.prepare('UPDATE workstreams_sync SET paused = 0 WHERE username = ?').run(username);
          requestSync();
          return { ok: true };
        }
      }
      const temp = file + '.' + crypto.randomUUID();
      fs.writeFileSync(temp, key, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
      db.prepare('UPDATE workstreams_sync SET paused = 0, attempt = NULL, error = NULL WHERE username = ?').run(username);
      requestSync();
    } else throw new HttpError(400, 'Enter an Apify API token.');
    return { ok: true };
  }
  return { schedule, sync, configure, status, series: insights.series };
}
