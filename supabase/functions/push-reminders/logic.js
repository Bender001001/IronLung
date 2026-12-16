// Pure logic for the push-reminders edge function. No Deno or Supabase imports, so it runs in Node tests.
//
// The adjustment math below is a port of the "Daily adjustment" block and its helpers in src/App.jsx
// (dayNum, weightTrend, rateAdvice, dayTargets, planAdjust ...). App.jsx stays the source of truth:
// logic.test.mjs evaluates both on the same inputs and fails if they ever disagree. Change App.jsx first,
// then mirror the change here.

export const ROTATION = ["Lower A", "Upper A", "Rest", "Lower B", "Upper B", "Arms & Delts", "Rest"];

// ── dates and time zones ──────────────────────────────────────────────────────
export function localParts(tz, now = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10), minute: parseInt(p.minute, 10) };
}
export function dayNum(ds) { const [y, m, d] = String(ds).slice(0, 10).split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); }
export function addDays(ds, n) { return new Date((dayNum(ds) + n) * 86400000).toISOString().slice(0, 10); }
export function dayNameFor(ds) { const dow = new Date(dayNum(ds) * 86400000).getUTCDay(); return ROTATION[(dow + 6) % 7]; }

// ── weight trend and goal bands (mirror of App.jsx) ───────────────────────────
function dailyWeights(meas) { const by = {}; (meas || []).forEach((m) => { const w = parseFloat(m.bodyweight_lb); if (w > 0 && m.measure_date) by[m.measure_date] = w; }); return Object.entries(by).sort((a, b) => a[0].localeCompare(b[0])).map(([date, w]) => ({ date, w, t: dayNum(date) })); }
function slopePerDay(pts) { const n = pts.length; if (n < 2) return null; const mx = pts.reduce((s, p) => s + p.t, 0) / n, my = pts.reduce((s, p) => s + p.w, 0) / n; const den = pts.reduce((s, p) => s + (p.t - mx) ** 2, 0); if (!den) return null; return pts.reduce((s, p) => s + (p.t - mx) * (p.w - my), 0) / den; }
export function weightTrend(meas, todayStr) {
  const pts = dailyWeights(meas); if (!pts.length) return null;
  let tr = pts[0].w;
  const series = pts.map((p, i) => { if (i > 0) { const a = 1 - Math.pow(0.9, p.t - pts[i - 1].t); tr = tr + a * (p.w - tr); } return { ...p, trend: Math.round(tr * 10) / 10 }; });
  const today = dayNum(todayStr);
  const recent = pts.filter((p) => today - p.t <= 21);
  const sl = recent.length >= 5 && recent[recent.length - 1].t - recent[0].t >= 10 ? slopePerDay(recent) : null;
  return { series, trend: series[series.length - 1].trend, last: pts[pts.length - 1], rate: sl == null ? null : sl * 7, recentCount: recent.length, daysSinceLast: today - pts[pts.length - 1].t };
}
export const GOAL_RATES = { "Cut": [-1, -0.4], "Slow Cut": [-0.5, -0.2], "Maintain": [-0.25, 0.25], "Lean Bulk": [0.2, 0.5], "Bulk": [0.35, 0.75] };
export function rateAdvice(rate, bw, goal) {
  const band = GOAL_RATES[goal] || GOAL_RATES["Maintain"]; if (rate == null || !bw) return null;
  const lo = band[0] * bw / 100, hi = band[1] * bw / 100, mid = (lo + hi) / 2;
  if (rate >= lo && rate <= hi) return { ok: true, lo, hi, text: `On target for ${goal}` };
  const kcal = Math.max(-400, Math.min(400, Math.round(((mid - rate) * 3500 / 7) / 50) * 50));
  return { ok: false, lo, hi, kcal, text: `${rate < lo ? "Below" : "Above"} the ${goal} range. ${kcal > 0 ? "Add" : "Cut"} about ${Math.abs(kcal)} kcal/day.` };
}
export function dayTargets(mt, training) {
  if (training) return mt;
  const saved = !!mt.restCarbs;
  return { ...mt, carbs: saved ? Math.min(mt.restCarbs, mt.carbs) : Math.max(0, mt.carbs - 100), calories: saved ? Math.min(mt.restCalories || mt.calories, mt.calories) : Math.max(1500, mt.calories - 400) };
}
// Same mapping the app applies when it loads the active macro_targets row.
export function mtFromRow(r) {
  if (!r) return null;
  return { protein: r.protein_g_target, carbs: r.carbs_g_target, fat: r.fat_g_target, calories: r.calories_target, goalName: r.goal_name, bw: r.bodyweight_lb == null ? undefined : parseFloat(r.bodyweight_lb), restCarbs: r.rest_carbs_g || Math.max(0, r.carbs_g_target - 100), restCalories: r.rest_calories || Math.max(1500, r.calories_target - 400) };
}

