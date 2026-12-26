import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const CFG = window.SD_CONFIG;
const sb = createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
const $ = id => document.getElementById(id);
const app = $("app");
const FN = "study";

const COLORS = ["red", "orange", "yellow", "green", "blue", "purple", "pink", "brown", "gray"];
const ICONS = ["📘", "📕", "📗", "📙", "📊", "🧮", "💊", "🌿", "💴", "🏠", "🗣️", "💻", "⚖️", "🧠", "✏️", "🎯"];
const STATUS = { todo: "未着手", doing: "学習中", done: "完了" };
const WD = ["日", "月", "火", "水", "木", "金", "土"];

let user = null;
let S = { view: "auth", bookId: null, chapterId: null, explainId: null, tab: "plan", calMonth: null, calDay: null, calBook: "" };
let books = [], chapters = [], sessions = [], qs = [], explains = [], dailies = [];
let quizRun = null;      // { list, i, picked, results }
let tocDraft = null;     // { pics, rows }
let exDraft = null;      // { pics, chapterId, q }

/* ================= util ================= */
function toast(msg, ms = 2400) { const t = $("toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("on"), ms); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function ymd(d = new Date()) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function parseYmd(s) { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); }
function addDays(s, n) { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); }
function md_(s) { const d = parseYmd(s); return `${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`; }
function daysBetween(a, b) { return Math.round((parseYmd(b) - parseYmd(a)) / 86400000); }
function hm(min) { min = Math.round(min); if (min < 60) return `${min}分`; const h = Math.floor(min / 60), m = min % 60; return m ? `${h}時間${m}分` : `${h}時間`; }
const isHoliday = s => { const w = parseYmd(s).getDay(); return w === 0 || w === 6; };
function overlay(on, msg = "", sub = "") { $("overlay").classList.toggle("hidden", !on); $("ovMsg").textContent = msg; $("ovSub").textContent = sub; }
const colorOf = b => COLORS.includes(b?.color) ? b.color : "gray";

function md(src) {
  const maths = [];
  let s = String(src ?? "").replace(/</g, "&lt;");
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, x) => { maths.push([x, true]); return `@@M${maths.length - 1}@@`; })
       .replace(/\\\[([\s\S]+?)\\\]/g, (_, x) => { maths.push([x, true]); return `@@M${maths.length - 1}@@`; })
       .replace(/\$([^$\n]+?)\$/g, (_, x) => { maths.push([x, false]); return `@@M${maths.length - 1}@@`; })
       .replace(/\\\((.+?)\\\)/g, (_, x) => { maths.push([x, false]); return `@@M${maths.length - 1}@@`; });
  let h = window.marked ? window.marked.parse(s, { breaks: true }) : esc(s).replace(/\n/g, "<br>");
  h = h.replace(/@@M(\d+)@@/g, (_, i) => {
    const [x, disp] = maths[+i];
    const t = x.replace(/&lt;/g, "<").replace(/&amp;/g, "&");
    try { return window.katex.renderToString(t, { displayMode: disp, throwOnError: false }); } catch { return esc(t); }
  });
  return h;
}
function mdInline(src) { const h = md(src); return h.replace(/^<p>([\s\S]*)<\/p>\s*$/, "$1"); }

async function shrink(file, max = 1800, quality = 0.82) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  let w, h, src;
  if (bmp) { w = bmp.width; h = bmp.height; src = bmp; }
  else {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    w = src.naturalWidth; h = src.naturalHeight;
  }
  const sc = Math.min(1, max / Math.max(w, h));
  const c = document.createElement("canvas"); c.width = Math.round(w * sc); c.height = Math.round(h * sc);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return await new Promise(r => c.toBlob(r, "image/jpeg", quality));
}
function toB64(blob) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(blob); }); }
async function pickPhotos(camera, max) {
  const inp = camera ? $("fileCam") : $("fileLib");
  return await new Promise(res => {
    inp.onchange = async e => {
      const files = [...e.target.files].slice(0, max); inp.value = "";
      const out = [];
      for (const f of files) { try { const b = await shrink(f); out.push({ url: URL.createObjectURL(b), b64: await toB64(b), blob: b }); } catch { toast("読み込めない写真がありました"); } }
      res(out);
    };
    inp.click();
  });
}

async function callFn(body, fn = FN) {
  const { data, error } = await sb.functions.invoke(fn, { body });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

/* ================= data ================= */
async function loadAll() {
  const since = addDays(ymd(), -400);
  const [b, c, s, q, e, dl] = await Promise.all([
    sb.from("sd_books").select("*").order("created_at"),
    sb.from("sd_chapters").select("*").order("ord"),
    sb.from("sd_sessions").select("*").gte("day", since).order("created_at"),
    sb.from("sd_questions").select("id,book_id,chapter_id,due,reps,correct,wrong,last_result"),
    sb.from("sd_explains").select("id,book_id,chapter_id,title,created_at,updated_at").order("updated_at", { ascending: false }),
    sb.from("sd_daily").select("book_id,day,notion_url").gte("day", since),
  ]);
  const err = b.error || c.error || s.error || q.error || e.error;
  if (err) { toast("読み込めませんでした：" + err.message, 4000); return; }
  books = b.data; chapters = c.data; sessions = s.data; qs = q.data; explains = e.data; dailies = dl.data || [];
}
const bookOf = id => books.find(b => b.id === id);
const chOf = id => chapters.find(c => c.id === id);
const chaptersOf = bid => chapters.filter(c => c.book_id === bid).sort((a, b) => a.ord - b.ord);
const minutesOn = (day, bid) => sessions.filter(s => s.day === day && (!bid || s.book_id === bid)).reduce((n, s) => n + s.minutes, 0);
const dueOf = bid => qs.filter(q => (!bid || q.book_id === bid) && q.due <= ymd());
function streak() {
  const days = new Set(sessions.map(s => s.day));
  let d = ymd(), n = 0;
  if (!days.has(d)) d = addDays(d, -1);
  while (days.has(d)) { n++; d = addDays(d, -1); }
  return n;
}

/* 曜日ごとの勉強時間（日〜土）。0は休み。全部0なら毎日45分として扱う */
const WD_ORDER = [1, 2, 3, 4, 5, 6, 0]; // 表示は月曜はじまり
function weekMin(book) {
  let w = Array.isArray(book.week_min) && book.week_min.length === 7 ? book.week_min.map(n => Math.max(0, +n || 0))
    : [0, 1, 2, 3, 4, 5, 6].map(d => (d === 0 || d === 6 ? book.min_holiday : book.min_weekday) || 45);
  if (!w.some(n => n > 0)) w = [45, 45, 45, 45, 45, 45, 45];
  return w;
}
function weekSummary(book) {
  const w = weekMin(book);
  const groups = new Map();
  for (const d of WD_ORDER) { const k = w[d]; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(WD[d]); }
  return [...groups.entries()].sort((a, b) => b[0] - a[0]).map(([m, ds]) => `${ds.join("")} ${m ? m + "分" : "休み"}`).join("・");
}


/* ページ数・自分のペース・ポモドーロの数 */
function pageCount(c) {
  if (c.page_from && c.page_to) return c.page_to - c.page_from + 1;
  const m = String(c.pages || "").match(/(\d+)\s*[-〜~ー–]\s*(\d+)/);
  return m ? Math.max(1, +m[2] - +m[1] + 1) : (/^\d+$/.test(String(c.pages || "").trim()) ? 1 : 0);
}
const spentOn = cid => sessions.filter(s => s.chapter_id === cid).reduce((n, s) => n + s.minutes, 0);
// 完了した章の「実際にかかった時間 ÷ 目安」から、このブックでの自分のペースを出す（0.5〜2.5倍）
function paceOf(book) {
  let act = 0, est = 0, n = 0;
  for (const c of chaptersOf(book.id)) {
    if (c.status !== "done") continue;
    const sp = spentOn(c.id);
    if (sp < 5) continue;
    act += sp; est += Math.max(10, c.est_min || 60); n++;
  }
  if (!n) return { f: 1, n: 0 };
  return { f: Math.min(2.5, Math.max(0.5, act / est)), n };
}
const adjMin = (c, f) => Math.round(Math.max(10, c.est_min || 60) * f / 5) * 5;
// まだ残っている時間（学習中の章は、勉強した分を引く）
function remainMin(c, f) {
  const adj = adjMin(c, f);
  if (c.status === "done") return 0;
  if (c.status !== "doing") return adj;
  const sp = spentOn(c.id);
  return sp ? Math.max(Math.ceil(adj * 0.2), adj - sp) : Math.ceil(adj / 2);
}
const pomos = min => Math.max(1, Math.ceil(min / (T?.focusMin || 25)));
function volLabel(c, f) {
  const pg = pageCount(c);
  const m = c.status === "doing" ? remainMin(c, f) : adjMin(c, f);
  return `🍅×${pomos(m)}（${c.status === "doing" ? "残り" : ""}約${hm(m)}${pg ? `・${pg}ページ` : ""}）`;
}

/* 学習計画：残りの章を、曜日ごとの勉強時間で前から順に割り振る（自分のペースで目安を補正）
   alloc に「その日に、どの章を何分やるか」も入れる（毎日の計画表に使う） */
function planCore(book, wk = weekMin(book)) {
  const chs = chaptersOf(book.id);
  const res = {}, starts = {}, alloc = {};
  const today = ymd();
  let day = today;
  const pf = paceOf(book).f;
  const cap = d => wk[parseYmd(d).getDay()];
  const nextDay = () => { let g = 0; do { day = addDays(day, 1); left = cap(day); } while (left <= 0 && g++ < 14); };
  let left = Math.max(0, cap(day) - minutesOn(day, book.id));
  let finish = null;
  for (const c of chs) {
    if (c.status === "done") continue;
    let need = remainMin(c, pf);
    let guard = 0;
    if (left <= 0) nextDay();
    starts[c.id] = day;
    while (need > 0 && guard++ < 2000) {
      if (left <= 0) { nextDay(); continue; }
      const take = Math.min(need, left); need -= take; left -= take;
      (alloc[day] ||= []).push({ cid: c.id, min: take });
    }
    res[c.id] = day; finish = day;
  }
  return { dates: res, starts, finish, alloc };
}
const plan = book => planCore(book);

/* 試験前の復習期間と、新しい範囲を終えておきたい最後の日 */
const reviewDays = b => Math.max(0, Math.min(60, b.review_days ?? 7));
const startTime = b => /^\d{1,2}:\d{2}$/.test(b.start_time || "") ? b.start_time : "05:30";
function lastStudyDay(b) { return b.exam_date ? addDays(b.exam_date, -(reviewDays(b) + 1)) : null; }
function clockAdd(hhmm, min) { const [h, m] = hhmm.split(":").map(Number); const t = h * 60 + m + Math.round(min); return `${Math.floor(t / 60) % 24}:${String(t % 60).padStart(2, "0")}`; }
const clock = hhmm => hhmm.replace(/^0(\d):/, "$1:");
// 今日から d までに使える勉強時間（分）
function capacityUntil(b, last, wk = weekMin(b)) {
  const today = ymd(); let n = 0;
  if (!last || last < today) return 0;
  for (let d = today, g = 0; d <= last && g < 1500; d = addDays(d, 1), g++) n += d === today ? Math.max(0, wk[parseYmd(d).getDay()] - minutesOn(d, b.id)) : wk[parseYmd(d).getDay()];
  return n;
}
/* 遅れたときの組み直し案：曜日ごとの時間を少しずつ増やして、復習期間の前に終わる時間割を探す */
function fitWeek(b) {
  const last = lastStudyDay(b), base = weekMin(b);
  if (!last || last < ymd()) return null;
  for (let s = 1.05; s <= 4.01; s += 0.05) {
    const w = base.map(m => m ? Math.min(180, Math.ceil(m * s / 15) * 15) : 0);
    if (w.every((m, i) => m === base[i])) continue;
    const p = planCore(b, w);
    if (p.finish && p.finish <= last) return { w, p };
    if (w.every(m => m === 0 || m === 180)) break;
  }
  return null;
}
/* 復習期間を短くすれば間に合うか（今の時間割のまま） */
function fitReview(b, p) {
  if (!b.exam_date || !p.finish) return null;
  const r = daysBetween(p.finish, b.exam_date) - 1;
  return r >= 0 && r < reviewDays(b) ? r : null;
}
/* 前に見た計画と比べて、終わらなかった予定があれば「組み直した」と伝える（1日1回だけ記録を更新） */
function trackPlan(b, p, force = false) {
  const today = ymd();
  const snap = b.plan_snap;
  if (!force && snap && snap.at === today) return snap.note || null;
  let note = null;
  if (!force && snap && snap.at < today && snap.ends) {
    const missed = Object.entries(snap.ends).filter(([cid, d]) => d < today && chOf(cid) && chOf(cid).status !== "done").map(([cid]) => cid);
    if (missed.length) note = { titles: missed.slice(0, 2).map(id => chOf(id).title), n: missed.length, from: snap.finish || null, to: p.finish || null };
  }
  const ends = {};
  for (const [cid, d] of Object.entries(p.dates)) if (daysBetween(today, d) <= 30) ends[cid] = d;
  const ns = { at: today, finish: p.finish || null, ends, note };
  b.plan_snap = ns;
  sb.from("sd_books").update({ plan_snap: ns }).eq("id", b.id).then(({ error }) => error && console.warn("plan_snap", error.message));
  return note;
}

/* ================= router ================= */
function go(view, extra = {}) {
  if (S.view === "lesson" && view !== "lesson") speechStop();
  S = { ...S, ...extra, view };
  render();
  window.scrollTo(0, 0);
}
function render() {
  $("tabbar").classList.toggle("hidden", S.view === "auth" || S.view === "quiz");
  const tab = ["calendar", "settings"].includes(S.view) ? S.view : "shelf";
  $("tabbar").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.go === tab));
  const f = VIEWS[S.view] || VIEWS.shelf;
  f();
  renderTbar();
}
$("tabbar").querySelectorAll("button").forEach(b => b.onclick = () => go(b.dataset.go));

function crumb(items) {
  return `<div class="crumb">${items.map((it, i) => (i ? `<span>/</span>` : "") + `<button data-crumb="${i}">${esc(it[0])}</button>`).join("")}</div>`;
}
function bindCrumb(items) { app.querySelectorAll("[data-crumb]").forEach(b => b.onclick = items[+b.dataset.crumb][1]); }

