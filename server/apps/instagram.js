// Instagram: the account's own numbers from Meta (the Instagram Graph API), for the Dashboard.
// Read-only toward Meta. No tile: the Dashboard's Instagram card and its "Reels posted" row show it.
// Routes:
//   GET /api/instagram?days=14&today=YYYY-MM-DD
//     -> { connected, username, followers, checked_at, refreshed_at, stale, error, paused_until, usage_pct,
//          dates, posts, latest, posted, totals }
//        days 7..31 (default 14); today defaults to the PC's local date; dates ascend to today.
//        posts: the posts made on those dates, oldest first. latest: the newest 3 posts, whatever the date.
//          { id, posted_at, date, kind ('REELS' | 'FEED'), media_type, caption, permalink, likes, comments,
//            views, reach, shares, saves, interactions, avg_watch_s }   Meta's numbers; null until read
//        posted: { reels, reels_before }  reels on those dates and on the same number of days before them
//        totals: { days: 14, since, until, current, prior } as of refreshed_at, or null: the account over the
//          last 14 days (local midnight 13 days ago until the refresh) and over the same stretch just before.
//          Each { views, reach, accounts_engaged, interactions, likes, comments, shares, saves, profile_views,
//          link_taps, follows, unfollows }. Meta reports follows and unfollows about two days late.
//        stale: no successful check in 36 hours. connected: the Meta key file is there and readable.
//
// Meta key: the same private file as the Work view's Meta sync, DATA/instagram/meta.json (mode 600):
//   { "token", "accountId", "login": "facebook" | "instagram" }. Read on every run, so a replaced key is
//   picked up without a restart. Never stored in the database, returned or logged, and errors keep only a code.
//
// Calls stay far below Meta's limits (Jake: "make sure you're not hitting any rate limits or coming even close"):
//   every 15 min  one call: followers and the newest 25 posts, so a new reel shows within 15 minutes
//   every 2 h     about 10 more: the 14-day totals now and before (4 calls) and each post from the last
//                 14 days plus the newest 3 (one call each, at most 20)
//   That is about 10 calls an hour. Meta's usage headers are read on every answer: from 25% of any limit
//   the 15-minute checks stop and the refresh drops to every 6 hours; at 50%, when Meta names a wait, or on
//   a rate-limit error, nothing is called for 6 hours (or Meta's wait, if longer). A failed run waits 15
//   minutes; a rejected key waits until the file is replaced. The route only reads the database, so page
//   loads and refreshes never call Meta. The times live in the database and survive restarts.
import fs from 'node:fs';
import path from 'node:path';
import { day, localDay } from './_lib.js';

const VERSION = 'v27.0';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FIRST_TICK_MS = 40_000;
const TICK_MS = MINUTE;
const CHECK_MS = 15 * MINUTE;
const REFRESH_MS = 2 * HOUR;
const SLOW_REFRESH_MS = 6 * HOUR;
const PAUSE_MS = 6 * HOUR;
const SLOW_PCT = 25;
const STOP_PCT = 50;
const STALE_MS = 36 * HOUR;
const WINDOW_DAYS = 14;
const KEEP_DAYS = 31;          // the post list is kept complete this far back (the Dashboard shows up to 31 days)
const PAGE = 25;
const LATEST = 3;
const MAX_POSTS_PER_REFRESH = 20;
const MAX_BYTES = 2 * 1024 * 1024;
const POST_FIELDS = 'id,timestamp,media_product_type,media_type,permalink,caption,like_count,comments_count';
const ACCOUNT_METRICS = 'views,reach,accounts_engaged,total_interactions,likes,comments,shares,saves,profile_views,website_clicks';
const POST_METRICS = {
  REELS: 'views,reach,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time',
  FEED: 'views,reach,likes,comments,shares,saved,total_interactions',
};
const ERRORS = {
  auth: 'Meta access needs renewing', permissions: 'A Meta permission is missing', profile: 'Meta could not find the account',
  limit: 'Meta asked to slow down', unavailable: 'Meta did not answer', storage: 'The Meta key file is unreadable',
};
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const iso = (ms) => new Date(ms).toISOString();

