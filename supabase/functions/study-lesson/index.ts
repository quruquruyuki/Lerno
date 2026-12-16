// 学習支援アプリ（study）の「授業」用 Edge Function
// ・ocr        ：スキャンしたPDFのページ画像を読んで、ページごとの文字にして保存する（画像は保存しない）
// ・structure  ：読み取った全ページから章とページ範囲の対応を作る（既存の章にはページ範囲を付け、足りない章は追加）
// ・lesson     ：章の本文から、5〜10分ずつの単元に分けた授業（説明・読み上げ用の文・確認問題）を作って保存する
// ・lesson_ask ：授業の途中の質問に答える
// ・tts        ：AIの声で読み上げる（音声はその場で返すだけで保存しない）
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   ANTHROPIC_API_KEY … 読み取り・授業
//   OPENAI_API_KEY    … AIの声
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
// モデルは共通設定（app_settings: study/ocr_model, lesson_model, tts_model）から読む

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
const OPENAI_API_KEY = env("OPENAI_API_KEY");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase();
const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false } });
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
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * 2 ** i)); continue; }
    throw new HttpError(502, `AIエラー (${r.status}): ${txt.slice(0, 300)}`);
  }
  throw new HttpError(502, "AIが混み合っています。少し待ってもう一度お試しください");
}
const MATH = "数式は $...$（行内）または $$...$$（独立した行）のLaTeXで書く。Markdownの見出し・太字・箇条書きを使ってよい。";
const SPEECH = "読み上げ用の文。画面を見ずに耳だけで分かるように、数式や記号は日本語の読み方にする（例：$\\bar{x}$→エックスバー、$s^2$→エスの2乗、$\\sum$→合計、$\\frac{a}{b}$→b分のa、%→パーセント）。表や箇条書きは文章にする。LaTeX・Markdown・記号は使わない。";

// deno-lint-ignore no-explicit-any
async function ownBook(uid: string, bookId: string): Promise<any> {
  const { data } = await admin.from("sd_books").select("id,title,exam,user_id").eq("id", bookId).single();
  if (!data || data.user_id !== uid) throw new HttpError(404, "ブックが見つかりません");
  return data;
}

// ── スキャンPDFの読み取り ──
const OCR_TOOL = {
  name: "save_pages",
  description: "ページごとに読み取った文字を記録する",
  input_schema: {
    type: "object",
    properties: {
      pages: {
        type: "array",
        items: {
          type: "object",
          properties: {
            no: { type: "integer", description: "ページ番号（画像の前に書いた番号）" },
            text: { type: "string", description: "そのページの文字を、書かれている順にすべて書き起こしたもの。見出しは ## 、表はMarkdownの表、図やグラフは [図：何を表しているか・読み取れる数値] と短く説明。" + "数式は $...$ のLaTeX。白紙なら空" },
          },
          required: ["no", "text"],
        },
      },
    },
    required: ["pages"],
  },
};
// deno-lint-ignore no-explicit-any
async function ocr(uid: string, body: any) {
  const book = await ownBook(uid, String(body.book_id ?? ""));
  // deno-lint-ignore no-explicit-any
  const pages = (Array.isArray(body.pages) ? body.pages : []).filter((p: any) => Number.isInteger(p?.no) && typeof p?.b64 === "string" && p.b64.length > 100).slice(0, 4);
  if (!pages.length) throw new HttpError(400, "ページがありません");
  const model = await setting("ocr_model", DEFAULT_MODEL);
  // deno-lint-ignore no-explicit-any
  const content: any[] = [];
  for (const p of pages) {
    content.push({ type: "text", text: `【${p.no}ページ】` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: p.b64 } });
  }
  content.push({ type: "text", text: `上の${pages.length}ページ（${book.exam || book.title}の教科書をスキャンしたもの）の文字を、ページごとに正確に書き起こしてください。要約や省略はしないでください。` });
  const out = await claude(model, [{ role: "user", content }], OCR_TOOL,
    "あなたは教科書の書き起こしの専門家です。日本語の文章・数式・表を一字一句正確に書き起こします。読めない文字は〔？〕と書きます。", 12000);
  const want = new Set(pages.map((p: { no: number }) => p.no));
  // deno-lint-ignore no-explicit-any
  const rows = (out.pages ?? []).filter((p: any) => want.has(p?.no)).map((p: any) => ({ user_id: uid, book_id: book.id, page_no: p.no, text: String(p.text ?? "").slice(0, 20000) }));
  // 返ってこなかったページも空で記録して、取り込み済みにする
  for (const n of want) if (!rows.some((r: { page_no: number }) => r.page_no === n)) rows.push({ user_id: uid, book_id: book.id, page_no: n as number, text: "" });
  const { error } = await admin.from("sd_pages").upsert(rows, { onConflict: "book_id,page_no" });
  if (error) throw new HttpError(500, error.message);
  return { done: rows.map((r: { page_no: number }) => r.page_no) };
}

