// Shelf Check is a separate service on the PC. Only display results for the
// exact frame being shown. Shopping list changes require an explicit tap.
import { api, el, haptic, icon, navbar, navButton, toast } from '../../kit.js';

const STALE = 150;
const DAY = 86400;
const normalize = name => name.trim().toLowerCase();
const age = seconds => Math.max(0, Date.now() / 1000 - seconds);
function time(seconds) {
  if (!seconds) return '';
  const d = new Date(seconds * 1000);
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, { ...(today ? {} : { month:'short', day:'numeric' }), hour:'numeric', minute:'2-digit' });
}

// Keep the last frame in each camera's own panel. A slow response can only
// update its own image, charge level and results, even during a quick switch.
function cameraPanel(id, title, nav, signal) {
  const endpoint = '/api/' + id;
  const status = el('span', { class:'camera-state', text:'Connecting…' });
  const meter = el('span', { class:'level' });
  const percent = el('strong');
  const power = el('span', { class:'power' }, el('span', { class:'cell', 'aria-hidden':'true' }, meter), percent);
  const caption = el('span');
  const batteryTime = el('span');
  const photo = el('button', { class:'photo', hidden:true, type:'button', 'aria-label':'View full photo', disabled:true });
  const placeholder = el('div', { class:'placeholder' }, icon('camera', { size:34 }), el('span', { text:'Loading shelf…' }));
  const problem = el('p', { class:'problem', role:'status', hidden:true });
  const heading = el('h2', { text:'On this shelf' });
  const list = el('ul', { class:'card shelf-items' });
  const note = el('p', { class:'hint', role:'status' });
  const results = el('section', { class:'results', hidden:true }, heading, list, note);
  const shopping = el('button', { class:'open-list', type:'button', 'on:click':()=>nav.go('#/grocery') },
    'Open Groceries', icon('chevron-right', { size:18 }));
  const viewer = el('dialog', { class:'viewer', 'aria-label':`Full ${id} photo` });
  const close = el('button', { type:'button', text:'Done', 'on:click':()=>viewer.close() });
  viewer.addEventListener('click', event => { if (event.target === viewer) viewer.close(); });
  photo.onclick = () => {
    const img = photo.querySelector('img');
    if (!img) return;
    viewer.replaceChildren(close, img.cloneNode());
    viewer.showModal();
  };
  const refresh = navButton({ icon:'refresh', label:`Refresh ${id}`, onClick:()=>load(true) });
  const panel = el('section', { id:'shelf-' + id, 'aria-label':title, hidden:true },
    el('div', { class:'camera-strip' }, status, power), problem,
    el('div', { class:'scene' }, photo, placeholder),
    el('div', { class:'times' }, caption, batteryTime),
    results, shopping);

  let displayed = 0, loading = false, data, loadedList = false;
  let groceries = new Map(), pending = new Set(), signature = '';
  function showPower(b) {
    const stale = !b?.seen || age(b.seen) > STALE;
    const paused = id === 'cupboard' && !stale && b?.usb;
    const value = b?.present && Number.isFinite(b.percent) ? b.percent : null;
    const low = value !== null && value <= 20;
    const labels = { starting:'Starting', waiting:'Waiting for darkness', armed:'Watching for light',
      open:'Shelf lit', error:'Check camera' };
    status.textContent = !b ? 'Waiting for camera' : stale ? 'Camera offline'
      : paused ? 'Photos paused on USB' : labels[b.light] || 'Connected';
    status.className = 'camera-state' + (stale || paused || b?.light === 'error' ? ' muted' : '');
    if (!displayed) {
      placeholder.lastChild.textContent = !paused ? 'Waiting for the first photo'
        : !b.present ? 'Connect a battery to use the cupboard camera.'
        : 'Unplug USB, aim at the lit shelf for 4 seconds, then close the door.';
    }
    power.className = 'power' + (stale ? ' muted' : low ? ' low' : '');
    meter.style.width = (value ?? 0) + '%';
    const label = value === null ? (b?.present === false ? 'No battery' : '—') : value + '%';
    const state = b?.charging ? 'Charging' : b?.usb ? 'USB' : low ? 'Low' : '';
    percent.textContent = [stale && b ? 'Last' : state, label].filter(Boolean).join(' ');
    batteryTime.textContent = b?.seen ? 'Battery · ' + time(b.seen) : '';
  }
  function renderItems() {
    if (!data) return;
    const v = data.vision;
    const reported = v?.status === 'waiting';
    const current = displayed > 0 && data.seen === displayed && v?.seen === displayed && data.source === 'Camera';
    const ready = current && v?.status === 'ready';
    const stale = current && age(displayed) > DAY;
    const rows = (v?.items || []).filter(i => reported ? i.source === 'user'
      : ready && i.source === 'camera' && i.seen === displayed);
    const saved = (data.buy || []).filter(name => !rows.some(i => normalize(i.name) === normalize(name)));
    const sig = JSON.stringify([rows,saved,reported,ready,stale,current,v?.status,displayed,data.source,
      [...groceries], [...pending],loadedList]);
    if (sig === signature) return;
    signature = sig;
    heading.textContent = reported && rows.length ? 'You reported' : 'On this shelf';
    const explanations = {
      analyzing:'Checking the new photo…', waiting:'Waiting for an automatic shelf photo.',
      uncertain:'The camera couldn’t get a clear view of this shelf.',
      error:'The shelf check is unavailable. The next photo will try again.',
    };
    note.textContent = reported ? explanations.waiting : data.source === 'Upload' ? 'Waiting for the next camera photo.'
      : stale ? 'This photo is more than a day old.' : ready ? 'Add items to Groceries with +. The camera can only see what’s in the frame.'
      : explanations[v?.status] || (data.seen ? 'Waiting for a matching shelf check.' : 'Waiting for the first photo.');
    const row = (name, label, tone) => {
      const key = normalize(name);
      const inList = groceries.has(key);
      const action = inList ? el('span', { class:'listed', text:groceries.get(key) ? 'In cart' : 'On list' })
        : el('button', { class:'add', type:'button', 'aria-label':'Add ' + name + ' to Groceries',
          disabled:pending.has(key) || stale, 'on:click':()=>add(name) }, icon('plus', { size:21 }));
      return el('li', {}, el('span', { class:'name', text:name }), el('span', { class:'result ' + tone, text:label }), action);
    };
    list.replaceChildren(...rows.map(i => {
      const labels = reported ? { present:'In stock', missing:'Out of stock' } : { present:'Seen', missing:'Not seen' };
      return row(i.name, labels[i.state] || 'Unclear', stale ? '' : i.state);
    }), ...saved.map(name => row(name, 'Shelf list', '')));
    list.hidden = !list.childElementCount;
    results.hidden = !displayed && list.hidden;
  }
  async function readGroceries() {
    const result = await api('/api/grocery', { signal });
    groceries = new Map(result.items.map(i => [normalize(i.name), !!i.got]));
    loadedList = true;
  }
  async function add(name) {
    const key = normalize(name);
    if (pending.has(key)) return;
    pending.add(key);
    renderItems();
    try {
      await readGroceries();
      if (signal.aborted) return;
      if (groceries.has(key)) return toast('Already in Groceries');
      await api('/api/grocery', { method:'POST', body:{ name }, signal });
      groceries.set(key, false);
      if (!signal.aborted) { haptic('success'); toast('Added to Groceries'); }
    } catch { if (!signal.aborted) toast('Couldn’t add item. Check Groceries.', { kind:'error' }); }
    finally { pending.delete(key); if (!signal.aborted) renderItems(); }
  }
  async function load(force = false) {
    if (loading || document.hidden || signal.aborted) return;
    loading = true;
    refresh.disabled = true;
    try {
      const next = await api(endpoint, { signal });
      if (signal.aborted) return;
      if (next.seen && next.seen !== displayed) {
        const img = el('img', { alt:`Latest ${id} shelf`, src:endpoint + '/photo?v=' + encodeURIComponent(next.seen) });
        await img.decode();
        if (signal.aborted) return;
        photo.replaceChildren(img);
      }
      displayed = next.seen;
      data = next;
      if (!displayed) photo.replaceChildren();
      placeholder.hidden = !!displayed;
      photo.hidden = photo.disabled = !displayed;
      caption.textContent = displayed ? 'Photo · ' + time(displayed) : '';
      problem.hidden = true;
      showPower(next.battery);
      renderItems();
      if (force || !loadedList) {
        await readGroceries().catch(() => {});
        if (!signal.aborted) renderItems();
      }
    } catch {
      if (signal.aborted) return;
      status.textContent = 'Disconnected';
      status.className = 'camera-state muted';
      power.className = 'power muted';
      problem.textContent = displayed ? 'Showing the last check. Reconnecting…' : 'Shelf Check is unavailable. Retrying…';
      problem.hidden = false;
      if (!displayed) placeholder.lastChild.textContent = 'No photo available';
    } finally { loading = false; refresh.disabled = false; }
  }

  const button = el('button', {
    type:'button', text:title, 'aria-controls':panel.id,
    'on:click':() => {
      if (!panel.hidden) return;
      haptic('light');
      nav.replace('#/cameras/' + id);
    },
  });
  function select(selected) {
    panel.hidden = refresh.hidden = !selected;
    button.setAttribute('aria-pressed', String(selected));
    if (!selected && viewer.open) viewer.close();
  }
  return { id, button, panel, viewer, refresh, load, select };
}

