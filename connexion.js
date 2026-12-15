/* =====================================================================
   ÉCRAN DE CONNEXION COMMUN — Admifreeble · Scrollib · Mieseg · SAiM · site SAM
   Ce fichier est IDENTIQUE dans les 5 dépôts (comme regles-firestore.txt) :
   si tu le modifies, recopie-le partout.

   - Se connecter : identifiant OU adresse e-mail (élève comme parent).
   - Créer un compte élève : identifiant + vraie adresse e-mail + mot de passe. Firebase garde l'adresse
     fictive identifiant@fiches-ieseg.example.com ; la vraie adresse est rangée dans comptes/{uid} et
     emails/{adresse} (qui permet de se connecter avec l'e-mail).
   - Créer un compte parent : identifiant + vraie adresse e-mail (celle de Firebase) + mot de passe.
   - Profils : comptes/{uid} { username, email, role } et identifiants/{identifiant} { uid } (réservation),
     écrits par l'API REST de Firestore avec le jeton de l'utilisateur : ça marche quelle que soit la
     version de Firebase de l'appli. Les applis appellent syncProfile(user) après la connexion
     (crée le profil des anciens comptes) ; le site SAM appelle setEmail(user, e-mail) depuis « Mon compte ».
   - Un parent connecté dans une appli voit un écran « Espace parent » qui l'envoie vers le site SAM,
     où il relie ses enfants, voit leurs notes et leur abonnement et peut les abonner.

   Utilisation :
     import { createGate, isStudentEmail } from "./connexion.js";
     const gate = createGate({ el, app: { key: "adm", name: "Admifreeble", eyebrow: "Révisions",
       sub: "…", logo: "<svg…>" }, api: { signIn, createUser, setName, resetPassword, signOut } });
     gate.show("loading" | "form" | "error" | "off", message);   gate.parent(user);
   ===================================================================== */
export const DOMAIN = "fiches-ieseg.example.com";
export const SAM_ACCOUNT = "https://mart123z.github.io/SAM/compte.html";
export const isStudentEmail = e => String(e || "").toLowerCase().endsWith("@" + DOMAIN);
export const loginEmail = v => { v = String(v || "").trim(); return v.includes("@") ? v : v.toLowerCase() + "@" + DOMAIN; };
const EMAIL_RE = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;
export const isEmail = v => EMAIL_RE.test(String(v || "").trim());
const emailKey = v => String(v || "").trim().toLowerCase();

