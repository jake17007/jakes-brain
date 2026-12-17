// One metered profile run and, only when necessary, one metered Reels run.
// Poll existing runs by ID. Never repeat a POST, even after a timeout.
const API = 'https://api.apify.com/v2';
const LIMIT = 12;
const MAX_BYTES = 4 * 1024 * 1024;
const isCount = n => Number.isSafeInteger(n) && n >= 0;
const matches = (value, username) => typeof value === 'string' && value.toLowerCase() === username;

function resourceId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('unavailable');
  return id;
}

// The dataset may include large captions and comments. Bound the decoded bytes as well as
// the number of rows. Provider error bodies, fetch exceptions and JSON errors stay private.
async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('unavailable');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

async function runActor(request, token, actor, input, cap, limit) {
  const signal = AbortSignal.timeout(75_000);
  async function call(path, body) {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await request(API + path, {
        method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
        signal, redirect: 'error',
      });
      if (response.ok) return await readJson(response);
    } catch {
      throw new Error('unavailable');
    }
    response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) throw new Error('auth');
    if (response.status === 402) throw new Error('budget');
    throw new Error('unavailable');
  }

  const params = `waitForFinish=30&timeout=60&maxTotalChargeUsd=${cap}`;
  let run = (await call(`/acts/${actor}/runs?${params}`, input))?.data;
  const id = resourceId(run?.id);
  for (let i = 0; i < 2 && ['READY', 'RUNNING'].includes(run?.status); i++) {
    run = (await call(`/actor-runs/${id}?waitForFinish=15`))?.data;
    if (run?.id !== id) throw new Error('unavailable');
  }
  if (run?.status !== 'SUCCEEDED') throw new Error('unavailable');
  const dataset = resourceId(run.defaultDatasetId);
  const rows = await call(`/datasets/${dataset}/items?format=json&limit=${limit}`);
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('unavailable');
  return rows;
}

function belongsTo(post, username) {
  if (matches(post.ownerUsername ?? post.owner?.username, username)) return true;
  return [post.coauthorProducers, post.coauthor_producers, post.coauthors].some(list =>
    Array.isArray(list) && list.some(user => matches(user?.username ?? user, username)));
}

function postedAt(value) {
  if (typeof value === 'number' && isCount(value)) {
    value = value < 1e11 ? value * 1000 : value;
  } else if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    return null;
  } else {
    // Date.parse normalizes impossible dates like February 30 into March.
    const day = value.slice(0, 10);
    const midnight = new Date(day + 'T00:00:00Z');
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return null;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date.toISOString() : null;
}

function snapshot(rows, username) {
  const reels = new Map();
  for (const post of rows) {
    if (!post || post.error || !belongsTo(post, username)) continue;
    const id = isCount(post.id) ? String(post.id) : typeof post.id === 'string' ? post.id : post.shortCode;
    const timestamp = postedAt(post.timestamp);
    // videoViewCount uses a different scale. Never use it for a missing videoPlayCount.
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) ||
        !timestamp || !isCount(post.videoPlayCount)) continue;
    reels.set(id, { id, postedAt: timestamp, plays: post.videoPlayCount });
  }
  return { reels: [...reels.values()], complete: reels.size > 0 && reels.size === rows.length };
}

// complete refers to the recent public sample, not coverage of every post or all account views.
export async function scrapeInstagram(token, username, request = fetch) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('auth');
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_.]{1,30}$/.test(username)) throw new Error('profile');
  username = username.toLowerCase();
  const [profile] = await runActor(request, token, 'apify~instagram-profile-scraper',
    { usernames: [username] }, '0.01', 1);
  if (!profile || profile.error || !matches(profile.username, username) || !isCount(profile.followersCount)) {
    throw new Error('profile');
  }
  const followers = profile.followersCount;
  const posts = Array.isArray(profile.latestPosts) ? profile.latestPosts.slice(0, LIMIT) : [];
  const recent = snapshot(posts, username);
  if (recent.complete && (posts.length === LIMIT || posts.length === profile.postsCount)) {
    return { followers, ...recent };
  }
  try {
    const rows = await runActor(request, token, 'apify~instagram-reel-scraper',
      { username: [username], resultsLimit: LIMIT, skipPinnedPosts: false }, '0.04', LIMIT);
    const result = snapshot(rows, username);
    if (result.reels.length) return { followers, ...result };
  } catch (err) {
    if (err.message === 'auth' || err.message === 'budget') throw err;
  }
  return { followers, reels: recent.reels, complete: false };
}
