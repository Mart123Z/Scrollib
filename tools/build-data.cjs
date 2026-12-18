#!/usr/bin/env node
/* Scrollib : extraction du contenu d'Admifreeble vers data/*.json
 *
 * Admifreeble garde ses cours dans son propre code (index.html + maths-ch*.js…).
 * Ce script ouvre Admifreeble dans un navigateur sans écran (Playwright), sans
 * Internet et sans se connecter, lit les fiches de chaque chapitre et écrit :
 *   data/courses.json        matières, couleurs, chapitres, infos de progression Admifreeble
 *   data/cards-<matière>.json les cartes du scroll (définitions, formules, flashcards,
 *                             QCM, exercices, pièges / mémos)
 *
 * Admifreeble n'est jamais modifié : il est seulement lu.
 *
 * Utilisation :  node tools/build-data.cjs [chemin/vers/admifreeble] [dossier de sortie]
 *   par défaut :  ../admifreeble          data
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const ADMI = path.resolve(process.argv[2] || path.join(__dirname, "..", "..", "admifreeble"));
const OUT = path.resolve(process.argv[3] || path.join(__dirname, "..", "data"));

/* Couleurs des matières : celles d'Admifreeble (thème clair / thème sombre).
   Le fond plein écran utilise « bg » : même teinte, assombrie si besoin pour que
   le texte blanc reste lisible (contraste ≥ 4,5:1). */
const COLORS = {
  droit:    { c: "#A3172C", soft: "#F7E4E7", dark: "#E4596D" },
  eco:      { c: "#0E5E78", soft: "#E0EEF3", dark: "#6CC0DC" },
  conso:    { c: "#2D6A4F", soft: "#E2F0E8", dark: "#74C69D" },
  maths:    { c: "#5B3FA0", soft: "#ECE6F7", dark: "#B9A4F2" },
  business: { c: "#A8501A", soft: "#F6E7DC", dark: "#F0A067" },
  excel:    { c: "#1D6B40", soft: "#E1F0E7", dark: "#6FCF97" },
  global:   { c: "#8A6514", soft: "#F6EFD9", dark: "#E0BC62" },
  lv1:      { c: "#1F6F8B", soft: "#E0EEF3", dark: "#6FC1DC" },
  efb:      { c: "#3B5BA9", soft: "#E4EAF7", dark: "#93ADEA" },
  scratch:  { c: "#B8641A", soft: "#FAEBDD", dark: "#F2AE6B", bg: "#9A5213" },
  aptb:     { c: "#9C2A6E", soft: "#F6E3EE", dark: "#E58BBE" },
  // Semestre 2
  projman:  { c: "#B4491B", soft: "#F6E9E4", dark: "#E79E7E" },
  compta:   { c: "#0B6E66", soft: "#E2EEED", dark: "#7EE7DE" },
  stats:    { c: "#1D5FA8", soft: "#E4ECF5", dark: "#7EB0E7" },
  fakestats:{ c: "#7A5A00", soft: "#EFEBE0", dark: "#E7CB7E" },
  algo:     { c: "#6B4226", soft: "#EDE8E5", dark: "#D7AC8E" },
  web:      { c: "#4A5568", soft: "#E9EBED", dark: "#A6AFBF" },
  solid:    { c: "#4F7A1C", soft: "#EAEFE4", dark: "#B7E283" },
  crea:     { c: "#C2256B", soft: "#F8E5ED", dark: "#E67FAD" },
  divers:   { c: "#7B2D8E", soft: "#EFE6F1", dark: "#CB8BDA" },
  socio:    { c: "#96560C", soft: "#F2EBE2", dark: "#E7B67E" },
  lv2:      { c: "#A8323E", soft: "#F5E6E8", dark: "#DC8992" },
  grand:    { c: "#3A4A6B", soft: "#E6EAF2", dark: "#9FB2DA" },
  home:     { c: "#3A4A6B", soft: "#E6EAF2", dark: "#9FB2DA" }
};

