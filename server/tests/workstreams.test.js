import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { createRouter } from '../router.js';
import work from '../apps/workstreams.js';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const { sql } of work.migrations) db.exec(sql);
  const router = createRouter({ log: { error() {} } });
  work.register(router, { db });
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
