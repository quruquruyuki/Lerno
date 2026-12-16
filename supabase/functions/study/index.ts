// 学習支援アプリ（study）用 Edge Function
// ・toc     ：目次の写真を読んで、章の一覧（カリキュラムのもと）を返す
// ・quiz    ：章の範囲からオリジナルの確認問題を作って保存する（問題集の問題は写さない）
// ・explain ：わからないページの写真と質問から、ていねいな解説を作って保存する
// ・ask     ：解説の続きの質問に答える
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   ANTHROPIC_API_KEY … AI
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
// モデルは共通設定（app_settings: study/toc_model, quiz_model, explain_model）から読む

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
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const APP = "study";
const DEFAULT_MODEL = "claude-sonnet-5-5";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

// ── 共通設定 ──
let settingsCache: { at: number; map: Record<string, unknown> } | null = null;
async function setting(key: string, fallback: string): Promise<string> {
  if (!settingsCache || Date.now() - settingsCache.at > 60_000) {
    const map: Record<string, unknown> = {};
    const { data } = await admin.from("app_settings").select("app,key,value").in("app", ["global", APP]);
    for (const r of data ?? []) map[r.app === "global" ? `global.${r.key}` : r.key] = r.value;
    settingsCache = { at: Date.now(), map };
  }
  const v = settingsCache.map[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── ログイン確認 ──
async function whoami(req: Request): Promise<string> {
  if (!ALLOWED_EMAIL) throw new HttpError(500, "ALLOWED_EMAIL が設定されていません");
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new HttpError(401, "ログインしてください");
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data?.user) throw new HttpError(401, "ログインの期限が切れました。もう一度ログインしてください");
  if ((data.user.email ?? "").toLowerCase() !== ALLOWED_EMAIL) throw new HttpError(403, "このアカウントでは使えません");
  return data.user.id;
}

// ── Claude ──
// deno-lint-ignore no-explicit-any
async function claude(model: string, messages: any[], tool: any, system: string, maxTokens: number) {
  if (!ANTHROPIC_API_KEY) throw new HttpError(500, "ANTHROPIC_API_KEY が設定されていません");
  let forced = true;
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model, max_tokens: maxTokens,
        system: forced ? system : `${system}\n\n必ず ${tool.name} ツールを1回だけ呼び出して、結果を記録してください。`,
        tools: [tool],
        tool_choice: forced ? { type: "tool", name: tool.name } : { type: "auto" },
        messages,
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
    if (r.status === 400 && forced && /tool_choice/i.test(txt)) { forced = false; continue; }
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 1500 * 2 ** i)); continue; }
    throw new HttpError(502, `AIエラー (${r.status}): ${txt.slice(0, 300)}`);
  }
  throw new HttpError(502, "AIが混み合っています。少し待ってもう一度お試しください");
}
const img = (b64: string) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } });
function images(body: { images?: unknown }, max: number): string[] {
  const a = Array.isArray(body.images) ? body.images.filter((x) => typeof x === "string" && x.length > 100) as string[] : [];
  if (a.length > max) throw new HttpError(400, `写真は${max}枚までです`);
  return a;
}
const MATH = "数式は $...$（行内）または $$...$$（独立した行）のLaTeXで書く。Markdownの見出し（##）・太字（**）・箇条書き（- ）を使ってよい。";

// ── 目次 → 章の一覧 ──
const TOC_TOOL = {
  name: "save_toc",
  description: "目次から読み取った章・節の一覧を記録する",
  input_schema: {
    type: "object",
    properties: {
      readable: { type: "boolean", description: "本の目次として読めたら true" },
      book_title: { type: "string", description: "本の名前がわかれば。わからなければ空" },
      chapters: {
        type: "array",
        description: "学習の単位の一覧。目次の順番どおり。1単位＝1〜2回の勉強（30〜90分）で終わる大きさにする。細かすぎる項目はまとめ、大きすぎる章は節で分ける。前書き・索引・奥付は入れない。模擬問題・過去問の回は1回ずつ単位にする",
        items: {
          type: "object",
          properties: {
            part: { type: "string", description: "属する大きな章・部の名前（例：第1章 データの種類）。なければ空" },
            title: { type: "string", description: "単位の名前（目次の言葉のまま。番号も残す）" },
            pages: { type: "string", description: "ページ範囲（例：12-25）。わからなければ空" },
            est_min: { type: "integer", description: "初学者がこの単位を理解して問題を解き終えるまでの目安の分数（20〜120）" },
            tip: { type: "string", description: "この単位で押さえるポイントや、つまずきやすい所を1文で" },
          },
          required: ["title", "est_min"],
        },
      },
      note: { type: "string", description: "読み取れなかった所など、利用者への一言。なければ空" },
    },
    required: ["readable", "chapters"],
  },
};
// deno-lint-ignore no-explicit-any
async function toc(_uid: string, body: any) {
  const pics = images(body, 8);
  if (!pics.length) throw new HttpError(400, "目次の写真を選んでください");
  const exam = String(body.exam ?? "").slice(0, 100);
  const model = await setting("toc_model", DEFAULT_MODEL);
  const out = await claude(model, [{
    role: "user",
    content: [
      ...pics.map(img),
      { type: "text", text: `これは資格試験の勉強に使う本の目次の写真です（${pics.length}枚、順番どおり）。${exam ? `試験：${exam}。` : ""}\n学習計画のもとになる「学習の単位」の一覧にしてください。` },
    ],
  }], TOC_TOOL, "あなたは資格試験の学習計画をつくるコーチです。目次の文字を正確に読み取り、勉強しやすい大きさの単位に分けます。", 6000);
  if (!out.readable || !Array.isArray(out.chapters) || !out.chapters.length) {
    throw new HttpError(422, out.note || "目次として読み取れませんでした。明るい場所で真上から撮ってみてください");
  }
  return out;
}

