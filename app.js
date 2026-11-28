/* ごはん記録。記録は「できごと」の並び(store.js が保存・共有する)。
   在庫・コストなどは、できごとを時刻順にたどって毎回計算し直す。量は「12分の1袋」の整数で持つ。
   できごとの種類 k: f=ごはん{u} b=買った{u,p} r=在庫を数え直した{u} s=在庫の中身をそのまま置く{lots} w=ご褒美の日{day,on}
   (フード追加)fd=フードの登録{fid,name,type,...}(同じ fid は新しいものが勝つ・del で削除) d=ドライを食べた{f,g,m(w=計量 e=目分量)}
   db=ドライを買った{f,g,p} dr=ドライの在庫を数え直した{f,g} tr=おやつ{f,n} */
import { createStore } from "./store.js";

const U = 12;
const V1KEY = "catFeeding.v1";          // 前の版(このスマホだけ)の記録
const MIGRATED = "catFeeding.v1moved";  // 前の版の記録を移したしるし
const DEFAULT_SETTINGS = { limit: 2, rewardLimit: 3, alertDays: 7, cutoff: 4, price: 80, dryAlertDays: 7, avgDays: 7 }; // price は仮の値

let events = [];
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

/* ---------- できごとから今の状態を計算 ---------- */
function derive(list, rawSettings) {
  const settings = normSettings(rawSettings);
  const ev = list.filter(e => e && isFinite(e.t)).slice()
    .sort((a, b) => a.t - b.t || String(a.id).localeCompare(String(b.id)));
  let stock = 0, stockSet = false, lots = [];
  const logs = [], rewardDays = {};
  const foodDefs = { pate: { fid: "pate", name: "カルカン やわらかパテ", type: "pate" } }, foodOrder = ["pate"];
  const dryFeeds = [], treats = [], ds = {};
  // 先に買った袋から使う。使った分の円を返す(足りない分は「いつもの値段」で計算)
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
      const lot = { u: e.u, p: Number(e.p) || settings.price };
      if (e.front) lots.unshift(lot); else lots.push(lot); // front=以前からある在庫(先に使う)
      stock += e.u; stockSet = true;
    } else if (e.k === "r" && e.u >= 0) {
      const diff = e.u - stock;
      if (diff < 0) take(-diff); else if (diff > 0) lots.push({ u: diff, p: settings.price });
      stock = e.u; stockSet = true;
    } else if (e.k === "s" && Array.isArray(e.lots)) {
      lots = e.lots.filter(x => x && x.u > 0).map(x => ({ u: Math.round(x.u), p: Number(x.p) || settings.price }));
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
    } else if (e.k === "tr" && e.f) {
      treats.push({ id: e.id, t: e.t, f: e.f, n: Number(e.n) > 0 ? Number(e.n) : 1, raw: e });
    }
  }
  const foodMap = {}, foods = [];
  const num = x => (x === null || x === undefined || x === "" || !isFinite(Number(x)) || Number(x) <= 0) ? null : Number(x);
  for (const id of foodOrder) {
    const d = foodDefs[id];
    if (d.del) continue;
    const f = { fid: id, name: d.name || "(名前なし)", type: d.type, gPerBag: num(d.gPerBag), kcal100: num(d.kcal100), kcalUse: num(d.kcalUse),
      price: num(d.price), shop: d.shop || "", usual: num(d.usual) };
    foodMap[id] = f; foods.push(f);
  }
  return { settings, logs, stock, stockSet, lots, rewardDays, foods, foodMap, dryFeeds, treats, ds };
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
    sy.textContent = status.pending ? "⏳ まだ送れていない記録があります(つながると自動で送ります)" : (status.offline ? "📴 オフライン(前に読んだ記録を表示中)" : "☁ 共有中");
    sy.className = "sync" + (status.pending ? " wait" : "");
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
  const lim = dayLimit(today);
  const remain = lim - used;

  // 今日の量
  $("todayBig").textContent = fmtBag(used);
  $("todayLimit").textContent = "上限 " + fmtBag(lim);
  const card = $("todayCard");
  card.classList.remove("ok", "warn", "over");
  if (used > lim) card.classList.add("over");
  else if (used >= lim * 0.87) card.classList.add("warn");
  else card.classList.add("ok");
  $("remainLab").textContent = remain >= 0 ? "あと" : "上限を超えた";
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
    $("stockNote").textContent = "「在庫を数え直す」で、いまある袋の数を入れてください。";
  } else {
    const days = limitUnits() ? state.stock / limitUnits() : 0;
    $("stockLine").textContent = "在庫 あと" + fmtBag(state.stock) + "(約" + trim(days) + "日分)";
    $("stockNote").textContent = "ごはんを記録すると自動で減ります(1日 " + fmtBag(limitUnits()) + " で計算)。";
  }

  $("lotNote").textContent = state.lots.length > 1 ? "内訳(使う順):" + state.lots.map(l => fmtBag(l.u) + "×" + l.p + "円").join("、") : "";

  renderKcal(today);
  renderAlerts();
  renderDry();
  renderTreats();
  renderFoods();
  renderHistTab();
  renderHistory(today, totals);
}
function keyLabel(key) { const [, m, d] = key.split("-").map(Number); return m + "月" + d + "日"; }

