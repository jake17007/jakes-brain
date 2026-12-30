// Private Activity timeline. Access is limited to the local desktop and signed-in app.
// All routes accept camera=1 (default) or camera=2. Each receiver owns its timeline, photos and controls.
// GET /api/activity[?camera=2&before=<Unix seconds>] -> { enabled, interval, lastContact,
//   nextCheck, battery, archive?, burstQueued?, burstUntil?, entries: [{ seen, presence, activity, description, status, photo? }], more }
// GET /api/activity/photo?seen=<positive integer Unix seconds>[&camera=2][&size=thumb] -> private JPEG or 404.
// interval is in seconds. Normal checks use 60, older receivers use 300 and temporary checks use 30.
// archive reports the last save attempt on the Linux PC. Only allowlisted status codes leave it.
// POST /api/activity/enabled { enabled: boolean } -> { enabled }
// POST /api/activity/burst { enabled: boolean } -> { enabled } for 30-second checks for ten minutes.
// Times are Unix seconds. The receiver handles inference and archive lookup.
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

function cameraPort(params, extra = []) {
  const camera = params.get('camera') ?? '1';
  const expected = ['camera', ...extra].filter(key => params.has(key)).length;
  if (!['1', '2'].includes(camera) || params.size !== expected) {
    throw new HttpError(400, 'Unexpected camera or query parameters.');
  }
  return camera === '2' ? 8779 : 8778;
}

async function receiver(port, path, { photo = false, ...options } = {}) {
  const limit = 512 * 1024;
  const type = photo ? 'image/jpeg' : 'application/json';
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...options, signal: AbortSignal.timeout(3000), redirect: 'error', cache: 'no-store',
    });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== type
        || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      if (photo && response.status === 404) return null;
      throw unavailable();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw unavailable();
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks, size);
    if (!photo) return JSON.parse(body.toString('utf8'));
    if (size < 4 || body.readUInt16BE(0) !== 0xffd8 || body.readUInt16BE(size - 2) !== 0xffd9) throw unavailable();
    return body;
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
  const entry = { seen: e.seen, presence: e.presence, activity: e.activity, description: e.description, status: e.status };
  if (typeof e.photo === 'boolean') entry.photo = e.photo;
  return entry;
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
      const port = cameraPort(url.searchParams, ['before']);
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
    r.get('/api/activity/photo', async (req, res, { url }) => {
      requireLocal(req);
      const port = cameraPort(url.searchParams, ['seen', 'size']);
      const seen = url.searchParams.get('seen');
      const size = url.searchParams.get('size');
      if (!/^[1-9]\d{0,11}$/.test(seen) || (size !== null && size !== 'thumb')) {
        throw new HttpError(400, 'Supply positive integer seconds for seen and optionally size=thumb.');
      }
      const jpeg = await receiver(port, `/photo?seen=${seen}${size ? '&size=thumb' : ''}`, { photo: true });
      if (!jpeg) throw new HttpError(404, 'No saved photo for this check.');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin' });
      res.end(req.method === 'HEAD' ? undefined : jpeg);
    });
    r.post('/api/activity/enabled', control('/enabled'));
    r.post('/api/activity/burst', control('/burst'));
  },
};
