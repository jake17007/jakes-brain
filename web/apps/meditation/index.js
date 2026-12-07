// Meditation app: a timer with a bell at the start and a bell at the end.
//
// Home: the length (− / + and presets, remembered), Start, the last 14 days and recent sessions.
// Running: the countdown, a thin progress bar, End Early. The end bell must ring with the screen
// off or the app not on screen, so it never depends on a page timer:
//   browser (PC) — at Start the end bell is scheduled on the AudioContext clock, which keeps
//                  running when the tab is hidden, timers are throttled or the monitor sleeps
//   iPhone app   — the native timer (the same bridge message as the Workout rest timer, see
//                  ios/JakesData/WorkoutTimer.swift) dings from a notification at the end, with
//                  the phone locked or the app closed, and counts down on the lock screen
// The start bell is Web Audio everywhere (the Start tap unlocks it).
//
// The running session, its scheduled bell and its reload hold live at module level: going back
// to the home screen leaves them running, and opening the app again shows the countdown.
// Data: /api/meditation (server/apps/meditation.js). The PC counts a session as done once its
// time has passed, so nothing has to report back at the end.
import * as kit from '../../kit.js';

const {
  api, el, fmt, toast, haptic, navbar, section, confirmSheet, actionSheet, holdReload, releaseReload, store,
} = kit;

const MINUTES_KEY = 'meditation.minutes';
const ACTIVE_KEY = 'meditation.active';   // { id, started, end, seconds } of the session started here
const UNSENT_KEY = 'meditation.unsent';   // finished sessions the PC has not received yet
const HOLD_KEY = 'meditation:session';
const PRESETS = [5, 10, 15, 20, 30];
const MIN_MINUTES = 1;
const MAX_MINUTES = 120;
const DEFAULT_MINUTES = 10;
const DAYS = 14;
const COUNTS_FROM = 60;                   // seconds: shorter than this is not a session
const RECENT = 10;

// ---------------------------------------------------------------- state

// Outlives a mount: the session in progress and its bell.
let audio = null;       // AudioContext
let scheduled = null;   // { at /* context time */, nodes } — the end bell waiting on the audio clock
let run = null;         // { id, started, end, seconds, adopted?, posting? }
let endTimer = 0;       // finishes the session even while the app is not on screen
let holdTimer = 0;      // lets go of the reload hold once the end bell has rung out

// One mount.
let ui = null;
let data = null;
let listeners = [];
let tick = 0;
let dayTimer = 0;
let hintFrom = 0;       // the "tap for the bell" line waits a moment: the audio clock starts asynchronously
let loadSeq = 0;
let minutes = DEFAULT_MINUTES;

export default {
  mount(root) {
    minutes = clampMinutes(store.get(MINUTES_KEY, DEFAULT_MINUTES));
    ui = build(root);
    restore();
    if (run) showRunning();
    else showHome();
    renderHome();
    load();
    listen(window, 'jakesdata:online', load);
    listen(window, 'jakesdata:foreground', wake);
    listen(document, 'visibilitychange', () => { if (!document.hidden) wake(); });
    listen(root, 'pointerdown', () => { if (bellNeedsTap()) rearm(); });
    dayTimer = setInterval(() => { if (data && data.today !== fmt.dayKey()) load(); }, 60_000);
  },

  unmount() {
    stopTick();
    clearInterval(dayTimer);
    for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
    listeners = [];
    loadSeq += 1;
    ui = null;
    data = null;
    // `run`, its end timer, the scheduled bell and the reload hold stay: the session goes on.
  },
};

function listen(target, type, fn) {
  target.addEventListener(type, fn);
  listeners.push([target, type, fn]);
}

function wake() {
  if (run && Date.now() >= run.end) complete();
  load();
}

const clampMinutes = (value) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n)) : DEFAULT_MINUTES;
};

// ---------------------------------------------------------------- the bell

const isShell = () => Boolean(window.JakesData && window.JakesData.canTimer);