let selectCamera, cleanup;
export default {
  mount(root, { sub, nav }) {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const views = [
      cameraPanel('fridge', 'Fridge', nav, signal),
      cameraPanel('cupboard', 'Cupboard', nav, signal),
    ];
    const picker = el('div', { class:'segmented camera-picker', role:'group', 'aria-label':'Camera' },
      views.map(v => v.button));
    root.append(navbar({ title:'Cameras', right:views.map(v => v.refresh) }),
      el('main', { class:'app-content' }, picker, views.map(v => v.panel)),
      ...views.map(v => v.viewer));

    let active;
    selectCamera = id => {
      active = views.find(v => v.id === id) || views[0];
      for (const view of views) view.select(view === active);
      active.load(true);
    };
    selectCamera(sub);
    const resume = () => active.load(true);
    document.addEventListener('visibilitychange', resume, { signal });
    window.addEventListener('jakesdata:foreground', resume, { signal });
    window.addEventListener('jakesdata:online', resume, { signal });
    const timer = setInterval(() => active.load(), 5000);
    cleanup = () => {
      clearInterval(timer);
      lifetime.abort();
      for (const view of views) view.select(false);
    };
  },
  route(sub) { selectCamera?.(sub); },
  unmount() { cleanup?.(); cleanup = selectCamera = null; },
};
