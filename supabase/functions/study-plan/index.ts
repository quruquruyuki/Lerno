// 勉強ノート（study）：資格の名前と受験日だけから、出題範囲を学習の単位に分けた一覧を返す Edge Function
// （教科書や目次の写真がなくても、試験日までの毎日の計画を作れるようにするため）
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   ANTHROPIC_API_KEY … AI
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
// モデルは共通設定 app_settings の study/plan_model（なければ study/toc_model）

import { createClient } from "npm:@supabase/supabase-js@2";

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY", "CLAUDE_API_KEY");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase();
const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false } });
const DEFAULT_MODEL = "claude-sonnet-5-6";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

async function setting(key: string): Promise<string> {
  const { data } = await admin.from("app_settings").select("key,value").eq("app", "study").in("key", [key, "toc_model"]);
  const m = new Map((data ?? []).map((r) => [r.key, r.value]));
  const v = m.get(key) ?? m.get("toc_model");
  return typeof v === "string" && v.trim() ? v.trim() : DEFAULT_MODEL;
}

async function whoami(req: Request): Promise<string> {
  if (!ALLOWED_EMAIL) throw new HttpError(500, "ALLOWED_EMAIL が設定されていません");
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new HttpError(401, "ログインしてください");
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data?.user) throw new HttpError(401, "ログインの期限が切れました。もう一度ログインしてください");
  if ((data.user.email ?? "").toLowerCase() !== ALLOWED_EMAIL) throw new HttpError(403, "このアカウントでは使えません");
  return data.user.id;
}

// deno-lint-ignore no-explicit-any
async function claude(model: string, content: string, tool: any, system: string, maxTokens: number) {
  if (!ANTHROPIC_API_KEY) throw new HttpError(500, "ANTHROPIC_API_KEY が設定されていません");
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model, max_tokens: maxTokens, system,
        tools: [tool], tool_choice: { type: "tool", name: tool.name },
        messages: [{ role: "user", content }],
      }),
    });
    if (r.ok) {
      const d = await r.json();
      // deno-lint-ignore no-explicit-any
      const t = (d.content ?? []).find((c: any) => c.type === "tool_use");
      if (t) return t.input;
      throw new HttpError(502, "AIの返事を読めませんでした");
    }
    const txt = await r.text();
    console.error("anthropic", model, r.status, txt.slice(0, 800));
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 1500 * 2 ** i)); continue; }
    throw new HttpError(502, `AIエラー (${r.status}): ${txt.slice(0, 300)}`);
  }
  throw new HttpError(502, "AIが混み合っています。少し待ってもう一度お試しください");
}

const SYL_TOOL = {
  name: "save_syllabus",
  description: "資格試験の出題範囲を、学習計画のもとになる単位の一覧として記録する",
  input_schema: {
    type: "object",
    properties: {
      known: { type: "boolean", description: "その資格・試験の出題範囲を知っていれば true。知らない・特定できない場合は false" },
      exam_name: { type: "string", description: "試験の正式な名前" },
      typical_hours: { type: "integer", description: "初学者が合格に必要と一般に言われる勉強時間の目安（時間）。わからなければ 0" },
      chapters: {
        type: "array",
        description: "学習の単位の一覧。勉強する順番に並べる（基礎→応用→過去問・模擬試験の演習）。10〜60個。1単位は1〜3回の勉強で終わる大きさ",
        items: {
          type: "object",
          properties: {
            part: { type: "string", description: "科目・分野の名前（例：労働基準法、データの種類）。なければ空" },
            title: { type: "string", description: "単位の名前（何を勉強するかがわかる短い言葉）" },
            est_min: { type: "integer", description: "この単位を理解して問題を解き終えるまでの目安の分数（20〜240）" },
            tip: { type: "string", description: "この単位で押さえるポイントや、よく出る所を1文で" },
          },
          required: ["title", "est_min"],
        },
      },
      note: { type: "string", description: "利用者への一言（2文まで）。使える時間が足りなさそうならそのこと。試験制度が変わっている可能性があるので最新の出題範囲は公式の案内で確かめてほしい、ということも添える" },
    },
    required: ["known", "chapters", "note"],
  },
};

const isYmd = (s: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ""));
// deno-lint-ignore no-explicit-any
async function syllabus(body: any) {
  const exam = String(body.exam ?? "").trim().slice(0, 100);
  if (!exam) throw new HttpError(400, "資格・試験の名前を入れてください");
  const examDate = isYmd(body.exam_date) ? String(body.exam_date) : "";
  const today = isYmd(body.today) ? String(body.today) : new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const budget = Math.max(0, Math.min(100000, Math.round(Number(body.budget_min) || 0)));
  const reviewDays = Math.max(0, Math.min(60, Math.round(Number(body.review_days) || 0)));
  const material = String(body.material ?? "").trim().slice(0, 200);
  const week = String(body.week ?? "").slice(0, 120);
  const lines = [
    `資格・試験：${exam}`,
    examDate ? `受験日：${examDate}（今日は${today}）` : `受験日：未定（今日は${today}）`,
    week ? `勉強できる時間：${week}` : "",
    budget ? `試験前の復習期間（${reviewDays}日）を除いて、試験までに使える勉強時間：合計${budget}分（約${Math.round(budget / 60)}時間）` : "",
    material ? `使う教材：${material}` : "",
    "この試験の出題範囲全体を、勉強する順番の「学習の単位」に分けてください。",
    "・出題範囲を漏れなく覆う。配点の大きい分野・よく出る分野には時間を多めに配る",
    "・最後のほうに、過去問・模擬試験の演習の単位を入れる",
    budget ? "・各単位の目安の合計は、使える時間の8〜9割に収まるように調整する。どうしても収まらない場合は削りすぎず、その旨を note に書く" : "",
  ].filter((x) => x !== "");
  const model = await setting("plan_model");
  const out = await claude(model, lines.join("\n"), SYL_TOOL,
    "あなたは資格試験の学習計画をつくるコーチです。試験の出題範囲を正確に知っている場合だけ一覧を作り、知らない試験については作り話をせず known を false にします。", 8000);
  // deno-lint-ignore no-explicit-any
  const chapters = (Array.isArray(out.chapters) ? out.chapters : []).filter((c: any) => c && String(c.title ?? "").trim()).slice(0, 80);
  if (!out.known || !chapters.length) {
    throw new HttpError(422, out.note || "この資格の出題範囲がわかりませんでした。正式な名前で入れるか、目次の写真から作ってください");
  }
  return { exam_name: String(out.exam_name ?? exam), typical_hours: Number(out.typical_hours) || 0, chapters, note: String(out.note ?? "") };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    await whoami(req);
    if (body.action === "syllabus") return json(await syllabus(body));
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
