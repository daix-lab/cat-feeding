"use strict";
/* ごはん記録:保存はこのブラウザの localStorage だけ。量は「12分の1袋」の整数で持つ */
const U = 12;
const KEY = "catFeeding.v1";
const DEFAULTS = () => ({
  settings: { limit: 2, rewardLimit: 3, alertDays: 7, cutoff: 4, price: 80 }, // price は仮の値
  logs: [],          // {id, t(ms), u(12分の1袋), d(在庫から実際に引いた量), c(その分の円), parts([量,値段]の並び)}
  stock: 0,          // 12分の1袋
  stockSet: false,   // 在庫を一度でも入力したか
  lots: [],          // 在庫の中身 {u(12分の1袋), p(1袋の値段)}。先に買った袋から使う
  rewardDays: {},    // {"2026-11-28": true}
  nextId: 1
});

let state = load();

function load() {
  const base = DEFAULTS();
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return normalize(JSON.parse(raw));
  } catch (e) { /* 読めなければ初期値 */ }
  return base;
}
function normalize(o) {
  const b = DEFAULTS();
  if (!o || typeof o !== "object") return b;
  const s = Object.assign({}, b.settings, o.settings || {});
  for (const k of Object.keys(b.settings)) {
    s[k] = Number(s[k]);
    if (!isFinite(s[k])) s[k] = b.settings[k];
  }
  b.settings = s;
  b.logs = (Array.isArray(o.logs) ? o.logs : [])
    .filter(l => l && isFinite(l.t) && isFinite(l.u))
    .map(l => {
      const x = { id: l.id, t: Number(l.t), u: Math.round(l.u), d: isFinite(l.d) ? Math.round(l.d) : Math.round(l.u) };
      if (isFinite(l.c)) x.c = Number(l.c);
      if (Array.isArray(l.parts)) x.parts = l.parts.filter(q => Array.isArray(q) && q[0] > 0 && isFinite(q[1])).map(q => [Math.round(q[0]), Number(q[1])]);
      return x;
    });
  let maxId = 0;
  b.logs.forEach(l => { if (!isFinite(l.id)) l.id = 0; maxId = Math.max(maxId, l.id); });
  b.logs.forEach(l => { if (!l.id) l.id = ++maxId; });
  b.stock = Math.max(0, Math.round(Number(o.stock) || 0));
  b.stockSet = !!o.stockSet;
  b.lots = (Array.isArray(o.lots) ? o.lots : []).filter(x => x && x.u > 0 && isFinite(x.p)).map(x => ({ u: Math.round(x.u), p: Number(x.p) }));
  let sumLots = b.lots.reduce((a, x) => a + x.u, 0);
  if (sumLots < b.stock) b.lots.push({ u: b.stock - sumLots, p: b.settings.price });
  else while (sumLots > b.stock && b.lots.length) { const x = b.lots[0], c = Math.min(x.u, sumLots - b.stock); x.u -= c; sumLots -= c; if (!x.u) b.lots.shift(); }
  b.rewardDays = (o.rewardDays && typeof o.rewardDays === "object") ? o.rewardDays : {};
  b.nextId = Math.max(maxId + 1, Number(o.nextId) || 1);
  return b;
}
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); }
  catch (e) { toast("保存できませんでした(ブラウザの設定を確認してください)"); }
}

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

