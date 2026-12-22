// 学習支援アプリ（study）の「授業」用 Edge Function
// ・ocr        ：スキャンしたPDFのページ画像を読んで、ページごとの文字にして保存する（画像は保存しない）
// ・structure  ：読み取った全ページから章とページ範囲の対応を作る（既存の章にはページ範囲を付け、足りない章は追加）
// ・lesson     ：章の本文から、5〜10分ずつの単元に分けた授業（説明・読み上げ用の文・確認問題）を作って保存する
// ・lesson_ask ：授業の途中の質問に答える
// ・tts        ：AIの声で読み上げる（音声はその場で返すだけで保存しない）
// ・ocr_kick   ：スマホがファイル置き場（study-pages）に預けたページ画像を、AIのまとめ処理（バッチ・半額）に出す
// ・ocr_cron   ：5分おきの自動実行。預けられた画像をまとめ処理に出し、終わったものの結果を受け取って保存し、
//                そのブックの読み取りが全部終わったら章とページの対応づけまで行う。画像は出したらすぐ消す
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   ANTHROPIC_API_KEY … 読み取り・授業
//   OPENAI_API_KEY    … AIの声
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
// モデルは共通設定（app_settings: study/ocr_model, lesson_model, tts_model）から読む

import { createClient } from "npm:@supabase/supabase-js@2";
function encodeBase64(u8: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(bin);
}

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
// ---------- Gemini の読み上げ（Interactions API） ----------
// 文章は一字一句そのまま読む。style は読み方の指示（読み上げられない）。
// 返すのは WAV（ヘッダーなしの PCM が来たときはここで WAV にする）
const GEMINI_VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"];
function wavFromPcm(pcm: Uint8Array, rate: number) {
  const h = new DataView(new ArrayBuffer(44));
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); h.setUint32(4, 36 + pcm.length, true); w(8, "WAVE"); w(12, "fmt ");
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, "data"); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length); out.set(new Uint8Array(h.buffer), 0); out.set(pcm, 44); return out;
}
function b64ToBytes(b64: string) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
async function geminiTts(opts: { key: string; model: string; text: string; voice: string; style: string; rate?: number }) {
  if (!opts.key) throw new Error("GEMINI_API_KEY が設定されていません");
  const voice = GEMINI_VOICES.includes(opts.voice) ? opts.voice : "Kore";
  const rate = opts.rate ?? 24000;
  const call = (fmt: Record<string, unknown>) => fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "x-goog-api-key": opts.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      input: [{ type: "user_input", content: [{ type: "text", text: opts.text, annotations: [{ type: "speech_metadata", style: opts.style }] }] }],
      response_format: fmt,
      generation_config: { speech_config: [{ voice }] },
    }),
  });
  // 標準の WAV（24kHz）で受け取る（PCMの指定はこのAPIでは断られた。2026-12-23 確認）
  const r = await call({ type: "audio" });
  const t = await r.text();
  if (!r.ok) throw new Error(`読み上げ (${r.status}): ${t.slice(0, 200)}`);
  // deno-lint-ignore no-explicit-any
  const d: any = JSON.parse(t);
  // deno-lint-ignore no-explicit-any
  const steps: any[] = (d.steps ?? []).filter((s: any) => s.type === "model_output");
  // deno-lint-ignore no-explicit-any
  const block = steps.flatMap((s: any) => s.content ?? []).filter((c: any) => c.type === "audio" && c.data).pop();
  if (!block) throw new Error("読み上げの音声を受け取れませんでした");
  const bytes = b64ToBytes(block.data);
  const mime = String(block.mime_type || "");
  const isWav = /wav/i.test(mime) || (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46);
  const m = mime.match(/rate=(\d+)/);
  const wav = isWav ? bytes : wavFromPcm(bytes, m ? Number(m[1]) : rate);
  const outTok = Number(d.usage?.total_output_tokens ?? 0), inTok = Number(d.usage?.total_input_tokens ?? 0);
  return { wav, inTok, outTok };
}

