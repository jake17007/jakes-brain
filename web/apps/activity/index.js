// Each check is a single observation. Don't infer identity or fill gaps between checks.
import { api, el, fmt, haptic, icon, navbar, navButton } from '../../kit.js';

const endpoint = '/api/activity';
const today = seconds => new Date(seconds * 1000).toDateString() === new Date().toDateString();
const stamp = seconds => today(seconds) ? fmt.time(seconds * 1000) : fmt.date(seconds * 1000, { time:true });
const time = (seconds, text) => el('time', { datetime:new Date(seconds * 1000).toISOString(), text });

function observation(entry) {
  if (entry.status === 'analyzing') return { title:'Analyzing…', tone:'pending' };
  if (entry.status !== 'ready') return { title:'Analysis failed', tone:'warning' };
  const fallback = { person:'One person visible', multiple:'Multiple people visible', empty:'No one visible' };
  const tone = entry.presence === 'empty' ? 'absent' : fallback[entry.presence] ? 'present' : 'uncertain';
  return { title:entry.activity || fallback[entry.presence] || 'Unclear', note:entry.description, tone };
}

function historyGroups(entries) {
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
    list.append(el('li', { class:tone },
      time(entry.seen, fmt.time(date)),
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
    const refresh = navButton({ icon:'refresh', label:'Refresh activity', onClick:() => load() });
    const state = el('strong', { text:'Connecting…' });
    const contact = el('span');
    const power = el('span', { class:'power' });
    const warning = el('p', { class:'warning', role:'alert', hidden:true });
    const latest = el('div', { class:'latest', role:'status', 'aria-atomic':'true' });
    const next = el('strong');
    const pace = el('span');
    const toggle = el('button', { class:'toggle', type:'button', 'on:click':changeMode });
    const schedule = el('div', { class:'schedule', hidden:true }, el('div', {}, next, pace), toggle);
    const history = el('div', { class:'history' });
    const older = el('button', { class:'button', type:'button', text:'Load older checks', hidden:true, 'on:click':() => load(true) });
    const pageError = el('p', { class:'warning', role:'alert', hidden:true });
    root.append(navbar({ title:'Activity', right:[refresh] }),
      el('main', { class:'app-content' },
        el('div', { class:'camera' }, icon('camera', { size:23 }), el('div', {}, state, contact), power),
        warning, el('section', { class:'card overview', 'aria-label':'Room camera' }, latest, schedule),
        el('p', { class:'privacy' }, 'Checks run on your PC. This journal keeps no photos.'),
        history, pageError, older));

    function render() {
      if (!data) return;
      const { enabled, lastContact, nextCheck, interval, battery } = data;
      const now = Date.now() / 1000;
      const stale = !lastContact || now - lastContact > interval + 60;
      state.textContent = offline ? 'Connection lost' : !lastContact ? 'Room camera'
        : stale ? 'Camera offline' : 'Room camera';
      contact.textContent = lastContact ? 'Last contact · ' + stamp(lastContact) : '';
      const known = battery?.present && Number.isFinite(battery.percent);
      const old = offline || !battery?.seen || now - battery.seen > interval + 60;
      const percent = known ? battery.percent + '%' : battery?.present === false ? 'No battery' : 'Battery —';
      const source = old ? 'Last' : battery.charging ? 'Charging' : battery.usb ? 'USB' : '';
      power.className = 'power' + (old ? ' past' : known && battery.percent <= 20 ? ' warning' : '');
      power.textContent = [battery && source, percent].filter(Boolean).join(' ');
      if (known) power.prepend(el('span', { class:'cell', 'aria-hidden':'true' },
        el('span', { style:{ width:battery.percent + '%' } })));
      power.title = battery?.seen ? 'Battery · ' + stamp(battery.seen) : '';

      schedule.hidden = false;
      next.textContent = offline ? 'Schedule unavailable' : !enabled ? 'Checks paused'
        : stale ? 'Waiting for camera' : nextCheck > now ? 'Next check · ' + stamp(nextCheck)
        : nextCheck && now - nextCheck > 60 ? 'Check overdue' : 'Awaiting next check';
      pace.textContent = 'Every ' + Math.round(interval / 60) + ' minutes';
      toggle.disabled = saving || offline;
      toggle.replaceChildren(icon(enabled ? 'pause' : 'play', { size:17, strokeWidth:3 }),
        saving ? 'Saving…' : enabled ? 'Pause' : 'Resume');

      // Avoid rebuilding the timeline and announcing the same observation on every poll.
      older.hidden = !more || !entries.length;
      const change = JSON.stringify([new Date().toDateString(), enabled, entries]);
      if (change === signature) return;
      signature = change;
      const [entry, ...earlier] = entries;
      if (entry) {
        const { title, note, tone } = observation(entry);
        latest.replaceChildren(el('div', { class:'sample ' + tone }, 'Latest check · ', time(entry.seen, stamp(entry.seen))),
          el('h2', { text:title }));
        if (note && note !== title) latest.append(el('p', { text:note }));
      } else {
        latest.replaceChildren(el('h2', { text:'No checks yet' }),
          el('p', { text:enabled ? 'The first observation will appear here.' : 'Resume to start checking the room.' }));
      }
      history.replaceChildren(...historyGroups(earlier));
    }

    async function load(paging = false) {
      if (signal.aborted || loading || saving || document.hidden) return;
      const current = ++revision;
      loading = refresh.disabled = older.disabled = true;
      if (paging) older.textContent = 'Loading…';
      try {
        const cursor = paging ? '?before=' + entries.at(-1).seen : '';
        const page = await api(endpoint + cursor, { signal });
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
          data = signature = undefined;
          entries = [];
          latest.replaceChildren();
          history.replaceChildren();
          power.replaceChildren();
          power.removeAttribute('title');
          contact.textContent = '';
          state.textContent = 'Private activity';
          schedule.hidden = pageError.hidden = older.hidden = true;
          warning.textContent = 'Open Activity in the signed-in app or on your home PC.';
          warning.hidden = false;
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

    async function changeMode() {
      if (saving || !data || offline) return;
      const enabled = !data.enabled;
      ++revision; // A refresh that began before the change must not overwrite it.
      loading = false;
      saving = refresh.disabled = older.disabled = true;
      render();
      try {
        const result = await api(endpoint + '/enabled', { method:'POST', body:{ enabled }, signal });
        if (signal.aborted) return;
        data.enabled = result.enabled;
        if (!data.enabled) data.nextCheck = 0;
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
          render();
          await load();
          if (!signal.aborted && !offline && data && data.enabled !== enabled) {
            warning.textContent = enabled ? 'Couldn’t resume checks. Try again.' : 'Couldn’t pause checks. Try again.';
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
