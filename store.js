/* 記録の置き場所。
   firebase-config.js に つなぎ先 があれば Firebase(2人で共有)、なければこのスマホの中(localStorage)。
   記録は「できごと(events)」の並びで持ち、在庫やコストは app.js で毎回計算し直す。
   Firebase では months/{YYYY-MM} の文書に、その月のできごとを ev という配列で入れる。 */
const LKEY = "catFeeding.v2";
const FB = "https://www.gstatic.com/firebasejs/10.12.2/";

const pad = n => String(n).padStart(2, "0");
const monthOf = t => { const d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1); };
// Firestore は undefined を入れられないので取り除く
const clean = o => JSON.parse(JSON.stringify(o));

export async function createStore(onChange, onStatus, onError) {
  const cfg = window.FIREBASE_CONFIG;
  if (cfg && cfg.apiKey) return fireStore(cfg, onChange, onStatus, onError);
  return localStore(onChange, onStatus, onError);
}

/* ---------- このスマホの中だけ ---------- */
function localStore(onChange, onStatus, onError) {
  let data = { events: [], settings: null };
  try { const raw = localStorage.getItem(LKEY); if (raw) data = Object.assign(data, JSON.parse(raw)); } catch (e) { /* 初期値 */ }
  const save = () => {
    try { localStorage.setItem(LKEY, JSON.stringify(data)); } catch (e) { if (onError) onError("保存できませんでした"); else onStatus({ state: "error", msg: "保存できませんでした" }); }
    onChange(data.events.slice(), data.settings);
  };
  setTimeout(() => { onStatus({ state: "ready", mode: "local" }); onChange(data.events.slice(), data.settings); }, 0);
  return {
    mode: "local",
    add(e) { data.events.push(clean(e)); save(); },
    remove(e) { data.events = data.events.filter(x => x.id !== e.id); save(); },
    saveSettings(s) { data.settings = clean(s); save(); },
    async replaceAll(events, s) { data.events = clean(events); if (s) data.settings = clean(s); save(); },
    login() {}, logout() {}, async reconnect() {}
  };
}

/* ---------- Firebase(2人で共有) ---------- */
async function fireStore(cfg, onChange, onStatus, onError) {
  onStatus({ state: "loading" });
  let A, Au, F;
  try {
    [A, Au, F] = await Promise.all([
      import(FB + "firebase-app.js"), import(FB + "firebase-auth.js"), import(FB + "firebase-firestore.js")
    ]);
  } catch (e) {
    onStatus({ state: "error", msg: "共有の仕組みを読み込めませんでした。ネットにつないで開き直してください" });
    return null;
  }
  const app = A.initializeApp(cfg);
  const auth = Au.getAuth(app);
  // experimentalForceLongPolling:Wi-Fi(ルーターや回線)によっては、Firestore の常時接続(WebChannel のストリーム)が通らず、
  // 「Wi-Fi だと古い記録のまま・4G だと最新になる」ことがある。常に長いポーリングでつなぐ形にして、通りやすくする。
  const db = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }), experimentalForceLongPolling: true });
  const months = F.collection(db, "months");
  const settingsRef = F.doc(db, "config", "settings");
  let unsub = [];
  let events = [], settings = null, gotMonths = false, gotSettings = false, pendingM = false, pendingS = false, fromCache = true;

  const emit = () => { if (gotMonths && gotSettings) onChange(events.slice(), settings); };
  const status = user => onStatus({ state: "ready", mode: "fire", email: user.email, pending: pendingM || pendingS, offline: fromCache });
  const denied = err => {
    if (err && err.code === "permission-denied") onStatus({ state: "denied", email: auth.currentUser && auth.currentUser.email });
    else onStatus({ state: "error", msg: "記録を読めませんでした(" + (err && err.code || "不明") + ")" });
  };

  Au.getRedirectResult(auth).catch(() => {});
  Au.onAuthStateChanged(auth, user => {
    unsub.forEach(f => f()); unsub = [];
    if (!user) { onStatus({ state: "signedOut" }); return; }
    onStatus({ state: "loading", email: user.email });
    gotMonths = gotSettings = false;
    unsub.push(F.onSnapshot(months, { includeMetadataChanges: true }, snap => {
      events = []; snap.forEach(d => { const ev = d.data().ev; if (Array.isArray(ev)) events.push(...ev); });
      pendingM = snap.metadata.hasPendingWrites; fromCache = snap.metadata.fromCache;
      gotMonths = true; status(user); emit();
    }, denied));
    unsub.push(F.onSnapshot(settingsRef, { includeMetadataChanges: true }, snap => {
      settings = snap.exists() ? snap.data() : null;
      pendingS = snap.metadata.hasPendingWrites;
      gotSettings = true; status(user); emit();
    }, denied));
  });

  // 保存に失敗したとき。Firestore は、入れられない形(配列の中の配列など)だと、保存の命令を出した時点で例外を投げる。
  // 例外もここで受けて、必ず知らせる(知らせないと、画面に出ていた記録が黙って消えて見える)
  const fail = err => {
    const msg = "保存できませんでした(" + (err && (err.code || (err.message || "").slice(0, 60)) || "不明") + ")";
    if (onError) onError(msg); else onStatus({ state: "error", msg });
  };
  const safe = fn => { try { const r = fn(); if (r && r.catch) r.catch(fail); } catch (err) { fail(err); } };
  return {
    mode: "fire",
    add(e) { safe(() => F.setDoc(F.doc(months, monthOf(e.t)), { ev: F.arrayUnion(clean(e)) }, { merge: true })); },
    remove(e) { safe(() => F.updateDoc(F.doc(months, monthOf(e.t)), { ev: F.arrayRemove(e) })); },
    saveSettings(s) { safe(() => F.setDoc(settingsRef, clean(s))); },
    async replaceAll(list, s) {
      const old = await F.getDocs(months);
      const batch = F.writeBatch(db);
      old.forEach(d => batch.delete(d.ref));
      const by = {};
      clean(list).forEach(e => { (by[monthOf(e.t)] = by[monthOf(e.t)] || []).push(e); });
      Object.keys(by).forEach(m => batch.set(F.doc(months, m), { ev: by[m] }));
      if (s) batch.set(settingsRef, clean(s));
      await batch.commit();
    },
    async login() {
      const p = new Au.GoogleAuthProvider();
      p.setCustomParameters({ prompt: "select_account" });
      try { await Au.signInWithPopup(auth, p); }
      catch (e) {
        if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment")) await Au.signInWithRedirect(auth, p);
        else if (!(e && e.code === "auth/popup-closed-by-user" || e && e.code === "auth/cancelled-popup-request")) onStatus({ state: "signedOut", msg: "ログインできませんでした(" + (e && e.code || "不明") + ")" });
      }
    },
    // つなぎ直す(Wi-Fi が不安定で、古い記録のままのとき用)
    async reconnect() { try { await F.disableNetwork(db); await F.enableNetwork(db); } catch (e) { /* つながらなければ、そのまま */ } },
    logout() { Au.signOut(auth); }
  };
}
