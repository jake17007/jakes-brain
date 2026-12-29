// Dashboard app: one screen for the PC's monitor (it also works on the phone, stacked).
//   the four pillars, big and bold
//   Today        calories and protein against the Food goals
//   Body         weight and body fat: every reading, the smoothed trend and the plan line to the goal
//   Net worth    the figure, where it stands against the net-worth goal's plan line, and the chart
//   Instagram    the last 14 days from Meta (views, interactions, new followers, reels posted, each beside
//                the 14 days before) and the newest posts with their numbers (insta.js)
//   The charts walk through their ranges by themselves, longest first: Goal (everything, out to
//   the goal date), 1 year, 1 month. A small ring beside the range buttons fills up until the next
//   change. A click on a range holds it for a while. On the monitor, with Body and Net worth side by side,
//   only Body shows the range buttons (both charts follow them).
//   Last 14 days one row each for workouts (which kind), reels posted (each with its views, from Meta)
//                and meditation
//   Hey Claude   the voice assistant's conversation as it happens: what it heard, what it is doing
//                ("Adding to the food log") and what it said; read from /api/voice every 2 s
// Work uses its own /api/workstreams endpoints. The original metrics come from GET /api/dashboard (server/apps/dashboard.js). It refreshes every minute, and
// within about 2 s of a change on the PC (food, workouts, meditation, body, goals, Instagram: /api/dashboard/stamp).
// Net worth is a separate PIN-protected snapshot. Normal dashboard refreshes never reveal it.
import * as kit from '../../kit.js';
import { drawWorth, dayNum, planAt, money, compact } from './chart.js';
import { drawBody, dayFloat, planLine } from './body.js';
import { workstreams } from './work.js';
import { renderInstagram, fitInstagram, cellCount } from './insta.js';

const { api, el, fmt, navbar } = kit;

const PILLARS = [
  'Physical and mental health',
  'Supportive relationships',
  'Clear personal goals',
  'Daily habits that align with core values',
];
const DAYS = 14;
const REFRESH_MS = 60_000;
const STAMP_MS = 2000;      // how often to ask whether anything changed (a cheap check)
const VOICE_MS = 2000;
const VOICE_TURNS = 4;
// The chart ranges, longest first, and how long each one stays up on an untouched screen.
const RANGES = [['goal', 'Goal'], ['year', '1 year'], ['month', '1 month']];
const CYCLE_MS = 15_000;
const WORK_MS = 20_000;
const HOLD_AFTER_CLICK_MS = 120_000;   // a range picked by hand stays this long
const HOLD_AFTER_HOVER_MS = 30_000;    // and reading a chart with the pointer pauses the walk
const WORTH_MS = 5 * 60_000;

// Chart colour slots (web/apps/dashboard/styles.css: --s1 … --s8). A workout's colour follows
// what kind it is, never its position in the list, so a kind keeps its colour from week to week.
const KIND_SLOTS = {
  upper: 1, push: 1, chest: 1, lower: 2, legs: 2, leg: 2, pull: 5, back: 5, full: 6, total: 6,
  cardio: 7, run: 7, ride: 7, swim: 7, core: 8, arms: 8, shoulders: 8,
};
const SPARE_SLOTS = [5, 6, 7, 8];
const REELS_SLOT = 3;
const MEDITATION_SLOT = 4;

let s = null;

