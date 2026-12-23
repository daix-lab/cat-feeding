/* ごはん記録。記録は「できごと」の並び(store.js が保存・共有する)。
   在庫・コストなどは、できごとを時刻順にたどって毎回計算し直す。量は「12分の1袋」の整数で持つ。
   できごとの種類 k: f=ごはん{u} b=買った{u,p} r=在庫を数え直した{u} s=在庫の中身をそのまま置く{lots} w=ご褒美の日{day,on}
   tc=おやつの在庫の数え直し{f,ub(未開封の袋数),fr(開けている袋の残り0〜1)} to=おやつの袋を開けた{f}(開けた日から次の袋を開けた日までにあげた数で、1袋が何回分かを逆算する。2026-12-05)
   (フード追加)fd=フードの登録{fid,name,type,...}(同じ fid は新しいものが勝つ・del で削除) d=ドライ・ウェットを食べた{f,g,m(w=計量 e=目分量)}
   db=ドライを買った{f,g,p,shop}(t は購入日時を入れられる)(パテの買った b にも shop) dr=ドライの在庫を数え直した{f,g} tr=おやつ{f,n} tb=おやつを買った{f,n,p,shop,bg(1袋のg),q(1袋に入っている本数など)}(在庫は数えない)
   (愛猫タブ)cp=猫の基本情報{name,birth,sex,neut,goal,hospital,hospitalTel}(新しいものを重ねて使う) wt=体重{rows:[{a:抱っこ,b:人だけ}..],w}(配列の中に配列は Firestore に入れられないので、1回ぶんは {a,b} の形で持つ) bc=体型の評価{s,who(dr=獣医さん・us=私たち。無い記録は私たち)}
   (病院・予防)pv=予防・健診の項目{pid,name,last,every}(同じ pid は新しいものが勝つ・del で削除) vt=通院{hospital,what,memo,cost}
   cp には持病・薬・アレルギー・気になる原材料のメモ{disease,meds,allergy,watch}も入る
   fd には数え方 unit("個"のとき)、短い名前 short(今日の記録の名前の欄用)、おやつ1回の呼び方 use(回以外のとき:本・個・枚)、購入日 bought("YYYY-MM-DD")、成分の数字(100gあたり%)np=たんぱく質 nf=脂肪 nca=カルシウム nph=リン nna=ナトリウム nmg=マグネシウム ntau=タウリン も入る
   どの記録にも by(記録した人の呼び名・設定で入れたときだけ)が入ることがある(2026-11-29) */
import { createStore } from "./store.js";

const U = 12;
const V1KEY = "catFeeding.v1";          // 前の版(このスマホだけ)の記録
const MIGRATED = "catFeeding.v1moved";  // 前の版の記録を移したしるし
const DEFAULT_SETTINGS = { limit: 2, rewardLimit: 3, alertDays: 7, cutoff: 4, price: 80, dryAlertDays: 7, avgDays: 7, scaleStep: 0.1, coef: 1.2, kcalVet: 0, prevAlertDays: 14, meals: 4, usualG: 50, lastBackup: 0 }; // price は仮の値。lastBackup=最後にバックアップを書き出した時刻(2人で共有)
const MEKEY = "catFeeding.me";          // このスマホで記録する人の呼び名(スマホごと)
const BACKUP_DAYS = 30;                 // バックアップの声かけを出す日数
const APPETITE_RATIO = 0.7;             // 食欲の知らせ:いつもの何割より少ないと知らせるか(目安・仮)
function myName() { try { return (localStorage.getItem(MEKEY) || "").trim(); } catch (e) { return ""; } }

let events = [];
let offlineSince = null, lastSyncAt = null; // 保存先の最新の記録を、まだ受け取れていない時刻/最後に最新だと確かめた時刻
const SYNC_WAIT_MS = 10000;
let serverEvents = []; // 最後に保存先(または端末)から受け取った記録
let rawSettingsCache = null;
let state = derive([], null);
let store = null;
let status = { state: "loading" };

function normSettings(o) {
  const s = Object.assign({}, DEFAULT_SETTINGS, o || {});
  for (const k of Object.keys(DEFAULT_SETTINGS)) { s[k] = Number(s[k]); if (!isFinite(s[k])) s[k] = DEFAULT_SETTINGS[k]; }
  return s;
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// 以前からある在庫(front)は、購入日(t)ではなく「足した時刻」に在庫へ入れる。購入日が昔でも、そのあとの「在庫を数え直す」で消えないように(2026-11-29)
// 足した時刻は at。前の版で足したものは at が無いので、記録の番号(id の先頭8文字=作った時刻)から読む
function addedAt(e) {
  if (isFinite(e.at)) return e.at;
  const ms = parseInt(String(e.id || "").slice(0, 8), 36);
  return ms > 1.6e12 && ms < Date.now() + 864e5 ? Math.max(ms, e.t) : e.t;
}
const orderT = e => e.k === "b" && e.front ? addedAt(e) : e.t;

/* ---------- できごとから今の状態を計算 ---------- */
function derive(list, rawSettings) {
  const settings = normSettings(rawSettings);
  const ev = list.filter(e => e && isFinite(e.t)).slice()
    .sort((a, b) => orderT(a) - orderT(b) || String(a.id).localeCompare(String(b.id)));
  let stock = 0, stockSet = false, lots = [];
  const logs = [], rewardDays = {};
  const foodDefs = { pate: { fid: "pate", name: "カルカン やわらかパテ", type: "pate" } }, foodOrder = ["pate"];
  const dryFeeds = [], treats = [], ds = {};
  const cat = {}, weights = [], bcs = [];
  const prevDefs = {}, prevOrder = [];
  [{ pid: "vac", name: "ワクチン" }, { pid: "flea", name: "ノミ・ダニ予防" }, { pid: "check", name: "健康診断" }].forEach(p => { prevDefs[p.pid] = p; prevOrder.push(p.pid); });
  // 先に買った袋から使う。使った分の円を返す(足りない分は「前回の購入価格」で計算)
  const take = u => {
    let need = u, cost = 0;
    while (need > 0 && lots.length) {
      const lot = lots[0], t = Math.min(need, lot.u);
      cost += t / U * lot.p; lot.u -= t; need -= t;
      if (!lot.u) lots.shift();
    }
    return { used: u - need, cost: cost + need / U * settings.price };
  };
  for (const e of ev) {
    if (e.k === "f" && e.u > 0) {
      const r = take(e.u); stock -= r.used;
      logs.push({ id: e.id, t: e.t, u: e.u, c: isFinite(e.c) ? e.c : r.cost, raw: e });
    } else if (e.k === "b" && e.u > 0) {
      const lot = { u: e.u, p: Number(e.p) || settings.price, s: e.shop || "" };
      if (e.front) lots.unshift(lot); else lots.push(lot); // front=以前からある在庫(先に使う)
      stock += e.u; stockSet = true;
    } else if (e.k === "r" && e.u >= 0) {
      const diff = e.u - stock;
      if (diff < 0) take(-diff); else if (diff > 0) lots.push({ u: diff, p: settings.price, s: "", r: true }); // r=数え直しで増えた分(買った記録が無いので購入先は無い)
      stock = e.u; stockSet = true;
    } else if (e.k === "s" && Array.isArray(e.lots)) {
      lots = e.lots.filter(x => x && x.u > 0).map(x => ({ u: Math.round(x.u), p: Number(x.p) || settings.price, s: x.s || "" }));
      stock = lots.reduce((a, x) => a + x.u, 0); stockSet = e.set !== false;
    } else if (e.k === "w" && e.day) {
      if (e.on) rewardDays[e.day] = true; else delete rewardDays[e.day];
    } else if (e.k === "fd" && e.fid) {
      if (!foodDefs[e.fid]) foodOrder.push(e.fid);
      foodDefs[e.fid] = e;
    } else if (e.k === "d" && e.f && e.g > 0) {
      dryFeeds.push({ id: e.id, t: e.t, f: e.f, g: Number(e.g), m: e.m === "e" ? "e" : "w", raw: e });
      const s = ds[e.f] = ds[e.f] || { g: 0, set: false }; s.g -= Number(e.g);
    } else if (e.k === "db" && e.f && e.g > 0) {
      const s = ds[e.f] = ds[e.f] || { g: 0, set: false }; s.g += Number(e.g); s.set = true;
    } else if (e.k === "dr" && e.f && e.g >= 0) {
      const s = ds[e.f] = ds[e.f] || { g: 0, set: false }; s.g = Number(e.g); s.set = true;
    } else if (e.k === "pv" && e.pid) {
      if (!prevDefs[e.pid]) prevOrder.push(e.pid);
      prevDefs[e.pid] = e;
    } else if (e.k === "cp") {
      Object.keys(e).forEach(k => { if (!["id", "k", "t"].includes(k)) cat[k] = e[k]; });
    } else if (e.k === "wt" && isFinite(e.w) && e.w > 0) {
      weights.push({ id: e.id, t: e.t, w: Number(e.w), raw: e });
    } else if (e.k === "bc" && e.s >= 1 && e.s <= 9) {
      bcs.push({ id: e.id, t: e.t, s: Number(e.s), who: e.who === "dr" ? "dr" : "us", raw: e }); // who=だれの評価か(dr=獣医さん・us=私たち。無い記録は私たち)
    } else if (e.k === "tr" && e.f) {
      treats.push({ id: e.id, t: e.t, f: e.f, n: Number(e.n) > 0 ? Number(e.n) : 1, raw: e });
    }
  }
  const foodMap = {}, foods = [];
  const num = x => (x === null || x === undefined || x === "" || !isFinite(Number(x)) || Number(x) <= 0) ? null : Number(x);
  for (const id of foodOrder) {
    const d = foodDefs[id];
    if (d.del) continue;
    const f = { fid: id, name: d.name || "(名前なし)", type: d.type, gPerBag: num(d.gPerBag), kcalBag: num(d.kcalBag) || (num(d.kcal100) && num(d.gPerBag) ? num(d.kcal100) * num(d.gPerBag) / 100 : null), kcalUse: num(d.kcalUse),
      price: num(d.price), unit: d.unit === "個" ? "個" : "袋", shop: d.shop || "", maker: d.maker || "", short: d.short || "", gUse: num(d.gUse), use: ["回", "本", "個", "枚"].includes(d.use) ? d.use : "回", bought: /^\d{4}-\d{2}-\d{2}$/.test(d.bought || "") ? d.bought : "", preset: d.preset || "", usual: num(d.usual), ingredients: d.ingredients || "", analysis: d.analysis || "" };
    f.n = {};
    ["np", "nf", "nca", "nph", "nna", "nmg", "ntau"].forEach(k => { const x = num(d[k]); if (x !== null) f.n[k] = x; });
    foodMap[id] = f; foods.push(f);
  }
  return { settings, logs, stock, stockSet, lots, rewardDays, foods, foodMap, dryFeeds, treats, ds, cat, weights, bcs,
    prevs: prevOrder.filter(id => !prevDefs[id].del).map(id => ({ pid: id, name: prevDefs[id].name || "(名前なし)", last: prevDefs[id].last || "", every: Number(prevDefs[id].every) || 0 })) };
}
function refresh() { state = derive(events, rawSettingsCache); render(); }

/* ---------- 表示用の計算 ---------- */
const $ = id => document.getElementById(id);
const gcd = (a, b) => b ? gcd(b, a % b) : a;

// 12分の1袋 → 「1と2/3」(袋は付けない)
function fmtNum(u) {
  u = Math.round(u);
  const neg = u < 0; if (neg) u = -u;
  const w = Math.floor(u / U), r = u % U;
  let s;
  if (r === 0) s = String(w);
  else {
    const g = gcd(r, U), f = (r / g) + "/" + (U / g);
    s = w === 0 ? f : w + "と" + f;
  }
  return (neg ? "-" : "") + s;
}
const fmtBag = u => fmtNum(u) + "袋";
const toUnits = bags => Math.round(bags * U);
const limitUnits = () => toUnits(state.settings.limit);
const rewardUnits = () => toUnits(state.settings.rewardLimit);

function pad(n) { return String(n).padStart(2, "0"); }
function dayKey(ts) {
  const d = new Date(ts - state.settings.cutoff * 3600000);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}
function dayLimit(key) { return state.rewardDays[key] ? rewardUnits() : limitUnits(); }
// 前の日の食べすぎ・食べ残しを、その日の上限に足し引きした上限(2026-12-02 ユーザー指示)
// 例:上限2袋で2と1/3食べた日の翌日は1と2/3、1と1/2食べた日の翌日は2と1/2。
// 持ち越すのは「前の日1日分だけ」(前の日の元の上限 − 食べた量。さらに前の日の分は引き継がない)。前の日に記録が無いときは持ち越さない。0より小さくはしない
function adjLimit(key, totals) {
  const p = shiftKey(key, -1), used = totals[p] || 0;
  return Math.max(0, dayLimit(key) + (used > 0 ? dayLimit(p) - used : 0));
}
function dayTotals() {
  const m = {};
  for (const l of state.logs) { const k = dayKey(l.t); m[k] = (m[k] || 0) + l.u; }
  return m;
}
function keyToDate(key) { const [y, m, d] = key.split("-").map(Number); return new Date(y, m - 1, d, 12); }
function shiftKey(key, delta) {
  const d = keyToDate(key); d.setDate(d.getDate() + delta);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}
const trim = n => String(Math.round(n * 10) / 10);
const fmtPrice = n => (Math.round(Number(n) * 100) / 100).toFixed(2); // 1袋の値段は小数第二位まで表示

/* ---------- 画面の切り替え(ログイン・読み込み中・本体) ---------- */
function showView() {
  const s = status.state;
  const main = s === "ready";
  if (!main && !$("settingsView").hidden) $("settingsView").hidden = true;
  const inSettings = !$("settingsView").hidden;
  $("gateView").hidden = main;
  $("mainView").hidden = !main || inSettings;
  $("btnSettings").hidden = !main || inSettings;
  $("nav").hidden = !main || inSettings;
  $("btnLogin").hidden = s !== "signedOut";
  $("btnLogoutGate").hidden = s !== "denied";
  const msg = {
    loading: "読み込み中です…",
    signedOut: "Google でログインしてください。\n使えるのは、登録した2人だけです。",
    denied: "このアカウント(" + (status.email || "") + ")では使えません。\n登録した Google アカウントでログインし直してください。",
    error: status.msg || "うまく動きませんでした"
  }[s] || "";
  $("gateMsg").textContent = (status.msg && s === "signedOut" ? status.msg + "\n" : "") + msg;
  // 共有の状態
  const sy = $("syncLine");
  if (main && status.mode === "fire") {
    sy.hidden = false;
    const wait = offlineSince ? Date.now() - offlineSince : 0;
    let txt, cls = "sync";
    if (status.pending) { txt = "⏳ まだ送れていない記録があります(つながると自動で送ります)"; cls += " wait"; }
    else if (status.offline && wait < SYNC_WAIT_MS) { txt = "🔄 最新の記録を取得中…(いまは前回の記録を表示しています)"; cls += " wait"; }
    else if (status.offline) { txt = "⚠ 最新の記録を取得できていません。前回の記録を表示しています。「最新に更新」を押すか、Wi-Fi・電波を確かめてください"; cls += " bad"; }
    else txt = "☁ 共有中・最新です" + (lastSyncAt ? "(" + new Date(lastSyncAt).getHours() + ":" + pad(new Date(lastSyncAt).getMinutes()) + " に確認)" : "");
    $("syncText").textContent = txt;
    sy.className = cls;
  } else sy.hidden = true;
  $("accountCard").hidden = status.mode !== "fire";
  $("accountLine").textContent = status.email ? "ログイン中:" + status.email : "";
}

/* ---------- 画面の描画 ---------- */
function render() {
  showView();
  if (status.state !== "ready") return;
  const now = Date.now();
  const today = dayKey(now);
  const totals = dayTotals();
  const used = totals[today] || 0;
  const lim = adjLimit(today, totals);
  const remain = lim - used;

  // 今日の量
  $("todayBig").textContent = fmtBag(used);
  const card = $("todayCard");
  card.classList.remove("ok", "warn", "over");
  if (used > lim) card.classList.add("over");
  else if (used >= lim * 0.87) card.classList.add("warn");
  else card.classList.add("ok");
  $("remainLab").textContent = remain >= 0 ? "今日の上限 " + fmtBag(lim) + "まで あと" : "上限を超えた";
  $("todayRemain").textContent = remain >= 0 ? fmtNum(remain) : fmtBag(-remain);
  $("meterFill").style.width = Math.min(100, lim ? used / lim * 100 : 0) + "%";
  $("reward").checked = !!state.rewardDays[today];
  $("rewardNote").textContent = "オンで今日の上限が " + fmtBag(rewardUnits()) + " になります";
  $("cutNote").innerHTML = "1日の区切りは" + state.settings.cutoff + "時です(いまは「<b class=\"cut-day\">" + keyLabel(today) + "</b>」の分)";

  // 前回
  renderLast(now);

  // 在庫
  if (!state.stockSet) {
    $("stockLine").textContent = "在庫 まだ未入力";
    $("stockNote").textContent = "「在庫を数え直す」で、未開封の袋の数と、開けている袋の残りを入れてください。";
    $("stockNote").style.whiteSpace = "normal"; // 長い文なので折り返す(右にはみ出していた。2026-11-29)
  } else {
    $("stockNote").style.whiteSpace = "";
    const days = limitUnits() ? state.stock / limitUnits() : 0;
    $("stockLine").textContent = "未開封 " + Math.floor(state.stock / U) + "袋";
    $("stockNote").textContent = "全部で約" + trim(days) + "日分(1日 " + fmtBag(limitUnits()) + "で計算)";
  }

  // いまの袋の残り(在庫の合計を1袋=12で割った余り。在庫が合っている前提の計算)
  const openRem = state.stockSet && state.stock > 0 ? state.stock % U : 0;
  $("openBagLine").textContent = state.stockSet ? "開けている袋の残り " + (openRem ? fmtBag(openRem) : "なし") : "";
  renderOpenRest(openRem);
  renderOldStock();
  // 袋の残り(古い袋から使う順)。同じ値段はまとめ、1種類だけなら出さない(2026-11-29)
  const groups = [];
  // 購入先はどの袋にも出す。違う店が混ざれば「・」でつなぐ。無いときは、なぜ無いかを書く(2026-11-29)
  state.lots.forEach(l => {
    let g = groups.find(x => x.p === l.p);
    if (!g) { g = { p: l.p, u: 0, shops: [], none: false, rec: false }; groups.push(g); }
    g.u += l.u;
    if (l.s) { if (!g.shops.includes(l.s)) g.shops.push(l.s); } else if (l.r) g.rec = true; else g.none = true;
  });
  // 買った記録に購入先が無い袋(数え直しで増えた分も)は、フードタブで登録した購入先を出す(2026-11-29 ユーザー指示)
  const pateShop = (state.foodMap.pate && state.foodMap.pate.shop) || "";
  const shopText = g => g.shops.concat((g.rec || g.none) && pateShop && !g.shops.includes(pateShop) ? [pateShop] : []).join("・") || "購入先は未入力";
  $("lotNote").textContent = groups.length > 1 ? "袋の残り(古い袋から使います)" + "\n" + groups.map((g, i) => (i ? "・そのあと使う袋:" : "・いま使っている袋:") + "1袋 " + fmtPrice(g.p) + "円" + "\n" + "　残り " + fmtBag(g.u) + "(" + shopText(g) + ")").join("\n") : "";

  renderKcal(today);
  renderAlerts();
  renderDry();
  renderPlan();
  renderTreats();
  renderFoods();
  renderGoods();
  renderBuyCard();
  renderHistTab();
  renderMonth();
  renderCat();
  renderHistory(today, totals);
}
function keyLabel(key) { const [, m, d] = key.split("-").map(Number); return m + "月" + d + "日"; }

// いまの袋の残りを使い切る/残り+次の袋から1/4・1/3・1/2を足して1回で記録するボタン
function renderOpenRest(rem) {
  const box = $("openRestBox"); box.innerHTML = "";
  // 残りが「なし」でも、未開封の袋があれば出す(2026-12-02 ユーザー指示)
  const none = !rem;
  box.hidden = none && !(state.stockSet && state.stock >= 3); if (box.hidden) return;
  const head = h("div", "open-rest-head");
  head.appendChild(h("div", "open-rest-title", none ? "開けている袋の残り なし" : "開けている袋の残り " + fmtBag(rem)));
  box.appendChild(head);
  box.appendChild(h("div", "open-rest-sub", none ? "押すと「食べた」として1回記録します。次の袋から取ります" : "押すと「食べた」として1回記録します。残りを使い切り、足りない分は次の袋から取ります"));
  const grid = h("div", "open-rest-grid");
  const mk = (label, u) => {
    const b = h("button", "open-rest"); b.type = "button";
    b.appendChild(h("span", "or-main", label));
    b.addEventListener("click", () => record(u));
    grid.appendChild(b);
  };
  if (!none) mk("残りだけ", rem);
  [3, 4, 6].forEach(x => { if (state.stock >= rem + x) mk(none ? fmtBag(x) : "残り + " + fmtBag(x), rem + x); }); // 次の袋がある分だけ
  box.appendChild(grid);
}
// 在庫を数え直す:未開封の袋の数と、開けている袋の残りを別々に入れる(合計 = 未開封×12 + 残り)
function askRecount() {
  const whole = state.stockSet ? Math.floor(state.stock / U) : "", cur = state.stockSet ? state.stock % U : 0;
  const rest = [[0, "なし"]]; [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].forEach(i => rest.push([i, fmtBag(i)]));
  if (!rest.some(r => r[0] === cur)) rest.push([cur, fmtBag(cur)]);
  askForm("在庫を数え直す", [
    { name: "n", label: "未開封の袋 ○袋", type: "number", step: "1", value: whole, required: true },
    { name: "r", label: "開けている袋の残り", type: "select", options: rest.sort((x, y) => x[0] - y[0]).map(([v, t]) => [String(v), t]), value: String(cur) }
  ], v => {
    const n = Math.floor(v.n);
    if (!(n >= 0)) { toast("未開封の袋の数を入れてください"); return; }
    const u = n * U + Number(v.r);
    addEvent({ id: newId(), k: "r", t: Date.now(), u }); toast("在庫を 未開封 " + n + "袋 + 開けている袋 " + (Number(v.r) ? fmtBag(Number(v.r)) : "なし") + " にしました");
  });
}
// 食べたものの全記録(パテ・ドライ・ウェット・おやつ)を時刻順に。raw は元のできごと
// 「今日の記録」の名前の欄(幅が狭く1行に収まらない)に出す短い名前(2026-12-02)。フード編集の「短い名前」があればそれ。
// 無いときは、パテ・ドライ・ウェットは最初の空白まで(「カルカン やわらかパテ」→「カルカン」・「キャネット チップ ミックス」→「キャネット」)・おやつは商品名のまま
function shortName(f) {
  if (!f || !f.name) return "";
  if (f.short) return f.short;
  return f.type === "treat" ? f.name : f.name.split(/[ 　]/)[0];
}
// おやつ1回ぶんの呼び方(回・本・個・枚。フード編集で選ぶ。2026-12-04)
const USE_WORDS = ["回", "本", "個", "枚"];
const useOf = f => (f && f.use) || "回";
function allEntries() {
  const all = [];
  state.logs.forEach(l => all.push({ t: l.t, kind: "pate", name: shortName(state.foodMap.pate), amt: fmtBag(l.u), raw: l.raw }));
  state.dryFeeds.forEach(x => { const f = state.foodMap[x.f]; all.push({ t: x.t, kind: f && f.type === "wet" ? "wet" : "dry", name: shortName(f), amt: trim(x.g) + "g" + (x.m === "e" ? "(目分量)" : ""), raw: x.raw }); });
  state.treats.forEach(x => { const f = state.foodMap[x.f]; all.push({ t: x.t, kind: "treat", name: shortName(f), amt: x.n + useOf(f), raw: x.raw }); });
  return all.sort((a, b) => a.t - b.t);
}
// 「今日の記録」のおやつの名前の右に出す絵(名前の言葉から決める。2026-12-04)。どれにも当たらなければ 🍖
function treatIcon(name) {
  const n = name || "";
  if (/カニ|かに|蟹/.test(n)) return "🦀";
  if (/ぼし|ボシ|煮干|にぼ|魚|さかな|まぐろ|マグロ|かつお|カツオ|ツナ|しらす|シラス/.test(n)) return "🐟";
  if (/メルティ|シーバ/.test(n)) return "🍬";
  return "🍖";
}
function renderLast(now) {
  const all = allEntries();
  $("lastDay").hidden = !all.length;
  if (!all.length) { $("lastTime").textContent = "前回 まだ記録がありません"; return; }
  const last = all[all.length - 1];
  const min = Math.floor((now - last.t) / 60000);
  let ago;
  if (min < 1) ago = "たった今";
  else if (min < 60) ago = min + "分前";
  else if (min < 1440) ago = Math.floor(min / 60) + "時間前";
  else ago = Math.floor(min / 1440) + "日前";
  // 2回あげてしまわないように、時刻とだれがあげたかも出す(2026-11-29)
  const lt = new Date(last.t), who = last.raw && last.raw.by;
  $("lastTime").textContent = "前回 " + ago;
  $("lastTime").appendChild(h("small", "last-who", lt.getHours() + ":" + pad(lt.getMinutes()) + (who ? "・" + who + "があげた" : "")));
  // 1日の履歴(パテ・ドライ・ウェット・おやつ。いちばん新しい記録の日ぶん。前回=いちばん新しい記録は太字)
  const key = dayKey(all[all.length - 1].t), day = all.filter(x => dayKey(x.t) === key);
  const KIND = { pate: "ウェット", dry: "ドライ", wet: "ウェット", treat: "おやつ" };
  const box = $("lastDay"); box.innerHTML = "";
  const head = document.createElement("div"); head.className = "lastday-head";
  const hl = document.createElement("span"); hl.textContent = key === dayKey(now) ? "今日の記録" : keyLabel(key) + " の記録";
  const hh = document.createElement("span"); hh.textContent = "行を押すと時刻を直せます";
  head.append(hl, hh);
  box.appendChild(head);
  day.forEach(x => {
    const dt = new Date(x.t), row = document.createElement("div");
    row.className = "lastday-row" + (x === last ? " is-last" : "");
    const tm = document.createElement("span"); tm.className = "ld-time"; tm.textContent = dt.getHours() + ":" + pad(dt.getMinutes());
    const kd = document.createElement("span"); kd.className = "ld-kind ld-" + x.kind; kd.textContent = KIND[x.kind];
    const nm = document.createElement("span"); nm.className = "ld-name"; nm.textContent = x.name;
    if (x.kind === "treat") { const ic = document.createElement("span"); ic.className = "ld-icon"; ic.textContent = treatIcon(x.name); nm.insertBefore(ic, nm.firstChild); }
    const am = document.createElement("span"); am.className = "ld-amt"; am.textContent = x.amt;
    const pen = document.createElement("span"); pen.className = "ld-pen"; pen.textContent = "✎";
    row.append(tm, kd, nm, am, pen);
    row.addEventListener("click", () => editLastTime(x));
    box.appendChild(row);
  });
}

function renderHistory(today, totals) {
  const keys = [];
  for (let i = 13; i >= 0; i--) keys.push(shiftKey(today, -i));
  const vals = keys.map(k => totals[k] || 0);
  const lims = keys.map(dayLimit);
  const maxV = Math.max(limitUnits(), ...vals, ...keys.map((k, i) => state.rewardDays[k] ? lims[i] : 0));
  const scale = maxV * 1.1 || 1;
  const H = 128; // 棒の最大の高さ(px)
  const chart = $("chart"); chart.innerHTML = "";
  keys.forEach((k, i) => {
    const col = document.createElement("div"); col.className = "col" + (k === today ? " today" : "");
    const v = document.createElement("div"); v.className = "val"; v.textContent = vals[i] ? trim(vals[i] / U) : "";
    const bar = document.createElement("div"); bar.className = "bar" + (vals[i] > lims[i] ? " ng" : "");
    bar.style.height = Math.round(vals[i] / scale * H) + "px";
    const day = document.createElement("div"); day.className = "day"; day.textContent = keyToDate(k).getDate();
    col.append(v, bar, day); chart.appendChild(col);
  });
  // 上限の線(下の日付ラベル 18px ぶん上げる)
  const line = document.createElement("div"); line.className = "limit-line";
  line.style.bottom = (18 + Math.round(limitUnits() / scale * H)) + "px";
  chart.appendChild(line);

  // 今月
  const ym = today.slice(0, 7);
  let over = 0, sumC = 0;
  for (const k of Object.keys(totals)) if (k.startsWith(ym) && totals[k] > dayLimit(k)) over++;
  for (const l of state.logs) if (dayKey(l.t).startsWith(ym)) sumC += l.c;
  const rewards = Object.keys(state.rewardDays).filter(k => k.startsWith(ym) && state.rewardDays[k]).length;
  $("statOver").textContent = over;
  $("statReward").textContent = rewards;
  $("statCost").textContent = Math.round(sumC).toLocaleString("ja-JP");
  $("statCostUnit").textContent = "円";
  $("statCostLabel").innerHTML = "今月の<br>コスト";
}

/* ---------- 操作 ---------- */
// 画面にはすぐ出し、保存・共有は store に任せる(共有の返事が来たら置き換わる)
// by=記録した人の呼び名(設定で入れたときだけ。2人で使うので「だれがあげたか」を出すため。2026-11-29)
let lastAdd = null; // 直前に足した記録(お知らせの「取り消す」ボタンで消す。2026-12-05)
function addEvent(e) { const me = myName(); if (me && !e.by) e.by = me; events.push(e); lastAdd = { e, at: Date.now() }; refresh(); store.add(e); }
// 足した記録を1件、取り消す(お知らせの「取り消す」ボタン)
function undoEvent(e) {
  const cur = events.find(x => x && x.id === e.id); // 保存先から返ってきた記録は別のものに入れ替わるので、番号で探す
  if (!cur) { toast("もう取り消されています", 2600, false); return; }
  events = events.filter(x => x !== cur); lastAdd = null; refresh(); store.remove(cur);
  toast("取り消しました", 2600, false);
}
// 同じボタンが1.5秒以内に続けて押されたら、2回目は入れない(ダブルタップの二重記録を防ぐ。2026-12-05)
let lastTap = { key: "", at: 0 };
function quickRepeat(key) {
  const n = Date.now(), r = lastTap.key === key && n - lastTap.at < 1500;
  lastTap = { key, at: n };
  if (r) toast("続けて押されたので、2回目は記録しませんでした", 2600, false);
  return r;
}

function record(u) {
  if (quickRepeat("f" + u)) return;
  addEvent({ id: newId(), k: "f", t: Date.now(), u });
  if (navigator.vibrate) navigator.vibrate(30);
  const today = dayKey(Date.now());
  const tot = dayTotals(), used = tot[today] || 0;
  toast(fmtBag(u) + " 記録しました" + (used > adjLimit(today, tot) ? "(上限を超えました)" : ""));
}
// 取り消しは1つ:ウェット・ドライ・おやつのうち、いちばん新しい記録を1件消す(2026-11-28)
function undo() {
  const all = allEntries();
  if (!all.length) { toast("取り消せる記録がありません"); return; }
  const last = all[all.length - 1];
  const KIND = { pate: "ウェット", dry: "ドライ", wet: "ウェット", treat: "おやつ" };
  events = events.filter(e => e !== last.raw); refresh();
  store.remove(last.raw);
  // 6秒のあいだ「やり直す」で元に戻せる(押し間違いの取り消しを、さらに取り消す。2026-12-05)
  toast(KIND[last.kind] + " " + (last.name ? last.name + " " : "") + last.amt + " の記録を取り消しました", 6000, { label: "やり直す", fn: () => { addEvent(last.raw); toast("記録をもとに戻しました", 2600, false); } });
}
// 前回の記録の時刻を直す(日付はそのまま。いまより後になるときは前の日にする)
function editLastTime(entry) {
  const last = entry;
  const d = new Date(last.t);
  askTime("時刻を直す", (last.name ? last.name + " " : "") + last.amt + " をあげた時刻", pad(d.getHours()) + ":" + pad(d.getMinutes()), v => {
    const [h, m] = v.split(":").map(Number);
    const n = new Date(last.t); n.setHours(h, m, 0, 0);
    if (n.getTime() > Date.now()) n.setDate(n.getDate() - 1);
    const ne = Object.assign({}, last.raw, { t: n.getTime() });
    events = events.filter(e => e !== last.raw); events.push(ne); refresh();
    store.remove(last.raw); store.add(ne);
    toast("時刻を " + n.getHours() + ":" + pad(n.getMinutes()) + " に直しました");
  });
}
// 購入先の候補(これまでに入れたもの)と、最後に使った購入先
function shopList() {
  const s = [];
  const add = x => { if (x && !s.includes(x)) s.push(x); };
  events.slice().sort((a, b) => b.t - a.t).forEach(e => { if (e && (e.k === "b" || e.k === "db" || e.k === "tb" || e.k === "gb")) add(e.shop); });
  state.foods.forEach(f => add(f.shop));
  return s;
}
function lastShop(kind, fid) {
  const e = events.filter(x => x && x.k === kind && x.shop && (!fid || x.f === fid)).sort((a, b) => b.t - a.t)[0];
  if (e) return e.shop;
  const f = state.foodMap[fid || "pate"]; return f && f.shop || "";
}
// 以前からある在庫を足す(別の値段。先に買った袋として、先に使う順に入れる。「前回の購入価格」は変えない)
function askOldStock() {
  askForm("以前からある在庫", [
    { name: "bags", label: "袋の数", type: "number", step: "any", value: "", required: true },
    { name: "p", label: "その1袋の値段(円・小数第二位まで)", type: "number", step: "0.01", value: fmtPrice(state.settings.price), required: true },
    { name: "shop", label: "購入先(任意)", type: "text", value: lastShop("b"), list: shopList() },
    { name: "when", label: "購入日時(分かるときだけ)", type: "datetime-local", value: "", help: "空なら、いまの日時で記録します" }
  ], v => {
    const p = Math.round(v.p * 100) / 100;
    if (!(v.bags > 0)) { toast("袋の数を入れてください"); return; }
    if (!(p > 0)) { toast("値段を入れてください"); return; }
    const e = { id: newId(), k: "b", t: readDT(v.when), u: toUnits(v.bags), p, front: true, at: Date.now() };
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    addEvent(e);
    toast(trim(v.bags) + "袋(1袋 " + fmtPrice(p) + "円)を、先に使う在庫として足しました");
  });
}
// 買った記録・以前からある在庫を、あとから直す(同じ記録を置き換える。「前回の購入価格」は変えない)(2026-11-29)
function editBuy(e) {
  const later = events.some(x => x && (x.k === "r" || x.k === "s") && x.t > orderT(e));
  const fields = [
    { name: "bags", label: "袋の数", type: "number", step: "any", value: trim(e.u / U), required: true },
    { name: "p", label: "その1袋の値段(税込・円・小数第二位まで)", type: "number", step: "0.01", value: e.p ? fmtPrice(e.p) : fmtPrice(state.settings.price), required: true },
    { name: "shop", label: "購入先(任意)", type: "text", value: e.shop || "", list: shopList() },
    { name: "when", label: "購入日時", type: "datetime-local", value: localDT(e.t) }
  ];
  if (later) fields.unshift({ type: "note", help: "この記録のあとに「在庫を数え直す」をしています。袋の数を直しても、いまの在庫の合計は数え直した数のままです(値段の内訳だけ変わります)。合計を直すときは「在庫を数え直す」を使ってください。" });
  askForm(e.front ? "以前からある在庫を直す" : "買った記録を直す", fields, v => {
    const p = Math.round(v.p * 100) / 100;
    if (!(v.bags > 0)) { toast("袋の数を入れてください"); return; }
    if (!(p > 0)) { toast("値段を入れてください"); return; }
    const ne = Object.assign({}, e, { u: toUnits(v.bags), p, t: v.when ? readDT(v.when) : e.t });
    if (v.shop && v.shop.trim()) ne.shop = v.shop.trim(); else delete ne.shop;
    events = events.filter(x => x !== e); events.push(ne); refresh();
    store.remove(e); store.add(ne);
    toast(trim(v.bags) + "袋(1袋 " + fmtPrice(p) + "円)に直しました");
  });
}
// 履歴から、ごはん・ドライ/ウェット・おやつの記録の「日付・時刻・量」を直す(入れ忘れを、あとから正しい時刻にできる。2026-12-01)
// 時刻は、スマホ標準の時計の画面が使いにくいので「時」「分」を選ぶ形にしている。いまより後にはできない
function editRecord(e) {
  const d = new Date(e.t);
  const fields = [
    { name: "date", label: "日付", type: "date", value: dateStr(e.t), required: true },
    { name: "hh", label: "時", type: "select", options: Array.from({ length: 24 }, (_, i) => [i, String(i).padStart(2, "0")]), value: d.getHours() },
    { name: "mm", label: "分", type: "select", options: Array.from({ length: 60 }, (_, i) => [i, String(i).padStart(2, "0")]), value: d.getMinutes() }
  ];
  if (e.k === "f") {
    const us = []; for (let u = 1; u <= 24; u++) us.push(u); if (!us.includes(e.u)) us.push(e.u);
    fields.push({ name: "amt", label: "量", type: "select", options: us.sort((a, b) => a - b).map(u => [u, fmtBag(u)]), value: e.u });
  } else if (e.k === "d") fields.push({ name: "amt", label: "量(g)", type: "number", step: "any", value: fmtG(e.g), required: true });
  else if (e.k === "tr") fields.push({ name: "amt", label: "回数", type: "number", step: "1", value: e.n || 1, required: true });
  askForm("記録を直す(" + EV_TEXT[e.k](e) + ")", fields, v => {
    const [y, mo, da] = String(v.date).split("-").map(Number);
    const t = new Date(y, mo - 1, da, Number(v.hh), Number(v.mm), 0, 0).getTime();
    if (!isFinite(t)) { toast("日付を入れてください"); return; }
    if (t > Date.now()) { toast("いまより後の時刻にはできません"); return; }
    const ne = Object.assign({}, e, { t });
    if (e.k === "f") ne.u = Number(v.amt);
    else if (e.k === "d") { if (!(v.amt > 0)) { toast("量を入れてください"); return; } ne.g = v.amt; }
    else if (e.k === "tr") { if (!(v.amt > 0)) { toast("回数を入れてください"); return; } ne.n = v.amt; }
    events = events.filter(x => x !== e); events.push(ne); refresh();
    store.remove(e); store.add(ne);
    toast("記録を直しました(" + (new Date(t).getMonth() + 1) + "/" + new Date(t).getDate() + " " + new Date(t).getHours() + ":" + pad(new Date(t).getMinutes()) + ")");
  });
}
function deleteEvent(e) {
  if (!confirm("この記録を削除しますか?\n" + EV_TEXT[e.k](e))) return;
  events = events.filter(x => x !== e); refresh(); store.remove(e); toast("削除しました");
}
// 在庫の欄に、足した「以前からある在庫」を並べる(直す・削除つき)
function renderOldStock() {
  const box = $("oldStockList"); box.innerHTML = "";
  const list = events.filter(e => e && e.k === "b" && e.front && isFinite(e.t)).sort((a, b) => a.t - b.t);
  if (!list.length) return;
  box.appendChild(h("div", "old-head", "足した「以前からある在庫」"));
  list.forEach(e => {
    const d = new Date(e.t), row = h("div", "old-row");
    const tx = h("span", null, (d.getMonth() + 1) + "/" + d.getDate() + " " + fmtBag(e.u) + "×" + fmtPrice(e.p) + "円");
    if (e.shop) tx.appendChild(h("small", "old-shop", e.shop)); // 購入先は次の行に(言葉の途中で折り返さない)
    row.appendChild(tx);
    const bs = h("span", "ev-btns");
    const fx = h("button", "evdel", "直す"); fx.type = "button"; fx.addEventListener("click", () => editBuy(e));
    const dl = h("button", "evdel", "削除"); dl.type = "button"; dl.addEventListener("click", () => deleteEvent(e));
    bs.append(fx, dl); row.appendChild(bs); box.appendChild(row);
  });
}
// 購入日時の入力(datetime-local の形)と、その読み取り。空や不正なら「いま」
function localDT(ms) { const d = new Date(ms); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()); }
function readDT(s) { const ms = s ? new Date(s).getTime() : NaN; return isFinite(ms) ? Math.min(ms, Date.now()) : Date.now(); }
function buy(bags, price, shop, when) {
  saveSettings(Object.assign({}, state.settings, { price }));
  const e = { id: newId(), k: "b", t: when || Date.now(), u: toUnits(bags), p: price };
  if (shop) e.shop = shop;
  addEvent(e);
  toast(bags + "袋(1袋 " + fmtPrice(price) + "円)買い足しました");
}
function askBuy(bags) {
  askForm(bags + "袋 買いました", [
    { name: "p", label: "1袋の値段(税込・円・小数第二位まで)", type: "number", step: "0.01", value: fmtPrice(state.settings.price), required: true },
    { name: "shop", label: "購入先(任意)", type: "text", value: lastShop("b"), list: shopList() },
    { name: "when", label: "購入日時", type: "datetime-local", value: localDT(Date.now()) }
  ], v => {
    const p = Math.round(v.p * 100) / 100;
    if (p > 0) buy(bags, p, v.shop && v.shop.trim(), readDT(v.when)); else toast("値段を入れてください");
  });
}
function saveSettings(s) { rawSettingsCache = s; refresh(); store.saveSettings(s); }

