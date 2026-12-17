import test from 'node:test';
import assert from 'node:assert/strict';
import { scrapeInstagram } from '../apps/_apify.js';

const username = 'sample.account';
const token = 'fake-client-value';
const profile = { username: 'Sample.Account', followersCount: 1234 };
const postedAt = '2025-02-12T03:45:01.000Z';
const reel = (id, plays = 20) => ({
  id, ownerUsername: username, timestamp: postedAt, videoPlayCount: plays, videoViewCount: 2,
});
const success = { data: { status: 'SUCCEEDED', id: 'runID', defaultDatasetId: 'datasetID' } };
const pending = { data: { status: 'RUNNING', id: 'runID' } };

// Every request goes to this in-memory transport. Capture calls for assertions outside the
// client's error handling, which intentionally suppresses transport and parsing details.
function stub(...responses) {
  const calls = [];
  async function request(url, options) {
    calls.push({ url: new URL(url), ...options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (next instanceof Response) return next;
    if (typeof next === 'number') return new Response('provider detail', { status: next });
    return Response.json(next);
  }
  return { calls, run: () => scrapeInstagram(token, username, request) };
}

test('a complete profile sample includes pinned Reels and avoids a second purchase', async () => {
  const latestPosts = Array.from({ length: 12 }, (_, i) => reel(String(i + 1), i));
  latestPosts[0].isPinned = true;
  const { run, calls } = stub(pending, success, [{ ...profile, latestPosts }]);
  const result = await run();
  assert.equal(result.followers, 1234);
  assert.equal(result.complete, true);
  assert.equal(result.reels.length, 12);
  assert.deepEqual(result.reels[0], { id: '1', postedAt, plays: 0 });
  assert.equal(calls.length, 3);
  const [start, poll, read] = calls;
  assert.equal(start.url.pathname, '/v2/acts/apify~instagram-profile-scraper/runs');
  assert.equal(start.url.searchParams.get('maxTotalChargeUsd'), '0.01');
  assert.equal(start.url.searchParams.get('timeout'), '60');
  assert.equal(start.method, 'POST');
  assert.deepEqual(JSON.parse(start.body), { usernames: [username] });
  assert.equal(poll.url.pathname, '/v2/actor-runs/runID');
  assert.equal(poll.method, 'GET');
  assert.equal(read.url.pathname, '/v2/datasets/datasetID/items');
  assert.equal(read.url.searchParams.get('limit'), '1');
  for (const call of calls) {
    assert.equal(call.url.origin, 'https://api.apify.com');
    assert.equal(call.url.href.includes(token), false);
    assert.equal(call.url.href.includes(username), false);
    assert.equal(call.headers.Authorization, 'Bearer ' + token);
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('a short profile sample triggers one capped Reels request and counts collaborations', async () => {
  const posts = [
    { ...reel(1, 9), isPinned: true, timestamp: Date.parse(postedAt) / 1000 },
    { ...reel('two'), ownerUsername: 'creator', coauthorProducers: [{ username: 'Sample.Account' }] },
    { ...reel(undefined), shortCode: 'sample_3', ownerUsername: 'person', coauthors: [username] },
  ];
  const { run, calls } = stub(success, [{ ...profile, latestPosts: [posts[0]] }], success, posts);
  const result = await run();
  assert.deepEqual(result, { followers: 1234, complete: true, reels: [
    { id: '1', postedAt, plays: 9 }, { id: 'two', postedAt, plays: 20 }, { id: 'sample_3', postedAt, plays: 20 },
  ] });
  assert.equal(calls.length, 4);
  assert.equal(calls[2].url.pathname, '/v2/acts/apify~instagram-reel-scraper/runs');
  assert.equal(calls[2].url.searchParams.get('maxTotalChargeUsd'), '0.04');
  assert.deepEqual(JSON.parse(calls[2].body), { username: [username], resultsLimit: 12, skipPinnedPosts: false });
  assert.equal(calls[3].url.searchParams.get('limit'), '12');
});

test('exact numeric follower counts and a matching handle are required', async () => {
  for (const invalid of [[], [{ ...profile, username: 'another' }], [{ ...profile, error: 'private' }],
    [{ username, followersCountNumber: 4321 }], ...['12', null, -1, 1.5, 1e20].map(followersCount => [{ username, followersCount }])]) {
    const { run, calls } = stub(success, invalid);
    await assert.rejects(run, { message: 'profile' });
    assert.equal(calls.length, 2);
  }
});

test('partial results never use legacy views, missing plays, invalid dates, duplicates or other owners', async () => {
  const posts = [reel('first'), reel('first'), reel('other', null), reel('negative', -3),
    { ...reel('wrong'), ownerUsername: 'another' }, { ...reel('bad'), timestamp: 'unknown' },
    { ...reel('invalid'), timestamp: '2025-02-30T12:00:00Z' }, { ...reel('zero'), timestamp: 0 },
    { ...reel('hidden'), videoPlayCount: undefined }, { error: 'missing' }];
  const { run } = stub(success, [{ ...profile, latestPosts: posts, postsCount: posts.length }], success, posts);
  assert.deepEqual(await run(), { followers: 1234, reels: [{ id: 'first', postedAt, plays: 20 }], complete: false });
});

test('an unavailable Reel sample keeps valid profile data without inventing counts', async () => {
  for (const responses of [[500], [success, []], [new Error('transport detail')], [pending, pending, pending]]) {
    const { run, calls } = stub(success, [profile], ...responses);
    assert.deepEqual(await run(), { followers: 1234, reels: [], complete: false });
    assert.equal(calls.filter(c => c.method === 'POST').length, 2);
  }
});

test('authentication and budget errors stop immediately at either actor', async () => {
  for (const [status, message] of [[401, 'auth'], [403, 'auth'], [402, 'budget']]) {
    for (const previous of [[], [pending], [success], [success, [profile]], [success, [profile], success]]) {
      const { run, calls } = stub(...previous, status);
      await assert.rejects(run, { message });
      assert.equal(calls.length, previous.length + 1);
    }
  }
});

test('polls and response sizes are bounded and failures suppress provider details', async () => {
  for (const responses of [
    [pending, pending, pending], [new Error('private detail ' + token)], [new Response('malformed JSON')],
    [new Response('x'.repeat(4 * 1024 * 1024 + 1))], [429], [{ data: { id: 'runID', status: 'FAILED' } }],
    [{ data: { ...success.data, defaultDatasetId: '../bad' } }], [{ data: { ...pending.data, id: 'bad?x=1' } }],
  ]) {
    const { run, calls } = stub(...responses);
    await assert.rejects(run, { message: 'unavailable' });
    assert.equal(calls.length, responses.length);
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  }
});
