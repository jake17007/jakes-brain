// The Dashboard's net-worth chart: plain SVG drawn at the box's real pixel size (the app redraws
// it on resize). Three ranges:
//   goal  — from the first balance to the goal's target date: the dashed plan line from the
//           goal's start to its target, and the net-worth line so far
//   year  — the last 12 months and the next 45 days
//   month — the last 30 days and the next 7
// The goal's plan line is drawn in every range, so the scale always reaches up to it.
// Hover (or focus + arrow keys) moves a crosshair with a readout; a hidden table carries the same
// numbers for a screen reader.
import { el, fmt } from '../../kit.js';

const NS = 'http://www.w3.org/2000/svg';
const DAY = 86_400_000;

export function node(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) if (value != null) n.setAttribute(key, String(value));
  if (text != null) n.textContent = text;
  return n;
}

// Days since the epoch for a 'YYYY-MM-DD', and back.
export const dayNum = (date) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY);
export const dayKey = (n) => new Date(n * DAY).toISOString().slice(0, 10);
export const asDate = (n) => new Date(`${dayKey(n)}T12:00:00`);

// The straight line from the goal's start to its target, read at day n.
export function planAt(goal, n) {
  const a = dayNum(goal.start_date);
  const b = dayNum(goal.target_date);
  if (b <= a || n >= b) return goal.target_value;
  if (n <= a) return goal.start_value;
  return goal.start_value + ((goal.target_value - goal.start_value) * (n - a)) / (b - a);
}

const trim = (x) => String(Math.round(x * 10) / 10);
export function money(value) {
  return `${value < 0 ? '−' : ''}$${Math.abs(Math.round(value)).toLocaleString('en-US')}`;
}
export function compact(value) {
  const a = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  if (a >= 1e6) return `${sign}$${trim(a / 1e6)}M`;
  if (a >= 1e4) return `${sign}$${Math.round(a / 1e3)}K`;
  if (a >= 1e3) return `${sign}$${trim(a / 1e3)}K`;
  return `${sign}$${Math.round(a)}`;
}

// 1, 2, 2.5 or 5 times a power of ten, at or above `raw`.
export function niceStep(raw) {
  const power = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  const unit = raw / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * power;
}

export function xTicks(x0, x1, plotW, fontPx) {
  const room = Math.max(2, Math.floor(plotW / (fontPx * 7.5)));
  const months = [];
  const d = asDate(x0);
  d.setDate(1);
  for (d.setMonth(d.getMonth() + 1); dayNum(fmt.dayKey(d)) <= x1; d.setMonth(d.getMonth() + 1)) months.push(dayNum(fmt.dayKey(d)));
  if (months.length >= 2) {
    // Whole months, thinned to quarters / half years / Januaries until they fit.
    let every = 1;
    for (const candidate of [1, 3, 6, 12]) {
      every = candidate;
      if (months.filter((n) => asDate(n).getMonth() % candidate === 0).length <= room) break;
    }
    let kept = months.filter((n) => asDate(n).getMonth() % every === 0);
    if (every === 12) {
      // One tick a year: the year alone, and every second or third one when even those crowd.
      const skip = Math.ceil(kept.length / Math.max(room, 2));
      kept = kept.filter((n, i) => (kept.length - 1 - i) % skip === 0);
      return kept.map((n) => ({ n, label: String(asDate(n).getFullYear()) }));
    }
    return kept.map((n, i) => {
      const date = asDate(n);
      const label = date.toLocaleString(undefined, { month: 'short' });
      return { n, label: i === 0 || date.getMonth() === 0 ? `${label} ${date.getFullYear()}` : label };
    });
  }
  const span = x1 - x0;
  const gap = [1, 2, 7, 14, 30].find((g) => span / g <= room) || 30;
  const out = [];
  for (let n = x1; n >= x0; n -= gap) out.unshift({ n, label: asDate(n).toLocaleString(undefined, { month: 'short', day: 'numeric' }) });
  return out;
}