// ── daily adjustment (mirror of the marked block in App.jsx) ──────────────────
export const CARDIO_MET = { stairs: 9, incline: 8, walk: 4.3 };
export const ADJ = { maxExtraMin: 10, maxTotalMin: 45, maxTrim: 200, floorKcal: 1800, tolFrac: 0.05, tolMin: 150, cardioShare: 0.3, trimDays: 3, minLogged: 1200, restWalkMin: 15 };
export function cardioKcalPerMin(kind, lb) { return Math.max(1, ((CARDIO_MET[kind] || CARDIO_MET.walk) - 1) * 3.5 * (lb * 0.45359) / 200); }
export function cardioForDay(exercises) {
  const ex = (exercises || []).find((e) => e.isCardio) || null;
  if (!ex) return { kind: "walk", base: ADJ.restWalkMin, name: "Zone 2 walk", hasEntry: false };
  const nm = (ex.name || "").toLowerCase();
  const range = /(\d+)\s*[–-]\s*(\d+)\s*min/.exec(ex.cues || ""), single = /(\d+)\s*min/.exec(ex.cues || "");
  return { kind: /stair/.test(nm) ? "stairs" : "incline", base: range ? parseInt(range[2]) : single ? parseInt(single[1]) : 20, name: ex.name, hasEntry: true };
}
export function waistChange(meas, todayNum) {
  const w = (meas || []).filter((m) => parseFloat(m.waist_in) > 0 && m.measure_date).slice().sort((a, b) => String(a.measure_date).localeCompare(String(b.measure_date)));
  if (w.length < 2) return null;
  const last = w[w.length - 1]; if (todayNum - dayNum(last.measure_date) > 35) return null;
  const prev = w.slice().reverse().find((m) => dayNum(last.measure_date) - dayNum(m.measure_date) >= 10);
  if (!prev) return null;
  return { delta: parseFloat(last.waist_in) - parseFloat(prev.waist_in), since: new Date(prev.measure_date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }) };
}
export function planAdjust({ lb, goal, yKcal, yTarget, todayTarget, rate, waist, cardio }) {
  const gaining = goal === "Lean Bulk" || goal === "Bulk";
  const reasons = []; let over = 0, trend = 0;
  if (yKcal != null && !gaining) {
    const tol = Math.max(ADJ.tolMin, Math.round(yTarget * ADJ.tolFrac));
    if (yKcal - yTarget > tol) { over = yKcal - yTarget - tol; reasons.push(`Yesterday ${Math.round(yKcal)} cal vs ${Math.round(yTarget)} target`); }
  }
  const adv = rateAdvice(rate, lb, goal);
  if (adv && !adv.ok && adv.kcal <= -50) { trend = -adv.kcal; reasons.push(`Weight trend ${rate >= 0 ? "+" : ""}${rate.toFixed(1)} lb/wk (goal ${adv.lo.toFixed(1)} to ${adv.hi.toFixed(1)})`); }
  if (!gaining && waist && waist.delta >= 0.5) { trend = Math.max(trend, 100); reasons.push(`Waist up ${waist.delta.toFixed(1)} in since ${waist.since}`); }
  const kpm = cardioKcalPerMin(cardio.kind, lb);
  const cardioKcal = ADJ.cardioShare * over + 0.5 * trend;
  const room = Math.max(0, Math.min(ADJ.maxExtraMin, ADJ.maxTotalMin - cardio.base));
  const extraMin = Math.max(0, Math.min(room, Math.round(cardioKcal / kpm / 5) * 5));
  let trim = (1 - ADJ.cardioShare) * over / ADJ.trimDays + 0.5 * trend;
  trim = Math.min(ADJ.maxTrim, Math.round(trim / 10) * 10);
  trim = Math.max(0, Math.min(trim, Math.round(todayTarget - ADJ.floorKcal)));
  return { extraMin, trimKcal: trim, trimDays: ADJ.trimDays, reasons, over, trend, burn: Math.round(extraMin * kpm), cardio: { ...cardio, total: cardio.base + extraMin } };
}