function postNative(message) {
  try {
    const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native;
    if (handler && typeof handler.postMessage === 'function') handler.postMessage(message);
  } catch { /* not in the shell */ }
}

// Browsers only allow sound after a tap, so this is first called from the Start tap.
function ensureAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audio || audio.state === 'closed') audio = new Ctx();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    return audio;
  } catch {
    return null;
  }
}

// A singing bowl: a low fundamental with a twin a hair sharp (the slow beat of a struck bowl)
// and two quieter inharmonic overtones, each fading on its own.
const BOWL_HZ = 528;
const PARTIALS = [   // [frequency ratio, peak gain, seconds to fade]
  [1, 0.3, 4.8],
  [1.004, 0.12, 4.8],
  [2.71, 0.085, 3],
  [5.15, 0.03, 1.6],
];
const END_GAP = 2.6;  // the end bell is struck twice
const BELL_TAIL_MS = (END_GAP + 5.5) * 1000;   // how long the end bell takes to ring out

function strike(at) {
  const nodes = [];
  for (const [ratio, peak, fade] of PARTIALS) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.value = BOWL_HZ * ratio;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.linearRampToValueAtTime(peak, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + fade);
    osc.connect(gain).connect(audio.destination);
    osc.start(at);
    osc.stop(at + fade + 0.1);
    nodes.push(osc, gain);
  }
  return nodes;
}

function ringNow(times = 1) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const at = ctx.currentTime + 0.04;
  for (let i = 0; i < times; i++) strike(at + i * END_GAP);
}

// Puts the end bell on the audio clock. True when the clock is running, so it will ring.
function armEndBell() {
  cancelEndBell();
  if (!run || run.adopted || isShell()) return false;
  const ctx = ensureAudio();
  if (!ctx) return false;
  const at = ctx.currentTime + Math.max(0.05, (run.end - Date.now()) / 1000);
  scheduled = { at, nodes: [...strike(at), ...strike(at + END_GAP)] };
  return ctx.state === 'running';
}

function cancelEndBell() {
  if (!scheduled) return;
  for (const node of scheduled.nodes) {
    try { if (typeof node.stop === 'function') node.stop(); } catch { /* already stopped */ }
    try { node.disconnect(); } catch { /* already disconnected */ }
  }
  scheduled = null;
}

// After a reload of a running session the audio clock is gone and needs a tap to come back.
function bellNeedsTap() {
  return Boolean(run) && !run.adopted && !isShell() && !(scheduled && audio && audio.state === 'running');
}

async function rearm() {
  const ctx = ensureAudio();
  if (!ctx) return;
  try { await ctx.resume(); } catch { /* still blocked */ }
  if (run && !run.adopted && ctx.state === 'running') armEndBell();
  renderRun();
}

// At the end: the scheduled bell is ringing unless the audio clock stopped or fell behind
// (reload, a suspended context, the computer slept). Then ring now instead.
function ringEndIfSilent() {
  const ringing = scheduled && audio && audio.state === 'running' && audio.currentTime >= scheduled.at - 0.25;
  if (ringing) {
    scheduled = null;   // let it play out
    return;
  }
  cancelEndBell();
  if (audio && audio.state === 'running') ringNow(2);
}

// ---------------------------------------------------------------- the session

function saveRun() {
  if (run && !run.adopted) store.set(ACTIVE_KEY, { id: run.id, started: run.started, end: run.end, seconds: run.seconds });
}

// Holds the auto-reload (it would drop the scheduled bell) and makes sure the session finishes
// on its own, whatever screen is showing.
function beginRun() {
  if (!run.adopted) {
    clearTimeout(holdTimer);
    holdReload(HOLD_KEY);
  }
  clearTimeout(endTimer);
  endTimer = setTimeout(complete, Math.max(0, run.end - Date.now()) + 30);
}