/* ---------- 画面の描画 ---------- */
function render() {
  const now = Date.now();
  const today = dayKey(now);
  const totals = dayTotals();
  const used = totals[today] || 0;
  const lim = dayLimit(today);
  const remain = lim - used;

  // 今日の量
  $("todayBig").textContent = fmtNum(used);
  $("todayLimit").textContent = "/ " + fmtBag(lim);
  const card = $("todayCard");
  card.classList.remove("ok", "warn", "over");
  if (used > lim) card.classList.add("over");
  else if (used >= lim * 0.87) card.classList.add("warn");
  else card.classList.add("ok");
  $("todayRemain").textContent = remain >= 0 ? "残り " + fmtBag(remain) : "上限を " + fmtBag(-remain) + " 超えました";
  $("meterFill").style.width = Math.min(100, lim ? used / lim * 100 : 0) + "%";
  $("reward").checked = !!state.rewardDays[today];
  $("rewardNote").textContent = "オンで今日の上限が " + fmtBag(rewardUnits()) + " になります";
  $("cutNote").textContent = "1日の区切りは" + state.settings.cutoff + "時です(いまは「" + keyLabel(today) + "」の分)";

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
  const stockBags = state.stock;
  if (!state.stockSet) {
    $("stockLine").textContent = "在庫 まだ未入力";
    $("stockNote").textContent = "「在庫を数え直す」で、いまある袋の数を入れてください。";
  } else {
    const days = limitUnits() ? state.stock / limitUnits() : 0;
    $("stockLine").textContent = "在庫 あと" + fmtBag(stockBags) + "(約" + trim(days) + "日分)";
    $("stockNote").textContent = "ごはんを記録すると自動で減ります(1日 " + fmtBag(limitUnits()) + " で計算)。";
  }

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
  if (!state.logs.length) { $("lastTime").textContent = "前回 まだ記録がありません"; $("lastSub").textContent = ""; return; }
  const last = state.logs.reduce((a, b) => (b.t >= a.t ? b : a));
  const min = Math.floor((now - last.t) / 60000);
  let ago;
  if (min < 1) ago = "たった今";
  else if (min < 60) ago = min + "分前";
  else if (min < 1440) ago = Math.floor(min / 60) + "時間前";
  else ago = Math.floor(min / 1440) + "日前";
  $("lastTime").textContent = "前回 " + ago;
  const d = new Date(last.t);
  $("lastSub").textContent = d.getHours() + ":" + pad(d.getMinutes()) + " に " + fmtBag(last.u);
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
  for (const k of Object.keys(totals)) {
    if (k.startsWith(ym) && totals[k] > dayLimit(k)) over++;
  }
  for (const l of state.logs) if (dayKey(l.t).startsWith(ym)) sumC += logCost(l);
  const rewards = Object.keys(state.rewardDays).filter(k => k.startsWith(ym) && state.rewardDays[k]).length;
  $("statOver").textContent = over;
  $("statReward").textContent = rewards;
  if (sumC > 0 || state.settings.price > 0) {
    $("statCost").textContent = Math.round(sumC).toLocaleString("ja-JP");
    $("statCostUnit").textContent = "円";
    $("statCostLabel").textContent = "今月のコスト";
  } else {
    $("statCost").textContent = "—"; $("statCostUnit").textContent = "";
    $("statCostLabel").textContent = "今月のコスト(値段を設定)";
  }
}

/* ---------- 操作 ---------- */
// 先に買った袋から使う。使った分の円と内訳を返す(足りない分は「いつもの値段」で計算)
function takeLots(u) {
  let need = u, cost = 0; const parts = [];
  while (need > 0 && state.lots.length) {
    const lot = state.lots[0], t = Math.min(need, lot.u);
    parts.push([t, lot.p]); cost += t / U * lot.p; lot.u -= t; need -= t;
    if (!lot.u) state.lots.shift();
  }
  return { d: u - need, cost: cost + need / U * state.settings.price, parts };
}
const logCost = l => isFinite(l.c) ? l.c : l.u / U * state.settings.price;
function record(u) {
  const r = takeLots(u);
  const d = r.d;
  state.logs.push({ id: state.nextId++, t: Date.now(), u, d, c: r.cost, parts: r.parts });
  state.stock -= d;
  save(); render();
  if (navigator.vibrate) navigator.vibrate(30);
  const today = dayKey(Date.now());
  const used = dayTotals()[today] || 0;
  toast(fmtBag(u) + " 記録しました" + (used > dayLimit(today) ? "(上限を超えました)" : ""));
}
function undo() {
  if (!state.logs.length) { toast("取り消せる記録がありません"); return; }
  let idx = 0;
  state.logs.forEach((l, i) => { if (l.t >= state.logs[idx].t) idx = i; });
  const [l] = state.logs.splice(idx, 1);
  state.stock += l.d;
  if (l.parts && l.parts.length) l.parts.slice().reverse().forEach(q => state.lots.unshift({ u: q[0], p: q[1] }));
  else if (l.d > 0) state.lots.unshift({ u: l.d, p: state.settings.price });
  save(); render();
  toast(fmtBag(l.u) + " の記録を取り消しました");
}
function buy(bags, price) {
  const u = toUnits(bags);
  state.stock += u; state.stockSet = true; state.settings.price = price;
  state.lots.push({ u, p: price });
  save(); render(); toast(bags + "袋(1袋 " + price + "円)買い足しました");
}
function askBuy(bags) {
  askNumber(bags + "袋 買いました", "1袋の値段(円・小数第二位まで)", state.settings.price, "0.01", p => { p = Math.round(p * 100) / 100; if (p > 0) buy(bags, p); else toast("値段を入れてください"); });
}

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

