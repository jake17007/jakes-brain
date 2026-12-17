import test from 'node:test';
import assert from 'node:assert/strict';
import { displayMonth } from '../../web/apps/dashboard/work.js';
import { pace } from '../../web/apps/dashboard/pace.js';
import { trends } from '../../web/apps/dashboard/trends.js';

const plan = { start: '2032-02-20', end: '2032-03-11', base: 1000, goal: 1200, perK: 10 };
const month = { key: '2032-02', kind: 'total', views: 99, follows: 1000 };
const history = {
  manual: [{ day: '2032-02-20', views: 99, total: 1000, net: -1 }],
  apify: [{ day: '2032-02-21', views: 77, followers: 1001 }],
  meta: [{ day: '2032-02-19', views: 700 }, { day: '2032-02-20', views: 0 },
    { day: '2032-02-21', views: 120 }, { day: '2032-02-22', followers: 1002 }],
};
const instagram = { provider: 'meta', state: 'ready', views: 120, followers: 1002, lastSuccess: '2032-02-22T10:00:00Z' };

test('Meta uses account views within the plan and preserves newer follower imports', () => {
  const daily = [{ day: '2032-02-21', source: 'apify', followers: 1001 },
    { day: '2032-02-22', source: 'import', followers: 1007, taken: '2032-02-22T11:00:00Z' }];
  const shown = displayMonth({ plan, month, instagram, followers: daily });
  assert.equal(shown.views, 120);
  assert.equal(shown.follows, 1007);
  const [views, followers] = trends(shown, plan, pace(plan, month), history, '2032-02-22', daily);
  assert.deepEqual(views.values.map(p => p.value), [0, 120]);
  assert.deepEqual(followers.values.map(p => p.value), [1000, 1001, 1007]);
  assert.equal(views.values.at(-1).date, '2032-02-21');
});

test('missing Meta views stay unknown even with saved manual, rolling and public readings', () => {
  const shown = displayMonth({ month, instagram: { ...instagram, state: 'stale', views: null },
    insights: { views14: 1200, views30: 2300 } });
  assert.equal(shown.views, null);
  assert.deepEqual(trends(shown, null, null, { ...history, meta: [] }, '2032-02-22')[0].values, []);
  assert.equal(displayMonth({ month, instagram: { ...instagram, views: 0 } }).views, 0);
});

test('Meta leaves manually selected net growth separate from follower totals', () => {
  const net = { ...month, updated_at: '2032-02-20T12:00:00Z', kind: 'net', follows: -1 };
  const shown = displayMonth({ month: net, instagram, plan });
  assert.equal(shown.follows, -1);
  const growth = trends(shown, plan, pace(plan, net), history, '2032-02-22')[1];
  assert.deepEqual(growth.values.map(p => p.value), [-1]);
  assert.equal(growth.meta, false);
});

test('legacy sync continues to show public plays without adding Meta readings', () => {
  const sync = { state: 'ready', views: 77, viewsUpdated: '2032-02-21T12:00:00Z', followers: null };
  const shown = displayMonth({ month, instagram: sync });
  assert.equal(shown.views, 77);
  assert.equal(shown.apifyActive, true);
  assert.deepEqual(trends(shown, null, null, history, '2032-02-22')[0].values.map(p => p.value), [77]);
});

test('daily views use calendar spacing, exclude future dates and omit incomplete rolling totals', async () => {
  const { dailyViews } = await import('../../web/apps/dashboard/trends.js');
  const points = Array.from({ length: 31 }, (_, i) => ({ day: '2032-03-' + String(i + 1).padStart(2, '0'), views: i }));
  const month = dailyViews(points, '2032-03-30');
  assert.equal(month.views30, 435);
  assert.equal(month.views14, 315);
  assert.equal(month.values.length, 30);
  assert.equal(month.values[0].x, 0);
  assert.equal(month.values.at(-1).x, 1);
  points.splice(20, 1);
  const gap = dailyViews(points, '2032-03-30');
  assert.equal(gap.views14, null);
  assert.equal(gap.views30, null);
  assert.equal(gap.values[20].x, 21 / 29);
});