// ── 章とページの対応づけ ──
const STRUCT_TOOL = {
  name: "save_structure",
  description: "教科書の学習単位とページ範囲を記録する",
  input_schema: {
    type: "object",
    properties: {
      units: {
        type: "array",
        description: "本文の順番どおりの学習単位。1単位＝30〜90分で学べる大きさ。前書き・目次・索引・奥付・解答だけのページは入れない",
        items: {
          type: "object",
          properties: {
            existing: { type: "integer", description: "【いまある章】の番号と同じ内容ならその番号。新しい単位なら -1" },
            part: { type: "string", description: "属する大きな章の名前。なければ空" },
            title: { type: "string", description: "単位の名前（本の見出しの言葉のまま。番号も残す）" },
            page_from: { type: "integer", description: "始まるページ（【p.番号】の番号＝PDFのページ番号。本に印刷されたページ番号ではない）" },
            page_to: { type: "integer", description: "終わるページ（同上）" },
            est_min: { type: "integer", description: "初学者が理解するまでの目安の分数（20〜120）" },
            tip: { type: "string", description: "押さえるポイントを1文で" },
          },
          required: ["existing", "title", "page_from", "page_to", "est_min"],
        },
      },
    },
    required: ["units"],
  },
};
// deno-lint-ignore no-explicit-any
async function structure(uid: string, body: any) {
  const book = await ownBook(uid, String(body.book_id ?? ""));
  const { data: pages } = await admin.from("sd_pages").select("page_no,text").eq("book_id", book.id).order("page_no").limit(1000);
  if (!pages?.length) throw new HttpError(400, "まだページが読み取られていません");
  const { data: chs } = await admin.from("sd_chapters").select("id,title,part,ord").eq("book_id", book.id).order("ord");
  const budget = Math.max(150, Math.floor(90000 / pages.length));
  const digest = pages.map((p) => `【p.${p.page_no}】${String(p.text).replace(/\s+/g, " ").slice(0, budget)}`).join("\n");
  const existing = (chs ?? []).map((c, i) => `${i}. ${c.part ? c.part + " ／ " : ""}${c.title}`).join("\n");
  const model = await setting("lesson_model", DEFAULT_MODEL);
  const out = await claude(model, [{
    role: "user",
    content: `試験：${book.exam || book.title}\n\n【いまある章】\n${existing || "（なし）"}\n\n【教科書の各ページの冒頭】\n${digest}\n\n本文を学習単位に分け、各単位のページ範囲を決めてください。いまある章と同じ内容の単位は、その番号を existing に入れてください。`,
  }], STRUCT_TOOL, "あなたは資格試験の学習計画をつくるコーチです。各ページの見出しから章の切れ目を正確に見つけます。", 8000);
  // deno-lint-ignore no-explicit-any
  const units = (out.units ?? []).filter((u: any) => u?.title && Number.isInteger(u.page_from) && Number.isInteger(u.page_to));
  if (!units.length) throw new HttpError(502, "章の切れ目を見つけられませんでした");
  let updated = 0, added = 0;
  let ord = Math.max(0, ...(chs ?? []).map((c) => c.ord));
  for (const u of units) {
    const from = Math.max(1, Math.min(u.page_from, u.page_to)), to = Math.max(u.page_from, u.page_to);
    const ex = Number.isInteger(u.existing) && u.existing >= 0 ? (chs ?? [])[u.existing] : null;
    if (ex) {
      await admin.from("sd_chapters").update({ page_from: from, page_to: to }).eq("id", ex.id);
      updated++;
    } else {
      await admin.from("sd_chapters").insert({
        user_id: uid, book_id: book.id, ord: ++ord, part: u.part || null, title: String(u.title).slice(0, 200),
        pages: `PDF ${from}-${to}`, page_from: from, page_to: to, est_min: Math.max(10, Math.min(240, u.est_min || 60)), tip: u.tip || null,
      });
      added++;
    }
  }
  return { updated, added };
}