function start() {
  if (run) return;
  ensureAudio();        // inside the tap
  ringNow(1);
  haptic('medium');
  const seconds = minutes * 60;
  const started = Date.now();
  run = { id: null, started, end: started + seconds * 1000, seconds };
  saveRun();
  beginRun();
  if (isShell()) {
    postNative({
      type: 'timer', action: 'start', end: Math.round(run.end),
      label: 'Meditation', title: 'Meditation done', body: `${minutes} minute${minutes === 1 ? '' : 's'}`,
    });
  } else {
    armEndBell();
  }
  postRun(run);
  showRunning();
}

// Tells the PC about a session. Resolves the new id, or null when the PC is unreachable.
function postRun(r) {
  const body = { seconds: r.seconds, started_at: new Date(r.started).toISOString(), date: fmt.dayKey(new Date(r.started)) };
  r.posting = api('/api/meditation/sessions', { method: 'POST', body })
    .then(({ session }) => {
      r.id = session.id;
      r.idAt = Date.now();
      if (run === r) saveRun();
      return session.id;
    }, () => null)
    .then((id) => {
      r.posting = null;
      return id;
    });
  return r.posting;
}

// The time ran out (the end timer, the countdown, or coming back to the app found it so).
function complete() {
  const r = run;
  if (!r || Date.now() < r.end) return;
  run = null;
  clearTimeout(endTimer);
  endTimer = 0;
  if (!r.adopted) {
    store.del(ACTIVE_KEY);
    if (isShell()) {
      postNative({ type: 'timer', action: 'finish' });
      releaseReload(HOLD_KEY);
    } else {
      // A reload that was waiting for the session must also wait for the bell: it rings from this page.
      ringEndIfSilent();
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => { if (!run || run.adopted) releaseReload(HOLD_KEY); }, BELL_TAIL_MS);
    }
    settle(r);
  }
  if (!ui) return;
  stopTick();
  if (r.adopted) showHome();
  else showDone(r.seconds);
  load();
}

// A finished session the PC never heard about (it was unreachable at Start) is sent now, and
// kept for later when that fails too.
async function settle(r) {
  if (r.posting) await r.posting;
  if (r.id != null) return;
  const id = await postRun(r);
  if (id == null) queueUnsent({ seconds: r.seconds, started: r.started });
  else if (ui) load();
}

function queueUnsent(item) {
  const list = store.get(UNSENT_KEY, []);
  store.set(UNSENT_KEY, [...(Array.isArray(list) ? list : []), item].slice(-20));
}

const sameStart = (session, started) => Math.abs(Date.parse(session.started_at) - started) < 1500;

async function flushUnsent(sessions) {
  const list = store.get(UNSENT_KEY, []);
  if (!Array.isArray(list) || !list.length) return;
  const left = [];
  let sent = false;
  for (const item of list) {
    if (!item || !Number.isFinite(item.started) || !Number.isInteger(item.seconds)) continue;
    if (sessions.some((s) => sameStart(s, item.started))) continue;   // it did arrive
    try {
      await api('/api/meditation/sessions', {
        method: 'POST',
        body: { seconds: item.seconds, started_at: new Date(item.started).toISOString(), date: fmt.dayKey(new Date(item.started)) },
      });
      sent = true;
    } catch (err) {
      if (!(err && err.status >= 400 && err.status < 500)) left.push(item);   // a refused one is dropped
    }
  }
  if (left.length) store.set(UNSENT_KEY, left);
  else store.del(UNSENT_KEY);
  if (sent && ui) load();
}

// After a reload: pick the session started here back up from the store.
function restore() {
  if (run) return;
  const saved = store.get(ACTIVE_KEY, null);
  if (!saved || !Number.isFinite(saved.started) || !Number.isFinite(saved.end) || !Number.isInteger(saved.seconds)) {
    if (saved) store.del(ACTIVE_KEY);
    return;
  }
  if (saved.end > Date.now()) {
    run = { id: Number.isInteger(saved.id) ? saved.id : null, started: saved.started, end: saved.end, seconds: saved.seconds };
    beginRun();
    return;
  }
  // It ended while the page was away. The PC already counts it, unless it never arrived.
  store.del(ACTIVE_KEY);
  if (!Number.isInteger(saved.id)) queueUnsent({ seconds: saved.seconds, started: saved.started });
}