// ── 確認問題 ──
const QUIZ_TOOL = {
  name: "save_quiz",
  description: "確認問題を記録する",
  input_schema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "問題文。計算問題なら必要な数値をすべて入れる。" + MATH },
            choices: { type: "array", items: { type: "string" }, description: "選択肢（4つか5つ）。" + "数式は $...$" },
            answer: { type: "integer", description: "正解の選択肢の番号（0始まり）" },
            explanation: { type: "string", description: "なぜその答えになるか。計算なら途中式も。間違えやすい選択肢がなぜ違うかも一言。3〜8文。" + MATH },
          },
          required: ["question", "choices", "answer", "explanation"],
        },
      },
    },
    required: ["questions"],
  },
};
// deno-lint-ignore no-explicit-any
async function quiz(uid: string, body: any) {
  const chapterId = String(body.chapter_id ?? "");
  const count = Math.max(1, Math.min(10, Number(body.count) || 5));
  const { data: ch } = await admin.from("sd_chapters").select("id,book_id,part,title,tip,user_id").eq("id", chapterId).single();
  if (!ch || ch.user_id !== uid) throw new HttpError(404, "章が見つかりません");
  const { data: book } = await admin.from("sd_books").select("title,exam").eq("id", ch.book_id).single();
  const { data: prev } = await admin.from("sd_questions").select("question").eq("chapter_id", ch.id).order("created_at", { ascending: false }).limit(30);
  const prevText = (prev ?? []).map((p, i) => `${i + 1}. ${String(p.question).slice(0, 80)}`).join("\n");
  const model = await setting("quiz_model", DEFAULT_MODEL);
  const out = await claude(model, [{
    role: "user",
    content: `試験：${book?.exam || book?.title || ""}\n範囲：${ch.part ? ch.part + " ／ " : ""}${ch.title}\n${ch.tip ? `ポイント：${ch.tip}\n` : ""}
この範囲を学び終えた人の理解を確かめる、オリジナルの確認問題を${count}問作ってください。
・その試験の本番に近い形式・難しさの選択式（4〜5択）にする。公式問題集や過去問の問題文をそのまま写さない
・用語の意味だけでなく、計算・グラフの読み取り・使い分けを問う問題も混ぜる
・答えは1つに決まるようにし、計算は必ず検算する
${prevText ? `・すでに作った次の問題とは違う切り口にする：\n${prevText}` : ""}`,
  }], QUIZ_TOOL, "あなたは資格試験の問題作成者です。正確さを最優先にし、答えが割れる問題や計算ミスのある問題は作りません。", 8000);
  // deno-lint-ignore no-explicit-any
  const rows = (out.questions ?? []).filter((q: any) => q?.question && Array.isArray(q.choices) && q.choices.length >= 2 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < q.choices.length)
    // deno-lint-ignore no-explicit-any
    .map((q: any) => ({ user_id: uid, book_id: ch.book_id, chapter_id: ch.id, question: q.question, choices: q.choices, answer: q.answer, explanation: q.explanation ?? "" }));
  if (!rows.length) throw new HttpError(502, "問題を作れませんでした。もう一度お試しください");
  const { data, error } = await admin.from("sd_questions").insert(rows).select("*");
  if (error) throw new HttpError(500, error.message);
  return { questions: data };
}

