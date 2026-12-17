import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from '../router.js';
import { metaMigration } from '../apps/_meta_sync.js';
import { instagramMigration, instagramSync, localBrowser, record } from '../apps/_instagram.js';

const token = 'fake-token-for-sync-tests';
const username = 'sample.account';
const port = Number(process.env.JAKESDATA_PORT) || 4800;
const host = 'localhost:' + port;
const hour = 3_600_000;
const today = '2030-04-30';
const iso = (day, time = '10:00') => new Date(day + 'T' + time + ':00').toISOString();
const reel = (id, plays, day = '2030-01-01') => ({ id, plays, postedAt: iso(day) });
const batch = (followers, reels) => ({ followers, reels, complete: true });

function browser(headers = {}, remoteAddress = '127.0.0.1') {
  return {
    socket: { remoteAddress },
    headers: { host, origin: 'http://' + host, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
  };
}

// Real local files in an isolated scratch directory, in-memory SQLite, no network, timers or real accounts.
function fixture(t, scrape = () => batch(120, [reel('old', 450)])) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-sync-test-'));
  const file = path.join(dataDir, 'instagram', 'apify.key');
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  db.exec(instagramMigration.sql);
  db.exec(metaMigration.sql);
  let time = Date.parse(iso(today, '12:00'));
  const calls = [];
  const restart = () => instagramSync({ db, dataDir, cfg: { tracker: { username: '@Sample.Account' } } }, {
    clock: () => time,
    scrape: async (key, user) => {
      calls.push({ key, user });
      return scrape(calls.length);
    },
  });
  const ig = restart();
  const router = createRouter();
  router.put('/api/workstreams/apify', ig.configure);
  async function configure(body, client = browser()) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), client,
      { method: 'PUT', url: '/api/workstreams/apify' });
    const res = {
      writeHead(status) { this.status = status; this.headersSent = true; },
      end(payload) { this.body = JSON.parse(payload); this.writableEnded = true; },
    };
    assert.equal(await router.handle(req, res, new URL(req.url, 'http://localhost')), true);
    assert.equal(JSON.stringify(res.body).includes(token), false);
    return res;
  }
  const status = (day = today, plan = null) => ig.status(browser(), day, plan);
  return { db, file, calls, ig, status, configure, restart, advance: ms => { time += ms; } };
}

