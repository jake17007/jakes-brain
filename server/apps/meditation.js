// Meditation: a timer with a bell at the start and at the end, and a log of the sessions.
// One row per session: the local day it started, when it started and how long it counts for.
// A session is DONE once started_at + seconds has passed; until then it is ACTIVE. Nothing has
// to report back at the end, so a session counts even when the phone was locked the whole time.
// Routes:
//   GET    /api/meditation?days=14&today=YYYY-MM-DD
//          -> { today, dates, days, sessions, active, streak, total_sessions, total_seconds }
//             dates: the window's days, ascending, today last (days 1..90, default 14;
//                    today defaults to the PC's local date; the phone sends its own)
//             days: { 'YYYY-MM-DD': seconds meditated that day } for window days that have any
//             sessions: the newest 30, each { id, date, started_at, seconds, ended_early, done }
//             active: the session still running, or null
//             streak: consecutive days, ending today or yesterday, with a done session of 60 s or more
//             total_sessions / total_seconds: every done session ever
//   POST   /api/meditation/sessions {seconds, started_at?, date?}  -> 201 { session }
//          seconds: 10..14400, a whole number. started_at: ISO time, default now; a past time logs a
//          session by hand; more than a minute ahead is refused. date: the local day it belongs to,
//          default the PC's local day of started_at. Starting a session while another one is still
//          running ends that one early, now.
//   PATCH  /api/meditation/sessions/:id {end: true}  -> { session }
//          ends a running session early: seconds becomes the time meditated so far. 409 once it is done.
//   DELETE /api/meditation/sessions/:id              -> 204
//
// Habits: a done session of 60 s or more checks the habit whose name starts with "Meditat"
// (e.g. "Meditate", not archived) for the session's day, through the Habits route on the loopback
// address, so Habits keeps its own rules. Each session does this once (habit_synced). Deleting a
// session leaves the habit check alone.
import { readJsonBody, sendJson, sendEmpty, HttpError } from '../http.js';
import { now, parseId, day, localDay } from './_lib.js';

const DAYS_DEFAULT = 14;
const DAYS_MAX = 90;
const SECONDS_MIN = 10;
const SECONDS_MAX = 4 * 3600;
const COUNTS_FROM = 60;             // a session this long counts for the streak and the habit
const FUTURE_SLACK_MS = 60_000;     // a device clock may run a little ahead of the PC's
const RECENT = 30;
const RECONCILE_EVERY_MS = 60_000;
const MAIN_PORT = Number(process.env.JAKESDATA_PORT) || 4800;
const HABIT_NAME = /^meditat/i;

