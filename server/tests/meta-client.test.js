import test from 'node:test';
import assert from 'node:assert/strict';
import { readMeta } from '../apps/_meta.js';

const token = 'dummy-private-value';
const id = '12345678901234567'; // Deliberately exceeds Number.MAX_SAFE_INTEGER.
const profile = { id, username: 'Example.Test', followers_count: 200 };
const windows = [
  { since: 1700000000, until: 1700086399 },
  { since: 1699913600, until: 1699999999 },
  { since: 1700086400, until: 1700172799 },
];
const metric = value => ({ data: [{ name: 'views', period: 'day', total_value: { value } }] });
const linked = account => ({ data: [{ instagram_business_account: account }] });

// Synthetic Fetch responses only. Inspect captured requests after the client has returned
// so its sanitization of transport errors never masks an assertion.
function stub(...responses) {
  const calls = [];
  async function request(url, options) {
    calls.push({ url: new URL(url), ...options });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  }
  const run = options => readMeta({ token, username: '@example.test', ...options }, request);
  return { calls, run };
}

test('Facebook discovery matches the linked account and follows only cursors on the original host', async () => {
  const { run, calls } = stub(
    { data: [{}, { instagram_business_account: { ...profile, username: 'other' } }],
      paging: { next: 'https://example.invalid/?access_token=' + token, cursors: { after: 'next+cursor=' } } },
    linked(profile), metric(0), { data: [] }, metric(568),
  );
  assert.deepEqual(await run({ windows }), { accountId: id, followers: 200, views: [0, null, 568] });
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://graph.facebook.com');
    assert.equal(call.url.href.includes(token), false);
    assert.equal(call.url.searchParams.has('access_token'), false);
    assert.equal(call.headers.Authorization, 'Bearer ' + token);
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }
  assert.equal(calls[0].url.pathname, '/v27.0/me/accounts');
  assert.equal(calls[0].url.searchParams.get('fields'), 'instagram_business_account{id,username,followers_count}');
  assert.equal(calls[1].url.searchParams.get('after'), 'next+cursor=');
  windows.forEach(({ since, until }, i) => {
    const url = calls[i + 2].url;
    assert.equal(url.pathname, '/v27.0/' + id + '/insights');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      metric: 'views', period: 'day', metric_type: 'total_value', since: String(since), until: String(until),
    });
  });
});

test('a saved Facebook account ID is verified without listing Pages or mistaking other metrics for views', async () => {
  const { run, calls } = stub({ ...profile, followers_count: 0 },
    { data: [{ name: 'total_views', total_value: { value: 99 } }] }, metric(null), metric(20));
  assert.deepEqual(await run({ accountId: id, windows }), { accountId: id, followers: 0, views: [null, null, 20] });
  assert.equal(calls[0].url.pathname, '/v27.0/' + id);
  assert.equal(calls[0].url.searchParams.get('fields'), 'id,username,followers_count');
});

test('Instagram Login always verifies /me and uses the Instagram user_id for insights', async () => {
  for (const accountId of [undefined, id]) {
    const { run, calls } = stub({ ...profile, id: '98765', user_id: id }, metric(123));
    assert.deepEqual(await run({ login: 'instagram', accountId, windows: windows.slice(0, 1) }),
      { accountId: id, followers: 200, views: [123] });
    assert.deepEqual(calls.map(c => c.url.hostname), ['graph.instagram.com', 'graph.instagram.com']);
    assert.equal(calls[0].url.pathname, '/v27.0/me');
    assert.equal(calls[0].url.searchParams.get('fields'), 'user_id,username,followers_count');
    assert.equal(calls[1].url.pathname, '/v27.0/' + id + '/insights');
  }
});

test('account mismatch, invalid IDs, missing counts and unrelated Pages cannot trigger Insights', async () => {
  for (const [options, response] of [
    [{}, linked({ ...profile, username: 'other' })], [{}, linked({ ...profile, id: 'bad/id' })],
    [{ accountId: id }, { ...profile, id: '123' }], [{ accountId: id }, { ...profile, username: 'other' }],
    [{ login: 'instagram', accountId: id }, { ...profile, user_id: '42' }],
    [{ login: 'instagram' }, profile], ...[undefined, null, '10', -1, 1.5, 1e19].map(followers_count =>
      [{ accountId: id }, { ...profile, followers_count }]),
  ]) {
    const { run, calls } = stub(response);
    await assert.rejects(run({ ...options, windows }), { message: 'profile' });
    assert.equal(calls.length, 1);
  }
});

test('invalid local inputs and unbounded windows are rejected before any transport', async () => {
  const { run, calls } = stub();
  for (const options of [{ token: '' }, { token: 'test\nheader' }, { username: 'bad/id' }, { login: 'other' },
    { accountId: '../123' }, { accountId: Number(id) }, { windows: Array(91).fill(windows[0]) },
    { windows: [null] }, { windows: [{ since: 15, until: 1 }] }, { windows: [{ since: 1, until: 1.5 }] },
    { windows: [{ since: 1, until: 1700000000000 }] }]) {
    await assert.rejects(run(options), /^(Error: )?(profile|auth|limit|unavailable)$/);
  }
  assert.equal(calls.length, 0);
});

test('only safe error codes leave the client, including for failed later windows', async () => {
  for (const [status, code, message] of [
    [400, 190, 'auth'], [401, null, 'auth'], [403, null, 'permissions'], [400, 10, 'permissions'],
    [400, 200, 'permissions'], [400, 4, 'limit'], [400, 613, 'limit'], [400, 80002, 'limit'], [429, null, 'limit'],
    [500, 2, 'unavailable'], [200, 190, 'auth'],
  ]) {
    const { run, calls } = stub(linked(profile), metric(30), Response.json({ error: { code, message: token } }, { status }));
    await assert.rejects(run({ windows }), { message });
    assert.equal(calls.length, 3);
  }
  for (const response of [new Error('transport ' + token), new Response(token),
    new Response('x'.repeat(1024 * 1024 + 1)), { data: null }, metric(-1), metric('400')]) {
    const { run } = stub(linked(profile), response);
    await assert.rejects(run({ windows }), { message: 'unavailable' });
  }
});

test('Page discovery cannot follow token-bearing cursors or unbounded pagination', async () => {
  const page = after => ({ data: [], paging: { next: 'untrusted', cursors: { after } } });
  for (const pages of [[page(token)], [page('repeat'), page('repeat')], Array.from({ length: 5 }, (_, i) => page(String(i)))]) {
    const { run, calls } = stub(...pages);
    await assert.rejects(run(), { message: pages.length === 5 ? 'limit' : 'unavailable' });
    assert.equal(calls.length, pages.length);
    assert.ok(calls.every(call => !call.url.href.includes(token)));
  }
});
