/* Scrollib : réviser les cours d'Admifreeble en scrollant.
 *
 * - Contenu : data/courses.json + data/cards-<matière>.json (extraits d'Admifreeble par tools/build-data.cjs).
 * - Comptes : Firebase Auth du projet Admifreeble (mêmes identifiants).
 * - Sauvegarde : UN document Firestore par compte, scrollib/{uid}, écrit au plus toutes les 30 s.
 *   La progression Admifreeble (users/{uid}) est seulement LUE, jamais modifiée.
 * - Algorithme : répétition espacée. Les « Je sais pas » reviennent vite, les « Je sais » s'espacent
 *   (20 min, 1 j, 3 j, 8 j, 3 sem., 2 mois), les cartes jamais vues sont mélangées au reste.
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, signOut, createUserWithEmailAndPassword,
  updateProfile, sendPasswordResetEmail } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { createGate, isStudentEmail, SAM_ACCOUNT, syncProfile } from "./connexion.js?v=2";

const DOMAIN = "fiches-ieseg.example.com";          // comme Admifreeble : adresse fictive, aucun e-mail envoyé
const ADMI = (window.ADMIFRIB_URL || "https://mart123z.github.io/admifreeble/").replace(/\/?$/, "/");
const SAVE_EVERY = 30000;                           // au plus une écriture Firestore toutes les 30 s
const MIN = 60000, DAY = 86400000;
const STEPS = [0, 20 * MIN, DAY, 3 * DAY, 8 * DAY, 21 * DAY, 60 * DAY];   // intervalle selon la « boîte »
const ACQUIRED = 3;                                 // boîte à partir de laquelle une carte est « acquise »
const SEMS = [1, 2, 3, 4, 5], SEM_OFF = [4, 5];     // S4 et S5 grisés pour l'instant
const TYPES = [
  { k: "def", l: "Définitions", t: ["def", "form"] },
  { k: "fc", l: "Flashcards", t: ["fc"] },
  { k: "qcm", l: "QCM", t: ["qcm"] },
  { k: "ex", l: "Exercices", t: ["ex"] },
  { k: "trap", l: "Pièges et mémos", t: ["trap", "memo"] }
];
const KIND = { def: "Définition", form: "Formule", fc: "Flashcard", qcm: "QCM", ex: "Exercice", trap: "Piège à éviter", memo: "Mémo" };
const STATUS = { todo: "À faire", doing: "En cours", done: "Complété", redo: "À repasser" };

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
const plain = h => String(h || "").replace(/<(span|div) class="L-fr"[^>]*>[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/[¤⟦⟧]/g, "").replace(/\s+/g, " ").trim();
const now = () => Date.now();
const ICON = {
  heart: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/></svg>',
  book: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h6a2 2 0 0 1 2 2v12a2 2 0 0 0-2-2H4zM20 5h-6a2 2 0 0 0-2 2v12a2 2 0 0 1 2-2h6z"/></svg>',
  check: '<svg class="i tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>',
  up: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>'
};

/* ---------- État ---------- */
const S = {
  uid: null, name: "", ref: null, db: null,
  data: null,                 // courses.json
  cards: {},                  // matière → [cartes]
  byId: new Map(),            // id → carte (matières chargées)
  st: { cards: {}, likes: {}, settings: null, v: 1 },   // progression Scrollib
  dirty: false, saveTimer: null, lastSave: 0,
  admi: null, admiAt: 0,      // progression Admifreeble (lecture seule)
  session: null,              // { label, ids:Set } ou { label, chapters:Set }
  recent: [], streak: [],     // cartes montrées récemment (évite les répétitions)
  requeue: new Map(),         // id → nb de cartes avant de la remontrer (« Je sais pas »)
  view: "feed", progTab: "scrollib", listTab: "redo"
};
const courseOf = id => S.data.courses.find(c => c.id === id);
const chapterOf = chId => { for (const c of S.data.courses) { const h = c.chapters.find(x => x.id === chId); if (h) return { c, h }; } return null; };
const settings = () => S.st.settings;

function defaultSettings() {
  const sem = 1;
  return { sem, courses: S.data.courses.filter(c => c.sem === sem && c.n).map(c => c.id), types: TYPES.map(t => t.k), useAdmi: false };
}

/* ---------- Formules (KaTeX), comme Admifreeble : ¤…¤, ¤¤…¤¤, ⟦…⟧, ⟦⟦…⟧⟧ ---------- */
const texCache = new Map();
function tex(html) {
  const s = String(html == null ? "" : html);
  if (!/[¤⟦]/.test(s) || !window.katex) return s;
  if (texCache.has(s)) return texCache.get(s);
  const k = (t, d) => { try { return katex.renderToString(t, { displayMode: d, throwOnError: false, output: "html" }); } catch (e) { return esc(t); } };
  const out = s.replace(/⟦⟦([\s\S]+?)⟧⟧/g, (m, t) => k(t, true)).replace(/⟦([\s\S]+?)⟧/g, (m, t) => k(t, false))
    .replace(/¤¤([\s\S]+?)¤¤/g, (m, t) => k(t, true)).replace(/¤([^¤]+?)¤/g, (m, t) => k(t, false));
  texCache.set(s, out);
  return out;
}

/* ---------- Toast ---------- */
let toastT;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 2600);
}

/* =====================================================================
   Sauvegarde : localStorage tout de suite, Firestore au plus toutes les 30 s
   (clé « scrollib:… » : jamais « fiche-… » ni « hub-… », réservées à Admifreeble)
   ===================================================================== */