let toastTimer;
// act={label,fn}:お知らせに押せるボタンを付ける。act を省くと、記録を足した直後のお知らせには「取り消す」が付く。false なら付けない(2026-12-05)
function toast(msg, ms, act) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  if (act === undefined && lastAdd && Date.now() - lastAdd.at < 600) { const ev = lastAdd.e; act = { label: "取り消す", fn: () => undoEvent(ev) }; }
  if (act) {
    const b = h("button", "toast-act", act.label); b.type = "button";
    b.addEventListener("click", () => { t.hidden = true; clearTimeout(toastTimer); act.fn(); });
    t.appendChild(b); ms = Math.max(ms || 0, 6000);
  }
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2600);
}

// 数字を入れる小さな画面
function askNumber(title, label, value, step, onOk) {
  $("dlgTitle").textContent = title;
  const lab = $("dlgLabel"); lab.textContent = label;
  const inp = document.createElement("input");
  inp.type = "number"; inp.inputMode = "decimal"; inp.step = step; inp.min = "0"; inp.value = value; inp.required = true;
  lab.appendChild(inp);
  const dlg = $("dlg");
  dlg.onclose = () => {
    if (dlg.returnValue === "ok") {
      const v = parseFloat(inp.value);
      if (isFinite(v) && v >= 0) onOk(v); else toast("数字を入れてください");
    }
  };
  dlg.returnValue = "cancel";
  dlg.showModal();
  inp.focus(); inp.select();
}

// 時刻を入れる小さな画面
// 見やすさ(2026-12-01):スマホ標準の時計の画面は、右の「設定」ボタンが画面から切れて押しにくかったため、「時」と「分」を選ぶ形にした
function askTime(title, label, value, onOk) {
  $("dlgTitle").textContent = title;
  const lab = $("dlgLabel"); lab.textContent = label;
  const m = /^(\d{1,2}):(\d{2})/.exec(value || "") || [null, "0", "0"];
  const row = h("div", "time-row");
  const mkSel = (max, cur, unit) => {
    const s = document.createElement("select");
    for (let i = 0; i <= max; i++) { const o = document.createElement("option"); o.value = String(i); o.textContent = String(i).padStart(2, "0"); s.appendChild(o); }
    s.value = String(Number(cur));
    row.appendChild(s); row.appendChild(h("span", "time-unit", unit));
    return s;
  };
  const hh = mkSel(23, m[1], "時"), mm = mkSel(59, m[2], "分");
  lab.appendChild(row);
  const dlg = $("dlg");
  dlg.onclose = () => { if (dlg.returnValue === "ok") onOk(String(hh.value).padStart(2, "0") + ":" + String(mm.value).padStart(2, "0")); };
  dlg.returnValue = "cancel";
  dlg.showModal();
  hh.focus();
}

