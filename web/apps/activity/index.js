// Each check is a single observation. Don't infer identity or fill gaps between checks.
import { api, el, fmt, haptic, icon, navbar, navButton, store } from '../../kit.js';
import { createPhotos } from './photos.js';

const endpoint = '/api/activity';
const preference = 'activity.camera';
const storageMessages = new Map([
  ['saved', 'Last photo saved on your Linux PC.'],
  ['low_space', 'Photo saving paused. Free up space on your Linux PC.'],
  ['full', 'Photo saving paused. The photo archive is full.'],
  ['error', 'Couldn’t save the last photo on your Linux PC.'],
  ['pending', 'Waiting for the first photo to be saved on your Linux PC.'],
  ['off', 'Photo saving is off.'],
]);
const today = seconds => new Date(seconds * 1000).toDateString() === new Date().toDateString();
const precise = new Intl.DateTimeFormat(undefined, { hour:'numeric', minute:'2-digit', second:'2-digit' });
const clock = (seconds, detail) => detail ? precise.format(seconds * 1000) : fmt.time(seconds * 1000);
const stamp = (seconds, detail) => today(seconds) ? clock(seconds, detail) : fmt.date(seconds * 1000, { time:true });
const time = (seconds, text) => el('time', { datetime:new Date(seconds * 1000).toISOString(), text });
const inBurst = data => data.interval === 30 || data.burstQueued === true;
const minute = seconds => Math.floor(seconds / 60);

function observation(entry) {
  if (entry.status === 'analyzing') return { title:'Analyzing…', tone:'pending' };
  if (entry.status !== 'ready') return { title:'Analysis failed', tone:'warning' };
  const fallback = { person:'One person visible', multiple:'Multiple people visible', empty:'No one visible' };
  const tone = entry.presence === 'empty' ? 'absent' : fallback[entry.presence] ? 'present' : 'uncertain';
  return { title:entry.activity || fallback[entry.presence] || 'Unclear', note:entry.description, tone };
}

function historyGroups(entries, exactMinutes, photos) {
  const groups = [];
  let previousDay, list;
  for (const entry of entries) {
    const date = new Date(entry.seen * 1000);
    if (previousDay !== date.toDateString()) {
      previousDay = date.toDateString();
      const text = today(entry.seen) ? 'Earlier today' : fmt.date(date, { weekday:'long' });
      list = el('ol', { class:'card' });
      groups.push(el('section', {}, el('h2', { text }), list));
    }
    const { title, note, tone } = observation(entry);
    const exact = exactMinutes.has(minute(entry.seen));
    if (entry.photo) {
      const button = photos.preview(entry, false);
      button.replaceChildren(button.firstChild, el('span', { class:'check-summary' },
        time(entry.seen, clock(entry.seen, exact)), el('strong', { text:title }),
        note && note !== title && el('span', { text:note })), icon('chevron-right', { size:16 }));
      list.append(el('li', { class:'with-photo ' + tone }, button));
      continue;
    }
    list.append(el('li', { class:tone + (exact ? ' exact' : '') },
      time(entry.seen, clock(entry.seen, exact)),
      el('div', {}, el('strong', { text:title }), note && note !== title && el('p', { text:note }))));
  }
  return groups;
}

