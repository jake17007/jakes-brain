// Read-only Instagram account Insights. Use a Facebook User token with a linked Page or
// an Instagram User token. Only the selected login host ever receives the bearer token.
const VERSION = 'v27.0';
const MAX_BYTES = 1024 * 1024;
const count = value => Number.isSafeInteger(value) && value >= 0;

function graphError(status, code) {
  if (status === 429 || [4, 17, 32, 613, 80001, 80002].includes(code)) return 'limit';
  if (status === 401 || code === 190 || code === 102) return 'auth';
  if (status === 403 || code === 3 || code === 10 || (code >= 200 && code < 300)) return 'permissions';
  if (status === 404 || code === 803) return 'profile';
  return 'unavailable';
}

function account(value) {
  if (Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !/^[1-9]\d{0,29}$/.test(value)) throw new Error('profile');
  return value;
}

function client(host, token, fetchImpl) {
  const deadline = AbortSignal.timeout(75_000);
  return async (path, params) => {
    const url = new URL(`https://${host}/${VERSION}/${path}`);
    url.search = new URLSearchParams(params).toString();
    let response, data;
    try {
      response = await fetchImpl(url.href, {
        method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]),
      });
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error();
        chunks.push(chunk);
      }
      data = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } catch {
      // Network, HTTP and parsing errors can contain private profile data or credentials.
      throw new Error(graphError(response?.status));
    }
    if (!response.ok || data?.error) throw new Error(graphError(response.status, data?.error?.code));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('unavailable');
    return data;
  };
}

async function linkedAccount(get, matches, token) {
  const params = { fields: 'instagram_business_account{id,username,followers_count}', limit: '100' };
  for (let page = 0; page < 5; page++) {
    const { data, paging } = await get('me/accounts', params);
    if (!Array.isArray(data)) throw new Error('unavailable');
    const match = data.find(entry => matches(entry?.instagram_business_account));
    if (match) return match.instagram_business_account;
    // Meta's next URL can contain a token. Reconstruct the request using only the cursor.
    if (!paging?.next) throw new Error('profile');
    const cursor = paging.cursors?.after;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || cursor.includes(token) ||
        cursor === params.after) throw new Error('unavailable');
    params.after = cursor;
  }
  throw new Error('limit');
}

// Each window is a caller-supplied pair of Unix seconds. The account-level views metric
// returns one total per request. Preserve unavailable data separately from measured zero.
export async function readMeta({ token, username, accountId, windows = [], login = 'facebook' }, fetchImpl = globalThis.fetch) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new Error('auth');
  if (typeof username !== 'string' || !/^@?[a-zA-Z0-9._]{1,30}$/.test(username) ||
      !['facebook', 'instagram'].includes(login)) throw new Error('profile');
  if (!Array.isArray(windows)) throw new Error('unavailable');
  if (windows.length > 90) throw new Error('limit');
  for (const w of windows) {
    if (!count(w?.since) || !count(w?.until) || w.since >= w.until || w.until > 253402300799) {
      throw new Error('unavailable');
    }
  }

  const expected = accountId == null || accountId === '' ? null : account(accountId);
  const handle = username.replace(/^@/, '').toLowerCase();
  const matches = p => typeof p?.username === 'string' && p.username.toLowerCase() === handle;
  const direct = login === 'instagram';
  const get = client(direct ? 'graph.instagram.com' : 'graph.facebook.com', token, fetchImpl);
  let profile;
  if (direct) profile = await get('me', { fields: 'user_id,username,followers_count' });
  else if (expected) profile = await get(expected, { fields: 'id,username,followers_count' });
  else profile = await linkedAccount(get, matches, token);
  const id = account(direct ? profile.user_id : profile.id);
  if ((expected && expected !== id) || !matches(profile) || !count(profile.followers_count)) throw new Error('profile');

  const views = [];
  for (const { since, until } of windows) {
    const { data } = await get(`${id}/insights`, { metric: 'views', period: 'day', metric_type: 'total_value', since, until });
    if (!Array.isArray(data)) throw new Error('unavailable');
    const value = data.find(row => row?.name === 'views')?.total_value?.value;
    if (value != null && !count(value)) throw new Error('unavailable');
    views.push(value ?? null);
  }
  return { accountId: id, followers: profile.followers_count, views };
}