class MetaError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

// Meta's error codes, reduced to what the schedule needs to know.
export function classify(status, code) {
  if (status === 429 || [4, 17, 32, 613, 80001, 80002].includes(code)) return 'limit';
  if (status === 401 || code === 190 || code === 102) return 'auth';
  if (status === 403 || code === 3 || code === 10 || (code >= 200 && code < 300)) return 'permissions';
  if (status === 404 || code === 803) return 'profile';
  if (code === 100) return 'unsupported';
  return 'unavailable';
}

// The highest share of any Meta limit an answer reports (0..100), and Meta's own wait in minutes.
// X-App-Usage is one object; X-Business-Use-Case-Usage is { <id>: [ {…}, … ] } (Instagram uses this one).
export function usageFrom(headers) {
  let pct = 0;
  let regain = 0;
  let seen = false;
  const take = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const key of ['call_count', 'total_cputime', 'total_time']) {
      const value = Number(o[key]);
      if (Number.isFinite(value)) { pct = Math.max(pct, value); seen = true; }
    }
    const wait = Number(o.estimated_time_to_regain_access);
    if (Number.isFinite(wait)) regain = Math.max(regain, wait);
  };
  for (const name of ['x-app-usage', 'x-page-usage', 'x-business-use-case-usage']) {
    const raw = headers && typeof headers.get === 'function' ? headers.get(name) : null;
    if (!raw) continue;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { continue; }
    if (name === 'x-business-use-case-usage') {
      for (const list of Object.values(parsed || {})) for (const o of Array.isArray(list) ? list : []) take(o);
    } else take(parsed);
  }
  return { pct: Math.round(pct), regain, seen };
}