export default {
  mount(root, { sub } = {}) {
    root.classList.add('full-bleed');
    const clock = el('div', { class: 'db-clock', 'aria-hidden': 'true' });
    const toggle = kit.navButton({ label: 'Work', onClick: () => page(!s.showWork, true) });
    const countdown = el('span', { class: 'db-countdown', 'aria-hidden': 'true' });
    toggle.classList.add('db-switch');
    const bar = navbar({ title: '', right: [toggle, clock] });
    const work = el('div', { class: 'db-work', hidden: true });
    const els = {
      bar, clock, work, toggle, countdown,
      today: el('section', { class: 'db-card db-today', 'aria-label': 'Today' }),
      body: el('section', { class: 'db-card db-body', 'aria-label': 'Body' }),
      bodyCharts: [],
      worth: el('section', { class: 'db-card db-worth', 'aria-label': 'Net worth' }),
      insta: el('section', { class: 'db-card db-insta', 'aria-label': 'Instagram' }),
      days: el('section', { class: 'db-card db-days', 'aria-label': `Last ${DAYS} days` }),
      voice: el('section', { class: 'db-card db-voice', 'aria-label': 'Hey Claude' }),
      chart: null,
    };
    root.append(bar, el('div', { class: 'db' },
      el('section', { class: 'db-pillars', 'aria-label': 'What matters' }, PILLARS.map((text) => el('h2', { class: 'db-pillar', text }))),
      el('div', { class: 'db-main' }, els.today, els.body, els.worth, els.insta),
      el('div', { class: 'db-bottom' }, els.days, els.voice), work));
    s = { els, data: null, seen: '', range: 'goal', cycleStart: Date.now(), nextAt: Date.now() + CYCLE_MS, listeners: [], timers: [], observer: null, loading: false, voiceSeen: null };

    s.monitor = matchMedia('(min-width: 1000px) and (min-height: 620px)');
    s.work = workstreams(root, work, () => hold(HOLD_AFTER_CLICK_MS));
    s.showWork = false;
    if (sub === 'work') {
      s.nextAt = s.cycleStart + WORK_MS;
      page(true);
    } else updateSwitch();
    listen(s.monitor, 'change', updateSwitch);
    listen(work, 'pointermove', () => hold(HOLD_AFTER_HOVER_MS));
    const usingWork = () => { s.automatic = false; hold(HOLD_AFTER_CLICK_MS); };
    listen(work, 'keydown', usingWork);
    listen(work, 'click', usingWork);
    for (const box of [els.today, els.body, els.worth, els.insta, els.days]) box.append(el('p', { class: 'db-note', text: 'Loading…' }));
    tick();
    load();
    loadVoice();
    s.timers.push(setInterval(loadVoice, VOICE_MS));
    s.timers.push(setInterval(tick, 5000), setInterval(load, REFRESH_MS), setInterval(cycle, 200), setInterval(checkStamp, STAMP_MS));
    for (const card of [els.body, els.worth]) {
      listen(card, 'pointermove', () => hold(HOLD_AFTER_HOVER_MS));
    }
    listen(window, 'jakesdata:online', load);
    listen(window, 'jakesdata:foreground', () => { lockWorth(); load(); });
    listen(window, 'pagehide', lockWorth);
    listen(document, 'visibilitychange', () => { if (document.hidden) lockWorth(); else load(); });
    if (typeof ResizeObserver === 'function') {
      s.observer = new ResizeObserver(() => { drawChart(); drawBodyCharts(); fitCells(); fitInstagram(els.insta); });
      s.observer.observe(els.worth);
      s.observer.observe(els.body);
      s.observer.observe(els.days);
      s.observer.observe(els.insta);
    }
  },

  unmount() {
    if (!s) return;
    lockWorth();
    for (const timer of s.timers) clearInterval(timer);
    for (const [target, type, fn] of s.listeners) target.removeEventListener(type, fn);
    if (s.observer) s.observer.disconnect();
    s.work.destroy();
    s = null;
  },
};

function listen(target, type, fn) {
  target.addEventListener(type, fn);
  s.listeners.push([target, type, fn]);
}

// The date in the nav bar and the time beside it; a new day reloads the numbers.
function tick() {
  if (!s) return;
  const now = new Date();
  s.els.bar.setTitle(fmt.date(now, { weekday: 'long', month: 'long', day: true, year: false }));
  s.els.clock.textContent = fmt.time(now);
  if (s.showWork) s.work.refresh();
  if (s.data && s.data.today !== fmt.dayKey(now)) load();
}

async function load() {
  if (!s) return;
  if (s.loading) { s.again = true; return; }   // a change came in mid-load: load once more after
  s.loading = true;
  const mine = s;
  try {
    const data = await api(`/api/dashboard?days=${DAYS}&today=${fmt.dayKey()}`, { timeout: 20_000 });
    if (s !== mine) return;
    // The clock aside, nothing moves between most refreshes: redraw only when a number did.
    const { generated_at: _ignored, ...rest } = data;
    const seen = JSON.stringify(rest);
    if (seen !== s.seen) {
      s.seen = seen;
      s.data = data;
      render();
    }
  } catch (err) {
    if (s === mine && !s.data) {
      const text = err && err.status ? `Couldn't load: ${err.message}` : "Couldn't reach the PC";
      for (const box of [s.els.today, s.els.body, s.els.worth, s.els.insta, s.els.days]) box.replaceChildren(el('p', { class: 'db-note', text }));
    }
  } finally {
    mine.loading = false;
    if (mine.again && s === mine) {
      mine.again = false;
      load();
    }
  }
}

// Every 2 s: has anything the Dashboard shows changed on the PC? Only then fetch it all again, so a
// meal logged through Claude shows up in a couple of seconds without refetching everything constantly.
async function checkStamp() {
  if (!s || document.hidden) return;
  const mine = s;
  try {
    const { stamp } = await api('/api/dashboard/stamp', { timeout: 4000 });
    if (s !== mine || stamp === s.stamp) return;
    const first = s.stamp === undefined;
    s.stamp = stamp;
    if (!first) load();
  } catch { /* the minute refresh still runs */ }
}

