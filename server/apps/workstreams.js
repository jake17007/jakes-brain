// Dashboard workstreams and Instagram metrics. Independent of Tasks and Goals.
//   GET   /api/workstreams?today=YYYY-MM-DD -> {items, month, plan, instagram, history, insights, followers}
//         All items by id. History runs from the first of the selected month through today:
//         manual [{day, views?, new?, net?, total?}], apify [{day, followers, views}].
//         Missing days have no row. Apify views are cumulative observed gains, null on unsampled days.
//         followers [{day, followers, source, taken}] gives the latest daily total over the last
//         30 calendar days plus today. Timestamped samples take priority over manual totals.
//         With Meta, history.meta holds cumulative account views within the plan and total followers.
//         history.priorViews, when present, contains this month's daily counts before the plan start.
//         history.dailyViews gives the last 30 calendar days of account views (including today so far).
//   PUT   /api/workstreams/insights/:day {views30, views14?} -> {insights}. An Instagram-only
//         rolling snapshot as of YYYY-MM-DD. Never added to progress. Send {views30:null} to remove.
//   PUT   /api/workstreams/plan {start, end, base, goal, perK} -> {plan}. Dates are YYYY-MM-DD,
//         start inclusive and end exclusive. base and goal are follower totals, perK is follows per
//         1,000 views. Send {enabled:false} to clear this plan. The default is null.
//   POST  /api/workstreams/items {lane, text, note?, status?, date?} -> 201 {item}
//   PATCH /api/workstreams/items/:id (any of the same fields) -> {item}
//         lane: video | brand | admin | project. status: open (default) | active | waiting | later | done.
//         text: 1–100 characters. note: up to 300. date: YYYY-MM-DD or null.
//   PUT   /api/workstreams/month/:month (YYYY-MM) -> {month}. Send any of
//         {views, viewsTarget, follows, followsTarget, kind, proposed}. Use proposed:true for a draft plan.
//         Counts are integers or null to clear.
//         Targets must be positive. Only net follows may be negative. Each kind (new, net, total)
//         keeps its own count and target. Send just {kind} to switch without overwriting either.
// instagram is a cached snapshot. Meta credentials stay in a private file on the PC.
import { metaMigration } from './_meta_sync.js';
import { instagramMigration, instagramSync } from './_instagram.js';
import { HttpError, readJsonBody, sendJson } from '../http.js';
import { day, localDay, now, parseId, text } from './_lib.js';

const LANES = ['video', 'brand', 'admin', 'project'];
const STATUSES = ['open', 'active', 'waiting', 'later', 'done'];
const KINDS = ['new', 'net', 'total'];
const ITEM_FIELDS = ['lane', 'text', 'note', 'status', 'date'];
const COUNTS = ['views', 'viewsTarget', 'follows', 'followsTarget'];

async function readFields(req, allowed) {
  const body = await readJsonBody(req);
  const keys = Object.keys(body);
  if (!keys.length || keys.some(key => !allowed.includes(key))) {
    throw new HttpError(400, `Send one or more of ${allowed.join(', ')}`);
  }
  return body;
}

function itemValues({ lane, text: title, note, status = 'open', date }) {
  if (!LANES.includes(lane)) throw new HttpError(400, `lane must be one of ${LANES.join(', ')}`);
  if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
  return [
    lane, text(title, 'text', { required: true, max: 100 }), text(note, 'note', { max: 300 }),
    status, day(date, 'date'), now(),
  ];
}

function validateCounts(month) {
  for (const field of COUNTS) {
    const value = month[field];
    if (value === null) continue;
    if (!Number.isSafeInteger(value)) throw new HttpError(400, `${field} must be an integer or null`);
    if (field.endsWith('Target') && value <= 0) throw new HttpError(400, `${field} must be positive`);
    if (value < 0 && !(field === 'follows' && month.kind === 'net')) {
      throw new HttpError(400, `${field} cannot be negative`);
    }
  }
}