const LS = () => "scrollib:" + S.uid;
function packCards(o) {           // { id: {b,d,n,l} } → { id: [b, d en minutes, n, l] } (document plus léger)
  const r = {}; for (const id in o) { const c = o[id]; r[id] = [c.b, Math.round(c.d / MIN), c.n, c.l]; } return r;
}
function unpackCards(o) {
  const r = {}; for (const id in o || {}) { const a = o[id]; if (Array.isArray(a)) r[id] = { b: a[0] | 0, d: (a[1] || 0) * MIN, n: a[2] | 0, l: a[3] | 0 }; } return r;
}
function saveLocal() {
  try { localStorage.setItem(LS(), JSON.stringify({ cards: packCards(S.st.cards), likes: S.st.likes, settings: S.st.settings, t: now() })); } catch (e) {}
}
function markDirty() {
  S.dirty = true; saveLocal();
  if (S.saveTimer) return;
  const wait = Math.max(2000, SAVE_EVERY - (now() - S.lastSave));
  S.saveTimer = setTimeout(flush, wait);
}
async function flush() {
  clearTimeout(S.saveTimer); S.saveTimer = null;
  if (!S.dirty || !S.ref) return;
  S.dirty = false; S.lastSave = now();
  try {
    await setDoc(S.ref, { v: 1, cards: packCards(S.st.cards), likes: S.st.likes, settings: S.st.settings, updated: serverTimestamp() });
  } catch (e) {
    S.dirty = true;                      // hors ligne : on réessaie plus tard
    if (!S.saveTimer) S.saveTimer = setTimeout(flush, SAVE_EVERY);
  }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
window.addEventListener("pagehide", flush);

async function loadState() {
  let local = null, remote = null;
  try { local = JSON.parse(localStorage.getItem(LS()) || "null"); } catch (e) {}
  try { const snap = await getDoc(S.ref); if (snap.exists()) remote = snap.data(); } catch (e) {}
  const lc = unpackCards(local && local.cards), rc = unpackCards(remote && remote.cards);
  // Fusion (plusieurs appareils) : pour chaque carte, on garde la version la plus révisée.
  const cards = Object.assign({}, rc);
  for (const id in lc) if (!cards[id] || lc[id].n > cards[id].n) cards[id] = lc[id];
  const likes = Object.assign({}, remote && remote.likes, local && local.likes);
  for (const id in likes) if (!likes[id]) delete likes[id];
  const newer = (local && local.t || 0) > ((remote && remote.updated && remote.updated.toMillis && remote.updated.toMillis()) || 0);
  let st = (newer ? local && local.settings : remote && remote.settings) || (local && local.settings) || (remote && remote.settings) || null;
  S.st = { cards, likes, settings: st, v: 1 };
  if (!S.st.settings) S.st.settings = defaultSettings();
  const s = S.st.settings;
  if (!SEMS.includes(s.sem)) s.sem = 1;
  s.courses = (s.courses || []).filter(id => courseOf(id));
  fillCourses(s);
  s.types = (s.types || []).filter(k => TYPES.some(t => t.k === k));
  if (!s.types.length) s.types = TYPES.map(t => t.k);
  if (typeof s.useAdmi !== "boolean") s.useAdmi = false;
  if (!s.look) { try { s.look = JSON.parse(localStorage.getItem(LOOK_KEY) || "null") || undefined; } catch (e) {} }
  applyLook(look());
  if (local && !remote) { S.dirty = true; flush(); }
}

/* =====================================================================
   Contenu
   ===================================================================== */
/* Aucune matière retenue pour le semestre choisi (ex. S2 choisi avant l'arrivée des cartes) : on les prend toutes. */
function fillCourses(s) {
  if (!s.courses.some(id => (courseOf(id) || {}).sem === s.sem)) s.courses = S.data.courses.filter(c => c.sem === s.sem && c.n).map(c => c.id);
}
const semSoon = n => !S.data.courses.some(c => c.sem === n && c.n);   // semestre listé, cartes à venir
async function fetchJSON(url) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error(url + " : " + r.status);
  return r.json();
}
async function ensureCourses(ids) {
  const todo = ids.filter(id => !S.cards[id] && (courseOf(id) || {}).n);
  await Promise.all(todo.map(async id => {
    try {
      const list = await fetchJSON("data/cards-" + id + ".json");
      S.cards[id] = list;
      list.forEach(k => { k.co = id; S.byId.set(k.id, k); });
    } catch (e) { S.cards[id] = []; }
  }));
}
const typeKeyOf = t => (TYPES.find(x => x.t.includes(t)) || TYPES[0]).k;

/* Cartes candidates selon le semestre, les matières, les types et la session en cours. */
function pool() {
  const s = settings();
  const ses = S.session;
  let list = [];
  const courses = ses && ses.courses ? ses.courses : s.courses;
  for (const id of courses) {
    const c = courseOf(id); if (!c || c.sem !== s.sem) continue;
    list = list.concat(S.cards[id] || []);
  }
  if (ses && ses.ids) list = list.filter(k => ses.ids.has(k.id));
  else {
    list = list.filter(k => s.types.includes(typeKeyOf(k.t)));
    if (ses && ses.chapters) list = list.filter(k => ses.chapters.has(k.ch));
  }
  return list;
}

/* =====================================================================
   Algorithme du scroll
   ===================================================================== */