/* ---------- Profils dans Firestore, par l'API REST (projet « admifreeble ») ---------- */
const FS = "https://firestore.googleapis.com/v1/projects/admifreeble/databases/(default)/documents/";
const KEY = "AIzaSyDphG7z-rBcFTHbVhTxhS5HkJmEQZcLr7s";
const enc = v => typeof v === "boolean" ? { booleanValue: v } : v instanceof Date ? { timestampValue: v.toISOString() } : { stringValue: String(v) };
const fields = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const val = v => v.arrayValue ? (v.arrayValue.values || []).map(val) : v.stringValue ?? v.booleanValue ?? v.timestampValue ?? v.integerValue ?? v.doubleValue ?? null;
const dec = f => Object.fromEntries(Object.entries((f && f.fields) || {}).map(([k, v]) => [k, val(v)]));
async function rest(method, path, token, body, qs) {
  const r = await fetch(FS + path + "?key=" + KEY + (qs ? "&" + qs : ""), { method, headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {}), body: body ? JSON.stringify(body) : undefined });
  if (r.status === 404) return null;
  if (!r.ok) { const e = new Error("firestore " + r.status); e.status = r.status; throw e; }
  return r.status === 204 ? {} : r.json();
}
const fsGet = (path, token) => rest("GET", path, token).then(d => d && dec(d));
const fsCreate = (col, id, data, token) => rest("POST", col, token, { fields: fields(data) }, "documentId=" + encodeURIComponent(id));
const fsPatch = (path, data, token) => rest("PATCH", path, token, { fields: fields(data) }, Object.keys(data).map(k => "updateMask.fieldPaths=" + k).join("&"));
const fsDelete = (path, token) => rest("DELETE", path, token);
/* Qui utilise déjà cette adresse ? (lecture publique, un document à la fois, jamais de liste) */
export async function emailOwner(email) { try { return await fsGet("emails/" + encodeURIComponent(emailKey(email))); } catch (e) { return null; } }
async function idTaken(name) { try { return await fsGet("identifiants/" + encodeURIComponent(name)); } catch (e) { return null; } }
/* Profil d'un compte : créé s'il manque (anciens comptes), avec la réservation de l'identifiant. */
export async function syncProfile(user, extra) {
  if (!user || !user.getIdToken) return null;
  try {
    const flag = "sg-prof-" + user.uid; if (!extra && sessionStorage.getItem(flag)) return null;
    const token = await user.getIdToken();
    const student = isStudentEmail(user.email);
    const username = (extra && extra.username) || (student ? String(user.email).split("@")[0] : String(user.displayName || "").toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 24));
    let prof = await fsGet("comptes/" + user.uid, token);
    if (!prof) {
      const email = (extra && extra.email) || (student ? "" : String(user.email || "").toLowerCase());
      await fsCreate("comptes", user.uid, { username, email, role: student ? "etudiant" : "parent", created: new Date() }, token).catch(() => {});
      prof = { username, email };
    }
    if (username && /^[a-z0-9._-]{3,24}$/.test(username)) await fsCreate("identifiants", username, { uid: user.uid, created: new Date() }, token).catch(() => {});
    if (!student && user.email) await fsCreate("emails", emailKey(user.email), { uid: user.uid, login: String(user.email).toLowerCase(), role: "parent", created: new Date() }, token).catch(() => {});
    try { sessionStorage.setItem(flag, "1"); } catch (e) {}
    return prof;
  } catch (e) { return null; }
}
/* Ajouter ou changer l'adresse e-mail d'un compte élève (page « Mon compte » du site SAM). */
export async function setEmail(user, email) {
  email = emailKey(email);
  if (!isEmail(email) || isStudentEmail(email)) throw new Error("Entre une adresse e-mail valide.");
  const token = await user.getIdToken();
  const own = await fsGet("emails/" + encodeURIComponent(email), token).catch(() => null);
  if (own && own.uid !== user.uid) throw new Error("Cette adresse e-mail est déjà utilisée par un autre compte.");
  let prof = await fsGet("comptes/" + user.uid, token).catch(() => null);
  if (!prof) { await syncProfile(user, { username: String(user.email).split("@")[0], email: "" }); prof = { email: "" }; }
  if (!own) await fsCreate("emails", email, { uid: user.uid, login: String(user.email).toLowerCase(), role: "etudiant", created: new Date() }, token);
  await fsPatch("comptes/" + user.uid, { email, updated: new Date() }, token);
  if (prof.email && prof.email !== email) await fsDelete("emails/" + encodeURIComponent(prof.email), token).catch(() => {});
  return email;
}
export async function getProfile(user) { try { return await fsGet("comptes/" + user.uid, await user.getIdToken()); } catch (e) { return null; } }

const ACCENT = {
  adm: ["#A3172C", "#E4596D"], scr: ["#5B3FA0", "#B9A4F2"], mie: ["#1F4E8C", "#8DB4EE"],
  saim: ["grad", "grad"], sam: ["grad", "grad"]
};
const ERR = {
  "sg/email-taken": "Cette adresse e-mail est déjà utilisée par un autre compte.",
  "auth/email-already-in-use": "Cet identifiant (ou cet e-mail) est déjà utilisé.",
  "auth/invalid-credential": "Identifiant ou mot de passe incorrect.",
  "auth/wrong-password": "Identifiant ou mot de passe incorrect.",
  "auth/user-not-found": "Aucun compte avec cet identifiant.",
  "auth/invalid-email": "Identifiant ou adresse e-mail invalide.",
  "auth/weak-password": "Mot de passe trop court.",
  "auth/too-many-requests": "Trop d’essais. Patiente quelques minutes avant de réessayer.",
  "auth/network-request-failed": "Pas de connexion internet.",
  "auth/operation-not-allowed": "La connexion par mot de passe n’est pas activée dans Firebase."
};
export const authError = e => (e && e.userMessage) || ERR[e && e.code] || "Une erreur est survenue. Réessaie dans un instant.";