/* ---------- フード・カロリー・ドライ・おやつ ---------- */
const TYPE_LABEL = { pate: "ウェット", dry: "ドライ", wet: "ウェット", treat: "おやつ" };
// フードの数え方(「袋」か「個」)。パテと、登録時に選ばなかったものは「袋」
const unitOfFood = id => (state.foodMap[id] && state.foodMap[id].unit) || "袋";
const isG = ty => ty === "dry" || ty === "wet"; // グラムで記録し、袋で在庫を持つ種類
// 長い説明は「▸ くわしく」の中にしまう(押すと開く。2026-11-29 見やすさ)
function more(box, title, lines) {
  const d = h("details", "kdetail more"); d.appendChild(h("summary", null, title));
  lines.forEach(t => d.appendChild(h("p", "note", t)));
  box.appendChild(d);
}
function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
// 見やすさ(2026-11-29):かっこ「(…)」の部分は途中で切らず、ひとかたまり(.pp)にする。
// 前の文が1行に収まり、かっこが入りきらないときは、かっこの部分だけが次の行へ回る(無理に改行は入れない)
const PAREN_RE = /[(（][^()（）]*[)）]/g;
function wrapParens(root) {
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const todo = [];
  for (let n = tw.nextNode(); n; n = tw.nextNode()) {
    const s = n.nodeValue; PAREN_RE.lastIndex = 0;
    if (!PAREN_RE.test(s)) continue;
    const p = n.parentElement;
    if (!p || p.closest(".pp, textarea, option, select, script, style, .memo-val, .alert-tog")) continue;
    const st = getComputedStyle(p);
    if (/flex|grid/.test(st.display) || st.whiteSpace === "nowrap") continue; // 並べ方の箱の中は触らない
    todo.push(n);
  }
  for (const n of todo) {
    const s = n.nodeValue, frag = document.createDocumentFragment();
    let last = 0; PAREN_RE.lastIndex = 0;
    for (let m; (m = PAREN_RE.exec(s));) {
      if (m.index === 0 && m[0].length === s.trim().length) break; // かっこだけの文はそのまま
      if (m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
      frag.appendChild(h("span", "pp", m[0])); last = m.index + m[0].length;
    }
    if (!last) continue;
    if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
    n.replaceWith(frag);
  }
}
const parenObs = new MutationObserver(() => { parenObs.disconnect(); wrapParens(document.body); watchParens(); });
function watchParens() { parenObs.observe(document.body, { childList: true, subtree: true, characterData: true }); }
const r0 = n => Math.round(n);
const fmtG = g => String(Math.round(g * 10) / 10);

// パテ(12分の1袋の数)→ kcal。1袋あたりのカロリーが未入力なら null
function pateKcal(u) {
  const f = state.foodMap.pate;
  if (!f || !f.kcalBag) return null;
  return u / U * f.kcalBag;
}
// ある日のカロリー。unknown=カロリー未入力のフードを含む(仮)/ est=目分量を含む(推定)
function kcalOfDay(key) {
  let pate = 0, dry = 0, wet = 0, treat = 0, unknown = false, est = false, pateUnknown = false;
  const pu = state.logs.filter(l => dayKey(l.t) === key).reduce((a, l) => a + l.u, 0);
  if (pu > 0) { const k = pateKcal(pu); if (k == null) { unknown = true; pateUnknown = true; } else pate = k; }
  for (const d of state.dryFeeds) {
    if (dayKey(d.t) !== key) continue;
    const f = state.foodMap[d.f]; if (!f) continue;
    if (!f.kcalBag || !f.gPerBag) unknown = true; else if (f.type === "wet") wet += d.g * f.kcalBag / f.gPerBag; else dry += d.g * f.kcalBag / f.gPerBag;
    if (d.m === "e") est = true;
  }
  for (const x of state.treats) {
    if (dayKey(x.t) !== key) continue;
    const f = state.foodMap[x.f]; if (!f) continue;
    if (!f.kcalUse) unknown = true; else treat += x.n * f.kcalUse;
  }
  return { pate, dry, wet, treat, total: pate + dry + wet + treat, unknown, est, pateUnknown };
}
// 1日の目安カロリー(段階2で体重から計算する)。まだ出せないときは null
function targetKcal() { return targetKcalImpl(); }

function renderKcal(today) {
  const k = kcalOfDay(today), tg = targetKcal();
  const unit = () => h("span", "k-unit", "kcal");
  const tag = (txt) => h("span", "tag-kari", txt);
  // 食べた
  const eat = $("kEat"); eat.textContent = String(r0(k.total)); eat.appendChild(unit());
  if (k.unknown) eat.appendChild(tag(k.pateUnknown ? "仮(カルカン未入力)" : "仮")); else if (k.est) eat.appendChild(tag("推定"));
  // 目安
  const tgEl = $("kTarget"); tgEl.textContent = "";
  if (tg) { tgEl.textContent = String(r0(tg.kcal)); tgEl.appendChild(unit()); tgEl.appendChild(tag(tg.vet ? "獣医さん確認" : "推定")); }
  else { tgEl.textContent = "—"; tgEl.appendChild(h("div", "k-sub", "体重の入力待ち")); }
  // あと
  const leftEl = $("kLeft"), left = tg ? tg.kcal - k.total : null;
  leftEl.textContent = "";
  $("kLeftLab").textContent = left !== null && left < 0 ? "目安を超えた" : "あと";
  if (left === null) leftEl.textContent = "—";
  else { leftEl.textContent = String(r0(Math.abs(left))); leftEl.appendChild(unit()); if (k.unknown) leftEl.appendChild(tag(k.pateUnknown ? "仮(カルカン未入力)" : "仮")); }
  // バー
  const box = $("kcalBox"); box.classList.remove("ok", "warn", "over", "none");
  const ratio = tg ? k.total / tg.kcal : 0;
  box.classList.add(!tg ? "none" : ratio > 1 ? "over" : ratio >= 0.87 ? "warn" : "ok");
  $("kMeter").style.width = (tg ? Math.min(100, ratio * 100) : 0) + "%";
  // 内訳(くわしく)
  const parts = ["ウェット " + r0(k.pate + k.wet) + "kcal", "ドライ " + r0(k.dry) + "kcal"]; // カルカン やわらかパテもウェットに入れる
  parts.push("おやつ " + r0(k.treat) + "kcal");
  $("kcalLine").textContent = "内訳:" + parts.join("・");
  const notes = [];
  if (k.pateUnknown) notes.push("「仮(カルカン未入力)」:カルカン やわらかパテの1袋あたりのカロリーが未入力のため、その分は入っていません(「フード」タブで入力)");
  if (k.unknown && !k.pateUnknown) notes.push("「仮」:カロリー未入力のフードがあるため、その分は入っていません(「フード」タブで入力)");
  if (k.est) notes.push("「推定」:目分量のぶんは、いつもの量で換算したカロリーです");
  if (!tg) notes.push("目安は、「愛猫」タブで体重を記録すると出ます");
  else if (tg.vet) notes.push("目安は獣医さんに聞いた値です"); else notes.push("目安は体重から計算した「推定」です");
  $("kcalNote").textContent = notes.join("\n");
}

/* ドライの在庫・あと何日分 */
function dryAvg(fid, now) {
  const feeds = state.dryFeeds.filter(d => d.f === fid);
  if (!feeds.length) return null;
  const today = dayKey(now), n = state.settings.avgDays;
  const from = shiftKey(today, -(n - 1));
  let first = null, sum = 0;
  for (const d of feeds) { const k = dayKey(d.t); if (first === null || k < first) first = k; if (k >= from && k <= today) sum += d.g; }
  const span = Math.max(1, Math.min(n, Math.round((keyToDate(today) - keyToDate(first)) / 86400000) + 1));
  return sum / span;
}
// ウェットは、在庫を「個(袋)」の数で見せる(中は g のまま持つ。1つ分のg数で割る)
const wetCount = (f, g) => f && f.type === "wet" && f.gPerBag ? Math.round(g / f.gPerBag * 10) / 10 : null;
function dryInfo(f, now) {
  const s = state.ds[f.fid];
  if (!s || !s.set) return { set: false };
  const g = Math.max(0, s.g), avg = dryAvg(f.fid, now);
  const days = avg > 0 ? g / avg : null;
  return { set: true, g, avg, days, alert: days !== null && days <= state.settings.dryAlertDays };
}
function alertLines() {
  const L = [];
  if (state.stockSet && limitUnits() > 0 && state.stock <= state.settings.alertDays * limitUnits())
    L.push("在庫が残り" + state.settings.alertDays + "日分です。買い足してください");
  for (const f of state.foods) {
    if (!isG(f.type)) continue;
    const i = dryInfo(f, Date.now());
    if (i.alert) L.push(f.name + "の在庫が残り約" + Math.ceil(i.days) + "日分です(推定)。買い足してください");
  }
  return L.concat(buyAlertLines(), appetiteAlertLines(), prevAlertLines(), allergyAlertLines(), backupAlertLines());
}
// 食欲の知らせ:きのう・おとといの2日とも、その前の7日の平均の7割(目安・仮)より少ないとき(2026-11-29)
// 量はカロリーで比べる(カロリー未入力のフードは入らないが、毎日同じように入らないので比べられる)。前の7日のうち記録がある日が5日未満なら出さない
function appetiteAlertLines() {
  const today = dayKey(Date.now());
  const kc = k => kcalOfDay(k).total;
  const base = [];
  for (let i = 3; i <= 9; i++) { const v = kc(shiftKey(today, -i)); if (v > 0) base.push(v); }
  if (base.length < 5) return [];
  const avg = base.reduce((a, x) => a + x, 0) / base.length;
  const d1 = kc(shiftKey(today, -1)), d2 = kc(shiftKey(today, -2));
  if (!(avg > 0) || d1 >= avg * APPETITE_RATIO || d2 >= avg * APPETITE_RATIO) return [];
  const pct = v => Math.round(v / avg * 10);
  return ["2日続けて食べる量が少なめです(いつもの約" + pct(d1) + "割・" + pct(d2) + "割)。記録のし忘れでなく、続くようなら病院へ"];
}
// バックアップの声かけ:最後に書き出してから30日たったら(書き出した時刻は2人で共有)(2026-11-29)
function backupAlertLines() {
  if (!events.length) return [];
  const last = state.settings.lastBackup;
  if (!last) return ["バックアップがまだです(⚙設定から書き出せます)"];
  const d = Math.floor((Date.now() - last) / 864e5);
  return d >= BACKUP_DAYS ? ["前のバックアップから" + d + "日たちました(⚙設定から書き出せます)"] : [];
}
// 赤い帯:押すとたためる。たたんだ中身を覚えておき、知らせの中身が変わったら、また開く(スマホごと。2026-11-29)
const ALKEY = "catFeeding.alertFolded";
function renderAlerts() {
  const L = alertLines(), al = $("alert");
  al.hidden = !L.length;
  if (!L.length) return;
  const key = L.join("|");
  let folded = false; try { folded = localStorage.getItem(ALKEY) === key; } catch (e) { /* なし */ }
  al.innerHTML = "";
  al.classList.toggle("folded", folded);
  const head = h("div", "alert-head", "⚠ お知らせ " + L.length + "件");
  head.appendChild(h("span", "alert-tog", folded ? "▼ 開く" : "▲ たたむ"));
  al.appendChild(head);
  if (!folded) { const ul = h("ul", "alert-list"); L.forEach(x => ul.appendChild(h("li", null, x))); al.appendChild(ul); }
  al.onclick = () => { try { if (folded) localStorage.removeItem(ALKEY); else localStorage.setItem(ALKEY, key); } catch (e) { /* なし */ } renderAlerts(); };
}

let dryKey = "";
function renderDry() {
  const foods = state.foods.filter(f => isG(f.type)), box = $("dryList");
  const key = JSON.stringify(foods.map(f => [f.fid, f.name, f.type, f.usual, f.gPerBag, state.settings.usualG]));
  if (key !== dryKey) {
    dryKey = key; box.innerHTML = "";
    if (!foods.length) box.appendChild(h("p", "note", "ドライ・ウェットは、下のボタンで登録します。"));
    foods.forEach(f => {
      const item = h("div", "dry-item"); item.dataset.fid = f.fid;
      const nm = h("div", "dry-name", f.name); nm.appendChild(h("span", "chip-type t-" + f.type, TYPE_LABEL[f.type])); item.appendChild(nm);
      const st = h("div", "dry-stock"); st.dataset.role = "stock"; item.appendChild(st);
      if (f.type === "dry") { const lf = h("div", "dry-left"); lf.dataset.role = "left"; item.appendChild(lf); }
      const usual = h("button", "dry-usual"); usual.type = "button";
      const ug = state.settings.usualG; // いつもの量は設定で変える(初期値50g。2026-12-01)
      usual.textContent = "いつもの量 " + fmtG(ug) + "g";
      usual.appendChild(h("small", null, " 目分量"));
      usual.addEventListener("click", () => {
        addEvent({ id: newId(), k: "d", t: Date.now(), f: f.fid, g: ug, m: "e" });
        toast(f.name + " " + fmtG(ug) + "g(目分量)を記録しました");
      });
      item.appendChild(usual);
      const row = h("div", "dry-row");
      const inp = document.createElement("input"); inp.type = "number"; inp.inputMode = "decimal"; inp.step = "any"; inp.min = "0"; inp.placeholder = "はかった量(g)";
      const go = h("button", "dry-go", "計量で記録"); go.type = "button";
      go.addEventListener("click", () => {
        const g = parseFloat(inp.value);
        if (!(g > 0)) { toast("量(g)を入れてください"); return; }
        addEvent({ id: newId(), k: "d", t: Date.now(), f: f.fid, g, m: "w" });
        inp.value = ""; toast(f.name + " " + fmtG(g) + "g(計量)を記録しました");
      });
      row.append(inp, go); item.appendChild(row);
      const row2 = h("div", "dry-row2");
      const bb = h("button", "outline small", "買った"); bb.type = "button"; bb.addEventListener("click", () => askDryBuy(f.fid));
      const rb = h("button", "outline small", "在庫を数え直す"); rb.type = "button"; rb.addEventListener("click", () => askDryRecount(f.fid));
      row2.append(bb, rb); item.appendChild(row2);
      box.appendChild(item);
    });
  }
  box.querySelectorAll(".dry-item").forEach(item => {
    const f = state.foodMap[item.dataset.fid]; if (!f) return;
    const lf = item.querySelector("[data-role=left]");
    if (lf) lf.textContent = dryLeftText(f);
    const i = dryInfo(f, Date.now()), el = item.querySelector("[data-role=stock]");
    el.classList.toggle("warn", !!i.alert);
    // 見やすさ:1行目に在庫とあと何日、2行目に平均(2026-11-29)
    if (!i.set) el.textContent = "在庫 まだ未入力(「在庫を数え直す」で入れる)";
    else if (i.days === null) el.textContent = "在庫 " + stockText(f, i.g) + "\n使った量の記録がたまると、あと何日分かが出ます";
    else el.textContent = "在庫 " + stockText(f, i.g) + "(あと約" + trim(i.days) + "日分・推定)\n直近" + state.settings.avgDays + "日の平均 " + fmtG(i.avg) + "g/日";
  });
}
/* ドライの「今日あと何g」と「1日の適正量」(目安カロリーから、食べた分/パテの上限を引いて、ドライのgに直す) */
function kcalPerG(f) { return f && f.kcalBag && f.gPerBag ? f.kcalBag / f.gPerBag : null; }
// A:今日の残り
function dryLeftText(f) {
  const tg = targetKcal(), pg = kcalPerG(f);
  if (!tg) return "体重を入れると、今日あと何gかが出ます";
  if (!pg) return "1袋あたりのカロリーと1袋のg数を入れると、今日あと何gかが出ます(仮)";
  const k = kcalOfDay(dayKey(Date.now())), left = tg.kcal - k.total;
  const note = k.unknown ? "(仮:カロリー未入力のぶんは引いていません)" : "";
  if (left <= 0) return "今日は目安に届いています(目安より " + r0(-left) + "kcal 多い・推定)" + note;
  return "今日あと約" + r0(left / pg) + "gで目安に届きます(推定)" + note;
}
// B:1日の適正量(パテの袋数ごと)
function renderPlan() {
  const box = $("planBody"); box.innerHTML = "";
  const tg = targetKcal(), dries = state.foods.filter(f => f.type === "dry"), meals = state.settings.meals;
  if (!tg) { box.appendChild(h("p", "note", "「愛猫」タブで体重を記録すると出ます。")); return; }
  if (!dries.length) { box.appendChild(h("p", "note", "ドライを「フード」タブで登録すると、目安量が出ます。")); return; }
  const lim = state.settings.limit, bagsList = [];
  for (let n = 1; n <= Math.floor(lim); n++) bagsList.push(n);
  if (lim !== Math.floor(lim) && lim > 0) bagsList.push(lim);
  if (!bagsList.length) bagsList.push(lim);
  box.appendChild(h("p", "note", "1日の目安 " + r0(tg.kcal) + "kcal(" + (tg.vet ? "獣医さん確認" : "推定") + ")から、カルカン やわらかパテの分を引いた残りをドライにする場合の量です。1回あたりは、1日の食事回数(" + meals + "回・設定で変更)で割った目安です。"));
  dries.forEach(f => {
    const pg = kcalPerG(f);
    box.appendChild(h("div", "plan-name", f.name));
    if (!pg) { box.appendChild(h("p", "note warn-note", "1袋あたりのカロリーと1袋のg数を入れると出ます(仮)")); return; }
    const head = h("div", "krow khead plan-row"); ["カルカン", "ドライ1日", "1回あたり"].forEach(x => head.appendChild(h("span", null, x))); box.appendChild(head);
    let unknownPate = false;
    bagsList.forEach(n => {
      const pk = pateKcal(toUnits(n));
      const row = h("div", "krow plan-row" + (n === lim ? " cur" : ""));
      row.appendChild(h("span", null, trim(n) + "袋" + (n === lim ? "(上限)" : "")));
      if (pk === null) { unknownPate = true; row.appendChild(h("span", null, "カルカンのkcal 仮")); row.appendChild(h("span", null, "—")); }
      else {
        const g = Math.max(0, (tg.kcal - pk) / pg);
        row.appendChild(h("span", "ktot", "約" + r0(g) + "g"));
        row.appendChild(h("span", null, "約" + fmtG(Math.round(g / meals * 10) / 10) + "g"));
      }
      box.appendChild(row);
    });
    if (unknownPate) box.appendChild(h("p", "note warn-note", "カルカン やわらかパテの1袋あたりのカロリーを入れると出ます(仮)"));
  });
  box.appendChild(h("p", "note", "カルカン以外のウェット・おやつは引いていません。食べさせた分は上の「今日あと約○g」で引かれます。体重の増減を見ながら調整してください。"));
}
function askDryBuy(fid) {
  const f = state.foodMap[fid];
  const u = f.unit;
  if (!f.gPerBag) { toast("先に「フード」タブで1" + u + "のg数を登録してください"); return; }
  askForm(f.name + " を買った", [
    { name: "n", label: "買った" + u + "の数", type: "number", step: "any", value: 1, required: true },
    { name: "p", label: "1" + u + "の値段(税込・円)", type: "number", step: "0.01", value: f.price ? fmtPrice(f.price) : "" },
    { name: "shop", label: "購入先(任意)", type: "text", value: lastShop("db", fid), list: shopList() },
    { name: "when", label: "購入日時", type: "datetime-local", value: localDT(Date.now()) }
  ], v => {
    if (!(v.n > 0)) { toast(u + "の数を入れてください"); return; }
    const e = { id: newId(), k: "db", t: readDT(v.when), f: fid, g: Math.round(v.n * f.gPerBag * 10) / 10 };
    if (v.p > 0) e.p = Math.round(v.p * 100) / 100;
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    addEvent(e); toast(f.name + " " + trim(v.n) + u + "(" + fmtG(e.g) + "g)を足しました");
  });
}
const stockText = (f, g) => { const c = wetCount(f, g); return c === null ? fmtG(g) + "g" : trim(c) + f.unit + "(約" + fmtG(g) + "g)"; };
function askDryRecount(fid) {
  const f = state.foodMap[fid], i = dryInfo(f, Date.now());
  if (wetCount(f, 1) !== null) { // ウェット:個(袋)の数で入れる。開けて残っているものは小数でよい
    askForm(f.name + " の在庫を数え直す", [{ name: "n", label: "いま実際にある" + f.unit + "の数", help: "開けて残っているものは、0.5 のように小数で入れてください", type: "number", step: "any", value: i.set ? trim(wetCount(f, i.g)) : "", required: true }], v => {
      if (!(v.n >= 0)) { toast(f.unit + "の数を入れてください"); return; }
      const g = Math.round(v.n * f.gPerBag * 10) / 10;
      addEvent({ id: newId(), k: "dr", t: Date.now(), f: fid, g }); toast("在庫を " + trim(v.n) + f.unit + "(" + fmtG(g) + "g)にしました");
    });
    return;
  }
  askForm(f.name + " の在庫を数え直す", [{ name: "g", label: "いま実際にある量(g)", type: "number", step: "any", value: i.set ? fmtG(i.g) : "", required: true }], v => {
    if (!(v.g >= 0)) { toast("量(g)を入れてください"); return; }
    addEvent({ id: newId(), k: "dr", t: Date.now(), f: fid, g: v.g }); toast("在庫を " + fmtG(v.g) + "g にしました");
  });
}

// おやつを買った記録(在庫は数えない。購入先・購入日時・値段(税込)を残すだけ)
function askTreatBuy(fid) {
  const f = state.foodMap[fid], u = f.unit, w = useOf(f);
  const fields = [
    { name: "n", label: "買った" + u + "の数", type: "number", step: "any", value: 1, required: true },
    { name: "p", label: "1" + u + "の値段(税込・円)", type: "number", step: "0.01", value: "" },
    // 1袋の中身は買うたびに違うことがあるので、買った記録ごとに入れる(2026-12-04)
    { name: "bg", label: "1" + u + "の内容量(g・任意)", help: "買った袋ごとに違うときは、そのつど入れます" + (f.gPerBag ? "(フードの編集で入れた「ふだんの内容量」が最初に入っています)" : ""), type: "number", step: "any", value: f.gPerBag || "" }];
  fields.push({ name: "q", label: "1" + u + "に入っている" + w + "数(任意)", help: "何" + w + "入りかは、買うたびに違ってかまいません。入れると、フードタブに残りの数と何日分かが出ます(推定)", type: "number", step: "any", value: "" });
  fields.push({ name: "shop", label: "購入先(任意)", type: "text", value: lastShop("tb", fid), list: shopList() },
    { name: "when", label: "購入日時", type: "datetime-local", value: localDT(Date.now()) });
  askForm(f.name + " を買った", fields, v => {
    if (!(v.n > 0)) { toast(u + "の数を入れてください"); return; }
    const e = { id: newId(), k: "tb", t: readDT(v.when), f: fid, n: v.n };
    if (v.p > 0) e.p = Math.round(v.p * 100) / 100;
    if (v.bg > 0) e.bg = Math.round(v.bg * 10) / 10;
    if (v.q > 0) e.q = Math.round(v.q);
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    addEvent(e); toast(f.name + " " + trim(v.n) + u + "を記録しました");
  });
}

// おやつの「袋を開けた」記録(k="to")。開けた日から次の袋を開けた日までにあげた数で、1袋が何回分か・何日もつかを逆算する(2026-12-05)
function askTreatOpen(fid) {
  const f = state.foodMap[fid], u = f.unit;
  askForm(f.name + " の" + u + "を開けた", [
    { name: "note", type: "note", help: "新しい" + u + "を開けたときに押します。いま使っている" + u + "を開けた日が分かれば、日時を直して入れてください(前の" + u + "の開けた日も、日時を直して足せます)。2つ以上入れると、1" + u + "が何" + useOf(f) + "分かが出ます。" },
    { name: "when", label: "開けた日時", type: "datetime-local", value: localDT(Date.now()) }],
  v => {
    const t = readDT(v.when);
    // 同じおやつを半日以内にも開けた記録があるときは、確かめる(押し間違いで逆算がずれないように。2026-12-05)
    const near = events.find(e => e && e.k === "to" && e.f === fid && Math.abs(e.t - t) < 12 * 3600000);
    if (near && !confirm("「" + f.name + "」は、" + mdText(near.t) + " " + new Date(near.t).getHours() + ":" + pad(new Date(near.t).getMinutes()) + " にも" + u + "を開けた記録があります。\nもう1つ足しますか?")) return;
    addEvent({ id: newId(), k: "to", t, f: fid });
    toast(f.name + " の" + u + "を開けた記録を入れました");
  });
}
// 開けた記録(to)と数え直し(tc)からの計算。{opens, unopened(null=買った記録が足りない), avgN, avgD, openLeft, openFr, days, bg, per, cycles}
// tc={f,ub(未開封の袋数),fr(開けている袋の残り・0〜1の目分量)}。開けた日が分からない袋(古い在庫)は、残りの目分量からおおよその回数を逆算する(推定)
function treatBags(f) {
  const ev = k => events.filter(e => e && e.k === k && e.f === f.fid && isFinite(e.t)).sort((a, b) => a.t - b.t);
  const opens = ev("to"), tcs = ev("tc"), tc = tcs.length ? tcs[tcs.length - 1] : null;
  if (!opens.length && !tc) return null;
  const DAY = 86400000;
  const eatBetween = (a, b) => state.treats.filter(x => x.f === f.fid && x.t >= a && x.t < b).reduce((s, x) => s + x.n, 0);
  const cyc = [];
  for (let i = 0; i + 1 < opens.length; i++) cyc.push({ n: eatBetween(opens[i].t, opens[i + 1].t), d: (opens[i + 1].t - opens[i].t) / DAY });
  const fr = tc ? Math.min(1, Math.max(0, Number(tc.fr) || 0)) : 0;
  if (tc && fr >= 0.1 && !opens.some(o => o.t <= tc.t)) {
    const firstAfter = opens.find(o => o.t > tc.t);
    if (firstAfter) cyc.push({ n: eatBetween(tc.t, firstAfter.t) / fr, d: (firstAfter.t - tc.t) / DAY / fr });
  }
  const good = cyc.filter(c => c.n > 0 && c.d > 0);
  const avgN = good.length ? good.reduce((s, c) => s + c.n, 0) / good.length : null;
  const avgD = good.length ? good.reduce((s, c) => s + c.d, 0) / good.length : null;
  const buys = events.filter(e => e && e.k === "tb" && e.f === f.fid && isFinite(e.t));
  const num = e => (Number(e.n) > 0 ? Number(e.n) : 1);
  const base = tc ? tc.t : -Infinity;
  const opensAfter = opens.filter(o => o.t > base);
  let unopened;
  if (tc) unopened = Math.max(0, (Number(tc.ub) || 0) + buys.filter(e => e.t > base).reduce((s, e) => s + num(e), 0) - opensAfter.length);
  else { const bought = buys.reduce((s, e) => s + num(e), 0); unopened = bought > 0 && bought >= opens.length ? bought - opens.length : null; }
  const lastOpen = opensAfter.length ? opensAfter[opensAfter.length - 1] : null;
  // 袋の大きさが違うとき(120g と 80g など)の逆算(2026-12-19・推定):数え直しがないときだけ、買った順に開けたものとして、
  // 開けた袋ごとの内容量(g)を当てはめ、1回の量(g)を出す。内容量が無い買った記録は、フードの「ふだんの内容量」で代える
  let perG = null, curBg = null, unopenedG = null, avgBags = [];
  if (!tc && opens.length) {
    const dflt = Number(f.gPerBag) > 0 ? Number(f.gPerBag) : null, bagList = [];
    buys.slice().sort((a, b) => a.t - b.t).forEach(e => { const g = Number(e.bg) > 0 ? Number(e.bg) : dflt; for (let k = 0; k < Math.max(1, Math.round(num(e))); k++) bagList.push(g); });
    let sg = 0, sn = 0, ok = cyc.length > 0;
    cyc.forEach((c, i) => { if (c.n > 0 && c.d > 0) { if (bagList[i] > 0) { sg += bagList[i]; sn += c.n; } else ok = false; } });
    if (ok && sn > 0) {
      perG = sg / sn; avgBags = bagList;
      curBg = bagList[opens.length - 1] > 0 ? bagList[opens.length - 1] : null;
      const rest = bagList.slice(opens.length);
      unopenedG = rest.every(g => g > 0) ? rest.reduce((s, g) => s + g, 0) : null;
    }
  }
  let openLeft = null, openFr = null;
  if (lastOpen) { if (avgN !== null) openLeft = Math.max(0, (perG && curBg ? curBg / perG : avgN) - eatBetween(lastOpen.t, Infinity)); }
  else if (tc) { if (fr > 0) { if (avgN !== null) openLeft = Math.max(0, fr * avgN - eatBetween(tc.t, Infinity)); else openFr = fr; } else openLeft = 0; }
  const bgs = buys.filter(e => Number(e.bg) > 0).map(e => Number(e.bg));
  const bg = bgs.length ? bgs.reduce((s, x) => s + x, 0) / bgs.length : (Number(f.gPerBag) > 0 ? Number(f.gPerBag) : null);
  let days = null;
  if (avgN !== null && (unopened === 0 || unopened) && openLeft !== null) days = Math.round((perG && unopenedG !== null ? unopenedG / perG * avgD / avgN : unopened * avgD) + openLeft * avgD / avgN);
  // 実績のもとになった袋の大きさ(g)。大きさが分かるときだけ(2026-12-22)
  const baseG = perG ? [...new Set(cyc.map((c, i) => c.n > 0 && c.d > 0 ? Math.round(avgBags[i]) : null).filter(x => x))] : [];
  return { baseG, curBg, opens: opens.length, unopened, avgN, avgD, openLeft, openFr, days, bg, per: perG || (bg && avgN ? bg / avgN : null), cycles: good.length, noOpen: !!tc && !lastOpen && fr === 0 };
}
// 「1袋あたり」の下に、どの大きさの袋の実績かと、いまの袋が違う大きさならその見込みを出す(2026-12-22・推定)
function bagBasisText(f, b) {
  if (!b.baseG.length) return "";
  let s = "\n" + b.baseG.map(g => fmtG(g) + "g").join("・") + "の" + f.unit + "の実績";
  if (b.curBg && b.per && !(b.baseG.length === 1 && b.baseG[0] === Math.round(b.curBg))) {
    const n = b.curBg / b.per;
    s += "\nいまの" + fmtG(b.curBg) + "gの" + f.unit + "なら約" + trim(Math.round(n)) + useOf(f) + "・約" + trim(Math.round(n * b.avgD / b.avgN)) + "日";
  }
  return s;
}
function treatBagsText(f, b) {
  // 行ごとに分けて返す(1行目=未開封・2行目=開けている袋・3行目=日数・最後=ひと言)。画面では1行目を大きく、あとを小さく出す
  const u = f.unit, w = useOf(f), L = [];
  L.push(b.unopened !== null ? "未開封 " + b.unopened + u : "買った記録が、開けた" + u + "の数より少ないです");
  let hint = "";
  if (b.noOpen) L.push("開けている" + u + "は なし");
  else if (b.openLeft !== null) L.push("開けている" + u + " あと約" + trim(Math.round(b.openLeft)) + w + "(推定)");
  else if (b.openFr !== null) L.push("開けている" + u + " 残り約" + Math.round(b.openFr * 100) + "%(目分量)");
  else L.push("開けている" + u + " あり");
  if (b.days !== null) L.push("全部で約" + b.days + "日分(推定)");
  else hint = "次の" + u + "を開けると、1" + u + "が何" + w + "分か分かります";
  return L.join("\n") + (hint ? "\n#" + hint : "");
}
// おやつの在庫の数え直し(k="tc")
function askTreatCount(fid) {
  const f = state.foodMap[fid], u = f.unit;
  const frs = [["0", "開けている" + u + "はない"], ["0.1", "約10%"], ["0.25", "約1/4"], ["0.33", "約1/3"], ["0.5", "約半分"], ["0.67", "約2/3"], ["0.75", "約3/4"], ["0.9", "ほぼ新しい"]];
  askForm(f.name + " の在庫を数え直す", [
    { name: "note", type: "note", help: "いまの在庫を数え直します。開けた日が分からない古い" + u + "は、ここで残りを目分量で入れると、次の" + u + "を開けたときに、1" + u + "が何" + useOf(f) + "かをおおよそ逆算します(推定)。この記録より前の「買った」「開けた」は、数に入りません。" },
    { name: "ub", label: "未開封の" + u + "の数", type: "number", step: "1", value: "0", required: true },
    { name: "fr", label: "開けている" + u + "の残り(目分量)", type: "select", options: frs, value: "0" },
    { name: "when", label: "数えた日時", type: "datetime-local", value: localDT(Date.now()) }],
  v => {
    const ub = Math.round(Number(v.ub));
    if (!(ub >= 0)) { toast("未開封の" + u + "の数を入れてください"); return; }
    addEvent({ id: newId(), k: "tc", t: readDT(v.when), f: fid, ub, fr: Number(v.fr) || 0 });
    toast(f.name + " の在庫を数え直しました");
  });
}

let treatKey = "";
function renderTreats() {
  const foods = state.foods.filter(f => f.type === "treat"), box = $("treatList");
  const key = JSON.stringify(foods.map(f => [f.fid, f.name, f.kcalUse, f.use, f.short]));
  if (key !== treatKey) {
    treatKey = key; box.innerHTML = "";
    if (!foods.length) { box.className = ""; box.appendChild(h("p", "note", "おやつは「フード」タブで登録します。")); }
    else box.className = "treat-grid";
    foods.forEach(f => {
      const b = h("button", "treat"); b.type = "button"; b.dataset.fid = f.fid;
      const left = h("span", "treat-left");
      left.appendChild(h("span", "treat-name", f.name));
      left.appendChild(h("small", null, f.kcalUse ? fmtG(f.kcalUse) + "kcal/" + useOf(f) : "kcal 仮(未入力)"));
      const right = h("span", "treat-right");
      right.appendChild(h("small", null, "今日")); right.appendChild(h("span", "treat-count"));
      b.append(left, right);
      b.addEventListener("click", () => { if (quickRepeat("tr" + f.fid)) return; addEvent({ id: newId(), k: "tr", t: Date.now(), f: f.fid, n: 1 }); toast(f.name + " を記録しました"); });
      const wrap = h("div", "treat-item"); wrap.appendChild(b);
      const bb = h("button", "outline small", "買った"); bb.type = "button"; bb.addEventListener("click", () => askTreatBuy(f.fid));
      const ob = h("button", "outline small", "袋を開けた"); ob.type = "button"; ob.addEventListener("click", () => askTreatOpen(f.fid));
      const cb = h("button", "outline small", "数え直す"); cb.type = "button"; cb.addEventListener("click", () => askTreatCount(f.fid));
      const brow = h("div", "treat-btns"); brow.append(bb, ob, cb); wrap.appendChild(brow);
      box.appendChild(wrap);
    });
  }
  const today = dayKey(Date.now());
  box.querySelectorAll(".treat").forEach(b => {
    const n = state.treats.filter(x => x.f === b.dataset.fid && dayKey(x.t) === today).reduce((a, x) => a + x.n, 0);
    const tc = b.querySelector(".treat-count"); tc.textContent = n + useOf(state.foodMap[b.dataset.fid]); tc.classList.toggle("has", n >= 1);
  });
}

/* フードタブ */
function renderFoods() {
  const box = $("foodList"); box.innerHTML = "";
  const pend = presetsPending();
  if (pend.length) {
    const pc = h("section", "card");
    pc.appendChild(h("div", "card-title", "教えてもらったデータを入れる"));
    pc.appendChild(h("p", "note", pend.map(p => p.name).join("、") + "\nの公式サイトの成分・原材料・カロリーを、まとめて入れます。\nキャネットの1袋あたりのカロリーは「約350kcal/100g × 2700g」で計算した推定です。\n入れてある値段・購入先・いつもの量は消しません。"));
    const pb = h("button", "primary wide", "まとめて入れる"); pb.type = "button"; pb.addEventListener("click", applyPresets); pc.appendChild(pb);
    box.appendChild(pc);
  }
  for (const f of state.foods) {
    const c = h("section", "card food");
    const head = h("div", "food-head");
    head.appendChild(h("span", "food-name", f.name));
    head.appendChild(h("span", "chip-type t-" + f.type, TYPE_LABEL[f.type] || f.type));
    c.appendChild(head);
    const rows = [];
    if (f.maker) rows.push(["メーカー", f.maker]);
    const pend = h("span", "tag-kari", "仮");
    // 在庫(2026-11-29)。おやつは数えない
    if (f.type === "pate") rows.push(["在庫", state.stockSet ? "未開封 " + Math.floor(Math.max(0, state.stock) / U) + "袋" + (state.stock > 0 && state.stock % U ? "\n開けている袋 " + fmtBag(state.stock % U) : "") : null]);
    else if (isG(f.type)) { const i = dryInfo(f, Date.now()); rows.push(["在庫", i.set ? stockText(f, i.g) : null]); }
    else {
      rows.push(["在庫", treatStockText(f) || "数えていません(「袋を開けた」を記録すると数えます)"]);
      const tbg = treatBags(f);
      if (tbg && tbg.avgN !== null) rows.push(["1" + f.unit + "あたり(実績・推定)", "約" + trim(Math.round(tbg.avgN)) + useOf(f) + "・約" + trim(Math.round(tbg.avgD)) + "日" + (tbg.per ? "・1" + useOf(f) + " 約" + trim(Math.round(tbg.per * 10) / 10) + "g" : "") + bagBasisText(f, tbg)]);
    }
    if (f.short) rows.push(["短い名前", f.short]);
    if (f.type === "treat" && f.gPerBag) rows.push(["ふだんの1" + f.unit, fmtG(f.gPerBag) + "g"]);
    if (f.type === "treat" && f.gUse) rows.push(["1" + useOf(f) + "の量", fmtG(f.gUse) + "g"]);
    if (f.type === "treat") rows.push(["1" + useOf(f) + "あたり", f.kcalUse ? fmtG(f.kcalUse) + "kcal" : null]);
    else {
      rows.push(["1" + f.unit, f.gPerBag ? fmtG(f.gPerBag) + "g" : null]);
      rows.push(["1" + f.unit + "あたり", f.kcalBag ? fmtG(f.kcalBag) + "kcal" : null]);
    }
    const price = f.type === "pate" ? state.settings.price : f.price;
    rows.push([f.type === "pate" ? "1" + f.unit + "の値段(税込)" : "登録した1" + f.unit + "の値段(税込)", price ? fmtPrice(price) + "円" + (f.type === "pate" ? "(前回の購入価格)" : "") : null]);
    if (f.shop) rows.push(["登録した購入先", f.shop]);
    if (f.bought) rows.push(["登録した購入日", f.bought.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, "$1年$2月$3日")]);
    // 在庫の行の色:足りているとき=緑・少ないとき=赤・分からないとき=黄(2026-12-04)。おやつは3日分未満、パテ・ドライ・ウェットは「在庫の知らせ」と同じ基準
    let stockCls = " stock-none";
    { const sv = (rows.find(x => x[0] === "在庫") || [])[1];
      if (sv && f.type === "pate") stockCls = state.stockSet && limitUnits() > 0 && state.stock <= state.settings.alertDays * limitUnits() ? " stock-low" : " stock-ok";
      else if (sv && isG(f.type)) stockCls = dryInfo(f, Date.now()).alert ? " stock-low" : " stock-ok";
      else if (sv && f.type === "treat") { const ts = treatBags(f) || treatStock(f) || treatStockG(f); if (ts) stockCls = ts.days !== null && ts.days < 3 ? " stock-low" : " stock-ok"; } }
    rows.forEach(([lab, val]) => {
      const r = h("div", "food-row" + (lab === "在庫" ? " stock-row" + stockCls : "")); r.appendChild(h("span", "food-lab", lab));
      const v = h("span", "food-val"); if (val === null) { v.textContent = "未入力 "; if (lab === "1" + f.unit + "あたり" || lab === "1" + useOf(f) + "あたり") v.appendChild(pend.cloneNode(true)); } else if (lab === "在庫" && typeof val === "string" && val.indexOf("数えていません") === 0) { v.textContent = "数えていません"; v.appendChild(h("small", "stock-hint", "(「袋を開けた」を記録すると数えます)")); } else if (lab === "在庫" && typeof val === "string" && val.indexOf("\n") >= 0) { val.split("\n").forEach((ln, i) => { if (i === 0) v.appendChild(document.createTextNode(ln)); else if (ln[0] === "#") v.appendChild(h("small", "stock-hint", ln.slice(1))); else v.appendChild(h("div", "stock-sub", ln)); }); } else if (typeof val === "string" && val.indexOf("\n") >= 0 && lab.indexOf("(実績・推定)") >= 0) { val.split("\n").forEach((ln, i) => v.appendChild(i === 0 ? document.createTextNode(ln) : h("small", "shop-sub", ln))); } else v.textContent = val;
      r.appendChild(v); c.appendChild(r);
    });
    // 店ごとの値段(1袋(個)の平均。買った記録の値段と購入先から。2026-11-29)
    const sp = shopPrices(f);
    if (sp.length) {
      c.appendChild(h("div", "memo-lab", "店ごとの値段(買った記録の1" + f.unit + "の平均・税込)" + (sp[0].byG ? "・安い順は100gあたり" : "")));
      sp.forEach((g, i) => {
        const r = h("div", "food-row"); r.appendChild(h("span", "food-lab shop-lab", g.shop));
        const md = new Date(g.last), v = h("span", "food-val", fmtPrice(g.avg) + "円");
        if (sp.length > 1 && i === 0) v.appendChild(h("span", "cheap", "いちばん安い"));
        // 何グラムの袋を買ったか(買った記録の内容量。2026-12-19)
        if (g.sizes && g.sizes.length) v.appendChild(h("small", "shop-sub", g.sizes.sort((a, b) => a - b).join("g・") + "g入り"));
        if (g.g100 !== null) v.appendChild(h("small", "shop-sub", "100gあたり " + fmtPrice(g.g100) + "円"));
        v.appendChild(h("small", "shop-sub", g.n + "回買った・最後 " + (md.getMonth() + 1) + "/" + md.getDate()));
        r.appendChild(v);
        c.appendChild(r);
      });
    }
    const nl2 = NUTR.filter(n => f.n && f.n[n.k] != null).map(n => n.name + " " + f.n[n.k] + "%");
    if (f.ingredients || f.analysis || nl2.length) {
      const dt = h("details", "food-detail"); dt.appendChild(h("summary", null, "原材料・成分"));
      if (nl2.length) { dt.appendChild(h("div", "memo-lab", "成分の数字(100gあたり)")); dt.appendChild(h("div", "memo-val", nl2.join("、"))); }
      if (f.ingredients) { dt.appendChild(h("div", "memo-lab", "原材料")); dt.appendChild(h("div", "memo-val", f.ingredients)); }
      if (f.analysis) { dt.appendChild(h("div", "memo-lab", "成分")); dt.appendChild(h("div", "memo-val", f.analysis)); }
      c.appendChild(dt);
    }
    if (f.type === "pate") c.appendChild(h("p", "note", "今日タブの在庫・コストの計算とつながっています(カロリーは1袋あたりのkcalで計算)"));
    if (f.type !== "treat" && !f.kcalBag) c.appendChild(h("p", "note warn-note", "1" + f.unit + "あたりのカロリーは、公式サイトの値を見て入力してください。入力するまで「仮」です。"));
    if (f.type === "treat" && !f.kcalUse) c.appendChild(h("p", "note warn-note", "1" + useOf(f) + "あたりのカロリーを入力するまで「仮」です。"));
    const eb = h("button", "outline small", "編集"); eb.type = "button"; eb.addEventListener("click", () => askFood(f));
    c.appendChild(eb);
    box.appendChild(c);
  }
}
// 買った記録を {shop, p(1袋(個)の値段), q(袋(個)の数), t, amt(払った円)} の形に。パテ=b(以前からある在庫も)・ドライ/ウェット=db・おやつ=tb
function buyRows(fid) {
  const out = [];
  for (const e of events) {
    if (!e || !isFinite(e.t)) continue;
    let q = null;
    if (fid === "pate" && e.k === "b" && e.u > 0) q = e.u / U;
    else if (e.k === "db" && e.f === fid && e.g > 0) { const f = state.foodMap[fid]; q = f && f.gPerBag ? e.g / f.gPerBag : null; }
    else if (e.k === "tb" && e.f === fid) q = Number(e.n) > 0 ? Number(e.n) : 1;
    if (q === null) continue;
    const p = Number(e.p) > 0 ? Number(e.p) : null;
    out.push({ shop: e.shop || "", p, q, t: e.t, amt: p ? p * q : 0, bg: e.k === "tb" && Number(e.bg) > 0 ? Number(e.bg) : (e.k === "db" && e.g > 0 && q ? e.g / q : 0) });
  }
  return out;
}
// 店ごとの1袋(個)の平均の値段(買った数で重みづけ)。安い順
function shopPrices(f) {
  const by = {};
  buyRows(f.fid).forEach(r => {
    if (!r.shop || !r.p) return;
    const g = by[r.shop] = by[r.shop] || { shop: r.shop, sum: 0, q: 0, n: 0, last: 0, gYen: 0, gG: 0, gAll: true };
    g.sum += r.p * r.q; g.q += r.q; g.n++; g.last = Math.max(g.last, r.t);
    if (r.bg > 0) { g.gYen += r.p * r.q; g.gG += r.bg * r.q; (g.sizes = g.sizes || []).includes(Math.round(r.bg)) || g.sizes.push(Math.round(r.bg)); } else g.gAll = false;
  });
  // 袋の大きさが違う買い物は、100gあたりの値段で比べる(全部の店に内容量があるときだけ。2026-12-19)
  const list = Object.values(by).map(g => Object.assign(g, { avg: g.sum / g.q, g100: g.gAll && g.gG > 0 ? g.gYen / g.gG * 100 : null }));
  const byG = list.length > 1 && list.every(g => g.g100 !== null);
  list.forEach(g => { g.byG = byG; });
  return list.sort((a, b) => byG ? a.g100 - b.g100 : a.avg - b.avg);
}
// 月ごとの出費の集計(月ごとの出費の表と、月のまとめで使う。2026-12-05)
const monthKey = ts => { const d = new Date(ts); return d.getFullYear() + "-" + pad(d.getMonth() + 1); };
function spendByMonth(months) {
  const sum = {}; months.forEach(m => sum[m] = { wet: 0, dry: 0, treat: 0, goods: 0, vet: 0 });
  const ym = monthKey;
  const col = f => f.type === "pate" || f.type === "wet" ? "wet" : f.type === "dry" ? "dry" : "treat";
  const fids = Object.keys(state.foodMap);
  events.forEach(e => { if (e && (e.k === "db" || e.k === "tb") && e.f && !fids.includes(e.f)) fids.push(e.f); }); // 消したフードの買い物も入れる
  fids.forEach(fid => {
    const f = state.foodMap[fid] || { type: (events.find(e => e && e.f === fid && e.k === "tb") ? "treat" : "dry") };
    buyRows(fid).forEach(r => { const s = sum[ym(r.t)]; if (s) s[col(f)] += r.amt; });
  });
  events.forEach(e => { if (e && e.k === "gb" && !e.ud && Number(e.p) > 0) { const s = sum[ym(e.t)]; if (s) s.goods += Number(e.p) * (Number(e.n) > 0 ? Number(e.n) : 1); } }); // 猫砂・猫草(2026-12-04)
  events.forEach(e => { if (e && e.k === "vt" && Number(e.cost) > 0) { const s = sum[ym(e.t)]; if (s) s.vet += Number(e.cost); } });
  return sum;
}
// 月ごとの出費(買った金額。値段を入れていない買い物は入らない)(2026-11-29)
function renderSpend() {
  const t = $("spendTable"); t.innerHTML = "";
  const now = new Date(), months = [];
  for (let i = 0; i < 6; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push(d.getFullYear() + "-" + pad(d.getMonth() + 1)); }
  const sum = spendByMonth(months);
  const head = h("div", "krow khead");
  ["月", "ウェット", "ドライ", "おやつ", "日用品", "通院", "合計"].forEach(x => head.appendChild(h("span", null, x)));
  t.appendChild(head);
  const yen = n => Math.round(n).toLocaleString("ja-JP");
  months.forEach(m => {
    const s = sum[m], row = h("div", "krow");
    row.appendChild(h("span", null, Number(m.slice(5)) + "月"));
    ["wet", "dry", "treat", "goods", "vet"].forEach(k => row.appendChild(h("span", null, yen(s[k]))));
    const tot = h("span", "ktot", yen(s.wet + s.dry + s.treat + s.goods + s.vet)); tot.appendChild(h("small", "kunit", "円"));
    row.appendChild(tot); t.appendChild(row);
  });
}
// 値上がりのグラフ(商品ごとの、買ったときの1袋(個・パック)の値段の推移)(2026-12-04)
let priceSel = "";
function priceSeries() {
  const out = [];
  Object.values(state.foodMap).forEach(f => {
    const pts = [];
    events.forEach(e => {
      if (!e || !isFinite(e.t) || !(Number(e.p) > 0)) return;
      if (f.fid === "pate" ? (e.k === "b" && e.u > 0) : ((e.k === "db" && e.f === f.fid && e.g > 0) || (e.k === "tb" && e.f === f.fid))) {
        const cap = e.k === "db" ? Number(f.gPerBag) : Number(e.bg), per = e.k === "tb" ? Number(e.q) : 0;
        pts.push({ t: e.t, p: Number(e.p), cap: cap > 0 ? cap : 0, per: per > 0 ? per : 0 });
      }
    });
    pts.sort((x, y) => x.t - y.t);
    if (pts.length) out.push({ key: "f:" + f.fid, name: f.name, pts, capLabel: "1kg(1000g)あたり", capMul: 1000, perLabel: "1" + (f.type === "treat" && f.use ? f.use : "個") + "あたり" });
  });
  ((goodsCache && goodsCache.list) || []).forEach(g => {
    const grass = g.def.type === "grass", capu = g.def.capu || "";
    const pts = g.buys.filter(b => Number(b.p) > 0).map(b => ({ t: b.t, p: Number(b.p), cap: !grass && Number(b.cap) > 0 ? Number(b.cap) : 0, per: grass && Number(b.per) > 0 ? Number(b.per) : 0 })).sort((a, b) => a.t - b.t);
    if (pts.length) out.push({ key: "g:" + g.gid, name: g.def.name, pts, capLabel: "1" + (capu || "単位") + "あたり", capMul: 1, perLabel: "1個あたり" });
  });
  return out;
}
function priceSvg(pts) {
  const W = 340, H = 190, L = 44, R = 10, T = 12, B = 24;
  let t0 = pts[0].t, t1 = pts[pts.length - 1].t; if (t1 - t0 < DAY) { t0 -= 7 * DAY; t1 += 7 * DAY; }
  let lo = Math.min(...pts.map(x => x.p)), hi = Math.max(...pts.map(x => x.p)); const pad2 = Math.max((hi - lo) * 0.15, hi * 0.03, 1); lo -= pad2; hi += pad2;
  const X = t => L + (t - t0) / (t1 - t0) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.setAttribute("class", "wchart");
  const add = (tag, attrs, text) => { const e = document.createElementNS(ns, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; svg.appendChild(e); return e; };
  for (let i = 0; i <= 3; i++) { const v = lo + (hi - lo) * i / 3, y = Y(v); add("line", { x1: L, x2: W - R, y1: y, y2: y, stroke: "#eadcc4", "stroke-width": 1 }); add("text", { x: L - 4, y: y + 4, "text-anchor": "end", "font-size": 10, fill: "#8a6a42" }, (hi - lo < 20 ? v.toFixed(1) : Math.round(v).toLocaleString("ja-JP"))); }
  add("polyline", { points: pts.map(x => X(x.t).toFixed(1) + "," + Y(x.p).toFixed(1)).join(" "), fill: "none", stroke: "#c27803", "stroke-width": 2.5, "stroke-linejoin": "round" });
  pts.forEach(x => add("circle", { cx: X(x.t), cy: Y(x.p), r: 3.5, fill: "#fff", stroke: "#b26a00", "stroke-width": 2 }));
  const dl = ts => { const d = new Date(ts); return d.getFullYear() % 100 + "/" + (d.getMonth() + 1) + "/" + d.getDate(); };
  add("text", { x: L, y: H - 6, "font-size": 10, fill: "#8a6a42" }, dl(pts[0].t));
  add("text", { x: W - R, y: H - 6, "text-anchor": "end", "font-size": 10, fill: "#8a6a42" }, dl(pts[pts.length - 1].t));
  return svg;
}
let priceMode = "bag";
function renderPriceChart() {
  const box = $("priceBody"); if (!box) return; box.innerHTML = "";
  const all = priceSeries();
  if (!all.length) { box.appendChild(h("p", "note", "「買った」に値段を入れた記録が出てくると、ここに値段の推移が出ます。")); return; }
  if (!all.some(x => x.key === priceSel)) priceSel = all[0].key;
  const mkSel = (opts, val, fn) => { const s = document.createElement("select"); s.className = "price-sel"; opts.forEach(([v, tx]) => { const o = document.createElement("option"); o.value = v; o.textContent = tx; if (v === val) o.selected = true; s.appendChild(o); }); s.addEventListener("change", () => fn(s.value)); return s; };
  box.appendChild(mkSel(all.map(x => [x.key, x.name]), priceSel, v => { priceSel = v; renderPriceChart(); }));
  const cur = all.find(x => x.key === priceSel);
  const modes = [["bag", "1袋(個・パック)の値段"]];
  if (cur.pts.some(x => x.cap)) modes.push(["cap", cur.capLabel + "の値段"]);
  if (cur.pts.some(x => x.per)) modes.push(["per", cur.perLabel + "の値段"]);
  if (!modes.some(m => m[0] === priceMode)) priceMode = "bag";
  if (modes.length > 1) { const s = mkSel(modes, priceMode, v => { priceMode = v; renderPriceChart(); }); s.style.marginTop = "8px"; box.appendChild(s); }
  const val = x => priceMode === "cap" ? (x.cap ? x.p / x.cap * cur.capMul : null) : priceMode === "per" ? (x.per ? x.p / x.per : null) : x.p;
  const pts = cur.pts.map(x => ({ t: x.t, p: val(x) })).filter(x => x.p !== null && isFinite(x.p));
  const yen = n => Math.round(n * 100) / 100 === Math.round(n) ? Math.round(n).toLocaleString("ja-JP") : n.toFixed(2);
  if (!pts.length) { box.appendChild(h("p", "note", "この見方には、内容量(入り数)を入れた買った記録が必要です。")); return; }
  const first = pts[0], last = pts[pts.length - 1];
  box.appendChild(priceSvg(pts));
  let msg = "買った記録 " + pts.length + "件。最初 " + yen(first.p) + "円 → 最新 " + yen(last.p) + "円";
  if (pts.length > 1) { const d = last.p - first.p, pc = d / first.p * 100; msg += "(" + (d > 0 ? "+" : "") + yen(d) + "円・" + (d > 0 ? "+" : "") + pc.toFixed(1) + "%" + (d > 0 ? "の値上がり" : d < 0 ? "の値下がり" : "") + ")"; }
  box.appendChild(h("p", "note", msg));
  const skipped = cur.pts.length - pts.length;
  if (skipped > 0) box.appendChild(h("p", "note", "内容量(入り数)が入っていない買った記録 " + skipped + "件は、この見方には出ません。日用品の「購入の記録」や履歴の「直す」で内容量を足せます。"));
  box.appendChild(h("p", "note", "税込の値段です。店や内容量が違うと値段も変わるので、目安として見てください。"));
}
function askFood(f) {
  if (f) return askFoodFields(f.type, f);
  const cnt = ty => state.foods.filter(x => x.type === ty).length;
  const opt = ty => [ty, TYPE_LABEL[ty] + (cnt(ty) >= 4 ? "(4種類まで)" : "")];
  askForm("フードを登録する", [{ name: "type", label: "種類", type: "select", options: [opt("dry"), opt("wet"), ["treat", "おやつ"]], value: "dry" }], v => {
    if (v.type !== "treat" && cnt(v.type) >= 4) { toast(TYPE_LABEL[v.type] + "は4種類までです"); return; }
    setTimeout(() => askFoodFields(v.type, null), 50);
  });
}
function askFoodFields(type, f) {
  const fields = [{ name: "name", label: "商品名", type: "text", value: f ? f.name : "", required: true },
    { name: "maker", label: "メーカー名(任意)", type: "text", value: f && f.maker || "" }];
  fields.push({ name: "short", label: "短い名前(任意)", help: "「今日の記録」の名前の欄に出す短い名前。空のときは、ドライ・ウェットは最初の空白までの名前(例:「キャネット チップ ミックス」→「キャネット」)・おやつは商品名のまま出します", type: "text", value: f && f.short || "" });
  if (type === "treat") {
    fields.push({ name: "use", label: "1回の呼び方", help: "今日タブのボタンを1回押すとあげたことになる単位。シーバのスティックなら「本」", type: "select", options: USE_WORDS.map(x => [x, x]), value: f && f.use || "回" });
    fields.push({ name: "kcalUse", label: "1回(1本など)あたりのカロリー(kcal)", help: "袋の裏を見て入力。空のあいだは「仮」と表示します", type: "number", step: "any", value: f && f.kcalUse || "" });
    fields.push({ name: "gPerBag", label: "ふだん買う1" + (f && f.unit || "袋") + "の内容量(g・任意)", help: "「買った」の画面の内容量に、最初から入れておく数。買った袋が違うときは、そのとき書き換えます", type: "number", step: "any", value: f && f.gPerBag || "" });
    fields.push({ name: "gUse", label: "1回(1本など)の量(g・任意)", help: "1回あげる量の目安。にぼしなら4本で約4g、など。入れると、買った記録の「1袋の内容量(g)」から残りのgと日数を推定します", type: "number", step: "any", value: f && f.gUse || "" });
  }
  else {
    if (type !== "pate") fields.push({ name: "unit", label: "数え方(買う・数える単位)", help: "袋ごとに数えるなら「袋」、缶やパウチなど1つずつなら「個」", type: "select", options: [["袋", "袋"], ["個", "個"]], value: f && f.unit || "袋" });
    fields.push({ name: "gPerBag", label: "1袋(個)のg数", type: "number", step: "any", value: f && f.gPerBag || "", required: isG(type) });
    fields.push({ name: "kcalBag", label: "1袋(個)あたりのカロリー(kcal)", help: "公式サイトの「1袋あたり」のカロリーを入力。空のあいだは「仮」と表示します", type: "number", step: "any", value: f && f.kcalBag || "" });
  }
  if (type !== "treat") {
    fields.push({ name: "_sec", label: "", type: "note", help: "成分の数字(100gあたり・%)。公式サイトの成分表を見て入れます。空でもかまいません(「栄養のチェック」で、その成分は判定されません)。袋の「成分」は最低保証値や最大値のことが多く、実際の値とはずれます。" });
    NUTR.forEach(n => fields.push({ name: n.k, label: n.name + "(%)", type: "number", step: "any", value: f && f.n && f.n[n.k] != null ? f.n[n.k] : "" }));
  }
  fields.push({ name: "price", label: "購入金額(1袋(個)の値段・税込・円)" + (type === "pate" ? "(前回の購入価格)" : ""), type: "number", step: "0.01", value: (type === "pate" ? state.settings.price : f && f.price) ? fmtPrice(type === "pate" ? state.settings.price : f.price) : "" });
  fields.push({ name: "shop", label: "購入先(任意)", type: "text", value: f && f.shop || "" });
  fields.push({ name: "bought", label: "購入日(任意)", type: "date", value: f && f.bought || "" });
  if (type === "pate") { // パテの在庫(「在庫を数え直す」と同じ。空なら変えない)
    const whole = state.stockSet ? Math.floor(state.stock / U) : "", cur = state.stockSet ? state.stock % U : 0;
    const rest = [[0, "なし"]]; [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].forEach(i => rest.push([i, fmtBag(i)]));
    fields.push({ name: "_stock", label: "", type: "note", help: "在庫(任意)。入れると、いまの在庫をこの数に置き換えます。空のままなら、在庫は変えません。別の値段の袋を足したいときは「今日」タブの「以前からある在庫を足す」を使ってください。" });
    fields.push({ name: "stockN", label: "未開封の袋 ○袋", type: "number", step: "1", value: whole });
    fields.push({ name: "stockR", label: "開けている袋の残り", type: "select", options: rest.map(([v, tx]) => [String(v), tx]), value: String(cur) });
  }
  fields.push({ name: "ingredients", label: "原材料(任意)", help: "袋や公式サイトの「原材料」をそのまま写してください", type: "textarea", value: f && f.ingredients || "" });
  fields.push({ name: "analysis", label: "成分(任意)", help: "粗たんぱく質・粗脂肪・水分など、袋や公式サイトの「成分」を写してください", type: "textarea", value: f && f.analysis || "" });
  askForm(f ? "フードを編集" : (TYPE_LABEL[type] + "を登録"), fields, v => {
    const e = { id: newId(), k: "fd", t: Date.now(), fid: f ? f.fid : newId(), type, name: v.name.trim() };
    ["gPerBag", "kcalBag", "kcalUse", "gUse", "price", "usual"].forEach(k => { if (v[k] > 0) e[k] = Math.round(v[k] * 100) / 100; });
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    if (v.maker && v.maker.trim()) e.maker = v.maker.trim();
    if (v.short && v.short.trim()) e.short = v.short.trim();
    if (type === "treat" && v.use && v.use !== "回") e.use = v.use;
    if (v.unit === "個") e.unit = "個";
    if (v.bought) e.bought = v.bought;
    if (v.ingredients && v.ingredients.trim()) e.ingredients = v.ingredients.trim();
    if (v.analysis && v.analysis.trim()) e.analysis = v.analysis.trim();
    if (type !== "treat") NUTR.forEach(n => { if (v[n.k] > 0) e[n.k] = Math.round(v[n.k] * 1000) / 1000; });
    else if (f && f.n) Object.assign(e, f.n); // おやつの成分の数字は、編集の画面に無いので引き継ぐ
    if (f && f.preset) e.preset = f.preset; // 「まとめて入れる」の印を引き継ぐ(名前を変えても再表示しない)
    if (type === "pate") { delete e.price; if (v.price > 0) saveSettings(Object.assign({}, state.settings, { price: Math.round(v.price * 100) / 100 })); }
    addEvent(e);
    if (type === "pate" && v.stockN !== null && v.stockN >= 0) { // 入れた在庫が今と違うときだけ、数え直しとして記録する
      const u = Math.floor(v.stockN) * U + Number(v.stockR);
      if (!state.stockSet || u !== state.stock) addEvent({ id: newId(), k: "r", t: Date.now() + 1, u });
    }
    toast("登録しました");
  }, f && f.type !== "pate" ? { onDelete: () => {
    if (!confirm("「" + f.name + "」を一覧から消します(これまでの記録は残ります)。よろしいですか?")) return;
    addEvent({ id: newId(), k: "fd", t: Date.now(), fid: f.fid, type: f.type, name: f.name, del: true }); toast("消しました");
  } } : null);
}

/* 履歴タブ */
function renderHistTab() {
  const today = dayKey(Date.now()), t = $("kcalTable"); t.innerHTML = "";
  // 種類ごとの列(カルカン やわらかパテも、ほかのウェットと同じ「ウェット」の列に入れる)
  const head = h("div", "krow khead");
  ["日", "ウェット", "ドライ", "おやつ", "合計"].forEach(x => head.appendChild(h("span", null, x)));
  t.appendChild(head);
  for (let i = 0; i < 14; i++) {
    const k = shiftKey(today, -i), c = kcalOfDay(k);
    const row = h("div", "krow");
    row.appendChild(h("span", null, keyLabel(k)));
    const kc = (n, cls, tag) => { const s = h("span", cls, String(r0(n))); s.appendChild(h("small", "kunit", "kcal")); if (tag) s.appendChild(h("small", "ktag", tag)); return s; };
    row.appendChild(kc(c.pate + c.wet));
    row.appendChild(kc(c.dry));
    row.appendChild(kc(c.treat));
    row.appendChild(kc(c.total, "ktot", c.unknown ? "仮" : c.est ? "推定" : ""));
    t.appendChild(row);
  }
  renderSpend();
  renderPriceChart();
  const L = $("evList"); L.innerHTML = "";
  const allList = events.filter(e => e && isFinite(e.t) && EV_TEXT[e.k]).slice().sort((a, b) => b.t - a.t);
  const list = allList.slice(0, histN);
  if (!list.length) L.appendChild(h("p", "note", "まだ記録がありません"));
  list.forEach(e => {
    const row = h("div", "evrow");
    const d = new Date(e.t);
    row.appendChild(h("span", "evtime", (d.getMonth() + 1) + "/" + d.getDate() + " " + d.getHours() + ":" + pad(d.getMinutes())));
    row.appendChild(h("span", "evtext", EV_TEXT[e.k](e) + (e.by ? "(" + e.by + ")" : "")));
    const bs = h("span", "ev-btns");
    if (e.k === "b") { const fx = h("button", "evdel", "直す"); fx.type = "button"; fx.addEventListener("click", () => editBuy(e)); bs.appendChild(fx); }
    else if (["gb", "gu", "gr"].includes(e.k)) { const fx = h("button", "evdel", "直す"); fx.type = "button"; fx.addEventListener("click", () => editGoodsEvent(e)); bs.appendChild(fx); }
    else if (["f", "d", "tr"].includes(e.k)) { const fx = h("button", "evdel", "直す"); fx.type = "button"; fx.addEventListener("click", () => editRecord(e)); bs.appendChild(fx); }
    const b = h("button", "evdel", "削除"); b.type = "button";
    b.addEventListener("click", () => deleteEvent(e));
    bs.appendChild(b); row.appendChild(bs); L.appendChild(row);
  });
  // 40件ずつ増やす(2026-12-02 ユーザー指示)
  if (allList.length > list.length) {
    const more = h("button", "outline small", "もっと見る(あと " + (allList.length - list.length) + " 件)"); more.type = "button";
    more.addEventListener("click", () => { histN += HIST_STEP; renderHistTab(); });
    L.appendChild(more);
  }
}
const HIST_STEP = 40; let histN = HIST_STEP; // 履歴タブの「最近の記録」の表示件数
const fname = id => (state.foodMap[id] && state.foodMap[id].name) || "(消したフード)";
// おやつの残り(推定。2026-12-04)。入り数(q)を入れた最初の買った記録から後の「買った数×入り数」の合計から、あげた数を引く。
// 1日の平均は直近14日(買ってから14日に満たなければその日数・3日未満は出さない)。入り数の無い買った記録・数え直しは反映されない
function treatStock(f) {
  const buys = events.filter(e => e && e.k === "tb" && e.f === f.fid && e.q > 0 && isFinite(e.t)).sort((a, b) => a.t - b.t);
  if (!buys.length) return null;
  const start = buys[0].t, now = Date.now(), DAY = 86400000;
  const bought = buys.reduce((a, e) => a + (Number(e.n) > 0 ? Number(e.n) : 1) * e.q, 0);
  const eaten = state.treats.filter(x => x.f === f.fid && x.t >= start).reduce((a, x) => a + x.n, 0);
  const left = Math.max(0, bought - eaten);
  const span = Math.min(14, (now - start) / DAY);
  let days = null;
  if (span >= 3 && left > 0) {
    const e14 = state.treats.filter(x => x.f === f.fid && x.t >= now - span * DAY).reduce((a, x) => a + x.n, 0);
    if (e14 > 0) days = Math.round(left / (e14 / span));
  }
  return { bought, eaten, left, days, over: bought - eaten < 0 };
}
// 入り数が無いとき、1回の量(g)と買った記録の内容量(g)から、gで数える(2026-12-04)
function treatStockG(f) {
  if (!(f.gUse > 0)) return null;
  const buys = events.filter(e => e && e.k === "tb" && e.f === f.fid && e.bg > 0 && isFinite(e.t)).sort((a, b) => a.t - b.t);
  if (!buys.length) return null;
  const start = buys[0].t, now = Date.now(), DAY = 86400000;
  const bought = buys.reduce((a, e) => a + (Number(e.n) > 0 ? Number(e.n) : 1) * e.bg, 0);
  const eatenN = state.treats.filter(x => x.f === f.fid && x.t >= start).reduce((a, x) => a + x.n, 0);
  const left = Math.max(0, bought - eatenN * f.gUse);
  const span = Math.min(14, (now - start) / DAY);
  let days = null;
  if (span >= 3 && left > 0) {
    const n14 = state.treats.filter(x => x.f === f.fid && x.t >= now - span * DAY).reduce((a, x) => a + x.n, 0);
    if (n14 > 0) days = Math.round(left / (n14 * f.gUse / span));
  }
  return { left, times: left / f.gUse, days, over: bought - eatenN * f.gUse < 0 };
}
function treatStockText(f) {
  const bg = treatBags(f); if (bg) return treatBagsText(f, bg);
  const s = treatStock(f);
  if (!s) {
    const g = treatStockG(f); if (!g) return null;
    let tx = "あと約" + trim(Math.round(g.left)) + "g(約" + trim(Math.round(g.times)) + useOf(f) + "分・推定)";
    if (g.days !== null) tx += "・約" + g.days + "日分";
    if (g.over) tx += "(買った記録より多くあげています)";
    return tx;
  }
  const w = useOf(f);
  let tx = "あと約" + trim(Math.round(s.left)) + w + "(推定)";
  if (s.days !== null) tx += "・約" + s.days + "日分";
  if (s.over) tx += "(買った記録より多くあげています)";
  return tx;
}
// おやつを買った記録の追記:「・100g入り・50本入り・1本あたり11.6円」(入っている数と値段があるときだけ1つあたりの値段も出す。2026-12-04)
function tbExtra(e) {
  const w = useOf(state.foodMap[e.f]), out = [];
  if (e.bg > 0) out.push(trim(e.bg) + "g入り");
  if (e.q > 0) {
    out.push(e.q + w + "入り");
    if (e.p > 0) out.push("1" + w + "あたり " + fmtPrice(Math.round(e.p / e.q * 100) / 100) + "円");
  }
  return out.length ? "・" + out.join("・") : "";
}
const gText = (id, g) => { const f = state.foodMap[id], c = wetCount(f, g); return c === null ? fmtG(g) + "g" : trim(c) + f.unit + "(" + fmtG(g) + "g)"; };
const EV_TEXT = {
  f: e => fname("pate") + " " + fmtBag(e.u),
  b: e => fname("pate") + (e.front ? " 以前からある在庫を足した " : " を買った ") + fmtBag(e.u) + (e.p ? "(1袋 " + fmtPrice(e.p) + "円・税込)" : "") + (e.shop ? "・" + e.shop : ""),
  r: e => fname("pate") + " の在庫を数え直し 未開封" + Math.floor(e.u / U) + "袋" + (e.u % U ? "＋開けている袋 " + fmtBag(e.u % U) : ""),
  d: e => fname(e.f) + " " + fmtG(e.g) + "g(" + (e.m === "e" ? "目分量・推定" : "計量") + ")",
  db: e => fname(e.f) + " を買った " + gText(e.f, e.g) + (e.p ? "(1" + unitOfFood(e.f) + " " + fmtPrice(e.p) + "円・税込)" : "") + (e.shop ? "・" + e.shop : ""),
  to: e => fname(e.f) + " の" + unitOfFood(e.f) + "を開けた",
  tc: e => fname(e.f) + " の在庫を数え直し 未開封" + (e.ub || 0) + unitOfFood(e.f) + "・開けている" + unitOfFood(e.f) + (Number(e.fr) > 0 ? " 約" + Math.round(e.fr * 100) + "%" : "なし"),
  tb: e => fname(e.f) + " を買った " + trim(e.n || 1) + unitOfFood(e.f) + (e.p ? "(1" + unitOfFood(e.f) + " " + fmtPrice(e.p) + "円・税込)" : "") + (e.shop ? "・" + e.shop : "") + tbExtra(e),
  dr: e => fname(e.f) + " の在庫を数え直し " + gText(e.f, e.g),
  tr: e => fname(e.f) + " " + (e.n || 1) + useOf(state.foodMap[e.f]),
  wt: e => "体重 " + fmtKg(e.w) + "(" + (Array.isArray(e.rows) && e.rows.length > 1 ? e.rows.length + "回の平均" : "抱っこ−人だけ") + ")",
  bc: e => (e.who === "dr" ? "Dr.の評価 " : "私たちの評価 ") + e.s + " / 9",
  vt: e => "通院 " + (e.hospital || "") + (e.what ? "・" + e.what : "") + (e.cost > 0 ? "(" + Math.round(e.cost).toLocaleString("ja-JP") + "円)" : "")
};

/* 入力用の小さな画面(複数の項目) */
let dlg2Handler = null;
function askForm(title, fields, onOk, opts) {
  opts = opts || {};
  $("dlg2Title").textContent = title;
  const box = $("dlg2Fields"); box.innerHTML = "";
  const inputs = {};
  fields.forEach(f => {
    const lab = h("label", "field"); lab.appendChild(document.createTextNode(f.label));
    if (f.help) lab.appendChild(h("small", null, f.help));
    if (f.type === "note") { box.appendChild(h("p", "note", f.help)); return; }
    let inp;
    if (f.type === "select") { inp = document.createElement("select"); f.options.forEach(([v, t]) => { const o = document.createElement("option"); o.value = v; o.textContent = t; inp.appendChild(o); }); }
    else if (f.type === "textarea") { inp = document.createElement("textarea"); inp.rows = 3; }
    else { inp = document.createElement("input"); inp.type = f.type || "text"; if (f.type === "number") { inp.inputMode = "decimal"; inp.step = f.step || "any"; inp.min = "0"; } }
    if (f.value !== undefined && f.value !== null) inp.value = f.value;
    if (f.required) inp.required = true;
    if (f.list && f.list.length) { const dl = document.createElement("datalist"); dl.id = "dl-" + f.name; f.list.forEach(x => { const o = document.createElement("option"); o.value = x; dl.appendChild(o); }); lab.appendChild(dl); inp.setAttribute("list", dl.id); }
    lab.appendChild(inp); box.appendChild(lab); inputs[f.name] = { inp, f };
  });
  $("dlg2Del").hidden = !opts.onDelete;
  const dlg = $("dlg2");
  $("dlg2Del").onclick = () => dlg.close("del");
  dlg.onclose = null;
  if (dlg2Handler) dlg.removeEventListener("close", dlg2Handler);
  dlg2Handler = () => { // この画面ぶんだけ1回だけ動く(前の画面の閉じる合図と混ざらないように)
    dlg.removeEventListener("close", dlg2Handler); dlg2Handler = null;
    if (dlg.returnValue === "del" && opts.onDelete) { opts.onDelete(); return; }
    if (dlg.returnValue !== "ok") return;
    const v = {};
    for (const k of Object.keys(inputs)) {
      const { inp, f } = inputs[k];
      if (f.type === "number") { const n = parseFloat(inp.value); v[k] = isFinite(n) ? n : null; } else v[k] = inp.value;
    }
    onOk(v);
  };
  dlg.addEventListener("close", dlg2Handler);
  dlg.returnValue = "cancel";
  dlg.showModal();
}

/* タブの切り替え */
function showTab(name) {
  document.querySelectorAll(".tab").forEach(t => { t.hidden = t.id !== "tab-" + name; });
  document.querySelectorAll("#nav button").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
  window.scrollTo(0, 0);
}

/* ---------- 愛猫タブ(基本情報・体重・体型・目安カロリー) ---------- */
const DAY = 86400000;
const dateStr = ts => { const d = new Date(ts); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
// 日付(yyyy-mm-dd)→時刻。今日ならいま、それ以外はその日の昼12時
function strToTs(s) {
  if (!s) return Date.now();
  if (s === dateStr(Date.now())) return Date.now();
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d, 12).getTime();
}
const SEX = { m: "オス", f: "メス" }, NEUT = { y: "済み", n: "まだ" };
const fmtKg = w => (Math.round(w * 100) / 100).toFixed(2).replace(/0$/, "") + "kg";

function ageText(birth) {
  if (!birth) return null;
  const [y, m, d] = birth.split("-").map(Number), n = new Date();
  let months = (n.getFullYear() - y) * 12 + (n.getMonth() + 1 - m);
  if (n.getDate() < d) months--;
  if (months < 0) return null;
  const yy = Math.floor(months / 12), mm = months % 12;
  return (yy ? yy + "歳" : "") + mm + "か月";
}
const meanOf = a => a.reduce((s, x) => s + x, 0) / a.length;
// 体重の測定1回分(抱っこ−人だけ の平均)
function weightFromRows(rows) {
  const diffs = rows.map(r => r.a - r.b);
  return { diffs, w: meanOf(diffs) };
}
// 時刻 T の「その前1週間の平均」
function weekMean(T) {
  const ps = state.weights.filter(p => p.t <= T && p.t > T - 7 * DAY);
  return ps.length ? meanOf(ps.map(p => p.w)) : null;
}
// いまの体重(直近1週間の平均。なければ最後の測定)
function currentWeight() {
  if (!state.weights.length) return null;
  const m = weekMean(Date.now());
  return m !== null ? m : state.weights[state.weights.length - 1].w;
}
function targetKcalImpl() {
  const s = state.settings;
  if (s.kcalVet > 0) return { kcal: s.kcalVet, vet: true };
  const w = currentWeight();
  if (w === null) return null;
  return { kcal: 70 * Math.pow(w, 0.75) * s.coef, vet: false, w };
}

function weightChart(now) {
  const pts = state.weights.filter(p => p.t >= now - 90 * DAY);
  if (!pts.length) return null;
  const W = 340, H = 190, L = 38, R = 10, T = 12, B = 24;
  const t0 = Math.min(pts[0].t, now - 14 * DAY), t1 = now;
  const goal = Number(state.cat.goal) > 0 ? Number(state.cat.goal) : null;
  const means = [];
  pts.forEach(p => means.push({ t: p.t, m: weekMean(p.t) }));
  const all = pts.map(p => p.w).concat(means.map(x => x.m), goal ? [goal] : []);
  let lo = Math.min(...all) - 0.2, hi = Math.max(...all) + 0.2;
  if (hi - lo < 0.6) { const c = (hi + lo) / 2; lo = c - 0.3; hi = c + 0.3; }
  const X = t => L + (t - t0) / (t1 - t0) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg"); svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.setAttribute("class", "wchart");
  const add = (tag, attrs, text) => { const e = document.createElementNS(ns, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text != null) e.textContent = text; svg.appendChild(e); return e; };
  for (let i = 0; i <= 3; i++) {
    const v = lo + (hi - lo) * i / 3, y = Y(v);
    add("line", { x1: L, x2: W - R, y1: y, y2: y, stroke: "#eadcc4", "stroke-width": 1 });
    add("text", { x: L - 4, y: y + 4, "text-anchor": "end", "font-size": 10, fill: "#8a6a42" }, v.toFixed(2));
  }
  if (goal) {
    add("line", { x1: L, x2: W - R, y1: Y(goal), y2: Y(goal), stroke: "#c27803", "stroke-width": 1.5, "stroke-dasharray": "5 4" });
    add("text", { x: W - R, y: Y(goal) - 3, "text-anchor": "end", "font-size": 10, fill: "#c27803" }, "目標 " + goal + "kg");
  }
  add("polyline", { points: means.map(x => X(x.t).toFixed(1) + "," + Y(x.m).toFixed(1)).join(" "), fill: "none", stroke: "#1e8e3e", "stroke-width": 2.5, "stroke-linejoin": "round" });
  pts.forEach(p => add("circle", { cx: X(p.t), cy: Y(p.w), r: 3.5, fill: "#fff", stroke: "#b26a00", "stroke-width": 2 }));
  const dl = ts => { const d = new Date(ts); return (d.getMonth() + 1) + "/" + d.getDate(); };
  add("text", { x: L, y: H - 6, "font-size": 10, fill: "#8a6a42" }, dl(t0));
  add("text", { x: W - R, y: H - 6, "text-anchor": "end", "font-size": 10, fill: "#8a6a42" }, dl(t1));
  return svg;
}
function weightChange(now) {
  const a = state.weights.filter(p => p.t > now - 7 * DAY && p.t <= now);
  const b = state.weights.filter(p => p.t > now - 21 * DAY && p.t <= now - 14 * DAY);
  if (!a.length || !b.length) return "2週間ぶんの体重がたまると、変化を表示します";
  const d = meanOf(a.map(p => p.w)) - meanOf(b.map(p => p.w));
  const r = Math.round(d * 10) / 10;
  return "2週間で" + (r > 0 ? "+" : r < 0 ? "−" : "±") + Math.abs(r).toFixed(1) + "kg(推定)";
}

function renderCat() {
  const box = $("catBody"); box.innerHTML = "";
  const now = Date.now(), s = state.settings, cat = state.cat;
  const vb = h("button", "primary wide", "🩺 獣医さん向けの一覧を見る"); vb.type = "button"; vb.addEventListener("click", showVet); box.appendChild(vb);
  // 基本情報
  let c = h("section", "card"); c.appendChild(h("div", "card-title", "基本情報"));
  const pr = h("div", "photo-row");
  if (s.photo) { const im = h("img", "cat-photo"); im.src = s.photo; im.alt = "愛猫の写真"; pr.appendChild(im); }
  else pr.appendChild(h("div", "cat-photo none", "🐱"));
  const pb = h("div", "photo-btns");
  const pick = h("button", "outline small", s.photo ? "変更" : "登録"); pick.type = "button"; pick.addEventListener("click", pickPhoto); pb.appendChild(pick);
  if (s.photo) { const del = h("button", "outline small", "削除"); del.type = "button"; del.addEventListener("click", () => { if (confirm("写真を消しますか?")) { const n = Object.assign({}, state.settings); delete n.photo; saveSettings(n); toast("写真を消しました"); } }); pb.appendChild(del); }
  pr.appendChild(pb); c.appendChild(pr);
  const rows = [
    ["名前", cat.name], ["生年月日", cat.birth ? cat.birth.replace(/-/g, "/") + (ageText(cat.birth) ? "(" + ageText(cat.birth) + ")" : "") : null],
    ["性別", SEX[cat.sex]], ["避妊・去勢", NEUT[cat.neut]], ["目標体重", Number(cat.goal) > 0 ? cat.goal + "kg" : null], ["かかりつけ病院", cat.hospital], ["病院の電話番号", cat.hospitalTel]
  ];
  rows.forEach(([l, v]) => {
    const r = h("div", "food-row"); r.appendChild(h("span", "food-lab", l));
    if (l === "病院の電話番号" && v) { const a = h("a", "food-val tel", v); a.href = "tel:" + v.replace(/[^0-9+]/g, ""); r.appendChild(a); }
    else r.appendChild(h("span", "food-val", v || "未入力"));
    c.appendChild(r);
  });
  let b = h("button", "outline small", "基本情報を編集"); b.type = "button"; b.addEventListener("click", askCatInfo); c.appendChild(b);
  box.appendChild(c);
  // 体重
  c = h("section", "card"); c.appendChild(h("div", "card-title", "体重"));
  const last = state.weights[state.weights.length - 1];
  const cw = currentWeight();
  c.appendChild(h("div", "wnow", last ? "いまの体重 " + fmtKg(cw) + (state.weights.filter(p => p.t > now - 7 * DAY).length > 1 ? "(直近1週間の平均)" : "") : "まだ記録がありません"));
  b = h("button", "primary wide", "＋ 体重を記録"); b.type = "button"; b.addEventListener("click", askWeight); c.appendChild(b);
  const ch = weightChart(now);
  if (ch) {
    c.appendChild(ch);
    // 凡例は1項目ずつ区切り、項目の途中では折り返さない(2026-12-02 ユーザー指示)
    const lg = h("div", "legend wlegend");
    [["○", "1回ごとの体重", ""], ["━", "1週間の平均", "avg"]].concat(Number(cat.goal) > 0 ? [["┅", "目標体重", "goal"]] : []).forEach(([mk, tx, cls]) => {
      const it = h("span", "wl-item"); it.appendChild(h("span", "wl-mk " + cls, mk)); it.appendChild(document.createTextNode(tx)); lg.appendChild(it);
    });
    c.appendChild(lg);
    c.appendChild(h("div", "wchange", weightChange(now)));
  }
  c.appendChild(h("p", "note", "測り方:抱っこの体重−人だけの体重\n誤差は最大±" + s.scaleStep + "kgほど(推定)。"));
  box.appendChild(c);
  miniList(c, ["wt"], 5);
  // 目安カロリー
  c = h("section", "card"); c.appendChild(h("div", "card-title", "1日に必要なカロリーの目安"));
  const tg = targetKcal();
  if (!tg) c.appendChild(h("div", "wnow", "体重の入力待ち"));
  else if (tg.vet) c.appendChild(h("div", "wnow", r0(tg.kcal) + "kcal(獣医さん確認)"));
  else c.appendChild(h("div", "wnow", r0(tg.kcal) + "kcal(推定)"));
  const calc = [];
  const cwv = currentWeight();
  if (cwv !== null) calc.push("計算:70 × 体重(" + fmtKg(cwv) + ")の0.75乗 × 係数(" + s.coef + ") = " + r0(70 * Math.pow(cwv, 0.75) * s.coef) + "kcal(推定)");
  calc.push("係数の初期値は、避妊・去勢済みの成猫の目安(設定で変えられます)");
  if (tg && tg.vet) calc.push("獣医さんに聞いた値を使っています。計算の値は使っていません。");
  c.appendChild(h("p", "note", calc.join("\n")));
  renderCoefBoxes(c);
  b = h("button", "outline small", s.kcalVet > 0 ? "獣医さんの値を直す・やめる" : "獣医さんに聞いた値を入れる"); b.type = "button"; b.addEventListener("click", askVetKcal); c.appendChild(b);
  box.appendChild(c);
  // 体型
  c = h("section", "card"); c.appendChild(h("div", "card-title", "体型の見た目評価(9段階)"));
  [["dr", "Dr."], ["us", "私たち"]].forEach(([w, name]) => {
    const lb = latestBcs(w);
    const row = h("div", "bc-row");
    row.appendChild(h("span", "bc-who", name));
    row.appendChild(h("span", "bc-val", lb ? lb.s + " / 9(" + keyLabel(dateStr(lb.t)) + ")" : "まだ記録がありません"));
    c.appendChild(row);
  });
  c.appendChild(h("p", "note", "1=やせすぎ・5=理想・9=太りすぎ(目安)"));
  [["dr", "＋ Dr.の評価を記録"], ["us", "＋ 私たちの評価を記録"]].forEach(([w, label]) => {
    const b2 = h("button", "outline small", label); b2.type = "button"; b2.addEventListener("click", () => askBcs(w)); c.appendChild(b2);
  });
  box.appendChild(c);
  miniList(c, ["bc"], 5);
  renderNutri(box);
  renderIngCheck(box);
  renderCare(box);
}
// 最近の記録を数件(削除つき)
function miniList(card, kinds, n) {
  const list = events.filter(e => e && isFinite(e.t) && kinds.includes(e.k)).slice().sort((a, b) => b.t - a.t).slice(0, n);
  list.forEach(e => {
    const row = h("div", "evrow");
    const d = new Date(e.t);
    row.appendChild(h("span", "evtime", (d.getMonth() + 1) + "/" + d.getDate()));
    row.appendChild(h("span", "evtext", EV_TEXT[e.k](e)));
    const b = h("button", "evdel", "削除"); b.type = "button";
    b.addEventListener("click", () => {
      if (!confirm("この記録を削除しますか?\n" + EV_TEXT[e.k](e))) return;
      events = events.filter(x => x !== e); refresh(); store.remove(e); toast("削除しました");
    });
    row.appendChild(b); card.appendChild(row);
  });
}

// 写真を選んで小さくし(長い辺320px・JPEG)、設定の中に入れる(共有される)
function pickPhoto() {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*";
  inp.addEventListener("change", () => {
    const file = inp.files[0]; if (!file) return;
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); adjustPhoto(img); };
    img.onerror = () => { URL.revokeObjectURL(url); toast("この写真は読み込めませんでした"); };
    img.src = url;
  });
  inp.click();
}
// 写真の拡大・縮小と位置を調整して、正方形(320×320)に切り抜いて入れる。丸い枠で見え方を確かめられる
function adjustPhoto(img) {
  const OUT = 320;
  const draw = (cv, size, zoom, px, py) => {
    const s = Math.max(OUT / img.width, OUT / img.height) * zoom, w = img.width * s, h = img.height * s;
    const x = (OUT - w) / 2 * (1 + px), y = (OUT - h) / 2 * (1 + py); // 左(-1)で画像の左端、右(1)で右端、上下も同じ
    cv.width = cv.height = size; const k = size / OUT, c = cv.getContext("2d");
    c.fillStyle = "#fff"; c.fillRect(0, 0, size, size);
    c.drawImage(img, x * k, y * k, w * k, h * k);
  };
  askForm("写真の大きさ・位置", [
    { name: "zoom", label: "大きさ(縮小 ← → 拡大)", type: "range", value: 1 },
    { name: "px", label: "左右の位置", type: "range", value: 0 },
    { name: "py", label: "上下の位置", type: "range", value: 0 }
  ], v => {
    const cv = document.createElement("canvas");
    draw(cv, OUT, Number(v.zoom), Number(v.px), Number(v.py));
    saveSettings(Object.assign({}, state.settings, { photo: cv.toDataURL("image/jpeg", 0.8) }));
    toast("写真を入れました");
  });
  const box = $("dlg2Fields"), ins = box.querySelectorAll("input[type=range]");
  const cfg = [[0.3, 3, 0.01], [-1, 1, 0.01], [-1, 1, 0.01]];
  ins.forEach((r, i) => { r.min = cfg[i][0]; r.max = cfg[i][1]; r.step = cfg[i][2]; r.style.minHeight = "32px"; r.style.padding = "0"; r.style.border = "0"; });
  const pv = document.createElement("canvas"); pv.className = "photo-preview";
  box.insertBefore(pv, box.firstChild);
  const upd = () => draw(pv, 200, Number(ins[0].value), Number(ins[1].value), Number(ins[2].value));
  ins.forEach(r => r.addEventListener("input", upd)); upd();
}
function askCatInfo() {
  const c = state.cat;
  askForm("猫の基本情報", [
    { name: "name", label: "名前", type: "text", value: c.name || "" },
    { name: "birth", label: "生年月日", type: "date", value: c.birth || "" },
    { name: "sex", label: "性別", type: "select", options: [["", "未入力"], ["m", "オス"], ["f", "メス"]], value: c.sex || "" },
    { name: "neut", label: "避妊・去勢", type: "select", options: [["", "未入力"], ["y", "済み"], ["n", "まだ"]], value: c.neut || "" },
    { name: "goal", label: "目標体重(kg)", type: "number", step: "any", value: c.goal || "" },
    { name: "hospital", label: "かかりつけ病院", type: "text", value: c.hospital || "" },
    { name: "hospitalTel", label: "病院の電話番号", type: "tel", value: c.hospitalTel || "" }
  ], v => {
    addEvent({ id: newId(), k: "cp", t: Date.now(), name: v.name.trim(), birth: v.birth, sex: v.sex, neut: v.neut, goal: v.goal > 0 ? v.goal : "", hospital: v.hospital.trim(), hospitalTel: v.hospitalTel.trim() });
    toast("基本情報を保存しました");
  });
}
function askWeight() {
  const f = [{ name: "date", label: "日付", type: "date", value: dateStr(Date.now()), required: true }];
  for (let i = 1; i <= 3; i++) {
    f.push({ name: "h" + i, label: "測定" + i + ":抱っこした体重(kg)", type: "number", step: "any", value: "", required: i === 1 });
    f.push({ name: "m" + i, label: "測定" + i + ":人だけの体重(kg)", help: i === 1 ? "差(猫の体重)は自動で計算します。2・3回目は、測ったときだけ入れてください" : "", type: "number", step: "any", value: "", required: i === 1 });
  }
  askForm("体重を記録", f, v => {
    const rows = [];
    for (let i = 1; i <= 3; i++) {
      const a = v["h" + i], m = v["m" + i];
      if (a === null && m === null) continue;
      if (a === null || m === null) { toast("測定" + i + "は、抱っこと人だけの両方を入れてください"); return; }
      if (!(a > m)) { toast("測定" + i + ":抱っこした体重は、人だけの体重より重くしてください"); return; }
      rows.push({ a, b: m });
    }
    if (!rows.length) { toast("体重を入れてください"); return; }
    const r = weightFromRows(rows), w = Math.round(r.w * 1000) / 1000;
    addEvent({ id: newId(), k: "wt", t: strToTs(v.date), rows, w });
    toast("体重 " + fmtKg(w) + (rows.length > 1 ? "(" + rows.length + "回の平均)" : "") + " を記録しました");
  });
}
// 体型の評価の最新。w を決めればその人の分、省くと「Dr.があればDr.、なければ私たち」
function latestBcs(w) {
  const list = w ? state.bcs.filter(x => x.who === w) : (state.bcs.some(x => x.who === "dr") ? state.bcs.filter(x => x.who === "dr") : state.bcs);
  return list[list.length - 1];
}
function askBcs(who) {
  const isDr = who === "dr";
  askForm(isDr ? "体型の見た目評価(Dr.)" : "体型の見た目評価(私たち)", [
    { name: "date", label: "日付", type: "date", value: dateStr(Date.now()), required: true },
    { name: "s", label: "評価(1:やせすぎ 〜 5:理想 〜 9:太りすぎ)", type: "select", options: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => [n, String(n)]), value: 5 }
  ], v => { addEvent({ id: newId(), k: "bc", t: strToTs(v.date), s: Number(v.s), who: isDr ? "dr" : "us" }); toast((isDr ? "Dr.の" : "私たちの") + "体型の評価 " + v.s + " / 9 を記録しました"); });
}
function askVetKcal() {
  const s = state.settings;
  askForm("獣医さんに聞いた1日のカロリー", [{ name: "k", label: "1日のカロリー(kcal)", help: "空にするか0にすると、体重から計算した推定値に戻ります", type: "number", step: "any", value: s.kcalVet > 0 ? s.kcalVet : "" }], v => {
    saveSettings(Object.assign({}, state.settings, { kcalVet: v.k > 0 ? v.k : 0 }));
    toast(v.k > 0 ? "獣医さんの値にしました" : "体重からの計算に戻しました");
  });
}

