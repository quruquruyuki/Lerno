// 学習支援アプリ（study）用 Edge Function
// ・toc     ：目次の写真を読んで、章の一覧（カリキュラムのもと）を返す
// ・quiz    ：章の範囲からオリジナルの確認問題を作って保存する（問題集の問題は写さない）
// ・explain ：わからないページの写真と質問から、ていねいな解説を作って保存する
// ・ask     ：解説の続きの質問に答える
// ・daily   ：1日の勉強をAIがまとめて、Notionの「勉強ノート」データベースに保存する
//             （毎日0:05に前日分を自動で。アプリからは「いま送る」でも呼べる）
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   ANTHROPIC_API_KEY … AI
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
//   NOTION_API_KEY    … 1日のまとめの保存
// モデルは共通設定（app_settings: study/toc_model, quiz_model, explain_model, daily_model）から読む
// 自動実行（cron）は、ヘッダー x-cron-key が sd_config の cron_key と一致したときだけ動く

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
const NOTION_API_KEY = env("NOTION_API_KEY", "NOTION_TOKEN");
// 「勉強ノート」データベース（秘密情報ではないので直接書いている。STUDY_DATA_SOURCE_ID で上書き可）
const NOTION_DS = () => env("STUDY_DATA_SOURCE_ID") || "43885790-2406-81ee-a02f-000bd4e7d5ca";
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


// ── 1日のまとめ → Notion ──
const jstYmd = (d: Date) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
const jstYesterday = () => jstYmd(new Date(Date.now() - 86400_000));
async function notionReq(path: string, method: string, body?: unknown) {
  if (!NOTION_API_KEY) throw new HttpError(500, "NOTION_API_KEY が設定されていません");
  const r = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${NOTION_API_KEY}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) {
    const msg = d.message ?? String(r.status);
    if (r.status === 404 || /Could not find/i.test(msg)) {
      throw new HttpError(502, "Notionの「勉強ノート」が見えません。データベースの「…」→「接続」から、ほかのアプリで使っているインテグレーションを追加してください");
    }
    throw new HttpError(502, `Notion: ${msg}`);
  }
  return d;
}
// $...$ の数式は Notion の数式として入れる
function rt(src: string) {
  const s = String(src ?? "").slice(0, 1900);
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  const re = /\$\$([^$]+)\$\$|\$([^$\n]+)\$/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push({ type: "text", text: { content: s.slice(last, m.index) } });
    out.push({ type: "equation", equation: { expression: (m[1] ?? m[2]).trim() } });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ type: "text", text: { content: s.slice(last) } });
  return out.length ? out.slice(0, 90) : [{ type: "text", text: { content: "" } }];
}
const plain = (s: string) => [{ type: "text", text: { content: String(s ?? "").slice(0, 1900) } }];
const h2 = (s: string) => ({ object: "block", type: "heading_2", heading_2: { rich_text: plain(s) } });
const para = (s: string) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rt(s) } });
const li = (s: string) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(s) } });
const todoB = (s: string) => ({ object: "block", type: "to_do", to_do: { rich_text: rt(s), checked: false } });
// deno-lint-ignore no-explicit-any
const toggle = (s: string, kids: any[]) => ({ object: "block", type: "toggle", toggle: { rich_text: rt(s), children: kids.slice(0, 20) } });