export default {
  id: 'meditation',
  migrations: [
    {
      id: 'meditation-1',
      sql: `
        CREATE TABLE IF NOT EXISTS meditation_sessions (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          date         TEXT    NOT NULL,
          started_at   TEXT    NOT NULL,
          seconds      INTEGER NOT NULL,
          ended_early  INTEGER NOT NULL DEFAULT 0,
          habit_synced INTEGER NOT NULL DEFAULT 0,
          created_at   TEXT    NOT NULL,
          updated_at   TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS meditation_sessions_date ON meditation_sessions (date);
      `,
    },
  ],
  register(r, ctx) {
    const repo = meditationRepo(ctx.db);
    const log = ctx.log;

    // ---- the Meditate habit
    async function habitsApi(method, p) {
      const res = await fetch(`http://127.0.0.1:${MAIN_PORT}${p}`, { method, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`${method} ${p} -> HTTP ${res.status}`);
      return res.json();
    }
    // Checks the habit for every done session that has not been through here yet. One run at a
    // time; a failure is logged and the session stays unsynced for the next run.
    let reconciling = null;
    function reconcile() {
      if (reconciling) return reconciling;
      const due = repo.unsynced().filter(isDone);
      if (!due.length) return Promise.resolve();
      reconciling = (async () => {
        try {
          let habit;                 // undefined = not looked up yet, null = there is none
          for (const session of due) {
            if (session.seconds >= COUNTS_FROM) {
              if (habit === undefined) {
                const { habits = [] } = await habitsApi('GET', '/api/habits?days=1');
                habit = habits.find((h) => !h.archived && HABIT_NAME.test(String(h.name).trim())) || null;
              }
              if (habit) {
                // Habits refuses a day after its `today`; a phone east of the PC can be a day ahead.
                const today = session.date > localDay() ? session.date : localDay();
                await habitsApi('PUT', `/api/habits/${habit.id}/checks/${session.date}?days=1&today=${today}`);
              }
            }
            repo.markSynced(session.id);
          }
        } catch (err) {
          log.warn(`meditation: could not check the habit: ${err && err.message ? err.message : err}`);
        } finally {
          reconciling = null;
        }
      })();
      return reconciling;
    }
    const reconcileSoon = () => { reconcile().catch(() => {}); };
    setInterval(reconcileSoon, RECONCILE_EVERY_MS).unref();

    r.get('/api/meditation', (req, res, { query }) => {
      const win = windowFrom(query);
      reconcileSoon();
      const all = repo.all();
      const done = all.filter(isDone);
      const days = {};
      const counted = new Set();
      let totalSeconds = 0;
      for (const s of done) {
        totalSeconds += s.seconds;
        if (s.seconds >= COUNTS_FROM) counted.add(s.date);
        if (s.date >= win.dates[0] && s.date <= win.today) days[s.date] = (days[s.date] || 0) + s.seconds;
      }
      const active = all.find((s) => !isDone(s)) || null;
      return {
        today: win.today,
        dates: win.dates,
        days,
        sessions: all.slice(0, RECENT).map(sessionOut),
        active: active ? sessionOut(active) : null,
        streak: streakOf(counted, win.today),
        total_sessions: done.length,
        total_seconds: totalSeconds,
      };
    });

    r.post('/api/meditation/sessions', async (req, res) => {
      const body = await readJsonBody(req);
      const seconds = validateSeconds(body.seconds);
      const startedAt = validateStart(body.started_at);
      const date = validateDate(body.date, startedAt);
      const session = repo.create({ date, startedAt, seconds });
      // A new running session replaces the one still running. A session logged by hand (already
      // over) does not interrupt anything.
      if (!isDone(session)) {
        for (const other of repo.all()) {
          if (other.id !== session.id && !isDone(other)) repo.endEarly(other.id, elapsedSeconds(other));
        }
      }
      reconcileSoon();
      sendJson(res, 201, { session: sessionOut(session) });
    });

    r.patch('/api/meditation/sessions/:id', async (req, res, { params }) => {
      const id = parseId(params.id);
      const session = repo.get(id);
      if (!session) throw new HttpError(404, 'session not found');
      const body = await readJsonBody(req);
      if (body.end !== true) throw new HttpError(400, 'send { "end": true } to end a running session early');
      if (isDone(session)) throw new HttpError(409, 'the session is already over');
      const ended = repo.endEarly(id, elapsedSeconds(session));
      reconcileSoon();
      return { session: sessionOut(ended) };
    });

    r.delete('/api/meditation/sessions/:id', (req, res, { params }) => {
      if (!repo.remove(parseId(params.id))) throw new HttpError(404, 'session not found');
      sendEmpty(res, 204);
    });
  },
};

// ---------------------------------------------------------------- sessions

const endsAt = (session) => Date.parse(session.started_at) + session.seconds * 1000;
const isDone = (session) => endsAt(session) <= Date.now();
const elapsedSeconds = (session) => Math.max(0, Math.floor((Date.now() - Date.parse(session.started_at)) / 1000));

function sessionOut(session) {
  return {
    id: session.id,
    date: session.date,
    started_at: session.started_at,
    seconds: session.seconds,
    ended_early: session.ended_early,
    done: isDone(session),
  };
}

// ---------------------------------------------------------------- validation

function validateSeconds(value) {
  if (!Number.isInteger(value)) throw new HttpError(400, 'seconds must be a whole number');
  if (value < SECONDS_MIN || value > SECONDS_MAX) throw new HttpError(400, `seconds must be between ${SECONDS_MIN} and ${SECONDS_MAX}`);
  return value;
}

function validateStart(value) {
  if (value === undefined || value === null || value === '') return now();
  const ms = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0, 1)) throw new HttpError(400, 'started_at must be an ISO date-time');
  if (ms > Date.now() + FUTURE_SLACK_MS) throw new HttpError(400, 'started_at is in the future');
  return new Date(ms).toISOString();
}

