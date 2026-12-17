import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import work from '../apps/workstreams.js';
import { instagramSync } from '../apps/_instagram.js';
import { createRouter } from '../router.js';

const token = 'test-meta-token-long-enough';
const today = '2030-03-11';
const sixHours = 6 * 3600_000;
const midnight = day => Date.parse(day + 'T00:00:00') / 1000;
const req = {
  socket: { remoteAddress: '127.0.0.1' },
  headers: { host: 'localhost:' + (process.env.JAKESDATA_PORT || 4800), 'sec-fetch-site': 'same-origin' },
};

function fixture(t, views = () => 10) {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const db = new DatabaseSync(':memory:');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-sync-test-'));
  const ctx = { db, dataDir, cfg: { tracker: { username: '@Sample.Account' } } };
  const file = path.join(dataDir, 'instagram', 'meta.json');
  const calls = [];
  let time = Date.parse(today + 'T12:00:00'), apify = 0;
  t.after(() => {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    assert.equal(apify, 0, 'Meta must never fall back to paid scrapes');
    assert.equal(network.mock.callCount(), 0);
  });
  for (const { sql } of work.migrations) db.exec(sql);
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, 'instagram', 'apify.key'), 'test-legacy-key', { mode: 0o600 });
  fs.writeFileSync(file, JSON.stringify({ token, accountId: '123', login: 'facebook', expires: 0 }), { mode: 0o600 });
  const restart = () => instagramSync(ctx, {
    clock: () => time,
    scrape: async () => { apify++; throw new Error('Unexpected Apify call'); },
    meta: async input => {
      calls.push(input);
      return { accountId: input.accountId, followers: 500 + calls.length,
        views: input.windows.map(w => views(w.since, calls.length)) };
    },
  });
  const ig = restart();
  return { ctx, file, calls, ig, restart, advance: ms => { time += ms; },
    status: (plan, day = today) => ig.status(req, day, plan) };
}

test('Meta replaces the legacy scrape and refreshes at most once in six hours across restarts', async t => {
  const { ig, calls, status, advance, restart } = fixture(t);
  await Promise.all([ig.sync(), ig.sync()]);
  assert.equal(calls.length, 1);
  const { windows, username, accountId, login, token: supplied } = calls[0];
  assert.deepEqual([username, accountId, login, supplied], ['sample.account', '123', 'facebook', token]);
  const yesterday = windows.find(w => w.since === midnight('2030-03-10'));
  assert.equal(yesterday.until, midnight(today) - 1);
  assert.equal(windows.find(w => w.since === midnight(today)).until, midnight(today) + 12 * 3600);
  assert.equal(status().provider, 'meta');
  assert.equal(status().canConfigure, false);
  await assert.rejects(ig.configure({ ...req, headers: {
    ...req.headers, origin: 'http://' + req.headers.host, 'content-type': 'application/json',
  } }), { status: 409 });
  assert.equal(status().state, 'ready');
  assert.equal(status().followers, 501);
  assert.equal(status().views, 110);
  assert.equal(status({ start: '2030-03-04', end: '2030-03-09' }).views, 50);
  assert.equal(status(null, '2030-04-01').views, null);
  advance(sixHours - 1);
  await restart().sync();
  assert.equal(calls.length, 1);
  advance(1);
  await restart().sync();
  assert.equal(calls.length, 2);
  assert.equal(status().followers, 502);
  assert.equal(status().views, 110, 'rechecking a day must not double-count it');
});

test('Meta failures preserve the last reading without exposing raw errors or credentials', async t => {
  const { ig, status, advance, ctx } = fixture(t, (since, attempt) => {
    if (attempt > 1) throw new Error('provider payload ' + token);
    return 10;
  });
  await ig.sync();
  const good = status();
  advance(sixHours);
  await ig.sync();
  const stale = status();
  assert.equal(stale.state, 'stale');
  assert.ok(stale.error);
  for (const key of ['followers', 'views', 'lastSuccess']) assert.equal(stale[key], good[key]);
  const tables = ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'workstreams_*'").all();
  const rows = tables.map(({ name }) => ctx.db.prepare('SELECT * FROM ' + name).all());
  assert.doesNotMatch(JSON.stringify([good, stale, rows]), /test-meta-token|provider payload/);
});

test('unsafe file permissions and a lost Meta file never reactivate Apify', async t => {
  const { ig, file, calls, restart, advance } = fixture(t);
  await ig.sync();
  fs.chmodSync(file, 0o644);
  advance(sixHours);
  await ig.sync();
  assert.ok(ig.status(req, today).error);
  fs.unlinkSync(file);
  advance(sixHours);
  const next = restart();
  await next.sync();
  assert.equal(calls.length, 1);
  assert.equal(next.status(req, today).provider, 'meta');
  assert.equal(next.status(req, today).canConfigure, false);
});

test('account history distinguishes zero from a gap and never extends the cumulative line past missing days', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { ig, ctx, status } = fixture(t, since => {
    if (since === midnight('2030-03-01')) return 0;
    if (since === midnight('2030-03-03')) return null;
    return 10;
  });
  await ig.sync();
  assert.equal(status({ start: '2030-03-03', end: '2030-03-05' }).views, null);
  assert.equal(status({ start: '2030-03-04', end: '2030-03-06' }).views, 20);
  const router = createRouter();
  work.register(router, ctx);
  const url = new URL('/api/workstreams?today=' + today, 'http://localhost');
  const res = {
    writeHead(code) { this.code = code; this.headersSent = true; },
    end(body) { this.payload = JSON.parse(body); this.writableEnded = true; },
  };
  await router.handle({ ...req, method: 'GET', url: url.pathname + url.search }, res, url);
  assert.equal(res.code, 200);
  assert.doesNotMatch(JSON.stringify(res.payload), /test-meta-token/);
  const { history, followers } = res.payload;
  assert.equal(history.dailyViews.length, 29);
  assert.ok(history.dailyViews.some(p => p.day === '2030-03-04' && p.views === 10));
  assert.ok(!history.dailyViews.some(p => p.day === '2030-03-03'));
  assert.deepEqual(history.meta.filter(p => p.views != null).map(p => [p.day, p.views]),
    [['2030-03-01', 0], ['2030-03-02', 10]]);
  assert.equal(followers.at(-1).source, 'meta');
  assert.equal(followers.at(-1).followers, 501);
});

test('an unfinished day is rechecked even if final views are delayed beyond the normal retry window', async t => {
  const { ig, status, calls, advance } = fixture(t, (since, attempt) => {
    if (since !== midnight(today)) return 10;
    return attempt === 1 ? 3 : attempt === 2 ? null : 25;
  });
  await ig.sync();
  assert.equal(status().views, 103);
  advance(16 * sixHours);
  await ig.sync();
  assert.equal(status(null, '2030-03-15').views, 100);
  advance(sixHours);
  await ig.sync();
  assert.ok(calls[2].windows.some(w => w.since === midnight(today)));
  assert.equal(status(null, '2030-03-15').views, 165);
});

test('earlier views are available for the calendar plot and excluded from goal-period totals', async t => {
  const { ig, status } = fixture(t);
  await ig.sync();
  const plan = { start: '2030-03-09', end: '2030-04-01' };
  const { priorViews, history } = ig.series(today, plan);
  assert.equal(priorViews.length, 8);
  assert.equal(priorViews[0].day, '2030-03-01');
  assert.deepEqual(priorViews.at(-1), { day: '2030-03-08', views: 10 });
  assert.equal(status(plan).views, 30);
  assert.equal(history.at(-1).views, 30);
  assert.equal(ig.series(today, null).priorViews.length, 0);
});
