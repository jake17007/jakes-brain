// Dates refer to local calendar days. UTC day numbers keep DST out of the arithmetic.
const day = iso => Date.parse(iso + 'T00:00:00Z') / 86400000;
const date = n => new Date(n * 86400000).toISOString().slice(0, 10);

export function pace(plan, month) {
  if (!plan) return null;
  const start = day(plan.start), end = day(plan.end);
  const first = day(month.key + '-01');
  const next = new Date(first * 86400000);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const a = Math.max(start, first), b = Math.min(end, +next / 86400000);
  if (b <= a) return null;
  const growth = plan.goal - plan.base;
  const daily = growth / (end - start);
  const spansWholeMonths = plan.start.slice(-2) === plan.end.slice(-2);
  const months = spansWholeMonths
    ? 12 * (Number(plan.end.slice(0, 4)) - Number(plan.start.slice(0, 4))) + Number(plan.end.slice(5, 7)) - Number(plan.start.slice(5, 7))
    : (end - start) / (365.2425 / 12);
  return {
    from: date(a), through: date(b - 1),
    days: b - a, cutoff: b,
    averageViews: Math.round(growth * 1000 / (months * plan.perK)),
    averageFollows: Math.round(growth / months),
    viewsTarget: Math.ceil(daily * (b - a) * 1000 / plan.perK),
    followsTarget: Math.round(plan.base + daily * (b - start)),
  };
}

// Unconfirmed checkpoints follow the plan. A saved custom target always wins.
export function withPace(month, plan) {
  const proposed = pace(plan, month);
  if (!proposed || (month.updated_at && (!month.proposed || month.kind !== 'total'))) return month;
  return { ...month, kind: 'total', proposed: true, from: proposed.from, through: proposed.through,
    followsTarget: proposed.followsTarget, viewsTarget: proposed.viewsTarget };
}