/* ---------- 予防・健診の期限と通院記録 ---------- */
const PREV_DEFAULT = [{ pid: "vac", name: "ワクチン" }, { pid: "flea", name: "ノミ・ダニ予防" }, { pid: "check", name: "健康診断" }];
function addMonthsStr(s, n) {
  const [y, m, d] = s.split("-").map(Number);
  const dim = new Date(y, m - 1 + n + 1, 0).getDate();
  const t = new Date(y, m - 1 + n, Math.min(d, dim));
  return t.getFullYear() + "-" + pad(t.getMonth() + 1) + "-" + pad(t.getDate());
}
const dayDiff = (a, b) => Math.round((new Date(a + "T12:00:00") - new Date(b + "T12:00:00")) / DAY);
// 予防の項目に「次回の日」「あと何日」を付ける
function prevView() {
  const todayStr = dateStr(Date.now());
  return state.prevs.map(p => {
    const ok = p.last && p.every > 0;
    const next = ok ? addMonthsStr(p.last, p.every) : null;
    return Object.assign({}, p, { next, days: next ? dayDiff(next, todayStr) : null });
  });
}
function prevAlertLines() {
  return prevView().filter(p => p.days !== null && p.days <= state.settings.prevAlertDays).sort((a, b) => a.days - b.days).map(p =>
    p.days > 0 ? p.name + "が" + p.days + "日後です" : p.days === 0 ? p.name + "は今日です" : p.name + "の予定日を" + (-p.days) + "日すぎています");
}
function daysLabel(d) { return d > 0 ? "あと" + d + "日" : d === 0 ? "今日" : (-d) + "日すぎ"; }

