import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRouter } from '../router.js';
import activity from '../apps/activity.js';

const seen = 1700000000.25;
const battery = { present: true, percent: 0, usb: true, charging: true, seen };
const ready = { seen, presence: 'person', status: 'ready', activity: 'Reading', description: 'A person is holding a book.' };
const state = { enabled: true, interval: 60, lastContact: seen, nextCheck: seen + 60, battery, entries: [ready], more: false };
const initial = { enabled: false, interval: 300, lastContact: 0, nextCheck: 0, battery: null, entries: [], more: false };
const json = { origin: 'http://localhost:4800', 'content-type': 'application/json; charset=utf-8' };
const pause = { method: 'POST', headers: json, body: '{"enabled":false}' };

function fixture(t, ...queue) {
  const router = createRouter();
  activity.register(router);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    const response = queue.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  async function call(path = '', { method = 'GET', address = '127.0.0.1', headers = {}, body } = {}) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
      method, url: '/api/activity' + path, socket: { remoteAddress: address, localPort: 4800 },
      headers: { host: 'localhost:4800', ...headers },
    });
    const res = {
      writeHead(status, headers) { Object.assign(this, { status, headers, headersSent: true }); },
      end(data) { this.body = JSON.parse(data); this.writableEnded = true; },
    };
    if (!await router.handle(req, res, new URL(req.url, 'http://localhost'))) res.status = 404;
    return res;
  }
  return { call, requests };
}

test('Activity projects each record, strips private fields and pages by exact timestamp', async t => {
  const analyzing = { seen: seen + 300, status: 'analyzing', presence: 'unknown', activity: '', description: '' };
  const error = { ...analyzing, seen: seen - 300, status: 'error' };
  const entries = [analyzing, ready, error];
  const { call, requests } = fixture(t, {
    ...state, key: 'private', battery: { ...battery, ip: 'private' }, more: true,
    entries: entries.map(e => ({ ...e, image: 'private', token: 'private', raw: 'private' })),
  }, initial);
  const result = await call('', { address: '::ffff:127.0.0.1' });
  assert.equal(result.status, 200);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.deepEqual(result.body, { ...state, entries, more: true });
  assert.deepEqual((await call('?before=' + seen, { address: '::1' })).body, initial);
  assert.deepEqual(requests.map(r => r.url), ['http://127.0.0.1:8778/state', 'http://127.0.0.1:8778/state?before=' + seen]);
  assert.ok(requests.every(r => r.signal instanceof AbortSignal && r.redirect === 'error' && r.cache === 'no-store'));
});

test('each camera pages its own timeline and receives only its own controls', async t => {
  const second = { ...state, battery: { ...battery, percent: 83 }, entries: [{ ...ready, activity: 'Seated' }] };
  const { call, requests } = fixture(t, second, state, initial, { enabled: false }, { enabled: true }, state);
  assert.deepEqual((await call('?camera=2')).body, second);
  assert.deepEqual((await call('?camera=1')).body, state);
  assert.deepEqual((await call('?camera=2&before=' + seen)).body, initial);
  assert.deepEqual((await call('/enabled?camera=2', pause)).body, { enabled: false });
  assert.deepEqual((await call('/burst?camera=2', { ...pause, body: '{"enabled":true}' })).body, { enabled: true });
  assert.deepEqual((await call()).body, state);
  assert.deepEqual(requests.map(r => r.url), [
    'http://127.0.0.1:8779/state', 'http://127.0.0.1:8778/state', 'http://127.0.0.1:8779/state?before=' + seen,
    'http://127.0.0.1:8779/enabled', 'http://127.0.0.1:8779/burst', 'http://127.0.0.1:8778/state',
  ]);
  assert.deepEqual(requests.filter(r => r.method === 'POST').map(r => r.body), [pause.body, '{"enabled":true}']);
});

test('no fallback from an offline second camera to the first', async t => {
  const { call, requests } = fixture(t, new Error('private'), new Error('private'), state);
  for (const response of [await call('?camera=2'), await call('/enabled?camera=2', pause)]) {
    assert.equal(response.status, 503);
    assert.doesNotMatch(response.body.error, /private|127\.0\.0\.1|8779/);
  }
  assert.deepEqual((await call()).body, state);
  assert.equal(requests.length, 3);
});

test('reject duplicate, unknown and out-of-range camera selectors', async t => {
  const { call, requests } = fixture(t);
  for (const query of ['?camera=', '?camera=0', '?camera=3', '?camera=02', '?camera=8779',
    '?camera=2&camera=1', '?camera=2&port=8779', '?camera=2&unknown=true']) {
    assert.equal((await call(query)).status, 400, query);
    assert.equal((await call('/enabled' + query, pause)).status, 400, query);
    assert.equal((await call('/burst' + query, pause)).status, 400, query);
  }
  assert.equal((await call('?camera=2&before=1&before=2')).status, 400);
  assert.equal((await call('/enabled?camera=2&before=1', pause)).status, 400);
  assert.equal(requests.length, 0);
});

test('Activity exposes only known archive statuses and works with older receivers', async t => {
  const expected = ['saved', 'low_space', 'full', 'error', 'pending', 'off'];
  const unsupported = [undefined, null, 'private path', { file: 'private' }, ['saved']];
  const { call } = fixture(t, ...[...expected, ...unsupported].map(archive => ({
    ...state, archive, directory: 'private', photos: ['private'],
  })));
  for (const archive of expected) assert.deepEqual((await call()).body, { ...state, archive });
  for (let i = 0; i < unsupported.length; i++) assert.deepEqual((await call()).body, state);
});