function weight(k, t) {
  const c = S.st.cards[k.id];
  let w;
  if (!c || !c.n) w = 1;                                         // jamais vue
  else if (c.d <= t) w = 2.4 + 0.7 * Math.min(c.l, 4) - 0.25 * c.b; // à revoir maintenant
  else w = c.b >= ACQUIRED ? 0.03 : 0.2;                          // pas encore l'heure : rarement
  if (S.st.likes[k.id]) w *= 1.25;
  if (settings().useAdmi && S.admi) w *= admiBoost(k);
  return Math.max(w, 0.005);
}
/* Option « Utiliser ma progression Admifreeble » (désactivée par défaut). */
function admiBoost(k) {
  const a = S.admi, st = a.status[k.ch];
  let m = st === "redo" ? 3 : st === "todo" ? 1.4 : st === "doing" ? 1.3 : st === "done" ? 0.6 : 1;
  const p = a.chapters[k.ch];
  if (p && p.pct !== null && p.pct < 60) m *= 1.6;
  if (k.t === "fc" && p && p.known && p.known.has(k.fi)) m *= 0.4;   // flashcard déjà maîtrisée dans Admifreeble
  return m;
}
function pick(list, t) {
  // 1) un type au hasard (pondéré par √nombre) pour varier : définition, QCM, flashcard, exercice…
  const groups = {};
  for (const k of list) (groups[k.t] = groups[k.t] || []).push(k);
  const keys = Object.keys(groups);
  if (!keys.length) return null;
  const recent = new Set(S.recent);
  const lastCh = S.streak.length >= 2 && S.streak[S.streak.length - 1] === S.streak[S.streak.length - 2] ? S.streak[S.streak.length - 1] : null;
  for (let tries = 0; tries < 4; tries++) {
    let r = Math.random() * keys.reduce((a, g) => a + Math.sqrt(groups[g].length), 0), g = keys[0];
    for (const x of keys) { r -= Math.sqrt(groups[x].length); if (r <= 0) { g = x; break; } }
    // 2) une carte de ce type, au hasard pondéré par l'algorithme
    const cand = groups[g].filter(k => !recent.has(k.id) && k.ch !== lastCh);
    if (!cand.length) continue;
    const ws = cand.map(k => weight(k, t));
    let tot = ws.reduce((a, b) => a + b, 0), x = Math.random() * tot;
    for (let i = 0; i < cand.length; i++) { x -= ws[i]; if (x <= 0) return cand[i]; }
    return cand[cand.length - 1];
  }
  // petit paquet : on autorise les répétitions
  const all = list.filter(k => k.id !== S.recent[S.recent.length - 1]);
  return all.length ? all[Math.floor(Math.random() * all.length)] : list[0];
}
function nextCards(n) {
  const list = pool(), t = now(), out = [];
  if (!list.length) return out;
  for (let i = 0; i < n; i++) {
    // une carte « Je sais pas » revient quelques cartes plus tard
    let k = null;
    for (const [id, left] of S.requeue) {
      if (left <= 0) { S.requeue.delete(id); const c = S.byId.get(id); if (c && list.includes(c)) { k = c; break; } }
    }
    for (const [id, left] of S.requeue) S.requeue.set(id, left - 1);
    if (!k) k = pick(list, t);
    if (!k) break;
    out.push(k);
    S.recent.push(k.id); if (S.recent.length > Math.min(60, Math.floor(list.length * 0.6))) S.recent.shift();
    S.streak.push(k.ch); if (S.streak.length > 3) S.streak.shift();
  }
  return out;
}
function record(k, known) {
  const t = now();
  const c = S.st.cards[k.id] || { b: 0, d: 0, n: 0, l: 0 };
  c.n++;
  if (known) { c.b = Math.min(c.b + 1, STEPS.length - 1); c.d = t + STEPS[c.b]; }
  else { c.b = 0; c.l++; c.d = t + 2 * MIN; if (!S.requeue.has(k.id)) S.requeue.set(k.id, 5 + Math.floor(Math.random() * 4)); }
  S.st.cards[k.id] = c;
  markDirty();
}
function seenOnly(k) {            // passée sans répondre : elle compte comme vue, sans changer son niveau
  const c = S.st.cards[k.id];
  if (c) return;
  S.st.cards[k.id] = { b: 0, d: now() + 6 * 3600000, n: 0, l: 0 };
  markDirty();
}

/* =====================================================================
   Le scroll : cartes plein écran
   ===================================================================== */
const feed = $("#feed");
let io, current = null;
const answered = new Set();

function kickOf(k) {
  const c = courseOf(k.co), ch = chapterOf(k.ch);
  const parts = [c ? c.short : ""];
  if (ch && ch.h) parts.push(ch.h.num && /^\d+$/.test(ch.h.num) ? "Ch. " + ch.h.num : (ch.h.label || ch.h.title || "").slice(0, 28));
  parts.push(k.t === "def" && k.sec ? plain(k.sec).slice(0, 26) : (k.tri ? "À classer" : KIND[k.t]));
  return parts.filter(Boolean).map(esc).join(" · ");
}
const sizeTerm = s => { const n = plain(s).length; return n <= 14 ? "" : n <= 26 ? "m" : n <= 48 ? "s" : "xs"; };
const sizeQ = s => { const n = plain(s).length; return n <= 90 ? "" : n <= 170 ? "s" : "xs"; };

function slideHTML(k) {
  const c = courseOf(k.co) || { bg: "#3A4A6B" };
  let body = "", acts = "";
  const yesNo = (yes = "Je sais", no = "Je sais pas") => `<div class="acts"><button type="button" class="glass no" data-a="no">${no}</button><button type="button" class="yes" data-a="yes">${yes}</button></div>`;
  switch (k.t) {
    case "def":
      body = `<h2 class="term ${sizeTerm(k.q)} rich">${tex(k.q)}</h2><div class="txt rich ${plain(k.a).length > 220 ? "s" : ""}">${tex(k.a)}</div>` + (k.src ? `<div class="sub">${esc(k.src)}</div>` : "");
      acts = yesNo(); break;
    case "form":
      body = `<h2 class="${k.rev ? "qtext " + sizeQ(k.q) : "term " + sizeTerm(k.q)} rich">${tex(k.q)}</h2>${k.rev ? '<div class="sub">Quelle formule ?</div>' : ""}<button type="button" class="reveal" data-flip>Touche pour voir la formule</button><div class="answer rich" hidden>${tex(k.a)}</div>`;
      acts = yesNo(); break;
    case "fc":
      body = `<h2 class="qtext ${sizeQ(k.q)} rich">${tex(k.q)}</h2><button type="button" class="reveal" data-flip>Touche pour voir la réponse</button><div class="answer rich ${plain(k.a).length > 200 ? "s" : ""}" hidden>${tex(k.a)}</div>`;
      acts = yesNo(); break;
    case "qcm": {
      const multi = k.a.length > 1;
      body = `<h2 class="qtext ${sizeQ(k.q)} ${k.o.length > 4 || plain(k.o.join(" ")).length > 160 ? "xs" : ""} rich">${tex(k.q)}</h2>
        ${multi ? '<div class="sub">Plusieurs bonnes réponses</div>' : ""}
        <div class="opts" role="group">${k.o.map((o, i) => `<button type="button" class="opt" data-o="${i}"><span class="k">${"ABCDEFGH"[i]}</span><span class="rich">${tex(o)}</span></button>`).join("")}</div>
        <div class="expl rich" hidden></div>`;
      acts = multi ? `<div class="acts one"><button type="button" class="yes" data-a="check">Valider</button></div>` : `<div class="acts one"><div class="verdict glass">Choisis une réponse</div></div>`;
      break;
    }
    case "ex":
      body = (k.n || k.sec ? `<div class="sub">${esc([k.n, k.sec].filter(Boolean).join(" · "))}</div>` : "") + `<div class="txt rich ${plain(k.q).length > 200 ? "s" : ""}">${tex(k.q)}</div><button type="button" class="reveal" data-correction>Voir la correction</button>`;
      acts = yesNo("Réussi", "Raté"); break;
    default:
      body = `<div class="txt rich">${tex(k.a)}</div>`;
      acts = yesNo("Je savais", "Bon à savoir");
  }
  const liked = S.st.likes[k.id] ? " on" : "";
  return `<section class="slide" style="--sc0:${c.bg};--sl:${c.dark || c.bg}" data-id="${esc(k.id)}" aria-label="${esc(KIND[k.t] || "Carte")}">
    <div class="slide-in"><div class="kick">${kickOf(k)}</div><div class="body">${body}</div></div>
    <div class="rail">
      <button type="button" class="rail-b${liked}" data-like aria-pressed="${!!liked}" aria-label="J’aime"><span class="glass round">${ICON.heart}</span>J’aime</button>
      <a class="rail-b" href="${ADMI}#${encodeURIComponent(k.ch)}" target="_blank" rel="noopener" aria-label="Ouvrir ce chapitre dans Admifreeble"><span class="glass round">${ICON.book}</span>Cours</a>
    </div>
    ${acts}
  </section>`;
}