// Lines the running session up with what the PC says. `asked` is when the answer was requested:
// an answer older than the session's id cannot say the session is gone.
function reconcileRun(d, asked) {
  const sessions = Array.isArray(d.sessions) ? d.sessions : [];
  if (run && run.id == null && !run.posting) {
    // The PC may have it although the answer never came back; otherwise send it again.
    const match = sessions.find((s) => sameStart(s, run.started));
    if (match) {
      run.id = match.id;
      saveRun();
    } else {
      postRun(run);
    }
  }
  if (run && run.id != null && asked > (run.idAt || 0) && Date.now() < run.end) {
    // Ended early or deleted on another device: stop here too. (`done` alone is not enough: it
    // is the PC's clock, and a phone a few seconds behind must not lose its end bell.)
    const mine = sessions.find((s) => s.id === run.id);
    const gone = mine ? mine.done && mine.ended_early : sessions.length < 30 && (!d.active || d.active.id !== run.id);
    if (gone) {
      stopLocal();
      if (ui) showHome();
      return;
    }
  }
  if (!run && d.active) {
    // Running on another device: show its countdown here (that device rings the bell).
    const started = Date.parse(d.active.started_at);
    const end = started + d.active.seconds * 1000;
    if (Number.isFinite(end) && end > Date.now() + 1000) {
      run = { id: d.active.id, started, end, seconds: d.active.seconds, adopted: true };
      beginRun();
      if (ui) showRunning();
    }
  }
}

function stopLocal() {
  const r = run;
  if (!r) return;
  run = null;
  clearTimeout(endTimer);
  endTimer = 0;
  if (!r.adopted) {
    store.del(ACTIVE_KEY);
    cancelEndBell();
    if (isShell()) postNative({ type: 'timer', action: 'stop' });
    clearTimeout(holdTimer);
    releaseReload(HOLD_KEY);
  }
  stopTick();
}

async function endEarly() {
  const r = run;
  if (!r) return;
  const soFar = Math.floor((Date.now() - r.started) / 1000);
  const ok = await confirmSheet({
    title: 'End this session?',
    message: soFar < COUNTS_FROM ? 'Less than a minute is not saved.' : 'The time so far is saved.',
    confirmLabel: 'End Early',
    destructive: true,
  });
  if (!ok || run !== r || Date.now() >= r.end) return;   // it ran out while the sheet was open
  const elapsed = Math.floor((Date.now() - r.started) / 1000);
  stopLocal();
  loadSeq += 1;   // an answer still on its way describes the session as running
  if (ui) showHome();
  try {
    if (r.posting) await r.posting;
    if (r.id != null) {
      if (elapsed < COUNTS_FROM) await api(`/api/meditation/sessions/${r.id}`, { method: 'DELETE' });
      else await api(`/api/meditation/sessions/${r.id}`, { method: 'PATCH', body: { end: true } });
    } else if (elapsed >= COUNTS_FROM) {
      queueUnsent({ seconds: elapsed, started: r.started });
    }
  } catch (err) {
    // 404 / 409: it is already gone or over, which is what was wanted.
    if (!(err && (err.status === 404 || err.status === 409))) {
      toast(err && err.status ? `Couldn't save: ${err.message}` : "Couldn't save — the PC is unreachable", { kind: 'error' });
    }
  }
  load();
}

// ---------------------------------------------------------------- data

async function load() {
  if (!ui) return;
  const seq = ++loadSeq;
  const asked = Date.now();
  let d;
  try {
    d = await api(`/api/meditation?days=${DAYS}&today=${fmt.dayKey()}`);
  } catch {
    return;   // the offline banner is global; the page keeps what it had
  }
  if (!ui || seq !== loadSeq) return;
  data = d;
  reconcileRun(d, asked);
  renderHome();
  flushUnsent(Array.isArray(d.sessions) ? d.sessions : []);
}

// ---------------------------------------------------------------- views