const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];
// モデル名が gemini で始まるときは Gemini、それ以外は OpenAI（gpt-4o-mini-tts は 2027-01-06 に提供終了）
// deno-lint-ignore no-explicit-any
async function tts(body: any) {
  const text = String(body.text ?? "").trim().slice(0, 3500);
  if (!text) throw new HttpError(400, "読み上げる文がありません");
  const speed = Math.max(0.5, Math.min(2, Number(body.rate) || 1));
  const model = await setting("tts_model", "gemini-3.8-flash-lite-tts");
  if (model.startsWith("gemini")) {
    try {
      const { wav } = await geminiTts({ key: Deno.env.get("GEMINI_API_KEY") ?? "", model, text, voice: String(body.voice || ""),
        style: "日本語で、落ち着いた優しい先生の口調で、はっきり聞き取りやすく読んでください。数式や記号は自然な読み方で。" });
      return new Response(wav, { headers: { ...CORS, "Content-Type": "audio/wav" } });
    } catch (e) { throw new HttpError(502, e instanceof Error ? e.message : String(e)); }
  }
  if (!OPENAI_API_KEY) throw new HttpError(500, "OPENAI_API_KEY が設定されていません");
  const voice = OPENAI_VOICES.includes(body.voice) ? body.voice : "coral";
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


// ── まとめ処理（バッチ）での読み取り ──
const BUCKET = "study-pages";
const OCR_SYSTEM = "あなたは教科書の書き起こしの専門家です。日本語の文章・数式・表を一字一句正確に書き起こします。読めない文字は〔？〕と書きます。";
async function anth(path: string, init: RequestInit = {}) {
  const r = await fetch(`https://api.anthropic.com/v1/${path}`, {
    ...init,
    headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json", ...(init.headers ?? {}) },
  });
  if (!r.ok) throw new HttpError(502, `AIエラー (${r.status}): ${(await r.text()).slice(0, 300)}`);
  return r;
}
// 預けられた画像を、まとめ処理に出す（1回に最大 maxPages ページ）
async function submitBook(uid: string, bookId: string, maxPages = 120) {
  // 同じブックを同時に出さないように、簡単な目印を置く（3分たったら無効）
  const lockKey = `ocr_lock:${bookId}`;
  const { data: lk } = await admin.from("sd_config").select("value").eq("key", lockKey).maybeSingle();
  if (lk && Date.now() - Number(lk.value) < 180_000) return 0;
  await admin.from("sd_config").upsert({ key: lockKey, value: String(Date.now()) });
  try { return await submitBookInner(uid, bookId, maxPages); } finally { await admin.from("sd_config").delete().eq("key", lockKey); }
}
async function submitBookInner(uid: string, bookId: string, maxPages: number) {
  const prefix = `${uid}/${bookId}`;
  const { data: files } = await admin.storage.from(BUCKET).list(prefix, { limit: 1000 });
  const nums = (files ?? []).map((f) => Number(f.name.replace(/\.jpg$/, ""))).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b).slice(0, maxPages);
  if (!nums.length) return 0;
  const { data: book } = await admin.from("sd_books").select("title,exam").eq("id", bookId).single();
  const model = await setting("ocr_model", DEFAULT_MODEL);
  let submitted = 0;
  for (let i = 0; i < nums.length; i += 30) {
    const chunk = nums.slice(i, i + 30);
    // deno-lint-ignore no-explicit-any
    const requests: any[] = [];
    const ok: number[] = [];
    for (const n of chunk) {
      const { data: blob } = await admin.storage.from(BUCKET).download(`${prefix}/${n}.jpg`);
      if (!blob) continue;
      const b64 = encodeBase64(new Uint8Array(await blob.arrayBuffer()));
      requests.push({
        custom_id: `p${n}`,
        params: {
          model, max_tokens: 8000, system: OCR_SYSTEM,
          tools: [OCR_TOOL], tool_choice: { type: "tool", name: OCR_TOOL.name },
          messages: [{ role: "user", content: [
            { type: "text", text: `【${n}ページ】` },
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } },
            { type: "text", text: `上の1ページ（${book?.exam || book?.title || ""}の教科書）の文字を、正確に書き起こしてください。要約や省略はしないでください。no は ${n} にしてください。` },
          ] }],
        },
      });
      ok.push(n);
    }
    if (!requests.length) continue;
    const r = await anth("messages/batches", { method: "POST", body: JSON.stringify({ requests }) });
    const b = await r.json();
    await admin.from("sd_ocr_jobs").insert({ user_id: uid, book_id: bookId, batch_id: b.id, pages: ok, status: "submitted" });
    await admin.storage.from(BUCKET).remove(ok.map((n) => `${prefix}/${n}.jpg`));
    submitted += ok.length;
  }
  return submitted;
}
// 終わったまとめ処理の結果を受け取って保存する
async function pollJobs() {
  const { data: jobs } = await admin.from("sd_ocr_jobs").select("*").eq("status", "submitted").order("created_at").limit(50);
  const touched = new Map<string, string>(); // book_id -> user_id
  for (const job of jobs ?? []) {
    try {
      const st = await (await anth(`messages/batches/${job.batch_id}`)).json();
      if (st.processing_status !== "ended") continue;
      const text = await (await anth(st.results_url.replace("https://api.anthropic.com/v1/", ""))).text();
      // deno-lint-ignore no-explicit-any
      const rows: any[] = [];
      const failed: number[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        const n = Number(String(r.custom_id).slice(1));
        // deno-lint-ignore no-explicit-any
        const tu = r.result?.type === "succeeded" ? (r.result.message?.content ?? []).find((c: any) => c.type === "tool_use") : null;
        if (!tu) { failed.push(n); continue; }
        // deno-lint-ignore no-explicit-any
        const pg = (tu.input?.pages ?? []).find((p: any) => p?.no === n) ?? (tu.input?.pages ?? [])[0];
        rows.push({ user_id: job.user_id, book_id: job.book_id, page_no: n, text: String(pg?.text ?? "").slice(0, 20000) });
      }
      if (rows.length) await admin.from("sd_pages").upsert(rows, { onConflict: "book_id,page_no" });
      await admin.from("sd_ocr_jobs").update({ status: "done", failed, updated_at: new Date().toISOString() }).eq("id", job.id);
      touched.set(job.book_id, job.user_id);
    } catch (e) {
      console.error("poll", job.id, e);
      await admin.from("sd_ocr_jobs").update({ error: String(e).slice(0, 500), updated_at: new Date().toISOString() }).eq("id", job.id);
    }
  }
  // 読み取りが全部終わったブックは、章とページの対応づけまで済ませる
  for (const [bookId, uid] of touched) {
    const { count } = await admin.from("sd_ocr_jobs").select("id", { count: "exact", head: true }).eq("book_id", bookId).eq("status", "submitted");
    const { data: files } = await admin.storage.from(BUCKET).list(`${uid}/${bookId}`, { limit: 1 });
    if ((count ?? 0) === 0 && !(files ?? []).length) {
      try { await structure(uid, { book_id: bookId }); } catch (e) { console.error("structure", bookId, e); }
    }
  }
  return touched.size;
}
async function ocrCron(req: Request) {
  const key = req.headers.get("x-cron-key") ?? "";
  const { data } = await admin.from("sd_config").select("value").eq("key", "cron_key").single();
  if (!key || !data?.value || key !== data.value) throw new HttpError(401, "unauthorized");
  const { data: books } = await admin.from("sd_books").select("id,user_id").not("pdf_pages", "is", null);
  let submitted = 0;
  for (const b of books ?? []) { try { submitted += await submitBook(b.user_id, b.id); } catch (e) { console.error("submit", b.id, e); } }
  const finished = await pollJobs();
  return { submitted, finished };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    if (body.action === "ocr_cron") return json(await ocrCron(req));
    const uid = await whoami(req);
    switch (body.action) {
      case "ocr": return json(await ocr(uid, body));
      case "structure": return json(await structure(uid, body));
      case "lesson": return json(await lesson(uid, body));
      case "lesson_ask": return json(await lessonAsk(uid, body));
      case "tts": return await tts(body);
      case "ocr_kick": { await ownBook(uid, String(body.book_id ?? "")); return json({ submitted: await submitBook(uid, String(body.book_id), 60) }); }
      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