const DAILY_TOOL = {
  name: "save_daily",
  description: "1日の勉強のまとめを記録する",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "今日の勉強を2〜3文で（何をどれだけやり、どこまで理解できたか）" },
      points: { type: "array", items: { type: "string" }, description: "今日学んだ大事なポイント（3〜8個）。公式や用語の意味を、あとで見返して思い出せる形で1〜2文ずつ。" + MATH },
      weak: { type: "array", items: { type: "string" }, description: "間違えた問題や質問から見える、苦手・要復習のところ（0〜5個）" },
      next: { type: "array", items: { type: "string" }, description: "次にやるとよいこと（1〜3個）" },
    },
    required: ["summary", "points", "weak", "next"],
  },
};
// deno-lint-ignore no-explicit-any
async function dailyOne(uid: string, book: any, day: string) {
  const dayStart = new Date(Date.parse(day + "T00:00:00+09:00")).toISOString();
  const [{ data: sess }, { data: atts }, { data: chs }, { data: exs }, { data: lss }] = await Promise.all([
    admin.from("sd_sessions").select("minutes,chapter_id").eq("user_id", uid).eq("book_id", book.id).eq("day", day),
    admin.from("sd_attempts").select("ok,picked,question_id").eq("user_id", uid).eq("book_id", book.id).eq("day", day),
    admin.from("sd_chapters").select("id,title,part,status,done_at,tip").eq("book_id", book.id).order("ord"),
    admin.from("sd_explains").select("title,chat,updated_at,created_at").eq("user_id", uid).eq("book_id", book.id)
      .gte("updated_at", dayStart),
    admin.from("sd_lessons").select("chapter_id,units,current,done,chat,updated_at").eq("user_id", uid).eq("book_id", book.id).gte("updated_at", dayStart),
  ]);
  const chMap = new Map((chs ?? []).map((c) => [c.id, c]));
  const exToday = (exs ?? []).filter((e) => jstYmd(new Date(e.updated_at)) === day || jstYmd(new Date(e.created_at)) === day);
  const doneToday = (chs ?? []).filter((c) => c.done_at && jstYmd(new Date(c.done_at)) === day);
  const minutes = (sess ?? []).reduce((n, s) => n + (s.minutes || 0), 0);
  const lsToday = (lss ?? []).filter((l) => jstYmd(new Date(l.updated_at)) === day);
  if (!minutes && !(atts ?? []).length && !exToday.length && !doneToday.length && !lsToday.length) return null;

  const byCh = new Map<string, number>();
  for (const s of sess ?? []) if (s.chapter_id) byCh.set(s.chapter_id, (byCh.get(s.chapter_id) ?? 0) + s.minutes);
  const studied = [...new Set([...byCh.keys(), ...doneToday.map((c) => c.id), ...lsToday.map((l) => l.chapter_id)])].map((id) => chMap.get(id)).filter(Boolean);

  const qIds = [...new Set((atts ?? []).map((a) => a.question_id).filter(Boolean))];
  const { data: qrows } = qIds.length ? await admin.from("sd_questions").select("id,chapter_id,question,choices,answer,explanation").in("id", qIds) : { data: [] };
  const qMap = new Map((qrows ?? []).map((q) => [q.id, q]));
  const total = (atts ?? []).length, correct = (atts ?? []).filter((a) => a.ok).length;
  const wrong = (atts ?? []).filter((a) => !a.ok).map((a) => ({ a, q: qMap.get(a.question_id) })).filter((x) => x.q);
  const wrongUniq = [...new Map(wrong.map((x) => [x.q!.id, x])).values()];

  // AIに渡す材料
  const lines: string[] = [];
  lines.push(`試験：${book.exam || book.title}`, `日付：${day}`, `勉強時間：${minutes}分`);
  if (studied.length) lines.push("【勉強した章】", ...studied.map((c) => `- ${c!.title}${byCh.get(c!.id) ? `（${byCh.get(c!.id)}分）` : ""}${c!.done_at && jstYmd(new Date(c!.done_at)) === day ? "【完了】" : ""}${c!.tip ? `／ポイント：${c!.tip}` : ""}`));
  if (total) {
    lines.push(`【確認問題】${total}問中${correct}問正解`);
    for (const q of (qrows ?? []).slice(0, 15)) {
      const ok = (atts ?? []).filter((a) => a.question_id === q.id).every((a) => a.ok);
      lines.push(`- ${ok ? "○" : "×"} ${String(q.question).slice(0, 200)}／正解：${q.choices?.[q.answer] ?? ""}／解説：${String(q.explanation).slice(0, 300)}`);
    }
  }
  // deno-lint-ignore no-explicit-any
  const lessonLines = lsToday.map((l: any) => {
    const ch = chMap.get(l.chapter_id);
    const seen = (l.units ?? []).slice(0, l.done ? undefined : (l.current ?? 0) + 1);
    // deno-lint-ignore no-explicit-any
    return { title: ch?.title ?? "", units: seen.map((u: any) => u.title), text: seen.map((u: any) => `「${u.title}」${String(u.text).slice(0, 600)}`).join("\n"), qs: (l.chat ?? []).filter((m: any) => m.role === "user").map((m: any) => String(m.text).slice(0, 150)) };
  });
  if (lessonLines.length) {
    lines.push("【受けた授業】");
    for (const l of lessonLines) lines.push(`- ${l.title}：${l.units.join("／")}\n${l.text.slice(0, 2500)}${l.qs.length ? `\n授業中の質問：${l.qs.join("／")}` : ""}`);
  }
  if (exToday.length) {
    lines.push("【質問したこと】");
    // deno-lint-ignore no-explicit-any
    for (const e of exToday.slice(0, 6)) {
      // deno-lint-ignore no-explicit-any
      const ai = (e.chat ?? []).filter((m: any) => m.role === "ai").map((m: any) => m.text).join("\n");
      // deno-lint-ignore no-explicit-any
      const qs = (e.chat ?? []).filter((m: any) => m.role === "user").map((m: any) => String(m.text).slice(0, 150)).join("／");
      lines.push(`- ${e.title}：質問「${qs}」／解説の要点：${ai.slice(0, 900)}`);
    }
  }
  const model = await setting("daily_model", DEFAULT_MODEL);
  const out = await claude(model, [{ role: "user", content: lines.join("\n") + "\n\nこの日の勉強を、あとで見返して復習できるノートとしてまとめてください。材料にないことは書かないでください。" }],
    DAILY_TOOL, `あなたは${book.exam || book.title}の勉強をサポートする家庭教師です。学習者の1日の勉強記録から、復習用のノートを作ります。`, 3000);

  const arr = (a: unknown) => (Array.isArray(a) ? a : []).map(String).filter((x) => x.trim());
  // deno-lint-ignore no-explicit-any
  const blocks: any[] = [];
  if (out.summary) blocks.push(para(out.summary));
  if (arr(out.points).length) blocks.push(h2("今日学んだこと"), ...arr(out.points).slice(0, 15).map(li));
  if (arr(out.weak).length) blocks.push(h2("苦手・要復習"), ...arr(out.weak).slice(0, 8).map(li));
  if (wrongUniq.length) {
    blocks.push(h2("間違えた問題"));
    for (const { q } of wrongUniq.slice(0, 10)) {
      blocks.push(toggle(String(q!.question).slice(0, 300), [
        para(`正解：${q!.choices?.[q!.answer] ?? ""}`),
        para(String(q!.explanation ?? "").slice(0, 1500)),
      ]));
    }
  }
  if (exToday.length) {
    blocks.push(h2("質問したこと"));
    for (const e of exToday.slice(0, 8)) {
      // deno-lint-ignore no-explicit-any
      const ai = (e.chat ?? []).filter((m: any) => m.role === "ai").map((m: any) => String(m.text));
      blocks.push(toggle(e.title || "質問", ai.slice(0, 4).flatMap((t: string) => t.split(/\n{2,}/).filter((x) => x.trim()).slice(0, 8).map((x) => para(x.replace(/^#+\s*/, ""))))));
    }
  }
  if (lessonLines.length) {
    blocks.push(h2("受けた授業"));
    for (const l of lessonLines) blocks.push(li(`${l.title}：${l.units.join("／")}`));
  }
  if (arr(out.next).length) blocks.push(h2("次にやること"), ...arr(out.next).slice(0, 5).map(todoB));
  const logLines = studied.map((c) => `${c!.title}${byCh.get(c!.id) ? `：${byCh.get(c!.id)}分` : ""}${doneToday.some((d) => d.id === c!.id) ? "（完了）" : ""}`);
  if (logLines.length) blocks.push(h2("勉強の記録"), ...logLines.map(li));

  const md = `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
  const props = {
    "名前": { title: plain(`${md} ${book.title}`) },
    "日付": { date: { start: day } },
    "ブック": { select: { name: String(book.title).replace(/,/g, " ").slice(0, 100) } },
    "勉強時間（分）": { number: minutes },
    "確認問題（問）": { number: total },
    "正答率（%）": { number: total ? Math.round(correct / total * 100) : null },
    "進んだ章": { rich_text: plain(studied.map((c) => c!.title).join("、")) },
    "要約": { rich_text: plain(String(out.summary ?? "")) },
  };
  // 同じ日のページがすでにあれば、古いほうをゴミ箱に入れて作り直す
  const { data: prev } = await admin.from("sd_daily").select("notion_page_id").eq("user_id", uid).eq("book_id", book.id).eq("day", day).maybeSingle();
  if (prev?.notion_page_id) { try { await notionReq(`pages/${prev.notion_page_id}`, "PATCH", { in_trash: true }); } catch (e) { console.error("trash", e); } }
  const page = await notionReq("pages", "POST", {
    parent: { type: "data_source_id", data_source_id: NOTION_DS() },
    icon: { type: "emoji", emoji: book.icon || "📘" },
    properties: props,
    children: blocks.slice(0, 95),
  });
  await admin.from("sd_daily").upsert({ user_id: uid, book_id: book.id, day, notion_page_id: page.id, notion_url: page.url, updated_at: new Date().toISOString() });
  return { book: book.title, url: page.url };
}
async function daily(uid: string, day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, "日付の形が違います");
  const { data: books } = await admin.from("sd_books").select("id,title,exam,icon").eq("user_id", uid);
  const saved = [];
  for (const b of books ?? []) { const r = await dailyOne(uid, b, day); if (r) saved.push(r); }
  return { day, saved };
}
async function cronDaily(req: Request) {
  const key = req.headers.get("x-cron-key") ?? "";
  const { data } = await admin.from("sd_config").select("value").eq("key", "cron_key").single();
  if (!key || !data?.value || key !== data.value) throw new HttpError(401, "unauthorized");
  const day = jstYesterday();
  const { data: users } = await admin.from("sd_books").select("user_id");
  const results = [];
  for (const u of [...new Set((users ?? []).map((x) => x.user_id))]) {
    try { results.push(await daily(u, day)); } catch (e) { console.error("daily", u, e); results.push({ error: String(e) }); }
  }
  return { day, results };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    if (body.action === "cron_daily") return json(await cronDaily(req));
    const uid = await whoami(req);
    switch (body.action) {
      case "toc": return json(await toc(uid, body));
      case "quiz": return json(await quiz(uid, body));
      case "explain": return json(await explain(uid, body));
      case "ask": return json(await ask(uid, body));
      case "daily": return json(await daily(uid, String(body.day ?? "")));
      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