/* Identifiant stable d'une carte : chapitre + type + texte de la question. */
function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}
const plain = html => String(html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

(async () => {
  const index = path.join(ADMI, "index.html");
  if (!fs.existsSync(index)) { console.error("Admifreeble introuvable : " + index); process.exit(1); }

  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // Aucun accès réseau : pas de Firebase, pas de connexion, rien n'est envoyé.
  await page.route("**/*", r => r.request().url().startsWith("file://") ? r.continue() : r.abort());
  await page.goto("file://" + index);
  await page.waitForFunction(() => typeof M !== "undefined" && typeof CH !== "undefined", null, { timeout: 30000 });
  await page.waitForTimeout(800);

  const raw = await page.evaluate(() => {
    /* Les formules de maths restent en TeX (balises ¤…¤, ¤¤…¤¤, ⟦…⟧) : Scrollib les affiche avec KaTeX.
       On remplace le gabarit H de MATHS par un gabarit qui ne convertit rien (fichiers 10× plus légers). */
    if (window.MATHS) MATHS.H = (strs, ...vals) => String.raw(strs, ...vals);
    const fmt = s => String(s == null ? "" : s);
    const txt = el => (el ? el.textContent : "").replace(/\s+/g, " ").trim();
    const plain = html => String(html || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
    const courses = [];
    for (const c of M.courses) {
      const out = { id: c.id, name: c.name, short: c.short, accent: c.accent || c.id, sem: c.sem || 1, chapters: [] };
      for (const h of c.chapters) {
        const meta = (typeof META !== "undefined" && META[h.id]) || null;
        const ch = { id: h.id, num: h.num || "", label: h.label || "", title: h.title || "", final: !!h.final,
          meta: meta ? { fid: meta.fid, fc: meta.fc || 0, q: meta.q || 0, series: meta.series || [], method: !!meta.method, sheet: !!meta.sheet } : null,
          cards: [] };
        out.chapters.push(ch);
        if (typeof CH[h.id] !== "function") continue;

        let F;
        try { window.__SC = undefined; window.__TRI = undefined; F = CH[h.id](); }
        catch (e) { ch.error = String(e && e.message || e); continue; }
        if (!F) continue;
        const SC = window.__SC || [], TRI = window.__TRI || [];
        // Examens blancs et sujets : leurs questions reprennent celles des chapitres, on ne les prend pas.
        if (F.onlyQuiz || F.mixPool || F.noDrill || h.final || /-final$/.test(h.id) || /^xm-/.test(h.id)) { ch.skipped = true; continue; }
        const cards = ch.cards;
        const seenQ = new Set();

        // 1) Définitions : bloc « Définitions » de la fiche, puis encadrés .def du cours
        const terms = new Set();
        const ess = F.ess || null;
        (ess && ess.blocks || []).forEach(b => {
          if (b.k === "def") (b.items || []).forEach(it => {
            if (!Array.isArray(it) || !it[0] || !it[1]) return;
            terms.add(String(it[0]).replace(/<[^>]+>/g, "").trim().toLowerCase());
            cards.push({ t: "def", q: fmt(it[0]), a: fmt(it[1]), sec: /^d[ée]finitions?$|^definitions?$|^key terms$/i.test(b.t || "") ? undefined : b.t });
          });
        });
        const box = document.createElement("div");
        (F.sections || []).forEach(s => {
          box.innerHTML = s.html || "";
          box.querySelectorAll("div.def").forEach(d => {
            const tag0 = d.querySelector(".gtag"); if (tag0) tag0.remove();
            // le terme défini doit ouvrir l'encadré : « <b>Terme</b> : définition »
            let first = d.firstChild;
            while (first && first.nodeType === 3 && !first.textContent.trim()) first = first.nextSibling;
            const b = first && first.nodeType === 1 && first.tagName === "B" ? first : null;
            if (!b) return;
            const term = txt(b).replace(/\s*:\s*$/, "");
            if (!term || term.length > 80 || terms.has(term.toLowerCase())) return;
            terms.add(term.toLowerCase());
            const tag = d.querySelector(".gtag"); if (tag) tag.remove();
            const src = d.querySelector(".src"); const srcTxt = src ? txt(src) : ""; if (src) src.remove();
            b.remove();
            let def = d.innerHTML.trim().replace(/^\s*(?:&nbsp;|\s)*[:—–-]\s*/, "");
            if (plain(def).length < 8) return;
            cards.push({ t: "def", q: term, a: fmt(def), src: srcTxt || undefined, sec: s.title || undefined });
          });
        });

        // 2) Formules, pièges et mémos de la fiche de synthèse
        (ess && ess.blocks || []).forEach(b => {
          if (b.k === "form") (b.items || []).forEach(it => {
            if (Array.isArray(it) && it[0] && it[1]) cards.push({ t: "form", q: fmt(it[0]), a: fmt(it[1]), sec: b.t });
          });
          // Tableau « Formule | À quoi elle sert » (Excel…) : une carte par ligne, la formule en réponse
          if (b.k === "tab" && Array.isArray(b.head) && b.head.length === 2 && /formule|fonction|function|formula/i.test(plain(b.head[0])))
            (b.rows || []).forEach(r => { if (r && r[0] && r[1]) cards.push({ t: "form", q: fmt(r[1]), a: fmt(r[0]), sec: b.t, rev: 1 }); });
          if (b.k === "trap" || b.k === "mem") (b.items || []).forEach(it => {
            const v = Array.isArray(it) ? it.join(" : ") : it;
            if (v && plain(v).length > 6) cards.push({ t: b.k === "trap" ? "trap" : "memo", a: fmt(v) });
          });
        });

        // 3) Flashcards (dans l'ordre d'Admifreeble : l'index sert à la progression Admifreeble)
        let fcs = F.flashcards || [];
        if (window.MATHS && MATHS.ch && MATHS.ch[h.id]) {
          try {
            const m = MATHS.ch[h.id]();
            if (m.flashcards && m.flashcards.length) fcs = m.flashcards;
            // Exercices corrigés des maths
            (m.parts || []).forEach(p => (p.ex || []).forEach(e => {
              if (e && e.q && e.a) cards.push({ t: "ex", q: fmt(e.q), a: fmt(e.a), sec: plain(p.t), n: e.t ? "Exercice " + e.t : "" });
            }));
            (m.evals || []).concat(m.quick ? [m.quick] : []).forEach(ev => (ev && ev.ex || ev && ev.parts || []).forEach(part => {
              (part.items || []).forEach(it => {
                if (it && it.q && it.c) cards.push({ t: "ex", q: (part.intro ? fmt(part.intro) : "") + fmt(it.q), a: fmt(it.c), sec: plain(part.h || "") });
              });
            }));
          } catch (e) { ch.mathsError = String(e && e.message || e); }
        }
        fcs.forEach((f, i) => {
          if (f && f.q && f.a) cards.push({ t: "fc", q: fmt(f.q), a: fmt(f.a), tag: f.tag ? plain(f.tag) : undefined, fi: i });
        });

        // 4) QCM : toutes les séries du chapitre (doublons retirés)
        let series = (F.qcmSeries || []).slice();
        if (!series.length && F.qcm) series.push({ q: F.qcm });
        const qx = (typeof QX !== "undefined" && QX[c.id] && QX[c.id].chapters && QX[c.id].chapters[h.id]) || [];
        series = series.concat(qx);
        series.forEach(s => (s.q || []).forEach(q => {
          if (!q || !q.q || !Array.isArray(q.o) || q.o.length < 2) return;
          const key = plain(q.q).toLowerCase();
          if (seenQ.has(key)) return; seenQ.add(key);
          const a = Array.isArray(q.a) ? q.a : [q.a];
          if (a.some(x => typeof x !== "number" || x < 0 || x >= q.o.length)) return;
          cards.push({ t: "qcm", q: fmt(q.q), o: q.o.map(fmt), a, e: q.e ? fmt(q.e) : undefined });
        }));

        // 5) Exercices « Que se passe-t-il ? » (macro / micro) et exercices de tri
        SC.forEach(s => {
          if (s && s.t && s.res) cards.push({ t: "ex", q: "<b>" + s.t + "</b>" + (s.tag ? " <span class=\"tg\">(" + s.tag + ")</span>" : "") + "<br>Quels effets ? Explique le mécanisme.", a: s.res, sec: "Que se passe-t-il ?" });
        });
        TRI.forEach(r => (r.items || []).forEach(it => {
          if (!it || !it.t || !Array.isArray(r.cats) || typeof it.c !== "number") return;
          cards.push({ t: "qcm", tri: 1, q: (r.title ? r.title + "<br>" : "") + "<b>" + it.t + "</b>", o: r.cats.slice(), a: [it.c], e: it.w || undefined });
        }));
      }
      courses.push(out);
    }
    return courses;
  });
  /* Styles d'Admifreeble utilisés dans les cartes (graphiques et tableaux de signes des maths,
     blocs Scratch…) : on récupère les règles CSS correspondantes → data/admi.css */
  const rules = await page.evaluate(() => {
    const out = [];
    for (const sh of document.styleSheets) {
      let rs; try { rs = sh.cssRules; } catch (e) { continue; }
      for (const r of rs) if (r.type === 1 && r.selectorText) out.push([r.selectorText, r.cssText]);
    }
    return out;
  });
  await browser.close();

  // ---------- Mise en forme, identifiants, écriture ----------
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) if (/^cards-.*\.json$/.test(f)) fs.unlinkSync(path.join(OUT, f));

  const summary = [];
  const index_ = { courses: [] };   // pas de date : le fichier ne change que si le contenu change
  for (const c of raw) {
    const col = COLORS[c.accent] || COLORS[c.id] || COLORS.home;
    const used = new Set();
    const cards = [];
    const chapters = [];
    for (const ch of c.chapters) {
      chapters.push({ id: ch.id, num: ch.num, label: ch.label, title: ch.title, final: ch.final || undefined,
        meta: ch.meta || undefined, n: ch.cards.length || undefined });
      for (const k of ch.cards) {
        let id = k.t + "-" + fnv(ch.id + "|" + k.t + "|" + plain(k.q || k.a));
        while (used.has(id)) id += "x";
        used.add(id);
        const card = Object.assign({ id, ch: ch.id }, k);
        Object.keys(card).forEach(x => card[x] === undefined && delete card[x]);
        cards.push(card);
      }
    }
    const counts = cards.reduce((o, k) => (o[k.t] = (o[k.t] || 0) + 1, o), {});
    index_.courses.push({ id: c.id, name: c.name, short: c.short, sem: c.sem, color: col.c, bg: col.bg || col.c, soft: col.soft, dark: col.dark,
      n: cards.length, counts, chapters });
    if (cards.length) fs.writeFileSync(path.join(OUT, "cards-" + c.id + ".json"), JSON.stringify(cards));
    summary.push(c.id.padEnd(9) + String(cards.length).padStart(5) + "  " + JSON.stringify(counts));
  }
  index_.total = index_.courses.reduce((a, c) => a + c.n, 0);

  // Classes présentes dans les cartes (hors KaTeX, déjà fourni) → règles CSS d'Admifreeble correspondantes
  const used = new Set();
  const all = JSON.stringify(raw);
  for (const m of all.matchAll(/class=\\"([^"\\]+)\\"/g)) m[1].split(/\s+/).forEach(c => c && used.add(c));
  const KATEX = /^(katex|mord|mrel|mbin|mop|mopen|mclose|mpunct|minner|mspace|strut|base|vlist|pstrut|sizing|reset-size|size\d|mtight|msupsub|mfrac|frac-line|nulldelimiter|delimsizing|sqrt|hide-tail|svg-align|mathnormal|mathbf|mathrm|textrm|accent|overline|underline|col-align|arraycolsep|mtable|vertical-separator|delimcenter|op-symbol|large-op|small-op|mathdefault|boxpad|fbox|stretchy|rlap|llap|clap|inner|fix|halfarrow|enclosing|cancel|amsrm|mathit|mathsf|texttt|mathcal|mathbb|mathfrak|mathscr|lap|newline|tag|eqn-num|mathboldsf|boldsymbol|textbf|textit|mathtt|mathsfit|katex-[a-z-]+|vlist-[a-z0-9]+|mspace-[a-z]+|mult)$/;
  const keep = [...used].filter(c => !KATEX.test(c) && !/^(L-es|L-fr|k|tg|def|gl|gtag|src)$/.test(c));
  const css = [];
  const has = (sel, c) => new RegExp("\\." + c.replace(/[-]/g, "\\-") + "(?![\\w-])").test(sel);
  const seenCss = new Set();
  for (const [sel, txt] of rules) {
    if (/katex|^:root|^html|^body|^\*/.test(sel)) continue;
    if (keep.some(c => has(sel, c)) && !seenCss.has(txt)) { seenCss.add(txt); css.push(txt); }
  }
  fs.writeFileSync(path.join(OUT, "admi.css"), "/* Styles d'Admifreeble utilisés dans les cartes (généré par tools/build-data.cjs) */\n" + css.join("\n") + "\n");
  fs.writeFileSync(path.join(OUT, "courses.json"), JSON.stringify(index_));
  console.log(summary.join("\n"));
  console.log("Total : " + index_.total + " cartes → " + OUT);
  if (errors.length) console.log("Avertissements de la page (" + errors.length + ") : " + errors.slice(0, 3).join(" | "));
})().catch(e => { console.error(e); process.exit(1); });