function appendSlides(n) {
  const list = nextCards(n);
  if (!list.length && !feed.querySelector(".slide")) { emptyFeed(); return; }
  const tmp = document.createElement("div");
  tmp.innerHTML = list.map(slideHTML).join("");
  [...tmp.children].forEach(el => {
    el._card = S.byId.get(el.dataset.id);
    feed.appendChild(el); io.observe(el); fitBody(el);
  });
  // garder le DOM léger : au-delà de 60 cartes, on retire les plus anciennes (au-dessus)
  const slides = feed.querySelectorAll(".slide");
  if (slides.length > 60) {
    const cur = current ? [...slides].indexOf(current) : 0;
    const drop = Math.min(slides.length - 60, Math.max(0, cur - 5));
    for (let i = 0; i < drop; i++) { const h = slides[i].offsetHeight; io.unobserve(slides[i]); slides[i].remove(); feed.scrollTop -= h; }
  }
}
/* Si la carte déborde : on réduit un peu le texte (3 crans), puis
   - QCM : la carte défile à l'intérieur (toutes les réponses restent accessibles) ;
   - autres : bouton « Lire tout » qui ouvre la carte en entier. */
function fitBody(el) {
  requestAnimationFrame(() => {
    const b = el.querySelector(".body");
    if (!b) return;
    const over = () => b.scrollHeight > b.clientHeight + 4;
    b.classList.remove("f1", "f2", "f3", "clamp", "scroll");
    const more = el.querySelector(".more"); if (more) more.remove();
    for (const f of ["f1", "f2", "f3"]) { if (!over()) return; b.classList.remove("f1", "f2", "f3"); b.classList.add(f); }
    if (!over()) return;
    if (el._card && el._card.t === "qcm") { b.classList.add("scroll"); return; }
    b.classList.add("clamp");
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "more"; btn.textContent = "Lire tout"; btn.dataset.read = "";
    b.parentNode.appendChild(btn);
  });
}
function emptyFeed() {
  feed.innerHTML = `<div class="empty"><h2>Rien à scroller</h2><p>${S.session ? "Cette session est vide." : semSoon(settings().sem) ? "Les cartes du S" + settings().sem + " arrivent bientôt. En attendant, tu peux revenir sur un autre semestre." : "Aucune carte pour ce semestre et ces matières. Choisis d’autres matières ou un autre semestre."}</p>
    <button type="button" data-open-sheet>${S.session ? "Quitter la session" : semSoon(settings().sem) ? "Changer de semestre" : "Choisir mes matières"}</button></div>`;
  setColor("#3A4A6B");
}
function setColor(col) {
  document.documentElement.style.setProperty("--c0", col);
  requestAnimationFrame(syncThemeColor);
}
/* Couleur de la barre d'état (Safari) : celle qui est vraiment affichée */
function syncThemeColor() {
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.content = getComputedStyle(document.body).backgroundColor || "#17202B";
}
function onCurrent(el) {
  if (current === el) return;
  const prev = current; current = el;
  if (prev && prev._card && !answered.has(prev)) seenOnly(prev._card);
  const k = el._card; if (!k) return;
  const c = courseOf(k.co); if (c) setColor(c.bg);
  $$("#chips .chip").forEach(ch => ch.classList.toggle("on", ch.dataset.c === k.co));
  const on = $("#chips .chip.on"); if (on) on.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
  const slides = [...feed.querySelectorAll(".slide")];
  if (slides.indexOf(el) >= slides.length - 4) appendSlides(8);
}
function resetFeed() {
  if (io) io.disconnect();
  feed.innerHTML = ""; current = null; S.recent = []; S.streak = []; S.requeue.clear();
  io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting && e.intersectionRatio >= 0.6) onCurrent(e.target); }), { root: feed, threshold: [0.6] });
  feed.scrollTop = 0;
  appendSlides(10);
  const first = feed.querySelector(".slide"); if (first) onCurrent(first);
}
function goNext(el) {
  const n = el.nextElementSibling;
  if (n) feed.scrollTo({ top: n.offsetTop, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

/* Clics dans le scroll */
feed.addEventListener("click", e => {
  const el = e.target.closest(".slide");
  if (e.target.closest("[data-open-sheet]")) { if (S.session) quitSession(); else openSheet(); return; }
  if (!el) return;
  const k = el._card;
  const flip = e.target.closest("[data-flip]");
  if (flip) { const a = flip.nextElementSibling; flip.hidden = true; a.hidden = false; fitBody(el); return; }
  if (e.target.closest("[data-correction]")) { openReader(k, el); return; }
  if (e.target.closest("[data-read]")) { openReader(k, el, true); return; }
  const like = e.target.closest("[data-like]");
  if (like) {
    const on = !S.st.likes[k.id];
    if (on) S.st.likes[k.id] = 1; else delete S.st.likes[k.id];
    like.classList.toggle("on", on); like.setAttribute("aria-pressed", on);
    markDirty(); return;
  }
  const opt = e.target.closest(".opt");
  if (opt && k.t === "qcm" && !answered.has(el)) {
    if (k.a.length > 1) { opt.classList.toggle("sel"); return; }
    answerQcm(el, k, [+opt.dataset.o]); return;
  }
  const a = e.target.closest("[data-a]");
  if (!a || answered.has(el)) return;
  if (a.dataset.a === "check") { answerQcm(el, k, [...el.querySelectorAll(".opt.sel")].map(o => +o.dataset.o)); return; }
  answer(el, k, a.dataset.a === "yes", a);
});
function answer(el, k, known, btn) {
  answered.add(el);
  record(k, known);
  if (btn) btn.classList.add("picked");
  el.querySelectorAll(".acts button").forEach(b => b.disabled = true);
  setTimeout(() => goNext(el), 380);
}
function answerQcm(el, k, chosen) {
  if (!chosen.length) { toast("Choisis au moins une réponse."); return; }
  answered.add(el);
  const good = new Set(k.a);
  const ok = chosen.length === good.size && chosen.every(i => good.has(i));
  el.querySelectorAll(".opt").forEach(o => {
    const i = +o.dataset.o; o.disabled = true;
    if (good.has(i)) { o.classList.add("good"); o.insertAdjacentHTML("beforeend", ICON.check); }
    else if (chosen.includes(i)) o.classList.add("bad");
    else o.classList.add("dim");
  });
  if (k.e) { const x = el.querySelector(".expl"); x.innerHTML = tex(k.e); x.hidden = false; }
  record(k, ok);
  const acts = el.querySelector(".acts");
  acts.className = "acts one";
  acts.innerHTML = ok ? `<div class="verdict good">Bien joué ! Glisse pour la suite ${ICON.up}</div>`
    : `<div class="verdict glass">Raté : elle reviendra plus souvent ${ICON.up}</div>`;
  fitBody(el);
}

/* Clavier (ordinateur) : ↓ / ↑ ou espace */
document.addEventListener("keydown", e => {
  if (S.view !== "feed" || !$("#sheet").hidden || !$("#reader").hidden || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
  if (!current) return;
  if (e.key === "ArrowDown" || e.key === " " || e.key === "j") { e.preventDefault(); goNext(current); }
  if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); const p = current.previousElementSibling; if (p) feed.scrollTo({ top: p.offsetTop, behavior: "smooth" }); }
});

/* ---------- Lecteur (correction, carte longue) ---------- */
function openReader(k, el, full) {
  const r = $("#reader");
  $("#reader-title").textContent = k.t === "ex" && !full ? "Correction" : (KIND[k.t] || "Carte");
  let h = "";
  if (k.t === "ex") h = `<div class="q rich">${tex(k.q)}</div>` + (full ? "" : `<div class="rich">${tex(k.a)}</div>`);
  else if (k.t === "qcm") h = `<div class="rich">${tex(k.q)}</div><ol type="A">${k.o.map(o => `<li class="rich">${tex(o)}</li>`).join("")}</ol>` + (answered.has(el) && k.e ? `<div class="q rich">${tex(k.e)}</div>` : "");
  else if (k.t === "trap" || k.t === "memo") h = `<div class="rich">${tex(k.a)}</div>`;
  else h = `<h3 class="rich" style="margin:0;font-family:var(--f-display);font-size:24px">${tex(k.q)}</h3><div class="rich">${tex(k.a)}</div>`;
  $("#reader-body").innerHTML = h;
  const foot = $("#reader-foot");
  foot.innerHTML = "";
  if (k.t === "ex" && !full && !answered.has(el)) {
    foot.innerHTML = `<div class="acts2"><button type="button" class="no" data-r="no">Raté</button><button type="button" class="yes" data-r="yes">Réussi</button></div>`;
    foot.onclick = ev => {
      const b = ev.target.closest("[data-r]"); if (!b) return;
      closeSheet(r);
      const btn = el.querySelector(`.acts [data-a="${b.dataset.r}"]`);
      answer(el, k, b.dataset.r === "yes", btn);
    };
  }
  r.hidden = false;
  r.querySelector(".x").focus();
}

/* =====================================================================
   Feuille : semestre, matières, types, réglages
   ===================================================================== */
let draft = null;
function openSheet() {
  draft = JSON.parse(JSON.stringify(settings()));
  renderSheet();
  $("#sheet").hidden = false;
  $("#sheet .x").focus();
}
function closeSheet(w) { (w || $("#sheet")).hidden = true; }
$$(".sheet-wrap").forEach(w => w.addEventListener("click", e => { if (e.target.closest("[data-close]")) closeSheet(w); }));
document.addEventListener("keydown", e => { if (e.key === "Escape") $$(".sheet-wrap").forEach(w => w.hidden = true); });

function renderSheet() {
  const d = draft;
  $("#sems").innerHTML = SEMS.map(n => {
    const off = SEM_OFF.includes(n);
    return `<button type="button" role="radio" data-sem="${n}" aria-checked="${n === d.sem}" ${off ? 'disabled title="Bientôt disponible"' : ""}>S${n}</button>`;
  }).join("");
  const cs = S.data.courses.filter(c => c.sem === d.sem);
  $("#courses-lbl").textContent = "Matières du S" + d.sem;
  $("#courses").innerHTML = cs.length ? cs.map(c => `<button type="button" class="cbtn" style="--cc:${c.bg}" data-course="${c.id}" aria-pressed="${d.courses.includes(c.id)}" ${c.n ? "" : "disabled"}><i></i>${esc(c.short)} <small>${c.n || "bientôt"}</small></button>`).join("")
    : `<p class="note" style="margin:0">Pas encore de cours pour le S${d.sem} sur Admifreeble. Ils apparaîtront ici dès qu’ils y seront ajoutés.</p>`;
  $("#all-courses").hidden = !cs.some(c => c.n);
  const soon = cs.length > 0 && !cs.some(c => c.n);
  const allOn = cs.filter(c => c.n).every(c => d.courses.includes(c.id));
  $("#all-courses").textContent = allOn ? "Tout décocher" : "Tout cocher";
  const counts = {};
  cs.filter(c => d.courses.includes(c.id)).forEach(c => Object.entries(c.counts || {}).forEach(([t, n]) => { const k = typeKeyOf(t); counts[k] = (counts[k] || 0) + n; }));
  $("#types").innerHTML = TYPES.map(t => `<button type="button" class="tbtn" data-type="${t.k}" aria-pressed="${d.types.includes(t.k)}">${t.l} <small>${counts[t.k] || 0}</small></button>`).join("");
  const total = cs.filter(c => d.courses.includes(c.id)).reduce((a, c) => a + Object.entries(c.counts || {}).filter(([t]) => d.types.includes(typeKeyOf(t))).reduce((x, [, n]) => x + n, 0), 0);
  const nc = cs.filter(c => d.courses.includes(c.id)).length;
  const btn = $("#apply");
  btn.textContent = total ? `C’est parti · ${nc} matière${nc > 1 ? "s" : ""} · ${total} cartes` : soon ? `Choisir le S${d.sem} · cartes à venir` : "Choisis au moins une matière";
  btn.disabled = !total && !soon;
}
$("#sheet").addEventListener("click", e => {
  const d = draft; if (!d) return;
  const sem = e.target.closest("[data-sem]");
  if (sem && !sem.disabled) {
    d.sem = +sem.dataset.sem;
    d.courses = S.data.courses.filter(c => c.sem === d.sem && c.n).map(c => c.id);
    renderSheet(); return;
  }
  const co = e.target.closest("[data-course]");
  if (co) { const id = co.dataset.course; d.courses = d.courses.includes(id) ? d.courses.filter(x => x !== id) : d.courses.concat(id); renderSheet(); return; }
  if (e.target.closest("#all-courses")) {
    const cs = S.data.courses.filter(c => c.sem === d.sem && c.n).map(c => c.id);
    d.courses = cs.every(id => d.courses.includes(id)) ? [] : cs; renderSheet(); return;
  }
  const ty = e.target.closest("[data-type]");
  if (ty) { const k = ty.dataset.type; d.types = d.types.includes(k) ? d.types.filter(x => x !== k) : d.types.concat(k); if (!d.types.length) d.types = [k]; renderSheet(); return; }
});
$("#apply").addEventListener("click", async () => {
  const d = draft;
  S.st.settings = d; markDirty();
  closeSheet();
  S.session = null; renderSession();
  await ensureCourses(d.courses);
  if (d.useAdmi) { try { await loadAdmi(); } catch (e) {} }
  renderTop();
  showView("feed");
  resetFeed();
});
$("#sem-btn").onclick = openSheet;
$("#filter-btn").onclick = openSheet;

function renderTop() {
  const s = settings();
  $("#sem-label").textContent = "S" + s.sem;
  const cs = (S.session && S.session.courses ? S.session.courses : s.courses).map(courseOf).filter(c => c && c.sem === s.sem);
  $("#chips").innerHTML = cs.map(c => `<button type="button" class="chip" data-c="${c.id}" style="--cc:${c.bg}">${esc(c.short)}</button>`).join("");
}
$("#chips").addEventListener("click", openSheet);

/* =====================================================================
   Réglages : apparence (thème, style des cartes), révision, compte
   ===================================================================== */
const LOOK_KEY = "scrollib-look";
function look() { const s = settings() || {}; s.look = s.look || {}; s.look.theme = s.look.theme || "auto"; s.look.cards = s.look.cards || "color"; return s.look; }
function applyLook(l) {
  const r = document.documentElement;
  if (l.theme === "auto") delete r.dataset.theme; else r.dataset.theme = l.theme;
  r.dataset.cards = l.cards;
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(l)); } catch (e) {}
  requestAnimationFrame(syncThemeColor);
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => requestAnimationFrame(syncThemeColor));
function renderPrefs() {
  const l = look(), s = settings();
  $$("#pref-theme [data-theme-v]").forEach(b => b.setAttribute("aria-checked", b.dataset.themeV === l.theme));
  $$("#pref-cards [data-cards-v]").forEach(b => b.setAttribute("aria-checked", b.dataset.cardsV === l.cards));
  $("#use-admi").checked = !!s.useAdmi;
  const n = s.courses.filter(id => (courseOf(id) || {}).sem === s.sem).length;
  $("#pref-courses-v").textContent = "S" + s.sem + " · " + n + " matière" + (n > 1 ? "s" : "");
  $("#acct-name").textContent = S.name;
  $("#pref-about").textContent = "Scrollib · " + S.data.total.toLocaleString("fr-FR") + " cartes tirées d’Admifreeble.";
}
$("#pref-theme").addEventListener("click", e => {
  const b = e.target.closest("[data-theme-v]"); if (!b) return;
  look().theme = b.dataset.themeV; applyLook(look()); markDirty(); renderPrefs();
});
$("#pref-cards").addEventListener("click", e => {
  const b = e.target.closest("[data-cards-v]"); if (!b) return;
  look().cards = b.dataset.cardsV; applyLook(look()); markDirty(); renderPrefs();
});
$("#use-admi").addEventListener("change", async e => {
  settings().useAdmi = e.target.checked; markDirty();
  if (e.target.checked) { try { await loadAdmi(); toast("Le scroll tient compte de ta progression Admifreeble"); } catch (er) { toast("Progression Admifreeble illisible pour l’instant (hors ligne ?)"); } }
});
$("#pref-courses").onclick = openSheet;