// Meta writes times as "2026-12-18T16:47:56+0000".
export function metaTime(value) {
  const ms = Date.parse(String(value ?? '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(ms) ? iso(ms) : null;
}

// 'YYYY-MM-DD' moved by n calendar days (local time, so 23- and 25-hour days count as one day).
function shift(dayKey, n) {
  const d = new Date(`${dayKey}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDay(d);
}
const midnight = (dayKey) => new Date(`${dayKey}T00:00:00`).getTime();

// The 14 days the Dashboard shows (from local midnight 13 days ago until now) and the same stretch just
// before them, so a partly-over today is compared with a partly-over day, never with a whole one.
export function periods(nowMs, days = WINDOW_DAYS) {
  const today = localDay(new Date(nowMs));
  const since = midnight(shift(today, -(days - 1)));
  const priorSince = midnight(shift(today, -(2 * days - 1)));
  return { since, until: nowMs, priorSince, priorUntil: priorSince + (nowMs - since) };
}

function readKey(file) {
  let st;
  try { st = fs.lstatSync(file); } catch { return null; }
  try {
    if (!st.isFile() || (st.mode & 0o077) || st.size > 16_384) throw new Error('mode');
    const { token, accountId, login = 'facebook' } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof token !== 'string' || !/^[\x21-\x7e]{16,8192}$/.test(token)) throw new Error('token');
    if (typeof accountId !== 'string' || !/^[1-9]\d{0,29}$/.test(accountId)) throw new Error('account');
    if (!['facebook', 'instagram'].includes(login)) throw new Error('login');
    return { token, accountId, login, mtime: st.mtimeMs };
  } catch {
    return { broken: true, mtime: st.mtimeMs };
  }
}

// One GET against the Graph API with the key in a header (never in the address). The answer is capped,
// and anything that goes wrong becomes a bare code: request and error text can carry the key.
function client({ token, login }, use, fetchImpl) {
  const host = login === 'instagram' ? 'graph.instagram.com' : 'graph.facebook.com';
  return async (pathname, params) => {
    const url = new URL(`https://${host}/${VERSION}/${pathname}`);
    url.search = new URLSearchParams(params).toString();
    use.calls += 1;
    let res;
    let data;
    try {
      res = await fetchImpl(url.href, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      use.add(usageFrom(res.headers));
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error('too big');
        chunks.push(chunk);
      }
      data = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } catch {
      throw new MetaError(res ? classify(res.status) : 'unavailable');
    }
    if (!res.ok || data?.error) throw new MetaError(classify(res.status, Number(data?.error?.code)));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new MetaError('unavailable');
    return data;
  };
}

function meter() {
  return {
    calls: 0, pct: 0, regain: 0, seen: false,
    add({ pct, regain, seen }) {
      this.pct = Math.max(this.pct, pct);
      this.regain = Math.max(this.regain, regain);
      this.seen = this.seen || seen;
    },
  };
}

// A post from Meta's list, as stored. Anything malformed is left out rather than guessed at.
function post(raw) {
  const id = typeof raw?.id === 'string' && /^\d{1,30}$/.test(raw.id) ? raw.id : null;
  const at = metaTime(raw?.timestamp);
  if (!id || !at) return null;
  const kind = typeof raw.media_product_type === 'string' && /^[A-Z_]{1,20}$/.test(raw.media_product_type) ? raw.media_product_type : 'FEED';
  const permalink = typeof raw.permalink === 'string' && /^https:\/\/www\.instagram\.com\/[\w/-]{1,200}$/.test(raw.permalink) ? raw.permalink : null;
  const caption = typeof raw.caption === 'string' ? raw.caption.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, 280) : '';
  return {
    id, posted_at: at, date: localDay(new Date(at)), kind,
    media_type: typeof raw.media_type === 'string' ? raw.media_type.slice(0, 20) : null,
    permalink, caption,
    likes: isCount(raw.like_count) ? raw.like_count : null,
    comments: isCount(raw.comments_count) ? raw.comments_count : null,
  };
}

// The account's totals over [since, until]: two calls (the main metrics, then follows and unfollows).
async function account(get, id, since, until) {
  const base = { period: 'day', metric_type: 'total_value', since: Math.floor(since / 1000), until: Math.floor(until / 1000) };
  const out = {
    views: null, reach: null, accounts_engaged: null, interactions: null, likes: null, comments: null,
    shares: null, saves: null, profile_views: null, link_taps: null, follows: null, unfollows: null,
  };
  const rename = { total_interactions: 'interactions', website_clicks: 'link_taps' };
  const main = await get(`${id}/insights`, { ...base, metric: ACCOUNT_METRICS });
  for (const row of Array.isArray(main.data) ? main.data : []) {
    const key = rename[row?.name] ?? row?.name;
    const value = row?.total_value?.value;
    if (Object.hasOwn(out, key) && isCount(value)) out[key] = value;
  }
  const flow = await get(`${id}/insights`, { ...base, metric: 'follows_and_unfollows', breakdown: 'follow_type' });
  const results = flow.data?.[0]?.total_value?.breakdowns?.[0]?.results;
  for (const row of Array.isArray(results) ? results : []) {
    const type = row?.dimension_values?.[0];
    if (!isCount(row?.value)) continue;
    if (type === 'FOLLOWER') out.follows = row.value;
    else if (type === 'NON_FOLLOWER') out.unfollows = row.value;
  }
  return out;
}

export function createInstagram({ db, dataDir, log = console, clock = Date.now, fetchImpl = (...args) => globalThis.fetch(...args) }) {
  const file = path.join(dataDir, 'instagram', 'meta.json');
  db.prepare('INSERT OR IGNORE INTO instagram_state (id) VALUES (1)').run();
  const state = () => db.prepare('SELECT * FROM instagram_state WHERE id = 1').get();
  const setState = (fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE instagram_state SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).run(...keys.map((k) => fields[k]));
  };
  const upsertPost = db.prepare(`
    INSERT INTO instagram_posts (id, posted_at, date, kind, media_type, permalink, caption, likes, comments, seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET posted_at = excluded.posted_at, date = excluded.date, kind = excluded.kind,
      media_type = excluded.media_type, permalink = excluded.permalink, caption = excluded.caption,
      likes = excluded.likes, comments = excluded.comments, seen_at = excluded.seen_at`);
  // A post inside the span the list covered that the list no longer has was deleted or archived.
  const dropMissing = db.prepare('DELETE FROM instagram_posts WHERE posted_at >= ? AND seen_at <> ?');
  const saveNumbers = db.prepare(`UPDATE instagram_posts SET views = ?, reach = ?, likes = COALESCE(?, likes),
    comments = COALESCE(?, comments), shares = ?, saves = ?, interactions = ?, avg_watch_ms = ?, insights_at = ? WHERE id = ?`);
  const markRead = db.prepare('UPDATE instagram_posts SET insights_at = ? WHERE id = ?');
  const toRead = db.prepare(`
    SELECT id, kind, insights_at FROM instagram_posts WHERE date >= ?
    UNION
    SELECT id, kind, insights_at FROM (SELECT id, kind, insights_at FROM instagram_posts ORDER BY posted_at DESC LIMIT ?)`);
  const postsBetween = db.prepare('SELECT * FROM instagram_posts WHERE date BETWEEN ? AND ? ORDER BY posted_at');
  const newest = db.prepare('SELECT * FROM instagram_posts ORDER BY posted_at DESC LIMIT ?');
  const reelsBetween = db.prepare("SELECT COUNT(*) AS n FROM instagram_posts WHERE kind = 'REELS' AND date BETWEEN ? AND ?");
  let busy = false;
  let lastComplaint = '';

  async function sync(key, full) {
    busy = true;
    const started = clock();
    const stamp = iso(started);
    const today = localDay(new Date(started));
    setState({ attempt_at: stamp });
    const use = meter();
    const get = client(key, use, fetchImpl);
    try {
      const profile = await get(key.accountId, { fields: `username,followers_count,media_count,media.limit(${PAGE}){${POST_FIELDS}}` });
      if (typeof profile.username !== 'string' || !isCount(profile.followers_count)) throw new MetaError('profile');
      let list = Array.isArray(profile.media?.data) ? profile.media.data : [];
      let paging = profile.media?.paging;
      // A refresh pages back until the list reaches KEEP_DAYS; one page usually covers weeks of posting.
      const keepFrom = midnight(shift(today, -(KEEP_DAYS - 1)));
      const oldest = () => Math.min(...list.map((p) => Date.parse(metaTime(p?.timestamp) ?? '')).filter(Number.isFinite));
      for (let page = 0; full && page < 3 && paging?.next && typeof paging?.cursors?.after === 'string' && oldest() >= keepFrom; page++) {
        const next = await get(`${key.accountId}/media`, { fields: POST_FIELDS, limit: String(PAGE), after: paging.cursors.after });
        list = list.concat(Array.isArray(next.data) ? next.data : []);
        paging = next.paging;
      }
      const posts = list.map(post).filter(Boolean);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const p of posts) upsertPost.run(p.id, p.posted_at, p.date, p.kind, p.media_type, p.permalink, p.caption, p.likes, p.comments, stamp);
        // Only a newest-first list covers one unbroken stretch of time; anything else (a pinned older post
        // listed first, say) deletes nothing.
        const newestFirst = posts.every((p, i) => i === 0 || p.posted_at <= posts[i - 1].posted_at);
        if (posts.length && newestFirst) dropMissing.run(posts[posts.length - 1].posted_at, stamp);
        setState({ username: profile.username.toLowerCase(), followers: profile.followers_count, checked_at: stamp, error: '' });
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      if (full) {
        const p = periods(started);
        const current = await account(get, key.accountId, p.since, p.until);
        const prior = await account(get, key.accountId, p.priorSince, p.priorUntil);
        const fresh = started - (REFRESH_MS - 30 * MINUTE);
        const wanted = toRead.all(shift(today, -(WINDOW_DAYS - 1)), LATEST)
          .filter((row) => POST_METRICS[row.kind] && !(row.insights_at && Date.parse(row.insights_at) > fresh))
          .slice(0, MAX_POSTS_PER_REFRESH);
        for (const row of wanted) {
          let answer;
          try {
            answer = await get(`${row.id}/insights`, { metric: POST_METRICS[row.kind] });
          } catch (err) {
            // A key or limit problem stops the run; a post Meta has no numbers for yet is tried next time.
            if (err.code === 'limit' || err.code === 'auth') throw err;
            markRead.run(stamp, row.id);
            continue;
          }
          const v = {};
          for (const metric of Array.isArray(answer.data) ? answer.data : []) {
            const value = metric?.values?.[0]?.value ?? metric?.total_value?.value;
            if (typeof metric?.name === 'string' && isCount(value)) v[metric.name] = value;
          }
          saveNumbers.run(v.views ?? null, v.reach ?? null, v.likes ?? null, v.comments ?? null, v.shares ?? null,
            v.saved ?? null, v.total_interactions ?? null, v.ig_reels_avg_watch_time ?? null, stamp, row.id);
        }
        setState({
          totals: JSON.stringify({ days: WINDOW_DAYS, since: iso(p.since), until: iso(p.until), current, prior }),
          refreshed_at: stamp,
        });
        log.info(`instagram: refreshed with ${use.calls} Meta call${use.calls === 1 ? '' : 's'} (Meta usage ${use.pct}%)`);
      }
      lastComplaint = '';
    } catch (err) {
      const code = err instanceof MetaError && ERRORS[err.code] ? err.code : 'unavailable';
      const fields = { error: code };
      if (code === 'limit') fields.paused_until = iso(started + PAUSE_MS);
      if (code === 'auth') fields.auth_mtime = key.mtime;
      setState(fields);
      if (lastComplaint !== code) log.warn(`instagram: ${ERRORS[code]}`);
      lastComplaint = code;
    } finally {
      if (use.seen) {
        const fields = { usage_pct: use.pct, usage_at: iso(clock()) };
        if (use.pct >= STOP_PCT || use.regain > 0) {
          fields.paused_until = iso(clock() + Math.max(PAUSE_MS, use.regain * MINUTE));
          log.warn(`instagram: Meta usage at ${use.pct}%, pausing Meta calls`);
        }
        setState(fields);
      }
      busy = false;
    }
  }

  // Once a minute: is a check or a refresh due? Nothing is called while Meta asked for a pause, while a
  // rejected key is still the same file, or within 15 minutes of the last try.
  async function tick() {
    if (busy) return false;
    const key = readKey(file);
    if (!key || key.broken) return false;
    const st = state();
    const now = clock();
    if (st.paused_until && Date.parse(st.paused_until) > now) return false;
    if (st.error === 'auth' && st.auth_mtime === key.mtime) return false;
    if (st.attempt_at && now - Date.parse(st.attempt_at) < CHECK_MS) return false;
    const crowded = (st.usage_pct ?? 0) >= SLOW_PCT && st.usage_at && now - Date.parse(st.usage_at) < PAUSE_MS;
    const last = st.refreshed_at ? Date.parse(st.refreshed_at) : 0;
    const full = now - last >= (crowded ? SLOW_REFRESH_MS : REFRESH_MS) || localDay(new Date(last)) !== localDay(new Date(now));
    if (!full && crowded) return false;
    await sync(key, full);
    return true;
  }

  function schedule() {
    const run = () => { tick().catch((err) => log.warn(`instagram: ${err && err.message}`)); };
    setTimeout(run, FIRST_TICK_MS).unref();
    setInterval(run, TICK_MS).unref();
  }

  const shape = (row) => ({
    id: row.id, posted_at: row.posted_at, date: row.date, kind: row.kind, media_type: row.media_type,
    caption: row.caption, permalink: row.permalink, likes: row.likes, comments: row.comments,
    views: row.views, reach: row.reach, shares: row.shares, saves: row.saves, interactions: row.interactions,
    avg_watch_s: row.avg_watch_ms === null ? null : Math.round(row.avg_watch_ms / 100) / 10,
  });

  function read({ days, today }) {
    const dates = [];
    for (let i = days - 1; i >= 0; i--) dates.push(shift(today, -i));
    const st = state();
    const key = readKey(file);
    let totals = null;
    try { totals = JSON.parse(st.totals || 'null'); } catch { /* rewritten on the next refresh */ }
    const checked = st.checked_at ? Date.parse(st.checked_at) : NaN;
    const now = clock();
    return {
      connected: Boolean(key && !key.broken),
      username: st.username,
      followers: st.followers,
      checked_at: st.checked_at,
      refreshed_at: st.refreshed_at,
      stale: !Number.isFinite(checked) || now - checked > STALE_MS,
      error: key && key.broken ? ERRORS.storage : ERRORS[st.error] || null,
      paused_until: st.paused_until && Date.parse(st.paused_until) > now ? st.paused_until : null,
      usage_pct: st.usage_pct,
      dates,
      posts: postsBetween.all(dates[0], today).map(shape),
      latest: newest.all(LATEST).map(shape),
      posted: {
        reels: reelsBetween.get(dates[0], today).n,
        reels_before: reelsBetween.get(shift(dates[0], -days), shift(dates[0], -1)).n,
      },
      totals,
    };
  }

  return { tick, sync, read, schedule };
}

