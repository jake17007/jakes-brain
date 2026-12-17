// Both editors save only the fields that changed, so an update on another device can coexist.
import { api, el, fmt, holdReload, releaseReload, toast } from '../../kit.js';

const HOLD = 'dashboard:work-edit';
const LANES = { video: 'Video', brand: 'Brand deal', admin: 'Admin', project: 'Project' };
const STATUSES = { open: 'Open', active: 'In progress', waiting: 'Waiting', later: 'Later', done: 'Done' };
const METRICS = { new: 'New follows', net: 'Net growth', total: 'Total followers' };

const field = (label, control) => el('label', {}, el('span', { text: label }), control);
const pair = (a, b) => el('div', { class: 'we-pair' }, a, b);
const select = (name, choices, current) => el('select', { name },
  Object.entries(choices).map(([value, text]) => el('option', { value, text, selected: current === value })));

function invalid(input, message) {
  input.focus();
  throw new Error(message);
}

function count(input, label, { target = false, signed = false } = {}) {
  const raw = input.value.trim().replace(/^−/, '-');
  if (!raw) return null;
  const value = Number(raw.replaceAll(',', ''));
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(raw) || !Number.isSafeInteger(value)) {
    invalid(input, `Enter a whole number for ${label}.`);
  }
  if (target && value < 1) invalid(input, 'A goal must be at least 1.');
  if (!signed && value < 0) invalid(input, `${label} cannot be negative.`);
  return value;
}