function renderCare(box) {
  // 予防・健診
  let c = h("section", "card"); c.appendChild(h("div", "card-title", "予防・健診"));
  prevView().forEach(p => {
    const item = h("div", "prev-item" + (p.days !== null && p.days <= state.settings.prevAlertDays ? " due" : ""));
    item.appendChild(h("div", "prev-name", p.name));
    const rows = [["前回", p.last ? p.last.replace(/-/g, "/") : null], ["間隔", p.every > 0 ? p.every + "か月ごと" : null],
      ["次回", p.next ? p.next.replace(/-/g, "/") + "(" + daysLabel(p.days) + ")" : "前回の日と間隔を入れると出ます"]];
    rows.forEach(([l, v]) => { const r = h("div", "food-row"); r.appendChild(h("span", "food-lab", l)); r.appendChild(h("span", "food-val", v || "未入力")); item.appendChild(r); });
    const b = h("button", "outline small", "前回の日・間隔を入れる"); b.type = "button"; b.addEventListener("click", () => askPrev(p)); item.appendChild(b);
    c.appendChild(item);
  });
  let b = h("button", "outline small", "＋ 項目を足す(その他)"); b.type = "button"; b.addEventListener("click", () => askPrev(null)); c.appendChild(b);
  c.appendChild(h("p", "note", "次回の" + state.settings.prevAlertDays + "日前から、画面の上の赤い帯で知らせます(日数は設定で変えられます)"));
  box.appendChild(c);
  // 通院記録
  c = h("section", "card"); c.appendChild(h("div", "card-title", "通院記録(新しい順)"));
  b = h("button", "primary wide", "＋ 通院を記録"); b.type = "button"; b.addEventListener("click", askVisit); c.appendChild(b);
  const vts = events.filter(e => e && e.k === "vt" && isFinite(e.t)).slice().sort((a, b) => b.t - a.t);
  if (!vts.length) c.appendChild(h("p", "note", "まだ記録がありません"));
  vts.slice(0, 20).forEach(e => {
    const row = h("div", "vt-row");
    const head = h("div", "vt-head");
    head.appendChild(h("span", "vt-date", dateStr(e.t).replace(/-/g, "/")));
    head.appendChild(h("span", "vt-host", e.hospital || ""));
    if (e.cost > 0) head.appendChild(h("span", "vt-cost", Math.round(e.cost).toLocaleString("ja-JP") + "円"));
    row.appendChild(head);
    if (e.what) row.appendChild(h("div", "vt-what", e.what));
    if (e.memo) row.appendChild(h("div", "note", e.memo));
    const d = h("button", "evdel", "削除"); d.type = "button";
    d.addEventListener("click", () => {
      if (!confirm("この通院の記録を削除しますか?\n" + EV_TEXT.vt(e))) return;
      events = events.filter(x => x !== e); refresh(); store.remove(e); toast("削除しました");
    });
    row.appendChild(d); c.appendChild(row);
  });
  if (vts.length > 20) c.appendChild(h("p", "note", "新しい20件を表示しています(すべては「履歴」タブ)"));
  box.appendChild(c);
  // 持病・薬・アレルギー
  c = h("section", "card"); c.appendChild(h("div", "card-title", "持病・薬・アレルギーのメモ(任意)"));
  [["持病", state.cat.disease], ["飲んでいる薬", state.cat.meds], ["アレルギー", state.cat.allergy], ["気になる原材料", state.cat.watch]].forEach(([l, v]) => {
    c.appendChild(h("div", "memo-lab", l)); c.appendChild(h("div", "memo-val", v || "未入力"));
  });
  b = h("button", "outline small", "メモを編集"); b.type = "button"; b.addEventListener("click", askMemo); c.appendChild(b);
  box.appendChild(c);
}
function askPrev(p) {
  const f = [];
  if (!p) f.push({ name: "name", label: "項目の名前", type: "text", value: "", required: true });
  f.push({ name: "last", label: "前回の日", type: "date", value: p && p.last || "" });
  f.push({ name: "every", label: "間隔(○か月)", help: "次回の日は、前回の日に間隔を足して自動で出します", type: "number", step: "1", value: p && p.every || "" });
  const custom = p && !PREV_DEFAULT.some(d => d.pid === p.pid);
  askForm(p ? p.name : "予防・健診の項目を足す", f, v => {
    const e = { id: newId(), k: "pv", t: Date.now(), pid: p ? p.pid : newId(), name: p ? p.name : v.name.trim(), last: v.last || "", every: v.every > 0 ? Math.round(v.every) : 0 };
    addEvent(e); toast("保存しました");
  }, custom ? { onDelete: () => {
    if (!confirm("「" + p.name + "」を一覧から消します。よろしいですか?")) return;
    addEvent({ id: newId(), k: "pv", t: Date.now(), pid: p.pid, name: p.name, del: true }); toast("消しました");
  } } : null);
}
function askVisit() {
  askForm("通院を記録", [
    { name: "date", label: "日付", type: "date", value: dateStr(Date.now()), required: true },
    { name: "hospital", label: "病院", type: "text", value: state.cat.hospital || "", required: true },
    { name: "what", label: "内容", type: "text", value: "" },
    { name: "memo", label: "メモ(任意)", type: "textarea", value: "" },
    { name: "cost", label: "費用(円・任意)", type: "number", step: "any", value: "" }
  ], v => {
    const e = { id: newId(), k: "vt", t: strToTs(v.date), hospital: v.hospital.trim(), what: v.what.trim(), memo: v.memo.trim() };
    if (v.cost > 0) e.cost = Math.round(v.cost);
    addEvent(e); toast("通院を記録しました");
  });
}
function askMemo() {
  const c = state.cat;
  askForm("持病・薬・アレルギーのメモ", [
    { name: "disease", label: "持病", type: "textarea", value: c.disease || "" },
    { name: "meds", label: "飲んでいる薬", type: "textarea", value: c.meds || "" },
    { name: "allergy", label: "アレルギー", help: "原材料のチェックに使います。複数は「、」で区切ってください(例:鶏、魚)", type: "textarea", value: c.allergy || "" },
    { name: "watch", label: "気になる原材料(任意)", help: "避けたい・気をつけたい原材料。「、」で区切ってください(例:着色料、保存料)", type: "textarea", value: c.watch || "" }
  ], v => { addEvent({ id: newId(), k: "cp", t: Date.now(), disease: v.disease.trim(), meds: v.meds.trim(), allergy: v.allergy.trim(), watch: v.watch.trim() }); toast("メモを保存しました"); });
}

