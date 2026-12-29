// Read-only fridge camera. Use the signed-in app gateway or the local desktop.
// GET /api/fridge -> { seen, source: 'Camera'|'Upload'|'', battery, vision, buy: string[] }
//   Times are Unix seconds, with seen=0 before the first photo. Battery and vision can be null.
//   battery: { percent, present, charging, usb, millivolts, seen, light? } (unknown numbers are null)
//   vision: { enabled, status, reason, seen, items: [{ name, state, source, seen }] }
// GET /api/fridge/photo?v=<seen> -> current JPEG, 409 if it changed. Refresh /api/fridge and retry.
import { HttpError } from '../http.js';

function requireLocal(req) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
      || req.headers['sec-fetch-site'] === 'cross-site'
      || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '')) {
    throw new HttpError(403, 'Use the signed-in app or the local desktop.');
  }
}

const unavailable = () => new HttpError(503, 'The fridge receiver is unavailable.');
async function readReceiver(photo, signal) {
  const path = photo ? '/image/fridge/current' : '/state';
  const type = photo ? 'image/jpeg' : 'application/json';
  const limit = photo ? 8 * 1024 * 1024 : 512 * 1024;
  try {
    const response = await fetch('http://127.0.0.1:8774' + path, { signal, redirect: 'error', cache: 'no-store' });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== type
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
    const body = Buffer.concat(chunks, size);
    if (!photo) return JSON.parse(body.toString('utf8'));
    if (body.readUInt16BE(0) !== 0xffd8 || body.readUInt16BE(size - 2) !== 0xffd9) throw unavailable();
    return body;
  } catch {
    throw unavailable(); // Do not propagate receiver details or transport errors.
  }
}

const timestamp = n => Number.isFinite(n) && n >= 0;
const label = value => typeof value === 'string' && value.length <= 200 ? value : '';
const number = n => Number.isFinite(n) ? n : null;

// Explicitly project nested records too. The receiver also holds local addresses, image
// digests, reference data, catalog entries and other fields that don't belong in the app.
async function snapshot(signal) {
  const data = await readReceiver(false, signal);
  const zone = data?.zones?.fridge;
  if (!timestamp(zone?.seen)) throw unavailable();
  const { battery: b, vision: v, buy } = data;
  const battery = timestamp(b?.seen) ? {
    present: b.present === true, usb: b.usb === true, charging: b.charging === true,
    percent: b.present === true && Number.isInteger(b.percent) && b.percent >= 0 && b.percent <= 100 ? b.percent : null,
    millivolts: number(b.millivolts), seen: b.seen,
  } : null;
  if (battery && ['starting', 'waiting', 'armed', 'open', 'error'].includes(b.light)) battery.light = b.light;
  const vision = timestamp(v?.seen) ? {
    enabled: v.enabled === true, status: label(v.status), reason: label(v.reason), seen: v.seen,
    items: Array.isArray(v.items) ? v.items.filter(i => timestamp(i?.seen)).map(i => ({
      name: label(i.name), state: label(i.state), source: label(i.source), seen: i.seen,
    })) : [],
  } : null;
  return { seen: zone.seen, battery, vision, source: ['Upload', 'Camera'].includes(zone.source) ? zone.source : '',
    buy: Array.isArray(buy) ? buy.map(label).filter(Boolean) : [] };
}

export default {
  id: 'fridge',
  migrations: [],
  register(r) {
    r.get('/api/fridge', req => {
      requireLocal(req);
      return snapshot(AbortSignal.timeout(3000));
    });
    r.get('/api/fridge/photo', async (req, res, { url }) => {
      requireLocal(req);
      const versions = url.searchParams.getAll('v');
      if (versions.length !== 1 || !/^\d{1,12}(?:\.\d{1,12})?$/.test(versions[0])) {
        throw new HttpError(400, 'Supply the photo timestamp.');
      }
      const expected = Number(versions[0]);
      const signal = AbortSignal.timeout(5000);
      const current = await snapshot(signal);
      if (!current.seen) throw new HttpError(404, 'No fridge photo yet.');
      const changed = () => new HttpError(409, 'A newer fridge photo is available.');
      if (current.seen !== expected) throw changed();
      const jpeg = await readReceiver(true, signal);
      // The receiver replaces its current image in place. Check the timestamp again
      // before sending even the first byte, in case another upload arrived during the read.
      if ((await snapshot(signal)).seen !== expected) throw changed();
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin' });
      res.end(req.method === 'HEAD' ? undefined : jpeg);
    });
  },
};
