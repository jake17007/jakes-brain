// Dashboard editors save through the app API and hold automatic reloads during input.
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
    const password = dialog.querySelector('input[type="password"]');
    if (password) password.value = '';
    dialog.close();
    dialog.remove();
    releaseReload(HOLD);
    if (!destroyed) onInteraction();
  }

  function show(title, contents, request, { privateField } = {}) {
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
        if (privateField) privateField.value = '';
        await api(path, { method, body });
      } catch (err) {
        if (current !== dialog) return;
        const privateRequest = privateField && save.disabled;
        fields.disabled = save.disabled = cancel.disabled = false;
        save.textContent = 'Save';
        // A rejected credential must never appear in the error shown on the monitor.
        if (privateRequest) {
          privateField.dispatchEvent(new Event('input'));
          error.textContent = err.status === 403 ? 'Open the dashboard on the Linux PC to change this setting.'
            : 'Could not save the Apify settings. Check your token and connection, then try again.';
        } else error.textContent = err.status === 0 ? 'Could not reach the server. Try again.' : err.message;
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

  function openApify(sync) {
    if (sync?.provider === 'meta' || sync?.canConfigure !== true || current || destroyed) return;
    const configured = sync.state !== 'unconfigured';
    const paused = sync.state === 'paused';
    const token = el('input', {
      type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
      required: !configured, placeholder: configured ? 'Keep saved token' : 'Paste your Apify token',
    });
    const pause = el('input', { type: 'checkbox', checked: paused });
    // Only one operation per save. A pause or resume never sends a key.
    token.addEventListener('input', () => {
      pause.disabled = Boolean(token.value.trim());
      pause.checked = !pause.disabled && paused;
    });
    pause.addEventListener('change', () => { token.disabled = pause.checked !== paused; });
    const last = new Date(sync.lastSuccess);
    const updated = sync.lastSuccess && Number.isFinite(last.getTime())
      ? last.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    const state = { unconfigured: 'Set up sync', syncing: 'Syncing', ready: 'Active', stale: 'Out of date', error: 'Sync failed', paused: 'Paused' };
    show('Apify', [
      el('h3', { text: sync.username ? '@' + sync.username : 'Instagram' }),
      el('p', { class: 'we-hint', text: [state[sync.state], updated && 'Last synced ' + updated].filter(Boolean).join(' · ') }),
      el('p', { class: 'we-apify-info', text: 'Every 6 hours, Apify checks public follower counts and Reel plays. Each profile check is capped at $0.01. A separate Reels run, when needed, is capped at $0.04.' }),
      field(configured ? 'Replace Apify token' : 'Apify token', token),
      el('div', { class: 'we-apify-help' },
        el('p', { class: 'we-hint', text: paused ? 'Saving a new token resumes updates and starts a refresh immediately.' : 'Saving a new token starts the first refresh automatically.' }),
        el('a', { class: 'we-apify-link', href: 'https://console.apify.com/settings/integrations', target: '_blank', rel: 'noopener noreferrer', text: 'Get a token in the Apify console' })),
      configured && el('label', { class: 'we-confirm' }, pause, 'Pause automatic updates'),
    ], () => {
      const key = token.value.trim();
      if (!configured && !key) invalid(token, 'Enter your Apify token.');
      if (key && /\s/.test(key)) invalid(token, 'Paste the token without spaces.');
      const body = key ? { token: key } : pause.checked !== paused ? { paused: pause.checked } : {};
      return { path: '/api/workstreams/apify', method: 'PUT', body };
    }, { privateField: token });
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
    views.readOnly = Boolean(month.meta || (month.apifyActive && month.autoViews));
    const hint = el('p', { class: 'we-hint' });
    const confirm = el('input', { type: 'checkbox', name: 'confirm' });
    if (month.meta) views.placeholder = 'Pending';
    (views.readOnly ? viewsTarget : views).autofocus = true;

    // Numbers belong to their metric. Keep unsaved drafts apart while switching the selector.
    const drafts = new Map();
    let selected = month.kind;
    function describeMetric() {
      const changed = selected !== month.kind;
      follows.readOnly = month.meta ? selected === 'total' : !changed && Boolean(month.apifyActive && month.autoFollowers);
      follows.inputMode = selected === 'net' ? 'text' : 'numeric';
      follows.placeholder = followsTarget.placeholder = changed ? 'Keep saved' : 'Not set';
      if (month.meta && follows.readOnly) follows.placeholder = changed ? 'From Meta' : 'Pending';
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
      month.meta && el('p', { class: 'we-hint', text: 'The Linux PC checks Meta Insights for account views and total followers every 6 hours. Views can take up to 48 hours to appear.' }),
      month.apifyActive && el('p', { class: 'we-apify-info', text: 'Apify tracks public follower totals and play increases on up to 12 recent reels. Older reels start at their first reading. Private Insights totals may differ. Pause Apify on the PC to edit synced counts.' }),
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
      if ((month.from || month.autoFollowers) && Object.keys(body).length) {
        body.kind = selected;
        if (!('proposed' in body)) body.proposed = month.proposed;
      }
      return { path: `/api/workstreams/month/${month.key}`, method: 'PUT', body };
    });
  }

  return {
    openItem, openMonth, openPlan, openApify,
    busy: () => Boolean(current),
    destroy() { destroyed = true; close(); },
  };
}