export function editor(root, onSaved, onInteraction) {
  let current = null;
  let destroyed = false;

  function close() {
    if (!current) return;
    const dialog = current;
    current = null;
    dialog.close();
    dialog.remove();
    releaseReload(HOLD);
    if (!destroyed) onInteraction();
  }

  function show(title, contents, request) {
    if (current || destroyed) return;
    const cancel = el('button', { type: 'button', text: 'Cancel', 'on:click': close });
    const save = el('button', { type: 'submit', text: 'Save' });
    const error = el('p', { class: 'we-error', role: 'alert' });
    const fields = el('fieldset', {}, contents);
    const form = el('form', { autocomplete: 'off' },
      el('header', {}, cancel, el('h2', { text: title }), save), error, fields);
    const dialog = el('dialog', { class: 'work-edit', 'aria-label': title }, form);
    // The launcher also uses Escape to go home. Let the native dialog handle it first.
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') event.stopPropagation();
    });
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (!save.disabled) close();
    });
    form.addEventListener('input', () => { error.textContent = ''; });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled || current !== dialog) return;
      try {
        const { path, method, body } = request();
        if (!Object.keys(body).length) return close();
        fields.disabled = save.disabled = cancel.disabled = true;
        save.textContent = 'Saving…';
        await api(path, { method, body });
      } catch (err) {
        if (current !== dialog) return;
        fields.disabled = save.disabled = cancel.disabled = false;
        save.textContent = 'Save';
        error.textContent = err.status === 0 ? 'Could not reach the server. Try again.' : err.message;
        return;
      }
      if (current !== dialog) return;
      close();
      try { await onSaved(); }
      catch { toast('Saved. Could not refresh the dashboard.', { kind: 'error' }); }
    });
    root.append(dialog);
    current = dialog;
    dialog.showModal();
    holdReload(HOLD);
  }

  function openItem(item = {}) {
    const title = el('input', { name: 'text', value: item.text ?? '', maxlength: 100, required: true, autofocus: true });
    const lane = select('lane', LANES, item.lane ?? 'brand');
    const status = select('status', STATUSES, item.status ?? 'open');
    const date = el('input', { name: 'date', type: 'date', value: item.date ?? (!item.id && lane.value === 'video' ? fmt.dayKey() : '') });
    const note = el('textarea', { name: 'note', rows: 3, maxlength: 300 }, item.note ?? '');
    lane.addEventListener('change', () => {
      if (lane.value === 'video' && !date.value) date.value = fmt.dayKey();
    });
    show(item.id ? 'Edit item' : 'New item', [
      field('Text', title), pair(field('Workstream', lane), field('Status', status)),
      field('Date', date), field('Note', note),
    ], () => {
      if (!title.value.trim()) invalid(title, 'Enter a name for this item.');
      const body = { text: title.value.trim(), lane: lane.value, status: status.value, date: date.value || null, note: note.value.trim() };
      const path = '/api/workstreams/items';
      if (!item.id) return { path, method: 'POST', body };
      for (const key of Object.keys(body)) if (item[key] === body[key]) delete body[key];
      return { path: `${path}/${item.id}`, method: 'PATCH', body };
    });
  }

  function openPlan(plan) {
    const input = key => el('input', { name: key, inputmode: 'numeric', value: plan[key].toLocaleString('en-US'), required: true });
    const base = input('base'), goal = input('goal');
    const rate = el('input', { name: 'rate', value: plan.perK, inputmode: 'decimal', required: true });
    const start = el('input', { name: 'start', type: 'date', value: plan.start, required: true });
    const end = el('input', { name: 'end', type: 'date', value: plan.end, required: true });
    show('Follower plan', [
      pair(field('Starting followers', base), field('Follower goal', goal)),
      pair(field('Start date', start), field('Reach goal by', end)),
      field('New follows per 1,000 views', rate),
      el('p', { class: 'we-hint', text: 'Monthly estimates assume a steady pace and no unfollows. Changing the plan updates proposed targets only.' }),
    ], () => {
      const body = { base: count(base, 'Starting followers'), goal: count(goal, 'Follower goal', { target: true }),
        start: start.value, end: end.value, perK: Number(rate.value) };
      if (body.goal <= body.base) invalid(goal, 'Use a goal above your starting follower count.');
      if (body.end <= body.start) invalid(end, 'Choose a deadline after the start date.');
      if (!Number.isFinite(body.perK) || body.perK <= 0 || body.perK > 1000) invalid(rate, 'Use a rate above 0 and at most 1,000.');
      return { path: '/api/workstreams/plan', method: 'PUT', body };
    });
  }

  function openMonth(month) {
    const monthName = new Date(`${month.key}-01T12:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const viewsLabel = month.from && !month.from.endsWith('-01')
      ? 'Views since ' + new Date(month.from + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'Views so far';
    const input = name => el('input', {
      name, inputmode: 'numeric', value: month[name]?.toLocaleString('en-US') ?? '', placeholder: 'Not set',
    });
    const views = input('views'), viewsTarget = input('viewsTarget');
    const kind = select('kind', METRICS, month.kind);
    const follows = input('follows'), followsTarget = input('followsTarget');
    const progress = field('', follows), target = field('', followsTarget);
    const hint = el('p', { class: 'we-hint' });
    const confirm = el('input', { type: 'checkbox', name: 'confirm' });
    views.autofocus = true;

    // Numbers belong to their metric. Keep unsaved drafts apart while switching the selector.
    const drafts = new Map();
    let selected = month.kind;
    function describeMetric() {
      const changed = selected !== month.kind;
      follows.inputMode = selected === 'net' ? 'text' : 'numeric';
      follows.placeholder = followsTarget.placeholder = changed ? 'Keep saved' : 'Not set';
      progress.firstChild.textContent = METRICS[selected];
      target.firstChild.textContent = selected === 'net' ? 'Net growth goal' : 'Follower goal';
      hint.textContent = changed ? 'Each metric has its own numbers. Leave a field blank to keep its saved value.'
        : { new: 'Count all new follows this month.', net: 'Subtract unfollows from new follows this month.',
          total: 'Compare your current follower count with your month-end goal.' }[selected];
    }
    describeMetric();
    kind.addEventListener('change', () => {
      drafts.set(selected, [follows.value, followsTarget.value]);
      selected = kind.value;
      [follows.value, followsTarget.value] = drafts.get(selected) ?? ['', ''];
      describeMetric();
    });
    show('Instagram', [
      el('h3', { text: monthName }), pair(field(viewsLabel, views), field('Views goal', viewsTarget)),
      field('Follower metric', kind), pair(progress, target), hint,
      month.proposed && el('label', { class: 'we-confirm' }, confirm, 'Confirm these targets'),
    ], () => {
      const body = {
        views: count(views, 'Views'), viewsTarget: count(viewsTarget, 'Views goal', { target: true }),
        follows: count(follows, METRICS[selected], { signed: selected === 'net' }),
        followsTarget: count(followsTarget, 'Follower goal', { target: true }),
      };
      for (const key of Object.keys(body)) {
        const switching = selected !== month.kind && key.startsWith('follows');
        if (body[key] === (switching ? null : month[key])) delete body[key];
      }
      if (selected !== month.kind || 'follows' in body || 'followsTarget' in body) body.kind = selected;
      if (confirm.checked || 'viewsTarget' in body || 'followsTarget' in body || selected !== month.kind) {
        body.proposed = false;
        if (month.proposed) {
          body.viewsTarget = count(viewsTarget, 'Views goal', { target: true });
          if (selected === month.kind) body.followsTarget = count(followsTarget, 'Follower goal', { target: true });
        }
      }
      if (month.from && Object.keys(body).length) {
        body.kind = selected;
        if (!('proposed' in body)) body.proposed = month.proposed;
      }
      return { path: `/api/workstreams/month/${month.key}`, method: 'PUT', body };
    });
  }

  return {
    openItem, openMonth, openPlan,
    busy: () => Boolean(current),
    destroy() { destroyed = true; close(); },
  };
}