test('only a same-origin PC browser can configure credentials or pause sync', async t => {
  const { configure, file, status, calls, ig } = fixture(t);
  assert.equal(status().state, 'unconfigured');
  const denied = [
    browser({}, '192.0.2.20'), browser({ host: 'example.org', origin: 'http://example.org' }),
    browser({ 'sec-fetch-site': 'cross-site' }), browser({ 'sec-fetch-site': undefined }),
    browser({ 'x-jakesdata-connector': '1' }),
  ];
  for (const client of denied) {
    assert.equal(ig.status(client, today).canConfigure, false);
    assert.equal((await configure({ token }, client)).status, 403);
  }
  for (const headers of [{ origin: 'https://example.org' }, { origin: undefined }, { 'content-type': 'text/plain' }]) {
    assert.equal((await configure({ token }, browser(headers))).status, 403);
  }
  for (const body of [{ paused: true }, { token: 'short' }, { token: 'contains spaces in the key' }, { paused: true, token }]) {
    assert.equal((await configure(body)).status, 400);
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(calls.length, 0);
  assert.equal(localBrowser(browser({}, '::ffff:127.0.0.1')), true);
  const local = browser({ 'content-type': 'application/json; charset=utf-8' }, '::1');
  assert.deepEqual((await configure({ token }, local)).body, { ok: true });
  assert.deepEqual(calls, [{ key: token, user: username }]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
  for (const client of denied) assert.equal((await configure({ paused: true }, client)).status, 403);
  assert.equal(status().state, 'ready');
});

test('a six-hour attempt window survives restarts, dashboard reads and pause/resume', async t => {
  const { calls, ig, status, configure, advance, restart } = fixture(t);
  await ig.sync();
  assert.equal(calls.length, 0);
  await configure({ token });
  assert.equal(status().followers, 120);
  await configure({ token });
  assert.equal(calls.length, 1);
  for (let i = 0; i < 10; i++) status();
  advance(6 * hour - 1);
  await restart().sync();
  assert.equal(calls.length, 1);
  advance(1);
  await Promise.all([ig.sync(), ig.sync()]);
  assert.equal(calls.length, 2);
  await configure({ paused: true });
  advance(7 * hour);
  await restart().sync();
  assert.equal(status().state, 'paused');
  assert.equal(calls.length, 2);
  await configure({ paused: false });
  assert.equal(calls.length, 3);
  assert.equal(status('2030-05-01').state, 'ready');
  await configure({ paused: true });
  await configure({ paused: false });
  assert.equal(calls.length, 3);
});

test('authentication errors block scheduled attempts until a new key is supplied', async t => {
  const { calls, status, configure, advance, restart } = fixture(t, n => {
    if (n === 1) throw new Error('auth');
    return batch(200, [reel('example', 1000)]);
  });
  await configure({ token });
  assert.equal(status().state, 'error');
  assert.match(status().error, /key/i);
  advance(24 * hour);
  await restart().sync();
  assert.equal(calls.length, 1);
  const replacement = token + '-replacement';
  await configure({ token: replacement });
  assert.equal(calls[1].key, replacement);
  assert.equal(status('2030-05-01').followers, 200);
  assert.equal(status().error, null);
});

test('failures expose no credential or provider details and preserve the last valid reading', async t => {
  const { calls, db, status, configure, ig, advance, file } = fixture(t, n => {
    if (n > 1) throw new Error('sensitive provider details ' + token);
    return batch(80, [reel('one', 65, today)]);
  });
  await configure({ token });
  const initial = status();
  advance(6 * hour);
  await ig.sync();
  const stale = status();
  assert.equal(stale.state, 'stale');
  assert.equal(stale.lastSuccess, initial.lastSuccess);
  assert.equal(stale.followers, 80);
  assert.equal(stale.views, 65);
  assert.equal(stale.error, 'Apify unavailable');
  for (const table of ['workstreams_sync', 'workstreams_readings', 'workstreams_reels']) {
    const rows = db.prepare('SELECT * FROM ' + table).all();
    assert.equal(JSON.stringify([stale, rows]).includes(token), false);
  }
  await ig.sync();
  assert.equal(calls.length, 2);
  fs.chmodSync(file, 0o644);
  advance(6 * hour);
  await ig.sync();
  assert.equal(calls.length, 2);
  assert.match(status().error, /permissions/i);
});

test('baselines use increases above prior peaks, include new posts and reset the monthly sum', t => {
  const { db, status } = fixture(t);
  const log = (day, time, followers, reels) => record(db, username, iso(day, time), batch(followers, reels));
  log(today, '12:00', 120, [reel('old', 5000), reel('new', 30, today)]);
  assert.equal(status().views, 30);
  log(today, '16:00', 118, [reel('old', 4900), reel('new', 42, today), reel('late', 900)]);
  assert.equal(status().views, 42);
  log(today, '23:00', 121, [reel('old', 5020), reel('new', 43, today)]);
  assert.equal(status().views, 63);
  assert.equal(status().followers, 121);
  const may = '2030-05-01';
  assert.equal(status(may).views, null);
  assert.equal(status(may).followers, null);
  log(may, '12:00', 125, [reel('old', 5050), reel('new', 51, today), reel('first', 17, may)]);
  assert.equal(status(may).views, 55);
  assert.equal(status(may).since, may);
  assert.equal(status().views, 63);
  assert.equal(status().followers, 121);
  log('2030-05-02', '12:00', 130, [reel('first', 40, may)]);
  const plan = { start: '2030-05-02', end: '2030-05-03' };
  assert.equal(status('2030-05-02', plan).views, 23);
  log('2030-05-03', '12:00', 135, [reel('first', 60, may)]);
  assert.equal(status('2030-05-03', plan).views, 23);
  assert.equal(status('2030-05-03').views, 98);
});

test('a partial scrape can update followers without adding invented views', async t => {
  const { configure, status, advance, ig } = fixture(t, n => n === 2
    ? batch(48, [reel('one', 500, today)]) : { followers: 45 + n, reels: [], complete: false });
  advance(-3 * hour);
  await configure({ token });
  assert.equal(status().followers, 46);
  assert.equal(status().views, null);
  assert.equal(status().viewsUpdated, null);
  assert.match(status().error, /incomplete/i);
  advance(6 * hour);
  await ig.sync();
  const valid = status();
  assert.equal(valid.views, 500);
  assert.equal(valid.state, 'ready');
  advance(6 * hour);
  await ig.sync();
  assert.equal(status().followers, 48);
  assert.equal(status().state, 'stale');
  assert.match(status().error, /incomplete/i);
  assert.equal(status().viewsUpdated, valid.viewsUpdated);
  assert.equal(status().views, 500);
});
