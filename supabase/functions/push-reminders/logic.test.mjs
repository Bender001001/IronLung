// Run: node supabase/functions/push-reminders/logic.test.mjs
// Parity: the server logic must give the same answers as the helpers in src/App.jsx, then unit cases for the
// server-only pieces (time zones, morning message, post-meal walk detection).
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as L from "./logic.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "../../../src/App.jsx"), "utf8");
function slice(a, b) { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error("anchor missing: " + a); return src.slice(i, j); }
let TODAY = "2026-12-16";
const app = new Function("localDate", [
  'const ROTATION=["Lower A","Upper A","Rest","Lower B","Upper B","Arms & Delts","Rest"];',
  slice("function dayTargets", "let VOL_TARGETS"),
  slice("function dayNum", "// Maintenance from your own data"),
  slice("// ── Daily adjustment", "// ── end daily adjustment"),
  "return{dayTargets,weightTrend,rateAdvice,planAdjust,cardioForDay,waistChange,cardioKcalPerMin,dayNum};",
].join("\n"))(() => TODAY);

let fail = 0, n = 0;
const ok = (c, msg) => { n++; if (!c) { fail++; console.log("FAIL " + msg); } };
const same = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}\n   app:    ${JSON.stringify(a)}\n   server: ${JSON.stringify(b)}`);
let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const pick = (a) => a[Math.floor(rnd() * a.length)];

// ── parity on random inputs ──
const goals = Object.keys(L.GOAL_RATES);
for (let i = 0; i < 400; i++) {
  TODAY = L.addDays("2026-12-16", -Math.floor(rnd() * 3));
  const meas = [];
  for (let d = 0; d < 50; d++) if (rnd() < 0.6) meas.push({ measure_date: L.addDays(TODAY, -d - Math.floor(rnd() * 3)), bodyweight_lb: (195 + rnd() * 20).toFixed(1), waist_in: rnd() < 0.3 ? (35 + rnd() * 3).toFixed(2) : null });
  same(app.weightTrend(meas), L.weightTrend(meas, TODAY), "weightTrend");
  const bw = 170 + rnd() * 70, rate = (rnd() - 0.5) * 3, goal = pick(goals);
  same(app.rateAdvice(rate, bw, goal), L.rateAdvice(rate, bw, goal), "rateAdvice");
  const mt = { calories: 2200 + Math.floor(rnd() * 1500), carbs: 250 + Math.floor(rnd() * 150), protein: 195, fat: 70 };
  if (rnd() < 0.7) { mt.restCarbs = mt.carbs - Math.floor(rnd() * 150) + 30; mt.restCalories = mt.calories - Math.floor(rnd() * 500) + 100; }
  for (const t of [true, false]) same(app.dayTargets(mt, t), L.dayTargets(mt, t), "dayTargets");
  same(app.waistChange(meas, app.dayNum(TODAY)), L.waistChange(meas, L.dayNum(TODAY)), "waistChange");
  const cardio = pick([{ kind: "stairs", base: 20, name: "Stair Master", hasEntry: true }, { kind: "incline", base: 15, name: "Sled Drag / Incline Walk", hasEntry: true }, { kind: "walk", base: 15, name: "Zone 2 walk", hasEntry: false }]);
  const args = { lb: bw, goal, yKcal: rnd() < 0.2 ? null : 1500 + rnd() * 3500, yTarget: 2000 + rnd() * 1500, todayTarget: 1700 + rnd() * 1800, rate: rnd() < 0.2 ? null : rate, waist: rnd() < 0.4 ? { delta: rnd() * 1.5, since: "Nov 2" } : null, cardio };
  same(app.planAdjust(args), L.planAdjust(args), "planAdjust");
}
for (const [name, cues] of [["Incline Treadmill Walk", "12% grade · 15–20 min · Zone 2"], ["Stair Master", "Level 6–8 · 15–20 min"], ["Sled Drag / Incline Walk", "incline walk 12% grade, 3.0 mph, 15 min."], ["Stair Master (Arms Day)", "Level 7–9"], ["Row", null]]) {
  const e = [{ isCardio: true, name, cues }]; same(app.cardioForDay(e), L.cardioForDay(e), "cardioForDay " + name);
}
same(app.cardioForDay([]), L.cardioForDay([]), "cardioForDay none");
same(app.cardioKcalPerMin("stairs", 205), L.cardioKcalPerMin("stairs", 205), "kcal/min");
TODAY = "2026-12-16";

// ── dates and time zones ──
ok(L.dayNameFor("2026-12-14") === "Lower A", "Mon is Lower A");
ok(L.dayNameFor("2026-12-16") === "Rest", "Wed is Rest");
ok(L.dayNameFor("2026-12-19") === "Arms & Delts", "Sat is Arms & Delts");
ok(L.dayNameFor("2026-12-20") === "Rest", "Sun is Rest");
ok(L.addDays("2026-12-31", 1) === "2027-01-01" && L.addDays("2026-03-01", -1) === "2026-02-28", "addDays rolls months");
const t = new Date("2026-12-16T12:30:00Z");
same(L.localParts("America/Denver", t), { date: "2026-12-16", hour: 5, minute: 30 }, "Denver is UTC-7 in December");
ok(L.localParts("America/New_York", new Date("2026-12-16T03:00:00Z")).date === "2026-12-15", "NY date lags UTC after midnight");
ok(L.localParts("America/New_York", new Date("2026-07-01T00:00:00Z")).hour === 20, "DST: NY is UTC-4 in July");

// ── morning scheduling (7:00 local, window of 3 hours, once per local day) ──
const sub = { morning_on: true, morning_hour: 7, tz: "America/Denver", last_morning_date: null };
ok(L.morningDue(sub, new Date("2026-12-16T13:55:00Z")) === null, "6:55 local: not yet");
ok(L.morningDue(sub, new Date("2026-12-16T14:05:00Z")) === "2026-12-16", "7:05 local: due");
ok(L.morningDue(sub, new Date("2026-12-16T16:50:00Z")) === "2026-12-16", "9:50 local: still inside the window (retry after a failure)");
ok(L.morningDue(sub, new Date("2026-12-16T17:05:00Z")) === null, "10:05 local: window closed, skip rather than send late");
ok(L.morningDue({ ...sub, last_morning_date: "2026-12-16" }, new Date("2026-12-16T14:05:00Z")) === null, "already sent today");
ok(L.morningDue({ ...sub, morning_on: false }, new Date("2026-12-16T14:05:00Z")) === null, "morning toggle off");

// ── morning message ──
const mt = { calories: 2850, carbs: 335, protein: 195, fat: 70, restCarbs: 235, restCalories: 2450, goalName: "Slow Cut", bw: 205 };
const stairs = [{ name: "Stair Master", cues: "Level 6-8 · 15–20 min", isCardio: true }];
const fresh = [{ measure_date: "2026-12-15", bodyweight_lb: "205", waist_in: "36" }];
let m = L.buildMorning({ todayStr: "2026-12-15", mt, meas: fresh, yRaw: 3900, exercises: stairs }); // Tuesday = Upper A
ok(m && /Stair Master: 30 min today \(\+10\)/.test(m.title), "big day: stairs +10 -> " + (m && m.title));
ok(m && /Open IronLog to accept/.test(m.body), "body tells you to accept in the app");
m = L.buildMorning({ todayStr: "2026-12-15", mt, meas: fresh, yRaw: 2900, exercises: stairs });
ok(m && /20 min today/.test(m.title) && /No change/.test(m.body), "on-target day: plain plan, no change -> " + (m && m.body));
m = L.buildMorning({ todayStr: "2026-12-15", mt, meas: fresh, yRaw: null, exercises: stairs });
ok(m && /no adjustment/i.test(m.body), "nothing logged: says so");
ok(L.buildMorning({ todayStr: "2026-12-16", mt, meas: fresh, yRaw: 2400, exercises: [] }) === null, "rest day, nothing to adjust: no message");
m = L.buildMorning({ todayStr: "2026-12-16", mt, meas: fresh, yRaw: 4200, exercises: [] });
ok(m && /walk/i.test(m.title), "rest day after a big day still gets a plan");
ok(L.buildMorning({ todayStr: "2026-12-15", mt: null, meas: [], yRaw: 3000, exercises: stairs }) === null, "no macro targets: no message");
m = L.buildMorning({ todayStr: "2026-12-15", mt: { ...mt, goalName: "Lean Bulk" }, meas: fresh, yRaw: 5000, exercises: stairs });
ok(m && /No change/.test(m.body), "bulking: a big day alone changes nothing");

// ── post-meal walk ──
const now = new Date("2026-12-16T19:00:00Z"); // 12:00 Denver
const ago = (min) => new Date(now.getTime() - min * 60000).toISOString();
const row = (min, kcal) => ({ created_at: ago(min), log_date: "2026-12-16", kcal });
const w = (rows, extra = {}) => L.detectWalk({ now, tz: "America/Denver", rows, ...extra });
ok(w([row(30, 400), row(31, 300)]) !== null, "700 cal meal, 30 min ago -> walk");
ok(w([row(30, 400)]) === null, "400 cal is not a big meal");
ok(w([row(10, 900)]) === null, "too soon (10 min)");
ok(w([row(70, 900)]) === null, "too late (70 min)");
ok(w([row(30, 300), row(28, 300)]) !== null, "meal logged in two taps sums");
ok(w([row(90, 500), row(30, 300)]) === null, "separate meals are not summed");
ok(w([row(30, 900)], { lastWalkAt: ago(15) }) === null, "cooldown after a recent reminder");
ok(w([row(30, 900)], { lastWalkAt: ago(300) }) !== null, "old reminder does not block");
ok(w([{ ...row(30, 900), log_date: "2026-12-15" }]) === null, "entry dated yesterday is ignored");
ok(L.detectWalk({ now: new Date("2026-12-16T05:00:00Z"), tz: "America/Denver", rows: [{ created_at: new Date("2026-12-16T04:30:00Z").toISOString(), log_date: "2026-12-15", kcal: 900 }] }) === null, "10 pm local: quiet hours");
ok(L.detectWalk({ now: new Date("2026-12-16T12:00:00Z"), tz: "America/Denver", rows: [{ created_at: new Date("2026-12-16T11:30:00Z").toISOString(), log_date: "2026-12-16", kcal: 900 }] }) === null, "4:30 am local: quiet hours");

console.log(fail ? `${fail} of ${n} checks FAILED` : `All ${n} checks passed`);
process.exit(fail ? 1 : 0);
