import test from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dashboard from '../apps/dashboard.js';
import finances from '../apps/finances.js';
import { localDay } from '../apps/_lib.js';
import { openDb } from '../db.js';
import { createRouter } from '../router.js';

const unlock = '/api/dashboard/networth/unlock';
const setup = fileURLToPath(new URL('../../deploy/set-dashboard-pin.mjs', import.meta.url));

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-pin-test-'));
  const store = openDb(dataDir);
  t.after(() => { store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  store.applyMigrations(finances.id, finances.migrations);
  store.settings.patch({ 'dashboard.hide_money': false }); // Simulate an old dashboard with Show enabled.
  const today = localDay();
  store.db.prepare("INSERT INTO finances_accounts (id, name, balance, created_at, updated_at) VALUES ('test', 'Private account', 1234.56, ?, ?)").run(today, today);
  store.db.prepare("INSERT INTO finances_balances (account_id, date, balance) VALUES ('test', ?, 1234.56)").run(today);
  const file = path.join(dataDir, 'dashboard', 'networth-pin.json');
  const pin = String(randomInt(1000)).padStart(4, '0'); // Include a leading zero.
  const wrong = '1' + pin.slice(1);
  function provision() {
    const result = spawnSync(process.execPath, [setup], {
      env: { JAKESDATA_DATA: dataDir }, input: pin + '\n', encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(JSON.stringify(pin)));
  }

  // Dashboard polling must never fetch the linked goal or financial data over loopback.
  const moneyReads = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    if (/^\/api\/(finances|goals)/.test(pathname)) moneyReads.push(pathname);
    if (pathname === '/api/instagram') return Response.json({ connected: true, posts: [] });
    return Response.json({});
  });
  const router = createRouter();
  const ctx = { ...store, dataDir, cfg: {}, log: { info() {}, warn() {} }, tools: {} };
  dashboard.register(router, ctx);
  finances.register(router, ctx);
  const server = http.createServer(async (req, res) => {
    if (!await router.handle(req, res, new URL(req.url, 'http://localhost'))) res.writeHead(404).end('{}');
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  async function call(route, body, headers = {}) {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: route, method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...headers },
      }, resolve);
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
    let json = '';
    for await (const chunk of response) json += chunk;
    assert.equal(response.headers['cache-control'], 'no-store');
    return { status: response.statusCode, body: JSON.parse(json), headers: response.headers };
  }
  return { call, pin, wrong, file, provision, moneyReads, today };
}

test('net worth requires the chart PIN on every reveal, including on the PC monitor', async (t) => {
  const { call, pin, wrong, provision, moneyReads, today } = await fixture(t);
  const { token } = (await call('/api/finances/lock/pin', { pin: wrong })).body;
  assert.ok(token);
  provision();
  const monitor = { host: 'localhost:' + (process.env.JAKESDATA_PORT || 4800), 'sec-fetch-site': 'same-origin' };
  for (const headers of [monitor, { 'x-finances-unlock': token }, { 'x-jakesdata-connector': '1' }]) {
    const { status, body } = await call('/api/dashboard', null, headers);
    assert.equal(status, 200);
    assert.equal(body.hide_money, true);
    assert.deepEqual(body.networth, { hidden: true });
  }
  assert.equal((await call(unlock)).status, 405);
  assert.equal((await call(unlock, { pin: wrong }, { 'x-finances-unlock': token })).status, 401);
  assert.deepEqual(moneyReads, []);
  const result = await call(unlock, { pin }, monitor);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { networth: {
    net_worth: 1234.56, as_of: null, points: [{ date: today, value: 1234.56 }], goal: null,
  } });
  assert.equal((await call('/api/finances')).status, 423);
  assert.equal((await call('/api/finances', null, { 'x-finances-unlock': token })).status, 200);
  assert.deepEqual((await call('/api/dashboard', null, monitor)).body.networth, { hidden: true });
});

test('missing or damaged PIN files keep the chart locked', async (t) => {
  const { call, pin, file, moneyReads } = await fixture(t);
  assert.equal((await call(unlock, { pin })).status, 503);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const malformed of ['{', '{}']) {
    fs.writeFileSync(file, malformed);
    assert.equal((await call(unlock, { pin })).status, 503);
  }
  assert.deepEqual(moneyReads, []);
});

test('five wrong chart PINs trigger a cooldown before any more checks', async (t) => {
  const { call, pin, wrong, provision, moneyReads } = await fixture(t);
  provision();
  for (let n = 0; n < 5; n++) assert.equal((await call(unlock, { pin: wrong })).status, 401);
  const blocked = await call(unlock, { pin });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  assert.deepEqual(moneyReads, []);
});
