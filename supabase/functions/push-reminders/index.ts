// deno-lint-ignore-file no-explicit-any
// Supabase Edge Function: push-reminders
//
// - Cron (every 15 min, header x-cron-secret): sends each subscription its morning cardio plan once a day
//   and a "10 minute walk" nudge after a big meal is logged.
// - GET ?action=vapid: returns the public push key the app needs to subscribe. The key pair is created on
//   first use and kept in public.push_config (service role only), so no secret is ever typed or pasted.
// - POST ?action=test (signed-in user): sends a test notification to that user's own devices.
//
// Deployed with verify_jwt=false because it does its own auth (cron secret or the user's JWT).
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { addDays, buildMorning, dayNameFor, detectWalk, localParts, morningDue, mtFromRow } from "./logic.js";

const SITE = "https://iron-lung-tawny.vercel.app";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function config(): Promise<Record<string, string>> {
  const read = async () => {
    const { data, error } = await sb.from("push_config").select("key,value");
    if (error) throw error;
    return Object.fromEntries((data || []).map((r: any) => [r.key, r.value]));
  };
  let cfg = await read();
  if (!cfg.vapid_public || !cfg.vapid_private) {
    const k = webpush.generateVAPIDKeys();
    // If two first calls race, the first insert wins and both re-read the same pair below.
    const { error } = await sb.from("push_config").upsert([{ key: "vapid_public", value: k.publicKey }, { key: "vapid_private", value: k.privateKey }], { onConflict: "key", ignoreDuplicates: true });
    if (error) throw error;
    cfg = await read();
  }
  return cfg;
}

const sumCalories = (rows: any[]) => rows.reduce((s, r) => s + (parseFloat(r.foods?.calories) || 0) * (parseFloat(r.portions) || 1), 0);

// Same inputs the Train tab card uses, read with the service role but always filtered to one user.
async function morningFor(userId: string, todayStr: string) {
  const dayName = dayNameFor(todayStr);
  const [mtR, prog, meals, meas] = await Promise.all([
    sb.from("macro_targets").select("*").eq("user_id", userId).eq("is_active", true).limit(1),
    sb.from("programs").select("id").eq("is_active", true).limit(1),
    sb.from("meal_log").select("portions,foods(calories)").eq("user_id", userId).eq("log_date", addDays(todayStr, -1)),
    sb.from("measurements").select("measure_date,bodyweight_lb,waist_in").eq("user_id", userId).gte("measure_date", addDays(todayStr, -180)).order("measure_date"),
  ]);
  for (const r of [mtR, prog, meals, meas]) if (r.error) throw r.error;
  const mt = mtFromRow(mtR.data?.[0]);
  if (!mt) return null;
  let exercises: any[] = [];
  if (dayName !== "Rest" && prog.data?.[0]) {
    const { data, error } = await sb.from("training_days").select("name,training_day_exercises(exercise_order,exercises(name,cues,is_cardio))").eq("program_id", prog.data[0].id).eq("name", dayName).limit(1);
    if (error) throw error;
    exercises = (data?.[0]?.training_day_exercises || []).sort((a: any, b: any) => a.exercise_order - b.exercise_order).map((t: any) => ({ name: t.exercises?.name, cues: t.exercises?.cues, isCardio: !!t.exercises?.is_cardio }));
  }
  const yRaw = meals.data?.length ? sumCalories(meals.data) : null;
  return buildMorning({ todayStr, mt, meas: meas.data || [], yRaw, exercises });
}

async function recentMeals(userId: string) {
  const since = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const { data, error } = await sb.from("meal_log").select("created_at,log_date,portions,foods(calories)").eq("user_id", userId).gte("created_at", since).order("created_at");
  if (error) throw error;
  return (data || []).map((r: any) => ({ created_at: r.created_at, log_date: r.log_date, kcal: (parseFloat(r.foods?.calories) || 0) * (parseFloat(r.portions) || 1) }));
}

async function send(sub: any, payload: unknown): Promise<"sent" | "gone" | "error"> {
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { TTL: 3600 });
    return "sent";
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) { await sb.from("push_subscriptions").delete().eq("id", sub.id); return "gone"; }
    console.error("push failed", e?.statusCode, e?.body || String(e));
    return "error";
  }
}

async function runCycle() {
  const now = new Date();
  const { data: subs, error } = await sb.from("push_subscriptions").select("*");
  if (error) throw error;
  const out = { subs: subs?.length || 0, morning: 0, walk: 0, errors: 0 };
  const morningCache = new Map<string, any>(), mealCache = new Map<string, any[]>();
  for (const sub of subs || []) {
    try {
      const due = morningDue(sub, now);
      if (due) {
        const key = sub.user_id + due;
        if (!morningCache.has(key)) morningCache.set(key, await morningFor(sub.user_id, due));
        const msg = morningCache.get(key);
        const r = msg ? await send(sub, msg) : "sent";
        if (msg && r === "sent") out.morning++;
        if (r === "error") out.errors++;
        // Mark the day done unless the send failed, so a transient error is retried on the next tick.
        if (r !== "error" && r !== "gone") await sb.from("push_subscriptions").update({ last_morning_date: due }).eq("id", sub.id);
        if (r === "gone") continue;
      }
      if (sub.walk_on) {
        if (!mealCache.has(sub.user_id)) mealCache.set(sub.user_id, await recentMeals(sub.user_id));
        const msg = detectWalk({ now, tz: sub.tz || "UTC", rows: mealCache.get(sub.user_id)!, lastWalkAt: sub.last_walk_at });
        if (msg) {
          const r = await send(sub, msg);
          if (r === "sent") { out.walk++; await sb.from("push_subscriptions").update({ last_walk_at: now.toISOString() }).eq("id", sub.id); }
          else if (r === "error") out.errors++;
        }
      }
    } catch (e) { out.errors++; console.error("subscription", sub.id, e); }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const action = new URL(req.url).searchParams.get("action") || "";
  try {
    const cfg = await config();
    webpush.setVapidDetails(SITE, cfg.vapid_public, cfg.vapid_private);
    if (req.method === "GET" && action === "vapid") return json({ publicKey: cfg.vapid_public });
    const secret = req.headers.get("x-cron-secret");
    if (secret && secret === cfg.cron_secret) return json(await runCycle());
    if (req.method === "POST" && action === "test") {
      const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u, error: ue } = await sb.auth.getUser(token);
      if (ue || !u?.user) return json({ error: "unauthorized" }, 401);
      const body = await req.json().catch(() => ({}));
      const { data: subs, error } = await sb.from("push_subscriptions").select("*").eq("user_id", u.user.id);
      if (error) throw error;
      if (!subs?.length) return json({ sent: 0, total: 0, note: "No devices subscribed" });
      let msg: any = { title: "IronLog reminders are on", body: "You will get your cardio plan each morning and a walk reminder after big meals.", tag: "ironlog-test", url: "/" };
      if (body.kind === "walk") msg = { title: "10 minute walk", body: "This is a test of the after-meal walk reminder.", tag: "ironlog-test", url: "/" };
      if (body.kind === "morning") msg = (await morningFor(u.user.id, localParts(subs[0].tz || "UTC").date)) || { title: "No cardio change today", body: "Rest day with nothing to adjust.", tag: "ironlog-test", url: "/" };
      let sent = 0;
      for (const s of subs) if ((await send(s, msg)) === "sent") sent++;
      return json({ sent, total: subs.length, preview: msg });
    }
    return json({ error: "unauthorized" }, 401);
  } catch (e: any) {
    console.error(e);
    return json({ error: String(e?.message || e) }, 500);
  }
});