// ── morning message ───────────────────────────────────────────────────────────
// Returns {title, body} or null when there is nothing worth a notification (a rest day with no change).
// meas: measurement rows (recent history is enough); yRaw: yesterday's logged calories or null.
export function buildMorning({ todayStr, mt, meas, yRaw, exercises }) {
  if (!mt) return null;
  const dayName = dayNameFor(todayStr), isRest = dayName === "Rest";
  const yTraining = dayNameFor(addDays(todayStr, -1)) !== "Rest";
  const yKcal = yRaw != null && yRaw >= ADJ.minLogged ? yRaw : null;
  const wt = weightTrend(meas, todayStr);
  const fresh = wt && wt.daysSinceLast <= 21;
  const lb = (fresh ? wt.trend : null) || wt?.last?.w || mt.bw || 205;
  const cardio = cardioForDay(isRest ? [] : exercises);
  const plan = planAdjust({ lb, goal: mt.goalName || "Maintain", yKcal, yTarget: dayTargets(mt, yTraining).calories, todayTarget: dayTargets(mt, !isRest).calories, rate: fresh ? wt.rate : null, waist: waistChange(meas, dayNum(todayStr)), cardio });
  const act = plan.extraMin > 0 || plan.trimKcal > 0;
  const cname = plan.cardio.kind === "walk" ? "Zone 2 walk" : plan.cardio.name;
  if (isRest && !act) return null;
  const bits = [];
  if (!act) {
    if (yKcal == null) bits.push("Nothing was logged yesterday, so no adjustment.");
    else bits.push(`Yesterday ${Math.round(yKcal)} of ${Math.round(dayTargets(mt, yTraining).calories)} cal. No change today.`);
    return { title: `${cname}: ${plan.cardio.total} min today`, body: bits.join(" "), tag: "ironlog-morning", url: "/" };
  }
  plan.reasons.slice(0, 2).forEach((r) => bits.push(r + "."));
  if (plan.trimKcal > 0) bits.push(`Eat ${plan.trimKcal} cal less a day for ${plan.trimDays} days.`);
  bits.push("Open IronLog to accept.");
  const title = plan.extraMin > 0 ? `${cname}: ${plan.cardio.total} min today (+${plan.extraMin})` : "Today's adjustment";
  return { title, body: bits.join(" "), tag: "ironlog-morning", url: "/" };
}

// ── post-meal walk ────────────────────────────────────────────────────────────
// rows: [{created_at, log_date, kcal}] for the last few hours. A "meal" is entries logged within
// clusterGapMin of each other. Fires once per meal, 20 to 50 minutes after the last entry, 7:00-20:59 local.
export const WALK = { minKcal: 600, clusterGapMin: 20, minAfterMin: 20, maxAfterMin: 50, cooldownMin: 120, fromHour: 7, toHour: 21 };
export function detectWalk({ now = new Date(), tz, rows, lastWalkAt }) {
  const lp = localParts(tz, now);
  if (lp.hour < WALK.fromHour || lp.hour >= WALK.toHour) return null;
  const today = (rows || []).filter((r) => r.log_date === lp.date).map((r) => ({ t: new Date(r.created_at).getTime(), kcal: Number(r.kcal) || 0 })).sort((a, b) => a.t - b.t);
  if (!today.length) return null;
  let cluster = [today[today.length - 1]];
  for (let i = today.length - 2; i >= 0; i--) { if (cluster[0].t - today[i].t <= WALK.clusterGapMin * 60000) cluster.unshift(today[i]); else break; }
  const kcal = cluster.reduce((s, r) => s + r.kcal, 0), lastT = cluster[cluster.length - 1].t;
  const age = (now.getTime() - lastT) / 60000;
  if (kcal < WALK.minKcal || age < WALK.minAfterMin || age > WALK.maxAfterMin) return null;
  const lw = lastWalkAt ? new Date(lastWalkAt).getTime() : 0;
  if (lw && (lastT <= lw || (now.getTime() - lw) / 60000 < WALK.cooldownMin)) return null;
  return { title: "10 minute walk", body: `You logged about ${Math.round(kcal / 10) * 10} cal. An easy 10 minute walk now burns a little extra.`, tag: "ironlog-walk", url: "/" };
}

// Which subscriptions are due for the morning message right now.
export function morningDue(sub, now = new Date()) {
  if (!sub.morning_on) return null;
  const lp = localParts(sub.tz || "UTC", now);
  if (sub.last_morning_date === lp.date) return null;
  if (lp.hour < sub.morning_hour || lp.hour >= sub.morning_hour + 3) return null;
  return lp.date;
}
