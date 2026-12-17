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
  if (target != null) path('ws-pace', 'M' + series.paceX * 400 + ' ' + y(start ?? target) + ' L400 ' + y(target));
  if (values.length > 1) path('ws-actual', values.map((p, i) => (i && (!series.daily || changeOnDay(values, i) !== null) ? 'L' : 'M') + p.x * 400 + ' ' + y(p.value)).join(' '));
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
  dates.append(label('first', stamp(from)), series.daily ? label('daily-key', 'Daily views') : label('key', target != null ? 'Target pace' : 'Actual'),
    label('end', from === through ? '' : stamp(through)));
  holder.append(axis, plot, dates);
  holder.setAttribute('role', 'img');
  holder.setAttribute('aria-label', name + ', ' + stamp(from) + ' to ' + stamp(through) + '. ' +
    (values.length ? values.map(p => stamp(p.date) + ' ' + count(p.value)).join(', ') : 'No readings yet') +
    (target != null ? '. Target ' + count(target) : ''));
  return holder;
}