// ---------------------------------------------------------------- hey claude

const VOICE_STATES = { listening: 'Listening', thinking: 'Working on it', speaking: 'Speaking', followup: 'Listening for your answer', idle: 'Ready', off: 'Off' };

async function loadVoice() {
  if (!s || document.hidden) return;
  const mine = s;
  let voice;
  try {
    voice = await api(`/api/voice?limit=${VOICE_TURNS}`, { timeout: 5000 });
  } catch (err) {
    voice = { missing: true };
  }
  if (s !== mine) return;
  const seen = JSON.stringify(voice);
  if (seen === s.voiceSeen) return;
  s.voiceSeen = seen;
  renderVoice(voice);
}

function renderVoice(voice) {
  const box = s.els.voice;
  if (voice.missing) return box.replaceChildren(label('Hey Claude'), note('The voice assistant is not reporting in.'));
  const live = ['listening', 'thinking', 'speaking', 'followup'].includes(voice.state);
  if (live && s.monitor.matches && s.showWork && s.automatic && !s.work.busy()) page(false);
  const head = el('div', { class: 'db-head' }, label('Hey Claude'),
    el('div', { class: `db-voice-state${live ? ' live' : ''}${voice.state === 'off' ? ' off' : ''}` },
      el('i', { class: 'db-voice-dot' }), VOICE_STATES[voice.state] || 'Ready'));
  if (!voice.turns.length) {
    return box.replaceChildren(head, el('div', { class: 'db-voice-log' }, note('Say "Hey Claude" and what you want. It shows up here.')));
  }
  const log = el('div', { class: 'db-voice-log' }, voice.turns.map((turn) => el('div', { class: `db-turn ${turn.status}` },
    turn.heard ? el('p', { class: 'db-turn-you' }, el('b', { text: 'You' }), turn.heard) : null,
    turn.tasks.map((task) => el('p', { class: `db-turn-task${task.done ? ' done' : ''}` },
      el('i', { class: 'db-task-mark', 'aria-hidden': 'true' }), task.label, el('span', { class: 'db-sr', text: task.done ? ' (done)' : ' (in progress)' }))),
    turn.said ? el('p', { class: 'db-turn-claude' }, el('b', { text: 'Claude' }), turn.said)
      : turn.status === 'working' ? el('p', { class: 'db-turn-claude pending' }, el('b', { text: 'Claude' }), '…') : null,
    turn.status === 'cancelled' ? el('p', { class: 'db-turn-note', text: 'Cancelled' }) : null,
    turn.status === 'error' && !turn.said ? el('p', { class: 'db-turn-note', text: 'Something went wrong' }) : null)));
  box.replaceChildren(head, log);
}

// ---------------------------------------------------------------- chart ranges

// Keep the four pillars fixed. On the monitor, show Work after all three chart ranges.
// A phone stays on the chosen page, so a change never takes it away mid-scroll.
function page(work, byHand = false) {
  const { els } = s;
  if (work) lockWorth();
  s.showWork = work;
  s.automatic = !byHand;
  els.work.hidden = !work;
  els.body.parentElement.hidden = els.days.parentElement.hidden = work;
  updateSwitch();
  if (byHand) {
    s.nextAt = 0;
    hold(HOLD_AFTER_CLICK_MS);
    els.work.closest('.applayer')?.scrollTo(0, 0);
  }
  if (work) s.work.refresh();
  else { drawChart(); drawBodyCharts(); fitCells(); }
}

function updateSwitch() {
  const { toggle, countdown } = s.els;
  const label = s.showWork ? 'Goals' : 'Work';
  toggle.setAttribute('aria-label', label);
  toggle.replaceChildren(label);
  if (s.monitor.matches) {
    if (s.showWork) toggle.prepend(ring());
    toggle.append(countdown);
    drawRings();
  }
}

// The walk: when the time is up, the next range (longest to shortest and round again). The ring
// beside each set of range buttons fills up over the wait, so the change never comes as a surprise.
const RING_R = 7;
const RING_LENGTH = 2 * Math.PI * RING_R;

function cycle() {
  if (!s || s.pinPrompt || s.work.busy() || (s.showWork && !s.monitor.matches)) return;
  const now = Date.now();
  if (now >= s.nextAt && !document.hidden) {
    const at = RANGES.findIndex(([id]) => id === s.range);
    if (s.showWork) {
      page(false);
      setRange(RANGES[0][0]);
    } else if (at === RANGES.length - 1 && s.monitor.matches && !s.worth && !s.els.voice.querySelector('.db-voice-state.live')) {
      page(true);
    } else setRange(RANGES[(at + 1) % RANGES.length][0]);
    s.cycleStart = now;
    s.nextAt = now + (s.showWork ? WORK_MS : CYCLE_MS);
  }
  drawRings();
}