/* ---------- Sessions ciblées (cartes à revoir, chapitres à repasser) ---------- */
function startSession(ses) {
  S.session = ses; renderSession(); renderTop(); showView("feed"); resetFeed();
}
function quitSession() { S.session = null; renderSession(); renderTop(); resetFeed(); }
function renderSession() {
  $("#session").hidden = !S.session;
  document.body.classList.toggle("has-session", !!S.session);
  if (S.session) $("#session-label").textContent = S.session.label;
}
$("#session-quit").onclick = quitSession;

/* =====================================================================
   Progression
   ===================================================================== */
function showView(v) {
  S.view = v;
  $$(".dock button").forEach(b => b.toggleAttribute("aria-current", false));
  $(`.dock button[data-view="${v}"]`).setAttribute("aria-current", "page");
  const page = v !== "feed";
  $("#prog").hidden = v !== "prog";
  $("#prefs").hidden = v !== "prefs";
  $("#chips-row").hidden = page;
  $("#session").hidden = page || !S.session;
  document.body.classList.toggle("light", page);
  if (v === "prog") renderProg();
  if (v === "prefs") renderPrefs();
  if (!page && current && current._card) setColor((courseOf(current._card.co) || {}).bg || "#17202B");
  requestAnimationFrame(syncThemeColor);
}
$$(".dock button").forEach(b => b.onclick = () => showView(b.dataset.view));
$$("#prog [data-src]").forEach(b => b.onclick = () => { S.progTab = b.dataset.src; renderProg(); });