function renderLast(now) {
  $("lastChips").hidden = !state.logs.length;
  if (!state.logs.length) { $("lastTime").textContent = "前回 まだ記録がありません"; return; }
  const last = state.logs[state.logs.length - 1];
  const min = Math.floor((now - last.t) / 60000);
  let ago;
  if (min < 1) ago = "たった今";
  else if (min < 60) ago = min + "分前";
  else if (min < 1440) ago = Math.floor(min / 60) + "時間前";
  else ago = Math.floor(min / 1440) + "日前";
  $("lastTime").textContent = "前回 " + ago;
  const d = new Date(last.t);
  $("btnEditTime").textContent = d.getHours() + ":" + pad(d.getMinutes()) + " ✎";
  $("lastAmt").textContent = fmtBag(last.u);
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
  $("statCostLabel").textContent = "今月のコスト";
}

/* ---------- 操作 ---------- */
// 画面にはすぐ出し、保存・共有は store に任せる(共有の返事が来たら置き換わる)
function addEvent(e) { events.push(e); refresh(); store.add(e); }

function record(u) {
  addEvent({ id: newId(), k: "f", t: Date.now(), u });
  if (navigator.vibrate) navigator.vibrate(30);
  const today = dayKey(Date.now());
  const used = dayTotals()[today] || 0;
  toast(fmtBag(u) + " 記録しました" + (used > dayLimit(today) ? "(上限を超えました)" : ""));
}
function undo() {
  if (!state.logs.length) { toast("取り消せる記録がありません"); return; }
  const last = state.logs[state.logs.length - 1];
  events = events.filter(e => e !== last.raw); refresh();
  store.remove(last.raw);
  toast(fmtBag(last.u) + " の記録を取り消しました");
}
// 前回の記録の時刻を直す(日付はそのまま。いまより後になるときは前の日にする)
function editLastTime() {
  if (!state.logs.length) return;
  const last = state.logs[state.logs.length - 1];
  const d = new Date(last.t);
  askTime("前回の時刻を直す", fmtBag(last.u) + " をあげた時刻", pad(d.getHours()) + ":" + pad(d.getMinutes()), v => {
    const [h, m] = v.split(":").map(Number);
    const n = new Date(last.t); n.setHours(h, m, 0, 0);
    if (n.getTime() > Date.now()) n.setDate(n.getDate() - 1);
    const ne = Object.assign({}, last.raw, { t: n.getTime() });
    events = events.filter(e => e !== last.raw); events.push(ne); refresh();
    store.remove(last.raw); store.add(ne);
    toast("時刻を " + n.getHours() + ":" + pad(n.getMinutes()) + " に直しました");
  });
}
// 以前からある在庫を足す(別の値段。先に買った袋として、先に使う順に入れる。「いつもの値段」は変えない)
function askOldStock() {
  askNumber("以前からある在庫", "袋の数", "", "any", bags => {
    if (!(bags > 0)) { toast("袋の数を入れてください"); return; }
    askNumber("以前からある在庫", "その1袋の値段(円・小数第二位まで)", state.settings.price, "0.01", p => {
      p = Math.round(p * 100) / 100;
      if (!(p > 0)) { toast("値段を入れてください"); return; }
      addEvent({ id: newId(), k: "b", t: Date.now(), u: toUnits(bags), p, front: true });
      toast(trim(bags) + "袋(1袋 " + p + "円)を、先に使う在庫として足しました");
    });
  });
}
function buy(bags, price) {
  saveSettings(Object.assign({}, state.settings, { price }));
  addEvent({ id: newId(), k: "b", t: Date.now(), u: toUnits(bags), p: price });
  toast(bags + "袋(1袋 " + price + "円)買い足しました");
}
function askBuy(bags) {
  askNumber(bags + "袋 買いました", "1袋の値段(円・小数第二位まで)", state.settings.price, "0.01", p => {
    p = Math.round(p * 100) / 100;
    if (p > 0) buy(bags, p); else toast("値段を入れてください");
  });
}
function saveSettings(s) { rawSettingsCache = s; refresh(); store.saveSettings(s); }

