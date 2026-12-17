import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { createRouter } from '../router.js';
import work from '../apps/workstreams.js';

function fixture(t, { beforeHistory, seed, context } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const { id, sql } of work.migrations) {
    if (id === 'workstreams-4') beforeHistory?.(db);
    db.exec(sql);
  }
  seed?.(db);
  const router = createRouter({ log: { error() {} } });
  work.register(router, { db, ...context });
  return async function call(route, method = 'GET', body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.url = '/api/workstreams' + route;
    req.headers = { 'content-type': 'application/json' };
    const res = {
      writeHead(status) { this.status = status; this.headersSent = true; },
      end(payload) { this.body = JSON.parse(payload); this.writableEnded = true; },
    };
    assert.equal(await router.handle(req, res, new URL(req.url, 'http://localhost')), true);
    return res;
  };
}

test('progress rolls over independently from work and follower modes keep separate values', async t => {
  const call = fixture(t);
  const save = body => call('/month/2030-04', 'PUT', body);
  const get = async day => (await call('?today=' + day)).body;
  const draft = { viewsTarget: 50000, followsTarget: 500, proposed: true };
  assert.equal((await save(draft)).status, 200);
  assert.equal((await get('2030-04-03')).month.views, null);
  assert.equal((await save({ views: 0, follows: 3 })).body.month.proposed, true);
  const net = (await save({ kind: 'net', follows: -7 })).body.month;
  assert.equal(net.views, 0);
  assert.equal(net.followsTarget, null);
  assert.equal((await save({ kind: 'total' })).body.month.follows, null);
  const original = (await save({ kind: 'new', proposed: false })).body.month;
  assert.equal(original.follows, 3);
  assert.equal(original.followsTarget, 500);
  assert.equal(original.proposed, false);
  for (const bad of [{ follows: -1 }, { viewsTarget: 0 }, { views: 3.14 }, { kind: 'bad' }, { proposed: 1 }]) {
    assert.equal((await save(bad)).status, 400);
  }
  assert.deepEqual((await get('2030-04-30')).month, original);
  const may = (await get('2030-05-01')).month;
  assert.equal(may.views, null);
  assert.equal(may.followsTarget, null);
});

test('partial updates preserve item details and reject invalid data', async t => {
  const call = fixture(t);
  const fields = { lane: 'video', text: 'Review edit', date: '2030-04-16', note: 'First cut' };
  const result = await call('/items', 'POST', fields);
  assert.equal(result.status, 201);
  const route = '/items/' + result.body.item.id;
  for (const patch of [{ text: '  ' }, { status: 'unknown' }, { date: '2030-02-30' }, { lane: 'other' }]) {
    assert.equal((await call(route, 'PATCH', patch)).status, 400);
  }
  assert.equal((await call(route, 'PATCH', { status: 'done' })).status, 200);
  const [saved] = (await call('?today=2030-05-01')).body.items;
  assert.equal(saved.status, 'done');
  for (const [key, value] of Object.entries(fields)) assert.equal(saved[key], value);
  assert.equal((await call(route, 'PATCH', { status: 'open' })).body.item.status, 'open');
});

test('the optional follower plan persists across months and can be replaced or cleared independently', async t => {
  const call = fixture(t);
  const put = body => call('/plan', 'PUT', body);
  const read = async () => (await call('?today=2032-02-29')).body;
  await call('/items', 'POST', { lane: 'project', text: 'Build prototype' });
  await call('/month/2032-02', 'PUT', { kind: 'new', follows: 31, viewsTarget: 40000 });
  const before = await read();
  assert.equal(before.plan, null);
  const plan = { start: '2032-02-29', end: '2032-03-01', base: 0, goal: 80, perK: 1.25 };
  assert.deepEqual((await put(plan)).body, { plan });
  assert.deepEqual(await read(), { ...before, plan });
  const next = { ...plan, end: '2033-01-01', base: 80, goal: 240, perK: 0.75 };
  assert.deepEqual((await put(next)).body, { plan: next });
  await call('/month/2032-03', 'PUT', { kind: 'total', follows: 93 });
  assert.deepEqual((await call('?today=2032-03-01')).body.plan, next);
  assert.deepEqual((await put({ enabled: false })).body, { plan: null });
  assert.deepEqual(await read(), before);
  assert.equal((await put({ enabled: false })).status, 200);
});