// ── 授業 ──
const LESSON_TOOL = {
  name: "save_lesson",
  description: "授業を記録する",
  input_schema: {
    type: "object",
    properties: {
      units: {
        type: "array",
        description: "授業の単元（3〜8個）。1単元は読んで5〜10分。教科書の順番に沿って、前の単元を前提に積み上げる",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "単元の名前（短く）" },
            text: { type: "string", description: "画面に出す説明。先生が話すような、やさしい言葉で。まず何を学ぶか→教科書の内容をかみくだいた説明→身近な具体例（小さな数字で計算してみせる）→ここがポイント、の順。教科書の例題があれば解き方を途中式つきで。" + MATH },
            speech: { type: "string", description: "text と同じ内容の" + SPEECH },
            check: {
              type: "object",
              description: "この単元が分かったかを確かめる1問（選択式）",
              properties: {
                question: { type: "string", description: "問題文。" + MATH },
                choices: { type: "array", items: { type: "string" }, description: "3〜4個" },
                answer: { type: "integer", description: "正解の番号（0始まり）" },
                explanation: { type: "string", description: "解説。" + MATH },
              },
              required: ["question", "choices", "answer", "explanation"],
            },
          },
          required: ["title", "text", "speech", "check"],
        },
      },
    },
    required: ["units"],
  },
};
const TEACHER = (exam: string) => `あなたは${exam || "資格試験"}を教える、やさしくて正確な先生です。生徒は社会人の学び直しで、この分野は初めてです。
・教科書に書いてある内容をもとに教える。教科書と違うことや、教科書にない難しい話はしない
・専門用語は、初めて出たときに必ず意味を説明する
・計算は途中式を省かない。検算して間違いがないようにする
・話しかけるような、ていねいで親しみのある口調（です・ます）`;
async function chapterText(chapterId: string, uid: string, cap: number) {
  const { data: ch } = await admin.from("sd_chapters").select("id,book_id,title,part,tip,page_from,page_to,user_id").eq("id", chapterId).single();
  if (!ch || ch.user_id !== uid) throw new HttpError(404, "章が見つかりません");
  if (!ch.page_from || !ch.page_to) throw new HttpError(400, "この章には教科書のページが対応していません。先にPDFを取り込んでください");
  const { data: pages } = await admin.from("sd_pages").select("page_no,text").eq("book_id", ch.book_id).gte("page_no", ch.page_from).lte("page_no", ch.page_to).order("page_no");
  const text = (pages ?? []).map((p) => `【p.${p.page_no}】\n${p.text}`).join("\n\n").slice(0, cap);
  if (!text.trim()) throw new HttpError(400, "この章のページがまだ読み取られていません");
  return { ch, text };
}
// deno-lint-ignore no-explicit-any
async function lesson(uid: string, body: any) {
  const chapterId = String(body.chapter_id ?? "");
  if (!body.regenerate) {
    const { data: ex } = await admin.from("sd_lessons").select("*").eq("chapter_id", chapterId).eq("user_id", uid).maybeSingle();
    if (ex) return ex;
  }
  const { ch, text } = await chapterText(chapterId, uid, 70000);
  const book = await ownBook(uid, ch.book_id);
  const model = await setting("lesson_model", DEFAULT_MODEL);
  const out = await claude(model, [{
    role: "user",
    content: `範囲：${ch.part ? ch.part + " ／ " : ""}${ch.title}\n\n【教科書のこの範囲の本文】\n${text}\n\nこの範囲を、初めて学ぶ人向けの授業にしてください。`,
  }], LESSON_TOOL, TEACHER(book.exam || book.title), 16000);
  // deno-lint-ignore no-explicit-any
  const units = (out.units ?? []).filter((u: any) => u?.title && u?.text).map((u: any) => ({
    title: String(u.title), text: String(u.text), speech: String(u.speech || ""),
    check: u.check && Array.isArray(u.check.choices) && Number.isInteger(u.check.answer) && u.check.answer < u.check.choices.length ? u.check : null,
  }));
  if (!units.length) throw new HttpError(502, "授業を作れませんでした。もう一度お試しください");
  const { data, error } = await admin.from("sd_lessons").upsert({
    user_id: uid, book_id: ch.book_id, chapter_id: ch.id, units, current: 0, done: false, chat: [], updated_at: new Date().toISOString(),
  }, { onConflict: "chapter_id" }).select("*").single();
  if (error) throw new HttpError(500, error.message);
  return data;
}
const ASK_TOOL = {
  name: "save_answer",
  description: "回答を記録する",
  input_schema: {
    type: "object",
    properties: {
      text: { type: "string", description: "画面に出す回答。結論から、やさしく。" + MATH },
      speech: { type: "string", description: "text と同じ内容の" + SPEECH },
    },
    required: ["text", "speech"],
  },
};
// deno-lint-ignore no-explicit-any
async function lessonAsk(uid: string, body: any) {
  const q = String(body.q ?? "").trim().slice(0, 2000);
  if (!q) throw new HttpError(400, "質問を入れてください");
  const { data: ls } = await admin.from("sd_lessons").select("*").eq("id", String(body.lesson_id ?? "")).single();
  if (!ls || ls.user_id !== uid) throw new HttpError(404, "授業が見つかりません");
  const unitIdx = Math.max(0, Math.min((ls.units ?? []).length - 1, Number(body.unit) || 0));
  const unit = ls.units[unitIdx];
  const { ch, text } = await chapterText(ls.chapter_id, uid, 30000);
  const book = await ownBook(uid, ch.book_id);
  // deno-lint-ignore no-explicit-any
  const recent = (ls.chat ?? []).filter((m: any) => m.unit === unitIdx).slice(-6).map((m: any) => `${m.role === "user" ? "生徒" : "先生"}：${String(m.text).slice(0, 800)}`).join("\n");
  const model = await setting("lesson_model", DEFAULT_MODEL);
  const out = await claude(model, [{
    role: "user",
    content: `【教科書のこの範囲の本文】\n${text}\n\n【いま説明している単元「${unit?.title ?? ""}」】\n${unit?.text ?? ""}\n\n${recent ? `【この単元でのこれまでのやりとり】\n${recent}\n\n` : ""}生徒からの質問：${q}`,
  }], ASK_TOOL, TEACHER(book.exam || book.title) + "\n・授業の途中で出た質問に答える。短すぎず長すぎず、例を交えて", 4000);
  const chat = [...(ls.chat ?? []), { unit: unitIdx, role: "user", text: q }, { unit: unitIdx, role: "ai", text: String(out.text), speech: String(out.speech || "") }];
  await admin.from("sd_lessons").update({ chat, updated_at: new Date().toISOString() }).eq("id", ls.id);
  return { chat };
}

