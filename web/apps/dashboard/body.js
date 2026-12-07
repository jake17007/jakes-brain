// The Dashboard's weight and body-fat charts: every reading as a faint dot, the smoothed trend
// as the line, and the plan as a dashed line through its waypoints, ending at the goal. Three ranges:
//   goal  — every reading there is, out to the plan's last waypoint (the goal)
//   year  — the last 12 months and the next 45 days
//   month — the last 30 days and the next 7
// Hover (or focus + arrow keys) reads out the nearest reading, the trend and the plan there.
import { el, fmt } from '../../kit.js';
import { node, niceStep, xTicks, asDate, dayNum } from './chart.js';

const DAY = 86_400_000;

// A reading's place on the day axis: its local day plus how far into that day it was taken.
export function dayFloat(iso) {
  const d = new Date(iso);
  return dayNum(fmt.dayKey(d)) + (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86_400;
}

// The plan as [{ n, v }] for one measure ('weight_lb' | 'fat_pct'): its start, then each waypoint.
export function planLine(plan, key) {
  if (!plan || !plan.start || !Array.isArray(plan.waypoints)) return [];
  return [plan.start, ...plan.waypoints].map((mark) => ({ n: dayNum(mark.date), v: mark[key], date: mark.date }));
}

// The plan's value at day n: straight between marks, nothing before the start, flat after the end.
export function planAt(line, n) {
  if (!line.length || n < line[0].n) return null;
  for (let i = 1; i < line.length; i++) {
    if (n <= line[i].n) {
      const a = line[i - 1];
      const b = line[i];
      return a.v + ((b.v - a.v) * (n - a.n)) / (b.n - a.n);
    }
  }
  return line[line.length - 1].v;
}

const shortDate = (n, year) => fmt.date(asDate(Math.floor(n)), { year });

// series: [{ n, raw, trend, t }] oldest first. format(value) -> "182.4 lb".
export function drawBody(box, { series, line, today, view, format, name }) {
  box.replaceChildren();
  const W = Math.floor(box.clientWidth);
  const H = Math.floor(box.clientHeight);
  if (W < 140 || H < 70 || !series.length) return;
  const fontPx = parseFloat(getComputedStyle(box).fontSize) || 12;
  const tN = dayNum(today);
  const first = Math.floor(series[0].n);
  let x0;
  let x1;
  if (view === 'goal') {
    x0 = first;
    x1 = line.length ? Math.max(line[line.length - 1].n, tN + 30) : tN + 30;
  } else if (view === 'year') {
    x0 = Math.max(first, tN - 365);
    x1 = tN + 45;
  } else {
    x0 = tN - 30;
    x1 = tN + 7;
  }
  const shown = series.filter((p) => p.n >= x0 && p.n <= x1);
  if (!shown.length) return;

  // The scale covers the readings in view and the stretch of plan in view.
  const values = [];
  for (const p of shown) {
    if (p.raw !== null) values.push(p.raw);
    if (p.trend !== null) values.push(p.trend);
  }
  for (const n of [x0, x1, ...line.map((m) => m.n).filter((n) => n > x0 && n < x1)]) {
    const v = planAt(line, n);
    if (v !== null) values.push(v);
  }
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const step = niceStep(span / 3);
  let yLo = Math.floor((lo - span * 0.06) / step) * step;
  const yHi = Math.ceil((hi + span * 0.06) / step) * step;
  // A low point of the plan carries its label underneath: make sure there is room for it.
  const roughH = H - Math.ceil(fontPx * 0.8) - Math.ceil(fontPx * 1.9);
  const lowPoint = (i) => (line[i + 1] ? line[i + 1].v > line[i].v : line[i - 1].v > line[i].v);
  const cramped = line.some((mark, i) => i > 0 && mark.n > x0 && mark.n <= x1 && lowPoint(i)
    && ((mark.v - yLo) / (yHi - yLo)) * roughH < fontPx * 1.9);
  if (cramped) yLo -= step;
  const ticks = [];
  for (let v = yLo; v <= yHi + step * 1e-6; v += step) ticks.push(Math.round(v * 100) / 100);
  const tickText = (v) => String(step < 1 ? v.toFixed(1) : Math.round(v));

  const widest = Math.max(...ticks.map((v) => tickText(v).length));
  const pad = { l: Math.ceil(widest * fontPx * 0.62) + 10, r: Math.ceil(fontPx * 0.9), t: Math.ceil(fontPx * 0.8), b: Math.ceil(fontPx * 1.9) };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const x = (n) => pad.l + ((n - x0) / (x1 - x0)) * plotW;
  const y = (v) => pad.t + (1 - (v - yLo) / (yHi - yLo)) * plotH;
  const last = [...shown].reverse().find((p) => p.trend !== null) || shown[shown.length - 1];

  const target = line.length ? line[line.length - 1] : null;
  const summary = `${name}: trend ${format(last.trend)} on ${shortDate(last.n, true)}${target ? `, plan ${format(target.v)} by ${shortDate(target.n, true)}` : ''}`;
  const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'db-svg', role: 'img', 'aria-label': summary, tabindex: 0 });
  const clipId = `db-clip-${Math.random().toString(36).slice(2, 9)}`;
  const clip = node('clipPath', { id: clipId });
  clip.append(node('rect', { x: pad.l, y: pad.t - 6, width: plotW, height: plotH + 12 }));
  svg.append(clip);

  for (const v of ticks) {
    svg.append(node('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: 'db-gridline' }));
    svg.append(node('text', { x: pad.l - 8, y: y(v) + fontPx * 0.34, class: 'db-tick', 'text-anchor': 'end', 'font-size': fontPx }, tickText(v)));
  }
  for (const tick of xTicks(x0, x1, plotW, fontPx)) {
    const px = x(tick.n);
    if (px < pad.l + fontPx * 1.5 || px > W - pad.r - fontPx * 1.5) continue;
    svg.append(node('text', { x: px, y: H - fontPx * 0.4, class: 'db-tick', 'text-anchor': 'middle', 'font-size': fontPx }, tick.label));
  }
  if (tN > x0 && tN < x1) svg.append(node('line', { x1: x(tN), x2: x(tN), y1: pad.t, y2: H - pad.b, class: 'db-today-line' }));

  // The plan: dashed, clipped to the plot, a ring on each waypoint in view and a label on the goal.
  if (line.length > 1) {
    svg.append(node('polyline', { points: line.map((m) => `${x(m.n).toFixed(1)},${y(m.v).toFixed(1)}`).join(' '), class: 'db-plan db-plan-path', 'clip-path': `url(#${clipId})` }));
    line.forEach((mark, i) => {
      if (i === 0 || mark.n <= x0 || mark.n > x1) return;
      const px = x(mark.n);
      const py = y(mark.v);
      svg.append(node('circle', { cx: px, cy: py, r: 4.5, class: 'db-target' }));
      const right = px > pad.l + plotW * 0.72;
      // Keep the label off the line: under the mark when the plan climbs away from it or comes
      // down into it at the end, else over it.
      const after = line[i + 1];
      const slack = (yHi - yLo) * 0.02;
      const under = after ? after.v > mark.v + slack : line[i - 1].v > mark.v + slack;
      const roomBelow = H - pad.b - py > fontPx * 1.7;
      const roomAbove = py - pad.t > fontPx * 1.3;
      const below = (under && roomBelow) || !roomAbove;
      if (i < line.length - 1) return;
      svg.append(node('text', {
        x: px + (right ? -9 : 9), y: py + (below ? fontPx * 1.5 : -fontPx * 0.7), class: 'db-goal-label',
        'text-anchor': right ? 'end' : 'start', 'font-size': fontPx,
      }, `${format(mark.v).replace('.0', '')} · ${shortDate(mark.n, asDate(mark.n).getFullYear() !== new Date().getFullYear())}`));
    });
  }

  // Readings (quiet dots), then the trend on top.
  const dots = node('g', { class: 'db-raw' });
  // Over a long range the single readings would be a smear: the trend alone says it better.
  if (shown.length <= 420) for (const p of shown) if (p.raw !== null) dots.append(node('circle', { cx: x(p.n).toFixed(1), cy: y(p.raw).toFixed(1), r: 2 }));
  svg.append(dots);
  const trended = shown.filter((p) => p.trend !== null);
  svg.append(node('polyline', { points: trended.map((p) => `${x(p.n).toFixed(1)},${y(p.trend).toFixed(1)}`).join(' '), class: 'db-line' }));
  svg.append(node('circle', { cx: x(last.n), cy: y(last.trend), r: 5, class: 'db-end' }));

  // ---- hover / keyboard readout
  const cross = node('line', { y1: pad.t, y2: H - pad.b, class: 'db-cross', visibility: 'hidden' });
  const dotTrend = node('circle', { r: 4.5, class: 'db-end', visibility: 'hidden' });
  const dotPlan = node('circle', { r: 4, class: 'db-target', visibility: 'hidden' });
  svg.append(cross, dotPlan, dotTrend);
  const tip = el('div', { class: 'db-tip', hidden: true, role: 'status' });
  let at = null;

  function show(n) {
    at = Math.max(x0, Math.min(x1, n));
    // On the readings, snap to the nearest one; past the last reading, read the plan by day.
    const nearest = shown.reduce((best, p) => (Math.abs(p.n - at) < Math.abs(best.n - at) ? p : best), shown[0]);
    const onReading = at <= shown[shown.length - 1].n + 0.5;
    const where = onReading ? nearest.n : Math.round(at);
    const px = x(where);
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');
    const rows = [];
    if (onReading && nearest.trend !== null) {
      dotTrend.setAttribute('cx', px);
      dotTrend.setAttribute('cy', y(nearest.trend));
      dotTrend.setAttribute('visibility', 'visible');
      rows.push(['Trend', format(nearest.trend), 'actual']);
      if (nearest.raw !== null) rows.push(['Scale', format(nearest.raw), 'raw']);
    } else dotTrend.setAttribute('visibility', 'hidden');
    const plan = planAt(line, where);
    if (plan !== null) {
      dotPlan.setAttribute('cx', px);
      dotPlan.setAttribute('cy', y(plan));
      dotPlan.setAttribute('visibility', 'visible');
      rows.push(['Plan', format(plan), 'plan']);
    } else dotPlan.setAttribute('visibility', 'hidden');
    tip.replaceChildren(
      el('div', { class: 'db-tip-date', text: onReading ? fmt.date(nearest.t, { year: true, time: true }) : shortDate(where, true) }),
      ...rows.map(([label, value, key]) => el('div', { class: 'db-tip-row' },
        el('span', { class: `db-key ${key}` }), el('span', { class: 'db-tip-value', text: value }), el('span', { class: 'db-tip-label', text: label }))),
    );
    tip.hidden = false;
    const left = px > W * 0.55;
    tip.style.left = left ? '' : `${px + 12}px`;
    tip.style.right = left ? `${W - px + 12}px` : '';
    tip.style.top = `${pad.t}px`;
  }
  function hide() {
    at = null;
    tip.hidden = true;
    for (const mark of [cross, dotTrend, dotPlan]) mark.setAttribute('visibility', 'hidden');
  }
  svg.addEventListener('pointermove', (event) => {
    const rect = svg.getBoundingClientRect();
    show(x0 + ((((event.clientX - rect.left) / rect.width) * W - pad.l) / plotW) * (x1 - x0));
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    show((at === null ? last.n : at) + (event.key === 'ArrowLeft' ? -1 : 1) * (view === 'month' ? 1 : 7));
  });

  // ---- the same numbers as a table (not shown; read by a screen reader): about 40 rows, a week apart at least
  const table = el('table', { class: 'db-sr' },
    el('caption', { text: summary }),
    el('tr', {}, el('th', { text: 'Date' }), el('th', { text: 'Trend' }), el('th', { text: 'Plan' })));
  for (let n = Math.ceil(x0); n <= x1; n += Math.max(7, Math.round((x1 - x0) / 40))) {
    const before = shown.filter((p) => p.n <= n + 1 && p.trend !== null);
    const reading = n <= last.n + 1 && before.length ? before[before.length - 1] : null;
    const plan = planAt(line, n);
    if (!reading && plan === null) continue;
    table.append(el('tr', {}, el('td', { text: shortDate(n, true) }), el('td', { text: reading ? format(reading.trend) : '' }), el('td', { text: plan === null ? '' : format(plan) })));
  }

  box.append(svg, tip, table);
}

export { DAY };