// Someone picked a range or is reading a chart: start the wait again, at least this long.
function hold(ms) {
  const now = Date.now();
  s.cycleStart = now;
  s.nextAt = Math.max(s.nextAt, now + ms);
  drawRings();
}

function ringOffset() {
  const total = Math.max(1, s.nextAt - s.cycleStart);
  const done = Math.max(0, Math.min(1, (Date.now() - s.cycleStart) / total));
  return RING_LENGTH * (1 - done);
}

function drawRings() {
  const offset = ringOffset().toFixed(2);
  const left = Math.max(0, Math.ceil((s.nextAt - Date.now()) / 1000));
  if (s.monitor.matches) {
    // The chart rings count down one range. The switch counts down the whole page.
    const remaining = s.showWork ? 0 : RANGES.length - 1 - RANGES.findIndex(([id]) => id === s.range);
    const paused = !s.showWork && (s.pinPrompt || s.worth || s.els.voice.querySelector('.db-voice-state.live'));
    const text = paused ? 'paused' : `in ${left + remaining * CYCLE_MS / 1000}s`;
    if (s.els.countdown.textContent !== text) s.els.countdown.textContent = text;
  }
  for (const ring of (s.showWork ? s.els.toggle : s.els.body.parentElement).querySelectorAll('.db-ring')) {
    ring.querySelector('.db-ring-arc').setAttribute('stroke-dashoffset', offset);
    ring.querySelector('title').textContent = `Next view in ${left} s`;
  }
}

function ring() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('class', 'db-ring');
  const title = document.createElementNS(NS, 'title');
  svg.append(title);
  for (const name of ['db-ring-track', 'db-ring-arc']) {
    const circle = document.createElementNS(NS, 'circle');
    circle.setAttribute('cx', '9');
    circle.setAttribute('cy', '9');
    circle.setAttribute('r', String(RING_R));
    circle.setAttribute('class', name);
    if (name === 'db-ring-arc') {
      circle.setAttribute('stroke-dasharray', RING_LENGTH.toFixed(2));
      circle.setAttribute('stroke-dashoffset', ringOffset().toFixed(2));
    }
    svg.append(circle);
  }
  return svg;
}

function setRange(id) {
  s.range = id;
  for (const button of s.els.body.parentElement.querySelectorAll('.db-seg button')) {
    const on = button.dataset.range === id;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  }
  drawChart();
  drawBodyCharts();
}

function rangeButtons() {
  return el('div', { class: 'db-range' }, ring(),
    el('div', { class: 'db-seg', role: 'group', 'aria-label': 'Chart range' },
      ...RANGES.map(([id, text]) => el('button', {
        type: 'button', class: s.range === id ? 'on' : '', 'aria-pressed': String(s.range === id), text, dataset: { range: id },
        'on:click': () => { setRange(id); s.nextAt = 0; hold(HOLD_AFTER_CLICK_MS); },
      }))));
}

function render() {
  renderToday();
  renderBody();
  renderWorth();
  renderInstagram(s.els.insta, s.data.instagram, { today: s.data.today });
  renderDays();
}

const num = (value) => Math.round(value).toLocaleString('en-US');
// A 'YYYY-MM-DD' as a local date (parsed bare it is UTC midnight, the evening before over here).
const local = (key) => new Date(`${key}T12:00:00`);
function ago(iso) {
  const rel = fmt.relTime(iso);
  if (rel === 'now') return 'just now';
  return /^\d+[mhd]$/.test(rel) ? `${rel} ago` : rel;
}
const label = (text) => el('h3', { class: 'db-label', text });
const note = (text) => el('p', { class: 'db-note', text });

// ---------------------------------------------------------------- today

function renderToday() {
  const food = s.data.food;
  const box = s.els.today;
  if (!food || food.unavailable) {
    box.replaceChildren(label('Today'), note('Food is not available right now.'));
    return;
  }
  box.replaceChildren(...[label('Today'),
    meter('Calories', food.calories, food.goals.calories, ''),
    meter('Protein', food.protein, food.goals.protein, 'g'),
    hitIt(food)].filter(Boolean));
}

