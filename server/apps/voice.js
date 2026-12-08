// Voice: what the "Hey Claude" voice assistant on the Mac heard, what it is doing and what it said,
// so a screen can show the conversation as it happens. The assistant writes, the Dashboard reads.
// Routes:
//   GET    /api/voice?limit=6        -> { state, state_at, turns: [turn] }   newest turn last (limit 1..50)
//   PUT    /api/voice/state {state}  -> { state, state_at }
//          state: idle | listening | thinking | speaking | followup | off
//   PUT    /api/voice/turns/:id {heard?, said?, status?, tasks?} -> { turn }
//          creates the turn the first time an id is seen (id: 8-64 of a-z 0-9 -), then updates the
//          fields sent. status: working | done | cancelled | error.
//          tasks: [{ label, done }] (at most 12), what the assistant is doing for this request,
//          e.g. { "label": "Adding to the food log", "done": false }.
//   DELETE /api/voice/turns          -> 204   forgets the conversation
//
// A turn is { id, started_at, updated_at, heard, said, status, tasks }. Only the newest 200 are kept.
// A state other than idle/off that has not been refreshed for 3 minutes reads as idle (the assistant
// went away mid-sentence).
import { readJsonBody, sendEmpty, HttpError } from '../http.js';
import { now, text } from './_lib.js';

const STATES = ['idle', 'listening', 'thinking', 'speaking', 'followup', 'off'];
const STATUSES = ['working', 'done', 'cancelled', 'error'];
const KEEP = 200;
const STALE_MS = 3 * 60_000;

export default {
  id: 'voice',
  migrations: [
    {
      // Not voice-1: the old Voice Memos app (removed 2026-11-19) used that id, so databases that
      // ever ran it would skip this migration.
      id: 'voice-assistant-1',
      sql: `
        CREATE TABLE IF NOT EXISTS voice_turns (
          id         TEXT PRIMARY KEY,
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          heard      TEXT NOT NULL DEFAULT '',
          said       TEXT NOT NULL DEFAULT '',
          status     TEXT NOT NULL DEFAULT 'working',
          tasks      TEXT NOT NULL DEFAULT '[]'
        );
        CREATE INDEX IF NOT EXISTS voice_turns_started ON voice_turns (started_at);
        CREATE TABLE IF NOT EXISTS voice_state (
          id       INTEGER PRIMARY KEY CHECK (id = 1),
          state    TEXT NOT NULL DEFAULT 'off',
          state_at TEXT
        );
      `,
    },
  ],
  register(r, { db }) {
    db.prepare('INSERT OR IGNORE INTO voice_state (id) VALUES (1)').run();
    const out = (row) => {
      let tasks = [];
      try { tasks = JSON.parse(row.tasks || '[]'); } catch { /* keep [] */ }
      return { id: row.id, started_at: row.started_at, updated_at: row.updated_at, heard: row.heard, said: row.said, status: row.status, tasks };
    };
    const state = () => {
      const row = db.prepare('SELECT state, state_at FROM voice_state WHERE id = 1').get();
      const stale = !['idle', 'off'].includes(row.state) && row.state_at && Date.now() - Date.parse(row.state_at) > STALE_MS;
      return { state: stale ? 'idle' : row.state, state_at: row.state_at };
    };

    r.get('/api/voice', (req, res, { query }) => {
      const limit = query.limit === undefined || query.limit === '' ? 6 : Number(query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new HttpError(400, 'limit must be 1..50');
      const rows = db.prepare('SELECT * FROM voice_turns ORDER BY started_at DESC, id DESC LIMIT ?').all(limit);
      return { ...state(), turns: rows.reverse().map(out) };
    });

    r.put('/api/voice/state', async (req) => {
      const body = await readJsonBody(req);
      if (!STATES.includes(body.state)) throw new HttpError(400, `state must be one of ${STATES.join(', ')}`);
      db.prepare('UPDATE voice_state SET state = ?, state_at = ? WHERE id = 1').run(body.state, now());
      return state();
    });

    r.put('/api/voice/turns/:id', async (req, res, { params }) => {
      const id = String(params.id);
      if (!/^[a-z0-9-]{8,64}$/.test(id)) throw new HttpError(400, 'id must be 8-64 characters of a-z, 0-9 and -');
      const body = await readJsonBody(req);
      const patch = {};
      if (body.heard !== undefined) patch.heard = text(body.heard, 'heard', { max: 2000 });
      if (body.said !== undefined) patch.said = text(body.said, 'said', { max: 4000 });
      if (body.status !== undefined) {
        if (!STATUSES.includes(body.status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
        patch.status = body.status;
      }
      if (body.tasks !== undefined) {
        if (!Array.isArray(body.tasks) || body.tasks.length > 12) throw new HttpError(400, 'tasks must be a list of at most 12');
        patch.tasks = JSON.stringify(body.tasks.map((task, i) => {
          if (!task || typeof task !== 'object') throw new HttpError(400, `tasks[${i}] must be {label, done}`);
          return { label: text(task.label, `tasks[${i}].label`, { max: 120, required: true }), done: Boolean(task.done) };
        }));
      }
      const at = now();
      const current = db.prepare('SELECT * FROM voice_turns WHERE id = ?').get(id);
      if (!current) {
        db.prepare('INSERT INTO voice_turns (id, started_at, updated_at, heard, said, status, tasks) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, at, at, patch.heard ?? '', patch.said ?? '', patch.status ?? 'working', patch.tasks ?? '[]');
        db.prepare('DELETE FROM voice_turns WHERE id NOT IN (SELECT id FROM voice_turns ORDER BY started_at DESC, id DESC LIMIT ?)').run(KEEP);
      } else {
        const next = { ...current, ...patch };
        db.prepare('UPDATE voice_turns SET heard = ?, said = ?, status = ?, tasks = ?, updated_at = ? WHERE id = ?')
          .run(next.heard, next.said, next.status, next.tasks, at, id);
      }
      return { turn: out(db.prepare('SELECT * FROM voice_turns WHERE id = ?').get(id)) };
    });

    r.delete('/api/voice/turns', (req, res) => {
      db.prepare('DELETE FROM voice_turns').run();
      sendEmpty(res, 204);
    });
  },
};