const CSS = `
#sam-gate{position:fixed;inset:0;z-index:2147483000;overflow:auto;display:grid;place-items:center;padding:28px 16px;
  background:var(--sg-bg);color:var(--sg-ink);font:400 16px/1.5 "IBM Plex Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  --sg-bg:#F5F6F8;--sg-surface:#fff;--sg-soft:#EDF0F4;--sg-ink:#17202B;--sg-muted:#586374;--sg-line:#DDE2E9;--sg-bad:#B3261E;
  --sg-grad:linear-gradient(135deg,#A3172C,#5B3FA0 52%,#1F4E8C);--sg-grad-ink:#fff;-webkit-font-smoothing:antialiased}
@media (prefers-color-scheme:dark){#sam-gate{--sg-bg:#11151B;--sg-surface:#1A2029;--sg-soft:#222934;--sg-ink:#E6EAF0;--sg-muted:#9BA6B4;--sg-line:#2D3541;--sg-bad:#F28B82;
  --sg-grad:linear-gradient(135deg,#E4596D,#B9A4F2 52%,#8DB4EE);--sg-grad-ink:#11151B}}
#sam-gate[data-state="off"]{display:none}
#sam-gate[data-inline]{position:static;inset:auto;z-index:auto;background:none;padding:0;min-height:0}
#sam-gate *{box-sizing:border-box}
#sam-gate .sg-card{width:min(440px,100%);padding:32px 28px 26px;border-radius:28px;background:var(--sg-surface);
  box-shadow:0 1px 2px rgba(23,32,43,.05),0 18px 40px -18px rgba(23,32,43,.28),0 0 0 1px var(--sg-line);text-align:center}
#sam-gate .sg-logo{width:64px;height:64px;margin:0 auto 10px;color:var(--sg-accent);display:grid;place-items:center}
#sam-gate .sg-logo svg{width:100%;height:100%;overflow:visible}
#sam-gate .sg-eyebrow{font:600 12px/1.2 "IBM Plex Mono",ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--sg-accent-text)}
#sam-gate h1{font:700 40px/1.1 "Spectral",Georgia,serif;letter-spacing:-.015em;margin:6px 0 4px;color:var(--sg-ink)}
#sam-gate .sg-sub{color:var(--sg-muted);margin:0 0 20px;font-size:15px}
#sam-gate .sg-tabs{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:4px;border-radius:999px;background:var(--sg-soft);margin-bottom:14px}
#sam-gate .sg-tabs button{border:0;background:none;font-family:inherit;font-weight:600;font-size:14px;line-height:1.2;color:var(--sg-muted);padding:10px 4px;border-radius:999px;min-height:42px;cursor:pointer}
#sam-gate .sg-tabs button[aria-selected="true"]{background:var(--sg-surface);color:var(--sg-ink);box-shadow:0 2px 8px rgba(23,32,43,.12)}
#sam-gate form{display:grid;gap:6px;text-align:left}
#sam-gate label{font-size:14px;font-weight:600;display:flex;justify-content:space-between;align-items:center;margin-top:8px}
#sam-gate input{width:100%;font:inherit;color:var(--sg-ink);background:var(--sg-bg);border:1.5px solid var(--sg-line);border-radius:12px;padding:12px 14px;outline:none}
#sam-gate input:focus{border-color:var(--sg-accent-text)}
#sam-gate .sg-link{border:0;background:none;padding:0;font:inherit;font-size:13px;font-weight:600;color:var(--sg-accent-text);cursor:pointer;text-decoration:none}
#sam-gate .sg-hint{font-size:13px;color:var(--sg-muted);margin:4px 0 0;text-align:left}
#sam-gate .sg-btn{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:48px;margin-top:14px;padding:12px 20px;border:0;border-radius:999px;
  font-family:inherit;font-weight:600;font-size:16px;line-height:1.2;cursor:pointer;text-decoration:none;background:var(--sg-accent-bg);color:var(--sg-accent-ink)}
#sam-gate .sg-btn.ghost{background:transparent;color:var(--sg-ink);box-shadow:inset 0 0 0 1.5px var(--sg-ink)}
#sam-gate .sg-btn:disabled{opacity:.6;cursor:default}
#sam-gate .sg-msg{min-height:22px;color:var(--sg-bad);font-size:14px;margin:12px 0 0}
#sam-gate .sg-foot{font-size:13px;color:var(--sg-muted);margin:16px 0 0}
#sam-gate .sg-foot a{color:var(--sg-ink)}
#sam-gate .sg-load{color:var(--sg-muted);margin:8px 0 0;display:none}
#sam-gate[data-state="loading"] .sg-load{display:block}
#sam-gate[data-state="loading"] .sg-form-wrap,#sam-gate[data-state="loading"] .sg-msg,#sam-gate[data-state="parent"] .sg-form-wrap{display:none}
#sam-gate .sg-parent{display:none}
#sam-gate[data-state="parent"] .sg-parent{display:block}
#sam-gate[data-state="error"] .sg-form-wrap{display:none}
#sam-gate .sg-retry{display:none}
#sam-gate[data-state="error"] .sg-retry{display:inline-flex}
#sam-gate .sg-parent p{color:var(--sg-muted);margin:0 0 6px}
#sam-gate .sg-parent b{color:var(--sg-ink)}
#sam-gate [hidden]{display:none!important}`;

