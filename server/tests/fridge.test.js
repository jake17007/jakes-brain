import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../router.js';
import fridge from '../apps/fridge.js';
import cupboard from '../apps/cupboard.js';
import { guessAisle } from '../apps/grocery.js';

const seen = 1700000000.25;
const zone = { seen, source: 'Camera', digest: 'private' };
const payload = { zones: { fridge: zone }, ip: 'private', buy: ['Example item'] };
const photo = '/photo?v=' + seen;
const bytes = Buffer.from([0xff, 0xd8, 0, 1, 0xff, 0xd9]);
const jpeg = (body = bytes) => new Response(body, { headers: { 'Content-Type': 'image/jpeg' } });

function fixture(t, ...queue) {
  const router = createRouter();
  fridge.register(router);
  cupboard.register(router);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  });
  async function request(camera, path = '', address = '127.0.0.1', method = 'GET', headers = {}) {
    const req = { method, url: '/api/' + camera + path, socket: { remoteAddress: address },
      headers: { host: 'localhost:4800', ...headers } };
    const res = {
      writeHead(status, headers) { Object.assign(this, { status, headers, headersSent: true }); },
      end(data) { this.body = typeof data === 'string' ? JSON.parse(data) : data; this.writableEnded = true; },
    };
    assert.equal(await router.handle(req, res, new URL(req.url, 'http://localhost')), true);
    return res;
  }
  return { call: request.bind(null, 'fridge'), callCupboard: request.bind(null, 'cupboard'), requests };
}

test('returns only the app fields, with null status before the first reading', async t => {
  const battery = { seen, present: true, percent: 0, millivolts: 3200, light: 'armed', usb: false, charging: false };
  const item = { name: 'Example item', state: 'missing', source: 'camera', seen };
  const vision = { enabled: true, status: 'ready', reason: '', seen, items: [item] };
  const { call, requests } = fixture(t, { ...payload, battery: { ...battery, key: 'private' },
    vision: { ...vision, model: 'private', items: [{ ...item, token: 'private' }] } },
    { zones: { fridge: { seen: 0 } } });
  const result = await call('', '::ffff:127.0.0.1');
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.deepEqual(result.body, { seen, source: 'Camera', battery, vision, buy: ['Example item'] });
  assert.deepEqual((await call('', '::1')).body, { seen: 0, source: '', battery: null, vision: null, buy: [] });
  assert.ok(requests.every(r => r.url === 'http://127.0.0.1:8774/state' && r.signal instanceof AbortSignal
    && r.redirect === 'error' && r.cache === 'no-store'));
});

test('raw LAN, forged forwarding headers, external hosts and writes never reach the camera', async t => {
  const { call, callCupboard, requests } = fixture(t);
  for (const camera of [call, callCupboard]) {
    for (const path of ['', photo]) {
      assert.equal((await camera(path, '192.0.2.23', 'GET', { 'x-forwarded-for': '127.0.0.1' })).status, 403);
      assert.equal((await camera(path, '127.0.0.1', 'GET', { host: 'external.invalid' })).status, 403);
      assert.equal((await camera(path, '127.0.0.1', 'GET', { 'sec-fetch-site': 'cross-site' })).status, 403);
      assert.equal((await camera(path, '127.0.0.1', 'POST')).status, 405);
    }
    for (const suffix of ['', '?v=abc', '?v=1&v=2']) assert.equal((await camera('/photo' + suffix)).status, 400);
  }
  assert.equal(requests.length, 0);
});

test('JPEG is unmodified, private and checked before and after fetching', async t => {
  const { call, requests } = fixture(t, payload, jpeg(), payload, payload, jpeg(), payload);
  const response = await call(photo);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, bytes);
  assert.equal(response.headers['Content-Type'], 'image/jpeg');
  assert.match(response.headers['Cache-Control'], /no-store/);
  assert.equal(response.headers['Content-Length'], bytes.length);
  assert.deepEqual(requests.map(r => r.url), ['/state', '/image/fridge/current', '/state'].map(p => 'http://127.0.0.1:8774' + p));
  assert.equal((await call(photo, '127.0.0.1', 'HEAD')).body, undefined);
});

test('no photo, outdated timestamp and image swap never return image bytes', async t => {
  const newer = { zones: { fridge: { seen: seen + 1 } } };
  const { call, requests } = fixture(t, { zones: { fridge: { seen: 0 } } }, newer, payload, jpeg(), newer);
  for (const status of [404, 409, 409]) {
    const res = await call(photo);
    assert.equal(res.status, status);
    assert.equal(typeof res.body.error, 'string');
  }
  assert.equal(requests.length, 5);
});

test('timeouts, invalid state, oversized responses and malformed images fail privately', async t => {
  const { call } = fixture(t, new Error('private transport detail'), { zones: {} },
    new Response('private', { status: 302 }), { ...payload, huge: 'x'.repeat(524288) },
    payload, jpeg('not an image'), payload, new Response('private', {
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '9000000' },
    }));
  for (const path of ['', '', '', '', photo, photo]) {
    const result = await call(path);
    assert.equal(result.status, 503);
    assert.doesNotMatch(result.body.error, /private|127\.0\.0\.1/);
  }
});

test('Cupboard uses its own receiver for the battery, items and photo and fails closed on the wrong zone', async t => {
  const item = { name: 'Peanut butter', state: 'present', source: 'camera', seen };
  const state = { zones: { cupboard: zone }, battery: { seen, present: true, percent: 62 },
    vision: { enabled: true, seen, status: 'ready', items: [item] } };
  const { call, callCupboard, requests } = fixture(t, state, state, jpeg(), state, payload, state);
  const response = await callCupboard('?zone=fridge&port=8774');
  assert.equal(response.status, 200);
  assert.equal(response.body.battery.percent, 62);
  assert.deepEqual(response.body.vision.items, [item]);
  assert.deepEqual((await callCupboard(photo)).body, bytes);
  assert.equal((await callCupboard()).status, 503);
  assert.equal((await call()).status, 503);
  assert.deepEqual(requests.map(r => r.url), [
    ...['/state', '/state', '/image/cupboard/current', '/state', '/state'].map(path => 'http://127.0.0.1:8776' + path),
    'http://127.0.0.1:8774/state',
  ]);
});

test('new peanut butter entries go in Pantry and regular butter remains dairy', () => {
  assert.equal(guessAisle('Peanut butter'), 'Pantry');
  assert.equal(guessAisle('Unsalted butter'), 'Dairy & Eggs');
});
