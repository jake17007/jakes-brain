// The monitor rotates to this page after the three chart ranges. All work data stays on the PC.
import { api, el, fmt, haptic, icon, toast } from '../../kit.js';
import { editor } from './work-edit.js';
import { pace, withPace } from './pace.js';
import { trends, chart, changeOnDay, checkpoint, dailyViews } from './trends.js';

const LABEL = { new: 'New follows', net: 'Net follower growth', total: 'Total followers' };
const STATE = { active: 'In progress', waiting: 'Waiting', later: 'Later' };
const num = n => n.toLocaleString('en-US');
const signed = n => (n > 0 ? '+' : '') + num(n);
const dateLabel = date => new Date(date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const tag = (name, cls, ...children) => el(name, { class: 'ws-' + cls }, ...children);
const div = (cls, ...children) => tag('div', cls, ...children);
function button(cls, label, action, ...children) {
  return el('button', { class: 'ws-' + cls, 'aria-label': label, type: 'button', 'on:click': action }, ...children);
}
const add = (label, action) => button('add', label, action, icon('plus', { size: 23 }));
const heading = (name, ...actions) => div('head', tag('h2', 'name', name), ...actions);

function metric(name, series, value, daysLeft, proposed, color, expand, monthDays, overall = null, cutoff = null) {
  const goal = series.target;
  const known = value !== null;
  const ratio = known && (overall || goal) ? value / (overall || goal) : null;
  const percent = ratio > 0 && ratio < .01 ? '<1%' : num(Math.floor(ratio * 100)) + '%';
  let hint = 'Add a monthly target';
  if (!known && series.meta) hint = 'Waiting for the first Meta reading';
  else if (!known && goal) hint = monthDays
    ? num(Math.ceil(goal / monthDays)) + ' per day · No reading yet'
    : 'Enter your current follower count';
  else if (known && goal) {
    const left = goal - value;
    hint = left <= 0 ? 'Target reached' : num(left) + ' left · ' + num(Math.ceil(left / daysLeft)) + ' per day';
  }
  const card = button('metric', 'View ' + name + ' chart', () => expand(series, name, color),
    div('metric-line', tag('span', 'metric-name', name),
      series.reference && !series.meta && !known && tag('span', 'percent', num(series.reference.views30) + ' · 30d to ' + dateLabel(series.reference.day)),
      ratio !== null && tag('span', 'percent', percent + (overall ? ' of ' + num(overall) : ''))),
    div('reading', div('amount', known ? num(value) : goal && !series.meta ? num(goal) : '—'),
      div('target', goal ? (proposed ? 'Proposed ' : '') + (cutoff ? dateLabel(cutoff) + ' target' : (proposed ? 'target' : 'Target')) +
        (known || series.meta ? '  ' + num(goal) : '') : 'No target yet')),
    chart(series.daysView || series, series.daysView ? 'Daily views' : name),
    div('metric-hint', hint));
  card.style.setProperty('--metric', 'var(--s' + color + ')');
  return card;
}

function syncFooter(sync, setup) {
  const meta = sync.provider === 'meta';
  const renewal = sync.renewBy && Date.parse(sync.renewBy) - Date.now() <= 14 * 86400000;
  const renew = renewal && (Date.parse(sync.renewBy) <= Date.now() ? 'Review Meta access'
    : 'Renew Meta by ' + dateLabel(fmt.dayKey(new Date(sync.renewBy))));
  const message = meta ? {
    unconfigured: 'Meta · Setup pending', paused: 'Meta · Paused', syncing: 'Meta · Updating…',
    stale: sync.error || 'Meta · Out of date', error: sync.error || 'Meta · Sync failed', ready: renew || 'Meta · Every 6h',
  }[sync.state] : {
    unconfigured: sync.canConfigure ? 'Connect Apify' : 'Set up Apify on the PC',
    paused: 'Apify paused', syncing: 'Checking Instagram…', error: sync.error || 'Sync failed',
    stale: sync.error || 'Last sync is out of date', ready: 'Apify · every 6h',
  }[sync.state];
  const status = !meta && sync.canConfigure
    ? button('sync', 'Apify settings', setup, message, icon('chevron-right', { size: 14 }))
    : tag('span', 'sync-text', message);
  const refreshed = sync.lastSuccess && new Date(sync.lastSuccess);
  const stamp = refreshed && (fmt.dayKey(refreshed) === fmt.dayKey() ? fmt.time(refreshed) : dateLabel(fmt.dayKey(refreshed)));
  return div('foot ws-sync-row', status, stamp && tag('small', 'updated', 'Last ' + stamp));
}

function instagram(month, today, edit, plan, run, sync, setup, data, expand) {
  const [views, followers] = trends(month, plan, run, data.history, today, data.followers);
  views.reference = data.insights;
  if (month.meta && data.history?.dailyViews?.length) views.daysView = dailyViews(data.history.dailyViews, today);
  const lastDay = views.values.at(-1)?.date;
  const viewsLabel = month.meta ? (lastDay && lastDay < today ? 'Views through ' + dateLabel(lastDay) : 'Account views')
    : month.autoViews ? 'Reel plays since ' + dateLabel(sync.since) : 'Views';
  const dt = new Date(today + 'T12:00:00');
  const monthDays = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  const daysLeft = run ? Math.max(1, Math.min(run.days, run.cutoff - Date.parse(today + 'T00:00:00Z') / 86400000))
    : monthDays - dt.getDate() + 1;
  const period = run ? dateLabel(run.from) + ' – ' + dateLabel(run.through) : dt.toLocaleString('en-US', { month: 'long' });
  const rate = month.kind === 'new' && month.views > 0 && month.follows !== null
    ? (1000 * month.follows / month.views).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' follows per 1K views' : '';
  return tag('section', 'panel ws-growth',
    heading('Instagram', button('edit', 'Edit Instagram numbers', edit, icon('edit', { size: 20 }), 'Update')),
    div('meta', (run ? 'Plan · ' : '') + period + ' · ' + daysLeft + (daysLeft === 1 ? ' day left' : ' days left')),
    metric(viewsLabel, views, month.views, daysLeft, month.proposed, 3, expand, run?.days || monthDays),
    metric(LABEL[month.kind], followers, month.follows, daysLeft, month.proposed, 4, expand, month.kind === 'total' ? null : monthDays, month.kind === 'total' ? plan?.goal : null, run?.through),
    sync ? syncFooter(sync, setup) : div('foot', rate || (month.views === null ? 'Add views from Instagram Insights' : month.follows === null ? 'Add your follower count' : 'Manual update'),
      month.updated_at && (month.views !== null || month.follows !== null) && tag('small', 'updated', 'Edited ' + dateLabel(fmt.dayKey(new Date(month.updated_at))))));
}

export function displayMonth(data, run = pace(data.plan, data.month)) {
  const month = { ...withPace(data.month, data.plan), from: run?.from };
  const sync = data.instagram;
  const latest = data.followers?.at(-1);
  const current = latest?.day.startsWith(month.key);
  if (sync?.provider === 'meta') {
    // A missing account total is unknown. Never substitute manual or public Reel counts.
    month.meta = true;
    month.autoViews = true;
    month.views = sync.views ?? null;
    if (month.kind === 'total' || !month.updated_at) {
      month.kind = 'total';
      month.autoFollowers = true;
      // The server resolves same-day readings by timestamp, including newer imports.
      month.follows = current ? latest.followers : sync.followers ?? month.follows;
    }
    return month;
  }
  // A paused connection displays its last readings until a newer manual update.
  if (sync) {
    const use = updated => updated && (sync.state !== 'paused' || !month.updated_at || updated > month.updated_at);
    if (sync.views !== null && use(sync.viewsUpdated)) {
      month.views = sync.views;
      month.autoViews = true;
    }
    if (sync.followers !== null && use(sync.lastSuccess) && (month.kind === 'total' || !month.updated_at)) {
      month.follows = sync.followers;
      month.kind = 'total';
      month.autoFollowers = true;
    }
    month.apifyActive = sync.state !== 'paused' && sync.state !== 'unconfigured';
  }
  if (month.kind === 'total' && current && latest.source === 'import'
      && (!month.updated_at || latest.taken > month.updated_at)) {
    month.follows = latest.followers;
  }
  return month;
}

function planCard(plan, run, edit) {
  const deadline = new Date(plan.end + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const views = run && new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(run.averageViews);
  return button('plan', 'Edit follower plan', edit,
    div('plan-head', 'Follower plan', icon('edit', { size: 17 })),
    div('plan-goal', num(plan.goal) + ' by ' + deadline),
    div('note', run ? views + ' views · +' + num(run.averageFollows) + ' followers per month' : 'Outside this month · Edit dates'));
}

export function workstreams(root, board, interact) {
  let data, seen, disposed = false, revision = 0, day, loading = false;
  const pending = new Set();
  const edit = editor(root, () => refresh(true), interact);
  const history = el('dialog', { class: 'ws-history', 'aria-label': 'Completed work' });
  const detail = el('dialog', { class: 'ws-history ws-detail' });
  root.append(history, detail);
  for (const modal of [history, detail]) {
    modal.addEventListener('keydown', e => { if (e.key === 'Escape') e.stopPropagation(); });
    modal.addEventListener('close', () => { if (!disposed) interact(); });
  }

  function expand(progress, name, color, daily = Boolean(progress.daysView)) {
    const series = daily ? progress.daysView : progress;
    const { values, start, target, actual, reference, total } = series;
    const totals = daily && [
      series.views14 != null && num(series.views14) + ' in 14 days',
      series.views30 != null && num(series.views30) + ' in 30 days',
    ].filter(Boolean).join(' · ');
    detail.setAttribute('aria-label', name + ' chart');
    detail.style.setProperty('--metric', 'var(--s' + color + ')');
    const hasPlan = start != null && target != null;
    const showChange = total && values.length > 1;
    const rows = values.map((p, i) => {
      const pace = checkpoint(series, p.date);
      const change = changeOnDay(values, i);
      return div('day', dateLabel(p.date), tag('strong', 'value', num(p.value)),
        showChange && tag('span', 'delta', change === null ? '—' : signed(change)),
        hasPlan && tag('span', 'expected', pace === null ? '—' : num(pace)));
    }).reverse();
    const range = showChange && dateLabel(values[0].date) + ' – ' + dateLabel(values.at(-1).date) +
      ' · ' + signed(values.at(-1).value - values[0].value) + ' followers';
    const toggle = progress.daysView && button('edit', daily ? 'Show goal progress' : 'Show daily views',
      () => expand(progress, name, color, !daily), daily ? 'Goal progress' : 'Daily views');
    detail.replaceChildren(heading(daily ? 'Daily views' : name, toggle, button('edit', 'Close chart', () => detail.close(), 'Close')),
      div('note', range || (daily ? 'Meta Insights · Today is partial. Views can take up to 48 hours to appear.'
        : series.meta && !total ? 'Cumulative account views from Meta Insights. Views can take up to 48 hours to appear.'
        : actual && color === 3 ? 'Estimated increases in public plays across up to 12 recent Reels. Instagram Insights covers more activity.'
        : 'One reading per day. Missing days have no marker.')),
      chart(series, daily ? 'Daily views' : name),
      totals ? div('reference', totals)
      : reference ? div('reference', (series.meta ? 'Saved Insights · ' : 'Instagram only · ') + dateLabel(reference.day),
        div('note', (reference.views14 != null ? num(reference.views14) + ' in 14 days · ' : '') +
          num(reference.views30) + ' in 30 days')) : '',
      div('day ws-columns', 'Date', tag('span', 'col', 'Actual'), showChange && tag('span', 'col', 'Change'),
        hasPlan && tag('span', 'col', showChange ? 'Target' : 'Target pace')),
      div('list', rows.length ? rows : div('empty', series.meta
        ? 'Waiting for the first Meta reading.' : 'No readings yet. Use Update to enter your first count.')));
    if (!detail.open) detail.showModal();
    else toggle.focus();
  }

  async function refresh(force = false) {
    if (disposed || (!force && (document.hidden || loading || edit.busy()))) return;
    loading = true;
    const seq = ++revision;
    const today = fmt.dayKey();
    if (!data) board.replaceChildren(div('loading', 'Loading work…'));
    try {
      const response = await api('/api/workstreams?today=' + today);
      if (disposed || revision !== seq) return;
      const signature = today + JSON.stringify(response);
      if (signature === seen) return;
      data = response;
      day = today;
      seen = signature;
      render();
    } catch (err) {
      if (disposed || revision !== seq) return;
      if (!data) board.replaceChildren(button('retry', 'Reload work', () => refresh(true), 'Work unavailable · Retry'));
      else {
        seen = null;
        if (!board.querySelector('.ws-stale')) board.prepend(div('stale', 'Offline · Showing the last saved update'));
      }
    } finally { if (revision === seq) loading = false; }
  }

  async function toggle(item) {
    if (pending.has(item.id)) return;
    pending.add(item.id);
    try {
      const status = item.status === 'done' ? 'open' : 'done';
      const patch = { status };
      if (item.lane === 'video' && status === 'done' && item.date !== day) patch.date = day;
      await api('/api/workstreams/items/' + item.id, { method: 'PATCH', body: patch });
      if (disposed) return;
      haptic('light');
      await refresh(true);
    } catch (err) { if (!disposed) toast(err.message, { kind: 'error' }); }
    finally { pending.delete(item.id); }
  }

  function row(item) {
    const done = item.status === 'done';
    const label = done ? 'Reopen ' : 'Complete ';
    const stamp = item.date && item.date !== day ? dateLabel(item.date) : '';
    const state = [STATE[item.status], stamp].filter(Boolean).join(' · ');
    const line = div('item',
      button('check', label + item.text, () => toggle(item), tag('span', 'circle', done && icon('check', { size: 15, strokeWidth: 3 }))),
      button('item-text', 'Edit ' + item.text, () => {
        if (history.open) history.close();
        edit.openItem(item);
      }, div('line', item.text),
      (state || item.note) && div('note', state && tag('strong', 'state', state), state && item.note && ' · ', item.note)));
    line.dataset.status = item.status;
    line.dataset.item = item.id;
    return line;
  }

  function render() {
    const { items, plan, instagram: sync } = data;
    const run = pace(plan, data.month);
    const month = displayMonth(data, run);
    const complete = items.filter(i => i.status === 'done').reverse().sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const open = items.filter(i => i.status !== 'done');
    const projects = open.filter(i => i.lane === 'project');
    const videos = items.filter(i => i.lane === 'video' && i.date === day);
    const finished = videos.filter(i => i.status === 'done').length;
    const other = open.filter(i => i.lane === 'admin' || (i.lane === 'video' && i.date !== day));
    const order = { active: 0, open: 1, waiting: 2, later: 3 };
    const brands = open.filter(i => i.lane === 'brand').sort((a, b) => order[a.status] - order[b.status]);
    const list = (rows, empty) => div('list', rows.length ? rows.map(row) : div('empty', empty));
    const start = lane => () => edit.openItem({ lane, date: lane === 'video' ? day : null });
    const content = tag('section', 'panel ws-today',
      heading('Today', button('edit', 'Add a task', start('admin'), icon('plus', { size: 18 }), 'Task')),
      div('videos', div('counter', String(finished), tag('span', 'total', ' / ' + videos.length)),
        tag('span', 'caption', 'Videos'), add('Add a video', start('video'))),
      div('list', videos.map(row), other.map(row),
        !videos.length && !other.length && div('empty', 'No tasks planned')),
      plan && planCard(plan, run, () => edit.openPlan(plan)),
      button('completed', 'Completed work', () => history.showModal(),
        'Completed · ' + complete.length, icon('chevron-right', { size: 17 })));
    const deals = tag('section', 'panel ws-brands',
      heading('Brand deals', add('Add a brand follow-up', start('brand'))),
      list(brands, 'No open follow-ups'));
    const hardware = tag('section', 'hardware',
      heading('Electronics', add('Add a project', start('project'))),
      div('projects', projects.map(i => {
        const project = button('project', 'Edit ' + i.text, () => edit.openItem(i), i.text);
        project.dataset.status = i.status;
        project.title = [STATE[i.status], i.note].filter(Boolean).join(' · ') || i.text;
        return project;
      })));
    const scroll = Array.from(board.querySelectorAll('.ws-list,.ws-projects'), e => e.scrollTop);
    const focus = document.activeElement.closest('[data-item]');
    const cls = document.activeElement.className;
    board.replaceChildren(div('panels', instagram(month, day, () => edit.openMonth(month), plan, run, sync, () => edit.openApify(sync), data, expand), content, deals), hardware);
    board.querySelectorAll('.ws-list,.ws-projects').forEach((e, i) => { e.scrollTop = scroll[i] || 0; });
    history.replaceChildren(heading('Completed', button('edit', 'Close completed work', () => history.close(), 'Close')),
      list(complete, 'Nothing completed yet'));
    if (focus && typeof cls === 'string' && /^ws-(check|item-text)$/.test(cls)) {
      const scope = history.open ? history : board;
      (scope.querySelector('[data-item="' + focus.dataset.item + '"] .' + cls) || scope.querySelector('button'))?.focus({ preventScroll: true });
    }
  }
  return {
    refresh,
    busy: () => edit.busy() || history.open || detail.open || pending.size > 0,
    destroy() { disposed = true; edit.destroy(); history.remove(); detail.remove(); },
  };
}