test('invalid or incomplete plan writes leave the previously saved plan intact', async t => {
  const call = fixture(t);
  const plan = { start: '2030-04-01', end: '2031-04-01', base: 100, goal: 200, perK: 2.5 };
  assert.equal((await call('/plan', 'PUT', plan)).status, 200);
  for (const invalid of [
    { start: '' }, { start: '2030-02-29' }, { end: '2030-04-31' }, { end: plan.start },
    { start: '2032-01-01' }, { end: null }, { start: '2030-4-1' },
    { base: -1 }, { base: 1.2 }, { base: '0' }, { goal: 99 }, { goal: 100 },
    { goal: 101.1 }, { goal: Number.MAX_SAFE_INTEGER + 1 }, { perK: 0 }, { perK: -0.1 },
    { perK: '1' }, { perK: null }, { enabled: false }, { other: true },
  ]) assert.equal((await call('/plan', 'PUT', { ...plan, ...invalid })).status, 400);
  for (const name of Object.keys(plan)) {
    const incomplete = { ...plan };
    delete incomplete[name];
    assert.equal((await call('/plan', 'PUT', incomplete)).status, 400);
  }
  for (const bad of [{}, { enabled: 0 }, { enabled: true }]) {
    assert.equal((await call('/plan', 'PUT', bad)).status, 400);
  }
  assert.deepEqual((await call('')).body.plan, plan);
});

test('daily pace covers a partial first month, leap day and the final day without double counting', async () => {
  const { pace, withPace } = await import('../../web/apps/dashboard/pace.js');
  const plan = { start: '2028-01-16', end: '2029-01-16', base: 200, goal: 3860, perK: 10 };
  const jan = pace(plan, { key: '2028-01' });
  assert.equal(jan.days, 16);
  assert.equal(jan.followsTarget, 360);
  assert.equal(jan.viewsTarget, 16000);
  assert.equal(jan.averageFollows, 305);
  assert.equal(jan.averageViews, 30500);
  assert.equal(pace(plan, { key: '2028-02' }).days, 29);
  assert.equal(pace(plan, { key: '2029-01' }).followsTarget, plan.goal);
  assert.equal(pace(plan, { key: '2029-02' }), null);
  const custom = { key: '2028-02', updated_at: 'saved', viewsTarget: 100, proposed: false };
  assert.deepEqual(withPace(custom, plan), custom);
  assert.equal(withPace({ key: '2028-02' }, plan).kind, 'total');
});

test('history migration keeps local baseline readings only within the matching month', async t => {
  const call = fixture(t, { beforeHistory(db) {
    const updated = new Date('2030-04-30T23:50:00').toISOString();
    const month = db.prepare('INSERT INTO workstreams_months (key, views, kind, updated_at) VALUES (?, ?, ?, ?)');
    const counts = db.prepare('INSERT INTO workstreams_follows (key, kind, follows) VALUES (?, ?, ?)');
    month.run('2030-04', 0, 'total', updated);
    counts.run('2030-04', 'total', 540);
    counts.run('2030-04', 'new', null);
    month.run('2030-05', 700, 'net', updated);
    counts.run('2030-05', 'net', 4);
  } });
  const get = async day => (await call('?today=' + day)).body.history;
  assert.deepEqual(await get('2030-04-29'), { manual: [], apify: [] });
  assert.deepEqual((await get('2030-04-30')).manual, [{ day: '2030-04-30', views: 0, total: 540 }]);
  assert.deepEqual((await get('2030-05-31')).manual, []);
  assert.equal((await call('?today=2030-05-31')).body.month.follows, 4);
});

