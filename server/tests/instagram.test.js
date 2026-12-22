import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import instagram, { createInstagram, usageFrom, periods, metaTime, classify } from '../apps/instagram.js';
import { reelsFromMeta, reelDay, cardFrom } from '../apps/dashboard.js';
import { shortCount, cellCount, versus } from '../../web/apps/dashboard/insta.js';

const TOKEN = 'test-meta-token-long-enough-0123456789';
const ACCOUNT = '17841400000000001';
const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (day, time = '12:00:00') => Date.parse(`${day}T${time}`);
// Meta's own time format, from a local wall-clock time.
const metaStamp = (day, time) => new Date(at(day, time)).toISOString().replace('.000Z', '+0000');

function fixture(t, { usage = 1, failWith = null } = {}) {
  const db = new DatabaseSync(':memory:');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-test-'));
  t.after(() => { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  for (const { sql } of instagram.migrations) db.exec(sql);
  const file = path.join(dataDir, 'instagram', 'meta.json');
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ token: TOKEN, accountId: ACCOUNT, login: 'facebook' }), { mode: 0o600 });

  let now = at('2030-03-11');
  const state = { usage, failWith, posts: null };
  // Newest first, as Meta lists them: reels on Mar 11 (two), Mar 9, Feb 28, and a carousel on Mar 5.
  state.posts = [
    { id: '901', timestamp: metaStamp('2030-03-11', '09:30:00'), media_product_type: 'REELS', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/AAA/', caption: 'Morning reel', like_count: 10, comments_count: 2 },
    { id: '900', timestamp: metaStamp('2030-03-11', '00:30:00'), media_product_type: 'REELS', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/AAB/', caption: 'Just after midnight', like_count: 5, comments_count: 0 },
    { id: '899', timestamp: metaStamp('2030-03-09', '20:00:00'), media_product_type: 'REELS', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/AAC/', caption: 'Saturday', like_count: 300, comments_count: 40 },
    { id: '898', timestamp: metaStamp('2030-03-05', '15:00:00'), media_product_type: 'FEED', media_type: 'CAROUSEL_ALBUM', permalink: 'https://www.instagram.com/p/AAD/', caption: 'Slides', like_count: 50, comments_count: 3 },
    { id: '897', timestamp: metaStamp('2030-02-20', '15:00:00'), media_product_type: 'REELS', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/AAE/', caption: 'Older', like_count: 7, comments_count: 1 },
  ];
  const calls = [];
  const fetchImpl = async (href, init) => {
    const url = new URL(href);
    calls.push({ path: url.pathname, params: Object.fromEntries(url.searchParams), auth: init.headers.Authorization });
    const headers = { 'content-type': 'application/json',
      'x-business-use-case-usage': JSON.stringify({ [ACCOUNT]: [{ type: 'instagram', call_count: state.usage, total_cputime: 1, total_time: 1, estimated_time_to_regain_access: 0 }] }) };
    const send = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
    if (state.failWith) return send({ error: { code: state.failWith, message: `bad ${TOKEN}` } }, 400);
    const parts = url.pathname.split('/').filter(Boolean);   // ['v27.0', id] or ['v27.0', id, edge]
    const [, id, edge] = parts;
    const metric = url.searchParams.get('metric') || '';
    if (id === ACCOUNT && !edge) {
      return send({ username: 'Sample.Account', followers_count: 1500, media_count: 5,
        media: { data: state.posts, paging: { cursors: { after: 'c1' } } } });
    }
    if (id === ACCOUNT && edge === 'insights' && metric.startsWith('follows_and_unfollows')) {
      return send({ data: [{ name: 'follows_and_unfollows', total_value: { breakdowns: [{ dimension_keys: ['follow_type'],
        results: [{ dimension_values: ['FOLLOWER'], value: 70 }, { dimension_values: ['NON_FOLLOWER'], value: 20 }] }] } }] });
    }
    if (id === ACCOUNT && edge === 'insights') {
      const older = Number(url.searchParams.get('until')) * 1000 < now - 7 * 24 * HOUR;
      return send({ data: metric.split(',').map((name) => ({ name, total_value: { value: older ? 500 : 1000 } })) });
    }
    if (edge === 'insights') {
      if (id === '898' && metric.includes('ig_reels')) return send({ error: { code: 100, message: 'unsupported' } }, 400);
      return send({ data: metric.split(',').map((name) => ({ name, values: [{ value: name === 'views' ? Number(id) * 10 : 3 }] })) });
    }
    return send({ error: { code: 803, message: 'unknown' } }, 404);
  };
  const logs = [];
  const log = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const ig = createInstagram({ db, dataDir, log, clock: () => now, fetchImpl });
  return { db, ig, file, calls, logs, state, advance: (ms) => { now += ms; }, setTime: (ms) => { now = ms; }, now: () => now };
}

test('usage headers: the highest share of any limit, and Meta\'s wait', () => {
  const headers = new Headers({
    'x-app-usage': JSON.stringify({ call_count: 12, total_cputime: 3, total_time: 4 }),
    'x-business-use-case-usage': JSON.stringify({ 1: [{ call_count: 2, total_time: 31, estimated_time_to_regain_access: 0 }], 2: [{ total_cputime: 9, estimated_time_to_regain_access: 15 }] }),
  });
  assert.deepEqual(usageFrom(headers), { pct: 31, regain: 15, seen: true });
  assert.deepEqual(usageFrom(new Headers()), { pct: 0, regain: 0, seen: false });
  assert.deepEqual(usageFrom(new Headers({ 'x-app-usage': 'not json' })), { pct: 0, regain: 0, seen: false });
});

test('helpers: Meta times, error codes and the two comparison windows', () => {
  assert.equal(metaTime('2030-03-11T16:47:56+0000'), '2030-03-11T16:47:56.000Z');
  assert.equal(metaTime('nonsense'), null);
  assert.equal(classify(400, 4), 'limit');
  assert.equal(classify(400, 190), 'auth');
  assert.equal(classify(400, 100), 'unsupported');
  const now = at('2030-03-11', '15:00:00');
  const p = periods(now);
  assert.equal(p.since, at('2030-02-26', '00:00:00'));
  assert.equal(p.priorSince, at('2030-02-12', '00:00:00'));
  assert.equal(p.priorUntil - p.priorSince, p.until - p.since, 'the same length of time');
});

test('a refresh stores posts, numbers and totals within a small call budget, and the key stays in the header', async (t) => {
  const { ig, calls, db } = fixture(t);
  assert.equal(await ig.tick(), true);
  // 1 profile + posts, 4 for the totals now and before, and one per post from the last 14 days plus the newest 3.
  assert.equal(calls.length, 1 + 4 + 4);
  for (const call of calls) {
    assert.equal(call.auth, `Bearer ${TOKEN}`);
    assert.ok(!JSON.stringify(call.params).includes(TOKEN), 'the key never goes into the address');
  }
  const out = ig.read({ days: 14, today: '2030-03-11' });
  assert.equal(out.connected, true);
  assert.equal(out.username, 'sample.account');
  assert.equal(out.followers, 1500);
  assert.deepEqual(out.posts.map((p) => [p.id, p.date, p.kind]), [
    ['898', '2030-03-05', 'FEED'], ['899', '2030-03-09', 'REELS'], ['900', '2030-03-11', 'REELS'], ['901', '2030-03-11', 'REELS'],
  ]);
  assert.deepEqual(out.latest.map((p) => p.id), ['901', '900', '899']);
  assert.equal(out.posts.find((p) => p.id === '899').views, 8990);
  assert.equal(out.posts.find((p) => p.id === '898').views, 8980, 'a carousel is read with the feed metrics');
  assert.deepEqual(out.posted, { reels: 3, reels_before: 1 });
  assert.equal(out.totals.current.views, 1000);
  assert.equal(out.totals.prior.views, 500);
  assert.equal(out.totals.current.interactions, 1000);
  assert.equal(out.totals.current.link_taps, 1000);
  assert.deepEqual([out.totals.current.follows, out.totals.current.unfollows], [70, 20]);
  assert.equal(out.usage_pct, 1);
  assert.equal(out.stale, false);
  assert.equal(out.error, null);
  const stored = JSON.stringify(db.prepare('SELECT * FROM instagram_state').all()) + JSON.stringify(db.prepare('SELECT * FROM instagram_posts').all());
  assert.ok(!stored.includes(TOKEN));
});

test('schedule: one call every 15 minutes, a refresh every 2 hours and after midnight, nothing in between', async (t) => {
  const { ig, calls, advance, setTime } = fixture(t);
  await ig.tick();
  const afterFirst = calls.length;
  advance(MIN);
  assert.equal(await ig.tick(), false);
  advance(14 * MIN);
  assert.equal(await ig.tick(), true);
  assert.equal(calls.length, afterFirst + 1, 'a check is one call');
  // A day of ticks once a minute stays near 10 calls an hour.
  const start = calls.length;
  for (let i = 0; i < 24 * 60; i++) { advance(MIN); await ig.tick(); }
  const perHour = (calls.length - start) / 24;
  assert.ok(perHour <= 12, `about 10 calls an hour, got ${perHour}`);
  // After midnight the 14 days move, so the totals are refreshed at the next chance.
  setTime(at('2030-03-13', '00:20:00'));
  const before = calls.length;
  await ig.tick();
  assert.ok(calls.length - before > 1, 'a full refresh after midnight');
});

test('Meta near a limit: the checks stop at 25%, everything pauses at 50%', async (t) => {
  const { ig, calls, advance, state, db } = fixture(t, { usage: 30 });
  await ig.tick();
  const n = calls.length;
  for (let i = 0; i < 5 * 60; i++) { advance(MIN); await ig.tick(); }
  assert.equal(calls.length, n, 'no 15-minute checks while Meta is past 25%');
  advance(61 * MIN);
  await ig.tick();
  assert.ok(calls.length > n, 'the 6-hour refresh still runs');

  state.usage = 60;
  advance(6 * HOUR);
  await ig.tick();
  const paused = db.prepare('SELECT paused_until FROM instagram_state').get().paused_until;
  assert.ok(Date.parse(paused) > Date.now() || paused, 'paused');
  const m = calls.length;
  for (let i = 0; i < 5 * 60; i++) { advance(MIN); await ig.tick(); }
  assert.equal(calls.length, m, 'no calls at all for 6 hours');
});

test('a rate-limit error pauses for 6 hours; a rejected key waits for a new file; errors keep no key', async (t) => {
  const { ig, calls, advance, state, file, logs, db } = fixture(t, { failWith: 4 });
  await ig.tick();
  assert.equal(calls.length, 1);
  assert.equal(ig.read({ days: 14, today: '2030-03-11' }).error, 'Meta asked to slow down');
  for (let i = 0; i < 5 * 60; i++) { advance(MIN); await ig.tick(); }
  assert.equal(calls.length, 1, 'paused');
  advance(61 * MIN);
  state.failWith = 190;
  await ig.tick();
  assert.equal(calls.length, 2);
  assert.equal(ig.read({ days: 14, today: '2030-03-11' }).error, 'Meta access needs renewing');
  for (let i = 0; i < 3 * 60; i++) { advance(MIN); await ig.tick(); }
  assert.equal(calls.length, 2, 'the same rejected key is not tried again');
  state.failWith = null;
  fs.writeFileSync(file, JSON.stringify({ token: TOKEN, accountId: ACCOUNT, login: 'facebook' }), { mode: 0o600 });
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  advance(MIN);
  await ig.tick();
  assert.ok(calls.length > 2, 'a replaced key is used');
  const everything = logs.join('\n') + JSON.stringify(db.prepare('SELECT * FROM instagram_state').all());
  assert.ok(!everything.includes(TOKEN));
});

test('a deleted post drops out, and reading never calls Meta', async (t) => {
  const { ig, calls, advance, state } = fixture(t);
  await ig.tick();
  state.posts = state.posts.filter((p) => p.id !== '899');
  advance(15 * MIN);
  await ig.tick();
  const n = calls.length;
  for (let i = 0; i < 50; i++) ig.read({ days: 14, today: '2030-03-11' });
  assert.equal(calls.length, n, 'reading never calls Meta');
  const out = ig.read({ days: 14, today: '2030-03-11' });
  assert.ok(!out.posts.some((p) => p.id === '899'));
  assert.deepEqual(out.posted, { reels: 2, reels_before: 1 });
});

test('a list that is not newest first (a pinned older post on top) deletes nothing', async (t) => {
  const { ig, advance, state } = fixture(t);
  await ig.tick();
  const pinned = state.posts.find((p) => p.id === '897');
  state.posts = [pinned, ...state.posts.filter((p) => p.id !== '897' && p.id !== '899')];
  advance(15 * MIN);
  await ig.tick();
  const out = ig.read({ days: 14, today: '2030-03-11' });
  assert.ok(out.posts.some((p) => p.id === '899'), 'kept: the list did not cover one stretch of time');
});

test('without a key file nothing is called and the route says so', async (t) => {
  const { ig, calls, file } = fixture(t);
  fs.rmSync(file);
  assert.equal(await ig.tick(), false);
  assert.equal(calls.length, 0);
  assert.equal(ig.read({ days: 14, today: '2030-03-11' }).connected, false);
  fs.writeFileSync(file, JSON.stringify({ token: TOKEN, accountId: ACCOUNT }), { mode: 0o644 });
  assert.equal(await ig.tick(), false, 'a key file others can read is refused');
  assert.equal(ig.read({ days: 14, today: '2030-03-11' }).error, 'The Meta key file is unreadable');
});

test('dashboard: the Reels row comes from Meta, one box per day with each reel\'s numbers', () => {
  // Posted times are local wall-clock times, as he sees them.
  const posted = (day, time) => new Date(at(day, time)).toISOString();
  const ig = {
    connected: true, stale: false, checked_at: new Date(at('2030-03-11', '10:00:00')).toISOString(),
    dates: ['2030-03-09', '2030-03-10', '2030-03-11'], latest: [], totals: null,
    posts: [
      { id: '5', kind: 'REELS', date: '2030-02-01', posted_at: posted('2030-02-01', '13:00:00'), views: 1, likes: 1, comments: 1 },
      { id: '6', kind: 'REELS', date: '2030-03-09', posted_at: posted('2030-03-09', '03:59:00'), views: 3, likes: 0, comments: 0 },
      { id: '1', kind: 'REELS', date: '2030-03-09', posted_at: posted('2030-03-09', '20:00:00'), views: 100, likes: 5, comments: 1 },
      { id: '2', kind: 'FEED', date: '2030-03-10', posted_at: posted('2030-03-10', '20:00:00'), views: 50, likes: 2, comments: 0 },
      { id: '7', kind: 'REELS', date: '2030-03-11', posted_at: posted('2030-03-11', '00:30:00'), views: 40, likes: 2, comments: 0 },
      { id: '3', kind: 'REELS', date: '2030-03-11', posted_at: posted('2030-03-11', '04:00:00'), views: 7, likes: 1, comments: 0 },
      { id: '4', kind: 'REELS', date: '2030-03-11', posted_at: posted('2030-03-11', '13:00:00'), views: null, likes: null, comments: null },
    ],
  };
  const row = reelsFromMeta(ig.dates, ig);
  assert.equal(row.source, 'meta');
  assert.deepEqual(row.days, { '2030-03-09': 1, '2030-03-10': 1, '2030-03-11': 2 },
    'carousels and older reels are left out, and a reel posted before 4 AM counts for the day before');
  assert.deepEqual(row.posts['2030-03-10'].map((r) => r.views), [40], 'the 12:30 AM reel belongs to the night it went up');
  assert.deepEqual(row.posts['2030-03-11'].map((r) => r.views), [7, null], 'earliest first; 4 AM starts the new day');
  assert.equal(reelDay(posted('2030-03-09', '03:59:00')), '2030-03-08');
  assert.equal(reelDay(posted('2030-03-09', '23:42:00')), '2030-03-09');
  assert.equal(reelDay('not a time'), null);
  // Meta's list in any order gives the same row.
  assert.deepEqual(reelsFromMeta(ig.dates, { ...ig, posts: [...ig.posts].reverse() }).posts, row.posts);
  assert.equal(row.known_through, '2030-03-11');
  assert.equal(row.stale, false);
  const card = cardFrom(ig);
  assert.ok(!('posts' in card) && !('dates' in card), 'the card does not carry the per-day posts twice');
  assert.equal(card.connected, true);
  assert.deepEqual(cardFrom({ connected: false, posts: [] }), { connected: false });
});

test('card numbers: short counts and the change from the 14 days before', () => {
  assert.deepEqual([1234, 56789, 456789, 1234567, 999, -1500, null].map(shortCount), ['1.2K', '56.8K', '457K', '1.2M', '999', '−1.5K', '—']);
  assert.deepEqual([45678, 1234, 123456, 9949, 9950, 999, 1234567].map(cellCount), ['46K', '1.2K', '123K', '9.9K', '10K', '999', '1.2M']);
  assert.equal(versus(456789, 1234567), '↓ 63% · was 1.2M');
  assert.equal(versus(5, 4), '↑ 25% · was 4');
  assert.equal(versus(0, 0), 'Same as before');
  assert.equal(versus(10, null), null);
});
