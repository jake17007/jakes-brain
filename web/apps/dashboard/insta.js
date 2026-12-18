// The Dashboard's Instagram card: the account's last 14 days as Meta reports them — views, interactions,
// new followers and reels posted, each beside the 14 days before — then the newest posts with their numbers,
// and reach, profile visits and link taps underneath. Data: /api/dashboard → instagram, which is the
// Instagram module's database (server/apps/instagram.js); drawing this never calls Meta.
import { el, fmt } from '../../kit.js';

const num = (value) => Math.round(value).toLocaleString('en-US');
const known = (value) => typeof value === 'number' && Number.isFinite(value);

// 1234 -> "1.2K", 56789 -> "56.8K", 456789 -> "457K", 1234567 -> "1.2M"
export function shortCount(value) {
  if (!known(value)) return '—';
  const a = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  const trim = (x) => (x >= 100 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, ''));
  if (a >= 999_500) return `${sign}${trim(a / 1e6)}M`;
  if (a >= 1000) return `${sign}${trim(a / 1e3)}K`;
  return `${sign}${Math.round(a)}`;
}

// The same, short enough for a day's box: 45678 -> "46K", 1234 -> "1.2K".
export function cellCount(value) {
  if (!known(value)) return '';
  const a = Math.abs(value);
  if (a >= 999_500) return `${(a / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (a >= 9_950) return `${Math.round(a / 1e3)}K`;
  if (a >= 1000) return `${(a / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(a));
}

// On the monitor the card has a fixed height: the oldest of the latest posts give way until it all fits.
export function fitInstagram(box) {
  const posts = [...box.querySelectorAll('.db-insta-post')];
  const list = box.querySelector('.db-insta-posts');
  for (const post of posts) post.hidden = false;
  if (list) list.hidden = false;
  for (let i = posts.length - 1; i >= 0 && box.scrollHeight > box.clientHeight + 1; i--) posts[i].hidden = true;
  if (list && posts.length && posts.every((post) => post.hidden)) list.hidden = true;
}

// "↓ 63% · was 1.2M": the change from the 14 days before (left out when there is nothing to compare with).
export function versus(now, before) {
  if (!known(now) || !known(before)) return null;
  if (before === 0) return now === 0 ? 'Same as before' : `was 0`;
  const change = (now - before) / Math.abs(before);
  const pct = Math.round(Math.abs(change) * 100);
  const arrow = pct === 0 ? '→' : change > 0 ? '↑' : '↓';
  return `${arrow} ${pct === 0 && change !== 0 ? '<1' : pct}% · was ${shortCount(before)}`;
}

const head = (right) => el('div', { class: 'db-head' }, el('h3', { class: 'db-label', text: 'Instagram' }), right || null);
const note = (text) => el('p', { class: 'db-note', text });

function stat(name, value, sub, title) {
  return el('div', { class: 'db-insta-stat', title: title || null },
    el('div', { class: 'db-stat-name', text: name }),
    el('div', { class: 'db-insta-num', text: value }),
    sub ? el('div', { class: 'db-insta-sub', text: sub }) : null);
}

// "Today 9:05 AM", "Yesterday 6:40 PM", "Wed, Mar 4"
function when(iso, today) {
  const d = new Date(iso);
  const key = fmt.dayKey(d);
  if (key === today) return `Today ${fmt.time(d)}`;
  const y = new Date(`${today}T12:00:00`);
  y.setDate(y.getDate() - 1);
  if (key === fmt.dayKey(y)) return `Yesterday ${fmt.time(d)}`;
  return fmt.date(d, { weekday: 'short' });
}

function postRow(p, today) {
  const bits = [
    known(p.likes) ? `${num(p.likes)} likes` : null,
    known(p.comments) ? `${num(p.comments)} comments` : null,
    known(p.shares) ? `${num(p.shares)} shares` : null,
    known(p.saves) ? `${num(p.saves)} saves` : null,
  ].filter(Boolean);
  const kind = p.kind === 'REELS' ? '' : p.media_type === 'CAROUSEL_ALBUM' ? 'Carousel · ' : 'Post · ';
  const more = [
    known(p.reach) ? `${num(p.reach)} accounts reached` : null,
    known(p.avg_watch_s) ? `${p.avg_watch_s.toFixed(1)} s average watch` : null,
  ].filter(Boolean).join(', ');
  return el('div', { class: 'db-insta-post', title: [p.caption, more].filter(Boolean).join('\n\n') },
    el('div', { class: 'db-insta-post-top' },
      el('span', { class: 'db-insta-when', text: `${kind}${when(p.posted_at, today)}` }),
      el('span', { class: 'db-insta-caption', text: p.caption || '' }),
      el('span', { class: 'db-insta-views' }, el('b', { text: known(p.views) ? num(p.views) : '—' }), ' views')),
    bits.length ? el('div', { class: 'db-insta-post-nums', text: bits.join(' · ') }) : null);
}

export function renderInstagram(box, ig, { today }) {
  if (!ig || ig.unavailable) return box.replaceChildren(head(), note('Instagram is not available right now.'));
  if (!ig.connected) return box.replaceChildren(head(), note('Meta is not connected on this PC.'));
  const totals = ig.totals;
  if (!totals || !totals.current) {
    return box.replaceChildren(head(), note(ig.error || 'Waiting for the first numbers from Meta.'));
  }
  const c = totals.current;
  const p = totals.prior || {};
  const net = known(c.follows) && known(c.unfollows) ? c.follows - c.unfollows : null;
  const interactionsTitle = [
    known(c.likes) ? `${num(c.likes)} likes` : null, known(c.comments) ? `${num(c.comments)} comments` : null,
    known(c.shares) ? `${num(c.shares)} shares` : null, known(c.saves) ? `${num(c.saves)} saves` : null,
  ].filter(Boolean).join(', ');
  const followTitle = net === null ? 'Meta has not reported follows for these days yet'
    : `${num(c.follows)} follows, ${num(c.unfollows)} unfollows. Meta reports these about two days late.`;
  const stats = el('div', { class: 'db-insta-stats' },
    stat('Views', known(c.views) ? num(c.views) : '—', versus(c.views, p.views), known(c.reach) ? `${num(c.reach)} accounts reached` : null),
    stat('Interactions', known(c.interactions) ? num(c.interactions) : '—', versus(c.interactions, p.interactions), interactionsTitle),
    stat('New followers', net === null ? '—' : `${net >= 0 ? '+' : '−'}${num(Math.abs(net))}`,
      known(ig.followers) ? `${num(ig.followers)} total` : null, followTitle),
    stat('Reels posted', ig.posted ? String(ig.posted.reels) : '—',
      ig.posted ? `was ${ig.posted.reels_before}` : null, 'Reels posted in these 14 days, and in the 14 days before'));

  const posts = (ig.latest || []).length
    ? el('div', { class: 'db-insta-posts' },
      el('div', { class: 'db-insta-posts-head', text: 'Latest posts' }),
      ig.latest.map((post) => postRow(post, today)))
    : null;

  const extras = [
    known(c.reach) ? `Reached ${shortCount(c.reach)}` : null,
    known(c.profile_views) ? `${shortCount(c.profile_views)} profile visits` : null,
    known(c.link_taps) ? `${shortCount(c.link_taps)} link taps` : null,
  ].filter(Boolean);
  const problem = ig.error ? `${ig.error}${ig.refreshed_at ? ` · numbers from ${fmt.date(ig.refreshed_at, { time: true })}` : ''}`
    : ig.stale ? `No word from Meta since ${ig.checked_at ? fmt.date(ig.checked_at) : 'setup'}` : '';
  const foot = el('div', { class: `db-insta-foot${problem ? ' problem' : ''}`, text: problem || extras.join(' · ') });
  const span = `Last 14 days${ig.refreshed_at && !problem ? ` · ${fmt.time(ig.refreshed_at)}` : ''}`;

  box.replaceChildren(head(el('span', { class: 'db-insta-span', text: span, title: 'When Meta last sent these numbers' })), stats, posts, foot);
  fitInstagram(box);
}