/* ================= sheet ================= */
function sheet(html, bind) {
  const bg = document.createElement("div");
  bg.className = "sheet-bg";
  bg.innerHTML = `<div class="sheet"><div class="grab"></div>${html}</div>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  bg.onclick = e => { if (e.target === bg) close(); };
  bind?.(bg.querySelector(".sheet"), close);
  return close;
}

const VIEWS = {};

/* ================= 本棚 ================= */
VIEWS.shelf = () => {
  const today = ymd();
  const tmin = minutesOn(today);
  const due = dueOf().length;
  const active = books.filter(b => !b.archived);
  const todo = [];
  for (const b of active) {
    const p = plan(b);
    for (const c of chaptersOf(b.id)) if (c.status !== "done" && p.starts[c.id] && p.starts[c.id] <= today) todo.push({ b, c });
  }
  app.innerHTML = `
    <div class="crumb"></div>
    <div class="pgicon">📚</div>
    <h1>教科書</h1>
    <p class="desc">資格ごとにブックを分けて、計画・授業・確認問題・記録をまとめます。勉強はブックを開いて、その中で。</p>
    <div class="callout"><span class="ci">☀️</span><div>
      <b>今日</b>　勉強 ${hm(tmin)}　・　復習 ${due}問　・　連続 ${streak()}日
    </div></div>
    ${todo.length ? `<h2>今日やること</h2><div class="db">${todo.slice(0, 5).map(({ b, c }) => `
      <button class="r" data-ch="${c.id}"><span class="chk ${c.status}">${c.status === "done" ? "✓" : ""}</span>
        <span class="t">${esc(c.title)}<div class="s">${esc(b.icon)} ${esc(b.title)}　${volLabel(c, paceOf(b).f)}</div></span>
        <span class="e"><span class="tag ${c.status}">${STATUS[c.status]}</span></span></button>`).join("")}</div>` : ""}
    ${due ? `<div class="btns"><button class="btn dark" id="reviewAll">✏️ 今日の復習 ${due}問を解く</button></div>` : ""}
    <h2>ブック</h2>
    <div class="gallery">
      ${active.map(b => {
        const chs = chaptersOf(b.id), done = chs.filter(c => c.status === "done").length;
        const pct = chs.length ? Math.round(done / chs.length * 100) : 0;
        const left = b.exam_date ? daysBetween(today, b.exam_date) : null;
        return `<button class="gcard" data-book="${b.id}">
          <div class="gcover" style="background:var(--${colorOf(b)}-bg)"><span>${esc(b.icon)}</span></div>
          <div class="gbody"><div class="t">${esc(b.title)}</div>
            <div class="s">${chs.length ? `${done}/${chs.length}章 ・ ${pct}%` : "目次を登録しよう"}</div>
            <div class="s">${left !== null ? (left >= 0 ? `試験まで${left}日` : "試験日を過ぎました") : "受験日 未定"}</div>
            <div class="bar"><i style="width:${pct}%"></i></div></div></button>`;
      }).join("")}
      <button class="gadd" id="addBook">＋ 新しいブック</button>
    </div>
    ${books.some(b => b.archived) ? `<h3 class="small" style="margin-top:28px">しまったブック</h3><div class="db">${books.filter(b => b.archived).map(b => `<button class="r" data-book="${b.id}"><span>${esc(b.icon)}</span><span class="t">${esc(b.title)}</span></button>`).join("")}</div>` : ""}
  `;
  $("addBook").onclick = () => go("newBook");
  app.querySelectorAll("[data-book]").forEach(b => b.onclick = () => go("book", { bookId: b.dataset.book, tab: "plan" }));
  app.querySelectorAll("[data-ch]").forEach(b => b.onclick = () => { const c = chOf(b.dataset.ch); go("chapter", { bookId: c.book_id, chapterId: c.id }); });
  $("reviewAll") && ($("reviewAll").onclick = () => startQuiz({ due: true }));
};

/* ================= 新しいブック / 設定 ================= */
function bookForm(b) {
  const prev = books.filter(x => !x.archived).at(-1);
  const v = b || { icon: "📘", color: "red", title: "", exam: "", exam_date: "", min_weekday: 45, min_holiday: 45,
    week_min: prev ? weekMin(prev) : null, start_time: prev ? startTime(prev) : "05:30", review_days: prev ? reviewDays(prev) : 7 };
  return `
    <div class="field"><label>アイコン</label><div class="seg" id="fIcon">${ICONS.map(i => `<button data-v="${i}" class="${v.icon === i ? "on" : ""}">${i}</button>`).join("")}</div></div>
    <div class="field"><label>ブックの名前</label><input class="inp" id="fTitle" value="${esc(v.title)}" placeholder="例：統計検定3級"></div>
    <div class="field"><label>試験・教材（AIへのヒントになります）</label><input class="inp" id="fExam" value="${esc(v.exam || "")}" placeholder="例：統計検定3級（CBT）公式問題集"></div>
    <div class="field"><label>色</label><div class="seg" id="fColor">${COLORS.map(c => `<button data-v="${c}" class="${v.color === c ? "on" : ""}"><span class="dot" style="background:var(--${c})"></span>${{ red: "赤", orange: "橙", yellow: "黄", green: "緑", blue: "青", purple: "紫", pink: "桃", brown: "茶", gray: "灰" }[c]}</button>`).join("")}</div></div>
    <div class="field"><label>受験日（未定なら空のまま）</label><input class="inp" type="date" id="fDate" value="${esc(v.exam_date || "")}"></div>
    <div class="field"><label>曜日ごとの勉強時間（予定はこの時間で組みます。「休み」の日は予定を入れません）</label>
      <div class="week">${WD_ORDER.map(d => `<div class="wrow"><span class="wd ${d === 0 ? "sun" : d === 6 ? "sat" : ""}">${WD[d]}</span><div class="seg" id="fW${d}">${[...new Set([0, 15, 30, 45, 60, 90, 120, weekMin(v)[d]])].sort((a, b) => a - b).map(m => `<button data-v="${m}" class="${weekMin(v)[d] === m ? "on" : ""}">${m ? m : "休み"}</button>`).join("")}</div></div>`).join("")}</div></div>
    <div class="field"><label>勉強を始める時刻（毎日の計画表の時間はここから数えます）</label><input class="inp" type="time" id="fStart" value="${esc(startTime(v))}" style="max-width:160px"></div>
    <div class="field"><label>試験前の復習期間（この日数は新しい範囲を入れず、復習にあてます）</label><div class="seg" id="fRev">${[...new Set([0, 3, 5, 7, 14, 21, reviewDays(v)])].sort((a, b) => a - b).map(n => `<button data-v="${n}" class="${reviewDays(v) === n ? "on" : ""}">${n ? n + "日" : "なし"}</button>`).join("")}</div></div>`;
}
function bindSeg(id) {
  const el = $(id);
  el.querySelectorAll("button").forEach(b => b.onclick = () => { el.querySelectorAll("button").forEach(x => x.classList.remove("on")); b.classList.add("on"); });
}
function readForm() {
  const seg = id => $(id).querySelector(".on")?.dataset.v;
  return {
    icon: seg("fIcon") || "📘", color: seg("fColor") || "red",
    title: $("fTitle").value.trim(), exam: $("fExam").value.trim() || null,
    exam_date: $("fDate").value || null,
    week_min: [0, 1, 2, 3, 4, 5, 6].map(d => +(seg("fW" + d) ?? 45)),
    start_time: /^\d{1,2}:\d{2}$/.test($("fStart").value) ? $("fStart").value : "05:30",
    review_days: +(seg("fRev") ?? 7),
  };
}
VIEWS.newBook = () => {
  const items = [["📚 教科書", () => go("shelf")]];
  app.innerHTML = `${crumb(items)}<div class="pgicon">✨</div><h1>新しいブック</h1>
    <p class="desc">試験や教材ごとに1冊。あとから変えられます。</p>
    ${bookForm()}
    <div class="btns" style="margin-top:20px;flex-direction:column"><button class="btn full" id="saveAi">🎯 作成して、AIに計画を作ってもらう</button><button class="btn ghost full" id="save">作成だけする（目次の写真などはあとで）</button></div>
    <p class="small">AIの計画は、資格の名前と受験日から出題範囲を単位に分けて、上の時間割で試験日までの毎日に割り振ります。教科書がなくても作れます。</p>`;
  bindCrumb(items); ["fIcon", "fColor", "fW0", "fW1", "fW2", "fW3", "fW4", "fW5", "fW6", "fRev"].forEach(bindSeg);
  const create = async withAi => {
    const v = readForm();
    if (!v.title) { toast("名前を入れてください"); return; }
    const { data, error } = await sb.from("sd_books").insert(v).select("*").single();
    if (error) { toast("作れませんでした：" + error.message); return; }
    books.push(data);
    go("book", { bookId: data.id, tab: "plan" });
    if (withAi) aiPlanSheet(data);
  };
  $("save").onclick = () => create(false);
  $("saveAi").onclick = () => create(true);
};

/* ================= ブック ================= */
VIEWS.book = () => {
  const b = bookOf(S.bookId);
  if (!b) return go("shelf");
  const chs = chaptersOf(b.id);
  const done = chs.filter(c => c.status === "done").length;
  const pct = chs.length ? Math.round(done / chs.length * 100) : 0;
  const total = sessions.filter(s => s.book_id === b.id).reduce((n, s) => n + s.minutes, 0);
  const p = plan(b);
  const items = [["📚 教科書", () => go("shelf")], [`${b.icon} ${b.title}`, () => {}]];
  const today = ymd();
  let paceBox = "";
  const rv = reviewDays(b), last = lastStudyDay(b);
  if (chs.length && p.finish) {
    if (b.exam_date) {
      const free = daysBetween(p.finish, b.exam_date) - 1; // 一通り終わってから試験前日までの日数
      const fixBtn = `<div style="margin-top:8px"><button class="btn dark" id="rebuild">🔁 残りの日で組み直す</button></div>`;
      paceBox = p.finish <= last
        ? `<div class="callout green"><span class="ci">🎯</span><div>今のペースなら <b>${md_(p.finish)}</b> に一通り終わり、試験まで<b>${free}日</b>復習にあてられます${rv ? `（予定の復習期間は${rv}日）` : ""}。</div></div>`
        : free >= 0
          ? `<div class="callout yellow"><span class="ci">⚠️</span><div>一通り終わるのは <b>${md_(p.finish)}</b>。予定の復習期間${rv}日のうち、${free}日しか取れません。${fixBtn}</div></div>`
          : `<div class="callout red"><span class="ci">🚨</span><div>このペースだと試験日までに終わりません（終わるのは ${md_(p.finish)}）。${fixBtn}</div></div>`;
    } else {
      paceBox = `<div class="callout"><span class="ci">🗓️</span><div>受験日は未定。今のペースなら <b>${md_(p.finish)}</b> ごろに一通り終わります（あと${daysBetween(today, p.finish) + 1}日）。</div></div>`;
    }
  }
  const shift = chs.length ? trackPlan(b, p) : null;
  if (shift) {
    const names = shift.titles.map(t => `「${esc(t)}」`).join("") + (shift.n > shift.titles.length ? `ほか${shift.n - shift.titles.length}つ` : "");
    paceBox = `<div class="callout blue"><span class="ci">🔁</span><div>${names}が予定の日までに終わらなかったので、今日から組み直しました。${shift.from && shift.to && shift.from !== shift.to ? `一通り終わる日：${md_(shift.from)} → <b>${md_(shift.to)}</b>` : "一通り終わる日は変わりません。"}</div></div>` + paceBox;
  }
  app.innerHTML = `${crumb(items)}
    <div class="pgicon">${esc(b.icon)}</div>
    <h1>${esc(b.title)}</h1>
    <div class="props">
      <div class="prop"><span class="k">📝 試験</span><span class="v">${b.exam ? esc(b.exam) : `<span class="empty-v">未設定</span>`}</span></div>
      <div class="prop"><span class="k">📅 受験日</span><button class="v" id="pDate">${b.exam_date ? `${md_(b.exam_date)}　<span class="tag ${daysBetween(today, b.exam_date) < 14 ? "warn" : ""}">あと${daysBetween(today, b.exam_date)}日</span>` : `<span class="empty-v">未定（タップで設定）</span>`}</button></div>
      <div class="prop"><span class="k">⏰ 1日の目安</span><span class="v">${esc(weekSummary(b))}</span></div>
      <div class="prop"><span class="k">📈 進捗</span><span class="v">${chs.length ? `${done}/${chs.length}章（${pct}%）<div class="bar"><i style="width:${pct}%"></i></div>` : `<span class="empty-v">—</span>`}</span></div>
      <div class="prop"><span class="k">⚡ ペース</span><span class="v">${(() => { const pc = paceOf(b); return pc.n ? `目安の<b>${pc.f.toFixed(1)}倍</b> <span class="small">（完了した${pc.n}章の記録から。予定もこのペースで計算）</span>` : `<span class="empty-v">章を完了すると、実際にかかった時間から計算します</span>`; })()}</span></div>
      <div class="prop"><span class="k">⏱️ 勉強時間</span><span class="v">合計 ${hm(total)}　<span class="small">今日 ${hm(minutesOn(today, b.id))}</span></span></div>
    </div>
    ${paceBox}
    <div class="vtabs" id="vtabs">
      <button data-t="plan">📋 カリキュラム</button>
      <button data-t="days">🗓️ 毎日の計画</button>
      <button data-t="ask">💬 質問</button>
      <button data-t="quiz">✏️ 確認問題</button>
      <button data-t="set">⚙️ 設定</button>
    </div>
    <div id="tabbody"></div>`;
  bindCrumb(items);
  $("pDate").onclick = () => setExamDate(b);
  $("rebuild") && ($("rebuild").onclick = () => rebuildSheet(b));
  $("vtabs").querySelectorAll("button").forEach(x => { x.classList.toggle("on", x.dataset.t === S.tab); x.onclick = () => { S.tab = x.dataset.t; VIEWS.book(); }; });
  ({ plan: tabPlan, days: tabDays, quiz: tabQuiz, ask: tabAsk, set: tabSet })[S.tab](b, chs, p);
};
function setExamDate(b) {
  sheet(`<h3>受験日</h3><div class="field"><input class="inp" type="date" id="sDate" value="${esc(b.exam_date || "")}"></div>
    <div class="btns"><button class="btn ghost" id="sClear">未定にする</button><button class="btn" id="sSave">保存</button></div>`, (el, close) => {
    const save = async v => {
      const { error } = await sb.from("sd_books").update({ exam_date: v }).eq("id", b.id);
      if (error) { toast("保存できませんでした"); return; }
      b.exam_date = v; trackPlan(b, plan(b), true); close(); render();
    };
    el.querySelector("#sSave").onclick = () => save(el.querySelector("#sDate").value || null);
    el.querySelector("#sClear").onclick = () => save(null);
  });
}

/* ---- 毎日の計画表 ---- */
function tabDays(b, chs, p) {
  const body = $("tabbody");
  const today = ymd();
  if (!chs.length) {
    body.innerHTML = `<div class="callout"><span class="ci">🗓️</span><div>まだ勉強の単位がありません。カリキュラムのタブで、資格の名前と受験日からAIに作ってもらうか、目次を撮ってください。</div></div>
      <div class="btns"><button class="btn" id="aiPlan">🎯 AIに計画を作ってもらう</button></div>`;
    $("aiPlan").onclick = () => aiPlanSheet(b);
    return;
  }
  const wk = weekMin(b), st = startTime(b), rv = reviewDays(b), last = lastStudyDay(b);
  const exam = b.exam_date && b.exam_date >= today ? b.exam_date : null;
  const end = exam || p.finish || today;
  const span = Math.min(daysBetween(today, end), 400);
  const showN = S.daysAll ? span : Math.min(span, 41);
  const rows = [];
  let lastMonth = "";
  for (let i = 0; i <= showN; i++) {
    const d = addDays(today, i);
    const mo = `${parseYmd(d).getFullYear()}年${parseYmd(d).getMonth() + 1}月`;
    if (mo !== lastMonth) { rows.push(`<div class="dbgroup"><span>${mo}</span><span></span></div>`); lastMonth = mo; }
    const items = p.alloc[d] || [];
    const capD = wk[parseYmd(d).getDay()];
    const isToday = d === today;
    const head = `<span style="flex:none;width:76px;font-size:13.5px;${isToday ? "font-weight:600" : ""}">${md_(d)}${isToday ? `<div><span class="tag doing">今日</span></div>` : ""}</span>`;
    let main = "";
    if (exam && d === exam) {
      main = `<span class="t"><b>🎯 試験日</b><div class="s">${esc(b.exam || b.title)}</div></span>`;
    } else if (items.length) {
      const total = items.reduce((n, x) => n + x.min, 0);
      main = `<span class="t"><span class="small">${clock(st)}〜${clockAdd(st, total)}（${hm(total)}）</span>${items.map(x => {
        const c = chOf(x.cid);
        const cont = p.starts[x.cid] !== d, more = p.dates[x.cid] !== d;
        return `<button style="display:block;text-align:left;width:100%;padding:2px 0" data-ch="${x.cid}">${esc(c.title)}<span class="small">　${cont ? "続き・" : ""}${hm(x.min)}${more ? "・次の日へ続く" : ""}</span></button>`;
      }).join("")}</span>`;
    } else if (exam && d > last) {
      main = capD ? `<span class="t"><span class="small">${clock(st)}〜${clockAdd(st, capD)}（${hm(capD)}）</span><div>📝 試験前の復習：確認問題の復習と、苦手な章の見直し</div></span>`
        : `<span class="t" style="color:var(--mu2)">休み</span>`;
    } else if (!capD) {
      main = `<span class="t" style="color:var(--mu2)">休み</span>`;
    } else if (isToday && minutesOn(today, b.id) > 0) {
      main = `<span class="t">✅ 今日の分は終わりました（${hm(minutesOn(today, b.id))}）</span>`;
    } else {
      main = `<span class="t" style="color:var(--mu)">予備日（遅れの取り戻しや復習に）</span>`;
    }
    rows.push(`<div class="r" style="align-items:flex-start;${isToday ? "background:var(--blue-bg);border-radius:4px" : ""}">${head}${main}</div>`);
  }
  const studyMin = Object.values(p.alloc).flat().reduce((n, x) => n + x.min, 0);
  body.innerHTML = `
    <div class="callout"><span class="ci">⏰</span><div>毎朝 <b>${clock(st)}</b> から・${esc(weekSummary(b))}${b.exam_date ? `・試験前${rv}日は復習` : ""}<br><span class="small">残りの勉強 ${hm(studyMin)}。章を完了したり記録をつけたりすると、残りの日で自動で組み直します。</span>
      <div style="margin-top:6px"><button class="plain" id="chgTime" style="padding-left:0">⚙️ 時刻・曜日ごとの時間・復習期間を変える</button></div></div></div>
    ${b.exam_date ? "" : `<div class="callout yellow"><span class="ci">📅</span><div>受験日を入れると、試験日までの計画と復習期間も表に入ります。<div style="margin-top:6px"><button class="btn ghost" id="setDate">受験日を入れる</button></div></div></div>`}
    <div class="db">${rows.join("")}</div>
    ${showN < span ? `<div class="btns"><button class="btn ghost full" id="allDays">${exam ? "試験日" : "終わる日"}までぜんぶ見る（あと${span - showN}日）</button></div>` : ""}`;
  body.querySelectorAll("[data-ch]").forEach(x => x.onclick = () => go("chapter", { chapterId: x.dataset.ch }));
  $("chgTime").onclick = () => { S.tab = "set"; VIEWS.book(); };
  $("setDate") && ($("setDate").onclick = () => setExamDate(b));
  $("allDays") && ($("allDays").onclick = () => { S.daysAll = true; VIEWS.book(); });
}

/* ---- 遅れたときの組み直し ---- */
function rebuildSheet(b) {
  const p = plan(b), fit = fitWeek(b), r = fitReview(b, p), base = weekMin(b), rv = reviewDays(b);
  const diff = fit ? WD_ORDER.filter(d => fit.w[d] !== base[d]).map(d => `${WD[d]} ${base[d]}→${fit.w[d]}分`).join("、") : "";
  sheet(`<h3>🔁 残りの日で組み直す</h3>
    <p class="small" style="margin-top:0">今のままだと一通り終わるのは ${md_(p.finish)}。試験は ${md_(b.exam_date)}${rv ? `で、その前の${rv}日を復習にあてる予定です` : "です"}。</p>
    <div class="menu">
      ${fit ? `<button id="o1"><span class="i">⏰</span><span><b>1日の時間を増やす</b><div class="small">${esc(diff)}。${md_(fit.p.finish)} に終わり、復習期間も${rv}日取れます。休みの曜日はそのまま。</div></span></button>` : ""}
      ${r !== null ? `<button id="o2"><span class="i">📝</span><span><b>復習期間を${r ? r + "日に" : "なしに"}短くする</b><div class="small">時間割はそのまま。${md_(p.finish)} に一通り終わります。</div></span></button>` : ""}
      ${!fit && r === null ? `<div class="callout red" style="margin:6px 8px"><span class="ci">🚨</span><div>休みの曜日を変えずに1日3時間まで増やしても、試験日までに終わりません。休みの曜日に時間を入れるか、受験日を見直すか、カリキュラムの単位を減らしてください。</div></div>` : ""}
      <button id="o3"><span class="i">⚙️</span><span><b>自分で時間割を変える</b><div class="small">曜日ごとの時間・休み・復習期間を選び直します</div></span></button>
    </div>`, (el, close) => {
    const save = async patch => {
      const { error } = await sb.from("sd_books").update(patch).eq("id", b.id);
      if (error) { toast("保存できませんでした"); return; }
      Object.assign(b, patch); trackPlan(b, plan(b), true); close(); toast("組み直しました"); S.tab = "days"; render();
    };
    el.querySelector("#o1") && (el.querySelector("#o1").onclick = () => save({ week_min: fit.w }));
    el.querySelector("#o2") && (el.querySelector("#o2").onclick = () => save({ review_days: r }));
    el.querySelector("#o3").onclick = () => { close(); S.tab = "set"; VIEWS.book(); };
  });
}

/* ---- 資格の名前と受験日から、AIに計画を作ってもらう ---- */
function aiPlanSheet(b) {
  sheet(`<h3>🎯 AIに計画を作ってもらう</h3>
    <p class="small" style="margin-top:0">試験の出題範囲を勉強の単位に分けて、毎朝 ${clock(startTime(b))} からの時間割（${esc(weekSummary(b))}）で試験日までの毎日に割り振ります。</p>
    <div class="field"><label>受けたい資格・試験</label><input class="inp" id="aExam" value="${esc(b.exam || b.title)}" placeholder="例：社会保険労務士試験"></div>
    <div class="field"><label>受験日</label><input class="inp" type="date" id="aDate" value="${esc(b.exam_date || "")}"></div>
    <div class="field"><label>使う教材（任意。書いておくと単位の分け方が合いやすくなります）</label><input class="inp" id="aMat" placeholder="例：〇〇の教科書と過去問題集"></div>
    <p class="small">時間割や復習期間（いまは${reviewDays(b)}日）は、ブックの設定で変えられます。</p>
    <div class="btns"><button class="btn full" id="aRun">計画を作る</button></div>`, (el, close) => {
    el.querySelector("#aRun").onclick = async () => {
      const exam = el.querySelector("#aExam").value.trim(), date = el.querySelector("#aDate").value || null, mat = el.querySelector("#aMat").value.trim();
      if (!exam) { toast("資格の名前を入れてください"); return; }
      if (date && date <= ymd()) { toast("受験日は明日以降の日付にしてください"); return; }
      if (exam !== b.exam || date !== b.exam_date) {
        const { error } = await sb.from("sd_books").update({ exam, exam_date: date }).eq("id", b.id);
        if (error) { toast("保存できませんでした"); return; }
        b.exam = exam; b.exam_date = date;
      }
      close();
      const last = lastStudyDay(b);
      const budget = last ? capacityUntil(b, last) : 0;
      overlay(true, "AIが計画を作っています…", "30秒〜1分ほどかかります");
      try {
        const r = await callFn({ action: "syllabus", exam, exam_date: date, today: ymd(), budget_min: budget, review_days: reviewDays(b), material: mat, week: `毎朝${startTime(b)}から。${weekSummary(b)}` }, "study-plan");
        tocDraft = { bookId: b.id, pics: [], ai: true, budget, typical: r.typical_hours || 0, rows: r.chapters.map(c => ({ ...c, pages: "", keep: true })), note: r.note || "" };
        go("toc", { bookId: b.id });
      } catch (e) { toast(e.message, 6000); } finally { overlay(false); }
    };
  });
}

function tabPlan(b, chs, p) {
  const body = $("tabbody");
  const pf = paceOf(b).f;
  if (!chs.length) {
    body.innerHTML = `
      <div class="callout green"><span class="ci">🎯</span><div><b>資格の名前と受験日から計画を作る</b><br>教科書がなくても、AIが試験の出題範囲を勉強の単位に分けて、試験日までの毎日の計画にします。</div></div>
      <div class="btns"><button class="btn" id="aiPlan">🎯 AIに計画を作ってもらう</button></div>
      <div class="callout blue"><span class="ci">📷</span><div><b>目次を撮ってカリキュラムを作りましょう</b><br>目次のページを撮ると、AIが勉強しやすい単位に分けて、1日の目安から予定を組みます。</div></div>
      <div class="btns"><button class="btn" id="tocCam">📷 目次を撮る</button><button class="btn ghost" id="tocLib">🖼 写真から選ぶ</button></div>
      <div class="callout"><span class="ci">📄</span><div><b>教科書をまるごと取り込むなら</b><br>PDFか、ページを撮った写真を取り込むと、章ごとに分けて「授業」を受けられます。</div></div>
      <div class="btns"><button class="btn ghost" id="pdfIn">📖 教科書を取り込む（PDF・写真）</button></div>
      <button class="addrow" id="addCh">＋ 自分で章を追加する</button>`;
    $("pdfIn").onclick = () => go("pdf", { bookId: b.id });
    $("aiPlan").onclick = () => aiPlanSheet(b);
    $("tocCam").onclick = () => startToc(b, true);
    $("tocLib").onclick = () => startToc(b, false);
    $("addCh").onclick = () => editChapter(b, null);
    return;
  }
  const groups = [];
  for (const c of chs) {
    const g = c.part || "";
    if (!groups.length || groups[groups.length - 1].name !== g) groups.push({ name: g, list: [] });
    groups[groups.length - 1].list.push(c);
  }
  const today = ymd();
  body.innerHTML = groups.map(g => `
    ${g.name ? `<div class="dbgroup"><span>${esc(g.name)}</span><span>${g.list.filter(c => c.status === "done").length}/${g.list.length}</span></div>` : ""}
    <div class="db">${g.list.map(c => {
      const pd = p.dates[c.id];
      const qn = qs.filter(q => q.chapter_id === c.id);
      const late = pd && pd < today;
      return `<button class="r" data-ch="${c.id}">
        <span class="chk ${c.status}" data-toggle="${c.id}">${c.status === "done" ? "✓" : ""}</span>
        <span class="t">${esc(c.title)}<div class="s">${c.pages ? "p." + esc(c.pages) + "　" : ""}${c.status === "done" ? (spentOn(c.id) ? `実際 ${hm(spentOn(c.id))}` : "") : volLabel(c, pf)}${qn.length ? `　✏️${qn.length}問` : ""}</div></span>
        <span class="e">${c.status === "done" ? `<span class="tag done">完了</span>` : pd ? `<span class="tag ${pd === today ? "doing" : late ? "warn" : ""}">${pd === today ? "今日" : md_(pd)}</span>` : ""}</span>
      </button>`;
    }).join("")}</div>`).join("")
    + `<button class="addrow" id="addCh">＋ 章を追加</button>
       <div class="btns" style="margin-top:14px"><button class="plain" id="reToc">📷 目次を撮り直して追加</button><button class="plain" id="pdfIn">📖 ${b.pdf_pages ? "教科書の取り込み状況" : "教科書を取り込む（PDF・写真）"}</button></div>`;
  $("pdfIn").onclick = () => go("pdf", { bookId: b.id });
  body.querySelectorAll("[data-ch]").forEach(x => x.onclick = e => {
    if (e.target.closest("[data-toggle]")) return;
    go("chapter", { chapterId: x.dataset.ch });
  });
  body.querySelectorAll("[data-toggle]").forEach(x => x.onclick = async e => {
    e.stopPropagation();
    const c = chOf(x.dataset.toggle);
    await setStatus(c, c.status === "todo" ? "doing" : c.status === "doing" ? "done" : "todo");
    VIEWS.book();
  });
  $("addCh").onclick = () => editChapter(b, null);
  $("reToc").onclick = () => sheet(`<h3>目次を追加で読み取る</h3><p class="small">読み取った章は、今の一覧の最後に追加されます。</p>
    <div class="menu"><button id="m1"><span class="i">📷</span>撮る</button><button id="m2"><span class="i">🖼</span>写真から選ぶ</button></div>`, (el, close) => {
    el.querySelector("#m1").onclick = () => { close(); startToc(b, true); };
    el.querySelector("#m2").onclick = () => { close(); startToc(b, false); };
  });
}
async function setStatus(c, st) {
  const patch = { status: st, done_at: st === "done" ? new Date().toISOString() : null };
  const { error } = await sb.from("sd_chapters").update(patch).eq("id", c.id);
  if (error) { toast("保存できませんでした"); return; }
  Object.assign(c, patch);
}
function editChapter(b, c) {
  sheet(`<h3>${c ? "章を編集" : "章を追加"}</h3>
    <div class="field"><label>大きな章（任意）</label><input class="inp" id="eP" value="${esc(c?.part || "")}"></div>
    <div class="field"><label>名前</label><input class="inp" id="eT" value="${esc(c?.title || "")}"></div>
    <div class="field"><label>ページ</label><input class="inp" id="eG" value="${esc(c?.pages || "")}" placeholder="例：12-25"></div>
    <div class="field"><label>目安の時間（分）</label><input class="inp" id="eM" type="number" inputmode="numeric" value="${c?.est_min || 60}"></div>
    <div class="btns">${c ? `<button class="btn danger" id="eDel">削除</button>` : ""}<button class="btn" id="eSave">保存</button></div>`, (el, close) => {
    el.querySelector("#eSave").onclick = async () => {
      const v = { part: el.querySelector("#eP").value.trim() || null, title: el.querySelector("#eT").value.trim(), pages: el.querySelector("#eG").value.trim() || null, est_min: Math.max(10, +el.querySelector("#eM").value || 60) };
      if (!v.title) { toast("名前を入れてください"); return; }
      if (c) {
        const { error } = await sb.from("sd_chapters").update(v).eq("id", c.id);
        if (error) { toast("保存できませんでした"); return; }
        Object.assign(c, v);
      } else {
        const ord = Math.max(0, ...chaptersOf(b.id).map(x => x.ord)) + 1;
        const { data, error } = await sb.from("sd_chapters").insert({ ...v, book_id: b.id, ord }).select("*").single();
        if (error) { toast("保存できませんでした"); return; }
        chapters.push(data);
      }
      close(); render();
    };
    el.querySelector("#eDel") && (el.querySelector("#eDel").onclick = async () => {
      if (!confirm("この章を削除しますか？（確認問題も消えます）")) return;
      const { error } = await sb.from("sd_chapters").delete().eq("id", c.id);
      if (error) { toast("削除できませんでした"); return; }
      chapters = chapters.filter(x => x.id !== c.id); qs = qs.filter(q => q.chapter_id !== c.id);
      close(); go("book", { tab: "plan" });
    });
  });
}

/* ---- 目次の読み取り ---- */
async function startToc(b, camera) {
  const pics = await pickPhotos(camera, 8);
  if (!pics.length) return;
  tocDraft = { bookId: b.id, pics, rows: null, note: "" };
  go("toc");
}
VIEWS.toc = () => {
  const b = bookOf(S.bookId);
  const d = tocDraft;
  if (!b || !d) return go("book");
  const items = [["📚 教科書", () => go("shelf")], [`${b.icon} ${b.title}`, () => go("book", { tab: "plan" })]];
  app.innerHTML = d.ai ? `${crumb(items)}<div class="pgicon">🎯</div><h1>AIが作った学習の単位</h1>
    <p class="desc">${esc(b.exam || b.title)}${b.exam_date ? `（受験日 ${md_(b.exam_date)}）` : ""}の出題範囲を、勉強する順に並べました。</p><div id="rows"></div>` : `${crumb(items)}<div class="pgicon">📷</div><h1>目次の読み取り</h1>
    <div class="pics">${d.pics.map((p, i) => `<div class="pic"><img src="${p.url}"><button class="x" data-i="${i}">×</button></div>`).join("")}</div>
    <div class="btns"><button class="btn ghost" id="more">＋ ページを足す</button>${d.rows ? "" : `<button class="btn" id="run" ${d.pics.length ? "" : "disabled"}>読み取る</button>`}</div>
    <div id="rows"></div>`;
  bindCrumb(items);
  app.querySelectorAll(".pic .x").forEach(x => x.onclick = () => { d.pics.splice(+x.dataset.i, 1); VIEWS.toc(); });
  $("more") && ($("more").onclick = async () => { const more = await pickPhotos(false, 8 - d.pics.length); d.pics.push(...more); d.rows = null; VIEWS.toc(); });
  $("run") && ($("run").onclick = async () => {
    overlay(true, "目次を読んでいます…", "30秒〜1分ほどかかります");
    try {
      const r = await callFn({ action: "toc", images: d.pics.map(p => p.b64), exam: b.exam || b.title });
      d.rows = r.chapters.map(c => ({ ...c, keep: true })); d.note = r.note || "";
      VIEWS.toc();
    } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
  });
  if (d.rows) {
    const total = d.rows.filter(r => r.keep).reduce((n, r) => n + (r.est_min || 60), 0);
    $("rows").innerHTML = `
      ${d.note ? `<div class="callout yellow"><span class="ci">💡</span><div>${esc(d.note)}</div></div>` : ""}
      <h2>${d.ai ? "勉強の単位" : "読み取った単位"}（${d.rows.filter(r => r.keep).length}）</h2>
      <p class="small">いらない行はチェックを外してください。合計の目安 ${hm(total)}${d.ai && d.budget ? `／試験前の復習期間までに使える時間 ${hm(d.budget)}` : ""}${d.ai && d.typical ? `（合格に必要と言われる目安は約${d.typical}時間）` : ""}</p>
      ${d.ai && d.budget && total > d.budget ? `<div class="callout red"><span class="ci">🚨</span><div>今の時間割だと、試験前の復習期間までに終わりません。作ったあと「残りの日で組み直す」で時間を増やすか、単位を減らしてください。</div></div>` : ""}
      <div class="db">${d.rows.map((r, i) => `
        <button class="r" data-i="${i}"><span class="chk ${r.keep ? "done" : ""}">${r.keep ? "✓" : ""}</span>
          <span class="t" style="${r.keep ? "" : "opacity:.4;text-decoration:line-through"}">${esc(r.title)}<div class="s">${r.part ? esc(r.part) + "　" : ""}${r.pages ? "p." + esc(r.pages) + "　" : ""}目安${hm(r.est_min || 60)}</div></span></button>`).join("")}</div>
      <div class="btns" style="margin-top:16px"><button class="btn full" id="saveToc">この内容で${d.ai ? "毎日の計画" : "カリキュラム"}を作る</button></div>
      ${d.ai ? `<p class="small">出題範囲はAIの知識から作っています。試験の制度が変わっていることもあるので、最新の範囲は試験の公式の案内で確かめてください。</p>` : ""}`;
    $("rows").querySelectorAll("[data-i]").forEach(x => x.onclick = () => { const r = d.rows[+x.dataset.i]; r.keep = !r.keep; VIEWS.toc(); });
    $("saveToc").onclick = async () => {
      const base = Math.max(0, ...chaptersOf(b.id).map(x => x.ord));
      const rows = d.rows.filter(r => r.keep).map((r, i) => ({
        book_id: b.id, ord: base + i + 1, part: r.part || null, title: String(r.title).slice(0, 200),
        pages: r.pages || null, est_min: Math.max(10, Math.min(240, r.est_min || 60)), tip: r.tip || null,
      }));
      if (!rows.length) { toast("1つ以上選んでください"); return; }
      const { data, error } = await sb.from("sd_chapters").insert(rows).select("*");
      if (error) { toast("保存できませんでした：" + error.message); return; }
      chapters.push(...data);
      d.pics.forEach(p => URL.revokeObjectURL(p.url)); tocDraft = null;
      const wasAi = d.ai;
      toast(`${data.length}個の単位で計画を作りました`);
      trackPlan(b, plan(b), true);
      go("book", { tab: wasAi ? "days" : "plan" });
    };
  }
};

/* ---- 確認問題タブ ---- */
function tabQuiz(b, chs) {
  const body = $("tabbody");
  const due = dueOf(b.id).length;
  const all = qs.filter(q => q.book_id === b.id);
  const c1 = all.reduce((n, q) => n + q.correct, 0), w1 = all.reduce((n, q) => n + q.wrong, 0);
  body.innerHTML = `
    <div class="stats">
      <div class="stat"><div class="k">今日の復習</div><div class="v">${due}<small>問</small></div></div>
      <div class="stat"><div class="k">問題数</div><div class="v">${all.length}<small>問</small></div></div>
      <div class="stat"><div class="k">正答率</div><div class="v">${c1 + w1 ? Math.round(c1 / (c1 + w1) * 100) : "—"}<small>${c1 + w1 ? "%" : ""}</small></div></div>
    </div>
    ${due ? `<div class="btns"><button class="btn dark full" id="rv">✏️ 復習 ${due}問を解く</button></div>` : `<p class="small">間違えた問題や、正解して日がたった問題が、忘れる頃に「今日の復習」に出てきます。</p>`}
    <h2>章ごと</h2>
    <div class="db">${chs.map(c => {
      const q = all.filter(x => x.chapter_id === c.id);
      const cc = q.reduce((n, x) => n + x.correct, 0), ww = q.reduce((n, x) => n + x.wrong, 0);
      return `<button class="r" data-ch="${c.id}"><span class="t">${esc(c.title)}<div class="s">${q.length ? `${q.length}問　正答率 ${cc + ww ? Math.round(cc / (cc + ww) * 100) + "%" : "—"}` : "まだ問題はありません"}</div></span>
        <span class="e"><span class="tag ${c.status}">${STATUS[c.status]}</span></span></button>`;
    }).join("") || `<div class="empty">先にカリキュラムを作りましょう。</div>`}</div>`;
  $("rv") && ($("rv").onclick = () => startQuiz({ due: true, bookId: b.id }));
  body.querySelectorAll("[data-ch]").forEach(x => x.onclick = () => go("chapter", { chapterId: x.dataset.ch }));
}

/* ---- 質問タブ ---- */
function tabAsk(b) {
  const list = explains.filter(e => e.book_id === b.id);
  $("tabbody").innerHTML = `
    <div class="callout blue"><span class="ci">💬</span><div>わからないページや問題を撮って送ると、前提から順番にていねいに解説します。続けて質問もできます。</div></div>
    <div class="btns"><button class="btn" id="nq">📷 写真で質問する</button></div>
    <div class="db">${list.map(e => `<button class="r" data-ex="${e.id}"><span>💬</span><span class="t">${esc(e.title || "質問")}<div class="s">${md_(ymd(new Date(e.updated_at)))}${e.chapter_id && chOf(e.chapter_id) ? "　" + esc(chOf(e.chapter_id).title) : ""}</div></span></button>`).join("") || `<div class="empty">まだ質問はありません。</div>`}</div>`;
  $("nq").onclick = () => newExplain(b.id, null);
  $("tabbody").querySelectorAll("[data-ex]").forEach(x => x.onclick = () => openExplain(x.dataset.ex));
}

/* ---- 設定タブ ---- */
function tabSet(b) {
  $("tabbody").innerHTML = bookForm(b) + `
    <div class="btns" style="margin-top:18px"><button class="btn full" id="save">保存</button></div>
    <hr>
    <div class="btns"><button class="btn ghost" id="arc">${b.archived ? "📤 本棚に戻す" : "📥 しまう（試験が終わったら）"}</button></div>
    <div class="btns"><button class="btn danger" id="del">🗑 ブックを削除</button></div>`;
  ["fIcon", "fColor", "fW0", "fW1", "fW2", "fW3", "fW4", "fW5", "fW6", "fRev"].forEach(bindSeg);
  $("save").onclick = async () => {
    const v = readForm();
    if (!v.title) { toast("名前を入れてください"); return; }
    const { error } = await sb.from("sd_books").update(v).eq("id", b.id);
    if (error) { toast("保存できませんでした"); return; }
    Object.assign(b, v); trackPlan(b, plan(b), true); toast("保存しました"); S.tab = "days"; render();
  };
  $("arc").onclick = async () => {
    const { error } = await sb.from("sd_books").update({ archived: !b.archived }).eq("id", b.id);
    if (error) return toast("保存できませんでした");
    b.archived = !b.archived; go("shelf");
  };
  $("del").onclick = async () => {
    if (!confirm(`「${b.title}」を削除しますか？\n章・確認問題・質問・勉強記録もすべて消え、元に戻せません。`)) return;
    const { error } = await sb.from("sd_books").delete().eq("id", b.id);
    if (error) return toast("削除できませんでした");
    await loadAll(); go("shelf"); toast("削除しました");
  };
}

/* ================= 章 ================= */
VIEWS.chapter = () => {
  const c = chOf(S.chapterId);
  if (!c) return go("book");
  const b = bookOf(c.book_id);
  S.bookId = b.id;
  const items = [["📚 教科書", () => go("shelf")], [`${b.icon} ${b.title}`, () => go("book", { tab: "plan" })]];
  const q = qs.filter(x => x.chapter_id === c.id);
  const cc = q.reduce((n, x) => n + x.correct, 0), ww = q.reduce((n, x) => n + x.wrong, 0);
  const mins = sessions.filter(s => s.chapter_id === c.id).reduce((n, s) => n + s.minutes, 0);
  const pd = plan(b).dates[c.id];
  const exs = explains.filter(e => e.chapter_id === c.id);
  app.innerHTML = `${crumb(items)}
    <div class="pgicon">📄</div>
    <h1>${esc(c.title)}</h1>
    <div class="props">
      <div class="prop"><span class="k">◉ ステータス</span><span class="v"><div class="seg" id="st">${Object.entries(STATUS).map(([k, n]) => `<button data-v="${k}" class="${c.status === k ? "on" : ""}">${n}</button>`).join("")}</div></span></div>
      ${c.part ? `<div class="prop"><span class="k">📂 章</span><span class="v">${esc(c.part)}</span></div>` : ""}
      <div class="prop"><span class="k">📖 ページ</span><span class="v">${c.pages ? "p." + esc(c.pages) : `<span class="empty-v">—</span>`}</span></div>
      <div class="prop"><span class="k">📅 予定</span><span class="v">${c.status === "done" ? `<span class="tag done">完了</span>` : pd ? md_(pd) : "—"}</span></div>
      <div class="prop"><span class="k">⏱️ 勉強時間</span><span class="v">${hm(mins)} <span class="small">／ 目安 ${hm(adjMin(c, paceOf(b).f))}${paceOf(b).n ? `（あなたのペースで補正。元の目安 ${hm(c.est_min)}）` : ""}</span></span></div>
      <div class="prop"><span class="k">🍅 分量</span><span class="v">${c.status === "done" ? "完了" : volLabel(c, paceOf(b).f)}</span></div>
      <div class="prop"><span class="k">✏️ 確認問題</span><span class="v">${q.length ? `${q.length}問・正答率 ${cc + ww ? Math.round(cc / (cc + ww) * 100) + "%" : "—"}` : `<span class="empty-v">まだありません</span>`}</span></div>
    </div>
    ${c.tip ? `<div class="callout"><span class="ci">💡</span><div>${esc(c.tip)}</div></div>` : ""}
    <h2>勉強する</h2>
    <div class="menu">
      ${c.page_from ? `<button id="aLesson"><span class="i">🎓</span>授業を受ける<span class="small" style="margin-left:auto">PDF ${c.page_from}〜${c.page_to}ページ</span></button>` : ""}
      <button id="aTimer"><span class="i">⏱️</span>この章でポモドーロを始める<span class="small" style="margin-left:auto">${T.focusMin}分</span></button>
      <button id="aQuiz"><span class="i">✏️</span>${q.length ? `確認問題を解く（${q.length}問）` : "確認問題を作って解く（5問）"}</button>
      ${q.length ? `<button id="aMore"><span class="i">➕</span>確認問題をあと5問作る</button>` : ""}
      <button id="aAsk"><span class="i">📷</span>わからない所を写真で質問</button>
      <button id="aEdit"><span class="i">✎</span>章の名前・ページ・目安を編集</button>
    </div>
    ${exs.length ? `<h2>この章の質問</h2><div class="db">${exs.map(e => `<button class="r" data-ex="${e.id}"><span>💬</span><span class="t">${esc(e.title)}</span></button>`).join("")}</div>` : ""}`;
  bindCrumb(items);
  $("st").querySelectorAll("button").forEach(x => x.onclick = async () => { await setStatus(c, x.dataset.v); VIEWS.chapter(); if (x.dataset.v === "done") toast("お疲れさまでした！🎉"); });
  $("aTimer").onclick = () => { if (T.state !== "idle") return toast("タイマーが動いています（下のバーから操作できます）"); T.bookId = b.id; T.chapterId = c.id; saveT(); timerStart(); };
  $("aQuiz").onclick = async () => { if (!q.length) await makeQuiz(c, 5); if (qs.some(x => x.chapter_id === c.id)) startQuiz({ chapterId: c.id }); };
  $("aMore") && ($("aMore").onclick = async () => { await makeQuiz(c, 5); VIEWS.chapter(); });
  $("aAsk").onclick = () => newExplain(b.id, c.id);
  $("aEdit").onclick = () => editChapter(b, c);
  $("aLesson") && ($("aLesson").onclick = () => openLesson(c.id));
  app.querySelectorAll("[data-ex]").forEach(x => x.onclick = () => openExplain(x.dataset.ex));
};
async function makeQuiz(c, n) {
  overlay(true, "確認問題を作っています…", "30秒〜1分ほどかかります");
  try {
    const r = await callFn({ action: "quiz", chapter_id: c.id, count: n });
    for (const q of r.questions) qs.push({ id: q.id, book_id: q.book_id, chapter_id: q.chapter_id, due: q.due, reps: 0, correct: 0, wrong: 0, last_result: null });
    toast(`${r.questions.length}問作りました`);
  } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
}

/* ================= クイズ ================= */
async function startQuiz({ due, bookId, chapterId }) {
  let qy = sb.from("sd_questions").select("*");
  if (chapterId) qy = qy.eq("chapter_id", chapterId);
  if (bookId) qy = qy.eq("book_id", bookId);
  if (due) qy = qy.lte("due", ymd());
  const { data, error } = await qy.order("due").limit(due ? 40 : 30);
  if (error) return toast("読み込めませんでした");
  if (!data.length) return toast("解く問題はありません");
  let list = data;
  if (chapterId) { // 期限が来ているもの → まだ解いていないもの → それ以外
    list = [...data].sort((a, b) => (a.due <= ymd() ? 0 : 1) - (b.due <= ymd() ? 0 : 1) || (a.reps - b.reps));
  } else list = data.sort(() => Math.random() - .5);
  quizRun = { list, i: 0, picked: null, results: [], from: { view: S.view, chapterId: S.chapterId, bookId: S.bookId, tab: S.tab }, chapterId };
  go("quiz");
}
function srs(q, ok) {
  let { reps = 0, interval_days = 0, ease = 2.5 } = q;
  if (ok) {
    reps += 1;
    interval_days = reps === 1 ? 1 : reps === 2 ? 3 : Math.round(Math.max(1, interval_days) * ease);
    ease = Math.min(3, ease + 0.1);
  } else { reps = 0; interval_days = 1; ease = Math.max(1.3, ease - 0.2); }
  return { reps, interval_days, ease, due: addDays(ymd(), interval_days), correct: q.correct + (ok ? 1 : 0), wrong: q.wrong + (ok ? 0 : 1), last_result: ok, last_at: new Date().toISOString() };
}
VIEWS.quiz = () => {
  const R = quizRun;
  if (!R) return go("shelf");
  const back = () => { quizRun = null; go(R.from.view, R.from); };
  if (R.i >= R.list.length) {
    const ok = R.results.filter(Boolean).length;
    const c = R.chapterId ? chOf(R.chapterId) : null;
    app.innerHTML = `<div class="crumb"><button id="qx">✕ 閉じる</button></div>
      <div class="pgicon">${ok === R.list.length ? "🎉" : ok / R.list.length >= .7 ? "👍" : "💪"}</div>
      <h1>${ok} / ${R.list.length} 問正解</h1>
      <div class="progress">${R.results.map(r => `<i class="${r ? "ok" : "ng"}"></i>`).join("")}</div>
      <p class="desc">${ok === R.list.length ? "完ぺきです。" : "間違えた問題は、明日の復習にもう一度出てきます。"}</p>
      <div class="btns">${c && c.status !== "done" && ok / R.list.length >= .7 ? `<button class="btn" id="qDone">この章を完了にする</button>` : ""}<button class="btn ghost" id="qBack">戻る</button></div>`;
    $("qx").onclick = back; $("qBack").onclick = back;
    $("qDone") && ($("qDone").onclick = async () => { await setStatus(c, "done"); toast("完了にしました 🎉"); back(); });
    return;
  }
  const q = R.list[R.i];
  const c = chOf(q.chapter_id), b = bookOf(q.book_id);
  const answered = R.picked !== null;
  app.innerHTML = `<div class="crumb" style="justify-content:space-between"><button id="qx">✕ やめる</button><span>${R.i + 1} / ${R.list.length}</span></div>
    <div class="progress">${R.list.map((_, i) => `<i class="${i < R.results.length ? (R.results[i] ? "ok" : "ng") : i === R.i ? "cur" : ""}"></i>`).join("")}</div>
    <div class="qcard">
      <div class="qmeta"><span>${esc(b?.icon || "")} ${esc(c?.title || "")}</span><span>${q.correct + q.wrong ? `これまで ${q.correct}/${q.correct + q.wrong}` : "はじめて"}</span></div>
      <div class="qtext md">${md(q.question)}</div>
      <div class="choices">${q.choices.map((ch, i) => `<button class="choice ${answered ? (i === q.answer ? "ok" : i === R.picked ? "ng" : "") : ""}" data-i="${i}" ${answered ? "disabled" : ""}><span class="n">${i + 1}</span><span class="md">${mdInline(ch)}</span></button>`).join("")}</div>
    </div>
    ${answered ? `
      <div class="callout ${R.picked === q.answer ? "green" : "red"}"><span class="ci">${R.picked === q.answer ? "⭕" : "❌"}</span><div><b>${R.picked === q.answer ? "正解！" : `正解は ${q.answer + 1}`}</b></div></div>
      <div class="md">${md(q.explanation)}</div>
      <div class="btns" style="margin-top:16px"><button class="btn ghost" id="qAsk">💬 もっと詳しく聞く</button><button class="btn dark" id="qNext">${R.i + 1 < R.list.length ? "次へ" : "結果を見る"}</button></div>` : ""}`;
  $("qx").onclick = () => { if (!R.results.length || confirm("やめますか？（答えた分は記録されています）")) back(); };
  app.querySelectorAll(".choice").forEach(x => x.onclick = async () => {
    if (R.picked !== null) return;
    R.picked = +x.dataset.i;
    const ok = R.picked === q.answer;
    R.results.push(ok);
    const patch = srs(q, ok);
    Object.assign(q, patch);
    const local = qs.find(z => z.id === q.id); if (local) Object.assign(local, { due: patch.due, reps: patch.reps, correct: patch.correct, wrong: patch.wrong, last_result: ok });
    VIEWS.quiz();
    if (navigator.vibrate) navigator.vibrate(ok ? 30 : [40, 60, 40]);
    const [{ error }] = await Promise.all([
      sb.from("sd_questions").update(patch).eq("id", q.id),
      sb.from("sd_attempts").insert({ book_id: q.book_id, question_id: q.id, ok, picked: R.picked, day: ymd() }),
    ]);
    if (error) toast("記録できませんでした");
  });
  $("qNext") && ($("qNext").onclick = () => { R.i++; R.picked = null; VIEWS.quiz(); window.scrollTo(0, 0); });
  $("qAsk") && ($("qAsk").onclick = async () => {
    overlay(true, "解説を作っています…");
    try {
      const text = `次の確認問題について、もっと詳しく教えてください。私は「${R.picked + 1}」を選びました。\n\n【問題】\n${q.question}\n\n【選択肢】\n${q.choices.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n\n【正解】${q.answer + 1}\n【解説】\n${q.explanation}`;
      const r = await callFn({ action: "explain", book_id: q.book_id, chapter_id: q.chapter_id, q: text, images: [] });
      explains.unshift(r);
      sheet(`<h3>💬 ${esc(r.title)}</h3><div class="md">${md(r.chat[1].text)}</div><div class="btns"><button class="btn ghost" id="oc">続けて質問する</button></div>`, (el, close) => {
        el.querySelector("#oc").onclick = () => { close(); quizRun = null; openExplain(r.id); };
      });
    } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
  });
};

/* ================= 写真で質問 ================= */
function newExplain(bookId, chapterId) {
  exDraft = { bookId, chapterId, pics: [], q: "" };
  go("newExplain", { bookId });
}
VIEWS.newExplain = () => {
  const d = exDraft, b = bookOf(d?.bookId);
  if (!b) return go("shelf");
  const items = [["📚 教科書", () => go("shelf")], [`${b.icon} ${b.title}`, () => go("book", { tab: "ask" })]];
  const chs = chaptersOf(b.id);
  app.innerHTML = `${crumb(items)}<div class="pgicon">📷</div><h1>写真で質問</h1>
    <p class="desc">わからないページ・問題を撮って、どこがわからないかを書いてください。</p>
    <div class="pics">${d.pics.map((p, i) => `<div class="pic"><img src="${p.url}"><button class="x" data-i="${i}">×</button></div>`).join("")}</div>
    <div class="btns"><button class="btn ghost" id="cam">📷 撮る</button><button class="btn ghost" id="lib">🖼 写真から</button></div>
    <div class="field"><label>章（任意）</label><select class="inp" id="ch"><option value="">指定しない</option>${chs.map(c => `<option value="${c.id}" ${c.id === d.chapterId ? "selected" : ""}>${esc(c.title)}</option>`).join("")}</select></div>
    <div class="field"><label>質問</label><textarea class="inp" id="q" placeholder="例：問3の答えがなぜ②になるのかわからない／分散と標準偏差の違いがピンとこない">${esc(d.q)}</textarea></div>
    <div class="btns"><button class="btn full" id="send">解説してもらう</button></div>
    <p class="small">写真はAIが読むためだけに使い、保存しません。</p>`;
  bindCrumb(items);
  const keep = () => { d.q = $("q").value; d.chapterId = $("ch").value || null; };
  app.querySelectorAll(".pic .x").forEach(x => x.onclick = () => { keep(); d.pics.splice(+x.dataset.i, 1); VIEWS.newExplain(); });
  $("cam").onclick = async () => { keep(); if (d.pics.length >= 4) return toast("写真は4枚までです"); d.pics.push(...await pickPhotos(true, 4 - d.pics.length)); VIEWS.newExplain(); };
  $("lib").onclick = async () => { keep(); if (d.pics.length >= 4) return toast("写真は4枚までです"); d.pics.push(...await pickPhotos(false, 4 - d.pics.length)); VIEWS.newExplain(); };
  $("send").onclick = async () => {
    keep();
    if (!d.pics.length && !d.q.trim()) return toast("写真か質問を入れてください");
    overlay(true, "解説を作っています…", "30秒〜1分ほどかかります");
    try {
      const r = await callFn({ action: "explain", book_id: b.id, chapter_id: d.chapterId, q: d.q.trim(), images: d.pics.map(p => p.b64) });
      explains.unshift(r);
      d.pics.forEach(p => URL.revokeObjectURL(p.url)); exDraft = null;
      S.explainId = r.id; S._ex = r; go("explain");
    } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
  };
};
async function openExplain(id) {
  const { data, error } = await sb.from("sd_explains").select("*").eq("id", id).single();
  if (error) return toast("開けませんでした");
  S._ex = data; go("explain", { explainId: id, bookId: data.book_id });
}
VIEWS.explain = () => {
  const e = S._ex;
  if (!e) return go("shelf");
  const b = bookOf(e.book_id);
  const items = [["📚 教科書", () => go("shelf")], [`${b?.icon || ""} ${b?.title || ""}`, () => go("book", { tab: "ask" })]];
  app.innerHTML = `${crumb(items)}<div class="pgicon">💬</div><h1>${esc(e.title || "質問")}</h1>
    ${e.chapter_id && chOf(e.chapter_id) ? `<div class="props"><div class="prop"><span class="k">📄 章</span><span class="v">${esc(chOf(e.chapter_id).title)}</span></div></div>` : ""}
    <div class="msgs">${(e.chat || []).map(m => m.role === "user"
      ? `<div class="mu-q">${m.pics ? `📷 写真${m.pics}枚<br>` : ""}${esc(m.text.length > 400 ? m.text.slice(0, 400) + "…" : m.text)}</div>`
      : `<div class="mu-a md">${md(m.text)}</div>`).join("")}</div>
    <div class="askbar"><textarea class="inp" id="aq" placeholder="続けて質問する"></textarea><button class="btn" id="as">送る</button></div>
    <div class="btns" style="margin-top:24px"><button class="plain" id="exDel">🗑 この質問を削除</button></div>`;
  bindCrumb(items);
  $("as").onclick = async () => {
    const q = $("aq").value.trim(); if (!q) return;
    $("as").disabled = true;
    e.chat = [...e.chat, { role: "user", text: q }, { role: "ai", text: "考えています…" }];
    VIEWS.explain(); window.scrollTo(0, document.body.scrollHeight);
    try { const r = await callFn({ action: "ask", id: e.id, q }); e.chat = r.chat; }
    catch (err) { e.chat = e.chat.slice(0, -2); toast(err.message, 5000); }
    VIEWS.explain(); window.scrollTo(0, document.body.scrollHeight);
  };
  $("exDel").onclick = async () => {
    if (!confirm("この質問を削除しますか？")) return;
    const { error } = await sb.from("sd_explains").delete().eq("id", e.id);
    if (error) return toast("削除できませんでした");
    explains = explains.filter(x => x.id !== e.id); go("book", { tab: "ask" });
  };
};

/* ================= ポモドーロタイマー ================= */
const TKEY = "sd_timer";
let T = JSON.parse(localStorage.getItem(TKEY) || "null") || { state: "idle", mode: "focus", focusMin: 25, breakMin: 5, longMin: 15, count: 0, bookId: null, chapterId: null, endAt: 0, remain: 0, startAt: 0 };
const saveT = () => localStorage.setItem(TKEY, JSON.stringify(T));
let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.35, 0.7].forEach(t => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(audioCtx.destination);
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.3, audioCtx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + t + 0.25);
      o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + 0.3);
    });
  } catch {}
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}
function timerSet(p) { if (T.state !== "idle") { toast("タイマーが動いています"); return; } Object.assign(T, p); saveT(); }
const modeLen = m => (m === "focus" ? T.focusMin : m === "long" ? T.longMin : T.breakMin) * 60000;
function remainMs() { return T.state === "run" ? Math.max(0, T.endAt - Date.now()) : T.state === "pause" ? T.remain : modeLen(T.mode); }
async function logSession(minutes, kind = "pomodoro") {
  if (minutes < 1 || !T.bookId) return;
  const row = { book_id: T.bookId, chapter_id: T.chapterId, minutes: Math.round(minutes), kind, day: ymd(new Date(T.startAt || Date.now())) };
  const { data, error } = await sb.from("sd_sessions").insert(row).select("*").single();
  if (error) { toast("記録できませんでした：" + error.message, 4000); return; }
  sessions.push(data);
  if (!data.chapter_id) setTimeout(() => askChapterFor(data), 300);
  return data;
}
/* 章を選ばずに記録した勉強時間に、あとから章を付ける */
function askChapterFor(sess, after) {
  const b = bookOf(sess.book_id);
  if (!b) return;
  const chs = chaptersOf(b.id);
  if (!chs.length) return;
  const p = plan(b), today = ymd();
  const sug = chs.filter(c => c.status === "doing" || (c.status !== "done" && p.starts[c.id] && p.starts[c.id] <= today));
  const rest = chs.filter(c => !sug.includes(c));
  const row = c => `<button data-id="${c.id}"><span class="i">${c.status === "done" ? "✅" : c.status === "doing" ? "🔷" : "▫️"}</span><span style="flex:1">${esc(c.title)}</span><span class="small">${c.status !== "done" && p.dates[c.id] ? md_(p.dates[c.id]) : ""}</span></button>`;
  sheet(`<h3>${sess.kind === "pomodoro" ? "🍅" : "✎"} ${hm(sess.minutes)}、どの章を勉強しましたか？</h3>
    <p class="small" style="margin-top:0">選ぶと、その章の勉強時間とペースの計算に入ります。</p>
    ${sug.length ? `<div class="dbgroup"><span>⭐ いま進めている章</span></div><div class="menu">${sug.map(row).join("")}</div>` : ""}
    <div class="dbgroup"><span>ほかの章</span></div><div class="menu">${rest.map(row).join("")}</div>
    <div class="btns"><button class="btn ghost" data-id="">あとで決める（カレンダーから選べます）</button></div>`, (el, close) => {
    el.querySelectorAll("[data-id]").forEach(x => x.onclick = async () => {
      close();
      const cid = x.dataset.id || null;
      if (!cid) return;
      const { error } = await sb.from("sd_sessions").update({ chapter_id: cid }).eq("id", sess.id);
      if (error) return toast("保存できませんでした");
      sess.chapter_id = cid;
      const loc = sessions.find(z => z.id === sess.id); if (loc) loc.chapter_id = cid;
      const c = chOf(cid);
      if (c && c.status === "todo") await setStatus(c, "doing");
      // 次のポモドーロもこの章で続けられるように
      if (T.bookId === b.id && (T.state === "idle" || T.mode !== "focus")) { T.chapterId = cid; saveT(); renderTbar(); }
      toast(`「${c?.title || ""}」に記録しました`);
      render(); after?.();
    });
  });
}
async function timerTick() {
  if (T.state === "run" && Date.now() >= T.endAt) {
    const was = T.mode;
    beep();
    if (was === "focus") {
      T.count++;
      await logSession(T.focusMin);
      // 休憩は「集中が終わった時刻」から数える（画面を閉じていても休憩は進む）
      const base = T.endAt;
      T.mode = T.count % 4 === 0 ? "long" : "break";
      T.state = "run"; T.startAt = base; T.endAt = base + modeLen(T.mode);
      if (Date.now() >= T.endAt) { T.mode = "focus"; T.state = "idle"; toast("休憩も終わっています。次のポモドーロを始めましょう", 4000); }
      else toast(`🍅 ${T.focusMin}分おつかれさま！休憩しましょう`, 4000);
    } else {
      T.mode = "focus"; T.state = "idle";
      toast("休憩おわり。次のポモドーロを始めましょう", 4000);
    }
    saveT();
    renderTbar(); refreshTimerSheet?.();
  }
  const r = remainMs();
  const mm = String(Math.floor(r / 60000)).padStart(2, "0"), ss = String(Math.floor(r / 1000) % 60).padStart(2, "0");
  const t1 = $("tbTime"); if (t1) t1.textContent = `${mm}:${ss}`;
  const t2 = $("tmText"); if (t2) t2.textContent = `${mm}:${ss}`;
  const arc = $("tmArc"); if (arc) arc.style.strokeDashoffset = String(691 * (1 - r / modeLen(T.mode)));
  document.title = T.state === "run" ? `${mm}:${ss} ${T.mode === "focus" ? "集中" : "休憩"}` : "Lerno";
}
setInterval(timerTick, 500);
let lastLoad = Date.now();
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !user || Date.now() - lastLoad < 3 * 60_000) return;
  if (!["shelf", "book", "pdf", "calendar"].includes(S.view)) return;
  lastLoad = Date.now(); await loadAll(); render();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) timerTick(); });

/* タイマーは教科書（ブック）の中で使う：画面の下に小さなバーとして常に出す */
const BOOK_VIEWS = ["book", "chapter", "lesson", "quiz", "explain", "newExplain", "pdf", "toc"];
let refreshTimerSheet = null;
function ctxChapter() { return ["chapter", "lesson"].includes(S.view) ? S.chapterId : null; }
function timerStart() {
  beepUnlock();
  if (BOOK_VIEWS.includes(S.view) && S.bookId) {
    if (T.bookId !== S.bookId) T.chapterId = null;
    T.bookId = S.bookId;
    if (ctxChapter()) T.chapterId = ctxChapter();
  }
  if (!T.bookId) return toast("ブックを開いてから始めてください");
  T.state = "run"; T.startAt = Date.now(); T.endAt = Date.now() + modeLen(T.mode); saveT();
  renderTbar(); refreshTimerSheet?.();
  scheduleNotify();
}
function timerPause() { T.remain = Math.max(0, T.endAt - Date.now()); T.state = "pause"; saveT(); renderTbar(); refreshTimerSheet?.(); cancelNotify(); }
function timerResume() { T.endAt = Date.now() + T.remain; T.state = "run"; saveT(); renderTbar(); refreshTimerSheet?.(); scheduleNotify(); }
async function timerStop() {
  if (T.mode === "focus") {
    const done = (modeLen("focus") - remainMs()) / 60000;
    if (done >= 1) { if (!confirm(`${Math.floor(done)}分を記録して終えますか？`)) return; await logSession(Math.floor(done)); }
  }
  T.state = "idle"; T.mode = "focus"; saveT(); renderTbar(); refreshTimerSheet?.();
  cancelNotify();
  if (S.view === "book" || S.view === "chapter") render();
}

/* ---- 通知（画面を閉じていても、終わったらiPhoneに届く） ---- */
const VAPID_PUBLIC = "BN_aO41_FHoafusq8YvoOLTkemdwn8VImt1dgYfJiH-0C6xnIgw24OlAJr08IU4B331TYofTQPvulxrFLMj25dU";
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const pushOn = () => pushSupported() && Notification.permission === "granted";
function b64uToU8(s) { const p = "=".repeat((4 - s.length % 4) % 4); const b = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(b, c => c.charCodeAt(0)); }
async function enablePush() {
  if (!pushSupported()) { toast("この画面では通知が使えません。ホーム画面に追加したアプリから開いてください", 5000); return false; }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") { toast("通知が許可されませんでした。iPhoneの「設定」→「通知」から許可できます", 5000); return false; }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToU8(VAPID_PUBLIC) });
  const j = sub.toJSON();
  const { error } = await sb.from("sd_push_subs").upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth });
  if (error) { toast("通知の登録に失敗しました：" + error.message, 5000); return false; }
  toast("通知をオンにしました");
  if (T.state === "run") scheduleNotify();
  return true;
}
const rid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
async function cancelNotify() {
  if (!user) return;
  try { await sb.from("sd_timers").delete().eq("user_id", user.id); } catch {}
}
async function scheduleNotify() {
  if (!user || !pushOn() || T.state !== "run") return;
  await cancelNotify();
  const rows = [];
  if (T.mode === "focus") {
    const brk = T.count % 4 === 3 ? T.longMin : T.breakMin;
    rows.push({ timer_id: rid(), fire_at: new Date(T.endAt).toISOString(), title: "🍅 集中おわり", body: `${T.focusMin}分おつかれさま。${brk}分休憩しましょう` });
    rows.push({ timer_id: rid(), fire_at: new Date(T.endAt + brk * 60000).toISOString(), title: "☕ 休憩おわり", body: "次のポモドーロを始めましょう" });
  } else {
    rows.push({ timer_id: rid(), fire_at: new Date(T.endAt).toISOString(), title: "☕ 休憩おわり", body: "次のポモドーロを始めましょう" });
  }
  const { error } = await sb.from("sd_timers").insert(rows);
  if (error) { console.error(error); return; }
  for (const r of rows) sb.functions.invoke("study-push", { body: { timer_id: r.timer_id } }).catch(e => console.error(e));
}
function renderTbar() {
  const el = $("tbar");
  const inBook = BOOK_VIEWS.includes(S.view) && S.bookId && user;
  const show = user && S.view !== "auth" && (inBook || T.state !== "idle");
  el.classList.toggle("hidden", !show);
  document.body.classList.toggle("withbar", !!show);
  el.classList.toggle("low", S.view === "quiz");
  if (!show) { el.innerHTML = ""; return; }
  const running = T.state !== "idle";
  const brk = T.mode !== "focus";
  el.classList.toggle("run", running && !brk);
  el.classList.toggle("brk", running && brk);
  const b = bookOf(running ? T.bookId : S.bookId);
  const chId = running ? T.chapterId : (ctxChapter() || (T.bookId === S.bookId ? T.chapterId : null));
  const c = chOf(chId);
  const label = running
    ? `${brk ? (T.mode === "long" ? "長めの休憩" : "休憩") : "集中"}${T.state === "pause" ? "（一時停止）" : ""}・${c ? c.title : (b?.title || "")}`
    : `${T.focusMin}分 集中${c ? "・" + c.title : ""}`;
  el.innerHTML = `<div class="in">
    <button class="info" id="tbOpen"><span>${running ? (brk ? "☕" : "🍅") : "⏱️"}</span>${running ? `<span class="time" id="tbTime">--:--</span>` : ""}<span class="lab">${esc(label)}</span></button>
    ${T.state === "idle" ? `<button class="tb main" id="tbGo">▶︎ はじめる</button>` : ""}
    ${T.state === "run" && !brk ? `<button class="tb" id="tbPause">⏸</button>` : ""}
    ${T.state === "pause" ? `<button class="tb main" id="tbRes">▶︎</button>` : ""}
    ${running ? `<button class="tb" id="tbStop">${brk ? "⏭" : "■"}</button>` : ""}
  </div>`;
  $("tbOpen").onclick = openTimerSheet;
  $("tbGo") && ($("tbGo").onclick = timerStart);
  $("tbPause") && ($("tbPause").onclick = timerPause);
  $("tbRes") && ($("tbRes").onclick = timerResume);
  $("tbStop") && ($("tbStop").onclick = timerStop);
  timerTick();
}
function openTimerSheet() {
  let closeFn = null, root = null;
  const paint = () => {
    if (!root) return;
    const running = T.state !== "idle";
    const bid = running ? T.bookId : (BOOK_VIEWS.includes(S.view) && S.bookId ? S.bookId : T.bookId);
    const b = bookOf(bid);
    const chId = running ? T.chapterId : (ctxChapter() || (T.bookId === bid ? T.chapterId : null));
    const c = chOf(chId);
    const color = { focus: "var(--red)", break: "var(--green)", long: "var(--blue)" }[T.mode];
    const label = { focus: "集中", break: "休憩", long: "長めの休憩" }[T.mode];
    const today = ymd();
    const pomos = sessions.filter(s => s.day === today && s.kind === "pomodoro" && (!b || s.book_id === b.id)).length;
    root.innerHTML = `<h3>⏱️ ポモドーロ</h3>
      <div class="props">
        <div class="prop"><span class="k">📘 ブック</span><span class="v">${b ? `${esc(b.icon)} ${esc(b.title)}` : "—"}</span></div>
        <div class="prop"><span class="k">📄 章</span><button class="v" id="sCh">${c ? esc(c.title) : `<span class="empty-v">指定しない（タップで選ぶ）</span>`}</button></div>
      </div>
      <div class="timer-wrap" style="padding:0">
        <div class="ring" style="width:200px;height:200px;margin:8px auto">
          <svg width="200" height="200" viewBox="0 0 240 240"><circle cx="120" cy="120" r="110" fill="none" stroke="var(--line)" stroke-width="6"/>
            <circle id="tmArc" cx="120" cy="120" r="110" fill="none" stroke="${color}" stroke-width="6" stroke-linecap="round" stroke-dasharray="691" stroke-dashoffset="0"/></svg>
          <div class="tm"><span>${label}</span><b id="tmText" style="font-size:44px">--:--</b><span>${T.focusMin}分 ／ 休憩${T.breakMin}分</span></div>
        </div>
        <div class="pomos">${pomos ? "🍅".repeat(Math.min(pomos, 12)) : `<span class="small" style="letter-spacing:0">今日のポモドーロはまだありません</span>`}</div>
        <div class="btns">
          ${T.state === "idle" ? `<button class="btn dark full" id="sGo">▶︎ ${T.mode === "focus" ? "集中をはじめる" : "休憩をはじめる"}</button>` : ""}
          ${T.state === "run" ? `<button class="btn ghost" id="sPause">⏸ 一時停止</button>` : ""}
          ${T.state === "pause" ? `<button class="btn dark" id="sRes">▶︎ 再開</button>` : ""}
          ${running ? `<button class="btn ghost" id="sStop">${T.mode === "focus" ? "■ ここで終える" : "⏭ 休憩をとばす"}</button>` : ""}
        </div>
      </div>
      <div class="field"><label>集中</label><div class="seg" id="sF">${[15, 25, 30, 45, 50].map(m => `<button data-v="${m}" class="${T.focusMin === m ? "on" : ""}">${m}分</button>`).join("")}</div></div>
      <div class="field"><label>休憩</label><div class="seg" id="sB">${[3, 5, 10].map(m => `<button data-v="${m}" class="${T.breakMin === m ? "on" : ""}">${m}分</button>`).join("")}</div></div>
      <p class="small">4回ごとに${T.longMin}分の長めの休憩。集中が終わると勉強時間が自動でカレンダーに記録されます。iPhoneでは画面を閉じている間は音が鳴らず、アプリに戻ったときに記録されます。</p>
      <div class="btns">${pushOn() ? "" : `<button class="plain" id="sPush">🔔 終わったら通知する</button>`}<button class="plain" id="sManual">✎ 勉強時間を手で記録する</button></div>`;
    const q = id => root.querySelector("#" + id);
    q("sCh").onclick = () => { if (!b) return; pickChapter(b, id => { T.bookId = b.id; T.chapterId = id; saveT(); paint(); renderTbar(); }); };
    const seg = (id, key) => q(id).querySelectorAll("button").forEach(x => x.onclick = () => { if (T.state !== "idle") return toast("タイマーを止めてから変えてください"); T[key] = +x.dataset.v; saveT(); paint(); renderTbar(); });
    seg("sF", "focusMin"); seg("sB", "breakMin");
    q("sGo") && (q("sGo").onclick = () => { if (b && !running) { T.bookId = b.id; } timerStart(); });
    q("sPause") && (q("sPause").onclick = timerPause);
    q("sRes") && (q("sRes").onclick = timerResume);
    q("sStop") && (q("sStop").onclick = timerStop);
    q("sManual").onclick = () => { closeFn(); manualLog(ymd()); };
    q("sPush") && (q("sPush").onclick = async () => { if (await enablePush()) paint(); });
    timerTick();
  };
  closeFn = sheet(`<div id="tsheet"></div>`, (el) => { root = el.querySelector("#tsheet"); });
  const bg = root.closest(".sheet-bg");
  refreshTimerSheet = paint;
  const origRemove = bg.remove.bind(bg);
  bg.remove = () => { refreshTimerSheet = null; origRemove(); };
  paint();
}
VIEWS.timer = () => go(T.bookId && bookOf(T.bookId) ? "book" : "shelf", { bookId: T.bookId, tab: "plan" });
function beepUnlock() { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {} }
function pickBook(cb) {
  sheet(`<h3>ブックを選ぶ</h3><div class="menu">${books.filter(b => !b.archived).map(b => `<button data-id="${b.id}"><span class="i">${esc(b.icon)}</span>${esc(b.title)}</button>`).join("")}</div>`, (el, close) => {
    el.querySelectorAll("[data-id]").forEach(x => x.onclick = () => { close(); cb(x.dataset.id); });
  });
}
function pickChapter(b, cb) {
  const p = plan(b);
  sheet(`<h3>章を選ぶ</h3><div class="menu"><button data-id=""><span class="i">—</span>指定しない</button>${chaptersOf(b.id).map(c => `<button data-id="${c.id}"><span class="i">${c.status === "done" ? "✅" : c.status === "doing" ? "🔷" : "▫️"}</span><span style="flex:1">${esc(c.title)}</span><span class="small">${c.status !== "done" && p.dates[c.id] ? md_(p.dates[c.id]) : ""}</span></button>`).join("")}</div>`, (el, close) => {
    el.querySelectorAll("[data-id]").forEach(x => x.onclick = () => { close(); cb(x.dataset.id || null); });
  });
}
function manualLog(day) {
  const act = books.filter(b => !b.archived);
  if (!act.length) return toast("先にブックを作ってください");
  let bid = T.bookId && bookOf(T.bookId) ? T.bookId : act[0].id;
  sheet(`<h3>勉強時間を記録</h3>
    <div class="field"><label>日付</label><input class="inp" type="date" id="mD" value="${day}"></div>
    <div class="field"><label>ブック</label><div class="seg" id="mB">${act.map(b => `<button data-v="${b.id}" class="${b.id === bid ? "on" : ""}">${esc(b.icon)} ${esc(b.title)}</button>`).join("")}</div></div>
    <div class="field"><label>時間</label><div class="seg" id="mM">${[15, 25, 30, 45, 60, 90].map(m => `<button data-v="${m}" class="${m === 30 ? "on" : ""}">${m}分</button>`).join("")}</div></div>
    <div class="btns"><button class="btn full" id="mS">記録する</button></div>`, (el, close) => {
    ["mB", "mM"].forEach(id => { const g = el.querySelector("#" + id); g.querySelectorAll("button").forEach(x => x.onclick = () => { g.querySelectorAll("button").forEach(y => y.classList.remove("on")); x.classList.add("on"); }); });
    el.querySelector("#mS").onclick = async () => {
      const row = { book_id: el.querySelector("#mB .on").dataset.v, minutes: +el.querySelector("#mM .on").dataset.v, kind: "manual", day: el.querySelector("#mD").value || ymd() };
      const { data, error } = await sb.from("sd_sessions").insert(row).select("*").single();
      if (error) return toast("記録できませんでした");
      sessions.push(data); close(); toast("記録しました"); render();
      setTimeout(() => askChapterFor(data), 300);
    };
  });
}

/* ================= カレンダー ================= */
VIEWS.calendar = () => {
  const today = ymd();
  if (!S.calMonth) S.calMonth = today.slice(0, 7);
  if (!S.calDay) S.calDay = today;
  const [y, m] = S.calMonth.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const startDay = addDays(ymd(first), -first.getDay());
  const filt = s => !S.calBook || s.book_id === S.calBook;
  const monthSessions = sessions.filter(s => s.day.startsWith(S.calMonth) && filt(s));
  const monthMin = monthSessions.reduce((n, s) => n + s.minutes, 0);
  const monthDays = new Set(monthSessions.map(s => s.day)).size;
  let wk = 0; for (let i = 0; i < 7; i++) wk += sessions.filter(s => s.day === addDays(today, -i) && filt(s)).reduce((n, s) => n + s.minutes, 0);
  let cells = "";
  for (let i = 0; i < 42; i++) {
    const d = addDays(startDay, i);
    if (i >= 35 && !d.startsWith(S.calMonth)) break;
    const byBook = {};
    for (const s of sessions) if (s.day === d && filt(s)) byBook[s.book_id] = (byBook[s.book_id] || 0) + s.minutes;
    cells += `<button class="d ${d.startsWith(S.calMonth) ? "" : "out"} ${d === today ? "today" : ""} ${d === S.calDay ? "sel" : ""}" data-d="${d}">
      <span class="n">${+d.slice(8)}</span>
      ${Object.entries(byBook).map(([bid, min]) => { const b = bookOf(bid); return `<span class="chipm" style="background:var(--${colorOf(b)}-bg);color:var(--${colorOf(b)})">${esc(b?.icon || "")}${min}分</span>`; }).join("")}
    </button>`;
  }
  const daySessions = sessions.filter(s => s.day === S.calDay && filt(s));
  app.innerHTML = `<div class="pgicon">📅</div><h1>カレンダー</h1>
    <div class="seg" id="cb" style="margin:8px 0"><button data-v="" class="${!S.calBook ? "on" : ""}">すべて</button>${books.map(b => `<button data-v="${b.id}" class="${S.calBook === b.id ? "on" : ""}"><span class="dot" style="background:var(--${colorOf(b)})"></span>${esc(b.title)}</button>`).join("")}</div>
    <div class="stats">
      <div class="stat"><div class="k">連続</div><div class="v">${streak()}<small>日</small></div></div>
      <div class="stat"><div class="k">この7日</div><div class="v">${(wk / 60).toFixed(1)}<small>時間</small></div></div>
      <div class="stat"><div class="k">${m}月</div><div class="v">${(monthMin / 60).toFixed(1)}<small>時間・${monthDays}日</small></div></div>
    </div>
    <div class="calhead"><button class="plain" id="prev">‹</button><b>${y}年${m}月</b><button class="plain" id="next">›</button></div>
    <div class="cal">${WD.map(w => `<div class="w">${w}</div>`).join("")}${cells}</div>
    <h2>${md_(S.calDay)}</h2>
    <div class="db">${daySessions.map(s => { const b = bookOf(s.book_id), c = chOf(s.chapter_id); return `<div class="r"><span class="dot" style="background:var(--${colorOf(b)})"></span><button class="t" data-sess="${s.id}" style="text-align:left">${esc(b?.title || "")}<div class="s">${c ? esc(c.title) : `<span style="color:var(--orange)">章を選ぶ ›</span>`}${s.kind === "pomodoro" ? "　🍅" : "　✎"}</div></button><span class="e">${hm(s.minutes)}<button class="plain" data-del="${s.id}">✕</button></span></div>`; }).join("") || `<div class="empty">この日の記録はありません。</div>`}</div>
    <button class="addrow" id="add">＋ この日に記録を追加</button>
    <h3>Notionのまとめ</h3>
    <div class="db">${dailies.filter(d => d.day === S.calDay && (!S.calBook || d.book_id === S.calBook)).map(d => { const b = bookOf(d.book_id); return `<a class="r" href="${esc(d.notion_url)}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none"><span>📝</span><span class="t">${esc(md_(d.day))} ${esc(b?.title || "")}<div class="s">Notionで開く</div></span><span class="e">›</span></a>`; }).join("") || `<div class="empty" style="padding:10px 4px">${S.calDay < today ? "この日のまとめはありません。" : "毎日0時すぎに、前の日の勉強が自動でNotionの「勉強ノート」にまとめられます。"}</div>`}</div>
    <div class="btns"><button class="btn ghost" id="toNotion">📝 ${S.calDay === today ? "今日" : md_(S.calDay)}のまとめを今すぐNotionに送る</button></div>`;
  $("toNotion").onclick = async () => {
    overlay(true, "Notionにまとめています…", "30秒〜1分ほどかかります");
    try {
      const r = await callFn({ action: "daily", day: S.calDay });
      const { data } = await sb.from("sd_daily").select("book_id,day,notion_url").gte("day", addDays(ymd(), -400));
      dailies = data || dailies;
      toast(r.saved.length ? `${r.saved.length}冊分をNotionに保存しました` : "この日は勉強の記録がありません", 3500);
      VIEWS.calendar();
    } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
  };
  $("prev").onclick = () => { const d = new Date(y, m - 2, 1); S.calMonth = ymd(d).slice(0, 7); VIEWS.calendar(); };
  $("next").onclick = () => { const d = new Date(y, m, 1); S.calMonth = ymd(d).slice(0, 7); VIEWS.calendar(); };
  app.querySelectorAll("[data-d]").forEach(x => x.onclick = () => { S.calDay = x.dataset.d; VIEWS.calendar(); });
  $("cb").querySelectorAll("button").forEach(x => x.onclick = () => { S.calBook = x.dataset.v; VIEWS.calendar(); });
  $("add").onclick = () => manualLog(S.calDay);
  app.querySelectorAll("[data-sess]").forEach(x => x.onclick = () => { const ss = sessions.find(z => z.id === x.dataset.sess); if (ss) askChapterFor(ss); });
  app.querySelectorAll("[data-del]").forEach(x => x.onclick = async () => {
    if (!confirm("この記録を削除しますか？")) return;
    const { error } = await sb.from("sd_sessions").delete().eq("id", x.dataset.del);
    if (error) return toast("削除できませんでした");
    sessions = sessions.filter(s => s.id !== x.dataset.del); VIEWS.calendar();
  });
};

/* ================= ログイン ================= */
let signUpMode = false;
VIEWS.auth = () => {
  app.innerHTML = `<section class="auth">
    <div class="pgicon">📚</div><h1>Lerno</h1>
    <p class="desc">資格試験の計画・記録・確認問題をひとつに。</p>
    <form id="authForm">
      <div class="field"><input class="inp" id="email" type="email" placeholder="メールアドレス" autocomplete="email" required></div>
      <div class="field"><input class="inp" id="password" type="password" placeholder="パスワード" autocomplete="current-password" required minlength="6"></div>
      <p class="msg2" id="authMsg"></p>
      <button class="btn full" id="authBtn">${signUpMode ? "新規登録" : "ログイン"}</button>
    </form>
    <button class="plain" id="authSwitch" style="margin-top:12px">${signUpMode ? "登録済みの方はログイン" : "はじめての方は新規登録"}</button>
  </section>`;
  $("authSwitch").onclick = () => { signUpMode = !signUpMode; VIEWS.auth(); };
  $("authForm").onsubmit = async e => {
    e.preventDefault();
    const email = $("email").value.trim(), password = $("password").value;
    $("authBtn").disabled = true; $("authMsg").textContent = "";
    try {
      if (signUpMode) {
        const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.href.split("#")[0] } });
        if (error) throw error;
        if (!data.session) $("authMsg").textContent = "確認メールを送りました。メール内のリンクを開いたあと、ここに戻ってログインしてください。";
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) {
      $("authMsg").textContent = err.message.includes("Invalid login") ? "メールアドレスかパスワードが違います。" : "エラー：" + err.message; window.Motion?.shake($("authMsg").closest("form")||$("authMsg").parentElement);
    } finally { $("authBtn").disabled = false; }
  };
};

sb.auth.onAuthStateChange(async (_ev, session) => {
  const u = session?.user || null;
  if (u?.id === user?.id && S.view !== "auth") return;
  user = u;
  if (user) { overlay(true, "読み込み中…"); await loadAll(); await loadPrefs(); overlay(false); T.state !== "idle" && bookOf(T.bookId) ? go("book", { bookId: T.bookId, tab: "plan" }) : go("shelf"); }
  else { books = chapters = sessions = qs = explains = dailies = []; go("auth"); }
});

/* ================= 読み上げ ================= */
const FN_L = "study-lesson";
let PREFS = { tts: "device", rate: 1.0, ai_voice: "Kore", device_voice: null };
// AIの声（Gemini）。2026-12 に OpenAI の声から入れ替え
const AI_VOICES = [["Kore", "Kore（しっかり・落ち着いた）"], ["Achird", "Achird（親しみやすい）"], ["Sulafat", "Sulafat（あたたかい）"], ["Vindemiatrix", "Vindemiatrix（やさしい）"], ["Achernar", "Achernar（やわらかい）"], ["Aoede", "Aoede（さわやか）"], ["Charon", "Charon（説明が上手）"], ["Sadaltager", "Sadaltager（物知り）"], ["Iapetus", "Iapetus（はっきり）"], ["Schedar", "Schedar（落ち着いた・一定）"], ["Gacrux", "Gacrux（大人っぽい）"], ["Puck", "Puck（明るい）"]];
async function loadPrefs() {
  const { data } = await sb.from("sd_prefs").select("*").maybeSingle();
  if (data) PREFS = { ...PREFS, ...data };
  if (!AI_VOICES.some(([k]) => k === PREFS.ai_voice)) PREFS.ai_voice = "Kore";  // 以前の OpenAI の声から移す
}
async function savePrefs(patch) {
  Object.assign(PREFS, patch);
  const { error } = await sb.from("sd_prefs").upsert({ tts: PREFS.tts, rate: PREFS.rate, ai_voice: PREFS.ai_voice, device_voice: PREFS.device_voice, updated_at: new Date().toISOString() });
  if (error) toast("保存できませんでした：" + error.message);
}
const jaVoices = () => (window.speechSynthesis?.getVoices() || []).filter(v => /^ja/i.test(v.lang));
if (window.speechSynthesis) window.speechSynthesis.onvoiceschanged = () => { if (S.view === "settings") VIEWS.settings(); };

const player = new Audio();
player.preload = "auto";
const ttsCache = new Map();
let speakToken = 0;
let speakingKey = null;
function speechStop() {
  speakToken++; speakingKey = null;
  try { window.speechSynthesis?.cancel(); } catch {}
  try { player.pause(); } catch {}
  document.querySelectorAll("[data-say].on").forEach(b => { b.classList.remove("on"); b.textContent = "▶︎ 読み上げ"; });
}
function chunks(text, max) {
  const parts = String(text).replace(/\s+/g, " ").split(/(?<=[。！？!?])/);
  const out = []; let cur = "";
  for (const p of parts) { if ((cur + p).length > max && cur) { out.push(cur); cur = ""; } cur += p; }
  if (cur.trim()) out.push(cur);
  return out;
}
async function ttsBlob(text) {
  const key = `${PREFS.ai_voice}|${PREFS.rate}|${text}`;
  if (ttsCache.has(key)) return ttsCache.get(key);
  const { data } = await sb.auth.getSession();
  const r = await fetch(`${CFG.url}/functions/v1/${FN_L}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token}`, apikey: CFG.key },
    body: JSON.stringify({ action: "tts", text, voice: PREFS.ai_voice, rate: PREFS.rate }),
  });
  if (!r.ok) { let m = "読み上げできませんでした"; try { m = (await r.json()).error || m; } catch {} throw new Error(m); }
  const url = URL.createObjectURL(await r.blob());
  ttsCache.set(key, url);
  return url;
}
// mode: 設定の読み上げ方法。onEnd は最後まで読み終えたとき
async function speak(text, key, onEnd) {
  speechStop();
  const my = ++speakToken; speakingKey = key;
  const mode = PREFS.tts;
  if (mode === "none" || !String(text || "").trim()) return;
  if (mode === "device") {
    if (!window.speechSynthesis) { toast("この端末は読み上げに対応していません"); return; }
    const voice = jaVoices().find(v => v.voiceURI === PREFS.device_voice) || jaVoices()[0];
    const list = chunks(text, 180);
    list.forEach((t, i) => {
      const u = new SpeechSynthesisUtterance(t);
      u.lang = "ja-JP"; if (voice) u.voice = voice; u.rate = PREFS.rate;
      if (i === list.length - 1) u.onend = () => { if (my === speakToken) { speakingKey = null; refreshSayButtons(); onEnd?.(); } };
      window.speechSynthesis.speak(u);
    });
    return;
  }
  // AIの声：iPhoneで再生できるよう、タップした瞬間に一度鳴らしておく
  try { player.src = "data:audio/mp3;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4LjI5LjEwMAAAAAAAAAAAAAAA//tQAAAAAAAAAAAAAAAAAAAAAAAASW5mbwAAAA8AAAACAAABhgC7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7//////////////////////////////////////////////////////////////////8AAAAATGF2YzU4LjU0AAAAAAAAAAAAAAAAJAAAAAAAAAAAAYYoRBqpAAAAAAD/+xDEAAPAAAGkAAAAIAAANIAAAARMQU1FMy4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV"; await player.play().catch(() => {}); } catch {}
  const list = chunks(text, 600);
  try {
    let next = ttsBlob(list[0]);
    for (let i = 0; i < list.length; i++) {
      const url = await next;
      if (my !== speakToken) return;
      if (i + 1 < list.length) next = ttsBlob(list[i + 1]);
      player.src = url;
      player.playbackRate = PREFS.rate; player.defaultPlaybackRate = PREFS.rate;
      await player.play();
      await new Promise(res => { player.onended = res; player.onpause = () => { if (my !== speakToken) res(); }; });
      if (my !== speakToken) return;
    }
    speakingKey = null; refreshSayButtons(); onEnd?.();
  } catch (e) { if (my === speakToken) { toast(e.message, 4000); speakingKey = null; refreshSayButtons(); } }
}
function refreshSayButtons() {
  document.querySelectorAll("[data-say]").forEach(b => { const on = b.dataset.say === speakingKey; b.classList.toggle("on", on); b.textContent = on ? "■ 止める" : "▶︎ 読み上げ"; });
}
function bindSay(getText) {
  app.querySelectorAll("[data-say]").forEach(b => b.onclick = () => {
    if (b.dataset.say === speakingKey) { speechStop(); return; }
    speak(getText(b.dataset.say), b.dataset.say);
    refreshSayButtons();
  });
}

/* ================= 設定 ================= */
VIEWS.settings = () => {
  const vs = jaVoices();
  app.innerHTML = `<div class="crumb"></div><div class="pgicon">⚙️</div><h1>設定</h1>
    <h2>授業の読み上げ</h2>
    <div class="field"><label>読み上げ方法</label><div class="seg" id="pT">
      ${[["device", "📱 iPhoneの声（無料）"], ["ai", "🤖 AIの声"], ["none", "🔇 読み上げない"]].map(([k, n]) => `<button data-v="${k}" class="${PREFS.tts === k ? "on" : ""}">${n}</button>`).join("")}</div></div>
    ${PREFS.tts === "ai" ? `<div class="callout yellow"><span class="ci">💴</span><div>AIの声は1分あたり約2.4円かかります（毎日20分で月1,500円ほど）。同じ文をもう一度聞くときは、アプリを開いている間はお金がかかりません。</div></div>` : ""}
    <div class="field"><label>速さ</label><div class="seg" id="pR">${[0.8, 1.0, 1.2, 1.5].map(r => `<button data-v="${r}" class="${Number(PREFS.rate) === r ? "on" : ""}">${r === 1 ? "ふつう" : r + "倍"}</button>`).join("")}</div></div>
    ${PREFS.tts === "device" ? `<div class="field"><label>iPhoneの声の種類</label><select class="inp" id="pDV">${vs.length ? vs.map(v => `<option value="${esc(v.voiceURI)}" ${v.voiceURI === PREFS.device_voice ? "selected" : ""}>${esc(v.name)}</option>`).join("") : `<option value="">標準の声</option>`}</select>
      <p class="small">声を増やすには、iPhoneの「設定」→「アクセシビリティ」→「読み上げコンテンツ」→「声」→「日本語」から、追加の声（高音質）をダウンロードできます。</p></div>` : ""}
    ${PREFS.tts === "ai" ? `<div class="field"><label>AIの声の種類</label><select class="inp" id="pAV">${AI_VOICES.map(([k, n]) => `<option value="${k}" ${PREFS.ai_voice === k ? "selected" : ""}>${n}</option>`).join("")}</select></div>` : ""}
    ${PREFS.tts !== "none" ? `<div class="btns"><button class="btn ghost" data-say="test">▶︎ 読み上げ</button></div>` : ""}
    <h2>ポモドーロの通知</h2>
    <p class="small" style="margin-top:0">集中や休憩が終わったら、画面を閉じていてもiPhoneに通知が届きます。ホーム画面に追加したアプリから開いたときに使えます。</p>
    <div class="btns">${pushOn() ? `<button class="btn ghost" id="pushTest">🔔 テスト通知を送る</button>` : `<button class="btn" id="pushOn">🔔 通知をオンにする</button>`}</div>
    <h2>アカウント</h2>
    <div class="btns"><button class="btn ghost" id="logout">ログアウト</button></div>`;
  const seg = (id, f) => $(id).querySelectorAll("button").forEach(x => x.onclick = async () => { speechStop(); await savePrefs(f(x.dataset.v)); VIEWS.settings(); });
  seg("pT", v => ({ tts: v }));
  seg("pR", v => ({ rate: Number(v) }));
  $("pDV") && ($("pDV").onchange = e => savePrefs({ device_voice: e.target.value || null }));
  $("pAV") && ($("pAV").onchange = e => { speechStop(); savePrefs({ ai_voice: e.target.value }); });
  bindSay(() => "こんにちは。今日は、平均と分散について学びましょう。データのばらつきを、ひとつの数字で表す方法です。");
  $("logout").onclick = async () => { if (confirm("ログアウトしますか？")) await sb.auth.signOut(); };
  $("pushOn") && ($("pushOn").onclick = async () => { if (await enablePush()) VIEWS.settings(); });
  $("pushTest") && ($("pushTest").onclick = async () => {
    await enablePush();
    const { data, error } = await sb.functions.invoke("study-push", { body: { test: true } });
    toast(error ? "送れませんでした" : data?.sent ? "テスト通知を送りました" : "通知先が見つかりません。もう一度オンにしてください", 4000);
  });
};

/* ================= PDFの取り込み ================= */
let pdfJob = null; // { bookId, total, done:Set, running, stop, name, error }
async function loadPdfJs() {
  if (window.pdfjsLib) return window.pdfjsLib;
  const lib = await import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs");
  lib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
  window.pdfjsLib = lib;
  return lib;
}
async function pageDoneSet(bookId) {
  const done = new Set();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("sd_pages").select("page_no").eq("book_id", bookId).range(from, from + 999);
    if (error || !data?.length) break;
    data.forEach(r => done.add(r.page_no));
    if (data.length < 1000) break;
  }
  return done;
}
VIEWS.pdf = async () => {
  const b = bookOf(S.bookId);
  if (!b) return go("shelf");
  const items = [["📚 教科書", () => go("shelf")], [`${b.icon} ${b.title}`, () => go("book", { tab: "plan" })]];
  const job = pdfJob && pdfJob.bookId === b.id ? pdfJob : null;
  const pj = photoJob && photoJob.bookId === b.id ? photoJob : null;
  const done = await pageDoneSet(b.id);
  const server = await serverPages(b);
  const total = Math.max(job?.total || b.pdf_pages || 0, done.size ? Math.max(...done) : 0);
  const waiting = [...server].filter(n => !done.has(n)).length;
  const pct = total ? Math.round(done.size / total * 100) : 0;
  const linked = chaptersOf(b.id).filter(c => c.page_from).length;
  const busy = job?.running || pj?.running;
  if (S.view !== "pdf") return;
  app.innerHTML = `${crumb(items)}<div class="pgicon">📖</div><h1>教科書の取り込み</h1>
    <p class="desc">教科書のPDF、またはページを撮った写真を、AIが1ページずつ読み取ります。章ごとに分けて「授業」を受けられるようになります。PDFや写真そのものは保存しません。</p>
    ${total ? `<div class="props">
      <div class="prop"><span class="k">📄 取り込み元</span><span class="v">${esc(job?.name || b.pdf_name || "")}</span></div>
      <div class="prop"><span class="k">📈 読み取り</span><span class="v">${done.size} / ${total}ページ（${pct}%）<div class="bar"><i style="width:${pct}%"></i></div></span></div>
      <div class="prop"><span class="k">📚 授業できる章</span><span class="v">${linked}章</span></div>
    </div>` : ""}
    ${job?.running ? `<div class="callout blue"><span class="ci">📤</span><div><b>ページの画像を送っています</b>（${job.status || ""}）<br>送り終わるまで（数分）この画面を開いたままにしてください。途中で閉じても、同じPDFを選べば送れていないページから再開できます。</div></div>
      <div class="btns"><button class="btn ghost" id="stop">一時停止</button></div>` : ""}
    ${pj && (pj.running || pj.queue.length) ? `<div class="callout blue"><span class="ci">📤</span><div><b>写真を送っています</b>（残り${pj.queue.length + pj.inflight}枚）<br>送っている間も、続けて撮れます。送り終わるまで画面は開いたままにしてください。</div></div>` : ""}
    ${!busy && waiting ? `<div class="callout green"><span class="ci">🌙</span><div><b>サーバーで読み取り中です（${waiting}ページ）</b><br>スマホは閉じて大丈夫です。早ければ数分、混んでいると数時間かかります。全部終わると、章とページの対応づけまで自動で行います。</div></div>
      <div class="btns"><button class="btn ghost" id="reload">🔄 状況を更新</button></div>` : ""}
    ${!busy && !waiting && total && done.size < total ? `<div class="callout yellow"><span class="ci">⚠️</span><div>${total - done.size}ページがまだ読み取れていません。PDFなら同じPDFを選ぶと、足りないページだけ送り直します。</div></div>` : ""}
    ${job?.error || pj?.error ? `<div class="callout red"><span class="ci">⚠️</span><div>${esc(job?.error || pj?.error)}</div></div>` : ""}
    <h2>📷 写真で取り込む</h2>
    <p class="small" style="margin-top:0">教科書を開いて、1ページずつ順番に撮ってください。撮った順にページ番号が付き、いまの${total ? `${total}ページ目のあと（${total + 1}ページ目から）` : "1ページ目から"}に追加されます。見開きなら2ページまとめて1枚でも大丈夫です。</p>
    <div class="btns"><button class="btn" id="pCam" ${job?.running ? "disabled" : ""}>📷 ページを撮る</button><button class="btn ghost" id="pLib" ${job?.running ? "disabled" : ""}>🖼 写真から選ぶ</button></div>
    <h2>📄 PDFで取り込む</h2>
    ${job?.running ? "" : `<div class="btns"><button class="btn ghost" id="pick" ${pj?.running ? "disabled" : ""}>${total && done.size + waiting < total && !/写真/.test(b.pdf_name || "") ? "📄 同じPDFを選んで続きから送る" : "📄 PDFを選ぶ"}</button></div>`}
    ${total && !busy && !waiting && done.size ? `<h2>🧩 仕上げ</h2><p class="small" style="margin-top:0">読み取りが全部終わると自動で行いますが、章の分け方がおかしいときや撮り足したあとは、ここから作り直せます。</p><div class="btns"><button class="btn dark" id="struct">🧩 章とページの対応を作る</button></div>` : ""}
    <div class="callout"><span class="ci">💴</span><div>読み取りは1ページ約1円です（200ページで約180円、最初の1回だけ）。スマホから送るのは数分で、読み取りはサーバーでまとめて行います。</div></div>
    <input type="file" id="pdfFile" accept="application/pdf" class="hidden">`;
  bindCrumb(items);
  $("stop") && ($("stop").onclick = () => { job.stop = true; job.status = "止めています…"; VIEWS.pdf(); });
  $("struct") && ($("struct").onclick = () => runStructure(b));
  $("reload") && ($("reload").onclick = async () => { await loadAll(); VIEWS.pdf(); });
  $("pick") && ($("pick").onclick = () => $("pdfFile").click());
  $("pdfFile").onchange = e => { const f = e.target.files[0]; e.target.value = ""; if (f) runPdf(b, f); };
  $("pCam").onclick = () => addPhotoPages(b, true, total);
  $("pLib").onclick = () => addPhotoPages(b, false, total);
};

/* 写真で1ページずつ取り込む（撮った順に、いまの最後のページの次から番号を付ける） */
let photoJob = null; // { bookId, queue:[{no,b64}], inflight, running, next, error }
async function addPhotoPages(b, camera, total) {
  const pics = await pickPhotos(camera, 30);
  if (!pics.length) return;
  if (!photoJob || photoJob.bookId !== b.id) photoJob = { bookId: b.id, queue: [], inflight: 0, running: false, next: total + 1, error: null };
  const pj = photoJob;
  pj.next = Math.max(pj.next, total + 1);
  for (const p of pics) { pj.queue.push({ no: pj.next++, blob: p.blob }); URL.revokeObjectURL(p.url); }
  pj.error = null;
  const maxNo = pj.next - 1;
  if (!b.pdf_pages || maxNo > b.pdf_pages) {
    b.pdf_pages = maxNo; b.pdf_name = b.pdf_name && !/^写真/.test(b.pdf_name) ? b.pdf_name + "＋写真" : "写真で取り込み";
    await sb.from("sd_books").update({ pdf_pages: b.pdf_pages, pdf_name: b.pdf_name }).eq("id", b.id);
  }
  toast(`${pics.length}枚を読み取りに回しました`);
  if (!pj.running) runPhotoQueue(b);
  else if (S.view === "pdf") VIEWS.pdf();
}
async function runPhotoQueue(b) {
  const pj = photoJob;
  pj.running = true;
  let lock = null;
  try { lock = await navigator.wakeLock?.request("screen"); } catch {}
  const refresh = () => { if (S.view === "pdf") VIEWS.pdf(); };
  refresh();
  let fails = 0;
  const worker = async () => {
    while (pj.queue.length && fails < 4) {
      const batch = pj.queue.splice(0, 2);
      pj.inflight += batch.length;
      try {
        for (const it of batch) await uploadPage(b, it.no, it.blob);
      } catch (e) {
        fails++; console.error(e);
        pj.queue.unshift(...batch);
        if (fails >= 4) pj.error = "読み取りに何度か失敗しました：" + e.message + "　もう一度撮るか、時間をおいてください。";
      } finally { pj.inflight -= batch.length; refresh(); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  try { lock?.release(); } catch {}
  pj.running = false;
  if (pj.error) pj.queue = [];
  await kickOcr(b);
  refresh();
  if (!pj.error) toast("写真を送り終わりました。読み取りはサーバーで進むので、スマホを閉じて大丈夫です", 4500);
}
async function uploadPage(b, n, blob) {
  const path = `${user.id}/${b.id}/${n}.jpg`;
  for (let i = 0; i < 3; i++) {
    const { error } = await sb.storage.from("study-pages").upload(path, blob, { upsert: true, contentType: "image/jpeg" });
    if (!error) return;
    if (i === 2) throw new Error(error.message);
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
}
async function kickOcr(b) {
  try { await sb.functions.invoke(FN_L, { body: { action: "ocr_kick", book_id: b.id } }); } catch (e) { console.error(e); }
}
async function runPdf(b, file) {
  let doc;
  try {
    overlay(true, "PDFを開いています…");
    const lib = await loadPdfJs();
    doc = await lib.getDocument({ data: await file.arrayBuffer() }).promise;
  } catch (e) { overlay(false); toast("PDFを開けませんでした：" + e.message, 5000); return; }
  overlay(false);
  const total = doc.numPages;
  if (total > 600) { toast("600ページまでのPDFにしてください", 4000); return; }
  if (b.pdf_pages && b.pdf_pages !== total && !confirm(`前に取り込んだ教科書（${b.pdf_pages}ページ）とページ数が違います。いまのページを消して、このPDFで最初から取り込み直しますか？`)) return;
  if (b.pdf_pages && b.pdf_pages !== total) await sb.from("sd_pages").delete().eq("book_id", b.id);
  await sb.from("sd_books").update({ pdf_pages: total, pdf_name: file.name.slice(0, 200) }).eq("id", b.id);
  b.pdf_pages = total; b.pdf_name = file.name;
  const done = await pageDoneSet(b.id);
  const inServer = await serverPages(b);
  const job = pdfJob = { bookId: b.id, total, done, running: true, stop: false, name: file.name, status: "準備中", error: null, sent: 0, toSend: 0 };
  let lock = null;
  try { lock = await navigator.wakeLock?.request("screen"); } catch {}
  const refresh = () => { if (S.view === "pdf") VIEWS.pdf(); };
  const todo = []; for (let i = 1; i <= total; i++) if (!done.has(i) && !inServer.has(i)) todo.push(i);
  job.toSend = todo.length;
  refresh();
  const render = async n => {
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const scale = Math.min(2.2, 1600 / Math.max(v1.width, v1.height));
    const vp = page.getViewport({ scale });
    const c = document.createElement("canvas"); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.8));
    page.cleanup(); c.width = c.height = 0;
    return blob;
  };
  let idx = 0, fails = 0, lastKick = 0;
  const worker = async () => {
    while (!job.stop && idx < todo.length) {
      const n = todo[idx++];
      try {
        await uploadPage(b, n, await render(n));
        job.sent++;
        job.status = `${job.sent} / ${job.toSend}ページを送信`;
        // 30ページ送るごとに、先にAIへ回しておく
        if (job.sent - lastKick >= 30) { lastKick = job.sent; kickOcr(b); }
        refresh();
      } catch (e) {
        fails++; console.error(e);
        if (fails >= 4) { job.stop = true; job.error = "送信に何度か失敗しました：" + e.message + "　もう一度同じPDFを選ぶと、送れていないページから再開します。"; }
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  try { lock?.release(); } catch {}
  job.running = false;
  if (job.sent) await kickOcr(b);
  if (!job.stop && !job.error) { job.finished = true; toast("送り終わりました。もうスマホを閉じて大丈夫です", 4500); }
  refresh();
}
// サーバーで読み取り待ち・読み取り中のページ
async function serverPages(b) {
  const set = new Set();
  const { data: jobs } = await sb.from("sd_ocr_jobs").select("pages").eq("book_id", b.id).eq("status", "submitted");
  (jobs || []).forEach(j => (j.pages || []).forEach(n => set.add(n)));
  const { data: files } = await sb.storage.from("study-pages").list(`${user.id}/${b.id}`, { limit: 1000 });
  (files || []).forEach(f => { const n = parseInt(f.name, 10); if (n > 0) set.add(n); });
  return set;
}
async function runStructure(b) {
  overlay(true, "章とページの対応を作っています…", "1分ほどかかります");
  try {
    const { data, error } = await sb.functions.invoke(FN_L, { body: { action: "structure", book_id: b.id } });
    if (error || data?.error) { let m = data?.error || error.message; try { m = (await error.context.json()).error || m; } catch {} throw new Error(m); }
    await loadAll();
    toast(`授業の準備ができました（${data.updated}章を対応づけ・${data.added}章を追加）`, 4000);
    go("book", { bookId: b.id, tab: "plan" });
  } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
}

/* ================= 授業 ================= */
let LS = null; // 表示中の授業 { ...row, picked:{}, view }
async function openLesson(chapterId, regenerate = false) {
  overlay(true, regenerate ? "授業を作り直しています…" : "授業を準備しています…", "初めての章は1〜2分かかります");
  try {
    const { data, error } = await sb.functions.invoke(FN_L, { body: { action: "lesson", chapter_id: chapterId, regenerate } });
    if (error || data?.error) { let m = data?.error || error.message; try { m = (await error.context.json()).error || m; } catch {} throw new Error(m); }
    LS = { ...data, picked: {} };
    LS.view = Math.min(LS.current || 0, LS.units.length - 1);
    go("lesson", { chapterId });
  } catch (e) { toast(e.message, 5000); } finally { overlay(false); }
}
async function saveLessonProgress() {
  const current = Math.max(LS.current || 0, LS.view);
  const done = LS.done || LS.finished === true;
  LS.current = current;
  await sb.from("sd_lessons").update({ current, done, updated_at: new Date().toISOString() }).eq("id", LS.id);
}
VIEWS.lesson = () => {
  if (!LS) return go("shelf");
  const c = chOf(LS.chapter_id), b = bookOf(LS.book_id);
  const items = [["📚 教科書", () => go("shelf")], [`${b?.icon || ""} ${b?.title || ""}`, () => go("book", { tab: "plan" })], [c?.title || "章", () => go("chapter", { chapterId: LS.chapter_id })]];
  const n = LS.units.length;
  if (LS.view >= n) {
    app.innerHTML = `${crumb(items)}<div class="pgicon">🎉</div><h1>授業おわり</h1>
      <p class="desc">「${esc(c?.title || "")}」の授業をすべて受けました。おつかれさまでした。</p>
      <div class="menu">
        ${c && c.status !== "done" ? `<button id="eDone"><span class="i">✅</span>この章を完了にする</button>` : ""}
        <button id="eQuiz"><span class="i">✏️</span>確認問題で力だめし</button>
        <button id="eBack"><span class="i">↩︎</span>最初の単元から見直す</button>
        <button id="eRe"><span class="i">🔄</span>授業を作り直す（説明を変えてほしいとき）</button>
      </div>`;
    bindCrumb(items);
    $("eDone") && ($("eDone").onclick = async () => { await setStatus(c, "done"); toast("完了にしました 🎉"); go("chapter", { chapterId: c.id }); });
    $("eQuiz").onclick = async () => { if (!qs.some(x => x.chapter_id === c.id)) await makeQuiz(c, 5); if (qs.some(x => x.chapter_id === c.id)) startQuiz({ chapterId: c.id }); };
    $("eBack").onclick = () => { LS.view = 0; VIEWS.lesson(); window.scrollTo(0, 0); };
    $("eRe").onclick = () => { if (confirm("授業を作り直しますか？（進み具合と質問の記録はリセットされます）")) openLesson(LS.chapter_id, true); };
    return;
  }
  const u = LS.units[LS.view];
  const picked = LS.picked[LS.view];
  const chat = (LS.chat || []).map((m, i) => ({ ...m, i })).filter(m => m.unit === LS.view);
  app.innerHTML = `${crumb(items)}
    <div class="qmeta" style="margin-top:14px"><span>🎓 授業　${LS.view + 1} / ${n}</span><span>${esc(c?.title || "")}</span></div>
    <div class="progress">${LS.units.map((_, i) => `<i class="${i < LS.view ? "ok" : i === LS.view ? "cur" : ""}"></i>`).join("")}</div>
    <h1 style="font-size:24px;margin-top:14px">${esc(u.title)}</h1>
    ${PREFS.tts !== "none" ? `<div class="btns"><button class="btn ghost" data-say="u${LS.view}">▶︎ 読み上げ</button></div>` : ""}
    <div class="md">${md(u.text)}</div>
    ${u.check ? `<div class="qcard">
      <div class="qmeta"><span>✅ ここまでの確認</span></div>
      <div class="qtext md">${md(u.check.question)}</div>
      <div class="choices">${u.check.choices.map((ch, i) => `<button class="choice ${picked !== undefined ? (i === u.check.answer ? "ok" : i === picked ? "ng" : "") : ""}" data-i="${i}" ${picked !== undefined ? "disabled" : ""}><span class="n">${i + 1}</span><span class="md">${mdInline(ch)}</span></button>`).join("")}</div>
      ${picked !== undefined ? `<div class="callout ${picked === u.check.answer ? "green" : "red"}" style="margin-bottom:0"><span class="ci">${picked === u.check.answer ? "⭕" : "❌"}</span><div><b>${picked === u.check.answer ? "正解！" : `正解は ${u.check.answer + 1}`}</b><div class="md" style="margin-top:6px">${md(u.check.explanation)}</div></div></div>` : ""}
    </div>` : ""}
    ${chat.length ? `<h3>💬 質問</h3><div class="msgs">${chat.map(m => m.role === "user" ? `<div class="mu-q">${esc(m.text)}</div>` : `<div class="mu-a"><div class="md">${md(m.text)}</div>${PREFS.tts !== "none" && m.speech ? `<button class="plain" data-say="c${m.i}">▶︎ 読み上げ</button>` : ""}</div>`).join("")}</div>` : ""}
    <div class="askbar"><textarea class="inp" id="lq" placeholder="先生に質問する（例：なんで2乗するの？／もう少し例を出して）"></textarea><button class="btn" id="ls">送る</button></div>
    <div class="btns" style="margin-top:18px">
      <button class="btn ghost" id="prev" ${LS.view ? "" : "disabled"}>‹ 前へ</button>
      <button class="btn dark" id="next">${LS.view + 1 < n ? "次の単元へ ›" : "授業をおわる ›"}</button>
    </div>`;
  bindCrumb(items);
  bindSay(k => k[0] === "u" ? (LS.units[+k.slice(1)].speech || LS.units[+k.slice(1)].text) : (LS.chat[+k.slice(1)].speech || LS.chat[+k.slice(1)].text));
  app.querySelectorAll(".choice").forEach(x => x.onclick = () => {
    LS.picked[LS.view] = +x.dataset.i;
    if (navigator.vibrate) navigator.vibrate(+x.dataset.i === u.check.answer ? 30 : [40, 60, 40]);
    VIEWS.lesson();
  });
  $("prev").onclick = () => { speechStop(); LS.view--; VIEWS.lesson(); window.scrollTo(0, 0); };
  $("next").onclick = async () => {
    speechStop();
    LS.view++;
    if (LS.view >= n) LS.done = true;
    VIEWS.lesson(); window.scrollTo(0, 0);
    await saveLessonProgress();
  };
  $("ls").onclick = async () => {
    const q = $("lq").value.trim(); if (!q) return;
    $("ls").disabled = true;
    LS.chat = [...(LS.chat || []), { unit: LS.view, role: "user", text: q }, { unit: LS.view, role: "ai", text: "考えています…" }];
    VIEWS.lesson(); window.scrollTo(0, document.body.scrollHeight);
    try {
      const { data, error } = await sb.functions.invoke(FN_L, { body: { action: "lesson_ask", lesson_id: LS.id, unit: LS.view, q } });
      if (error || data?.error) { let m = data?.error || error.message; try { m = (await error.context.json()).error || m; } catch {} throw new Error(m); }
      LS.chat = data.chat;
      VIEWS.lesson(); window.scrollTo(0, document.body.scrollHeight);
      const last = LS.chat[LS.chat.length - 1];
      if (PREFS.tts !== "none" && last?.speech) { speak(last.speech, `c${LS.chat.length - 1}`); refreshSayButtons(); }
    } catch (e) { LS.chat = LS.chat.slice(0, -2); $("lq") && ($("lq").value = q); VIEWS.lesson(); toast(e.message, 5000); }
  };
};