// ── AIの声 ──
const VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];
// deno-lint-ignore no-explicit-any
async function tts(body: any) {
  if (!OPENAI_API_KEY) throw new HttpError(500, "OPENAI_API_KEY が設定されていません");
  const text = String(body.text ?? "").trim().slice(0, 3500);
  if (!text) throw new HttpError(400, "読み上げる文がありません");
  const voice = VOICES.includes(body.voice) ? body.voice : "coral";
  const speed = Math.max(0.5, Math.min(2, Number(body.rate) || 1));
  const model = await setting("tts_model", "gpt-4o-mini-tts");
  const r = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model, voice, input: text, response_format: "mp3", speed,
      instructions: "日本語で、落ち着いた優しい先生の口調で、はっきり聞き取りやすく話してください。",
    }),
  });
  if (!r.ok) throw new HttpError(502, `読み上げエラー (${r.status}): ${(await r.text()).slice(0, 200)}`);
  return new Response(r.body, { headers: { ...CORS, "Content-Type": "audio/mpeg" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    const uid = await whoami(req);
    switch (body.action) {
      case "ocr": return json(await ocr(uid, body));
      case "structure": return json(await structure(uid, body));
      case "lesson": return json(await lesson(uid, body));
      case "lesson_ask": return json(await lessonAsk(uid, body));
      case "tts": return await tts(body);
      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
