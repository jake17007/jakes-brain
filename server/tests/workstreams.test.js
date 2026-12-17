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
