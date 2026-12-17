import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpoint, monthlyProgress, trends } from '../../web/apps/dashboard/trends.js';
import { pace } from '../../web/apps/dashboard/pace.js';

const plan = { start: '2032-02-20', end: '2032-03-11', base: 1000, goal: 1200, perK: 10 };
const month = { key: '2032-02', meta: true, kind: 'total', autoViews: true, autoFollowers: true,
  viewsTarget: 10000, followsTarget: 1100 };
const today = '2032-02-22';
const noon = today + 'T12:00:00';
const prior = Array.from({ length: 19 }, (_, i) => ({
  day: '2032-02-' + String(i + 1).padStart(2, '0'), views: 100,
}));
const history = { meta: [{ day: plan.start, views: 800 }, { day: today, views: 2700, followers: 1020 }] };
const series = (rows = history, totals = []) => trends(month, plan, pace(plan, month), rows, today, totals);

test('complete February history shifts the baseline and target together, including leap day', () => {
  const [views] = series();
  const progress = monthlyProgress(views, today, noon, prior);
  assert.equal(progress.from, '2032-02-01');
  assert.equal(progress.through, '2032-02-29');
  assert.equal(progress.start, 1900);
  assert.equal(progress.target, 11900);
  assert.equal(progress.paceX, 19 / 29);
  assert.deepEqual(progress.values.map(p => p.value), [...prior.map((_, i) => (i + 1) * 100), 2700, 4600]);
  assert.equal(progress.values.at(-2).x, 20 / 29);
  assert.equal(progress.values.at(-1).x, 21.5 / 29);
  assert.equal(progress.pace.expected, 4400);
  assert.equal(progress.pace.delta, 200);
  assert.equal(checkpoint(progress, today), 4400);
  assert.equal(checkpoint(progress, plan.start), 2900);
  assert.deepEqual(views, series()[0]);
});

test('a gap before the plan keeps the original window and a stale timestamp uses end of day', () => {
  const [views] = series();
  const progress = monthlyProgress(views, today, '2032-02-21T06:00:00', prior.filter((_, i) => i !== 8));
  assert.equal(progress.from, plan.start);
  assert.equal(progress.start, 0);
  assert.equal(progress.target, 10000);
  assert.equal(progress.paceX, 0);
  assert.deepEqual(progress.values, views.values);
  assert.equal(progress.pace.expected, 3000);
  assert.equal(progress.pace.delta, -300);
});

test('delayed readings use the measured day and distinguish zero from missing data', () => {
  const [zero] = series({ meta: [{ day: plan.start, views: 0 }, { day: today, views: null }] });
  const progress = monthlyProgress(zero, today, noon);
  assert.equal(progress.values.at(-1).x, 1 / 10);
  assert.equal(progress.pace.expected, 1000);
  assert.equal(progress.pace.delta, -1000);
  assert.equal(monthlyProgress(series({})[0], today, noon).pace, null);
  assert.equal(monthlyProgress(series({})[0], today, noon, prior).pace, null);
  assert.equal(monthlyProgress({ ...zero, target: null }, today, null, prior).pace, null);
});

test('a midnight reading on the first plan day has zero elapsed days', () => {
  const [views] = series({ meta: [{ day: plan.start, views: 0 }] });
  const progress = monthlyProgress(views, plan.start, plan.start + 'T00:00:00');
  assert.equal(progress.values[0].x, 0);
  assert.equal(progress.pace.expected, 0);
  assert.equal(progress.pace.delta, 0);
});

test('monthly followers retain earlier February samples without changing the original history', () => {
  const totals = [{ day: '2032-01-31', followers: 970 }, { day: '2032-02-01', followers: 975 }];
  const [, followers] = series(history, totals);
  const progress = monthlyProgress(followers, today, noon, prior);
  assert.deepEqual(progress.values.map(p => p.value), [975, 1020]);
  assert.equal(progress.start, 1000);
  assert.equal(progress.target, 1100);
  assert.equal(progress.pace.expected, 1025);
  assert.equal(progress.pace.delta, -5);
  assert.deepEqual(followers, series(history, totals)[1]);
});

test('the final partial month reaches its target on the last included day', () => {
  const march = { ...month, key: '2032-03' };
  const rows = { meta: [{ day: '2032-03-10', views: 10000 }, { day: plan.end, views: 12000 }] };
  const [views] = trends(march, plan, pace(plan, march), rows, plan.end);
  const progress = monthlyProgress(views, plan.end, null);
  assert.equal(progress.through, '2032-03-10');
  assert.equal(progress.values.at(-1).x, 1);
  assert.equal(progress.pace.expected, 10000);
  assert.equal(progress.pace.delta, 0);
});