export default {
  id: 'instagram',
  migrations: [
    {
      id: 'instagram-1',
      sql: `
        CREATE TABLE IF NOT EXISTS instagram_posts (
          id           TEXT PRIMARY KEY,
          posted_at    TEXT NOT NULL,
          date         TEXT NOT NULL,
          kind         TEXT NOT NULL,
          media_type   TEXT,
          permalink    TEXT,
          caption      TEXT NOT NULL DEFAULT '',
          likes        INTEGER,
          comments     INTEGER,
          views        INTEGER,
          reach        INTEGER,
          shares       INTEGER,
          saves        INTEGER,
          interactions INTEGER,
          avg_watch_ms INTEGER,
          seen_at      TEXT NOT NULL,
          insights_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS instagram_posts_date ON instagram_posts (date);
        CREATE INDEX IF NOT EXISTS instagram_posts_posted ON instagram_posts (posted_at);
        CREATE TABLE IF NOT EXISTS instagram_state (
          id           INTEGER PRIMARY KEY CHECK (id = 1),
          username     TEXT,
          followers    INTEGER,
          checked_at   TEXT,
          refreshed_at TEXT,
          attempt_at   TEXT,
          error        TEXT NOT NULL DEFAULT '',
          auth_mtime   REAL,
          paused_until TEXT,
          usage_pct    INTEGER,
          usage_at     TEXT,
          totals       TEXT
        );
      `,
    },
  ],
  register(r, ctx) {
    const ig = createInstagram({ db: ctx.db, dataDir: ctx.dataDir, log: ctx.log });
    ig.schedule();
    r.get('/api/instagram', (req, res, { query }) => {
      const today = day(query.today, 'today') || localDay();
      const asked = Number.parseInt(query.days, 10);
      const days = Number.isFinite(asked) ? Math.min(31, Math.max(7, asked)) : WINDOW_DAYS;
      return ig.read({ days, today });
    });
  },
};