export default {
  id: 'workstreams',
  migrations: [{
    id: 'workstreams-1',
    sql: `
      CREATE TABLE IF NOT EXISTS workstreams_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lane TEXT NOT NULL,
        text TEXT NOT NULL,
        note TEXT NOT NULL,
        status TEXT NOT NULL,
        date TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workstreams_months (
        key TEXT PRIMARY KEY,
        views INTEGER,
        views_target INTEGER,
        proposed INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workstreams_follows (
        key TEXT NOT NULL REFERENCES workstreams_months(key),
        kind TEXT NOT NULL,
        follows INTEGER,
        follows_target INTEGER,
        PRIMARY KEY (key, kind)
      );`,
  }, {
    id: 'workstreams-2',
    sql: `
      CREATE TABLE IF NOT EXISTS workstreams_plan (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        base INTEGER NOT NULL,
        goal INTEGER NOT NULL,
        per_k REAL NOT NULL
      );`,
  }, instagramMigration, {
    id: 'workstreams-4',
    sql: `
      CREATE TABLE workstreams_manual (
        day TEXT NOT NULL,
        metric TEXT NOT NULL CHECK (metric IN ('views', 'total', 'new', 'net')),
        value INTEGER NOT NULL,
        PRIMARY KEY (day, metric)
      );
      INSERT INTO workstreams_manual (day, metric, value)
        SELECT date(updated_at, 'localtime'), 'views', views FROM workstreams_months
        WHERE views IS NOT NULL AND strftime('%Y-%m', updated_at, 'localtime') = key;
      INSERT INTO workstreams_manual (day, metric, value)
        SELECT date(m.updated_at, 'localtime'), f.kind, f.follows
        FROM workstreams_months m JOIN workstreams_follows f ON f.key = m.key
        WHERE f.follows IS NOT NULL AND strftime('%Y-%m', m.updated_at, 'localtime') = m.key;`,
  }, {
    id: 'workstreams-5',
    sql: `CREATE TABLE workstreams_insights (
      day TEXT PRIMARY KEY, views30 INTEGER NOT NULL, views14 INTEGER
    );`,
  }, {
    id: 'workstreams-6',
    sql: `CREATE TABLE workstreams_follower_history (
      username TEXT NOT NULL,
      day TEXT NOT NULL,
      followers INTEGER NOT NULL CHECK (followers >= 0),
      taken TEXT NOT NULL,
      PRIMARY KEY (username, day)
    );`,
  }, metaMigration],
  register(r, ctx) {
    const { db } = ctx;
    const ig = instagramSync(ctx);
    if (ig) {
      r.put('/api/workstreams/apify', ig.configure);
      ig.schedule();
    }
    const items = db.prepare('SELECT * FROM workstreams_items ORDER BY id');
    const item = db.prepare('SELECT * FROM workstreams_items WHERE id = ?');
    const views = db.prepare('SELECT views, views_target AS viewsTarget, kind, proposed, updated_at FROM workstreams_months WHERE key = ?');
    const follows = db.prepare('SELECT follows, follows_target AS followsTarget FROM workstreams_follows WHERE key = ? AND kind = ?');
    const plan = db.prepare('SELECT start_date AS start, end_date AS end, base, goal, per_k AS perK FROM workstreams_plan WHERE id = 1');
    const manualRows = db.prepare('SELECT day, metric, value FROM workstreams_manual WHERE day BETWEEN ? AND ? ORDER BY day');
    const publicRows = db.prepare(`SELECT day, followers, plays_added FROM workstreams_readings
      WHERE username = ? AND day BETWEEN ? AND ? ORDER BY day, taken`);
    const saveReading = db.prepare(`INSERT INTO workstreams_manual (day, metric, value) VALUES (?, ?, ?)
      ON CONFLICT(day, metric) DO UPDATE SET value = excluded.value`);
    const clearReading = db.prepare('DELETE FROM workstreams_manual WHERE day = ? AND metric = ?');
    const recent = db.prepare(`SELECT day, views14, views30 FROM workstreams_insights
      WHERE day <= ? AND day > date(?, '-30 days') ORDER BY day DESC LIMIT 1`);
    // Compare timestamps as instants so ISO strings with and without milliseconds sort together.
    // Local day keys retain the calendar boundary even when the UTC timestamp falls a day later.
    const followerSeries = db.prepare(`
      WITH samples AS (
        SELECT day, followers, 'import' AS source, taken FROM workstreams_follower_history
          WHERE username = :username AND day BETWEEN date(:today, '-30 days') AND :today
        UNION ALL
        SELECT day, followers, 'meta', taken FROM workstreams_meta_daily
          WHERE username = :username AND followers IS NOT NULL AND day BETWEEN date(:today, '-30 days') AND :today
        UNION ALL
        SELECT day, followers, 'apify', taken FROM workstreams_readings
          WHERE username = :username AND day BETWEEN date(:today, '-30 days') AND :today
        UNION ALL
        SELECT day, value, 'manual', NULL FROM workstreams_manual
          WHERE metric = 'total' AND day BETWEEN date(:today, '-30 days') AND :today
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY day ORDER BY julianday(taken) DESC, source = 'meta' DESC, source = 'apify' DESC
        ) AS position FROM samples
      )
      SELECT day, followers, source, taken FROM ranked WHERE position = 1 ORDER BY day`);

    // A target edit or a change of display mode is not a new measurement. Clearing a field
    // removes only this day's value, leaving earlier observations and other metrics intact.
    function recordManual(month, patch) {
      const date = localDay(month.updated_at);
      if (date.slice(0, 7) !== month.key) return;
      for (const [field, metric] of [['views', 'views'], ['follows', month.kind]]) {
        if (!(field in patch)) continue;
        if (patch[field] === null) clearReading.run(date, metric);
        else saveReading.run(date, metric, patch[field]);
      }
    }

    function history(today, activePlan, username) {
      const key = today.slice(0, 7);
      const first = key + '-01';
      const manual = [], apify = [];
      for (const { day, metric, value } of manualRows.all(first, today)) {
        if (manual.at(-1)?.day !== day) manual.push({ day });
        manual.at(-1)[metric] = value;
      }
      if (!username) return { manual, apify };
      // Match the monthly play window in instagramSync.status. Followers are absolute
      // readings. The last one each day wins even when that scrape had no public plays.
      const from = activePlan?.start.slice(0, 7) === key ? activePlan.start : first;
      const end = activePlan?.end.slice(0, 7) === key ? activePlan.end : '9999-12-31';
      let views = 0;
      for (const { day, followers, plays_added } of publicRows.all(username, first, today)) {
        if (apify.at(-1)?.day !== day) apify.push({ day, views: null });
        const row = apify.at(-1);
        row.followers = followers;
        if (plays_added !== null && day >= from && day < end) {
          views += plays_added;
          row.views = views;
        }
      }
      return { manual, apify };
    }

    function readMonth(key, selectedKind) {
      const row = views.get(key);
      const kind = selectedKind ?? row?.kind ?? 'new';
      const counts = follows.get(key, kind);
      return {
        key, kind, views: row?.views ?? null, viewsTarget: row?.viewsTarget ?? null,
        follows: counts?.follows ?? null, followsTarget: counts?.followsTarget ?? null,
        proposed: Boolean(row?.proposed), updated_at: row?.updated_at ?? null,
      };
    }

    r.get('/api/workstreams', (req, res, { query }) => {
      const today = day(query.today, 'today') ?? localDay();
      const activePlan = plan.get() ?? null;
      const result = { items: items.all(), month: readMonth(today.slice(0, 7)), plan: activePlan };
      if (ig) result.instagram = ig.status(req, today, activePlan);
      result.history = history(today, activePlan, result.instagram?.username);
      if (result.instagram?.provider === 'meta') {
        const { history, daily, priorViews } = ig.series(today, activePlan);
        result.history.meta = history;
        result.history.dailyViews = daily;
        if (priorViews.length) result.history.priorViews = priorViews;
      }
      result.insights = recent.get(today, today) ?? null;
      result.followers = followerSeries.all({ today, username: result.instagram?.username ?? null });
      return result;
    });

    r.put('/api/workstreams/insights/:day', async (req, res, { params }) => {
      const date = day(params.day, 'day');
      const { views30, views14 = null } = await readFields(req, ['views30', 'views14']);
      const valid = value => Number.isSafeInteger(value) && value >= 0;
      if (!date || (views30 !== null && !valid(views30)) ||
          (views14 !== null && (!valid(views14) || views30 === null || views14 > views30))) {
        throw new HttpError(400, 'Use whole Instagram counts with 14-day views at most the 30-day total.');
      }
      if (views30 === null) {
        db.prepare('DELETE FROM workstreams_insights WHERE day = ?').run(date);
        return { insights: null };
      }
      db.prepare(`INSERT INTO workstreams_insights VALUES (?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET views30 = excluded.views30, views14 = excluded.views14`).run(date, views30, views14);
      return { insights: { day: date, views30, views14 } };
    });

    r.put('/api/workstreams/plan', async (req) => {
      const body = await readFields(req, ['start', 'end', 'base', 'goal', 'perK', 'enabled']);
      if ('enabled' in body) {
        if (body.enabled !== false || Object.keys(body).length !== 1) {
          throw new HttpError(400, 'Send only {enabled:false} to clear the plan');
        }
        db.prepare('DELETE FROM workstreams_plan WHERE id = 1').run();
        return { plan: null };
      }
      const start = day(body.start, 'start');
      const end = day(body.end, 'end');
      const { base, goal, perK } = body;
      if (!start || !end || start.startsWith('0000-') || start >= end) {
        throw new HttpError(400, 'start and end must be dates with start before end');
      }
      if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(goal) || goal <= base) {
        throw new HttpError(400, 'base and goal must be whole numbers with 0 ≤ base < goal');
      }
      if (!Number.isFinite(perK) || perK <= 0 || perK > 1000 || (goal - base) * 1000 / perK > Number.MAX_SAFE_INTEGER) {
        throw new HttpError(400, 'Use a positive rate of at most 1000 and a plan within the supported view range');
      }
      db.prepare(`INSERT INTO workstreams_plan (id, start_date, end_date, base, goal, per_k)
        VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET start_date = excluded.start_date,
        end_date = excluded.end_date, base = excluded.base, goal = excluded.goal, per_k = excluded.per_k`)
        .run(start, end, base, goal, perK);
      return { plan: plan.get() };
    });

    r.post('/api/workstreams/items', async (req, res) => {
      const values = itemValues(await readFields(req, ITEM_FIELDS));
      const result = db.prepare(`INSERT INTO workstreams_items (lane, text, note, status, date, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(...values);
      sendJson(res, 201, { item: item.get(result.lastInsertRowid) });
    });

    r.patch('/api/workstreams/items/:id', async (req, res, { params }) => {
      const id = parseId(params.id);
      const patch = await readFields(req, ITEM_FIELDS);
      const current = item.get(id);
      if (!current) throw new HttpError(404, 'item not found');
      const values = itemValues({ ...current, ...patch });
      db.prepare(`UPDATE workstreams_items SET lane = ?, text = ?, note = ?, status = ?, date = ?,
        updated_at = ? WHERE id = ?`).run(...values, id);
      return { item: item.get(id) };
    });

    r.put('/api/workstreams/month/:month', async (req, res, { params }) => {
      const key = params.month;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) throw new HttpError(400, 'month must be YYYY-MM');
      const patch = await readFields(req, [...COUNTS, 'kind', 'proposed']);
      if ('proposed' in patch && typeof patch.proposed !== 'boolean') throw new HttpError(400, 'proposed must be boolean');
      if (patch.kind !== undefined && !KINDS.includes(patch.kind)) {
        throw new HttpError(400, 'kind must be new, net or total');
      }
      const month = { ...readMonth(key, patch.kind), ...patch, updated_at: now() };
      validateCounts(month);
      db.exec('BEGIN');
      try {
        db.prepare(`INSERT INTO workstreams_months (key, views, views_target, kind, proposed, updated_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET views = excluded.views,
          views_target = excluded.views_target, kind = excluded.kind, proposed = excluded.proposed, updated_at = excluded.updated_at`)
          .run(key, month.views, month.viewsTarget, month.kind, Number(month.proposed), month.updated_at);
        db.prepare(`INSERT INTO workstreams_follows (key, kind, follows, follows_target)
          VALUES (?, ?, ?, ?) ON CONFLICT(key, kind) DO UPDATE SET
          follows = excluded.follows, follows_target = excluded.follows_target`)
          .run(key, month.kind, month.follows, month.followsTarget);
        recordManual(month, patch);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return { month };
    });
  },
};