function renderProg() {
  $$("#prog [data-src]").forEach(b => b.setAttribute("aria-selected", b.dataset.src === S.progTab));
  $("#prog-scrollib").hidden = S.progTab !== "scrollib";
  $("#prog-admifrib").hidden = S.progTab !== "admifrib";
  $("#acct-name").textContent = S.name;
  if (S.progTab === "scrollib") renderProgScrollib(); else renderProgAdmi();
}

function renderProgScrollib() {
  const s = settings(), t = now();
  const cs = S.data.courses.filter(c => c.sem === s.sem && s.courses.includes(c.id));
  const groups = { redo: [], ok: [], like: [] };
  const tiles = cs.map(c => {
    const list = S.cards[c.id] || [];
    let acq = 0;
    for (const k of list) {
      const st = S.st.cards[k.id];
      if (st && st.b >= ACQUIRED) { acq++; groups.ok.push(k); }
      else if (st && st.l > 0) groups.redo.push(k);
      if (S.st.likes[k.id]) groups.like.push(k);
    }
    const pct = list.length ? Math.floor(acq / list.length * 100) : 0;
    return `<div class="tile" style="--cc:${c.bg}"><span>${esc(c.short)}</span><b>${pct} %</b><small>${acq} / ${list.length} acquises</small></div>`;
  }).join("");
  const due = cs.reduce((a, c) => a + (S.cards[c.id] || []).filter(k => { const st = S.st.cards[k.id]; return st && st.n && st.d <= t; }).length, 0);
  const tab = S.listTab, list = groups[tab];
  const lab = { redo: "À revoir", ok: "Acquises", like: "Aimées" };
  const shown = list.slice().sort((a, b) => ((S.st.cards[b.id] || {}).l || 0) - ((S.st.cards[a.id] || {}).l || 0)).slice(0, 60);
  $("#prog-scrollib").innerHTML = `
    <div class="tiles">${tiles || '<p class="note">Aucune matière choisie.</p>'}</div>
    <p class="note">${due ? `${due} carte${due > 1 ? "s" : ""} à revoir maintenant : le scroll te les remontre en priorité.` : "Rien d’urgent : le scroll mélange nouvelles cartes et révisions."}</p>
    <div class="seg" role="tablist" aria-label="Filtrer les cartes">${Object.keys(lab).map(k => `<button type="button" role="tab" data-list="${k}" aria-selected="${k === tab}">${lab[k]} · ${groups[k].length}</button>`).join("")}</div>
    ${shown.length ? `<ul class="list">${shown.map(k => itemHTML(k)).join("")}</ul>` : `<p class="note">${tab === "redo" ? "Aucune carte ratée pour l’instant." : tab === "ok" ? "Une carte devient acquise après 3 « Je sais » espacés." : "Touche ❤ sur une carte pour la retrouver ici."}</p>`}
    ${list.length > 60 ? `<p class="note">et ${list.length - 60} autres…</p>` : ""}
    ${list.length ? `<button type="button" class="btn-main ${tab === "redo" ? "red" : ""}" data-sess="${tab}">Scroller ${tab === "redo" ? "mes " + list.length + " cartes à revoir" : tab === "ok" ? "mes cartes acquises" : "mes cartes aimées"}</button>` : ""}`;
  const pane = $("#prog-scrollib");
  pane.querySelectorAll("[data-list]").forEach(b => b.onclick = () => { S.listTab = b.dataset.list; renderProgScrollib(); });
  const sb = pane.querySelector("[data-sess]");
  if (sb) sb.onclick = () => startSession({ label: lab[tab] + " · " + list.length + " cartes", ids: new Set(list.map(k => k.id)), courses: s.courses });
  pane.querySelectorAll("[data-card]").forEach(b => b.onclick = () => {
    const k = S.byId.get(b.dataset.card); if (!k) return;
    const ids = new Set([k.id].concat(list.map(x => x.id)));
    startSession({ label: lab[tab] + " · " + ids.size + " cartes", ids, courses: s.courses });
    // la carte touchée passe en premier
    feed.innerHTML = ""; current = null; S.recent = [k.id];
    const tmp = document.createElement("div"); tmp.innerHTML = slideHTML(k);
    const el = tmp.firstElementChild; el._card = k; feed.appendChild(el); io.observe(el); fitBody(el);
    appendSlides(8); onCurrent(el);
  });
}
function itemHTML(k) {
  const c = courseOf(k.co) || {};
  const st = S.st.cards[k.id];
  const title = plain(k.q || k.a).slice(0, 90);
  const info = [c.short, KIND[k.t], st && st.l ? "ratée " + st.l + " fois" : st && st.b >= ACQUIRED ? "acquise" : ""].filter(Boolean).join(" · ");
  return `<li><button type="button" class="item" data-card="${esc(k.id)}" style="--cc:${c.bg}"><span class="dot"></span><span class="it"><b>${esc(title)}</b><small>${esc(info)}</small></span></button></li>`;
}