function build(root) {
  // home
  const num = el('span', { class: 'med-num' });
  const unit = el('span', { class: 'med-unit' });
  const minus = el('button', { class: 'med-step', type: 'button', 'aria-label': 'One minute less', text: '−', 'on:click': () => setMinutes(minutes - 1) });
  const plus = el('button', { class: 'med-step', type: 'button', 'aria-label': 'One minute more', text: '+', 'on:click': () => setMinutes(minutes + 1) });
  const presets = el('div', { class: 'chips med-presets', role: 'group', 'aria-label': 'Length' },
    PRESETS.map((m) => el('button', { class: 'chip', type: 'button', dataset: { minutes: m }, text: String(m), 'aria-label': `${m} minutes`, 'on:click': () => setMinutes(m) })));
  const go = el('button', { class: 'med-go', type: 'button', text: 'Start', 'on:click': start });
  const setup = el('div', { class: 'card med-setup' },
    el('div', { class: 'med-length' }, minus, el('div', { class: 'med-minutes', 'aria-live': 'polite' }, num, unit), plus),
    presets, go);
  const streak = el('span', { class: 'med-streak' });
  const strip = el('div', { class: 'card med-strip', role: 'img' });
  const recentTitle = section('Recent');
  const recent = el('ul', { class: 'card list med-recent', 'aria-label': 'Recent sessions' });
  const totals = el('p', { class: 'updated med-totals' });
  const home = el('div', { class: 'med-home' },
    setup,
    el('div', { class: 'med-head' }, section(`Last ${DAYS} days`), streak),
    strip, recentTitle, recent, totals);

  // running
  const clock = el('div', { class: 'med-clock', role: 'timer' });
  const fill = el('div', { class: 'med-bar-fill' });
  const ends = el('div', { class: 'med-ends' });
  const hint = el('p', { class: 'med-hint', text: 'Tap to turn the bell back on' });
  const end = el('button', { class: 'button med-end', type: 'button', text: 'End Early', 'on:click': endEarly });
  const running = el('div', { class: 'med-run' }, clock, el('div', { class: 'med-bar' }, fill), ends, hint, end);

  // done
  const doneLength = el('div', { class: 'med-done-length' });
  const done = el('div', { class: 'med-done' },
    el('div', { class: 'med-done-title', text: 'Done' }), doneLength,
    el('button', { class: 'med-go med-back', type: 'button', text: 'Done', 'on:click': () => { showHome(); renderHome(); } }));

  root.append(navbar({ title: 'Meditation' }), el('div', { class: 'app-content' }, home, running, done));
  return { root, home, running, done, num, unit, minus, plus, presets, streak, strip, recentTitle, recent, totals, clock, fill, ends, hint, doneLength };
}

function show(view) {
  if (!ui) return;
  ui.home.hidden = view !== 'home';
  ui.running.hidden = view !== 'running';
  ui.done.hidden = view !== 'done';
}

function showHome() {
  stopTick();
  show('home');
}

function showRunning() {
  if (!ui || !run) return;
  show('running');
  ui.ends.textContent = run.adopted ? `Running on another device · ends at ${fmt.time(run.end)}` : `Ends at ${fmt.time(run.end)}`;
  hintFrom = Date.now() + 1000;
  renderRun();
  stopTick();
  tick = setInterval(renderRun, 250);
}

function showDone(seconds) {
  if (!ui) return;
  ui.doneLength.textContent = lengthText(seconds);
  show('done');
  haptic('success');
}

function stopTick() {
  clearInterval(tick);
  tick = 0;
}

function renderRun() {
  if (!ui) return;
  if (!run) return;
  const left = run.end - Date.now();
  if (left <= 0) {
    complete();
    return;
  }
  ui.clock.textContent = fmt.duration(Math.ceil(left / 1000));
  const total = Math.max(1, run.end - run.started);
  ui.fill.style.width = `${Math.min(100, Math.max(0, (1 - left / total) * 100)).toFixed(2)}%`;
  ui.hint.hidden = !(Date.now() >= hintFrom && bellNeedsTap());
}