let toastTimer;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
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
function askTime(title, label, value, onOk) {
  $("dlgTitle").textContent = title;
  const lab = $("dlgLabel"); lab.textContent = label;
  const inp = document.createElement("input");
  inp.type = "time"; inp.value = value; inp.required = true;
  lab.appendChild(inp);
  const dlg = $("dlg");
  dlg.onclose = () => { if (dlg.returnValue === "ok") { if (/^\d{1,2}:\d{2}/.test(inp.value)) onOk(inp.value); else toast("時刻を入れてください"); } };
  dlg.returnValue = "cancel";
  dlg.showModal();
  inp.focus();
}

/* ---------- フード・カロリー・ドライ・おやつ ---------- */
const TYPE_LABEL = { pate: "パテ", dry: "ドライ", treat: "おやつ" };
function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
const r0 = n => Math.round(n);
const fmtG = g => String(Math.round(g * 10) / 10);

// パテ(12分の1袋の数)→ kcal。1袋のg数か100gあたりのカロリーが未入力なら null
function pateKcal(u) {
  const f = state.foodMap.pate;
  if (!f || !f.gPerBag || !f.kcal100) return null;
  return u / U * f.gPerBag * f.kcal100 / 100;
}
// ある日のカロリー。unknown=カロリー未入力のフードを含む(仮)/ est=目分量を含む(推定)
function kcalOfDay(key) {
  let pate = 0, dry = 0, treat = 0, unknown = false, est = false;
  const pu = state.logs.filter(l => dayKey(l.t) === key).reduce((a, l) => a + l.u, 0);
  if (pu > 0) { const k = pateKcal(pu); if (k == null) unknown = true; else pate = k; }
  for (const d of state.dryFeeds) {
    if (dayKey(d.t) !== key) continue;
    const f = state.foodMap[d.f]; if (!f) continue;
    if (!f.kcal100) unknown = true; else dry += d.g * f.kcal100 / 100;
    if (d.m === "e") est = true;
  }
  for (const x of state.treats) {
    if (dayKey(x.t) !== key) continue;
    const f = state.foodMap[x.f]; if (!f) continue;
    if (!f.kcalUse) unknown = true; else treat += x.n * f.kcalUse;
  }
  return { pate, dry, treat, total: pate + dry + treat, unknown, est };
}
// 1日の目安カロリー(段階2で体重から計算する)。まだ出せないときは null
function targetKcal() { return null; }