// "To hit it": the one or two usual foods that would finish the day, and where that lands.
function hitIt(food) {
  const plan = food.plan;
  if (!plan) return null;
  if (plan.status === 'done') return el('div', { class: 'db-plan-box' }, el('div', { class: 'db-plan-title', text: 'Done for the day' }));
  if (plan.status === 'over') return el('div', { class: 'db-plan-box' }, el('div', { class: 'db-plan-title', text: 'Calories are in; protein is short' }));
  const row = (name, cal, protein, cls = '') => el('div', { class: `db-plan-row ${cls}` },
    el('span', { class: 'db-plan-name', text: name }), el('span', { text: num(cal) }), el('span', { text: `${num(protein)} g` }));
  const metC = plan.end.calories >= food.goals.calories * 0.95;
  const metP = plan.end.protein >= food.goals.protein;
  return el('div', { class: 'db-plan-box' },
    el('div', { class: 'db-plan-row db-plan-head' }, el('span', { class: 'db-plan-name', text: 'To hit it' }), el('span', { text: 'Cal' }), el('span', { text: 'Protein' })),
    plan.items.map((item) => row(item.label, item.calories, item.protein)),
    row("You'd end at", plan.end.calories, plan.end.protein, `db-plan-end${metC && metP ? ' met' : ''}`));
}

function meter(name, value, goal, unit) {
  const tail = unit ? ` ${unit}` : '';
  const hit = Boolean(goal) && value >= goal;
  return el('div', { class: `db-meter${hit ? ' hit' : ''}` },
    el('div', { class: 'db-meter-name', text: name }),
    el('div', { class: 'db-meter-value' },
      el('span', { class: 'db-num', text: num(value) }),
      el('span', { class: 'db-of', text: goal ? `of ${num(goal)}${tail}` : tail.trim() })),
    goal ? el('div', {
      class: 'db-track', role: 'progressbar', 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': goal, 'aria-valuenow': Math.min(value, goal),
    }, el('div', { class: 'db-fill', style: { width: `${Math.min(1, value / goal) * 100}%` } })) : null,
    goal ? el('div', { class: 'db-meter-note', text: hit ? 'Goal reached' : `${num(goal - value)}${tail} to go` }) : null);
}

// ---------------------------------------------------------------- body

