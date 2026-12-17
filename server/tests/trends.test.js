import test from 'node:test';
import assert from 'node:assert/strict';
import { trends } from '../../web/apps/dashboard/trends.js';
import { pace } from '../../web/apps/dashboard/pace.js';

const plan = { start: '2032-02-20', end: '2032-03-11', base: 1000, goal: 1200, perK: 10 };
const month = { key: '2032-02', kind: 'total', followsTarget: 1100, viewsTarget: 10000 };
const history = {
  manual: [{ day: '2032-02-18', total: 991 }, { day: plan.start, total: 1000, views: 0 },
    { day: '2032-02-21', total: 1019, views: 1200, net: -4 }],
  apify: [{ day: '2032-02-21', followers: 1021, views: 45 },
    { day: '2032-02-22', followers: 1024, views: null }, { day: '2032-02-23', followers: 1026, views: 50 }],
};

test('a partial month includes the manual baseline and uses public data only for observed plays', () => {
  const active = { ...month, autoViews: true, autoFollowers: true };
  const [views, followers] = trends(active, plan, pace(plan, month), history, '2032-02-22');
  assert.deepEqual(views.values, [{ date: '2032-02-21', value: 45, x: .2 }]);
  assert.equal(followers.from, plan.start);
  assert.equal(followers.through, '2032-02-29');
  assert.equal(followers.start, 1000);
  assert.deepEqual(followers.values.map(p => p.value), [1000, 1021, 1024]);
  const march = { ...month, key: '2032-03' };
  assert.equal(trends(march, plan, pace(plan, march), history, '2032-03-08')[1].start, 1100);
});

test('a recorded zero survives, follower modes stay separate, missing data stays missing', () => {
  const [views, net] = trends({ ...month, kind: 'net' }, null, null, history, '2032-02-29');
  assert.deepEqual(views.values.map(p => p.value), [0, 1200]);
  assert.deepEqual(net.values.map(p => p.value), [-4]);
  const empty = trends(month, null, null, {}, '2032-02-29');
  assert.deepEqual(empty[1].values, []);
  assert.equal(empty[1].start, null);
});
