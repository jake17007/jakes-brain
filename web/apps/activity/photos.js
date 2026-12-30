// The receiver serves the original frame and a small preview in sensor orientation.
// The two USB-up cameras are rotated for display in CSS. Nothing is saved on the phone.
import { api, el, holdReload, icon, releaseReload } from '../../kit.js';

const day = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric' });
const clock = new Intl.DateTimeFormat(undefined, { hour:'numeric', minute:'2-digit', second:'2-digit' });
const short = new Intl.DateTimeFormat(undefined, { hour:'numeric', minute:'2-digit' });
const timestamp = seen => day.format(seen*1000) + ' · ' + clock.format(seen*1000);
const available = e => e.photo === true && Number.isSafeInteger(e.seen) && e.seen > 0;

export function createPhotos({ root, signal, observation, page, denied }) {
  let camera, timeline = [], hasMore = false;
  let photos = [], selected, before, paging, swipe;
  const previews = new Map(), stripButtons = new Map(), full = new Map();
  const button = (name, label, fn, ...content) => el('button', {
    class:'photo-' + name, type:'button', 'aria-label':label, 'on:click':fn,
  }, ...content);
  const heading = el('div', { class:'photo-heading', 'aria-live':'polite' });
  const latest = button('latest', 'Latest photo', () => choose(photos[0]), 'Latest');
  const done = button('close', 'Close photos', close, icon('close'));
  const stage = el('div', { class:'photo-stage' });
  const caption = el('div', { class:'photo-caption' });
  const strip = el('div', { class:'photo-strip', role:'group', 'aria-label':'Choose a time' });
  const message = el('span', { class:'photo-message', role:'status' });
  const older = button('older', 'Older photo', () => move(1), icon('chevron-left'), 'Older');
  const newer = button('newer', 'Newer photo', () => move(-1), 'Newer', icon('chevron-right'));
  const back = button('back', 'One hour earlier', () => move(1, true), '−1 hr');
  const forward = button('forward', 'One hour later', () => move(-1, true), '+1 hr');
  const dialog = el('dialog', { class:'photo-viewer', 'aria-label':'Activity photos' },
    el('div', { class:'photo-header' }, done, heading, latest),
    stage, caption, strip, message,
    el('div', { class:'photo-controls' }, older, back, forward, newer));
  root.append(dialog);

  function image(seen, thumb, lazy = false) {
    const src = '/api/activity/photo?' + (camera === 2 ? 'camera=2&' : '') +
      'seen=' + seen + (thumb ? '&size=thumb' : '');
    return el('img', { alt:'', draggable:'false', decoding:'async', loading:lazy ? 'lazy' : 'eager',
      'on:error':event => {
        const img = event.currentTarget;
        img.hidden = true;
        if (img.parentNode === stage) showError(seen);
      }, src });
  }

  function preview(entry, primary) {
    const seen = entry.seen;
    const cached = previews.get(seen);
    const label = 'Open photo · ' + timestamp(seen) + ' · ' + observation(entry).title;
    if (cached && cached.classList.contains('latest-photo') === primary && !cached.querySelector('img').hidden) {
      cached.setAttribute('aria-label', label);
      return cached;
    }
    const img = image(seen, !primary, !primary);
    const frame = el('span', { class:'check-frame' }, icon('image', { size:20 }), img);
    const tile = el('button', { class:primary ? 'latest-photo' : 'check-photo',
      type:'button', 'aria-haspopup':'dialog', 'aria-label':label, 'on:click':() => open(seen) }, frame);
    if (primary) {
      img.alt = 'Camera ' + camera + ' at ' + timestamp(seen);
      tile.append(el('span', { class:'browse-photos' }, icon('image', { size:16 }), 'Browse photos'));
    }
    previews.set(seen, tile);
    return tile;
  }

  function open(seen) {
    if (dialog.open || !timeline.some(e => e.seen === seen && available(e))) return;
    photos = timeline.filter(available);
    before = hasMore ? timeline.at(-1).seen : null;
    holdReload('activity-photos');
    dialog.showModal();
    choose(photos.find(e => e.seen === seen));
  }

  function close() {
    paging?.abort();
    paging = swipe = selected = before = null;
    photos = [];
    if (dialog.open) {
      dialog.close();
      releaseReload('activity-photos');
    }
    stage.replaceChildren();
    heading.replaceChildren();
    caption.replaceChildren();
    strip.replaceChildren();
    stripButtons.clear();
    full.clear();
    message.textContent = '';
  }

  function clear() {
    close();
    timeline = [];
    previews.clear();
  }

  function update(id, entries, more) {
    camera = id;
    timeline = entries;
    hasMore = more;
    const visible = new Set(entries.filter(available).map(e => e.seen));
    for (const key of previews.keys()) if (!visible.has(key)) previews.delete(key);
    if (!dialog.open) return;
    // Keep the user's place when a new check arrives or analysis finishes.
    const byTime = new Map(photos.map(e => [e.seen, e]));
    for (const e of entries) {
      if (available(e)) byTime.set(e.seen, e);
      else byTime.delete(e.seen);
    }
    if (!byTime.has(selected)) return close();
    photos = [...byTime.values()].sort((a, b) => b.seen - a.seen);
    paint(false);
  }

  function choose(entry) {
    if (!entry || !dialog.open) return;
    paging?.abort();
    paging = null;
    message.textContent = '';
    selected = entry.seen;
    paint(true);
  }

  function controls(index) {
    newer.disabled = latest.disabled = forward.disabled = index <= 0;
    older.disabled = back.disabled = !!paging || (index === photos.length - 1 && !before);
  }

  function showError(seen) {
    if (!dialog.open || selected !== seen) return;
    full.delete(seen);
    const retry = button('retry', 'Retry photo', () => paint(true), 'Try again');
    stage.replaceChildren(el('div', { class:'photo-error' }, 'Photo unavailable', retry));
  }

  function paint(changed) {
    const index = photos.findIndex(e => e.seen === selected);
    const { title, note } = observation(photos[index]);
    heading.replaceChildren(el('strong', { text:'Camera ' + camera }),
      el('time', { datetime:new Date(selected * 1000).toISOString(), text:timestamp(selected) }));
    caption.replaceChildren(el('strong', { text:title }));
    if (note && note !== title) caption.append(el('span', { text:note }));
    controls(index);
    if (changed) {
      // Retain just the current full-resolution frame and its immediate neighbors in memory.
      const nearby = [photos[index], photos[index+1], photos[index-1]].filter(Boolean);
      for (const key of full.keys()) if (!nearby.some(e => e.seen === key)) full.delete(key);
      for (const { seen } of nearby) {
        if (!full.has(seen)) full.set(seen, image(seen, false));
      }
      const img = full.get(selected);
      img.alt = 'Camera ' + camera + ' · ' + timestamp(selected);
      if (img.hidden) showError(selected);
      else stage.replaceChildren(img);
    }
    filmstrip(index, changed);
  }

  function filmstrip(index, changed) {
    // Left to right is chronological. Reuse the strip while stepping through adjacent photos.
    const current = stripButtons.get(selected);
    const rebuild = !current || photos.slice(Math.max(0, index-5), index+6)
      .some(entry => !stripButtons.has(entry.seen));
    if (rebuild) {
      const range = photos.slice(Math.max(0, index-13), index+14).reverse();
      const next = new Map();
      for (const entry of range) {
        const { seen } = entry;
        const tile = stripButtons.get(seen) || button('tile', timestamp(seen),
          () => choose(entry), image(seen, true, true), el('span', { text:short.format(seen * 1000) }));
        next.set(seen, tile);
      }
      stripButtons.clear();
      for (const [key, tile] of next) stripButtons.set(key, tile);
      strip.replaceChildren(...next.values());
    }
    for (const [key, tile] of stripButtons) tile.setAttribute('aria-pressed', String(key === selected));
    const active = stripButtons.get(selected);
    if (changed || rebuild) strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth)/2;
  }

  async function move(direction, hour = false) {
    if (selected == null || (direction > 0 && older.disabled) || (direction < 0 && newer.disabled)) return;
    const target = selected - direction * 3600;
    const index = photos.findIndex(e => e.seen === selected);
    if (direction < 0) {
      const next = hour ? photos.findLast(e => e.seen >= target) ?? photos[0] : photos[index-1];
      return choose(next);
    }
    // Request metadata only at a page boundary. Never fetch an entire day of full-size photos.
    const request = paging = new AbortController();
    let pages = 0;
    try {
      while (before && pages++ < 4 && (hour ? photos.at(-1).seen > target : photos.at(-1).seen === selected)) {
        message.textContent = 'Loading older photos…';
        controls(index);
        const previous = await api(page(before), { signal:request.signal });
        if (request.signal.aborted || !dialog.open) return;
        const end = previous.entries.at(-1)?.seen;
        const edge = photos.at(-1).seen;
        photos.push(...previous.entries.filter(e => available(e) && e.seen < edge));
        before = previous.more && end && end < before ? end : null;
      }
      const next = hour ? photos.find(e => e.seen <= target) ?? photos.at(-1)
        : photos.find(e => e.seen < selected);
      if (next && next.seen !== selected) choose(next);
      else message.textContent = before ? 'No photos here. Tap Older to keep looking.' : 'First saved photo';
    } catch (error) {
      if (request.signal.aborted) return;
      if (error.status === 401 || error.status === 403) denied();
      else message.textContent = 'Couldn’t load older photos. Try again.';
    } finally {
      if (paging === request) {
        paging = null;
        controls(photos.findIndex(e => e.seen === selected));
      }
    }
  }

  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  document.addEventListener('keydown', event => {
    if (!dialog.open || event.metaKey || event.altKey || event.ctrlKey) return;
    if (event.key === 'Escape') close();
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') move(event.key === 'ArrowLeft' ? 1 : -1, event.shiftKey);
    else return;
    event.preventDefault();
  }, { signal });
  stage.addEventListener('touchstart', event => { swipe = event.touches.length === 1 ? event.touches[0] : null; }, { passive:true });
  stage.addEventListener('touchcancel', () => { swipe = null; });
  stage.addEventListener('touchend', event => {
    if (!swipe || event.touches.length) return;
    const end = event.changedTouches[0];
    const dx = end.clientX - swipe.clientX, dy = end.clientY - swipe.clientY;
    swipe = null;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx > 0 ? 1 : -1);
  }, { passive:true });
  signal.addEventListener('abort', clear, { once:true });
  return { preview, update, clear };
}