// The local day a session belongs to. The device sends its own; it can only be the UTC day of
// the start or a neighbour, whatever the time zone.
function validateDate(value, startedAt) {
  const date = day(value, 'date');
  if (!date) return localDay(new Date(startedAt));
  const utcDay = startedAt.slice(0, 10);
  if (date < addDays(utcDay, -1) || date > addDays(utcDay, 1)) throw new HttpError(400, 'date does not match started_at');
  return date;
}

// The window a reply is computed for: { days, today, dates (ascending, today last) }.
function windowFrom(query = {}) {
  let days = DAYS_DEFAULT;
  if (query.days !== undefined) {
    if (!/^\d{1,3}$/.test(String(query.days))) throw new HttpError(400, 'days must be a whole number');
    days = Number(query.days);
    if (days < 1 || days > DAYS_MAX) throw new HttpError(400, `days must be between 1 and ${DAYS_MAX}`);
  }
  const today = day(query.today, 'today') || localDay();
  const dates = [];
  for (let i = days - 1; i >= 0; i--) dates.push(addDays(today, -i));
  return { days, today, dates };
}

// ---------------------------------------------------------------- day keys ('YYYY-MM-DD')

// Day arithmetic in UTC: a day key is a calendar day, not an instant, so DST never shifts it.
function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Consecutive days in `set` ending today, or ending yesterday when today is not there (yet).
function streakOf(set, today) {
  let cursor = set.has(today) ? today : addDays(today, -1);
  let n = 0;
  while (set.has(cursor)) {
    n += 1;
    cursor = addDays(cursor, -1);
  }
  return n;
}

// ---------------------------------------------------------------- repo

function rowToSession(row) {
  return {
    id: Number(row.id),
    date: String(row.date),
    started_at: String(row.started_at),
    seconds: Number(row.seconds),
    ended_early: Boolean(row.ended_early),
    habit_synced: Boolean(row.habit_synced),
  };
}

function meditationRepo(db) {
  const allStmt = db.prepare('SELECT * FROM meditation_sessions ORDER BY started_at DESC, id DESC');
  const getStmt = db.prepare('SELECT * FROM meditation_sessions WHERE id = ?');
  const unsyncedStmt = db.prepare('SELECT * FROM meditation_sessions WHERE habit_synced = 0 ORDER BY id ASC');
  const insertStmt = db.prepare('INSERT INTO meditation_sessions (date, started_at, seconds, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const endStmt = db.prepare('UPDATE meditation_sessions SET seconds = ?, ended_early = 1, habit_synced = 0, updated_at = ? WHERE id = ?');
  const syncedStmt = db.prepare('UPDATE meditation_sessions SET habit_synced = 1 WHERE id = ?');
  const deleteStmt = db.prepare('DELETE FROM meditation_sessions WHERE id = ?');

  const get = (id) => {
    const row = getStmt.get(id);
    return row ? rowToSession(row) : null;
  };

  return {
    all: () => allStmt.all().map(rowToSession),
    get,
    unsynced: () => unsyncedStmt.all().map(rowToSession),
    create({ date, startedAt, seconds }) {
      const stamp = now();
      const info = insertStmt.run(date, startedAt, seconds, stamp, stamp);
      return get(Number(info.lastInsertRowid));
    },
    endEarly(id, seconds) {
      endStmt.run(seconds, now(), id);
      return get(id);
    },
    markSynced(id) { syncedStmt.run(id); },
    remove(id) {
      const info = deleteStmt.run(id);
      return Number(info.changes) > 0;
    },
  };
}
