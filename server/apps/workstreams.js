// Dashboard workstreams and manual monthly Instagram counts. Independent of Tasks and Goals.
//   GET   /api/workstreams?today=YYYY-MM-DD -> {items, month, plan} (all items by id, selected month)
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
  }],
  register(r, { db }) {
    const items = db.prepare('SELECT * FROM workstreams_items ORDER BY id');
    const item = db.prepare('SELECT * FROM workstreams_items WHERE id = ?');
    const views = db.prepare('SELECT views, views_target AS viewsTarget, kind, proposed, updated_at FROM workstreams_months WHERE key = ?');
    const follows = db.prepare('SELECT follows, follows_target AS followsTarget FROM workstreams_follows WHERE key = ? AND kind = ?');
    const plan = db.prepare('SELECT start_date AS start, end_date AS end, base, goal, per_k AS perK FROM workstreams_plan WHERE id = 1');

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
      return { items: items.all(), month: readMonth(today.slice(0, 7)), plan: plan.get() ?? null };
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
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return { month };
    });
  },
};
