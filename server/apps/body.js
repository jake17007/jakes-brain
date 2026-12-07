// Body: weight and body-fat readings from a Withings scale (or typed in), their smoothed trend,
// and the plan they are measured against. Read-only toward Withings: it only fetches measurements.
// Routes:
//   GET    /api/body?days=120        -> { connected, sync, latest, change, points, plan }
//          days 14..1500 (default 120): how far back `points` go
//   POST   /api/body/sync            -> same as GET, after pulling fresh readings from Withings
//                                       (at most once every 10 minutes)
//   POST   /api/body/measurements {weight_lb | weight_kg, fat_pct?, taken_at?} -> 201 { measurement }
//          a reading typed in by hand; taken_at is an ISO time, default now
//   DELETE /api/body/measurements/:id -> 204
//   GET    /api/body/plan            -> { plan }   (null when none is set)
//   PUT    /api/body/plan {start: {date, weight_lb, fat_pct}, waypoints: [{date, weight_lb, fat_pct}], note?}
//          -> { plan }   the targets: where the plan starts and the dated waypoints after it, in order
//          (1 to 8). The plan line runs straight from each one to the next. {plan: null} clears it.
//
// points: one per reading, oldest first: { id, t (ISO), date (the PC's local day), source,
//   weight_lb, fat_pct, weight_trend_lb, fat_trend_pct }. A value the reading lacks is null.
// The trend is an exponential moving average with a 7-day time constant, computed over the whole
// history, so one heavy evening or a different time of day moves it very little.
// latest: the newest reading plus the trend there and lean_lb (trend weight without trend fat).
// change: { days: 30, weight_lb, fat_pct } = the trend now minus the trend 30 days ago (null without that much history).
// sync: { last_attempt, last_success, last_error }.
//
// Withings: the OAuth application and its tokens live in DATA/body/withings.json, mode 600:
//   { "client_id", "client_secret", "refresh_token", "access_token"?, "expires_at"? }
// The file is written by the setup, not by a route; it is never stored in the database, returned
// or logged. Withings rotates the refresh token on every refresh and the file is rewritten each
// time, so nothing else may use the same tokens. Readings are pulled 25 s after start and every
// 3 hours. `connected` is whether that file is there. Only wbsapi.withings.net is ever called.
import fs from 'node:fs';
import path from 'node:path';
import { readJsonBody, sendJson, sendEmpty, HttpError } from '../http.js';
import { now, parseId, day, localDay } from './_lib.js';

const KG_PER_LB = 0.45359237;
const TAU_DAYS = 7;
const SYNC_EVERY_MS = 3 * 3600_000;
const FIRST_SYNC_DELAY_MS = 25_000;
const MANUAL_GAP_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const API = 'https://wbsapi.withings.net';
// Withings measure types: 1 weight, 5 fat-free mass, 6 fat ratio, 8 fat mass, 76 muscle mass.
const TYPES = { 1: 'weight_kg', 5: 'lean_kg', 6: 'fat_pct', 8: 'fat_kg', 76: 'muscle_kg' };
// attrib 1 = the scale could not tell whose reading it was; those are left out.
const TRUSTED_ATTRIB = new Set([0, 2, 4, 5, 7, 8]);