test('Temporary 30-second checks show queued, running, and resumed one-minute states', async t => {
  const queued = { ...state, burstQueued: true, burstUntil: 0, archive: 'saved' };
  const active = { ...queued, interval: 30, nextCheck: seen + 30, burstQueued: false, burstUntil: seen + 600 };
  const ended = { ...queued, burstQueued: false };
  const { call } = fixture(t, queued, active, ended, { ...queued, burstUntil: 'private' },
    { ...queued, burstQueued: 1 }, { ...active, interval: 60 });
  for (const expected of [queued, active, ended]) assert.deepEqual((await call()).body, expected);
  for (let i = 0; i < 3; i++) assert.equal((await call()).status, 503);
});

test('Temporary checks accept only explicit boolean controls from the local app', async t => {
  const { call, requests } = fixture(t, { enabled: true, private: 'redacted' }, { enabled: false }, { enabled: true });
  const start = { ...pause, body: '{"enabled":true}' };
  for (const body of ['null', '{"enabled":1}', '{"enabled":true,"interval":1}']) {
    assert.equal((await call('/burst', { ...start, body })).status, 400);
  }
  assert.equal((await call('/burst?enabled=true', start)).status, 400);
  assert.equal((await call('/burst', { ...start, headers: { ...json, origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await call('/burst', { ...start, address: '192.0.2.1' })).status, 403);
  assert.equal((await call('/burst', { ...start, headers: { ...json, 'x-jakesdata-connector': '1' } })).status, 403);
  assert.equal(requests.length, 0);
  assert.deepEqual((await call('/burst', start)).body, { enabled: true });
  assert.deepEqual((await call('/burst', pause)).body, { enabled: false });
  assert.equal((await call('/burst', pause)).status, 503);
  assert.ok(requests.every(r => r.url === 'http://127.0.0.1:8778/burst' && r.method === 'POST'));
  assert.deepEqual(requests.map(r => r.body), [start.body, pause.body, pause.body]);
});

test('only the enabled boolean reaches the control endpoint or returns to the app', async t => {
  const { call, requests } = fixture(t, { enabled: false, auth: 'private' }, { enabled: true }, { enabled: false });
  assert.deepEqual((await call('/enabled', pause)).body, { enabled: false });
  const resume = { ...pause, body: '{"enabled":true}' };
  assert.deepEqual((await call('/enabled', resume)).body, { enabled: true });
  assert.equal((await call('/enabled', resume)).status, 503);
  assert.ok(requests.every(r => r.url === 'http://127.0.0.1:8778/enabled' && r.method === 'POST' && r.redirect === 'error'));
  assert.deepEqual(requests.map(r => r.body), [pause.body, resume.body, resume.body]);
});

test('rejects raw LAN, other origins, connector requests, cross-site access and missing write origin', async t => {
  const { call, requests } = fixture(t);
  for (const [path, options] of [['', {}], ['/enabled', pause]]) {
    for (const headers of [{ host: 'external.invalid' }, { host: 'localhost:8080' }, { 'sec-fetch-site': 'cross-site' },
      { 'x-jakesdata-connector': '1' }, { origin: 'null' }, { origin: 'http://localhost:9999' }]) {
      assert.equal((await call(path, { ...options, headers: { ...options.headers, ...headers } })).status, 403);
    }
    assert.equal((await call(path, { ...options, address: '192.0.2.23',
      headers: { ...options.headers, 'x-forwarded-for': '127.0.0.1' } })).status, 403);
  }
  assert.equal((await call('/enabled', { ...pause, headers: { 'content-type': 'application/json' } })).status, 403);
  assert.equal(requests.length, 0);
});

test('invalid updates, camera routes and non-timestamp parameters never reach any receiver', async t => {
  const { call, requests } = fixture(t);
  for (const path of ['/image', '/photo', '/state', '/config', '/enabled/photo']) assert.equal((await call(path)).status, 404);
  assert.equal((await call('', pause)).status, 405);
  assert.equal((await call('/enabled')).status, 405);
  for (const query of ['?before=-1', '?before=0', '?before=', '?before=1.2.3', '?before=1&before=2',
    '?before=1&port=8774', '?before=1e5', '?path=/photo', '?zone=cupboard']) {
    assert.equal((await call(query)).status, 400, query);
  }
  for (const body of ['', '{', 'null', 'false', '[]', '{}', '{"enabled":"true"}', '{"enabled":1}', '{"enabled":true,"zone":"fridge"}']) {
    assert.equal((await call('/enabled', { ...pause, body })).status, 400);
  }
  assert.equal((await call('/enabled?port=8774', pause)).status, 400);
  assert.equal((await call('/enabled', { ...pause, headers: { ...json, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call('/enabled', { ...pause, body: ' '.repeat(1025) })).status, 413);
  assert.equal(requests.length, 0);
});

test('malformed entries, wrong receiver, excessive data and transport errors fail privately', async t => {
  const invalid = [
    new Error('private'), { zones: { fridge: { seen } } }, new Response('private', { status: 302 }),
    new Response('private', { headers: { 'Content-Type': 'image/jpeg' } }),
    { ...state, extra: 'x'.repeat(524288) }, { ...state, entries: Array(101).fill(ready) },
    { ...state, interval: 5 }, { ...state, lastContact: -1 }, { ...state, battery: { ...battery, percent: 101 } },
    ...[{ seen: 0 }, { presence: 'private' }, { status: 'private' }, { description: '' }, { activity: { key: 'private' } }]
      .map(patch => ({ ...state, entries: [{ ...ready, ...patch }] })),
  ];
  const { call } = fixture(t, ...invalid);
  for (let i = 0; i < invalid.length; i++) {
    const result = await call();
    assert.equal(result.status, 503);
    assert.doesNotMatch(result.body.error, /private|127\.0\.0\.1|8778/);
  }
});