/* ---------- 係数の提案(年齢・去勢・体型)と、実績からの逆算 ---------- */
// 目安の表(Gemini の説明による一般的な目安。出典は未確認なので「提案」止まり。自動では変えない)
const COEF_KITTEN = [2.0, 3.0], COEF_ADULT_NEUT = 1.2, COEF_ADULT_INTACT = 1.4, COEF_SENIOR = [1.1, 1.2], COEF_DIET = [0.8, 1.0], COEF_GAIN = [1.2, 1.8];
const AGE_ADULT_MONTHS = 12, AGE_SENIOR_MONTHS = 120; // 10歳からシニア(仮)
const BCS_HIGH = 7, BCS_LOW = 3;                      // 体型の評価がこれ以上なら減量、これ以下なら増量の目安(仮)
const KCAL_PER_KG = 7000;                             // 体重1kgの増減に当たるカロリー(おおよその目安・推定)
const BACK_MIN_DAYS = 14, BACK_MAX_DAYS = 28;
function ageMonths(birth) {
  if (!birth) return null;
  const [y, m, d] = birth.split("-").map(Number), n = new Date();
  let months = (n.getFullYear() - y) * 12 + (n.getMonth() + 1 - m);
  if (n.getDate() < d) months--;
  return months >= 0 ? months : null;
}
const mid = r => Math.round((r[0] + r[1]) / 2 * 100) / 100;
// 提案:{value, range, reason}。材料が足りなければ null
function coefSuggestion() {
  const c = state.cat, am = ageMonths(c.birth), lb = latestBcs();
  if (am !== null && am < AGE_ADULT_MONTHS) return { value: mid(COEF_KITTEN), range: COEF_KITTEN, reason: "1歳まで(成長期)。月齢が低いほど高めです" };
  if (lb && lb.s >= BCS_HIGH) return { value: mid(COEF_DIET), range: COEF_DIET, reason: (lb.who === "dr" ? "Dr.の" : "私たちの") + "体型の評価が" + lb.s + "(太りぎみ)のため、減量の目安です。急に減らさず、獣医さんの指示を優先してください" };
  if (lb && lb.s <= BCS_LOW) return { value: mid(COEF_GAIN), range: COEF_GAIN, reason: (lb.who === "dr" ? "Dr.の" : "私たちの") + "体型の評価が" + lb.s + "(やせぎみ)のため、増量の目安です。獣医さんの指示を優先してください" };
  if (am !== null && am >= AGE_SENIOR_MONTHS) return { value: mid(COEF_SENIOR), range: COEF_SENIOR, reason: "高齢(" + Math.floor(am / 12) + "歳)の目安です" };
  if (c.neut === "y") return { value: COEF_ADULT_NEUT, range: null, reason: "去勢・避妊済みの成猫の目安です" };
  if (c.neut === "n") return { value: COEF_ADULT_INTACT, range: null, reason: "去勢・避妊していない成猫の目安です" };
  return null;
}
// 実績から逆算した係数。{ok:false,msg} か {ok:true,...}
function coefFromData() {
  const today = dayKey(Date.now());
  let first = null;
  const see = ts => { const k = dayKey(ts); if (first === null || k < first) first = k; };
  state.logs.forEach(l => see(l.t)); state.dryFeeds.forEach(d => see(d.t)); state.treats.forEach(x => see(x.t));
  if (first === null) return { ok: false, msg: "ごはんの記録が" + BACK_MIN_DAYS + "日ぶんたまると出ます" };
  const yesterday = shiftKey(today, -1);
  const span = Math.round((keyToDate(yesterday) - keyToDate(first)) / 86400000) + 1;
  const N = Math.min(BACK_MAX_DAYS, span);
  if (N < BACK_MIN_DAYS) return { ok: false, msg: "記録があと" + (BACK_MIN_DAYS - N) + "日ぶんたまると出ます(今日の分は除く)" };
  let sum = 0, cnt = 0, unknownDays = 0;
  for (let i = 1; i <= N; i++) {
    const k = shiftKey(today, -i), c = kcalOfDay(k);
    if (c.unknown) { unknownDays++; continue; }
    if (c.total > 0) { sum += c.total; cnt++; }
  }
  if (cnt < Math.max(BACK_MIN_DAYS, Math.ceil(N * 0.8))) return { ok: false, msg: "カロリーが入った記録の日が少なく(" + cnt + "/" + N + "日)、逆算できません。カロリー未入力のフードがないか、記録もれがないか確かめてください" };
  const now = Date.now(), startT = now - N * DAY;
  const wa = state.weights.filter(p => p.t >= startT && p.t < startT + 7 * DAY), wb = state.weights.filter(p => p.t > now - 7 * DAY);
  if (!wa.length || !wb.length) return { ok: false, msg: "体重の記録が、期間の最初の1週間と直近の1週間の両方に必要です" };
  const w0 = meanOf(wa.map(p => p.w)), w1 = meanOf(wb.map(p => p.w));
  const avg = sum / cnt;
  const delta = (w1 - w0) * KCAL_PER_KG / Math.max(1, N - 7); // 1日あたりの、体重の増減ぶんのカロリー
  const der = avg - delta;
  const wm = (w0 + w1) / 2, rer = 70 * Math.pow(wm, 0.75);
  if (!(der > 0)) return { ok: false, msg: "体重の減り方が大きく、うまく逆算できません" };
  return { ok: true, value: Math.round(der / rer * 100) / 100, N, cnt, avg, w0, w1, unknownDays };
}
function applyCoef(v) {
  saveSettings(Object.assign({}, state.settings, { coef: v }));
  toast("係数を " + v + " にしました");
}
function renderCoefBoxes(c) {
  const s = state.settings;
  const mk = (title, lines, btnLabel, v) => {
    const box = h("div", "coef-box"); box.appendChild(h("div", "coef-title", title));
    lines.forEach(l => box.appendChild(h("div", "coef-line", l)));
    if (v) { const same = Math.abs(v - s.coef) < 0.005; const b = h("button", "outline small", same ? "いまの係数と同じです" : btnLabel); b.type = "button"; b.disabled = same; b.addEventListener("click", () => applyCoef(v)); box.appendChild(b); }
    c.appendChild(box);
  };
  const sg = coefSuggestion();
  if (sg) mk("係数の提案(年齢・去勢・体型から)", ["提案 " + sg.value + (sg.range ? "(目安の幅 " + sg.range[0] + "〜" + sg.range[1] + ")" : "") + " / いま " + s.coef, sg.reason + "(提案です。自動では変えません)"], "この値にする(" + sg.value + ")", sg.value);
  else mk("係数の提案(年齢・去勢・体型から)", ["生年月日と、去勢・避妊の有無を入れると出ます"], null, null);
  const d = coefFromData();
  if (!d.ok) mk("実績からの逆算(推定)", [d.msg], null, null);
  else mk("実績からの逆算(推定)", ["逆算した係数 " + d.value + " / いま " + s.coef,
    "直近" + d.N + "日(うち記録のある" + d.cnt + "日)の平均 " + r0(d.avg) + "kcal/日、体重 " + fmtKg(d.w0) + " → " + fmtKg(d.w1) + (d.unknownDays ? "。カロリー未入力の" + d.unknownDays + "日は除きました" : "") + "。食べたものを全部記録していないと、低く出ます。体重1kgの増減は約" + KCAL_PER_KG + "kcalで換算しています(推定)"], "この値にする(" + d.value + ")", d.value);
  if (s.kcalVet > 0) c.appendChild(h("p", "note", "いまは獣医さんの値を使っているため、係数は目安カロリーに使われていません。"));
}

/* ---------- 登録データの一括入力(ユーザーが知らせてくれた2つのフード) ---------- */
// 2026-11-28 にユーザーが知らせた、公式サイトの値(カルカンの1袋は60g)。
// キャネットの1袋あたりのカロリーは「約350kcal/100g × 2700g」で計算した値(推定)。
const PRESETS = [
  { fid: "pate", type: "pate", name: "カルカン やわらかパテ", gPerBag: 60, kcalBag: 37, n: { np: 7.5, nf: 1.0 },
    analysis: "たんぱく質 7.5%以上\n脂質 1.0%以上\n粗繊維 0.5%以下\n灰分 3.0%以下\n水分 88.0%以下\n代謝エネルギー(1袋あたり) 37kcal",
    ingredients: "肉類(チキン等)、魚介類(かつお、まぐろ等)、穀類、調味料(アミノ酸等)、ビタミン類(B1、B2、B6、B12、E、K、コリン、ナイアシン、パントテン酸、ビオチン、葉酸)、ミネラル類(Ca、Cl、Cu、Fe、I、K、Mg、Mn、Na、P、Zn)、アミノ酸類(タウリン)、増粘多糖類、ポリリン酸Na" },
  { type: "dry", name: "キャネットチップ ミックス", gPerBag: 2700, kcalBag: 350 * 2700 / 100, n: { np: 27, nf: 9, nca: 1.1, nph: 0.9, nmg: 0.12 },
    analysis: "たんぱく質 27.0%以上\n脂質 9.0%以上\n粗繊維 4.5%以下\n灰分 10.0%以下\n水分 10.0%以下\nカルシウム 1.1%(標準値)\nリン 0.9%(標準値)\nマグネシウム 0.12%(標準値)\n代謝エネルギー 約350kcal/100g\n原産国:日本",
    ingredients: "穀類(とうもろこし、コーングルテンミール、等)、肉類(チキンミール、ミートミール、チキンレバーパウダー、等)、豆類(おから、脱脂大豆、等)、油脂類(動物性油脂、等)、魚介類(フィッシュミール:DHA・EPA源、フィッシュエキス、まぐろエキス、かつおエキス、舌平目エキス、しらすエキス、等)、ビール酵母、ビタミン類(A、D3、E、K3、B1、B2、パントテン酸、ナイアシン、B6、葉酸、ビオチン、B12、コリン、イノシトール)、ミネラル類(カルシウム、リン、ナトリウム、カリウム、塩素、鉄、コバルト、銅、マンガン、亜鉛、ヨウ素)、アミノ酸類(メチオニン、タウリン)、着色料(赤102)、酸化防止剤(ローズマリー抽出物、ミックストコフェロール)" },
  // おやつ(2026-11-28 にユーザーが知らせた3つ。成分は各販売ページの表示。kcalUse=1回あたり=「1回の量」の推定をかけた値)
  { type: "treat", name: "フジサワ カニ入りかま", kcalUse: 3.5, n: { np: 21, nf: 5 },
    analysis: "粗たん白質 21.0%以上\n粗脂肪 5.0%以上\n粗繊維 0.5%以下\n粗灰分 7.0%以下\n水分 15.0%以下\n代謝エネルギー 347kcal/100g(120g入り)\n1回=軽く一つまみ≒1g と仮定(推定)→ 約3.5kcal",
    ingredients: "たらすり身、小麦でんぷん、かに肉、食塩、植物油脂、ソルビトール、調味料(アミノ酸等)、着色料(紅麹・コチニール・アナトー)" },
  { type: "treat", name: "カインズ 減塩にぼし", kcalUse: 13.4, n: { np: 69.6, nf: 5.3 },
    analysis: "粗たん白質 69.6%以上\n粗脂肪 5.3%以上\n粗繊維 1.7%以下\n粗灰分 11.5%以下\n水分 10.5%以下\n代謝エネルギー 335kcal/100g(250g入り)\n1回=約4本≒4g と仮定(1本の重さは記載なし・推定)→ 約13.4kcal",
    ingredients: "いわし、酸化防止剤(ビタミンE)" },
  { type: "treat", name: "シーバ とろ〜り メルティ とりささみ&お魚味", kcalUse: 8, n: { np: 5.0, nf: 0.2 },
    analysis: "タンパク質 5.0%以上\n脂質 0.2%以上\n粗繊維 0.5%以下\n灰分 3.0%以下\n水分 90.0%以下\n代謝エネルギー 8kcal/本(12g×40P)\n1回=1本 → 8kcal",
    ingredients: "肉類(鶏肉、ささみ等)、魚類(かつお、サーモン、白身魚、まぐろエキス等)、増粘安定剤(加工でん粉)、調味料(アミノ酸等)、増粘多糖類、EDTA-Na、発色剤(亜硝酸Na)" }
];
// 「まとめて入れる」の対象になった登録済みフードを探す(名前を変えても見つかるよう、印・番号・名前・原材料の順に調べる)
function presetTarget(p) {
  return state.foods.find(f => f.preset === p.name) || state.foods.find(f => p.fid ? f.fid === p.fid : (f.name === p.name && f.type === p.type))
    || state.foods.find(f => f.type === p.type && !f.preset && p.ingredients && f.ingredients === p.ingredients);
}
function presetsPending() {
  return PRESETS.filter(p => { const f = presetTarget(p); if (p.type === "treat") return !f; return !f || !f.gPerBag || !f.kcalBag || !f.ingredients || !f.n || f.n.np == null; });
}
function applyPresets() {
  const list = presetsPending();
  if (!list.length) return;
  if (list.some(p => !presetTarget(p) && p.type === "dry") && state.foods.filter(f => f.type === "dry").length >= 4) { toast("ドライが4種類あるため、キャネットを追加できません"); return; }
  const names = list.map(p => p.name).join("、");
  if (!confirm(names + " に、教えてもらった成分・原材料・カロリーを入れます。すでに入れた値段・購入先・いつもの量・1袋のg数は消しません。よろしいですか?")) return;
  list.forEach(p => {
    const f = presetTarget(p) || {};
    const e = { id: newId(), k: "fd", t: Date.now(), fid: f.fid || p.fid || newId(), type: p.type, name: f.name || p.name, preset: p.name };
    if (p.type === "treat") e.kcalUse = f.kcalUse || p.kcalUse;
    else { const g = f.gPerBag || p.gPerBag; if (g) e.gPerBag = g; e.kcalBag = p.kcalBag; }
    ["kcalUse", "gUse", "price", "usual"].concat(p.type === "treat" ? ["gPerBag"] : []).forEach(k => { if (f[k]) e[k] = f[k]; });
    if (f.shop) e.shop = f.shop;
    if (f.maker) e.maker = f.maker;
    if (f.short) e.short = f.short;
    if (f.use && f.use !== "回") e.use = f.use;
    if (f.bought) e.bought = f.bought; if (f.unit === "個") e.unit = "個";
    Object.assign(e, f.n || {}, p.n);
    e.ingredients = p.ingredients; e.analysis = p.analysis;
    addEvent(e);
  });
  toast("入れました。カルカンの1袋のg数は、「編集」で入れてください(おやつの1回のkcalは推定です)");
}

/* ---------- 栄養のチェック(A)と原材料のチェック(B) ---------- */
/* A の基準:FEDIAF「Nutritional Guidelines for Complete and Complementary Pet Food for Cats and Dogs」2025年9月版
   (https://europeanpetfood.org/wp-content/uploads/2025/09/FEDIAF-Nutritional-Guidelines_2025-ONLINE.pdf)
   の表 III-4b「Recommended nutrient levels for complete cat food / Unit per 1000 kcal of metabolisable energy (ME)」(18〜19ページ)の成猫の列。
   min100=「100 kcal/kg^0.67 を基にした最低の推奨量」(ふつうの活動量)/ min75=「75 kcal/kg^0.67 を基にした最低の推奨量」(あまり動かない猫向けの高め)/ max=最大(表にあるものだけ)。
   単位は g/1000kcal。タウリンはドライとウェット(缶詰)で基準が違う。
   注意:表の「カルシウム 2.50」「リン 2.10」は子猫・妊娠授乳期の最低量で、成猫の最大ではない(成猫の最大は無い。あるのは Ca/P 比の上限だけ)。2026-11-28 に読み違いを直した。
   成猫で「最大」が表にある成分は、ここで使っている7成分には無い。 */
const NUTR = [
  { k: "np", name: "粗たんぱく質", min100: 62.5, min75: 83.3, max: null },
  { k: "nf", name: "粗脂肪", min100: 22.5, min75: 22.5, max: null },
  { k: "nca", name: "カルシウム", min100: 1.00, min75: 1.33, max: null },
  { k: "nph", name: "リン", min100: 0.64, min75: 0.85, max: null },
  { k: "nna", name: "ナトリウム", min100: 0.19, min75: 0.25, max: null },
  { k: "nmg", name: "マグネシウム", min100: 0.10, min75: 0.13, max: null },
  { k: "ntau", name: "タウリン", dry: [0.25, 0.33], wet: [0.50, 0.67], max: null }
];
const NA_SAFE = 3.75;   // 表の注 e:健康な猫で安全とされる上限の目安(g/1000kcal)
const P_CAUTION = 1.5;  // 表の注 f:無機のリン化合物が 1.5g/1000kcal 以上だと腎臓の指標に影響することがある
const CAP_RATIO = 2;    // Ca/P 比:表では成猫は 1/1 以上、2/1 まで(N)
const NUTRI_DAYS = 7, NUTRI_MIN_DAYS = 3;

// ある日に食べたもの(パテ・ドライ・ウェット・おやつ)。g と kcal は、わかるときだけ入る
function intakeOfDay(key) {
  const items = [];
  const pu = state.logs.filter(l => dayKey(l.t) === key).reduce((a, l) => a + l.u, 0), pf = state.foodMap.pate;
  if (pu > 0 && pf) items.push({ f: pf, g: pf.gPerBag ? pu / U * pf.gPerBag : null, kcal: pf.kcalBag ? pu / U * pf.kcalBag : null });
  for (const d of state.dryFeeds) {
    if (dayKey(d.t) !== key) continue;
    const f = state.foodMap[d.f]; if (!f) continue;
    items.push({ f, g: d.g, kcal: f.kcalBag && f.gPerBag ? d.g * f.kcalBag / f.gPerBag : null });
  }
  for (const x of state.treats) {
    if (dayKey(x.t) !== key) continue;
    const f = state.foodMap[x.f]; if (!f) continue;
    items.push({ f, g: null, kcal: f.kcalUse ? x.n * f.kcalUse : null, treat: true });
  }
  return items;
}
function nutrientReport() {
  const today = dayKey(Date.now());
  let days = 0, total = 0, treatK = 0, dryK = 0, wetK = 0;
  const acc = {}; NUTR.forEach(n => { acc[n.k] = { g: 0, cov: 0, miss: new Set() }; });
  for (let i = 1; i <= NUTRI_DAYS; i++) {
    const key = shiftKey(today, -i), c = kcalOfDay(key);
    if (c.unknown || !(c.total > 0)) continue;
    days++;
    for (const it of intakeOfDay(key)) {
      if (it.kcal == null) continue;
      if (it.treat) { treatK += it.kcal; continue; }
      total += it.kcal;
      if (it.f.type === "dry") dryK += it.kcal; else wetK += it.kcal;
      for (const n of NUTR) {
        const pct = it.f.n && it.f.n[n.k];
        if (pct != null && it.g != null) { acc[n.k].g += it.g * pct / 100; acc[n.k].cov += it.kcal; } else acc[n.k].miss.add(it.f.name);
      }
    }
  }
  if (days < NUTRI_MIN_DAYS || !(total > 0)) return { ok: false, days };
  const share = dryK / (dryK + wetK || 1);
  const rows = NUTR.map(n => {
    const a = acc[n.k];
    const lo100 = n.dry ? share * n.dry[0] + (1 - share) * n.wet[0] : n.min100, lo75 = n.dry ? share * n.dry[1] + (1 - share) * n.wet[1] : n.min75;
    const cov = a.cov / total;
    if (cov < 0.8) return { n, ok: false, miss: [...a.miss] };
    const per1000 = a.g / total * 1000, perDay = a.g / days;
    let st = "ok";
    if (per1000 < lo100) st = "low"; else if (per1000 < lo75) st = "low2"; else if (n.max && per1000 > n.max) st = "high";
    return { n, ok: true, per1000, perDay, lo100, lo75, st, g: a.g, cov, miss: [...a.miss] };
  });
  const ca = rows.find(r => r.n.k === "nca"), ph = rows.find(r => r.n.k === "nph");
  return { ok: true, days, rows, treatShare: treatK / (total + treatK), ratio: ca.ok && ph.ok && ph.g > 0 ? ca.g / ph.g : null, ph, na: rows.find(r => r.n.k === "nna") };
}
const ST_LABEL = { ok: "範囲内", low: "不足ぎみ", low2: "やや少ない", high: "多い" };
function renderNutri(box) {
  const c = h("section", "card"); c.appendChild(h("div", "card-title", "栄養のチェック(推定)"));
  const r = nutrientReport();
  if (!r.ok) {
    c.appendChild(h("p", "note", "直近" + NUTRI_DAYS + "日の記録が" + NUTRI_MIN_DAYS + "日ぶんたまると出ます(今は" + r.days + "日ぶん・今日の分は除く)"));
  } else {
    c.appendChild(h("p", "note", "直近" + r.days + "日の平均です(今日の分は含みません)。フードの「成分の数字」と、食べた量から計算した推定です。"));
    r.rows.forEach(x => {
      const row = h("div", "nutri-row");
      const head = h("div", "nutri-head"); head.appendChild(h("span", "nutri-name", x.n.name));
      if (x.ok) head.appendChild(h("span", "nutri-chip s-" + x.st, ST_LABEL[x.st] + (x.cov < 0.95 && x.st !== "ok" ? "(参考)" : ""))); else head.appendChild(h("span", "nutri-chip s-none", "判定できません"));
      row.appendChild(head);
      if (x.ok) {
        const base = "1日 約" + (x.perDay >= 1 ? fmtG(Math.round(x.perDay * 10) / 10) : (Math.round(x.perDay * 100) / 100)) + "g / 1000kcalあたり " + (Math.round(x.per1000 * 100) / 100) + "g";
        const std = "基準(最低) " + (Math.round(x.lo100 * 100) / 100) + "g" + (x.lo75 !== x.lo100 ? "(あまり動かない猫なら " + (Math.round(x.lo75 * 100) / 100) + "g)" : "") + (x.n.max ? " / 最大 " + x.n.max + "g" : "");
        row.appendChild(h("div", "nutri-line", base)); row.appendChild(h("div", "nutri-line sub", std));
        if (x.cov < 0.95) row.appendChild(h("div", "nutri-line sub", "成分の数字が未入力のフード(" + x.miss.join("、") + ")のぶん(カロリーの約" + Math.round((1 - x.cov) * 100) + "%)は含まれていません。実際はこれより多い可能性があります。"));
      } else row.appendChild(h("div", "nutri-line sub", "成分の数字が未入力のフードが多く、判定できません:" + (x.miss.length ? x.miss.join("、") : "(1袋のg数・1袋あたりのカロリーなど)")));
      c.appendChild(row);
    });
    const notes = [];
    if (r.ratio !== null) notes.push("カルシウムとリンの比(Ca/P): " + (Math.round(r.ratio * 100) / 100) + "(基準は1以上" + CAP_RATIO + "以下)" + (r.ratio < 1 || r.ratio > CAP_RATIO ? " ← 範囲外です" : ""));
    if (r.ph && r.ph.ok && r.ph.per1000 >= P_CAUTION) notes.push("リンが1000kcalあたり" + P_CAUTION + "g以上です。リンの化合物の種類によっては、猫の腎臓の指標に影響することがある、と FEDIAF は注意しています。");
    if (r.na && r.na.ok && r.na.per1000 > NA_SAFE) notes.push("ナトリウムが、健康な猫で安全とされる目安(1000kcalあたり" + NA_SAFE + "g)を超えています。");
    if (r.treatShare > 0.005) notes.push("おやつ(カロリーの約" + Math.round(r.treatShare * 100) + "%)は、成分の数字がないため、ここには含めていません。");
    if (notes.length) c.appendChild(h("p", "note", notes.join("\n")));
  }
  more(c, "見方と基準の出典", [
    "【見方】「不足ぎみ」は、ふつうの活動量の猫の最低の推奨量より少ない場合。「やや少ない」は、あまり動かない猫向けのより高い基準には届かない場合です。",
    "ここで調べている成分は、成猫の表に「最大」がないため、「多い」とは判定しません(Ca/P比とリンの注意だけ出します)。",
    "袋の成分は最低保証値や最大値のことが多く、実際の値とずれます。総合栄養食以外(一般食・おやつ)が多いと、不足が出やすくなります。",
    "持病がある場合は、獣医さんの指示を優先してください。",
    "【基準の出典】FEDIAF(欧州ペットフード工業会)「Nutritional Guidelines for Complete and Complementary Pet Food for Cats and Dogs」(日本語訳:猫と犬の総合栄養食・補助食の栄養ガイドライン)2025年9月版、表III-4b(成猫・1000kcal代謝エネルギーあたり)。日本の基準(AAFCO準拠)とは別の基準です。"]);
  box.appendChild(c);
}