let cleanup;
export default {
  mount(root) {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let data, entries = [], more = false, loading = false, saving = false, offline = false;
    let revision = 0, signature;
    let camera = store.get(preference) === 2 ? 2 : 1;
    const buttons = [1, 2].map(id => el('button', {
      type:'button', text:'Camera ' + id, 'aria-pressed':String(id === camera),
      'on:click':() => selectCamera(id),
    }));
    const selector = el('div', { class:'segmented camera-selector', role:'group', 'aria-label':'Activity camera' }, buttons);
    const refresh = navButton({ icon:'refresh', label:'Refresh activity', onClick:() => load() });
    const state = el('strong', { text:'Connecting…' });
    const contact = el('span');
    const power = el('span', { class:'power' });
    const warning = el('p', { class:'warning', role:'alert', hidden:true });
    const latest = el('div', { class:'latest', role:'status', 'aria-atomic':'true' });
    const next = el('strong');
    const pace = el('span');
    const toggle = el('button', { class:'toggle', type:'button', 'on:click':() => changeMode('enabled') });
    const schedule = el('div', { class:'schedule', hidden:true }, el('div', {}, next, pace), toggle);
    const burstStatus = el('span');
    const burstToggle = el('button', { type:'button', 'on:click':() => changeMode('burst') });
    const burst = el('div', { class:'burst', hidden:true }, burstStatus, burstToggle);
    const history = el('div', { class:'history' });
    const storage = el('p', { class:'privacy', role:'status', hidden:true });
    const older = el('button', { class:'button', type:'button', text:'Load older checks', hidden:true, 'on:click':() => load(true) });
    const pageError = el('p', { class:'warning', role:'alert', hidden:true });
    const photos = createPhotos({ root, signal, observation, denied, page:before => path('', before) });
    root.append(navbar({ title:'Activity', right:[refresh] }),
      el('main', { class:'app-content' },
        selector,
        el('div', { class:'camera' }, icon('camera', { size:23 }), el('div', {}, state, contact), power),
        warning, el('div', { class:'activity-body' },
          el('div', { class:'current-check' },
            el('section', { class:'card overview', 'aria-label':'Room camera' }, latest, schedule, burst), storage),
          el('div', { class:'past-checks' }, history, pageError, older))));

    function path(suffix = '', before) {
      const params = new URLSearchParams();
      if (camera === 2) params.set('camera', '2');
      if (before != null) params.set('before', before);
      const query = params.toString();
      return endpoint + suffix + (query ? '?' + query : '');
    }

    function denied() {
      ++revision;
      loading = refresh.disabled = older.disabled = false;
      clearView();
      state.textContent = 'Private activity';
      warning.textContent = 'Open Activity in the signed-in app or on your home PC.';
      warning.hidden = false;
    }

    function clearView() {
      photos.clear();
      data = signature = undefined;
      entries = [];
      more = false;
      for (const node of [latest, history, power, contact, storage, next, pace, burstStatus, pageError, warning]) {
        node.replaceChildren();
      }
      power.removeAttribute('title');
      schedule.hidden = burst.hidden = pageError.hidden = older.hidden = storage.hidden = warning.hidden = true;
    }

    function selectCamera(id) {
      if (id === camera || saving) return;
      ++revision; // Discard pending responses, even after switching away and back.
      loading = offline = false;
      camera = id;
      store.set(preference, id);
      buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i + 1 === id)));
      clearView();
      state.textContent = 'Connecting…';
      haptic('light');
      load();
    }

    function render() {
      if (!data) return;
      const { enabled, lastContact, nextCheck, interval, battery, archive } = data;
      const now = Date.now() / 1000;
      const stale = !lastContact || now - lastContact > interval + 60;
      state.textContent = offline ? 'Connection lost' : !lastContact ? 'Room camera'
        : stale ? 'Camera offline' : 'Room camera';
      contact.textContent = lastContact ? 'Last contact · ' + stamp(lastContact, interval === 30) : '';
      const known = battery?.present && Number.isFinite(battery.percent);
      const old = offline || !battery?.seen || now - battery.seen > interval + 60;
      const percent = known ? battery.percent + '%' : battery?.present === false ? 'No battery' : 'Battery —';
      const source = old ? 'Last' : battery.charging ? 'Charging' : battery.usb ? 'USB' : '';
      power.className = 'power' + (old ? ' past' : known && battery.percent <= 20 ? ' warning' : '');
      power.textContent = [battery && source, percent].filter(Boolean).join(' ');
      if (known) power.prepend(el('span', { class:'cell', 'aria-hidden':'true' },
        el('span', { style:{ width:battery.percent + '%' } })));
      power.title = battery?.seen ? 'Battery · ' + stamp(battery.seen) : '';

      const message = storageMessages.get(archive) || 'Photo storage status unavailable.';
      if (storage.textContent !== message) storage.textContent = message;
      storage.classList.toggle('warning', ['low_space', 'full', 'error'].includes(archive));
      storage.hidden = offline;

      schedule.hidden = false;
      next.textContent = offline ? 'Schedule unavailable' : !enabled ? 'Checks paused'
        : stale ? 'Waiting for camera' : nextCheck > now ? 'Next check · ' + stamp(nextCheck, interval === 30)
        : nextCheck && now - nextCheck > 60 ? 'Check overdue' : 'Awaiting next check';
      pace.textContent = interval === 30 ? 'Every 30 seconds' : interval === 60 ? 'Every minute' : 'Every 5 minutes';
      toggle.disabled = burstToggle.disabled = !!saving || offline;
      toggle.replaceChildren(icon(enabled ? 'pause' : 'play', { size:17, strokeWidth:3 }),
        saving === 'enabled' ? 'Saving…' : enabled ? 'Pause' : 'Resume');
      burst.hidden = !enabled || typeof data.burstQueued !== 'boolean';
      burstStatus.textContent = data.burstQueued ? 'Starts at next check' : interval === 30
        ? 'Until ' + stamp(data.burstUntil, true) : 'Faster checks';
      burstToggle.textContent = saving === 'burst' ? 'Saving…' : inBurst(data) ? 'End 30s mode' : '30s for 10 min';

      // Avoid rebuilding the timeline and announcing the same observation on every poll.
      older.hidden = !more || !entries.length;
      const change = JSON.stringify([new Date().toDateString(), enabled, interval, more, entries]);
      if (change === signature) return;
      signature = change;
      photos.update(camera, entries, more);
      const [entry, ...earlier] = entries;
      const exactMinutes = new Set();
      for (let i = 1; i < entries.length; i++) {
        const m = minute(entries[i].seen);
        if (m === minute(entries[i-1].seen)) exactMinutes.add(m);
      }
      if (entry) {
        const { title, note, tone } = observation(entry);
        const sample = el('div', { class:'sample ' + tone }, 'Latest check · ',
          time(entry.seen, stamp(entry.seen, exactMinutes.has(minute(entry.seen)) || interval === 30)));
        latest.replaceChildren();
        if (entry.photo) latest.append(photos.preview(entry, true));
        else if (entry.photo === false) sample.append(' · No photo');
        latest.append(sample, el('h2', { text:title }));
        if (note && note !== title) latest.append(el('p', { text:note }));
      } else {
        latest.replaceChildren(el('h2', { text:'No checks yet' }),
          el('p', { text:enabled ? 'The first observation will appear here.' : 'Resume to start checking the room.' }));
      }
      history.replaceChildren(...historyGroups(earlier, exactMinutes, photos));
    }

    async function load(paging = false) {
      if (signal.aborted || loading || saving || document.hidden) return;
      const current = ++revision;
      loading = refresh.disabled = older.disabled = true;
      if (paging) older.textContent = 'Loading…';
      try {
        const page = await api(path('', paging ? entries.at(-1).seen : null), { signal });
        if (signal.aborted || current !== revision) return;
        if (paging) {
          entries.push(...page.entries);
          more = page.more;
          pageError.hidden = true;
        } else {
          // Keep loaded pages only if they still overlap the first page.
          const end = entries.findIndex(item => item.seen === page.entries.at(-1)?.seen);
          if (page.more && end !== -1) entries = page.entries.concat(entries.slice(end + 1));
          else {
            entries = page.entries;
            more = page.more;
            pageError.hidden = true;
          }
          data = page;
          offline = false;
          warning.hidden = true;
        }
        render();
      } catch (error) {
        if (signal.aborted || current !== revision) return;
        if (error.status === 401 || error.status === 403) {
          denied();
        } else if (paging) {
          pageError.textContent = 'Couldn’t load older checks. Try again.';
          pageError.hidden = false;
        } else {
          offline = true;
          state.textContent = 'Connection lost';
          warning.textContent = data ? 'Showing saved checks. Reconnecting…' : 'Can’t reach Activity. Retrying…';
          warning.hidden = false;
          render();
        }
      } finally {
        if (current === revision) {
          loading = refresh.disabled = older.disabled = false;
          older.textContent = 'Load older checks';
        }
      }
    }

    async function changeMode(control) {
      if (saving || !data || offline) return;
      const temporary = control === 'burst';
      if (temporary && (!data.enabled || typeof data.burstQueued !== 'boolean')) return;
      const enabled = temporary ? !inBurst(data) : !data.enabled;
      ++revision; // A refresh that began before the change must not overwrite it.
      loading = false;
      saving = control;
      for (const button of buttons) button.disabled = true;
      refresh.disabled = older.disabled = true;
      render();
      try {
        await api(path('/' + control), { method:'POST', body:{ enabled }, signal });
        if (signal.aborted) return;
        haptic('light');
      } catch {
        if (signal.aborted) return;
        // A lost response doesn't tell us whether the change reached the PC.
        warning.textContent = 'Couldn’t confirm the change. Checking again…';
        warning.hidden = false;
        offline = true;
      } finally {
        if (!signal.aborted) {
          saving = refresh.disabled = older.disabled = false;
          for (const button of buttons) button.disabled = false;
          const expected = revision + 1;
          await load();
          if (!signal.aborted && expected === revision && !offline && data
              && (temporary ? inBurst(data) : data.enabled) !== enabled) {
            warning.textContent = temporary ? 'Couldn’t change the check interval. Try again.'
              : enabled ? 'Couldn’t resume checks. Try again.' : 'Couldn’t pause checks. Try again.';
            warning.hidden = false;
          }
        }
      }
    }

    const resume = () => load();
    document.addEventListener('visibilitychange', resume, { signal });
    window.addEventListener('jakesdata:foreground', resume, { signal });
    window.addEventListener('jakesdata:online', resume, { signal });
    const timer = setInterval(resume, 15000);
    cleanup = () => { clearInterval(timer); lifetime.abort(); };
    load();
  },
  unmount() { cleanup?.(); cleanup = null; },
};
