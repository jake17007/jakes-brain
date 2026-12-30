// Private Activity timeline. Access is limited to the local desktop and signed-in app.
// All three routes accept camera=1 (default) or camera=2. Each receiver owns its own timeline and controls.
// GET /api/activity[?camera=2&before=<Unix seconds>] -> { enabled, interval, lastContact,
//   nextCheck, battery, archive?, burstQueued?, burstUntil?, entries: [{ seen, presence, activity, description, status }], more }
// interval is in seconds. Normal checks use 60, older receivers use 300 and temporary checks use 30.
// archive reports the last save attempt on the Linux PC. Only allowlisted status codes leave it.
// POST /api/activity/enabled { enabled: boolean } -> { enabled }
// POST /api/activity/burst { enabled: boolean } -> { enabled } for 30-second checks for ten minutes.
// Times are Unix seconds. The receiver handles inference. No image or model routes.
import { HttpError, readJsonBody } from '../http.js';

const unavailable = () => new HttpError(503, 'Activity is temporarily unavailable.');
const presenceTypes = new Set(['person', 'empty', 'unclear', 'multiple', 'unknown']);
const statuses = new Set(['ready', 'analyzing', 'error']);
const archiveStatuses = new Set(['saved', 'low_space', 'full', 'error', 'pending', 'off']);
const timestamp = n => Number.isFinite(n) && n >= 0 && n < 1e12;

function requireLocal(req) {
  // The gateway checks the session and origin, then rewrites Host and Origin to loopback.
  const { host, origin } = req.headers;
  const port = req.socket.localPort || 4800;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
      || ![`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(host)
      || req.headers['x-jakesdata-connector'] !== undefined
      || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])
      || ((req.method === 'POST' || origin !== undefined) && origin !== `http://${host}`)) {
    throw new HttpError(403, 'Use the signed-in app or the local desktop.');
  }
}

function cameraPort(params, paging = false) {
  const camera = params.get('camera') ?? '1';
  const expected = Number(params.has('camera')) + Number(paging && params.has('before'));
  if (!['1', '2'].includes(camera) || params.size !== expected) {
    throw new HttpError(400, 'Unexpected camera or query parameters.');
  }
  return camera === '2' ? 8779 : 8778;
}

async function receiver(port, path, options = {}) {
  const limit = 512 * 1024;
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...options, signal: AbortSignal.timeout(3000), redirect: 'error', cache: 'no-store',
    });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== 'application/json'
        || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw unavailable();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw unavailable();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw unavailable();
  }
}

function projectBattery(b) {
  if (b === null) return null;
  if (!timestamp(b?.seen) || typeof b.present !== 'boolean' || typeof b.usb !== 'boolean'
      || typeof b.charging !== 'boolean' || (b.percent !== null
        && !(Number.isFinite(b.percent) && b.percent >= 0 && b.percent <= 100))) throw unavailable();
  return { present: b.present, percent: b.present ? b.percent : null, usb: b.usb, charging: b.charging, seen: b.seen };
}

function projectEntry(e) {
  if (!timestamp(e?.seen) || !e.seen || !presenceTypes.has(e.presence) || !statuses.has(e.status)
      || typeof e.activity !== 'string' || e.activity.length > 200
      || typeof e.description !== 'string' || e.description.length > 1000
      || (e.status === 'ready' && (!e.activity.trim() || !e.description.trim()))) throw unavailable();
  return { seen: e.seen, presence: e.presence, activity: e.activity, description: e.description, status: e.status };
}

function control(path) {
  return async (req, res, { url }) => {
    requireLocal(req);
    const port = cameraPort(url.searchParams);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new HttpError(415, 'Send JSON.');
    }
    const body = await readJsonBody(req, { limit: 1024 });
    if (Object.keys(body).length !== 1 || typeof body.enabled !== 'boolean') {
      throw new HttpError(400, 'Send enabled as true or false.');
    }
    const result = await receiver(port, path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: body.enabled }) });
    if (result?.enabled !== body.enabled) throw unavailable();
    return { enabled: result.enabled };
  };
}

export default {
  id: 'activity',
  migrations: [],
  register(r) {
    r.get('/api/activity', async (req, res, { url }) => {
      requireLocal(req);
      const port = cameraPort(url.searchParams, true);
      const before = url.searchParams.get('before');
      if (before !== null && (!/^\d{1,12}(?:\.\d{1,12})?$/.test(before) || Number(before) <= 0)) {
        throw new HttpError(400, 'Supply one positive timestamp for before.');
      }
      const data = await receiver(port, before ? `/state?before=${before}` : '/state');
      if (typeof data?.enabled !== 'boolean' || ![30, 60, 300].includes(data.interval) || !timestamp(data.lastContact)
          || !timestamp(data.nextCheck) || typeof data.more !== 'boolean'
          || !Array.isArray(data.entries) || data.entries.length > 100) throw unavailable();
      const hasBurst = data.burstUntil !== undefined || data.burstQueued !== undefined;
      if (hasBurst && (!timestamp(data.burstUntil) || typeof data.burstQueued !== 'boolean'
          || (data.burstUntil > 0) !== (data.interval === 30))) throw unavailable();
      return { enabled: data.enabled, interval: data.interval, lastContact: data.lastContact,
        nextCheck: data.nextCheck, battery: projectBattery(data.battery),
        archive: archiveStatuses.has(data.archive) ? data.archive : undefined,
        burstUntil: data.burstUntil, burstQueued: data.burstQueued,
        entries: data.entries.map(projectEntry), more: data.more };
    });
    r.post('/api/activity/enabled', control('/enabled'));
    r.post('/api/activity/burst', control('/burst'));
  },
};