function setMinutes(value) {
  const next = clampMinutes(value);
  if (next === minutes) return;
  minutes = next;
  store.set(MINUTES_KEY, minutes);
  haptic('light');
  renderLength();
}

function renderLength() {
  ui.num.textContent = String(minutes);
  ui.unit.textContent = minutes === 1 ? 'minute' : 'minutes';
  ui.minus.disabled = minutes <= MIN_MINUTES;
  ui.plus.disabled = minutes >= MAX_MINUTES;
  for (const chip of ui.presets.children) chip.setAttribute('aria-pressed', String(Number(chip.dataset.minutes) === minutes));
}

const lengthText = (seconds) => {
  if (seconds < 60) return `${seconds} sec`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min`;
  const rest = m % 60;
  return rest ? `${Math.floor(m / 60)} h ${rest} min` : `${Math.floor(m / 60)} h`;
};

// The window's days, today last, before the PC has answered.
function localDates() {
  const out = [];
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - (DAYS - 1));
  for (let i = 0; i < DAYS; i++) {
    out.push(fmt.dayKey(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

function renderHome() {
  if (!ui) return;
  renderLength();

  const dates = data && Array.isArray(data.dates) && data.dates.length ? data.dates : localDates();
  const days = (data && data.days) || {};
  const today = (data && data.today) || fmt.dayKey();
  let count = 0;
  ui.strip.replaceChildren(...dates.map((date) => {
    const seconds = Number(days[date]) || 0;
    const on = seconds >= COUNTS_FROM;
    if (on) count += 1;
    const at = new Date(`${date}T12:00:00`);
    return el('div', { class: `med-day${on ? ' on' : ''}${date === today ? ' today' : ''}`, title: `${fmt.date(at)}${on ? ` · ${lengthText(seconds)}` : ''}` },
      el('span', { class: 'med-dot' }),
      el('span', { class: 'med-wd', text: at.toLocaleDateString(undefined, { weekday: 'narrow' }) }));
  }));
  ui.strip.setAttribute('aria-label', `Meditated on ${count} of the last ${dates.length} days`);
  const streak = data ? Number(data.streak) || 0 : 0;
  ui.streak.textContent = streak > 0 ? `${streak}-day streak` : '';

  const sessions = data && Array.isArray(data.sessions) ? data.sessions.filter((s) => s.done).slice(0, RECENT) : [];
  ui.recentTitle.hidden = !sessions.length;
  ui.recent.hidden = !sessions.length;
  ui.recent.replaceChildren(...sessions.map((s) => {
    const when = `${fmt.date(s.started_at, { weekday: 'short' })} · ${fmt.time(s.started_at)}`;
    return el('li', {},
      el('button', { class: 'row tappable', type: 'button', 'on:click': () => sessionMenu(s, when) },
        el('span', { class: 'label', text: when }),
        el('span', { class: 'right', text: s.ended_early ? `${lengthText(s.seconds)}, ended early` : lengthText(s.seconds) })));
  }));
  const n = data ? Number(data.total_sessions) || 0 : 0;
  ui.totals.textContent = n ? `${n} session${n === 1 ? '' : 's'} · ${lengthText(Number(data.total_seconds) || 0)} in all` : (data ? 'No sessions yet.' : '');
}

async function sessionMenu(session, when) {
  const choice = await actionSheet({ title: when, message: lengthText(session.seconds), actions: [{ label: 'Delete', value: 'delete', destructive: true }] });
  if (choice !== 'delete') return;
  const ok = await confirmSheet({ title: 'Delete this session?', message: 'It is removed from your history.', confirmLabel: 'Delete', destructive: true });
  if (!ok) return;
  try {
    await api(`/api/meditation/sessions/${session.id}`, { method: 'DELETE' });
  } catch (err) {
    if (!(err && err.status === 404)) {
      toast(err && err.status ? `Couldn't delete: ${err.message}` : "Couldn't delete — the PC is unreachable", { kind: 'error' });
      return;
    }
  }
  load();
}
