// The monitor rotates to this page after the three chart ranges. All work data stays on the PC.
import { api, el, fmt, haptic, icon, toast } from '../../kit.js';
import { editor } from './work-edit.js';
import { pace, withPace } from './pace.js';

const LABEL = { new: 'New follows', net: 'Net follower growth', total: 'Total followers' };
const STATE = { active: 'In progress', waiting: 'Waiting', later: 'Later' };
const num = n => n.toLocaleString('en-US');
const dateLabel = date => new Date(date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const tag = (name, cls, ...children) => el(name, { class: 'ws-' + cls }, ...children);
const div = (cls, ...children) => tag('div', cls, ...children);
function button(cls, label, action, ...children) {
  return el('button', { class: 'ws-' + cls, 'aria-label': label, type: 'button', 'on:click': action }, ...children);
}
const add = (label, action) => button('add', label, action, icon('plus', { size: 23 }));
const heading = (name, ...actions) => div('head', tag('h2', 'name', name), ...actions);

function metric(name, value, goal, daysLeft, proposed, color, edit, monthDays, overall = null, cutoff = null) {
  const known = value !== null;
  const ratio = known && (overall || goal) ? value / (overall || goal) : null;
  let hint = 'Add a monthly target';
  if (!known && goal) hint = monthDays
    ? num(Math.ceil(goal / monthDays)) + ' per day on average'
    : 'Enter your current follower count';
  else if (known && goal) {
    const left = goal - value;
    hint = left <= 0 ? 'Target reached' : num(left) + ' left · ' + num(Math.ceil(left / daysLeft)) + ' per day';
  }
  const card = button('metric', 'Update ' + name, edit,
    div('metric-line', tag('span', 'metric-name', name),
      ratio !== null && tag('span', 'percent', num(Math.floor(ratio * 100)) + '%' + (overall ? ' of ' + num(overall) : ''))),
    div('amount', known ? num(value) : goal ? num(goal) : '—'),
    div('target', goal ? (proposed ? 'Proposed ' : '') + (cutoff ? dateLabel(cutoff) + ' target' : (proposed ? 'target' : 'Target')) +
      (known ? '  ' + num(goal) : '') : 'No target yet'),
    ratio !== null && div('track', el('div', { style: { width: Math.min(100, Math.max(0, ratio * 100)) + '%' } })),
    div('metric-hint', hint));
  card.style.setProperty('--metric', 'var(--s' + color + ')');
  return card;
}

function instagram(month, today, edit, plan, run) {
  const dt = new Date(today + 'T12:00:00');
  const monthDays = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  const daysLeft = run ? Math.max(1, Math.min(run.days, run.cutoff - Date.parse(today + 'T00:00:00Z') / 86400000))
    : monthDays - dt.getDate() + 1;
  const period = run ? dateLabel(run.from) + ' – ' + dateLabel(run.through) : dt.toLocaleString('en-US', { month: 'long' });
  const rate = month.kind === 'new' && month.views > 0 && month.follows !== null
    ? (1000 * month.follows / month.views).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' follows per 1K views' : '';
  return tag('section', 'panel ws-growth',
    heading('Instagram', button('edit', 'Edit Instagram numbers', edit, icon('edit', { size: 20 }), 'Update')),
    div('meta', period + ' · ' + daysLeft + (daysLeft === 1 ? ' day left' : ' days left')),
    metric('Views', month.views, month.viewsTarget, daysLeft, month.proposed, 3, edit, run?.days || monthDays),
    metric(LABEL[month.kind], month.follows, month.followsTarget, daysLeft, month.proposed, 4, edit, month.kind === 'total' ? null : monthDays, month.kind === 'total' ? plan?.goal : null, run?.through),
    div('foot', rate || (month.views === null ? 'Add views from Instagram Insights' : month.follows === null ? 'Add your follower count' : 'Manual update'),
      month.updated_at && (month.views !== null || month.follows !== null) && tag('small', 'updated', 'Edited ' + dateLabel(fmt.dayKey(new Date(month.updated_at))))));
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
  root.append(history);
  history.addEventListener('keydown', e => { if (e.key === 'Escape') e.stopPropagation(); });
  history.addEventListener('close', () => { if (!disposed) interact(); });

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
    const { items, plan } = data;
    const run = pace(plan, data.month);
    const month = { ...withPace(data.month, plan), from: run?.from };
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
    board.replaceChildren(div('panels', instagram(month, day, () => edit.openMonth(month), plan, run), content, deals), hardware);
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
    busy: () => edit.busy() || history.open || pending.size > 0,
    destroy() { disposed = true; edit.destroy(); history.remove(); },
  };
}
