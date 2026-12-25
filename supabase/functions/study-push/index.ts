// Lerno（study）のポモドーロ通知
// アプリが sd_timers に {timer_id, fire_at, title, body} を書いてこの関数を呼ぶ。
// 関数は fire_at まで待ち、その行が残っていれば（一時停止・終了で消されていなければ）Web Push で通知する。
// 長い待ち時間は処理時間の上限を超えないよう、自分自身を呼び直してリレーする（Gritlogの休憩タイマーと同じしくみ）。
// 通知の鍵（VAPID）はGritlogと共用（wl_secrets）。リレーの合言葉は sd_config の cron_key。
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_WAIT = 110_000;

let relayToken = "";
let ready = false;
async function init() {
  if (ready) return;
  const { data, error } = await admin.from("wl_secrets").select("name,value");
  if (error) throw error;
  const s = Object.fromEntries((data ?? []).map((r) => [r.name, r.value]));
  webpush.setVapidDetails("https://quruquruyuki.github.io/Study/", s.vapid_public, s.vapid_private);
  const { data: c } = await admin.from("sd_config").select("value").eq("key", "cron_key").single();
  relayToken = c?.value ?? "";
  ready = true;
}

async function send(userId: string, title: string, body: string, tag: string) {
  const { data: subs } = await admin.from("sd_push_subs").select("endpoint,p256dh,auth").eq("user_id", userId);
  const payload = JSON.stringify({ title, body, tag });
  let sent = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 120, urgency: "high" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await admin.from("sd_push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, String(e));
    }
  }
  return sent;
}

async function run(timerId: string) {
  const started = Date.now();
  while (true) {
    const { data: t } = await admin.from("sd_timers").select("*").eq("timer_id", timerId).maybeSingle();
    if (!t) return; // 一時停止・終了で消された
    const rem = new Date(t.fire_at).getTime() - Date.now();
    if (rem <= 300) {
      await admin.from("sd_timers").delete().eq("timer_id", timerId);
      await send(t.user_id, t.title, t.body ?? "", "pomodoro");
      return;
    }
    const budget = MAX_WAIT - (Date.now() - started);
    if (rem > budget) {
      await sleep(Math.max(0, budget - 5_000));
      await fetch(`${SB_URL}/functions/v1/study-push`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ relay: relayToken, timer_id: timerId }),
      });
      return;
    }
    await sleep(rem);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    await init();
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    if (body.relay) {
      if (!relayToken || body.relay !== relayToken) return json({ error: "forbidden" }, 403);
      EdgeRuntime.waitUntil(run(String(body.timer_id)));
      return json({ ok: true }, 202);
    }
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data, error } = await admin.auth.getUser(jwt);
    if (error || !data.user) return json({ error: "ログインしてください" }, 401);
    if (body.test) {
      const n = await send(data.user.id, "🍅 Lerno", "テスト通知です。ポモドーロが終わるとこう届きます", "test");
      return json({ ok: true, sent: n });
    }
    if (!body.timer_id) return json({ error: "timer_id がありません" }, 400);
    const { data: t } = await admin.from("sd_timers").select("user_id").eq("timer_id", String(body.timer_id)).maybeSingle();
    if (!t || t.user_id !== data.user.id) return json({ error: "見つかりません" }, 404);
    EdgeRuntime.waitUntil(run(String(body.timer_id)));
    return json({ ok: true }, 202);
  } catch (e) {
    console.error(e);
    return json({ error: String(e) }, 500);
  }
});