/* ---------- 設定・バックアップ ---------- */
function fillSettings() {
  const s = state.settings;
  $("setLimit").value = s.limit; $("setReward").value = s.rewardLimit;
  $("setAlert").value = s.alertDays; $("setCutoff").value = s.cutoff; $("setPrice").value = s.price;
}
function bindSetting(id, key, min) {
  $(id).addEventListener("change", e => {
    const v = parseFloat(e.target.value);
    if (!isFinite(v) || v < min) { fillSettings(); toast("正しい数字を入れてください"); return; }
    state.settings[key] = key === "price" ? Math.round(v * 100) / 100 : v; save(); render();
  });
}
function showSettings(on) {
  $("settingsView").hidden = !on; $("mainView").hidden = on; $("btnSettings").hidden = on;
  if (on) fillSettings();
  window.scrollTo(0, 0);
}
function exportBackup() {
  const blob = new Blob([JSON.stringify({ app: "cat-feeding", version: 1, exportedAt: new Date().toISOString(), data: state }, null, 1)], { type: "application/json" });
  const n = new Date();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "ごはん記録バックアップ_" + n.getFullYear() + pad(n.getMonth() + 1) + pad(n.getDate()) + ".json";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast("バックアップを書き出しました");
}
function importBackup(file) {
  const r = new FileReader();
  r.onload = () => {
    try {
      const o = JSON.parse(r.result);
      const data = o && o.data ? o.data : o;
      if (!data || !Array.isArray(data.logs) || !data.settings) throw new Error("形式が違います");
      if (!confirm("いまの記録を、バックアップの内容で置き換えます。よろしいですか?")) return;
      state = normalize(data); save(); fillSettings(); render();
      toast("バックアップを読み込みました");
    } catch (e) { toast("読み込めませんでした(ファイルを確認してください)"); }
  };
  r.readAsText(file);
}

/* ---------- 起動 ---------- */
function init() {
  const sel = $("setCutoff");
  for (let h = 0; h < 24; h++) { const o = document.createElement("option"); o.value = h; o.textContent = h + "時"; sel.appendChild(o); }
  document.querySelectorAll(".rec").forEach(b => b.addEventListener("click", () => record(Number(b.dataset.u))));
  document.querySelectorAll(".buy[data-n]").forEach(b => b.addEventListener("click", () => askBuy(Number(b.dataset.n))));
  $("btnBuyOther").addEventListener("click", () => askNumber("バラで買った数", "買った袋の数", "", "1", v => { if (v > 0) askBuy(v); }));
  $("btnRecount").addEventListener("click", () => askNumber("在庫を数え直す", "いま実際にある袋の数", state.stockSet ? trim(state.stock / U) : "", "any", v => {
    const nu = toUnits(v), diff = nu - state.stock;
    if (diff < 0) takeLots(-diff); else if (diff > 0) state.lots.push({ u: diff, p: state.settings.price });
    state.stock = nu; state.stockSet = true; save(); render(); toast("在庫を " + fmtBag(state.stock) + " にしました");
  }));
  $("btnUndo").addEventListener("click", undo);
  $("dlgCancel").addEventListener("click", () => $("dlg").close("cancel"));
  $("reward").addEventListener("change", e => {
    const k = dayKey(Date.now());
    if (e.target.checked) state.rewardDays[k] = true; else delete state.rewardDays[k];
    save(); render();
  });
  $("btnSettings").addEventListener("click", () => showSettings(true));
  $("btnBack").addEventListener("click", () => showSettings(false));
  bindSetting("setLimit", "limit", 0.25); bindSetting("setReward", "rewardLimit", 0.25);
  bindSetting("setAlert", "alertDays", 1); bindSetting("setCutoff", "cutoff", 0); bindSetting("setPrice", "price", 0);
  $("btnExport").addEventListener("click", exportBackup);
  $("btnImport").addEventListener("click", () => $("fileImport").click());
  $("fileImport").addEventListener("change", e => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ""; });

  render();
  setInterval(render, 30000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) render(); });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
init();