// B:原材料の文を、アレルギー・気になる原材料の言葉で調べる(言葉の一致だけ。「鶏」と「チキン」のような言い換えは見つけられない)
const splitWords = s => (s || "").split(/[、,，・\/／\s\n]+/).map(x => x.trim()).filter(Boolean);
function ingHits(words) {
  return words.map(w => ({ w, foods: state.foods.filter(f => f.ingredients && f.ingredients.toLowerCase().includes(w.toLowerCase())).map(f => f.name) }));
}
function recentFoodIds() {
  const since = Date.now() - 7 * DAY, s = new Set();
  state.logs.forEach(l => { if (l.t >= since) s.add("pate"); });
  state.dryFeeds.forEach(d => { if (d.t >= since) s.add(d.f); });
  state.treats.forEach(x => { if (x.t >= since) s.add(x.f); });
  return s;
}
function allergyAlertLines() {
  const ids = recentFoodIds(), L = [];
  ingHits(splitWords(state.cat.allergy)).forEach(h2 => {
    const names = state.foods.filter(f => ids.has(f.fid) && h2.foods.includes(f.name)).map(f => f.name);
    if (names.length) L.push("アレルギーのメモ「" + h2.w + "」が、" + names.join("・") + "の原材料にあります");
  });
  return L;
}
function renderIngCheck(box) {
  const c = h("section", "card"); c.appendChild(h("div", "card-title", "原材料のチェック"));
  const al = splitWords(state.cat.allergy), wa = splitWords(state.cat.watch);
  if (!al.length && !wa.length) c.appendChild(h("p", "note", "アレルギー・気になる原材料を入れると、フードの原材料から探します。"));
  const part = (title, words, cls) => {
    if (!words.length) return;
    c.appendChild(h("div", "memo-lab", title));
    ingHits(words).forEach(x => {
      const row = h("div", "ing-row" + (x.foods.length ? " " + cls : ""));
      row.appendChild(h("span", "ing-word", x.w));
      row.appendChild(h("span", "ing-res", x.foods.length ? "あり:" + x.foods.join("、") : "該当なし"));
      c.appendChild(row);
    });
  };
  part("アレルギー", al, "hit");
  part("気になる原材料", wa, "watch");
  const noIng = state.foods.filter(f => !f.ingredients).map(f => f.name);
  if (noIng.length && (al.length || wa.length)) c.appendChild(h("p", "note warn-note", "原材料が未入力のフード(チェックできません):" + noIng.join("、")));
  more(c, "調べ方", ["言葉が同じかどうかだけで調べます。", "「鶏」と「チキン」「家禽」のような言い換えは見つけられないので、原材料の言い方に合わせてメモに入れてください。"]);
  const b = h("button", "outline small", "アレルギー・気になる原材料を入れる"); b.type = "button"; b.addEventListener("click", askMemo); c.appendChild(b);
  box.appendChild(c);
}