// ── 写真で質問 ──
const EXPLAIN_TOOL = {
  name: "save_explain",
  description: "解説を記録する",
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string", description: "あとで見返すときの短い見出し（例：標準偏差の求め方、p.34 問3）" },
      page_text: { type: "string", description: "写真に写っている問題・説明のうち、質問に関係する部分の要点（あとで続きの質問に答えるためのメモ。400字以内）" },
      answer: { type: "string", description: "解説本文。" + MATH },
    },
    required: ["title", "answer"],
  },
};
const TUTOR = (exam: string) => `あなたは${exam || "資格試験"}を教える、やさしくて正確な家庭教師です。
・相手は社会人の学び直し。前提になる知識から順に、ていねいに説明する
・まず結論を1〜2文、そのあと「なぜそうなるか」を順を追って。計算は途中式を省かない
・身近な具体例や小さな数字の例で、イメージがわくようにする
・最後に「ここがポイント」を1〜3点でまとめる
・写真の文字が読めない所は推測せず、そう伝える
・${MATH}`;
// deno-lint-ignore no-explicit-any
async function explain(uid: string, body: any) {
  const pics = images(body, 4);
  const q = String(body.q ?? "").trim().slice(0, 2000);
  if (!pics.length && !q) throw new HttpError(400, "写真か質問を入れてください");
  const bookId = String(body.book_id ?? "");
  const { data: book } = await admin.from("sd_books").select("id,title,exam,user_id").eq("id", bookId).single();
  if (!book || book.user_id !== uid) throw new HttpError(404, "ブックが見つかりません");
  let chTitle = "";
  if (body.chapter_id) {
    const { data: ch } = await admin.from("sd_chapters").select("title").eq("id", body.chapter_id).eq("user_id", uid).single();
    chTitle = ch?.title ?? "";
  }
  const model = await setting("explain_model", DEFAULT_MODEL);
  const out = await claude(model, [{
    role: "user",
    content: [
      ...pics.map(img),
      { type: "text", text: `${chTitle ? `いま勉強している所：${chTitle}\n` : ""}${q || "この写真の内容が理解できません。ていねいに解説してください。"}` },
    ],
  }], EXPLAIN_TOOL, TUTOR(book.exam || book.title), 6000);
  const chat = [{ role: "user", text: q || "この写真の内容を解説してください", pics: pics.length }, { role: "ai", text: out.answer }];
  const { data, error } = await admin.from("sd_explains").insert({
    user_id: uid, book_id: book.id, chapter_id: body.chapter_id || null,
    title: String(out.title ?? "質問").slice(0, 120), page_text: String(out.page_text ?? "").slice(0, 2000), chat,
  }).select("*").single();
  if (error) throw new HttpError(500, error.message);
  return data;
}
const ASK_TOOL = {
  name: "save_answer",
  description: "回答を記録する",
  input_schema: { type: "object", properties: { answer: { type: "string", description: "回答。" + MATH } }, required: ["answer"] },
};
// deno-lint-ignore no-explicit-any
async function ask(uid: string, body: any) {
  const q = String(body.q ?? "").trim().slice(0, 2000);
  if (!q) throw new HttpError(400, "質問を入れてください");
  const { data: ex } = await admin.from("sd_explains").select("*").eq("id", String(body.id ?? "")).single();
  if (!ex || ex.user_id !== uid) throw new HttpError(404, "見つかりません");
  const { data: book } = await admin.from("sd_books").select("title,exam").eq("id", ex.book_id).single();
  const hist = (ex.chat ?? []).slice(-12);
  const messages = [
    { role: "user", content: `（最初に送った写真の要点）\n${ex.page_text || "なし"}\n\n${hist[0]?.text ?? ""}` },
    // deno-lint-ignore no-explicit-any
    ...hist.slice(1).map((m: any) => ({ role: m.role === "user" ? "user" : "assistant", content: String(m.text) })),
    { role: "user", content: q },
  ];
  // 役割が交互になるように整える
  // deno-lint-ignore no-explicit-any
  const fixed: any[] = [];
  for (const m of messages) {
    if (fixed.length && fixed[fixed.length - 1].role === m.role) fixed[fixed.length - 1].content += "\n\n" + m.content;
    else fixed.push({ ...m });
  }
  const model = await setting("explain_model", DEFAULT_MODEL);
  const out = await claude(model, fixed, ASK_TOOL, TUTOR(book?.exam || book?.title || ""), 4000);
  const chat = [...(ex.chat ?? []), { role: "user", text: q }, { role: "ai", text: out.answer }];
  const { error } = await admin.from("sd_explains").update({ chat, updated_at: new Date().toISOString() }).eq("id", ex.id);
  if (error) throw new HttpError(500, error.message);
  return { chat };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    const uid = await whoami(req);
    switch (body.action) {
      case "toc": return json(await toc(uid, body));
      case "quiz": return json(await quiz(uid, body));
      case "explain": return json(await explain(uid, body));
      case "ask": return json(await ask(uid, body));
      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