test('manual history records only supplied measurements and keeps the last value per day and kind', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-04-05T12:00:00') });
  const call = fixture(t);
  const save = async (body, key = '2030-04') => assert.equal((await call('/month/' + key, 'PUT', body)).status, 200);
  const read = async day => (await call('?today=' + day)).body.history.manual;
  await save({ viewsTarget: 200, followsTarget: 4, proposed: true });
  await save({ kind: 'net', proposed: false });
  assert.deepEqual(await read('2030-04-05'), []);
  await save({ follows: -2, views: 15 });
  await save({ views: 24 });
  await save({ kind: 'new', follows: 0 });
  await save({ kind: 'total', follows: 122 });
  const first = { day: '2030-04-05', views: 24, total: 122, net: -2, new: 0 };
  assert.deepEqual(await read('2030-04-05'), [first]);
  t.mock.timers.setTime(Date.parse('2030-04-07T10:00:00'));
  await save({ viewsTarget: 400, kind: 'net' });
  assert.deepEqual(await read('2030-04-07'), [first]);
  await save({ follows: -1 });
  await save({ views: 45 });
  await save({ follows: null });
  assert.deepEqual(await read('2030-04-06'), [first]);
  assert.deepEqual(await read('2030-04-07'), [first, { day: '2030-04-07', views: 45 }]);
  await save({ views: 900, kind: 'total', follows: 150 }, '2030-03');
  assert.deepEqual(await read('2030-03-31'), []);
  assert.deepEqual(await read('2030-04-07'), [first, { day: '2030-04-07', views: 45 }]);
});

test('Apify history uses latest daily totals and cumulative plays only on sampled days in the plan window', async t => {
  // No elapsed time, no credential, no real scheduler or network access.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const call = fixture(t, {
    context: { dataDir: '/dev/null', cfg: { tracker: { username: 'sample' } } },
    beforeHistory(db) {
      const insert = db.prepare('INSERT INTO workstreams_readings VALUES (?, ?, ?, ?, ?, ?)');
      const add = (day, time, count, plays, name = 'sample') =>
        insert.run(name, day + 'T' + time + ':00Z', day, count, plays, plays === null ? 0 : 1);
      add('2030-03-31', '22:00', 90, 600);
      add('2030-04-01', '12:00', 100, 40);
      add('2030-04-02', '18:00', 110, 7);
      add('2030-04-02', '12:00', 111, 20);
      add('2030-04-02', '23:00', 109, null);
      add('2030-04-03', '09:00', 111, null);
      add('2030-04-04', '13:00', 500, 900, 'other');
      add('2030-04-05', '13:00', 112, 0);
      add('2030-04-06', '13:00', 119, 10);
      add('2030-04-07', '13:00', 121, 15);
    },
  });
  const read = async day => (await call('?today=' + day)).body;
  assert.deepEqual((await read('2030-04-02')).history.apify, [
    { day: '2030-04-01', followers: 100, views: 40 },
    { day: '2030-04-02', followers: 109, views: 67 },
  ]);
  await call('/plan', 'PUT', { start: '2030-04-02', end: '2030-04-07', base: 100, goal: 200, perK: 2 });
  const result = await read('2030-04-07');
  assert.deepEqual(result.history.apify, [
    { day: '2030-04-01', followers: 100, views: null },
    { day: '2030-04-02', followers: 109, views: 27 },
    { day: '2030-04-03', followers: 111, views: null },
    { day: '2030-04-05', followers: 112, views: 27 },
    { day: '2030-04-06', followers: 119, views: 37 },
    { day: '2030-04-07', followers: 121, views: null },
  ]);
  assert.equal(result.instagram.views, 37);
  assert.deepEqual(result.history.manual, []);
  assert.deepEqual((await read('2030-05-01')).history.apify, []);
});