export function drawWorth(box, { points, goal, today, view }) {
  box.replaceChildren();
  const W = Math.floor(box.clientWidth);
  const H = Math.floor(box.clientHeight);
  if (W < 160 || H < 110 || !points.length) return;
  const fontPx = parseFloat(getComputedStyle(box).fontSize) || 13;
  const tN = dayNum(today);
  const all = points.map((p) => ({ n: dayNum(p.date), v: p.value }));
  const goalView = view === 'goal' && goal;
  // In a short chart fewer lines on the money axis, so their labels never crowd (two text heights apart).
  const room = Math.max(2, Math.floor((H - Math.ceil(fontPx * 2.1) - Math.ceil(fontPx * 2)) / (fontPx * 2)));

  let pts = all;
  let x0;
  let x1;
  let yLo;
  let yHi;
  let step;
  if (goalView) {
    x0 = Math.min(all[0].n, dayNum(goal.start_date));
    x1 = Math.max(dayNum(goal.target_date), tN);
    const lo = Math.min(0, goal.start_value, ...all.map((p) => p.v));
    const hi = Math.max(goal.target_value, ...all.map((p) => p.v));
    step = niceStep((hi - Math.min(0, lo)) / Math.min(5, room));
    yLo = lo < 0 ? lo - (hi - lo) * 0.035 : 0;
    yHi = hi;
  } else {
    const from = tN - (view === 'month' ? 30 : 365);
    pts = all.filter((p) => p.n >= from);
    if (!pts.length) pts = all.slice(-1);
    x0 = pts[0].n;
    x1 = Math.max(tN, pts[pts.length - 1].n) + (view === 'month' ? 7 : 45);
    const inView = pts.map((p) => p.v);
    if (goal) {
      // The stretch of the plan line inside this range sets the scale too.
      const a = Math.max(x0, dayNum(goal.start_date));
      const b = Math.min(x1, dayNum(goal.target_date));
      if (b > a) inView.push(planAt(goal, a), planAt(goal, b));
    }
    const lo = Math.min(...inView);
    const hi = Math.max(...inView);
    const span = hi - lo || Math.max(1, Math.abs(hi) * 0.1);
    step = niceStep(span / Math.min(3, room));
    yLo = Math.floor((lo - span * 0.1) / step) * step;
    yHi = Math.ceil((hi + span * 0.1) / step) * step;
  }
  const ticks = [];
  for (let v = Math.ceil(yLo / step) * step; v <= yHi + step * 1e-6; v += step) ticks.push(Math.abs(v) < step * 1e-6 ? 0 : v);
  const tickText = (v) => (step < 1000 ? money(v) : compact(v));

  const widest = Math.max(...ticks.map((v) => tickText(v).length));
  const pad = { l: Math.ceil(widest * fontPx * 0.62) + 12, r: Math.ceil(fontPx * 1.2), t: Math.ceil(fontPx * 2.1), b: Math.ceil(fontPx * 2) };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const x = (n) => pad.l + ((n - x0) / (x1 - x0)) * plotW;
  const y = (v) => pad.t + (1 - (v - yLo) / (yHi - yLo)) * plotH;
  const lastActual = pts[pts.length - 1];

  const summary = goalView
    ? `Net worth ${money(lastActual.v)} against a plan line reaching ${money(goal.target_value)} on ${fmt.date(asDate(dayNum(goal.target_date)), { year: true })}`
    : `Net worth over the last ${view === 'month' ? '30 days' : '12 months'}, now ${money(lastActual.v)}`;
  const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'db-svg', role: 'img', 'aria-label': summary, tabindex: 0 });

  // Grid + y labels (recessive hairlines), then the month labels.
  for (const v of ticks) {
    svg.append(node('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 && yLo < 0 ? 'db-zero' : 'db-gridline' }));
    svg.append(node('text', { x: pad.l - 10, y: y(v) + fontPx * 0.34, class: 'db-tick', 'text-anchor': 'end', 'font-size': fontPx }, tickText(v)));
  }
  for (const tick of xTicks(x0, x1, plotW, fontPx)) {
    const px = x(tick.n);
    if (px < pad.l + fontPx * 2 || px > W - pad.r - fontPx * 2) continue;
    svg.append(node('text', { x: px, y: H - fontPx * 0.45, class: 'db-tick', 'text-anchor': 'middle', 'font-size': fontPx }, tick.label));
  }

  if (goalView) {
    // Where today is on the way to the target date.
    if (tN > x0 && tN < x1) {
      svg.append(node('line', { x1: x(tN), x2: x(tN), y1: pad.t, y2: H - pad.b, class: 'db-today-line' }));
      svg.append(node('text', { x: x(tN) + 7, y: pad.t + fontPx * 1.25, class: 'db-tick', 'font-size': fontPx }, 'Today'));
    }
    const g0 = dayNum(goal.start_date);
    const g1 = dayNum(goal.target_date);
    svg.append(node('line', { x1: x(g0), y1: y(goal.start_value), x2: x(g1), y2: y(goal.target_value), class: 'db-plan' }));
    svg.append(node('circle', { cx: x(g1), cy: y(goal.target_value), r: 5, class: 'db-target' }));
    svg.append(node('text', { x: x(g1) - 12, y: y(goal.target_value) - fontPx * 0.75, class: 'db-goal-label', 'text-anchor': 'end', 'font-size': fontPx * 1.1 },
      `${compact(goal.target_value)} · ${fmt.date(asDate(dayNum(goal.target_date)), { year: true })}`));
  }

  if (!goalView) {
    if (tN > x0 && tN < x1) svg.append(node('line', { x1: x(tN), x2: x(tN), y1: pad.t, y2: H - pad.b, class: 'db-today-line' }));
    if (goal) {
      const a = Math.max(x0, dayNum(goal.start_date));
      const b = Math.min(x1, dayNum(goal.target_date));
      if (b > a) {
        svg.append(node('line', { x1: x(a), y1: y(planAt(goal, a)), x2: x(b), y2: y(planAt(goal, b)), class: 'db-plan' }));
        // A key in the empty corner above the balances says what the dotted line is.
        const ky = pad.t + fontPx * 0.9;
        svg.append(node('line', { x1: pad.l + 10, x2: pad.l + 36, y1: ky, y2: ky, class: 'db-plan' }));
        svg.append(node('text', { x: pad.l + 44, y: ky + fontPx * 0.36, class: 'db-goal-label', 'font-size': fontPx * 1.05 }, 'Goal line'));
      }
    }
  }

  svg.append(node('polyline', { points: pts.map((p) => `${x(p.n).toFixed(1)},${y(p.v).toFixed(1)}`).join(' '), class: 'db-line' }));
  svg.append(node('circle', { cx: x(lastActual.n), cy: y(lastActual.v), r: 5.5, class: 'db-end' }));

  // ---- hover / keyboard readout
  const actualAt = new Map(pts.map((p) => [p.n, p.v]));
  const cross = node('line', { y1: pad.t, y2: H - pad.b, class: 'db-cross', visibility: 'hidden' });
  const dotActual = node('circle', { r: 5, class: 'db-end', visibility: 'hidden' });
  const dotPlan = node('circle', { r: 4.5, class: 'db-target', visibility: 'hidden' });
  svg.append(cross, dotPlan, dotActual);
  const tip = el('div', { class: 'db-tip', hidden: true, role: 'status' });
  let at = null;

  function show(n) {
    at = Math.max(x0, Math.min(x1, n));
    if (!goalView && at <= lastActual.n) {
      // Snap to the nearest day that has a balance (past the last one, read the plan by day).
      at = pts.reduce((best, p) => (Math.abs(p.n - at) < Math.abs(best - at) ? p.n : best), pts[0].n);
    }
    const px = x(at);
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');
    const rows = [];
    const actual = actualAt.get(at);
    if (actual !== undefined) {
      dotActual.setAttribute('cx', px);
      dotActual.setAttribute('cy', y(actual));
      dotActual.setAttribute('visibility', 'visible');
      rows.push(['Net worth', money(actual), 'actual']);
    } else dotActual.setAttribute('visibility', 'hidden');
    if (goal && at >= dayNum(goal.start_date) && at <= Math.max(dayNum(goal.target_date), tN)) {
      const plan = planAt(goal, at);
      dotPlan.setAttribute('cx', px);
      dotPlan.setAttribute('cy', y(plan));
      dotPlan.setAttribute('visibility', 'visible');
      rows.push(['Plan', money(plan), 'plan']);
    } else dotPlan.setAttribute('visibility', 'hidden');
    tip.replaceChildren(
      el('div', { class: 'db-tip-date', text: fmt.date(asDate(at), { year: true }) }),
      ...rows.map(([label, value, key]) => el('div', { class: 'db-tip-row' },
        el('span', { class: `db-key ${key}` }), el('span', { class: 'db-tip-value', text: value }), el('span', { class: 'db-tip-label', text: label }))),
    );
    tip.hidden = false;
    const left = px > W * 0.6;
    tip.style.left = left ? '' : `${px + 12}px`;
    tip.style.right = left ? `${W - px + 12}px` : '';
    tip.style.top = `${pad.t + 4}px`;
  }
  function hide() {
    at = null;
    tip.hidden = true;
    for (const mark of [cross, dotActual, dotPlan]) mark.setAttribute('visibility', 'hidden');
  }
  svg.addEventListener('pointermove', (event) => {
    const rect = svg.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / rect.width) * W;
    show(Math.round(x0 + ((px - pad.l) / plotW) * (x1 - x0)));
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const stride = (event.key === 'ArrowLeft' ? -1 : 1) * (goalView ? 7 : 1);
    show((at === null ? lastActual.n : at) + stride);
  });

  // ---- the same numbers as a table (not shown; read by a screen reader)
  const table = el('table', { class: 'db-sr' },
    el('caption', { text: summary }),
    el('tr', {}, el('th', { text: 'Date' }), el('th', { text: 'Net worth' }), goal ? el('th', { text: 'Plan' }) : null));
  const marks = new Set(xTicks(x0, x1, plotW, fontPx).map((t) => t.n));
  marks.add(lastActual.n);
  marks.add(x1);
  let seen = null;
  for (const n of [...marks].sort((a, b) => a - b)) {
    for (const p of all) if (p.n <= n) seen = p.v;
    table.append(el('tr', {},
      el('td', { text: fmt.date(asDate(n), { year: true }) }),
      el('td', { text: n <= lastActual.n && seen !== null ? money(seen) : '' }),
      goal ? el('td', { text: money(planAt(goal, n)) }) : null));
  }

  box.append(svg, tip, table);
}