/* ---------- Progression Admifreeble (lecture seule du document users/{uid}) ---------- */
async function loadAdmi(force) {
  if (!force && S.admi && now() - S.admiAt < 5 * MIN) return S.admi;
  let data = {};
  try { const snap = await getDoc(doc(S.db, "users", S.uid)); data = (snap.exists() && snap.data().data) || {}; }
  catch (e) { if (S.admi) return S.admi; S.admi = null; throw e; }
  const J = (k, d) => { try { const v = data[k]; return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const status = J("hub-status", {}) || {};
  const chapters = {};
  for (const c of S.data.courses) for (const h of c.chapters) {
    const m = h.meta; if (!m || !m.fid) continue;
    const kn = J("fiche-" + m.fid + "-known", []) || [], ex = J("fiche-" + m.fid + "-excluded", []) || [], cu = J("fiche-" + m.fid + "-custom", []) || [];
    const k = kn.filter(x => !ex.includes(x)).length;
    const fc = (m.fc || 0) - ex.filter(x => typeof x === "number").length + cu.filter(x => x && !ex.includes(x.id)).length;
    let done = 0, pts = 0, tot = 0;
    (m.series || []).forEach(s => { const b = J("fiche-" + m.fid + "-" + s.key, null); if (b !== null && b !== undefined) { done++; pts += +b || 0; tot += s.n; } });
    const ns = (m.series || []).length;
    // même calcul qu'Admifreeble : moitié flashcards maîtrisées, moitié séries de QCM faites
    const f = fc ? Math.min(1, k / fc) : null, q = ns ? Math.min(1, done / ns) : null;
    let d01 = h.final ? (q === null ? 0 : q) : (f === null && q === null ? 0 : f === null ? q : q === null ? f : (f + q) / 2);
    chapters[h.id] = { d01, pct: tot ? Math.round(pts / tot * 100) : null, known: new Set(kn.filter(x => typeof x === "number")), noProg: m.method || m.sheet, k, fc };
  }
  S.admi = { status, chapters }; S.admiAt = now();
  return S.admi;
}
async function renderProgAdmi() {
  const pane = $("#prog-admifrib");
  if (!S.admi) pane.innerHTML = '<p class="note">Chargement de ta progression Admifreeble…</p>';
  try { await loadAdmi(); } catch (e) { pane.innerHTML = '<p class="note">Impossible de lire ta progression Admifreeble (hors ligne ?). Réessaie plus tard.</p>'; return; }
  const a = S.admi, s = settings();
  const cs = S.data.courses.filter(c => c.sem === s.sem);
  const pc = x => Math.floor(x * 100 + 1e-9);
  const rows = [], counts = { done: 0, doing: 0, redo: 0, todo: 0 }, redo = [];
  let all = [];
  for (const c of cs) {
    const chs = c.chapters.filter(h => a.chapters[h.id] && !a.chapters[h.id].noProg);
    if (!chs.length) continue;
    const vals = chs.map(h => a.chapters[h.id].d01);
    all = all.concat(vals);
    const v = vals.reduce((x, y) => x + y, 0) / vals.length;
    const full = chs.filter(h => a.chapters[h.id].d01 >= 1).length;
    const qs = chs.map(h => a.chapters[h.id].pct).filter(x => x !== null);
    const nRedo = chs.filter(h => a.status[h.id] === "redo").length;
    const info = [full + "/" + chs.length + " ch.", qs.length ? Math.round(qs.reduce((x, y) => x + y, 0) / qs.length) + " % aux QCM" : "", nRedo ? nRedo + " à repasser" : ""].filter(Boolean).join(" · ") || "pas commencé";
    rows.push(`<div class="crow" style="--cc:${c.bg}"><span class="d"></span><div><b>${esc(c.short)}</b><small>${esc(info)}</small></div><div class="bar"><i style="width:${pc(v)}%"></i></div><span class="v">${pc(v)} %</span></div>`);
    c.chapters.forEach(h => { const st = a.status[h.id]; if (st && counts[st] !== undefined) counts[st]++; if (st === "redo") redo.push({ c, h }); });
  }
  const g = all.length ? all.reduce((x, y) => x + y, 0) / all.length : 0;
  pane.innerHTML = `
    <div class="hero"><div class="row"><span>Avancement du S${s.sem} sur Admifreeble</span><span class="sync">Synchronisé</span></div>
      <span class="big">${pc(g)} %</span>
      <div class="stats">${["done", "doing", "redo", "todo"].map(k => `<div><b>${counts[k]}</b>${STATUS[k]}</div>`).join("")}</div></div>
    <p class="note">Les statuts sont ceux que tu mets sur chaque chapitre dans Admifreeble. Un chapitre est à 100 % quand toutes ses flashcards sont maîtrisées et toutes ses séries de QCM faites.</p>
    ${rows.length ? `<div class="card">${rows.join("")}</div>` : '<p class="note">Pas encore de progression sur Admifreeble pour ce semestre.</p>'}
    ${redo.length ? `<span class="lbl">À repasser</span><ul class="list">${redo.map(({ c, h }) => `<li><a class="item" style="--cc:${c.bg};text-decoration:none" href="${ADMI}#${encodeURIComponent(h.id)}" target="_blank" rel="noopener"><span class="dot"></span><span class="it"><b>${esc(h.title)}</b><small>${esc(c.short + " · " + (h.label || ""))}</small></span></a></li>`).join("")}</ul>
      <button type="button" class="btn-main red" id="sess-redo">Scroller mes ${redo.length} chapitre${redo.length > 1 ? "s" : ""} à repasser</button>` : ""}
    <p class="note">${s.useAdmi ? "Le scroll tient compte de cette progression (réglage activé)." : "Le scroll n’en tient pas compte : tu peux l’activer dans les réglages (bouton S" + s.sem + ")."}</p>
    <button type="button" class="link" id="admi-refresh" style="align-self:flex-start">Actualiser</button>`;
  const b = $("#sess-redo");
  if (b) b.onclick = async () => {
    const ids = [...new Set(redo.map(x => x.c.id))];
    await ensureCourses(ids);
    startSession({ label: "Chapitres à repasser · " + redo.length, chapters: new Set(redo.map(x => x.h.id)), courses: ids });
  };
  $("#admi-refresh").onclick = async () => { S.admiAt = 0; await renderProgAdmi(); toast("Progression Admifreeble actualisée"); };
}

/* =====================================================================
   Connexion et démarrage
   ===================================================================== */
/* Écran de connexion commun (connexion.js, identique dans les 5 dépôts) */
let auth = null;
const gateUI = createGate({
  el: $("#gate"),
  app: { key: "scr", name: "Scrollib", logo: $("#gate-logo-src").innerHTML, sub: "Révise tes cours Admifreeble en scrollant." },
  api: {
    signIn: (e, p) => signInWithEmailAndPassword(auth, e, p),
    createUser: async (e, p) => (await createUserWithEmailAndPassword(auth, e, p)).user,
    setName: (u, n) => updateProfile(u, { displayName: n }),
    resetPassword: e => sendPasswordResetEmail(auth, e),
    signOut: () => signOut(auth)
  },
  /* Même document de départ que celui créé par Admifreeble */
  onStudentCreated: (u, name) => setDoc(doc(S.db, "users", u.uid), { name, created: serverTimestamp(), data: {} }, { merge: true }).catch(() => {})
});
const acctLink = $("#acct-sam"); if (acctLink) acctLink.href = SAM_ACCOUNT + "#mes-parents";

async function start() {
  try { S.data = await fetchJSON("data/courses.json"); }
  catch (e) { gateUI.show("error", "Impossible de charger les cours. Vérifie ta connexion puis recharge la page."); return; }
  const cfg = window.FIREBASE_CONFIG;
  const app = initializeApp(cfg);
  auth = getAuth(app);
  S.db = getFirestore(app);

  $("#logout").onclick = async () => { await flush(); await signOut(auth); location.reload(); };

  onAuthStateChanged(auth, async user => {
    if (!user) {
      S.uid = null; gateUI.show("form", ""); $("#app").hidden = true;
      return;
    }
    /* Compte parent : pas de révisions, on l'envoie vers son espace parent */
    if (!isStudentEmail(user.email)) { S.uid = null; $("#app").hidden = true; gateUI.parent(user); return; }
    gateUI.show("loading", "");
    syncProfile(user);                                   /* profil commun (identifiant, e-mail) */
    S.uid = user.uid; S.name = (user.email || "").split("@")[0];
    S.ref = doc(S.db, "scrollib", user.uid);
    await loadState();
    await ensureCourses(settings().courses);
    if (settings().useAdmi) { try { await loadAdmi(); } catch (e) {} }
    gateUI.show("off");
    $("#app").hidden = false;
    renderTop(); renderSession();
    resetFeed();
    feed.focus({ preventScroll: true });
  });
}

if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
start();