const signed = (value, unit) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(1)}${unit}`;

function renderBody() {
  const body = s.data.body;
  const box = s.els.body;
  s.els.bodyCharts = [];
  if (!body || body.unavailable) return box.replaceChildren(label('Body'), note('Body is not available right now.'));
  if (!body.latest) {
    return box.replaceChildren(label('Body'),
      note(body.connected ? body.sync_error || 'Waiting for the first readings from the scale.' : 'No scale is connected yet.'));
  }
  const panels = [
    { name: 'Weight', raw: 'weight_lb', trend: 'weight_trend_lb', unit: ' lb', format: (v) => `${v.toFixed(1)} lb` },
    { name: 'Body fat', raw: 'fat_pct', trend: 'fat_trend_pct', unit: '%', format: (v) => `${v.toFixed(1)}%` },
  ].map((panel) => {
    const line = planLine(body.plan, panel.raw);
    const goal = line.length > 1 ? line[line.length - 1] : null;   // where the plan ends is the goal
    const change = body.change ? body.change[panel.raw] : null;
    const value = body.latest[panel.trend];
    const chart = el('div', { class: 'db-chart db-chart-small' });
    const series = body.points
      .filter((p) => p[panel.raw] !== null || p[panel.trend] !== null)
      .map((p) => ({ n: dayFloat(p.t), t: p.t, raw: p[panel.raw], trend: p[panel.trend] }));
    s.els.bodyCharts.push({ chart, series, line, format: panel.format, name: panel.name });
    return el('div', { class: 'db-body-panel' },
      el('div', { class: 'db-body-head' },
        el('div', { class: 'db-body-title' },
          el('span', { class: 'db-body-name', text: panel.name }),
          el('span', { class: 'db-body-value', text: value === null ? '—' : panel.format(value) })),
        el('div', { class: 'db-body-meta' },
          change === null || change === undefined ? null : el('div', { text: `${signed(change, panel.unit)} in 30 days` }),
          goal ? el('div', { text: `Goal: ${panel.format(goal.v).replace('.0', '')} by ${fmt.date(local(goal.date), { year: true })}` }) : null)),
      chart);
  });
  box.replaceChildren(el('div', { class: 'db-head' }, label('Body'), rangeButtons()), ...panels);
  drawBodyCharts();
}

function drawBodyCharts() {
  if (!s || !s.data) return;
  for (const { chart, series, line, format, name } of s.els.bodyCharts) {
    drawBody(chart, { series, line, today: s.data.today, view: s.range, format, name });
  }
}

// ---------------------------------------------------------------- net worth

function renderWorth() {
  if (s.pinPrompt) return;  // preserve focus and typing through background refreshes
  const worth = s.worth;
  const box = s.els.worth;
  s.els.chart = null;
  if (!worth) {
    return box.replaceChildren(
      label('Net worth'),
      el('div', { class: 'db-locked' },
        el('div', { class: 'db-masked', 'aria-hidden': 'true', text: '••••••' }),
        el('button', { class: 'db-reveal', type: 'button', text: 'Show net worth', 'on:click': promptWorth }),
        note('PIN required')));
  }

  const goal = worth.goal;
  const views = rangeButtons();
  const reveal = el('button', { type: 'button', class: 'db-reveal', text: 'Hide', 'aria-label': 'Hide net worth', 'on:click': lockWorth });

  const stats = [];
  if (goal) {
    const today = dayNum(s.data.today);
    const left = dayNum(goal.target_date) - today;
    const gap = worth.net_worth - planAt(goal, today);
    stats.push(stat('Goal', `${compact(goal.target_value)} by ${fmt.date(local(goal.target_date), { year: true })}`));
    if (left > 0) {
      stats.push(stat('Against the plan', `${compact(Math.abs(gap))} ${gap < 0 ? 'behind' : 'ahead'}`));
      stats.push(stat('Needed from here', `${compact((goal.target_value - worth.net_worth) / (left / 30.4375))} a month`));
      stats.push(stat('Time left', `${num(left)} days`));
    }
  }
  s.els.chart = el('div', { class: 'db-chart' });
  box.replaceChildren(
    el('div', { class: 'db-head' }, el('div', { class: 'db-head-left' }, label('Net worth'), reveal), views),
    el('div', { class: 'db-figures' },
      el('div', { class: 'db-hero' },
        el('div', { class: 'db-hero-num', text: money(worth.net_worth) }),
        worth.as_of ? el('div', { class: 'db-updated', text: `Updated ${ago(worth.as_of)}` }) : null),
      stats.length ? el('div', { class: 'db-stats' }, stats) : null),
    s.els.chart);
  drawChart();
}

// The PIN and the response stay out of storage, settings and the normal dashboard payload.
function lockWorth() {
  if (!s || (!s.pinPrompt && !s.worth)) return;
  clearTimeout(s.worthTimer);
  s.pinPrompt?.abort();
  s.pinPrompt = null;
  s.worth = null;
  renderWorth();
}

function promptWorth() {
  const prompt = s.pinPrompt = new AbortController();
  const key = kit.holdReload('dashboard.pin');
  const field = el('input', {
    type: 'password', class: 'input', inputmode: 'numeric', autocomplete: 'off', maxlength: 4,
    'aria-label': 'Net worth PIN', 'aria-describedby': 'db-pin-message', enterkeyhint: 'go',
    'on:input': () => {
      field.value = field.value.replace(/\D/g, '');
      message.textContent = 'Unlocks for five minutes.';
      armTimeout();
    },
  });
  const message = el('p', { id: 'db-pin-message', class: 'db-note', role: 'status', text: 'Unlocks for five minutes.' });
  const submit = el('button', { type: 'submit', class: 'db-reveal', text: 'Unlock' });
  const cancel = el('button', { type: 'button', class: 'db-reveal', text: 'Cancel', 'on:click': lockWorth });
  prompt.signal.addEventListener('abort', () => { field.value = ''; kit.releaseReload(key); });
  function armTimeout() {
    clearTimeout(s.worthTimer);
    s.worthTimer = setTimeout(lockWorth, 120_000);
  }
  async function unlock(event) {
    event.preventDefault();
    if (submit.disabled || prompt.signal.aborted) return;
    if (!/^\d{4}$/.test(field.value)) {
      message.textContent = 'Enter all four digits.';
      return field.focus();
    }
    submit.disabled = field.disabled = true;
    message.textContent = 'Checking PIN…';
    try {
      const request = api('/api/dashboard/networth/unlock', {
        method: 'POST', body: { pin: field.value }, signal: prompt.signal, timeout: 20_000,
      });
      field.value = '';
      const { networth } = await request;
      if (prompt.signal.aborted || document.hidden) return;
      if (!Number.isFinite(networth?.net_worth) || !Array.isArray(networth.points)) {
        message.textContent = networth?.empty ? 'No accounts connected yet.' : 'Net worth is unavailable.';
      } else {
        clearTimeout(s.worthTimer);
        prompt.abort();
        s.pinPrompt = null;
        s.worth = networth;
        s.worthTimer = setTimeout(lockWorth, WORTH_MS);
        hold(CYCLE_MS);
        renderWorth();
        return;
      }
    } catch (err) {
      if (prompt.signal.aborted) return;
      message.textContent = err.status ? err.message : 'Couldn’t reach the PC. Try again.';
    }
    submit.disabled = field.disabled = false;
    field.focus();
  }
  s.els.worth.replaceChildren(
    el('div', { class: 'db-head' }, label('Net worth'), cancel),
    el('form', { class: 'db-locked', autocomplete: 'off', 'on:submit': unlock, 'on:keydown': (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        lockWorth();
      }
    } },
      el('label', { class: 'db-pin' }, 'Enter PIN', field), submit, message));
  armTimeout();
  drawRings();
  field.focus();
}

const stat = (name, value) => el('div', { class: 'db-stat' }, el('div', { class: 'db-stat-name', text: name }), el('div', { class: 'db-stat-value', text: value }));

function drawChart() {
  if (!s || !s.els.chart || !s.data) return;
  const worth = s.worth;
  drawWorth(s.els.chart, { points: worth.points, goal: worth.goal, today: s.data.today, view: s.range });
}

// ---------------------------------------------------------------- last 14 days

function slotOf(kind) {
  const key = kind.toLowerCase().split(/[^a-z]+/).filter(Boolean)[0] || '';
  if (KIND_SLOTS[key]) return KIND_SLOTS[key];
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return SPARE_SLOTS[hash % SPARE_SLOTS.length];
}
const initials = (text) => text.split(/[^A-Za-z0-9]+/).filter(Boolean).map((word) => word[0].toUpperCase()).join('').slice(0, 3);
const longDay = (date) => fmt.date(local(date), { weekday: 'short', month: 'short', day: true, year: false });

function renderDays() {
  const { dates, today, workouts, reels, meditation } = s.data;
  const rows = [];

  // Workouts: which kind, by colour and by name.
  if (workouts && !workouts.unavailable) {
    const legend = new Map();
    const cells = dates.map((date) => {
      const list = workouts.days[date] || [];
      if (!list.length) return { state: 'off', title: `${longDay(date)}: no workout` };
      const first = list[0];
      const word = first.kind.split(/\s+/)[0];
      legend.set(word.toLowerCase(), { text: word, slot: slotOf(first.kind) });
      const more = list.length > 1 ? ` +${list.length - 1}` : '';
      return {
        state: 'on', slot: slotOf(first.kind), text: `${first.kind}${more}`, short: `${initials(first.kind)}${more}`,
        title: `${longDay(date)}: ${list.map((w) => `${w.title}${w.minutes ? ` (${w.minutes} min)` : ''}`).join(', ')}`,
      };
    });
    rows.push({ name: 'Workouts', cells, legend: [...legend.values()] });
  } else rows.push({ name: 'Workouts', cells: dates.map(() => ({ state: 'unknown', title: 'Workout is not available right now' })), sub: 'Not available' });

  // Reels: what was posted (from Meta, or the reels tracker without it); with Meta each box shows the
  // views each of its reels has had so far (the server counts a reel posted before 4 AM for the day before). Days nobody has looked at are unknown, never "nothing posted".
  const source = reels && reels.source === 'meta' ? 'Meta' : 'the reels tracker';
  if (reels && !reels.unavailable) {
    const cells = dates.map((date) => {
      const count = reels.days[date] || 0;
      if (count) {
        const list = (reels.posts && reels.posts[date]) || [];
        const measured = list.filter((r) => Number.isFinite(r.views));
        const views = measured.length ? cellCount(measured.reduce((sum, r) => sum + r.views, 0)) : '';
        const each = list.map((r) => [
          Number.isFinite(r.views) ? `${num(r.views)} views` : null,
          Number.isFinite(r.likes) ? `${num(r.likes)} likes` : null,
          Number.isFinite(r.comments) ? `${num(r.comments)} comments` : null,
        ].filter(Boolean).join(', ')).filter(Boolean);
        const title = `${longDay(date)}: ${count} reel${count === 1 ? '' : 's'} posted${each.length ? ` (${each.join('; ')})` : ''}`;
        // Two or three reels on one day each keep their own number, stacked in the box, so none hides
        // inside a sum ('…' = posted, not measured yet). More than that: the count and the total.
        if (list.length === count && count > 1 && count <= 3) {
          return { state: 'on', slot: REELS_SLOT, title, stack: list.map((r) => (Number.isFinite(r.views) ? cellCount(r.views) : '…')) };
        }
        return {
          state: 'on', slot: REELS_SLOT, title,
          text: count > 1 ? (views ? `${count} · ${views}` : `${count}×`) : views,
          short: count > 1 ? `${count}×` : '',
        };
      }
      if (reels.stale && (!reels.known_through || date > reels.known_through)) return { state: 'unknown', title: `${longDay(date)}: no data (${source} has not been checked since ${reels.known_through ? longDay(reels.known_through) : 'it was set up'})` };
      return { state: 'off', title: `${longDay(date)}: nothing posted` };
    });
    const sub = reels.stale ? `No data since ${reels.known_through ? fmt.date(local(reels.known_through)) : 'setup'}`
      : reels.source === 'meta' ? 'Views per reel' : '';
    rows.push({ name: 'Reels posted', cells, sub });
  } else rows.push({ name: 'Reels posted', cells: dates.map(() => ({ state: 'unknown', title: 'Instagram is not answering' })), sub: 'Not answering' });

  if (meditation && !meditation.unavailable) {
    const cells = dates.map((date) => {
      const day = meditation.days[date];
      const minutes = day ? Math.round(day.seconds / 60) : 0;
      if (!day || (!day.checked && day.seconds < 60)) return { state: 'off', title: `${longDay(date)}: no meditation` };
      const text = minutes ? `${minutes} min` : '';
      return { state: 'on', slot: MEDITATION_SLOT, text, short: minutes ? String(minutes) : '', title: `${longDay(date)}: meditated${minutes ? ` ${minutes} min` : ''}` };
    });
    rows.push({ name: 'Meditation', cells });
  } else rows.push({ name: 'Meditation', cells: dates.map(() => ({ state: 'unknown', title: 'Meditation is not available right now' })), sub: 'Not available' });

  // Each line is name | one cell per day | total; the header line carries the dates.
  const line = (kind, name, cells, total) => el('div', { class: `db-row${kind}` },
    name, el('div', { class: 'db-cells', style: `--n: ${dates.length}` }, cells), total);
  const grid = el('div', { class: 'db-rows' });
  grid.append(line(' db-rowhead', el('div', { class: 'db-rowname' }),
    dates.map((date) => {
      const d = local(date);
      return el('div', { class: `db-dayhead${date === today ? ' today' : ''}` },
        el('span', { class: 'db-dow', text: d.toLocaleString(undefined, { weekday: 'narrow' }) }),
        el('span', { class: 'db-dom', text: String(d.getDate()) }));
    }),
    el('div', { class: 'db-rowtotal' })));
  for (const row of rows) {
    const known = row.cells.filter((c) => c.state !== 'unknown');
    const done = known.filter((c) => c.state === 'on').length;
    grid.append(line('',
      el('div', { class: 'db-rowname' },
        el('span', { text: row.name }),
        row.legend && row.legend.length > 1 ? el('span', { class: 'db-legend' }, row.legend.map((k) => el('span', { class: 'db-legend-item' }, el('i', { class: `db-swatch s${k.slot}` }), k.text))) : null,
        row.sub ? el('span', { class: 'db-rowsub', text: row.sub }) : null),
      row.cells.map((cell) => el('div', { class: `db-cell ${cell.state}${cell.slot ? ` s${cell.slot}` : ''}${cell.stack ? ` stack stack${cell.stack.length}` : ''}`, title: cell.title, role: 'img', 'aria-label': cell.title },
        cell.stack ? [cell.stack.flatMap((text, i) => [i ? el('i', { class: 'db-cell-rule' }) : null, el('span', { class: 'db-cell-text db-cell-part', dataset: { full: text, short: '' }, text })]),
          el('span', { class: 'db-cell-text db-cell-count', dataset: { full: `${cell.stack.length}×`, short: '' }, text: `${cell.stack.length}×` })]
          : cell.text ? el('span', { class: 'db-cell-text', dataset: { full: cell.text, short: cell.short || '' }, text: cell.text }) : null)),
      el('div', { class: 'db-rowtotal' }, known.length
        ? [el('b', { text: String(done) }), el('span', { text: ` of ${known.length}` })]
        : el('span', { text: 'No data' }))));
  }
  s.els.days.replaceChildren(label(`Last ${dates.length} days`), grid);
  fitCells();
}

// A cell shows the full name when it fits, else its initials, else nothing (the hover title
// and the legend still say what it is). Never a clipped label.
function fitCells() {
  if (!s) return;
  // A stacked box shows every reel's number or, when one of them does not fit (a phone), just how many.
  for (const cell of s.els.days.querySelectorAll('.db-cell.stack')) {
    const room = cell.clientWidth - 4;
    cell.classList.remove('folded');
    const parts = [...cell.querySelectorAll('.db-cell-part')];
    for (const part of parts) part.textContent = part.dataset.full;
    cell.classList.toggle('folded', parts.some((part) => part.scrollWidth > room));
  }
  for (const text of s.els.days.querySelectorAll('.db-cell-text')) {
    const room = text.parentElement.clientWidth - 4;
    for (const candidate of [text.dataset.full, text.dataset.short, '']) {
      text.textContent = candidate;
      if (!candidate || text.scrollWidth <= room) break;
    }
  }
}
