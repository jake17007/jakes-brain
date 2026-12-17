// Stored dates are calendar days. Keep the x-axis independent of DST.
const day = iso => Date.parse(iso + 'T00:00:00Z') / 86400000;
const date = n => new Date(n * 86400000).toISOString().slice(0, 10);
const stamp = s => new Date(s + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const short = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const count = n => n.toLocaleString('en-US');
const pct = n => n + '%';

export function trends(month, plan, run, history, today, dailyFollowers = []) {
  const first = day(month.key + '-01');
  const next = new Date(first * 86400000);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const from = run?.from || date(first);
  const through = run?.through || date(+next / 86400000 - 1);
  const days = day(through) - day(from) + 1;
  const manual = history?.manual || [];
  const auto = (month.meta ? history?.meta : history?.apify) || [];

  function line(key, active, target) {
    const total = key === 'total';
    const points = new Map();
    function add(rows, field) {
      for (const row of rows) {
        if (row.day >= from && row.day <= through && row.day <= today && Number.isFinite(row[field])) {
          points.set(row.day, row[field]);
        }
      }
    }
    // Follower totals are comparable across sources. Views stay on one source.
    if (total) add(auto, 'followers');
    if (!active || total) add(manual, key);
    if (active) add(auto, total ? 'followers' : 'views');
    // Only the absolute follower count can carry across calendar months.
    // Leave the original pacing window intact even when the plot starts earlier.
    if (total) {
      for (const row of dailyFollowers) {
        if (row.day > through || row.day > today || !Number.isSafeInteger(row.followers)) continue;
        if (row.day < from || row.source === 'import' || active || !points.has(row.day)) {
          points.set(row.day, row.followers);
        }
      }
    }
    const ordered = [...points].sort(([a], [b]) => a.localeCompare(b));
    const left = ordered[0]?.[0] < from ? ordered[0][0] : from;
    const axisStart = Math.min(day(left), day(from) - 1);
    const span = day(through) - axisStart;
    const values = ordered.map(([date, value]) => ({ date, value, x: (day(date) - axisStart) / span }));
    let start = 0;
    if (total) {
      start = run ? Math.round(plan.base + (plan.goal - plan.base) *
        (day(from) - day(plan.start)) / (day(plan.end) - day(plan.start))) : values[0]?.value ?? null;
    }
    return { from: left, through, days, values, start, target, total, actual: active,
      meta: Boolean(month.meta && (total || key === 'views')),
      planFrom: from, paceX: (day(from) - 1 - axisStart) / span };
  }
  return [line('views', month.autoViews, month.viewsTarget), line(month.kind, month.autoFollowers, month.followsTarget)];
}

// The most recent reading may be several hours old. Compare it with the plan at
// the same instant, using local calendar days for the server's reporting window.
function elapsed(date, taken) {
  if (!taken) return 1;
  const time = Date.parse(taken);
  const start = Date.parse(date + 'T00:00:00');
  const next = new Date(start);
  const end = next.setDate(next.getDate() + 1);
  return time >= start && time < end ? (time - start) / (end - start) : 1;
}

// A mid-month views goal is incremental. Offset both ends of its dashed line by
// the same pre-plan total so displaying month-to-date views cannot change the gap.
export function monthlyProgress(series, today, taken, priorViews = []) {
  const { planFrom, through, total, days } = series;
  const first = planFrom.slice(0, 7) + '-01';
  const prefix = [];
  let offset = 0;
  if (!total && series.meta && first < planFrom && priorViews.length === day(planFrom) - day(first)
      && priorViews.every((row, i) => row.day === date(day(first) + i) && Number.isSafeInteger(row.views) && row.views >= 0)) {
    for (const row of priorViews) {
      offset += row.views;
      prefix.push({ date: row.day, value: offset });
    }
  }
  const from = total || prefix.length ? first : planFrom;
  const span = day(through) - day(from) + 1;
  const start = series.start == null ? null : series.start + offset;
  const target = series.target == null ? null : series.target + offset;
  const readings = series.values.filter(p => p.date >= from && p.date <= through && p.date <= today);
  const values = prefix.concat(readings.map(p => ({ date: p.date, value: p.value + offset })));
  const latest = values.at(-1);
  const fraction = latest?.date === today ? elapsed(today, taken) : 1;
  for (const point of values) {
    point.x = (day(point.date) - day(from) + (point === latest ? fraction : 1)) / span;
  }
  const paceX = (day(planFrom) - day(from)) / span;
  let pace = null;
  if (latest && latest.date >= planFrom && start != null && target != null) {
    const progress = (day(latest.date) - day(planFrom) + fraction) / days;
    const expected = Math.round(start + (target - start) * progress);
    pace = { expected, delta: latest.value - expected, date: latest.date, taken: fraction < 1 ? taken : null };
  }
  return { ...series, monthly: true, from, start, target, values, paceX, pace, offset };
}

// Daily views share neither the target line nor the cumulative scale of plan progress.
export function dailyViews(rows, today) {
  const end = day(today), start = end - 29;
  const values = rows.filter(r => day(r.day) >= start && r.day <= today && Number.isSafeInteger(r.views))
    .map(r => ({ date: r.day, value: r.views, x: (day(r.day) - start) / 29 }));
  const sum = days => values.length >= days && values.at(-days).date === date(end - days + 1)
    ? values.slice(-days).reduce((n, p) => n + p.value, 0) : null;
  return { daily: true, meta: true, from: date(start), through: today, values, start: null, target: null,
    views14: sum(14), views30: sum(30) };
}

export function checkpoint(series, date) {
  const { planFrom, days, start, target } = series;
  if (date < planFrom || start == null || target == null) return null;
  if (series.pace?.date === date) return series.pace.expected;
  return Math.round(start + (target - start) * (day(date) - day(planFrom) + 1) / days);
}

export function changeOnDay(values, index) {
  if (!index || day(values[index].date) - day(values[index - 1].date) !== 1) return null;
  return values[index].value - values[index - 1].value;
}

function svgTag(name, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}
function label(cls, text) {
  const node = document.createElement('span');
  node.className = 'ws-' + cls;
  node.textContent = text;
  return node;
}

export function chart(series, name) {
  const { from, through, values, start, target } = series;
  const data = values.map(p => p.value);
  const anchor = series.monthly && !series.total && values[0]?.date === from;
  if (anchor) data.push(0);
  if (target != null) data.push(target);
  if (start != null && target != null) data.push(start);
  const holder = label('chart', '');
  if (!data.length) return label('empty-chart', 'No readings yet');
  let lo = Math.min(...data), hi = Math.max(...data);
  if (lo === hi) { const pad = Math.max(1, Math.ceil(hi * .01)); lo -= pad; hi += pad; }
  const y = n => 100 - (n - lo) * 100 / (hi - lo);
  const plot = label('plot', '');
  const svg = svgTag('svg', { viewBox: '0 0 400 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const path = (cls, d) => svg.append(svgTag('path', { class: cls, d, 'vector-effect': 'non-scaling-stroke', fill: 'none' }));
  path('ws-gridline', 'M0 0 H400 M0 50 H400 M0 100 H400');
  if (series.pace) {
    const latest = values.at(-1).x * 400;
    path('ws-asof', 'M' + latest + ' 0 V100');
  }
  const planned = target != null && start != null;
  if (planned) path('ws-pace', 'M' + series.paceX * 400 + ' ' + y(start) + ' L400 ' + y(target));
  if (values.length > 1 || anchor) {
    const line = values.map((p, i) => {
      const connect = i ? changeOnDay(values, i) !== null : anchor;
      return (connect ? 'L' : 'M') + p.x * 400 + ' ' + y(p.value);
    });
    if (anchor) line.unshift('M0 ' + y(0));
    path('ws-actual', line.join(' '));
  }
  plot.append(svg);
  for (const p of values) {
    const point = label('dot', '');
    point.style.left = pct(p.x * 100);
    point.style.top = pct(y(p.value));
    point.title = stamp(p.date) + ' · ' + count(p.value);
    plot.append(point);
  }
  const axis = label('axis', '');
  axis.append(label('top', short.format(hi)), label('bottom', short.format(lo)));
  const dates = label('dates', '');
  const key = label('legend', '');
  key.append(label('solid-key', series.daily ? 'Daily views' : 'Actual'));
  if (planned) key.append(label('key', 'Target pace'));
  dates.append(label('first', stamp(from)), key, label('end', from === through ? '' : stamp(through)));
  holder.append(axis, plot, dates);
  holder.setAttribute('role', 'img');
  holder.setAttribute('aria-label', name + ', ' + stamp(from) + ' to ' + stamp(through) + '. ' +
    (values.length ? values.map(p => stamp(p.date) + ' ' + count(p.value)).join(', ') : 'No readings yet') +
    (target != null ? '. Target ' + count(target) : ''));
  return holder;
}