test('rolling Insights never inflate the calendar-month series or cross into an earlier day', async t => {
  const call = fixture(t);
  const read = async date => (await call('?today=' + date)).body;
  const save = body => call('/insights/2030-04-22', 'PUT', body);
  for (const bad of [{ views30: -3 }, { views30: 12, views14: 13 }, { views14: 2 }, { views30: null, views14: 1 }]) {
    assert.equal((await save(bad)).status, 400);
  }
  const data = { views14: 8000, views30: 12000 };
  assert.equal((await save(data)).status, 200);
  const latest = await read('2030-04-23');
  assert.deepEqual(latest.insights, { day: '2030-04-22', ...data });
  assert.equal(latest.month.views, null);
  assert.deepEqual(latest.history, { manual: [], apify: [] });
  assert.equal((await read('2030-04-21')).insights, null);
  assert.equal((await read('2030-05-22')).insights, null);
  await save({ views30: null });
  assert.equal((await read('2030-04-23')).insights, null);
});

test('follower totals span 30 calendar days plus today and rank each account’s readings by time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const call = fixture(t, {
    context: { dataDir: '/dev/null', cfg: { tracker: { username: '@Sample' } } },
    seed(db) {
      const imported = db.prepare('INSERT INTO workstreams_follower_history VALUES (?, ?, ?, ?)');
      const synced = db.prepare('INSERT INTO workstreams_readings VALUES (?, ?, ?, ?, NULL, 0)');
      const manual = db.prepare("INSERT INTO workstreams_manual VALUES (?, 'total', ?)");
      imported.run('sample', '2032-02-13', 98, '2032-02-13T12:00:00Z');
      imported.run('sample', '2032-02-14', 100, '2032-02-15T02:00:00Z');
      manual.run('2032-02-29', 101);
      synced.run('sample', '2032-02-29T12:00:00.000Z', '2032-02-29', 109);
      imported.run('sample', '2032-02-29', 106, '2032-02-29T20:00:00Z');
      imported.run('sample', '2032-03-01', 110, '2032-03-01T13:00:00Z');
      synced.run('sample', '2032-03-01T13:00:00.250Z', '2032-03-01', 112);
      synced.run('sample', '2032-03-01T10:00:00.000Z', '2032-03-01', 113);
      imported.run('other', '2032-03-01', 999, '2032-03-01T14:00:00Z');
      synced.run('other', '2032-03-03T11:00:00.000Z', '2032-03-03', 980);
      manual.run('2032-03-10', 115);
      imported.run('sample', '2032-03-15', 116, '2032-03-15T18:30:00Z');
      manual.run('2032-03-16', 118);
    },
  });
  const result = (await call('?today=2032-03-15')).body;
  assert.deepEqual(result.followers, [
    { day: '2032-02-14', followers: 100, source: 'import', taken: '2032-02-15T02:00:00Z' },
    { day: '2032-02-29', followers: 106, source: 'import', taken: '2032-02-29T20:00:00Z' },
    { day: '2032-03-01', followers: 112, source: 'apify', taken: '2032-03-01T13:00:00.250Z' },
    { day: '2032-03-10', followers: 115, source: 'manual', taken: null },
    { day: '2032-03-15', followers: 116, source: 'import', taken: '2032-03-15T18:30:00Z' },
  ]);
  assert.deepEqual(result.history.apify, [{ day: '2032-03-01', followers: 112, views: null }]);
  assert.equal(result.instagram.followers, 112);
  assert.equal(result.month.follows, null);
});

test('without an Instagram account only manual absolute totals are available', async t => {
  const call = fixture(t, { seed(db) {
    db.exec(`
      INSERT INTO workstreams_follower_history VALUES ('sample', '2030-12-31', 41, '2030-12-31T13:00:00Z');
      INSERT INTO workstreams_readings VALUES ('sample', '2031-01-01T12:00:00Z', '2031-01-01', 42, 0, 1);
      INSERT INTO workstreams_manual VALUES ('2030-12-31', 'total', 0), ('2031-01-01', 'net', -1),
        ('2031-01-02', 'views', 200), ('2031-01-02', 'new', 5);`);
  } });
  assert.deepEqual((await call('?today=2031-01-02')).body.followers, [
    { day: '2030-12-31', followers: 0, source: 'manual', taken: null },
  ]);
  assert.deepEqual((await call('?today=2031-01-31')).body.followers, []);
});