const S = s => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function createGate(o) {
  const app = o.app, api = o.api, el = o.el;
  if (!document.getElementById("sg-style")) { const st = document.createElement("style"); st.id = "sg-style"; st.textContent = CSS; document.head.appendChild(st); }
  el.id = "sam-gate";
  if (o.inline) el.dataset.inline = "";
  const [acc, accDark] = ACCENT[app.key] || ACCENT.sam;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const a = dark ? accDark : acc, grad = a === "grad";
  el.style.setProperty("--sg-accent", grad ? "var(--sg-ink)" : a);
  el.style.setProperty("--sg-accent-text", grad ? (dark ? "#B9A4F2" : "#5B3FA0") : a);
  el.style.setProperty("--sg-accent-bg", grad ? "var(--sg-grad)" : a);
  el.style.setProperty("--sg-accent-ink", grad ? "var(--sg-grad-ink)" : (dark ? "#11151B" : "#fff"));
  el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-labelledby", "sg-title");
  el.innerHTML = `<div class="sg-card">
    <div class="sg-logo" id="sg-logo">${app.logo || ""}</div>
    ${app.eyebrow ? `<div class="sg-eyebrow">${S(app.eyebrow)}</div>` : ""}
    <h1 id="sg-title">${S(app.name)}</h1>
    <p class="sg-sub">${S(app.sub || "Le même compte pour Admifreeble, Scrollib, Mieseg et SAiM.")}</p>
    <p class="sg-load" aria-live="polite">Chargement…</p>
    <div class="sg-form-wrap">
      <div class="sg-tabs" role="tablist">
        <button type="button" role="tab" data-sg="login" aria-selected="true">Se connecter</button>
        <button type="button" role="tab" data-sg="student" aria-selected="false">Compte élève</button>
        <button type="button" role="tab" data-sg="parent" aria-selected="false">Compte parent</button>
      </div>
      <form id="sg-form" novalidate>
        <p class="sg-hint" id="sg-mode-hint" hidden></p>
        <label for="sg-user" id="sg-user-label">Identifiant ou e-mail</label>
        <input id="sg-user" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
        <div id="sg-email-row" hidden><label for="sg-email">Adresse e-mail</label><input id="sg-email" type="email" autocomplete="email" autocapitalize="none" autocorrect="off" spellcheck="false"></div>
        <label for="sg-pass">Mot de passe <button type="button" class="sg-link" id="sg-eye">Afficher</button></label>
        <input id="sg-pass" type="password" autocomplete="current-password" required>
        <div id="sg-confirm-row" hidden><label for="sg-confirm">Confirme le mot de passe</label><input id="sg-confirm" type="password" autocomplete="new-password"></div>
        <p class="sg-hint" id="sg-student-hint" hidden>Identifiant : 3 à 24 caractères, lettres sans accent, chiffres, point, tiret ou _. Tu pourras te connecter avec ton identifiant ou ton e-mail.</p>
        <button class="sg-btn" id="sg-submit" type="submit">Se connecter</button>
      </form>
      <p class="sg-foot" id="sg-forgot">Mot de passe oublié ? Élève : écris-nous depuis le bouton d’aide d’Admifreeble. Parent : <button type="button" class="sg-link" id="sg-reset">reçois un lien par e-mail</button>.</p>
    </div>
    <div class="sg-parent">
      <p>Bonjour <b id="sg-pname"></b>, tu es connecté avec un <b>compte parent</b>.</p>
      <p id="sg-ptext">Ton espace parent est sur le site SAM : tu y relies tes enfants, tu suis leurs notes et leur abonnement, et tu peux les abonner.</p>
      <a class="sg-btn" id="sg-open" href="${SAM_ACCOUNT}">Ouvrir mon espace parent</a>
      <button type="button" class="sg-btn ghost" id="sg-out">Se déconnecter</button>
    </div>
    <p class="sg-msg" id="sg-msg" role="alert"></p>
    <button type="button" class="sg-btn ghost sg-retry" id="sg-retry">Réessayer</button>
    ${o.inline ? "" : `<p class="sg-foot">Le même compte pour les quatre applis. <a href="${SAM_ACCOUNT}">Mon compte et abonnements</a></p>`}
  </div>`;
  const $ = s => el.querySelector(s), msg = $("#sg-msg"), submit = $("#sg-submit");
  if (o.mountLogo) o.mountLogo($("#sg-logo"));
  let mode = "login";
  const HINT = {
    student: "Pour les étudiants : ton compte servira pour Admifreeble, Scrollib, Mieseg et SAiM.",
    parent: "Pour les parents : avec ton e-mail, tu pourras suivre le compte de tes enfants, voir leurs notes et les abonner."
  };
  function setMode(m) {
    mode = m;
    el.querySelectorAll("[data-sg]").forEach(b => b.setAttribute("aria-selected", String(b.dataset.sg === m)));
    $("#sg-mode-hint").hidden = m === "login"; $("#sg-mode-hint").textContent = HINT[m] || "";
    $("#sg-confirm-row").hidden = m === "login";
    $("#sg-student-hint").hidden = m === "login";
    $("#sg-email-row").hidden = m === "login";
    $("#sg-user-label").textContent = m === "login" ? "Identifiant ou e-mail" : "Identifiant";
    $("#sg-user").type = "text";
    $("#sg-user").autocomplete = "username";
    $("#sg-email-row label").textContent = m === "parent" ? "Ton adresse e-mail (pour te connecter et recevoir un nouveau mot de passe)" : "Ton adresse e-mail";
    $("#sg-pass").autocomplete = m === "login" ? "current-password" : "new-password";
    submit.textContent = m === "student" ? "Créer mon compte" : m === "parent" ? "Créer mon compte parent" : "Se connecter";
    msg.textContent = "";
  }
  el.querySelectorAll("[data-sg]").forEach(b => b.addEventListener("click", () => setMode(b.dataset.sg)));
  if (/^#(creer|eleve)$/.test(location.hash)) setMode("student");
  if (location.hash === "#parent") setMode("parent");
  $("#sg-eye").addEventListener("click", () => {
    const on = $("#sg-pass").type === "password";
    ["#sg-pass", "#sg-confirm"].forEach(s => $(s).type = on ? "text" : "password");
    $("#sg-eye").textContent = on ? "Masquer" : "Afficher";
  });
  $("#sg-form").addEventListener("submit", async e => {
    e.preventDefault();
    const id = $("#sg-user").value.trim(), pass = $("#sg-pass").value, mail = emailKey($("#sg-email").value);
    if (mode !== "login") {
      if (!/^[a-z0-9._-]{3,24}$/.test(id.toLowerCase())) { msg.textContent = "Identifiant : 3 à 24 caractères, lettres sans accent, chiffres, point, tiret ou _."; return; }
      if (!isEmail(mail) || isStudentEmail(mail)) { msg.textContent = "Entre une adresse e-mail valide."; return; }
      if (pass.length < (mode === "parent" ? 8 : 6)) { msg.textContent = "Mot de passe trop court : " + (mode === "parent" ? 8 : 6) + " caractères minimum."; return; }
      if (pass !== $("#sg-confirm").value) { msg.textContent = "Les deux mots de passe ne sont pas identiques."; return; }
    } else if (!id || !pass) { msg.textContent = "Indique ton identifiant (ou ton e-mail) et ton mot de passe."; return; }
    submit.disabled = true; msg.textContent = mode === "login" ? "Connexion…" : "Création du compte…";
    try {
      if (mode !== "login") {
        const name = id.toLowerCase();
        if (await emailOwner(mail)) throw { code: "sg/email-taken" };
        if (await idTaken(name)) throw { code: "auth/email-already-in-use" };
        const user = await api.createUser(mode === "student" ? name + "@" + DOMAIN : mail, pass);
        if (mode === "parent" && api.setName) { try { await api.setName(user, name); } catch (x) {} }
        /* profil + réservations (identifiant, e-mail) : ne bloque jamais la création du compte */
        try {
          const token = await user.getIdToken();
          await fsCreate("comptes", user.uid, { username: name, email: mail, role: mode === "student" ? "etudiant" : "parent", created: new Date() }, token).catch(() => {});
          await fsCreate("identifiants", name, { uid: user.uid, created: new Date() }, token).catch(() => {});
          await fsCreate("emails", mail, { uid: user.uid, login: mode === "student" ? name + "@" + DOMAIN : mail, role: mode === "student" ? "etudiant" : "parent", created: new Date() }, token).catch(() => {});
        } catch (x) {}
        if (mode === "student" && o.onStudentCreated) await o.onStudentCreated(user, name);
      } else if (id.includes("@") && !isStudentEmail(id)) {
        /* connexion avec l'e-mail : élève (adresse rangée dans emails/) ou parent (adresse Firebase) */
        const own = await emailOwner(id);
        if (own && own.login && own.login !== emailKey(id)) {
          try { await api.signIn(own.login, pass); } catch (x) { await api.signIn(id, pass); }
        } else await api.signIn(id, pass);
      } else await api.signIn(loginEmail(id), pass);
      msg.textContent = "";
    } catch (err) { msg.textContent = authError(err); if (o.onError) o.onError(err); }
    finally { submit.disabled = false; }
  });
  $("#sg-reset").addEventListener("click", async () => {
    const m = $("#sg-user").value.trim();
    if (!m.includes("@") || isStudentEmail(m)) { msg.textContent = "Écris d’abord ton adresse e-mail de parent dans le champ « Identifiant ou e-mail »."; return; }
    try { await api.resetPassword(m); msg.textContent = "E-mail envoyé : pense à regarder dans les spams."; }
    catch (err) { msg.textContent = authError(err); }
  });
  $("#sg-retry").addEventListener("click", () => location.reload());
  $("#sg-out").addEventListener("click", async () => { try { await api.signOut(); } catch (e) {} });

  return {
    el,
    show(state, text) {
      el.dataset.state = state;
      if (text !== undefined) msg.textContent = text;
      if (state === "form") { setMode(mode); setTimeout(() => { try { $("#sg-user").focus({ preventScroll: true }); } catch (e) {} }, 60); }
    },
    message(text) { msg.textContent = text; },
    parent(user, text) {
      $("#sg-pname").textContent = (user && (user.displayName || String(user.email || "").split("@")[0])) || "";
      if (text) $("#sg-ptext").textContent = text;
      msg.textContent = "";
      el.dataset.state = "parent";
    }
  };
}