/* ---------- 設定・バックアップ・前の版の記録 ---------- */
function fillSettings() {
  const s = state.settings;
  $("setLimit").value = s.limit; $("setReward").value = s.rewardLimit;
  $("setPrevAlert").value = s.prevAlertDays; $("setScale").value = s.scaleStep; $("setCoef").value = s.coef; $("setVetKcal").value = s.kcalVet; $("setMeals").value = s.meals; $("setUsual").value = s.usualG; $("setDryAlert").value = s.dryAlertDays; $("setAvgDays").value = s.avgDays; $("setAlert").value = s.alertDays; $("setCutoff").value = s.cutoff; $("setPrice").value = fmtPrice(s.price);
  $("v1Card").hidden = !hasV1();
  $("setMe").value = myName();
  const lb = s.lastBackup ? new Date(s.lastBackup) : null;
  $("backupLine").textContent = lb ? "最後に書き出した日:" + lb.getFullYear() + "年" + (lb.getMonth() + 1) + "月" + lb.getDate() + "日(30日たつと、画面の上でお知らせします)" : "まだ書き出していません";
}
function bindSetting(id, key, min) {
  $(id).addEventListener("change", e => {
    const v = parseFloat(e.target.value);
    if (!isFinite(v) || v < min) { fillSettings(); toast("正しい数字を入れてください"); return; }
    saveSettings(Object.assign({}, state.settings, { [key]: key === "price" ? Math.round(v * 100) / 100 : v }));
  });
}
function showSettings(on) {
  $("settingsView").hidden = !on; $("mainView").hidden = on; $("btnSettings").hidden = on; $("nav").hidden = on;
  if (on) fillSettings();
  window.scrollTo(0, 0);
}
// バックアップの書き出し。share=true なら、スマホの「共有」の画面を開き、ドライブなどに直接送れる(2026-12-05)
async function exportBackup(share) {
  const out = { app: "cat-feeding", version: 2, exportedAt: new Date().toISOString(), settings: state.settings, events: events.map(e => Object.assign({}, e)) };
  const blob = new Blob([JSON.stringify(out, null, 1)], { type: "application/json" });
  const n = new Date();
  const name = "ナギのごはん記録バックアップ_" + n.getFullYear() + pad(n.getMonth() + 1) + pad(n.getDate()) + ".json";
  if (share) {
    try { await navigator.share({ files: [new File([blob], name, { type: "application/json" })], title: "ごはん記録バックアップ" }); }
    catch (e) {
      if (e && e.name === "AbortError") toast("やめました(まだ書き出していません)");
      else toast("送れませんでした。下の「このスマホに保存」を使ってください", 4000);
      return;
    }
  } else {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  saveSettings(Object.assign({}, state.settings, { lastBackup: Date.now() }));
  toast(share ? "バックアップを送りました(送り先で保存できたか確かめてください)" : "バックアップをこのスマホに書き出しました(ドライブなどにも置くと安心です)", 4000);
}
function canShareFile() {
  try { return !!(navigator.canShare && navigator.canShare({ files: [new File(["{}"], "a.json", { type: "application/json" })] })); } catch (e) { return false; }
}

// 前の版(このスマホだけ)の記録 → できごとの並び
function convertV1(d) {
  const settings = normSettings(d.settings);
  const list = [];
  (Array.isArray(d.logs) ? d.logs : []).forEach(l => {
    if (!l || !isFinite(l.t) || !(l.u > 0)) return;
    const e = { id: "v1-" + l.id + "-" + l.t, k: "f", t: Number(l.t), u: Math.round(l.u) };
    if (isFinite(l.c)) e.c = Number(l.c);
    list.push(e);
  });
  Object.keys(d.rewardDays || {}).forEach(day => { if (d.rewardDays[day]) list.push({ id: "v1-w-" + day, k: "w", t: keyToDate(day).getTime(), day, on: true }); });
  if (d.stockSet) {
    const stock = Math.max(0, Math.round(Number(d.stock) || 0));
    let lots = (Array.isArray(d.lots) ? d.lots : []).filter(x => x && x.u > 0 && isFinite(x.p)).map(x => ({ u: Math.round(x.u), p: Number(x.p) }));
    if (lots.reduce((a, x) => a + x.u, 0) !== stock) lots = stock ? [{ u: stock, p: settings.price }] : [];
    const lastT = list.reduce((m, e) => Math.max(m, e.t), 0);
    list.push({ id: "v1-s", k: "s", t: Math.max(Date.now(), lastT + 1), lots, set: true });
  }
  return { events: list, settings };
}
function readV1() { try { const raw = localStorage.getItem(V1KEY); return raw ? JSON.parse(raw) : null; } catch (e) { return null; } }
function hasV1() {
  let moved = false; try { moved = !!localStorage.getItem(MIGRATED); } catch (e) { /* なし */ }
  const d = readV1();
  return !moved && !!d && ((Array.isArray(d.logs) && d.logs.length > 0) || !!d.stockSet);
}
async function replaceWith(conv, question) {
  if (events.length && !confirm(question)) return false;
  try {
    await store.replaceAll(conv.events, conv.settings);
    rawSettingsCache = conv.settings; events = conv.events.slice(); refresh(); fillSettings();
    return true;
  } catch (e) { toast("置き換えられませんでした(ネットにつないでもう一度)"); return false; }
}
async function moveV1() {
  const d = readV1(); if (!d) return;
  const where = store.mode === "fire" ? "共有の記録" : "いまの記録";
  const ok = await replaceWith(convertV1(d), where + "を、このスマホの前の記録で置き換えます。よろしいですか?");
  if (ok) { try { localStorage.setItem(MIGRATED, new Date().toISOString()); } catch (e) { /* なし */ } fillSettings(); toast("前の記録を移しました"); }
}
function importBackup(file) {
  const r = new FileReader();
  r.onload = async () => {
    let conv;
    try {
      const o = JSON.parse(r.result);
      if (o && o.version === 2 && Array.isArray(o.events)) conv = { events: o.events, settings: normSettings(o.settings) };
      else {
        const d = o && o.data ? o.data : o;
        if (!d || !Array.isArray(d.logs) || !d.settings) throw new Error("形式が違います");
        conv = convertV1(d);
      }
    } catch (e) { toast("読み込めませんでした(ファイルを確認してください)"); return; }
    const where = store.mode === "fire" ? "共有の記録" : "いまの記録";
    if (await replaceWith(conv, where + "を、バックアップの内容で置き換えます。よろしいですか?")) toast("バックアップを読み込みました");
  };
  r.readAsText(file);
}

/* ---------- そろそろ買う・月のまとめ・獣医さん向けの一覧(2026-12-05 ユーザー指示) ---------- */
// 在庫があと何日分かを、全部の品物で集める(どれも推定)。thr=この日数以下なら「そろそろ買う」。x=true は、すでに別の知らせがあるフード以外
function buyItems() {
  const out = [], a = state.settings;
  if (state.stockSet && limitUnits() > 0) out.push({ name: fname("pate"), days: state.stock / limitUnits(), thr: a.alertDays });
  for (const f of state.foods) {
    if (isG(f.type)) { const i = dryInfo(f, Date.now()); if (i.set && i.days !== null) out.push({ name: f.name, days: i.days, thr: a.dryAlertDays }); }
    else if (f.type === "treat") {
      const b = treatBags(f), s = b ? null : (treatStock(f) || treatStockG(f));
      const d = b && b.days !== null ? b.days : (s && s.days !== null ? s.days : null);
      if (d !== null) out.push({ name: f.name, days: d, thr: a.alertDays, x: true });
    }
  }
  goodsState().list.forEach(g => { const s = goodsStats(g); if (s.daysLeft !== null) out.push({ name: g.def.name, days: s.daysLeft, thr: a.alertDays, x: true }); });
  return out.sort((p, q) => p.days - q.days);
}
function buyAlertLines() {
  return buyItems().filter(i => i.x && i.days <= i.thr).map(i => i.name + "が残り約" + Math.max(1, Math.ceil(i.days)) + "日分です(推定)。そろそろ買う目安です");
}
function renderBuyCard() {
  const items = buyItems().slice(0, 8), box = $("buyList"); box.innerHTML = "";
  $("buyCard").hidden = !items.length;
  items.forEach(i => {
    const low = i.days <= i.thr, r = h("div", "food-row" + (low ? " buy-low" : ""));
    const lab = h("span", "food-lab", i.name); if (low) lab.appendChild(h("span", "buy-tag", "そろそろ"));
    r.appendChild(lab);
    r.appendChild(h("span", "food-val", "あと約" + Math.max(0, Math.round(i.days)) + "日(" + mdText(Date.now() + i.days * DAY) + "ごろまで)"));
    box.appendChild(r);
  });
}

// 月のまとめ
let monthOff = 0; // 0=今月・-1=先月
function monthInfo(off) {
  const n = new Date(), d = new Date(n.getFullYear(), n.getMonth() + off, 1);
  const ym = d.getFullYear() + "-" + pad(d.getMonth() + 1), last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const today = dayKey(Date.now()), keys = [];
  for (let i = 1; i <= last; i++) { const k = ym + "-" + pad(i); if (k <= today) keys.push(k); }
  return { ym, keys, y: d.getFullYear(), m: d.getMonth() + 1 };
}
function monthLines(off) {
  const mi = monthInfo(off), L = [];
  if (!mi.keys.length) return [["", ["まだ記録がありません"]]];
  const totals = dayTotals(), tg = targetKcal();
  // 食事
  const ks = mi.keys.map(k => kcalOfDay(k)).filter(c => c.total > 0);
  const eat = [];
  if (ks.length) {
    const avg = ks.reduce((s, c) => s + c.total, 0) / ks.length, unk = ks.some(c => c.unknown);
    eat.push("1日の平均 " + r0(avg) + "kcal(記録のある" + ks.length + "日)" + (unk ? "・仮(カロリー未入力のフードあり)" : ""));
    if (tg) eat.push("いまの目安 " + r0(tg.kcal) + "kcal の約" + Math.round(avg / tg.kcal * 100) + "%(" + (tg.vet ? "獣医さん確認" : "推定") + ")");
  } else eat.push("ごはんの記録がありません");
  const over = mi.keys.filter(k => totals[k] > adjLimit(k, totals)).length;
  eat.push("カルカンの上限を超えた日 " + over + "日");
  L.push(["食事", eat]);
  // おやつ
  const tr = [];
  state.foods.filter(f => f.type === "treat").forEach(f => {
    const n = state.treats.filter(x => x.f === f.fid && mi.keys.includes(dayKey(x.t))).reduce((s, x) => s + x.n, 0);
    if (n > 0) tr.push(f.name + " " + trim(n) + useOf(f));
  });
  if (tr.length) L.push(["おやつ", tr]);
  // 体重
  const ws = state.weights.filter(p => monthKey(p.t) === mi.ym);
  const prevM = monthInfo(off - 1).ym, wp = state.weights.filter(p => monthKey(p.t) === prevM);
  const wl = [];
  if (ws.length) {
    const first = ws[0], last = ws[ws.length - 1];
    wl.push(ws.length === 1 ? "測った回数 1回:" + fmtKg(last.w) : "月の初め " + fmtKg(first.w) + " → 月の終わり " + fmtKg(last.w) + "(" + (last.w - first.w >= 0 ? "+" : "−") + Math.abs(last.w - first.w).toFixed(2) + "kg・" + ws.length + "回測定)");
    if (wp.length) { const m1 = meanOf(ws.map(p => p.w)), m0 = meanOf(wp.map(p => p.w)); wl.push("前の月の平均との差 " + (m1 - m0 >= 0 ? "+" : "−") + Math.abs(m1 - m0).toFixed(2) + "kg"); }
    wl.push("(体重計の誤差 ±" + state.settings.scaleStep + "kgほど・推定)");
  } else wl.push("体重の記録がありません");
  L.push(["体重", wl]);
  // 出費
  const sp = spendByMonth([mi.ym, prevM]), cur = sp[mi.ym], prv = sp[prevM];
  const tot = s => s.wet + s.dry + s.treat + s.goods + s.vet, yen = n => Math.round(n).toLocaleString("ja-JP") + "円";
  const spl = ["合計 " + yen(tot(cur)) + (tot(prv) > 0 ? "(前の月より " + (tot(cur) - tot(prv) >= 0 ? "+" : "−") + yen(Math.abs(tot(cur) - tot(prv))) + ")" : "")];
  spl.push("ウェット " + yen(cur.wet) + "・ドライ " + yen(cur.dry) + "・おやつ " + yen(cur.treat));
  spl.push("日用品 " + yen(cur.goods) + "・通院 " + yen(cur.vet));
  spl.push("(値段を入れていない買い物は入りません)");
  L.push(["出費", spl]);
  // 通院
  const vt = events.filter(e => e && e.k === "vt" && isFinite(e.t) && monthKey(e.t) === mi.ym).sort((a, b) => a.t - b.t);
  if (vt.length) L.push(["通院", vt.map(e => mdText(e.t) + " " + (e.hospital || "") + (e.what ? "・" + e.what : ""))]);
  return L;
}
function renderMonth() {
  const mi = monthInfo(monthOff), box = $("monthBody"); box.innerHTML = "";
  $("monthLabel").textContent = mi.y + "年" + mi.m + "月" + (monthOff === 0 ? "(いままで)" : "");
  $("monthNext").disabled = monthOff >= 0;
  monthLines(monthOff).forEach(([title, lines]) => {
    if (title) box.appendChild(h("div", "month-sec", title));
    lines.forEach(x => box.appendChild(h("p", "note", x)));
  });
}

// 獣医さん向けの一覧(直近14日の食事・体重・通院・予防などを1画面に。コピーして送れる)
function vetSections() {
  const now = Date.now(), cat = state.cat, S = [];
  const bi = [];
  bi.push((cat.name || "名前未入力") + (cat.birth ? "・" + ageText(cat.birth) + "(" + cat.birth.replace(/-/g, "/") + "生まれ)" : "") + (SEX[cat.sex] ? "・" + SEX[cat.sex] : "") + (cat.neut ? "・避妊去勢" + NEUT[cat.neut] : ""));
  if (cat.hospital) bi.push("かかりつけ:" + cat.hospital);
  S.push(["基本", bi]);
  const mm = [];
  [["持病", cat.disease], ["飲んでいる薬", cat.meds], ["アレルギー", cat.allergy]].forEach(([l, v]) => { if (v) mm.push(l + ":" + v); });
  S.push(["持病・薬・アレルギー", mm.length ? mm : ["未入力"]]);
  const wl = [], cw = currentWeight();
  if (cw !== null) wl.push("いまの体重 " + fmtKg(cw) + (Number(cat.goal) > 0 ? "(目標 " + cat.goal + "kg)" : "") + "・" + weightChange(now));
  state.weights.slice(-6).forEach(p => wl.push(mdText(p.t) + " " + fmtKg(p.w)));
  [["dr", "Dr.の体型評価"], ["us", "私たちの体型評価"]].forEach(([w, n]) => { const b = latestBcs(w); if (b) wl.push(n + " " + b.s + "/9(" + mdText(b.t) + ")"); });
  S.push(["体重", wl.length ? wl : ["記録なし"]]);
  // 食事:直近14日
  const keys = []; for (let i = 0; i < 14; i++) keys.push(shiftKey(dayKey(now), -i));
  const cs = keys.map(k => kcalOfDay(k)).filter(c => c.total > 0), tg = targetKcal(), el = [];
  if (cs.length) {
    const avg = cs.reduce((s, c) => s + c.total, 0) / cs.length;
    el.push("直近14日の1日平均 " + r0(avg) + "kcal(記録のある" + cs.length + "日)" + (tg ? "/目安 " + r0(tg.kcal) + "kcal(" + (tg.vet ? "獣医さん確認" : "推定") + ")" : "") + (cs.some(c => c.unknown) ? "・仮(カロリー未入力のフードあり)" : cs.some(c => c.est) ? "・目分量を含む(推定)" : ""));
    const inK = x => keys.includes(dayKey(x.t));
    const pu = state.logs.filter(inK).reduce((s, l) => s + l.u, 0);
    if (pu > 0) el.push(shortName(state.foodMap.pate) + " 1日平均 " + trim(Math.round(pu / U / cs.length * 100) / 100) + "袋");
    state.foods.filter(f => isG(f.type)).forEach(f => { const g = state.dryFeeds.filter(d => d.f === f.fid && inK(d)).reduce((s, d) => s + d.g, 0); if (g > 0) el.push(f.name + " 1日平均 " + fmtG(g / cs.length) + "g"); });
    state.foods.filter(f => f.type === "treat").forEach(f => { const n = state.treats.filter(x => x.f === f.fid && inK(x)).reduce((s, x) => s + x.n, 0); if (n > 0) el.push(f.name + " 14日で " + trim(n) + useOf(f)); });
  } else el.push("直近14日のごはんの記録がありません");
  appetiteAlertLines().forEach(x => el.push("※" + x));
  S.push(["食事(直近14日)", el]);
  const vts = events.filter(e => e && e.k === "vt" && isFinite(e.t)).sort((a, b) => b.t - a.t).slice(0, 3);
  S.push(["通院(新しい3件)", vts.length ? vts.map(e => dateStr(e.t).replace(/-/g, "/") + " " + (e.hospital || "") + (e.what ? "・" + e.what : "") + (e.memo ? "(" + e.memo + ")" : "")) : ["記録なし"]]);
  S.push(["予防・健診", prevView().map(p => p.name + ":前回 " + (p.last ? p.last.replace(/-/g, "/") : "未入力") + (p.next ? "・次回 " + p.next.replace(/-/g, "/") + "(" + daysLabel(p.days) + ")" : ""))]);
  return S;
}
function showVet() {
  const S = vetSections(), box = $("vetBody"); box.innerHTML = "";
  box.appendChild(h("p", "note", "作った日:" + dateStr(Date.now()).replace(/-/g, "/") + "(「推定」「仮」は目安です。診断ではありません)"));
  S.forEach(([t, ls]) => { box.appendChild(h("h4", null, t)); ls.forEach(x => box.appendChild(h("p", null, x))); });
  $("dlgVet").showModal();
}
function copyVet() {
  const txt = "【" + (state.cat.name || "猫") + " 獣医さん向けの一覧 " + dateStr(Date.now()).replace(/-/g, "/") + "】\n" + vetSections().map(([t, ls]) => "■" + t + "\n" + ls.map(x => "・" + x).join("\n")).join("\n\n");
  const ok = () => toast("コピーしました。メモやメッセージに貼り付けられます", 3000, false);
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(ok, () => toast("コピーできませんでした", 2600, false));
  else toast("コピーできませんでした", 2600, false);
}

/* ---------- 起動 ---------- */
async function init() {
  const sel = $("setCutoff");
  for (let h = 0; h < 24; h++) { const o = document.createElement("option"); o.value = h; o.textContent = h + "時"; sel.appendChild(o); }
  document.querySelectorAll(".rec").forEach(b => b.addEventListener("click", () => record(Number(b.dataset.u))));
  document.querySelectorAll(".buy[data-n]").forEach(b => b.addEventListener("click", () => askBuy(Number(b.dataset.n))));
  $("btnBuyOther").addEventListener("click", () => askNumber("バラで買った数", "買った袋の数", "", "1", v => { if (v > 0) askBuy(v); }));
  $("btnRecount").addEventListener("click", askRecount);
  $("btnUndo").addEventListener("click", undo);
  $("btnOldStock").addEventListener("click", askOldStock);
  $("dlgCancel").addEventListener("click", () => $("dlg").close("cancel"));
  $("reward").addEventListener("change", e => {
    addEvent({ id: newId(), k: "w", t: Date.now(), day: dayKey(Date.now()), on: e.target.checked });
  });
  $("btnSettings").addEventListener("click", () => showSettings(true));
  $("btnArt").addEventListener("click", () => $("artDialog").showModal());
  $("artDialog").addEventListener("click", () => $("artDialog").close());
  $("btnBack").addEventListener("click", () => showSettings(false));
  bindSetting("setLimit", "limit", 0.25); bindSetting("setReward", "rewardLimit", 0.25);
  bindSetting("setAlert", "alertDays", 1); bindSetting("setCutoff", "cutoff", 0); bindSetting("setPrice", "price", 0);
  bindSetting("setPrevAlert", "prevAlertDays", 0); bindSetting("setScale", "scaleStep", 0.01); bindSetting("setCoef", "coef", 0.1); bindSetting("setVetKcal", "kcalVet", 0);
  bindSetting("setMeals", "meals", 1); bindSetting("setUsual", "usualG", 1); bindSetting("setDryAlert", "dryAlertDays", 1); bindSetting("setAvgDays", "avgDays", 1);
  $("setMe").addEventListener("change", e => {
    const v = e.target.value.trim().slice(0, 10);
    try { if (v) localStorage.setItem(MEKEY, v); else localStorage.removeItem(MEKEY); } catch (er) { toast("保存できませんでした"); return; }
    e.target.value = v; toast(v ? "呼び名を「" + v + "」にしました" : "呼び名を消しました");
  });
  $("btnExport").addEventListener("click", () => exportBackup(false));
  $("btnShareBackup").hidden = !canShareFile();
  $("btnShareBackup").addEventListener("click", () => exportBackup(true));
  $("btnImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ""; });
  $("dlg2Cancel").addEventListener("click", () => $("dlg2").close("cancel"));
  document.querySelectorAll("#nav button").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("btnAddFood").addEventListener("click", () => askFood(null));
  $("btnAddFood2").addEventListener("click", () => askFood(null));
  $("btnAddGoods").addEventListener("click", () => askGoods(null));
  $("btnSync").addEventListener("click", async () => {
    if (!store) return;
    toast("つなぎ直しています…");
    offlineSince = Date.now(); setTimeout(render, SYNC_WAIT_MS + 500); render();
    await store.reconnect();
  });
  $("btnMoveV1").addEventListener("click", moveV1);
  $("monthPrev").addEventListener("click", () => { monthOff--; renderMonth(); });
  $("monthNext").addEventListener("click", () => { if (monthOff < 0) { monthOff++; renderMonth(); } });
  $("vetClose").addEventListener("click", () => $("dlgVet").close());
  $("vetCopy").addEventListener("click", copyVet);
  $("btnLogin").addEventListener("click", () => store && store.login());
  $("btnLogoutGate").addEventListener("click", () => store && store.logout());
  $("btnLogout").addEventListener("click", () => { if (confirm("ログアウトしますか?")) store.logout(); });

  showView();
  store = await createStore(
    (list, s) => { serverEvents = list; events = list; rawSettingsCache = s; refresh(); if (!$("settingsView").hidden) fillSettings(); },
    st => {
      status = st;
      if (st.state === "ready" && st.mode === "fire") {
        if (st.offline) { if (!offlineSince) { offlineSince = Date.now(); setTimeout(render, SYNC_WAIT_MS + 500); } }
        else { offlineSince = null; lastSyncAt = Date.now(); }
      }
      render();
    },
    // 保存に失敗したとき:画面に出ていた分を、保存されている記録に戻して、はっきり知らせる(黙って消えないように)
    msg => { events = serverEvents.slice(); refresh(); toast(msg + "。入力した内容は保存されていません", 6000); }
  );
  setInterval(render, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
/* ---------- 日用品(猫砂・猫草。2026-12-04 ユーザー指示) ----------
   できごとの種類:gd=日用品の登録{gid,type(litter/grass),name,maker,unit(買う単位:袋/個/パック),cap(猫砂の1袋の内容量の目安),capu(kg/L/g),per(猫草の1パックの入り数・個),price,shop,del}
   gb=買った{gid,n(買った袋・パックの数),p(1袋・1パックの値段),cap,per,shop} gu=使った{gid,n,kd('add'=猫砂の追加。無いときは全部交換・猫草の使い始め)} gr=今ある数を数え直した{gid,n}
   在庫=買った数−使った数(数え直しはその数に置き換える)。猫草は個で数える(買った数×入り数)。猫砂は袋で数え、追加は 1/3袋 のように小数で持つ。
   使い切るまでの日数=在庫が0より多くなった買い物から0になるまで。ペース・次の目安・あと何日分は、使った記録の間隔からの推定。 */
const GOODS_TYPE = { litter: "猫砂", grass: "猫草" };
const GOODS_UNITS = ["袋", "個", "パック"], GOODS_CAPU = ["kg", "L", "g"];
const FRACS = [[0.25, "1/4"], [1 / 3, "1/3"], [0.5, "1/2"], [2 / 3, "2/3"], [0.75, "3/4"]];
// 量の読みやすい書き方(0.3333袋 → 1/3袋・1.5袋 → 1と1/2袋)
function gAmt(n, u) {
  n = Number(n) || 0;
  const w = Math.floor(n + 0.02), r = n - w;
  if (r < 0.02) return w + u;
  const f = FRACS.find(x => Math.abs(x[0] - r) < 0.02);
  return f ? (w ? w + "と" + f[1] : f[1]) + u : trim(n) + u;
}
let goodsCache = null;
function goodsState() {
  const ev = events.filter(e => e && isFinite(e.t) && ["gd", "gb", "gu", "gr"].includes(e.k)).sort((a, b) => a.t - b.t || String(a.id).localeCompare(String(b.id)));
  const G = {}, order = [];
  for (const e of ev) if (e.k === "gd" && e.gid) {
    if (!G[e.gid]) { G[e.gid] = { gid: e.gid, def: null, stock: 0, buys: [], oldBuys: [], uses: [], cycles: [], start: null }; order.push(e.gid); }
    G[e.gid].def = e;
  }
  const EPS = 0.0001;
  for (const e of ev) {
    const g = G[e.gid]; if (!g || e.k === "gd") continue;
    const n = Number(e.n) > 0 ? Number(e.n) : (e.k === "gr" ? 0 : 1);
    if (e.k === "gb") { const per = g.def.type === "grass" ? (Number(e.per) > 0 ? Number(e.per) : (Number(g.def.per) > 0 ? Number(g.def.per) : 1)) : 1; if (g.stock <= EPS) g.start = e.t; g.stock += n * per; (e.ud ? g.oldBuys : g.buys).push(e); }
    else if (e.k === "gu") { g.stock = Math.max(0, g.stock - n); g.uses.push({ t: e.t, n, add: e.kd === "add" }); if (g.stock <= EPS && g.start !== null) { g.cycles.push(e.t - g.start); g.start = null; } }
    else if (e.k === "gr") { g.stock = n; if (n <= EPS) { if (g.start !== null) g.cycles.push(e.t - g.start); g.start = null; } else if (g.start === null) g.start = e.t; }
  }
  return { G, list: order.map(id => G[id]).filter(g => g.def && !g.def.del) };
}
const gDef = id => { const g = goodsCache && goodsCache.G[id]; return g && g.def ? g.def : null; };
const gName = id => { const d = gDef(id); return d ? d.name : "(消した日用品)"; };
const gBuyUnit = id => { const d = gDef(id); return (d && d.unit) || "袋"; };      // 買う単位
const gStockUnit = id => { const d = gDef(id); return d && d.type === "grass" ? "個" : gBuyUnit(id); }; // 在庫・使う単位(猫草は個)
const gType = id => { const d = gDef(id); return d ? d.type : "litter"; };
const gYen = n => String(Math.round(Number(n) * 100) / 100); // 値段は 481円・68.71円 のように、小数が無ければ付けない
const avgOf = a => a.reduce((x, y) => x + y, 0) / a.length;
const yenText = n => Math.round(n).toLocaleString("ja-JP");
const dayN = ms => Math.max(0, Math.round(ms / DAY));
const mdText = ts => { const d = new Date(ts); return (d.getMonth() + 1) + "/" + d.getDate(); };
const intervals = ts => { const a = []; for (let i = 1; i < ts.length; i++) a.push(ts[i] - ts[i - 1]); return a.slice(-5); };
function goodsStats(g) {
  const s = {}, all = g.uses, full = all.filter(x => !x.add), adds = all.filter(x => x.add);
  s.left = g.stock;
  // ペース:使った分は、使った時点で入れて次の記録まで持つものとして、最初〜最後の記録の間の日数 ÷ 最後より前に使った数
  if (all.length >= 2) {
    const consumed = all.slice(0, -1).reduce((a, x) => a + x.n, 0), span = all[all.length - 1].t - all[0].t;
    s.perUnit = consumed > 0 && span > 0 ? span / consumed : null;
  } else s.perUnit = null;
  s.daysLeft = s.perUnit && g.stock > 0 ? g.stock * s.perUnit / DAY : null;
  s.lastFull = full.length ? full[full.length - 1].t : null;
  const fi = intervals(full.map(x => x.t)); s.fullEvery = fi.length ? avgOf(fi) : null;
  s.next = s.lastFull && s.fullEvery ? s.lastFull + s.fullEvery : null;
  s.lastAdd = adds.length ? adds[adds.length - 1].t : null;
  const ai = intervals(adds.map(x => x.t)); s.addEvery = ai.length ? avgOf(ai) : null;
  const cy = g.cycles.slice(-5); s.cycle = cy.length ? avgOf(cy) : null; s.cycleN = cy.length;
  const bi = intervals(g.buys.map(x => x.t)); s.buyEvery = bi.length ? avgOf(bi) : null;
  const lb = g.buys.slice().reverse().find(b => Number(b.p) > 0);
  s.lastP = lb ? Number(lb.p) : (g.def.price > 0 ? Number(g.def.price) : null);
  s.lastPer = lb && Number(lb.per) > 0 ? Number(lb.per) : (g.def.per > 0 ? Number(g.def.per) : null);
  const lc = g.buys.slice().reverse().find(b => Number(b.cap) > 0);
  s.cap = lc ? Number(lc.cap) : (g.def.cap > 0 ? Number(g.def.cap) : null);
  return s;
}
function goodsBuyText(e) {
  const d = gDef(e.gid) || {}, u = gBuyUnit(e.gid), cu = d.capu || "";
  let tx = gName(e.gid) + " を買った " + trim(e.n || 1) + u;
  const price = e.p > 0 ? "1" + u + " " + fmtPrice(e.p) + "円・税込" : "";
  if (d.type === "grass") {
    const per = Number(e.per) > 0 ? Number(e.per) : (Number(d.per) > 0 ? Number(d.per) : 0);
    tx += "(" + (per ? per + "個入り" : "") + (per && price ? "・" : "") + price + ")";
    if (per && e.p > 0) tx += "・1個あたり " + fmtPrice(Math.round(e.p / per * 100) / 100) + "円";
    return tx.replace("()", "") + (e.shop ? "・" + e.shop : "");
  }
  if (price) tx += "(" + price + ")";
  if (e.cap > 0) { tx += "・" + trim(e.cap) + cu + "入り"; if (e.p > 0 && cu) tx += "・1" + cu + "あたり " + fmtPrice(Math.round(e.p / e.cap * 100) / 100) + "円"; }
  return tx + (e.shop ? "・" + e.shop : "");
}
EV_TEXT.gb = e => goodsBuyText(e) + (e.ud ? "・購入日不明(古い在庫)" : "");
EV_TEXT.gu = e => gName(e.gid) + (gType(e.gid) === "grass" ? " を使い始めた " : e.kd === "add" ? " に砂を足した " : " を全部交換した ") + gAmt(e.n || 1, gStockUnit(e.gid));
EV_TEXT.gr = e => gName(e.gid) + " の在庫を数え直し " + gAmt(e.n || 0, gStockUnit(e.gid));

function renderGoods() {
  goodsCache = goodsState();
  const box = $("goodsBody"); box.innerHTML = "";
  const list = goodsCache.list;
  if (!list.length) box.appendChild(h("p", "note", "猫砂・猫草は、下のボタンで登録します。買った記録・使った記録から、残り・次の交換の目安・出費を出します。値段が分からない在庫は、登録のときに「いまある数」だけ入れれば大丈夫です。"));
  list.forEach(g => {
    const d = g.def, bu = d.unit || "袋", su = d.type === "grass" ? "個" : bu, s = goodsStats(g), grass = d.type === "grass";
    const c = h("section", "card food goods");
    const head = h("div", "food-head");
    head.appendChild(h("span", "food-name", d.name));
    head.appendChild(h("span", "chip-type t-" + (grass ? "treat" : "dry"), GOODS_TYPE[d.type] || d.type));
    c.appendChild(head);
    const rows = [];
    if (d.maker) rows.push(["メーカー", d.maker]);
    rows.push(["在庫", g.buys.length || g.uses.length || g.stock > 0 ? "あと" + gAmt(s.left, su) + (s.daysLeft !== null ? "・約" + Math.round(s.daysLeft) + "日分(推定)" : "") : "まだ記録がありません"]);
    if (grass) {
      rows.push(["前回の使い始め", s.lastFull ? mdText(s.lastFull) + "(" + dayN(Date.now() - s.lastFull) + "日前)" : "記録なし"]);
      if (s.perUnit) rows.push(["使うペース", "1個あたり 約" + trim(s.perUnit / DAY) + "日(推定)"]);
      if (s.next) rows.push(["次の目安", mdText(s.next) + "ごろ(推定)"]);
    } else {
      rows.push(["前回の全部交換", s.lastFull ? mdText(s.lastFull) + "(" + dayN(Date.now() - s.lastFull) + "日前)" : "記録なし"]);
      if (s.fullEvery) rows.push(["全部交換の間隔", "平均 約" + dayN(s.fullEvery) + "日ごと(推定)"]);
      if (s.next) rows.push(["次の全部交換の目安", mdText(s.next) + "ごろ(推定)"]);
      if (s.lastAdd) rows.push(["前回の砂の追加", mdText(s.lastAdd) + "(" + dayN(Date.now() - s.lastAdd) + "日前)" + (s.addEvery ? "・平均 約" + dayN(s.addEvery) + "日ごと" : "")]);
      if (s.perUnit) rows.push(["使うペース", "1袋あたり 約" + trim(s.perUnit / DAY) + "日(推定)"]);
    }
    { const lb = g.buys.length ? g.buys[g.buys.length - 1].t : 0; rows.push(["前回の購入日", lb ? mdText(lb) + "(" + dayN(Date.now() - lb) + "日前)" : "記録なし"]); } // 2026-12-04
    if (s.cycle) rows.push(["使い切るまで", "平均 約" + dayN(s.cycle) + "日(" + s.cycleN + "回)"]);
    if (s.buyEvery) rows.push(["買う間隔", "平均 約" + dayN(s.buyEvery) + "日ごと"]);
    // 1袋(パック)の量・値段は、1項目1行で短く出す(2026-12-04)
    if (grass) { if (s.lastPer) rows.push(["1" + bu + "の入り数", s.lastPer + "個"]); }
    else if (s.cap && d.capu) rows.push(["1" + bu + "の内容量", trim(s.cap) + d.capu]);
    if (s.lastP) {
      rows.push(["1" + bu + "の値段", gYen(s.lastP) + "円(税込)"]);
      if (grass && s.lastPer) rows.push(["1個あたり", gYen(s.lastP / s.lastPer) + "円"]);
      if (!grass && s.cap && d.capu) rows.push(["1" + d.capu + "あたり", gYen(s.lastP / s.cap) + "円"]);
    } else rows.push(["1" + bu + "の値段", "未入力"]);
    if (d.shop) rows.push(["購入先", d.shop]);
    const gHas = g.buys.length || g.oldBuys.length || g.uses.length || g.stock > 0;
    const gLow = s.left <= 1.0001; // 日用品は、猫砂=あと1袋以下・猫草=あと1個以下で赤
    const gCls = !gHas ? " stock-none" : gLow ? " stock-low" : " stock-ok";
    rows.forEach(([lab, val]) => { const r = h("div", "food-row" + (lab === "在庫" ? " stock-row" + gCls : "")); r.appendChild(h("span", "food-lab", lab)); r.appendChild(h("span", "food-val", val)); c.appendChild(r); });
    if (!s.lastP) c.appendChild(h("p", "note", "値段は「買った」で入れると、出費に入ります(分からなければ空のままで大丈夫です)。"));
    else c.appendChild(h("p", "note", "値段は前回の購入価格です。"));
    // 店ごとの値段(1袋(パック)の平均。買った記録から)
    const by = {};
    g.buys.forEach(b => { if (b.shop && Number(b.p) > 0) { const q = by[b.shop] = by[b.shop] || { sum: 0, n: 0, last: 0 }; const k = Number(b.n) > 0 ? Number(b.n) : 1; q.sum += b.p * k; q.n += k; q.last = Math.max(q.last, b.t); } });
    const shops = Object.keys(by).map(k => ({ shop: k, avg: by[k].sum / by[k].n, last: by[k].last })).sort((a, b) => a.avg - b.avg);
    if (shops.length) {
      c.appendChild(h("div", "memo-lab", "店ごとの値段(1" + bu + "の平均・税込)"));
      shops.forEach((x, i) => {
        const r = h("div", "food-row"); r.appendChild(h("span", "food-lab shop-lab", x.shop));
        const v = h("span", "food-val", fmtPrice(x.avg) + "円");
        if (shops.length > 1 && i === 0) v.appendChild(h("span", "cheap", "いちばん安い"));
        v.appendChild(h("small", "shop-sub", "最後 " + mdText(x.last)));
        r.appendChild(v); c.appendChild(r);
      });
    }
    // 購入の記録(新しい順に3件)。日付・値段などを「直す」(2026-12-04)
    if (g.buys.length) {
      c.appendChild(h("div", "memo-lab", "購入の記録(新しい順・直近3件)"));
      g.buys.slice().sort((a, b) => b.t - a.t).slice(0, 3).forEach(b => {
        const r = h("div", "food-row"); r.appendChild(h("span", "food-lab shop-lab", dateStr(b.t)));
        const v = h("span", "food-val", trim(b.n) + bu + (b.p ? "・" + gYen(b.p) + "円" : "・値段なし")); v.appendChild(h("small", "shop-sub", b.shop || ""));
        const fx = h("button", "outline small", "直す"); fx.type = "button"; fx.style.cssText = "min-height:34px;padding:2px 16px;font-size:15px;margin-top:4px;width:auto"; fx.addEventListener("click", () => editGoodsEvent(b)); v.appendChild(fx);
        r.appendChild(v); c.appendChild(r);
      });
    }
    if (g.oldBuys.length) {
      c.appendChild(h("div", "memo-lab", "購入日不明の古い在庫"));
      g.oldBuys.forEach(b => {
        const r = h("div", "food-row"); r.appendChild(h("span", "food-lab shop-lab", "日付不明"));
        const v = h("span", "food-val", trim(b.n) + bu + (b.p ? "・" + gYen(b.p) + "円" : "")); v.appendChild(h("small", "shop-sub", b.shop || ""));
        const fx = h("button", "outline small", "直す"); fx.type = "button"; fx.style.cssText = "min-height:34px;padding:2px 16px;font-size:15px;margin-top:4px;width:auto"; fx.addEventListener("click", () => editGoodsEvent(b)); v.appendChild(fx);
        r.appendChild(v); c.appendChild(r);
      });
      c.appendChild(h("p", "note", "出費・値上がりグラフ・買う間隔には入っていません。日付が分かったら「直す」で入れます。"));
    }
    const bt = h("div", "goods-btns");
    const mk = (tx, fn) => { const b = h("button", "outline small", tx); b.type = "button"; b.addEventListener("click", fn); bt.appendChild(b); };
    mk("買った", () => askGoodsBuy(g));
    if (grass) mk("使い始めた", () => askGoodsUse(g, "full"));
    else { mk("全部交換した", () => askGoodsUse(g, "full")); mk("砂を足した", () => askGoodsUse(g, "add")); }
    mk("数え直す", () => askGoodsRecount(g));
    mk("編集", () => askGoods(g));
    c.appendChild(bt);
    box.appendChild(c);
  });
  // 月ごとの出費(直近6か月・猫砂/猫草)
  if (list.length || events.some(e => e && e.k === "gb")) {
    const sec = h("section", "card");
    sec.appendChild(h("div", "card-title", "月ごとの出費(買った金額・円)"));
    const t = h("div", "ktable gspend");
    const now = new Date(), months = [];
    for (let i = 0; i < 6; i++) { const dd = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push(dd.getFullYear() + "-" + pad(dd.getMonth() + 1)); }
    const sum = {}; months.forEach(m => sum[m] = { litter: 0, grass: 0 });
    events.forEach(e => { if (e && e.k === "gb" && !e.ud && Number(e.p) > 0) { const dd = new Date(e.t), m = dd.getFullYear() + "-" + pad(dd.getMonth() + 1); if (sum[m]) sum[m][gType(e.gid) === "grass" ? "grass" : "litter"] += e.p * (Number(e.n) > 0 ? Number(e.n) : 1); } });
    const hd = h("div", "krow khead"); ["月", "猫砂", "猫草", "合計"].forEach(x => hd.appendChild(h("span", null, x))); t.appendChild(hd);
    months.forEach(m => {
      const r = h("div", "krow"); r.appendChild(h("span", null, Number(m.slice(5)) + "月"));
      r.appendChild(h("span", null, yenText(sum[m].litter))); r.appendChild(h("span", null, yenText(sum[m].grass)));
      const tot = h("span", "ktot", yenText(sum[m].litter + sum[m].grass)); tot.appendChild(h("small", "kunit", "円")); r.appendChild(tot); t.appendChild(r);
    });
    sec.appendChild(t);
    sec.appendChild(h("p", "note", "値段を入れていない買い物は入りません。履歴タブの「月ごとの出費」の「日用品」の列にも入っています。"));
    box.appendChild(sec);
  }
}
function goodsShops() {
  const s = [];
  events.slice().sort((a, b) => b.t - a.t).forEach(e => { if (e && e.k === "gb" && e.shop && !s.includes(e.shop)) s.push(e.shop); });
  return s.concat(shopList().filter(x => !s.includes(x)));
}
// 登録:種類を選んでから、種類ごとの項目を出す(猫砂=内容量、猫草=1パックの入り数)
function askGoods(g) {
  if (g) return askGoodsFields(g.def.type, g);
  askForm("日用品を登録する", [{ name: "type", label: "種類", type: "select", options: [["litter", "猫砂"], ["grass", "猫草"]], value: "litter" }], v => setTimeout(() => askGoodsFields(v.type, null), 50));
}
function askGoodsFields(type, g) {
  const d = g ? g.def : null, grass = type === "grass";
  const fields = [{ name: "name", label: "商品名", type: "text", value: d ? d.name : "", required: true },
    { name: "maker", label: "メーカー名(任意)", type: "text", value: d && d.maker || "" },
    { name: "unit", label: "買う単位", help: grass ? "3個入りのパックなら「パック」" : "袋ごとなら「袋」", type: "select", options: GOODS_UNITS.map(x => [x, x]), value: d && d.unit || (grass ? "パック" : "袋") }];
  if (grass) fields.push({ name: "per", label: "1パックの入り数(個)", help: "3個入りなら 3。「買った」の画面に最初から入ります", type: "number", step: "1", value: d && d.per || 3 });
  else fields.push({ name: "cap", label: "ふだん買う1袋の内容量(数字だけ・任意)", help: "7kg なら「7」と入れます。単位は下で選びます。「買った」の画面に最初から入ります", type: "number", step: "any", value: d && d.cap || "" },
    { name: "capu", label: "↑の数字の単位(kg・L・g)", type: "select", options: GOODS_CAPU.map(x => [x, x]), value: d && d.capu || "kg" });
  fields.push({ name: "price", label: "ふだんの1" + (grass ? "パック" : "袋") + "の値段(税込・円・任意)", help: "分からないときは空のままで大丈夫です(出費には入りません)", type: "number", step: "0.01", value: d && d.price ? fmtPrice(d.price) : "" },
    { name: "shop", label: "購入先(任意)", type: "text", value: d && d.shop || "", list: goodsShops() });
  if (!g) fields.push({ name: "stock", label: grass ? "いまある個数(任意)" : "いまある袋の数(任意)", help: "買った記録が無い、いまの在庫です。値段が分からなくても入れられます。" + (grass ? "" : "開けている袋は 0.5 のように小数で入れます。") + "空なら入れません", type: "number", step: "any", value: "" });
  askForm(g ? "日用品を編集" : (GOODS_TYPE[type] + "を登録"), fields, v => {
    const e = { id: newId(), k: "gd", t: Date.now(), gid: g ? g.gid : newId(), type, name: (v.name || "").trim() || "(名前なし)" };
    if (v.maker && v.maker.trim()) e.maker = v.maker.trim();
    if (v.unit && v.unit !== "袋") e.unit = v.unit;
    if (grass && v.per > 0) e.per = Math.round(v.per);
    if (!grass && v.cap > 0) { e.cap = Math.round(v.cap * 100) / 100; e.capu = v.capu; }
    if (v.price > 0) e.price = Math.round(v.price * 100) / 100;
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    addEvent(e);
    if (!g && v.stock !== null && v.stock >= 0) addEvent({ id: newId(), k: "gr", t: Date.now() + 1, gid: e.gid, n: v.stock });
    toast("登録しました");
  }, g ? { onDelete: () => {
    if (!confirm("「" + d.name + "」を一覧から消します(これまでの記録は残ります)。よろしいですか?")) return;
    addEvent({ id: newId(), k: "gd", t: Date.now(), gid: g.gid, type: d.type, name: d.name, del: true }); toast("消しました");
  } } : null);
}
function askGoodsBuy(g) {
  const d = g.def, u = d.unit || "袋", s = goodsStats(g), grass = d.type === "grass", shop = (g.buys.slice().reverse().find(b => b.shop) || {}).shop || d.shop || "";
  const fields = [
    { name: "n", label: "買った" + u + "の数", type: "number", step: "any", value: 1, required: true },
    { name: "p", label: "1" + u + "の値段(税込・円)", help: "分からないときは空のままで大丈夫です(出費には入りません)", type: "number", step: "0.01", value: s.lastP ? fmtPrice(s.lastP) : "" }];
  if (grass) fields.push({ name: "per", label: "1" + u + "の入り数(個)", help: "3個入りなら 3", type: "number", step: "1", value: s.lastPer || 3, required: true });
  else if (d.capu || s.cap) fields.push({ name: "cap", label: "1" + u + "の内容量(" + (d.capu || "") + "・任意)", help: "袋ごとに違うときは、そのつど書き換えます", type: "number", step: "any", value: s.cap || "" });
  fields.push({ name: "shop", label: "購入先(任意)", type: "text", value: shop, list: goodsShops() },
    { name: "unk", label: "購入日", help: "古い在庫で買った日が分からないときは「不明」。在庫には足しますが、出費・値上がりグラフ・買う間隔・前回の購入日には入れません", type: "select", options: [["0", "分かる(下の日時)"], ["1", "不明(古い在庫)"]], value: "0" },
    { name: "when", label: "購入日時(「分かる」のとき)", type: "datetime-local", value: localDT(Date.now()) });
  askForm(d.name + " を買った", fields, v => {
    if (!(v.n > 0)) { toast(u + "の数を入れてください"); return; }
    const e = { id: newId(), k: "gb", t: v.unk === "1" ? Date.now() : readDT(v.when), gid: g.gid, n: v.n }; if (v.unk === "1") e.ud = true;
    if (v.p > 0) e.p = Math.round(v.p * 100) / 100;
    if (grass && v.per > 0) e.per = Math.round(v.per);
    if (!grass && v.cap > 0) e.cap = Math.round(v.cap * 100) / 100;
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    addEvent(e); toast(d.name + " " + trim(v.n) + u + "を記録しました");
  });
}
// 使った記録。猫砂は「全部交換した」と「砂を足した(追加)」の2つ。量は 1/3袋 のようにだいたいで入れる。猫草は1個ずつ「使い始めた」
function askGoodsUse(g, kind) {
  const d = g.def, grass = d.type === "grass", add = kind === "add", u = grass ? "個" : (d.unit || "袋");
  const title = d.name + (grass ? " を使い始めた" : add ? " に砂を足した" : " を全部交換した");
  const fields = [];
  if (grass) fields.push({ name: "n", label: "使い始めた個数", help: "ふつうは1", type: "number", step: "any", value: 1, required: true });
  else {
    const opts = [["0.25", "1/4"], ["0.3333", "1/3"], ["0.5", "1/2"], ["0.6667", "2/3"], ["0.75", "3/4"], ["1", "1"], ["1.5", "1と1/2"], ["2", "2"]].map(([v, t]) => [v, t + u]);
    fields.push({ name: "amt", label: add ? "足したおおよその量" : "使った量", help: add ? "日常の砂が少なくなったときに足した分。1袋7kgなら、1/3袋は約2.3kgです" : "全部交換したときに使った量(だいたいで大丈夫です)", type: "select", options: opts, value: add ? "0.3333" : "1" },
      { name: "other", label: "上の量にない場合(" + u + "・任意)", help: "入れると、上の選択より優先します", type: "number", step: "any", value: "" });
  }
  fields.push({ name: "when", label: "日時", type: "datetime-local", value: localDT(Date.now()) });
  askForm(title, fields, v => {
    const n = grass ? v.n : (v.other > 0 ? v.other : Number(v.amt));
    if (!(n > 0)) { toast("量を入れてください"); return; }
    const e = { id: newId(), k: "gu", t: readDT(v.when), gid: g.gid, n: Math.round(n * 10000) / 10000 };
    if (add) e.kd = "add";
    addEvent(e);
    toast(d.name + (grass ? " の使い始めを記録しました" : add ? " の追加(" + gAmt(e.n, u) + ")を記録しました" : " の全部交換を記録しました"));
  });
}
function askGoodsRecount(g) {
  const d = g.def, u = d.type === "grass" ? "個" : (d.unit || "袋");
  askForm(d.name + " の在庫を数え直す", [{ name: "n", label: "いま実際にある" + u + "の数", help: d.type === "grass" ? "" : "開けている袋は 0.5 のように小数で入れます", type: "number", step: "any", value: trim(g.stock), required: true }], v => {
    if (!(v.n >= 0)) { toast(u + "の数を入れてください"); return; }
    addEvent({ id: newId(), k: "gr", t: Date.now(), gid: g.gid, n: v.n }); toast("在庫を " + gAmt(v.n, u) + " にしました");
  });
}
// 履歴から、日用品の記録を直す(日付・時刻・数。買った記録は値段・内容量(入り数)・購入先も)
function editGoodsEvent(e) {
  const d = new Date(e.t), grass = gType(e.gid) === "grass", unit = e.k === "gb" ? gBuyUnit(e.gid) : gStockUnit(e.gid);
  const fields = [
    { name: "date", label: "日付", type: "date", value: dateStr(e.t), required: true },
    { name: "hh", label: "時", type: "select", options: Array.from({ length: 24 }, (_, i) => [i, String(i).padStart(2, "0")]), value: d.getHours() },
    { name: "mm", label: "分", type: "select", options: Array.from({ length: 60 }, (_, i) => [i, String(i).padStart(2, "0")]), value: d.getMinutes() },
    { name: "n", label: "数(" + unit + ")", help: e.k === "gu" && !grass ? "1/3袋 なら 0.3333" : "", type: "number", step: "any", value: e.n != null ? Math.round(e.n * 10000) / 10000 : "", required: true }];
  if (e.k === "gb") {
    fields.push({ name: "p", label: "1" + unit + "の値段(税込・円)", type: "number", step: "0.01", value: e.p ? fmtPrice(e.p) : "" });
    if (grass) fields.push({ name: "per", label: "1" + unit + "の入り数(個)", type: "number", step: "1", value: e.per || "" });
    else fields.push({ name: "cap", label: "1" + unit + "の内容量(任意)", type: "number", step: "any", value: e.cap || "" });
    fields.push({ name: "shop", label: "購入先(任意)", type: "text", value: e.shop || "", list: goodsShops() });
    if (e.ud) fields.unshift({ name: "unk", label: "購入日", help: "日付が分かったら「分かった」にして、下の日付・時刻を入れます", type: "select", options: [["1", "不明のまま"], ["0", "分かった(下の日付)"]], value: "1" });
  }
  askForm("記録を直す(" + EV_TEXT[e.k](e) + ")", fields, v => {
    const [y, mo, da] = String(v.date).split("-").map(Number);
    const t = new Date(y, mo - 1, da, Number(v.hh), Number(v.mm), 0, 0).getTime();
    if (!isFinite(t)) { toast("日付を入れてください"); return; }
    const stay = e.ud && v.unk !== "0";
    if (!stay && t > Date.now()) { toast("いまより後の時刻にはできません"); return; }
    if (!(v.n >= 0) || (e.k !== "gr" && !(v.n > 0))) { toast("数を入れてください"); return; }
    const ne = Object.assign({}, e, { t: stay ? e.t : t, n: v.n });
    if (e.ud && !stay) delete ne.ud;
    if (e.k === "gb") {
      if (v.p > 0) ne.p = Math.round(v.p * 100) / 100; else delete ne.p;
      if (grass) { if (v.per > 0) ne.per = Math.round(v.per); else delete ne.per; }
      else if (v.cap > 0) ne.cap = Math.round(v.cap * 100) / 100; else delete ne.cap;
      if (v.shop && v.shop.trim()) ne.shop = v.shop.trim(); else delete ne.shop;
    }
    events = events.filter(x => x !== e); events.push(ne); refresh();
    store.remove(e); store.add(ne);
    toast("記録を直しました");
  });
}

wrapParens(document.body); watchParens();
init();
