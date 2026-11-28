/* ごはん記録。記録は「できごと」の並び(store.js が保存・共有する)。
   在庫・コストなどは、できごとを時刻順にたどって毎回計算し直す。量は「12分の1袋」の整数で持つ。
   できごとの種類 k: f=ごはん{u} b=買った{u,p} r=在庫を数え直した{u} s=在庫の中身をそのまま置く{lots} w=ご褒美の日{day,on} */
import { createStore } from "./store.js";

const U = 12;
const V1KEY = "catFeeding.v1";          // 前の版(このスマホだけ)の記録
const MIGRATED = "catFeeding.v1moved";  // 前の版の記録を移したしるし
const DEFAULT_SETTINGS = { limit: 2, rewardLimit: 3, alertDays: 7, cutoff: 4, price: 80 }; // price は仮の値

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
    }
  }
  return { settings, logs, stock, stockSet, lots, rewardDays };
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

  // 次の目安
  const ul = $("nextHint"); ul.innerHTML = "";
  if (remain <= 0) {
    addLi(ul, "今日はもう上限です");
  } else {
    const nice = [12, 6, 4, 3];
    for (let n = 1; n <= 3; n++) {
      const per = Math.floor(remain / n);
      const p = nice.find(x => x <= per);
      if (p) addLi(ul, "あと" + n + "回なら " + fmtBag(p) + "ずつ");
    }
    if (!ul.children.length) addLi(ul, "残りは " + fmtBag(remain) + "(少しだけ)");
  }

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

  // アラート
  const al = $("alert");
  if (state.stockSet && limitUnits() > 0 && state.stock <= state.settings.alertDays * limitUnits()) {
    al.hidden = false;
    al.textContent = "在庫が残り" + state.settings.alertDays + "日分です。買い足してください";
  } else al.hidden = true;

  renderHistory(today, totals);
}
function addLi(ul, text) { const li = document.createElement("li"); li.textContent = text; ul.appendChild(li); }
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

/* ---------- 設定・バックアップ・前の版の記録 ---------- */
function fillSettings() {
  const s = state.settings;
  $("setLimit").value = s.limit; $("setReward").value = s.rewardLimit;
  $("setAlert").value = s.alertDays; $("setCutoff").value = s.cutoff; $("setPrice").value = s.price;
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
  $("settingsView").hidden = !on; $("mainView").hidden = on; $("btnSettings").hidden = on;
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
  $("btnExport").addEventListener("click", exportBackup);
  $("btnImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ""; });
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