export default {
  id: 'body',
  migrations: [
    {
      id: 'body-1',
      sql: `
        CREATE TABLE IF NOT EXISTS body_measurements (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          taken_at   TEXT    NOT NULL,
          date       TEXT    NOT NULL,
          weight_kg  REAL,
          fat_pct    REAL,
          fat_kg     REAL,
          lean_kg    REAL,
          muscle_kg  REAL,
          source     TEXT    NOT NULL DEFAULT 'manual',
          ext_id     TEXT    UNIQUE,
          created_at TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS body_measurements_taken ON body_measurements (taken_at);
        CREATE TABLE IF NOT EXISTS body_state (
          id           INTEGER PRIMARY KEY CHECK (id = 1),
          last_attempt TEXT,
          last_success TEXT,
          last_error   TEXT NOT NULL DEFAULT '',
          plan         TEXT
        );
      `,
    },
  ],
  register(r, ctx) {
    const { db, log } = ctx;
    const secretFile = path.join(ctx.dataDir, 'body', 'withings.json');
    db.prepare('INSERT OR IGNORE INTO body_state (id) VALUES (1)').run();
    const state = () => db.prepare('SELECT * FROM body_state WHERE id = 1').get();
    const all = db.prepare('SELECT * FROM body_measurements ORDER BY taken_at, id');
    const upsert = db.prepare(`
      INSERT INTO body_measurements (taken_at, date, weight_kg, fat_pct, fat_kg, lean_kg, muscle_kg, source, ext_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'withings', ?, ?)
      ON CONFLICT(ext_id) DO UPDATE SET taken_at = excluded.taken_at, date = excluded.date, weight_kg = excluded.weight_kg,
        fat_pct = excluded.fat_pct, fat_kg = excluded.fat_kg, lean_kg = excluded.lean_kg, muscle_kg = excluded.muscle_kg`);

    const readSecret = () => {
      try {
        const secret = JSON.parse(fs.readFileSync(secretFile, 'utf8'));
        return secret && secret.client_id && secret.client_secret && secret.refresh_token ? secret : null;
      } catch { return null; }
    };
    const writeSecret = (secret) => {
      fs.mkdirSync(path.dirname(secretFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${secretFile}.tmp`, JSON.stringify(secret), { mode: 0o600 });
      fs.renameSync(`${secretFile}.tmp`, secretFile);
    };

    async function withings(pathname, form, token) {
      const res = await fetch(`${API}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new HttpError(502, `Withings answered HTTP ${res.status}`);
      const data = await res.json();
      // 401 = the token is no longer good; everything else non-zero is a refusal with a code.
      if (data.status !== 0) throw new HttpError(data.status === 401 ? 401 : 502, `Withings refused the request (status ${data.status})`);
      return data.body || {};
    }

    // A usable access token, refreshing (and saving the rotated refresh token) when it is due.
    async function accessToken(secret, force = false) {
      if (!force && secret.access_token && Number(secret.expires_at) > Date.now() / 1000 + 60) return secret.access_token;
      let body;
      try {
        body = await withings('/v2/oauth2', {
          action: 'requesttoken', grant_type: 'refresh_token', client_id: secret.client_id,
          client_secret: secret.client_secret, refresh_token: secret.refresh_token,
        });
      } catch (err) {
        if (err instanceof HttpError && err.message.includes('refused')) throw new HttpError(401, 'Withings needs to be connected again');
        throw err;
      }
      if (!body.access_token || !body.refresh_token) throw new HttpError(502, 'Withings sent no token');
      Object.assign(secret, {
        access_token: body.access_token, refresh_token: body.refresh_token,
        expires_at: Math.floor(Date.now() / 1000) + (Number(body.expires_in) || 10_800) - 120,
      });
      writeSecret(secret);
      return secret.access_token;
    }

    let running = null;
    function sync(reason) {
      if (running) return running;
      const secret = readSecret();
      if (!secret) return Promise.resolve(false);
      running = (async () => {
        const started = now();
        db.prepare('UPDATE body_state SET last_attempt = ? WHERE id = 1').run(started);
        try {
          const since = state().last_success;
          // After the first pull only what changed since the last one (a day of overlap).
          const range = since
            ? { lastupdate: Math.floor(Date.parse(since) / 1000) - 86_400 }
            : { startdate: 1, enddate: Math.floor(Date.now() / 1000) };
          let token = await accessToken(secret);
          let offset = null;
          let stored = 0;
          for (let page = 0; page < 50; page++) {
            const form = { action: 'getmeas', meastypes: Object.keys(TYPES).join(','), category: 1, ...range, ...(offset ? { offset } : {}) };
            let body;
            try {
              body = await withings('/measure', form, token);
            } catch (err) {
              if (!(err instanceof HttpError) || err.status !== 401 || page > 0) throw err;
              token = await accessToken(secret, true);   // the saved token was revoked early: one retry
              body = await withings('/measure', form, token);
            }
            for (const group of body.measuregrps || []) {
              if (!TRUSTED_ATTRIB.has(group.attrib)) continue;
              const row = {};
              for (const m of group.measures || []) if (TYPES[m.type]) row[TYPES[m.type]] = m.value * 10 ** m.unit;
              if (!(row.weight_kg > 0) && !(row.fat_pct > 0)) continue;
              const taken = new Date(group.date * 1000);
              upsert.run(taken.toISOString(), localDay(taken), row.weight_kg ?? null, row.fat_pct ?? null, row.fat_kg ?? null,
                row.lean_kg ?? null, row.muscle_kg ?? null, `withings:${group.grpid}`, started);
              stored += 1;
            }
            if (!body.more) break;
            offset = body.offset;
          }
          db.prepare("UPDATE body_state SET last_success = ?, last_error = '' WHERE id = 1").run(started);
          log.info(`withings: ${stored} reading${stored === 1 ? '' : 's'} (${reason})`);
          return true;
        } catch (err) {
          const message = err instanceof HttpError ? err.message : 'Could not reach Withings';
          db.prepare('UPDATE body_state SET last_error = ? WHERE id = 1').run(message);
          log.warn(`withings sync failed (${reason}): ${message}`);
          return false;
        } finally {
          running = null;
        }
      })();
      return running;
    }
    setTimeout(() => { sync('startup'); }, FIRST_SYNC_DELAY_MS).unref();
    setInterval(() => { sync('schedule'); }, SYNC_EVERY_MS).unref();

    const readPlan = () => {
      try { return JSON.parse(state().plan || 'null'); } catch { return null; }
    };

    function overview(days) {
      const rows = trend(all.all());
      const since = Date.now() - days * 86_400_000;
      const points = rows.filter((p) => Date.parse(p.t) >= since);
      const last = rows[rows.length - 1] || null;
      let change = null;
      if (last) {
        const cut = Date.parse(last.t) - 30 * 86_400_000;
        const old = [...rows].reverse().find((p) => Date.parse(p.t) <= cut);
        if (old) {
          change = {
            days: 30,
            weight_lb: last.weight_trend_lb !== null && old.weight_trend_lb !== null ? round(last.weight_trend_lb - old.weight_trend_lb, 1) : null,
            fat_pct: last.fat_trend_pct !== null && old.fat_trend_pct !== null ? round(last.fat_trend_pct - old.fat_trend_pct, 1) : null,
          };
        }
      }
      const s = state();
      return {
        connected: Boolean(readSecret()),
        sync: { last_attempt: s.last_attempt, last_success: s.last_success, last_error: s.last_error },
        latest: last && {
          ...last,
          lean_lb: last.weight_trend_lb !== null && last.fat_trend_pct !== null ? round(last.weight_trend_lb * (1 - last.fat_trend_pct / 100), 1) : null,
        },
        change,
        points,
        plan: readPlan(),
      };
    }

    const daysOf = (query) => {
      const days = query.days === undefined || query.days === '' ? 120 : Number(query.days);
      if (!Number.isInteger(days) || days < 14 || days > 1500) throw new HttpError(400, 'days must be 14..1500');
      return days;
    };

    r.get('/api/body', (req, res, { query }) => overview(daysOf(query)));

    r.post('/api/body/sync', async (req, res, { query }) => {
      const days = daysOf(query);
      if (!readSecret()) throw new HttpError(409, 'Withings is not connected');
      const last = state().last_attempt;
      if (!running && last && Date.now() - Date.parse(last) < MANUAL_GAP_MS) throw new HttpError(429, 'Synced a moment ago. Try again in a few minutes.');
      await sync('manual');
      return overview(days);
    });

    r.post('/api/body/measurements', async (req, res) => {
      const body = await readJsonBody(req);
      const kg = body.weight_kg !== undefined ? number(body.weight_kg, 'weight_kg', 20, 250)
        : body.weight_lb !== undefined ? number(body.weight_lb, 'weight_lb', 45, 550) * KG_PER_LB : null;
      const fat = body.fat_pct !== undefined && body.fat_pct !== null ? number(body.fat_pct, 'fat_pct', 2, 70) : null;
      if (kg === null && fat === null) throw new HttpError(400, 'send weight_lb (or weight_kg) and/or fat_pct');
      const taken = body.taken_at === undefined ? new Date() : new Date(String(body.taken_at));
      if (Number.isNaN(taken.getTime()) || taken.getTime() > Date.now() + 60_000) throw new HttpError(400, 'taken_at must be an ISO time that is not in the future');
      const info = db.prepare(`INSERT INTO body_measurements (taken_at, date, weight_kg, fat_pct, source, created_at) VALUES (?, ?, ?, ?, 'manual', ?)`)
        .run(taken.toISOString(), localDay(taken), kg, fat, now());
      const id = Number(info.lastInsertRowid);
      sendJson(res, 201, { measurement: trend(all.all()).find((p) => p.id === id) });
    });

    r.delete('/api/body/measurements/:id', (req, res, { params }) => {
      const info = db.prepare('DELETE FROM body_measurements WHERE id = ?').run(parseId(params.id));
      if (!Number(info.changes)) throw new HttpError(404, 'measurement not found');
      sendEmpty(res, 204);
    });

    r.get('/api/body/plan', () => ({ plan: readPlan() }));

    r.put('/api/body/plan', async (req) => {
      const body = await readJsonBody(req);
      let plan = null;
      if (body.plan !== null) {
        const mark = (raw, name) => {
          if (!raw || typeof raw !== 'object') throw new HttpError(400, `${name} must be {date, weight_lb, fat_pct}`);
          const date = day(raw.date, `${name}.date`);
          if (!date) throw new HttpError(400, `${name}.date is required`);
          return { date, weight_lb: number(raw.weight_lb, `${name}.weight_lb`, 45, 550), fat_pct: number(raw.fat_pct, `${name}.fat_pct`, 2, 70) };
        };
        const start = mark(body.start, 'start');
        if (!Array.isArray(body.waypoints) || !body.waypoints.length || body.waypoints.length > 8) throw new HttpError(400, 'waypoints must hold 1 to 8 entries');
        const waypoints = body.waypoints.map((w, i) => mark(w, `waypoints[${i}]`));
        let prev = start.date;
        for (const w of waypoints) {
          if (w.date <= prev) throw new HttpError(400, 'waypoint dates must come after the start and after each other');
          prev = w.date;
        }
        const note = body.note === undefined || body.note === null ? '' : String(body.note).trim().slice(0, 500);
        plan = { start, waypoints, note, updated_at: now() };
      }
      db.prepare('UPDATE body_state SET plan = ? WHERE id = 1').run(plan ? JSON.stringify(plan) : null);
      return { plan };
    });
  },
};

const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;

function number(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new HttpError(400, `${name} must be a number from ${min} to ${max}`);
  return value;
}

// Rows in time order -> points with the smoothed trend beside each raw value. The weight of a new
// reading grows with the time since the last one (1 - e^(-days / 7)), so two readings an hour
// apart count as about one, and a reading after a long gap counts for a lot.
export function trend(rows) {
  const state = { weight: { value: null, at: 0 }, fat: { value: null, at: 0 } };
  const step = (key, value, at) => {
    const s = state[key];
    if (value === null || value === undefined) return s.value;
    if (s.value === null) s.value = value;
    else s.value += (1 - Math.exp(-((at - s.at) / 86_400_000) / TAU_DAYS)) * (value - s.value);
    s.at = at;
    return s.value;
  };
  return rows.map((row) => {
    const at = Date.parse(row.taken_at);
    const lb = row.weight_kg === null ? null : row.weight_kg / KG_PER_LB;
    const w = step('weight', lb, at);
    const f = step('fat', row.fat_pct, at);
    return {
      id: Number(row.id), t: row.taken_at, date: row.date, source: row.source,
      weight_lb: lb === null ? null : round(lb, 1), fat_pct: row.fat_pct === null ? null : round(row.fat_pct, 1),
      weight_trend_lb: w === null ? null : round(w, 2), fat_trend_pct: f === null ? null : round(f, 2),
    };
  });
}