function renderKcal(today) {
  const k = kcalOfDay(today), tg = targetKcal();
  let s = "今日 合計" + r0(k.total) + (k.unknown ? "(仮)" : "");
  s += tg ? " / 目安" + r0(tg.kcal) + "kcal" : " / 目安:体重の入力待ち";
  s += "(パテ" + r0(k.pate) + "・ドライ" + r0(k.dry) + "・おやつ" + r0(k.treat) + ")";
  $("kcalLine").textContent = s;
  const notes = [];
  if (k.unknown) notes.push("「仮」:カロリー未入力のフードがあるため、その分は入っていません(「フード」タブで入力)");
  if (k.est) notes.push("目分量のぶんはカロリーが「推定」です");
  if (tg && tg.vet) notes.push("目安は獣医さん確認の値です"); else if (tg) notes.push("目安は体重から計算した「推定」です");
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
    if (f.type !== "dry") continue;
    const i = dryInfo(f, Date.now());
    if (i.alert) L.push(f.name + "の在庫が残り約" + Math.ceil(i.days) + "日分です(推定)。買い足してください");
  }
  return L;
}
function renderAlerts() {
  const L = alertLines(), al = $("alert");
  al.hidden = !L.length;
  al.textContent = L.join("\n");
}

let dryKey = "";
function renderDry() {
  const foods = state.foods.filter(f => f.type === "dry"), box = $("dryList");
  const key = JSON.stringify(foods.map(f => [f.fid, f.name, f.usual, f.gPerBag]));
  if (key !== dryKey) {
    dryKey = key; box.innerHTML = "";
    if (!foods.length) box.appendChild(h("p", "note", "ドライフードは「フード」タブで登録します。"));
    foods.forEach(f => {
      const item = h("div", "dry-item"); item.dataset.fid = f.fid;
      item.appendChild(h("div", "dry-name", f.name));
      const st = h("div", "dry-stock"); st.dataset.role = "stock"; item.appendChild(st);
      const usual = h("button", "dry-usual"); usual.type = "button";
      usual.textContent = f.usual ? "いつもの量 " + fmtG(f.usual) + "g" : "いつもの量が未登録";
      if (f.usual) usual.appendChild(h("small", null, " 目分量")); else usual.disabled = true;
      usual.addEventListener("click", () => {
        addEvent({ id: newId(), k: "d", t: Date.now(), f: f.fid, g: f.usual, m: "e" });
        toast(f.name + " " + fmtG(f.usual) + "g(目分量)を記録しました");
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
    const i = dryInfo(f, Date.now()), el = item.querySelector("[data-role=stock]");
    el.classList.toggle("warn", !!i.alert);
    if (!i.set) el.textContent = "在庫 まだ未入力(「在庫を数え直す」で入れる)";
    else if (i.days === null) el.textContent = "在庫 " + fmtG(i.g) + "g(使った量の記録がまだ無いので、日数は出せません)";
    else el.textContent = "在庫 " + fmtG(i.g) + "g(あと約" + trim(i.days) + "日分・推定。直近" + state.settings.avgDays + "日の平均 " + fmtG(i.avg) + "g/日)";
  });
}
function askDryBuy(fid) {
  const f = state.foodMap[fid];
  if (!f.gPerBag) { toast("先に「フード」タブで1袋のg数を登録してください"); return; }
  askForm(f.name + " を買った", [
    { name: "n", label: "買った袋の数", type: "number", step: "any", value: 1, required: true },
    { name: "p", label: "1袋の値段(円)", type: "number", step: "0.01", value: f.price || "" }
  ], v => {
    if (!(v.n > 0)) { toast("袋の数を入れてください"); return; }
    const e = { id: newId(), k: "db", t: Date.now(), f: fid, g: Math.round(v.n * f.gPerBag * 10) / 10 };
    if (v.p > 0) e.p = Math.round(v.p * 100) / 100;
    addEvent(e); toast(f.name + " " + trim(v.n) + "袋(" + fmtG(e.g) + "g)を足しました");
  });
}
function askDryRecount(fid) {
  const f = state.foodMap[fid], i = dryInfo(f, Date.now());
  askForm(f.name + " の在庫を数え直す", [{ name: "g", label: "いま実際にある量(g)", type: "number", step: "any", value: i.set ? fmtG(i.g) : "", required: true }], v => {
    if (!(v.g >= 0)) { toast("量(g)を入れてください"); return; }
    addEvent({ id: newId(), k: "dr", t: Date.now(), f: fid, g: v.g }); toast("在庫を " + fmtG(v.g) + "g にしました");
  });
}

let treatKey = "";
function renderTreats() {
  const foods = state.foods.filter(f => f.type === "treat"), box = $("treatList");
  const key = JSON.stringify(foods.map(f => [f.fid, f.name, f.kcalUse]));
  if (key !== treatKey) {
    treatKey = key; box.innerHTML = "";
    if (!foods.length) { box.className = ""; box.appendChild(h("p", "note", "おやつは「フード」タブで登録します。")); }
    else box.className = "treat-grid";
    foods.forEach(f => {
      const b = h("button", "treat"); b.type = "button"; b.dataset.fid = f.fid;
      b.appendChild(h("span", "treat-name", f.name));
      b.appendChild(h("small", null, f.kcalUse ? fmtG(f.kcalUse) + "kcal/回" : "kcal 仮(未入力)"));
      b.appendChild(h("small", "treat-count"));
      b.addEventListener("click", () => { addEvent({ id: newId(), k: "tr", t: Date.now(), f: f.fid, n: 1 }); toast(f.name + " を記録しました"); });
      box.appendChild(b);
    });
  }
  const today = dayKey(Date.now());
  box.querySelectorAll(".treat").forEach(b => {
    const n = state.treats.filter(x => x.f === b.dataset.fid && dayKey(x.t) === today).reduce((a, x) => a + x.n, 0);
    b.querySelector(".treat-count").textContent = "今日 " + n + "回";
  });
}

/* フードタブ */
function renderFoods() {
  const box = $("foodList"); box.innerHTML = "";
  for (const f of state.foods) {
    const c = h("section", "card food");
    const head = h("div", "food-head");
    head.appendChild(h("span", "food-name", f.name));
    head.appendChild(h("span", "chip-type t-" + f.type, TYPE_LABEL[f.type] || f.type));
    c.appendChild(head);
    const rows = [];
    const pend = h("span", "tag-kari", "仮");
    if (f.type === "treat") rows.push(["1回あたり", f.kcalUse ? fmtG(f.kcalUse) + "kcal" : null]);
    else {
      rows.push(["1袋", f.gPerBag ? fmtG(f.gPerBag) + "g" : null]);
      rows.push(["100gあたり", f.kcal100 ? fmtG(f.kcal100) + "kcal" : null]);
    }
    const price = f.type === "pate" ? state.settings.price : f.price;
    rows.push(["1袋の値段", price ? trim(price) + "円" + (f.type === "pate" ? "(いつもの値段)" : "") : null]);
    if (f.type === "dry") rows.push(["いつもの量", f.usual ? fmtG(f.usual) + "g" : null]);
    if (f.shop) rows.push(["購入先", f.shop]);
    rows.forEach(([lab, val]) => {
      const r = h("div", "food-row"); r.appendChild(h("span", "food-lab", lab));
      const v = h("span", "food-val"); if (val === null) { v.textContent = "未入力 "; if (lab !== "1袋の値段" && lab !== "1袋") v.appendChild(pend.cloneNode(true)); } else v.textContent = val;
      r.appendChild(v); c.appendChild(r);
    });
    if (f.type === "pate") c.appendChild(h("p", "note", "今の「ごはん記録・在庫・コスト」とつながっています(1袋=上の1袋のg数で換算)。"));
    if (f.type !== "treat" && !f.kcal100) c.appendChild(h("p", "note warn-note", "100gあたりのカロリーは、袋の裏の「代謝エネルギー」を見て入力してください。入力するまで「仮」です。"));
    if (f.type === "treat" && !f.kcalUse) c.appendChild(h("p", "note warn-note", "1回あたりのカロリーを入力するまで「仮」です。"));
    const eb = h("button", "outline small", "編集"); eb.type = "button"; eb.addEventListener("click", () => askFood(f));
    c.appendChild(eb);
    box.appendChild(c);
  }
}
function askFood(f) {
  if (f) return askFoodFields(f.type, f);
  const nDry = state.foods.filter(x => x.type === "dry").length;
  askForm("フードを登録する", [{ name: "type", label: "種類", type: "select", options: [["dry", "ドライ" + (nDry >= 4 ? "(4種類まで)" : "")], ["treat", "おやつ"]], value: "dry" }], v => {
    if (v.type === "dry" && nDry >= 4) { toast("ドライは4種類までです"); return; }
    setTimeout(() => askFoodFields(v.type, null), 50);
  });
}
function askFoodFields(type, f) {
  const fields = [{ name: "name", label: "商品名", type: "text", value: f ? f.name : "", required: true }];
  if (type === "treat") fields.push({ name: "kcalUse", label: "1個または1回あたりのカロリー(kcal)", help: "袋の裏を見て入力。空のあいだは「仮」と表示します", type: "number", step: "any", value: f && f.kcalUse || "" });
  else {
    fields.push({ name: "gPerBag", label: "1袋のg数", type: "number", step: "any", value: f && f.gPerBag || "", required: type === "dry" });
    fields.push({ name: "kcal100", label: "100gあたりのカロリー(kcal)", help: "袋の裏の「代謝エネルギー」を見て入力。空のあいだは「仮」と表示します", type: "number", step: "any", value: f && f.kcal100 || "" });
  }
  fields.push({ name: "price", label: "1袋の値段(円)" + (type === "pate" ? "(いつもの値段)" : ""), type: "number", step: "0.01", value: (type === "pate" ? state.settings.price : f && f.price) || "" });
  if (type === "dry") fields.push({ name: "usual", label: "いつもの量(g)", help: "ワンタップで記録する量(目分量の換算にも使います)", type: "number", step: "any", value: f && f.usual || "" });
  fields.push({ name: "shop", label: "購入先(任意)", type: "text", value: f && f.shop || "" });
  askForm(f ? "フードを編集" : (TYPE_LABEL[type] + "を登録"), fields, v => {
    const e = { id: newId(), k: "fd", t: Date.now(), fid: f ? f.fid : newId(), type, name: v.name.trim() };
    ["gPerBag", "kcal100", "kcalUse", "price", "usual"].forEach(k => { if (v[k] > 0) e[k] = Math.round(v[k] * 100) / 100; });
    if (v.shop && v.shop.trim()) e.shop = v.shop.trim();
    if (type === "pate") { delete e.price; if (v.price > 0) saveSettings(Object.assign({}, state.settings, { price: Math.round(v.price * 100) / 100 })); }
    addEvent(e); toast("登録しました");
  }, f && f.type !== "pate" ? { onDelete: () => {
    if (!confirm("「" + f.name + "」を一覧から消します(これまでの記録は残ります)。よろしいですか?")) return;
    addEvent({ id: newId(), k: "fd", t: Date.now(), fid: f.fid, type: f.type, name: f.name, del: true }); toast("消しました");
  } } : null);
}

/* 履歴タブ */
function renderHistTab() {
  const today = dayKey(Date.now()), t = $("kcalTable"); t.innerHTML = "";
  const head = h("div", "krow khead");
  ["日", "パテ", "ドライ", "おやつ", "合計"].forEach(x => head.appendChild(h("span", null, x)));
  t.appendChild(head);
  for (let i = 0; i < 14; i++) {
    const k = shiftKey(today, -i), c = kcalOfDay(k);
    const row = h("div", "krow");
    row.appendChild(h("span", null, keyLabel(k)));
    row.appendChild(h("span", null, r0(c.pate)));
    row.appendChild(h("span", null, r0(c.dry)));
    row.appendChild(h("span", null, r0(c.treat)));
    row.appendChild(h("span", "ktot", r0(c.total) + (c.unknown ? " 仮" : c.est ? " 推定" : "")));
    t.appendChild(row);
  }
  const L = $("evList"); L.innerHTML = "";
  const list = events.filter(e => e && isFinite(e.t) && EV_TEXT[e.k]).slice().sort((a, b) => b.t - a.t).slice(0, 40);
  if (!list.length) L.appendChild(h("p", "note", "まだ記録がありません"));
  list.forEach(e => {
    const row = h("div", "evrow");
    const d = new Date(e.t);
    row.appendChild(h("span", "evtime", (d.getMonth() + 1) + "/" + d.getDate() + " " + d.getHours() + ":" + pad(d.getMinutes())));
    row.appendChild(h("span", "evtext", EV_TEXT[e.k](e)));
    const b = h("button", "evdel", "削除"); b.type = "button";
    b.addEventListener("click", () => {
      if (!confirm("この記録を削除しますか?\n" + EV_TEXT[e.k](e))) return;
      events = events.filter(x => x !== e); refresh(); store.remove(e); toast("削除しました");
    });
    row.appendChild(b); L.appendChild(row);
  });
}
const fname = id => (state.foodMap[id] && state.foodMap[id].name) || "(消したフード)";
const EV_TEXT = {
  f: e => "パテ " + fmtBag(e.u),
  b: e => "パテを買った " + fmtBag(e.u) + (e.p ? "(1袋 " + e.p + "円)" : ""),
  r: e => "パテの在庫を数え直し " + fmtBag(e.u),
  d: e => fname(e.f) + " " + fmtG(e.g) + "g(" + (e.m === "e" ? "目分量・推定" : "計量") + ")",
  db: e => fname(e.f) + " を買った " + fmtG(e.g) + "g",
  dr: e => fname(e.f) + " の在庫を数え直し " + fmtG(e.g) + "g",
  tr: e => fname(e.f) + " " + (e.n || 1) + "回"
};

/* 入力用の小さな画面(複数の項目) */
function askForm(title, fields, onOk, opts) {
  opts = opts || {};
  $("dlg2Title").textContent = title;
  const box = $("dlg2Fields"); box.innerHTML = "";
  const inputs = {};
  fields.forEach(f => {
    const lab = h("label", "field"); lab.appendChild(document.createTextNode(f.label));
    if (f.help) lab.appendChild(h("small", null, f.help));
    let inp;
    if (f.type === "select") { inp = document.createElement("select"); f.options.forEach(([v, t]) => { const o = document.createElement("option"); o.value = v; o.textContent = t; inp.appendChild(o); }); }
    else if (f.type === "textarea") { inp = document.createElement("textarea"); inp.rows = 3; }
    else { inp = document.createElement("input"); inp.type = f.type || "text"; if (f.type === "number") { inp.inputMode = "decimal"; inp.step = f.step || "any"; inp.min = "0"; } }
    if (f.value !== undefined && f.value !== null) inp.value = f.value;
    if (f.required) inp.required = true;
    lab.appendChild(inp); box.appendChild(lab); inputs[f.name] = { inp, f };
  });
  $("dlg2Del").hidden = !opts.onDelete;
  const dlg = $("dlg2");
  $("dlg2Del").onclick = () => dlg.close("del");
  dlg.onclose = () => {
    if (dlg.returnValue === "del" && opts.onDelete) { opts.onDelete(); return; }
    if (dlg.returnValue !== "ok") return;
    const v = {};
    for (const k of Object.keys(inputs)) {
      const { inp, f } = inputs[k];
      if (f.type === "number") { const n = parseFloat(inp.value); v[k] = isFinite(n) ? n : null; } else v[k] = inp.value;
    }
    onOk(v);
  };
  dlg.returnValue = "cancel";
  dlg.showModal();
}

/* タブの切り替え */
function showTab(name) {
  document.querySelectorAll(".tab").forEach(t => { t.hidden = t.id !== "tab-" + name; });
  document.querySelectorAll("#nav button").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
  window.scrollTo(0, 0);
}

/* ---------- 設定・バックアップ・前の版の記録 ---------- */
function fillSettings() {
  const s = state.settings;
  $("setLimit").value = s.limit; $("setReward").value = s.rewardLimit;
  $("setDryAlert").value = s.dryAlertDays; $("setAvgDays").value = s.avgDays; $("setAlert").value = s.alertDays; $("setCutoff").value = s.cutoff; $("setPrice").value = s.price;
  $("v1Card").hidden = !hasV1();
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
function exportBackup() {
  const out = { app: "cat-feeding", version: 2, exportedAt: new Date().toISOString(), settings: state.settings, events: events.map(e => Object.assign({}, e)) };
  const blob = new Blob([JSON.stringify(out, null, 1)], { type: "application/json" });
  const n = new Date();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "ごはん記録バックアップ_" + n.getFullYear() + pad(n.getMonth() + 1) + pad(n.getDate()) + ".json";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast("バックアップを書き出しました");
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

/* ---------- 起動 ---------- */
async function init() {
  const sel = $("setCutoff");
  for (let h = 0; h < 24; h++) { const o = document.createElement("option"); o.value = h; o.textContent = h + "時"; sel.appendChild(o); }
  document.querySelectorAll(".rec").forEach(b => b.addEventListener("click", () => record(Number(b.dataset.u))));
  document.querySelectorAll(".buy[data-n]").forEach(b => b.addEventListener("click", () => askBuy(Number(b.dataset.n))));
  $("btnBuyOther").addEventListener("click", () => askNumber("バラで買った数", "買った袋の数", "", "1", v => { if (v > 0) askBuy(v); }));
  $("btnRecount").addEventListener("click", () => askNumber("在庫を数え直す", "いま実際にある袋の数", state.stockSet ? trim(state.stock / U) : "", "any", v => {
    addEvent({ id: newId(), k: "r", t: Date.now(), u: toUnits(v) }); toast("在庫を " + fmtBag(toUnits(v)) + " にしました");
  }));
  $("btnUndo").addEventListener("click", undo);
  $("btnEditTime").addEventListener("click", editLastTime);
  $("btnOldStock").addEventListener("click", askOldStock);
  $("dlgCancel").addEventListener("click", () => $("dlg").close("cancel"));
  $("reward").addEventListener("change", e => {
    addEvent({ id: newId(), k: "w", t: Date.now(), day: dayKey(Date.now()), on: e.target.checked });
  });
  $("btnSettings").addEventListener("click", () => showSettings(true));
  $("btnBack").addEventListener("click", () => showSettings(false));
  bindSetting("setLimit", "limit", 0.25); bindSetting("setReward", "rewardLimit", 0.25);
  bindSetting("setAlert", "alertDays", 1); bindSetting("setCutoff", "cutoff", 0); bindSetting("setPrice", "price", 0);
  bindSetting("setDryAlert", "dryAlertDays", 1); bindSetting("setAvgDays", "avgDays", 1);
  $("btnExport").addEventListener("click", exportBackup);
  $("btnImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ""; });
  $("dlg2Cancel").addEventListener("click", () => $("dlg2").close("cancel"));
  document.querySelectorAll("#nav button").forEach(b => b.addEventListener("click", () => showTab(b.dataset.tab)));
  $("btnAddFood").addEventListener("click", () => askFood(null));
  $("btnMoveV1").addEventListener("click", moveV1);
  $("btnLogin").addEventListener("click", () => store && store.login());
  $("btnLogoutGate").addEventListener("click", () => store && store.logout());
  $("btnLogout").addEventListener("click", () => { if (confirm("ログアウトしますか?")) store.logout(); });

  showView();
  store = await createStore(
    (list, s) => { events = list; rawSettingsCache = s; refresh(); if (!$("settingsView").hidden) fillSettings(); },
    st => { status = st; render(); }
  );
  setInterval(render, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
init();
