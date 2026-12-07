/* Quicktou.ch - Text tools: count the words of a text, change its case, clean up copied text.
 *  Tools menu (with the text of the open PDF) and the start screen (any text). Everything happens in this
 *  browser: the text is never sent anywhere. The functions at the top are plain text functions (tests/texttools.test.mjs). */
(function () {
  "use strict";
  const TT = (window.TEXTTOOLS = {});
  const t = (s) => (window.I18N ? I18N.t(s) : s);

  /* ================================================================ counting */
  const NOSPACE = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;   // scripts written without spaces
  const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
  const nl = (s) => String(s).replace(/\r\n?/g, "\n");
  const segmenter = (lang, granularity) => { try { return typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(lang || undefined, { granularity }) : null; } catch (e) { return null; } };

  /** The words of a text, as written: "well-known" and "don't" are one word, a lone dash is none; Chinese,
   *  Japanese, Thai… (no spaces between words) are cut by the browser's own word list. */
  TT.words = (text, lang) => {
    const out = [];
    let seg;
    for (const tok of nl(text).split(/\s+/)) {
      if (!tok || !LETTER_OR_NUMBER.test(tok)) continue;
      if (NOSPACE.test(tok) && (seg || (seg = segmenter(lang, "word")))) { for (const x of seg.segment(tok)) if (x.isWordLike) out.push(x.segment); }
      else out.push(tok.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
    }
    return out;
  };
  TT.sentences = (text, lang) => {
    const s = nl(text);
    if (!LETTER_OR_NUMBER.test(s)) return 0;
    const seg = segmenter(lang, "sentence");
    if (seg) { let n = 0; for (const x of seg.segment(s)) if (LETTER_OR_NUMBER.test(x.segment)) n++; return n; }
    return (s.match(/[^.!?…。！？\n]+[.!?…。！？]*/g) || []).filter((x) => LETTER_OR_NUMBER.test(x)).length;
  };
  /** Characters as a person sees them (an emoji, or a letter with its accent, counts once). */
  TT.length = (s) => {
    const seg = s.length < 300000 ? segmenter(null, "grapheme") : null;       // a whole book: plain code points, to stay quick
    if (!seg) return Array.from(s).length;
    let n = 0; for (const _ of seg.segment(s)) n++;
    return n;
  };
  TT.READ_WPM = 238;                // silent reading, adults (Brysbaert 2019)
  TT.SPEAK_WPM = 150;               // speaking aloud
  TT.stats = (text, lang) => {
    const s = nl(text), words = TT.words(s, lang);
    const cjk = words.length && NOSPACE.test(s);
    return {
      words: words.length,
      chars: TT.length(s),
      charsNoSpaces: TT.length(s.replace(/\s+/g, "")),
      sentences: TT.sentences(s, lang),
      paragraphs: s.split(/\n\s*\n/).filter((b) => LETTER_OR_NUMBER.test(b)).length,
      readSeconds: Math.round((words.length / TT.READ_WPM) * 60),
      speakSeconds: Math.round((words.length / TT.SPEAK_WPM) * 60),
      cjk: !!cjk,
    };
  };
  /** The words used most (lower case, at least minLen letters), most used first, then alphabetically. */
  TT.topWords = (text, lang, n = 8, minLen = 4) => {
    const m = new Map();
    for (const w of TT.words(text, lang)) { const k = w.toLowerCase(); if (Array.from(k).length >= minLen && /\p{L}/u.test(k)) m.set(k, (m.get(k) || 0) + 1); }
    return [...m].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);
  };
  /** How many times a word or phrase appears (not inside a longer word; capitals do not matter). */
  TT.occurrences = (text, what) => {
    what = String(what || "").trim();
    if (!what) return 0;
    const esc = what.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return (nl(text).match(new RegExp("(^|[^\\p{L}\\p{N}])" + esc + "(?![\\p{L}\\p{N}])", "giu")) || []).length;
  };
  TT.LIMITS = [["X", 280], ["Bluesky", 300], ["Threads", 500], ["Instagram caption", 2200], ["LinkedIn post", 3000], ["Text message (one SMS)", 160], ["Page title for search engines", 60], ["Page description for search engines", 160]];

  /* ================================================================ case */
  const cap = (w) => (w ? Array.from(w)[0].toUpperCase() + Array.from(w).slice(1).join("").toLowerCase() : w);
  const parts = (line) => line.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").match(/[\p{L}\p{N}]+/gu) || [];
  const perLine = (s, f) => nl(s).split("\n").map(f).join("\n");
  TT.cases = {
    upper: (s) => s.toUpperCase(),
    lower: (s) => s.toLowerCase(),
    title: (s) => {                                                            // Every Word Capitalised (the hyphen starts a word, the apostrophe does not)
      let out = "", up = true;
      for (const ch of s.toLowerCase()) {
        if (/\p{L}/u.test(ch)) { out += up ? ch.toUpperCase() : ch; up = false; }
        else { out += ch; if (/\p{N}/u.test(ch)) up = false; else if (/[\s\-–—/([{"“«¿¡]/.test(ch)) up = true; }
      }
      return out;
    },
    sentence: (s) => {                                                         // First letter of each sentence and each line
      const a = Array.from(s.toLowerCase());
      let up = true;
      for (let i = 0; i < a.length; i++) {
        const ch = a[i];
        if (/\p{L}/u.test(ch)) { if (up) a[i] = ch.toUpperCase(); up = false; }
        else if (ch === "\n" || ch === "\r") up = true;
        else if (/\p{N}/u.test(ch)) up = false;
        else if (/[.!?…。！？]/.test(ch)) { const nx = a[i + 1]; if (nx === undefined || /[\s"'”’»)\]]/.test(nx)) up = true; }
      }
      return a.join("");
    },
    camel: (s) => perLine(s, (l) => parts(l).map((w, i) => (i ? cap(w) : w.toLowerCase())).join("")),
    pascal: (s) => perLine(s, (l) => parts(l).map(cap).join("")),
    snake: (s) => perLine(s, (l) => parts(l).map((w) => w.toLowerCase()).join("_")),
    kebab: (s) => perLine(s, (l) => parts(l).map((w) => w.toLowerCase()).join("-")),
    constant: (s) => perLine(s, (l) => parts(l).map((w) => w.toUpperCase()).join("_")),
  };
  TT.CASES = [["upper", "UPPERCASE", 1], ["lower", "lowercase", 1], ["title", "Title Case", 1], ["sentence", "Sentence case", 1], ["camel", "camelCase", 0], ["pascal", "PascalCase", 0], ["snake", "snake_case", 0], ["kebab", "kebab-case", 0], ["constant", "CONSTANT_CASE", 0]];     // [kind, name, shown in the person's language]

  /* ================================================================ clean up */
  /** o: invisible, quotes, hyphens, join, oneLine, spaces, trim, blank ("one" | "none" | ""). */
  TT.clean = (text, o) => {
    let s = nl(text);
    if (o.invisible) s = s.replace(/[\u200B\uFEFF\u00AD\u2060]/g, "");
    if (o.quotes) s = s.replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'").replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"');
    if (o.hyphens) s = s.replace(/(\p{L})-[ \t]*\n[ \t]*(\p{Ll})/gu, "$1$2");
    if (o.join) s = s.replace(/^[ \t\u00A0]+$/gm, "").replace(/([^\n])[ \t]*\n(?=[ \t]*[^\n \t])/g, "$1 ");
    if (o.oneLine) s = s.replace(/\s+/g, " ");
    if (o.spaces) s = s.replace(/[ \t\u00A0\u2000-\u200A\u202F\u205F\u3000]+/g, " ");
    if (o.trim) s = s.replace(/^[ \t]+|[ \t]+$/gm, "");
    if (o.blank === "one") s = s.replace(/\n{3,}/g, "\n\n");
    else if (o.blank === "none") s = s.replace(/\n{2,}/g, "\n");
    return o.trim ? s.replace(/^\s+|\s+$/g, "") : s;
  };

  /* ================================================================ the window */
  if (typeof document === "undefined") return;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const el = (html) => { const d = document.createElement("div"); d.innerHTML = html.trim(); return d.firstElementChild; };
  const lang = () => (window.I18N && I18N.lang) || document.documentElement.lang || "en";
  const num = (n) => Number(n).toLocaleString(lang());
  const dur = (sec, words) => (!words ? "0" : sec < 60 ? `${Math.max(1, sec)} ${t("sec")}` : `${Math.floor(sec / 60)} ${t("min")}${sec % 60 ? ` ${sec % 60} ${t("sec")}` : ""}`);

  TT.open = async (fromDocument) => {
    if (document.getElementById("textToolsDlg")) return;
    let initial = "", docName = "";
    if (fromDocument && typeof S !== "undefined" && S.doc) {
      docName = S.doc.name;
      try { if (window.closeEditor) await closeEditor(true); initial = String(await call("toText")).replace(/\n\f\n/g, "\n\n"); } catch (e) { initial = ""; }    // a blank line between pages
    }
    const O = [["invisible", "Remove invisible characters (zero-width spaces, soft hyphens)", true], ["quotes", "Straighten curly quotes and apostrophes", false],
      ["hyphens", "Join words split by a hyphen at the end of a line", false], ["join", "Join the lines of a paragraph (text copied from a PDF)", false],
      ["oneLine", "Put everything on one line", false], ["spaces", "Replace several spaces and tabs by one space", true], ["trim", "Remove spaces at the start and end of lines", true]];
    const d = el(`<div id="textToolsDlg" class="dlg tool-dlg tt-dlg" role="dialog" aria-modal="true" aria-labelledby="ttTitle"><div class="box">
      <div class="dlg-head"><h2 id="ttTitle">${esc(t("Text tools"))}</h2><button class="icon close" title="${esc(t("Close (Esc)"))}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
      <p class="small muted tt-note">${esc(t("Type or paste a text. It stays on this device."))}${docName ? " " + esc(t("The text of the open PDF is shown.")) : ""}</p>
      <textarea class="tt-text" rows="8" spellcheck="false" aria-label="${esc(t("Text"))}"></textarea>
      <p class="tt-line small" aria-live="polite"></p>
      <div class="tt-tabs" role="tablist">
        <button role="tab" data-tab="count" aria-selected="true">${esc(t("Count"))}</button>
        <button role="tab" data-tab="case" aria-selected="false">${esc(t("Change case"))}</button>
        <button role="tab" data-tab="clean" aria-selected="false">${esc(t("Clean up"))}</button>
      </div>
      <div class="tt-panel" data-panel="count">
        <dl class="tt-stats"></dl>
        <label class="field tt-goal">${esc(t("Word goal"))} <input type="number" min="0" step="10" inputmode="numeric" class="tt-goalin" placeholder="0"></label>
        <div class="tt-bar" hidden><div></div></div><p class="small muted tt-goaltxt" hidden></p>
        <label class="field">${esc(t("How many times does a word or phrase appear?"))} <input type="text" class="tt-find" autocomplete="off"></label>
        <p class="small tt-found" hidden></p>
        <h3>${esc(t("Most used words (4 letters or more)"))}</h3><p class="tt-top small" data-noi18n></p>
        <h3>${esc(t("Length limits"))}</h3><ul class="tt-limits"></ul>
      </div>
      <div class="tt-panel" data-panel="case" hidden>
        <div class="tt-cases">${TT.CASES.map(([k, label, tr]) => `<button data-case="${k}"${tr ? "" : " data-noi18n"}>${esc(label)}</button>`).join("")}</div>
        <p class="small muted">${esc(t("Programming cases (camelCase, snake_case…) work line by line."))}</p>
      </div>
      <div class="tt-panel" data-panel="clean" hidden>
        ${O.map(([k, label, on]) => `<label class="check"><input type="checkbox" name="${k}"${on ? " checked" : ""}> <span>${esc(t(label))}</span></label>`).join("")}
        <label class="field">${esc(t("Empty lines"))} <select name="blank"><option value="one">${esc(t("Keep one between paragraphs"))}</option><option value="none">${esc(t("Remove them all"))}</option><option value="">${esc(t("Leave them as they are"))}</option></select></label>
        <p><button class="primary tt-clean">${esc(t("Clean up the text"))}</button></p>
      </div>
      <div class="actions"><button class="tt-undo" disabled>${esc(t("Undo"))}</button><button class="tt-clear">${esc(t("Clear"))}</button><button class="tt-save">${esc(t("Save as .txt"))}</button><button class="primary tt-copy">${esc(t("Copy the text"))}</button></div>
    </div></div>`);
    document.body.appendChild(d);
    const q = (s) => d.querySelector(s);
    const ta = q(".tt-text");
    ta.value = initial;
    const hist = [];
    const set = (v) => { if (v === ta.value) return; hist.push(ta.value); if (hist.length > 30) hist.shift(); ta.value = v; q(".tt-undo").disabled = false; draw(); };

    /* the numbers */
    const goalIn = q(".tt-goalin"), findIn = q(".tt-find");
    function draw() {
      const text = ta.value, st = TT.stats(text, lang());
      q(".tt-line").textContent = `${t("Words")}: ${num(st.words)} · ${t("Characters")}: ${num(st.chars)}`;
      const rows = [["Words", num(st.words)], ["Characters", num(st.chars)], ["Characters without spaces", num(st.charsNoSpaces)], ["Sentences", num(st.sentences)], ["Paragraphs", num(st.paragraphs)],
        ["Reading time", dur(st.readSeconds, st.words)], ["Speaking time", dur(st.speakSeconds, st.words)]];
      q(".tt-stats").innerHTML = rows.map(([k, v]) => `<div><dt>${esc(t(k))}</dt><dd>${esc(v)}</dd></div>`).join("");
      const goal = Math.max(0, Math.floor(+goalIn.value || 0)), bar = q(".tt-bar"), gt = q(".tt-goaltxt");
      bar.hidden = gt.hidden = !goal;
      if (goal) {
        bar.firstElementChild.style.width = Math.min(100, Math.round((st.words / goal) * 100)) + "%";
        gt.textContent = st.words >= goal ? t("Words over the goal: {n}").replace("{n}", num(st.words - goal)) : t("Words to go: {n}").replace("{n}", num(goal - st.words));
      }
      const f = q(".tt-found"), what = findIn.value.trim();
      f.hidden = !what;
      if (what) f.textContent = t("Found: {n}").replace("{n}", num(TT.occurrences(text, what)));
      const top = TT.topWords(text, lang());
      q(".tt-top").textContent = top.length ? top.map(([w, c]) => `${w} ×${c}`).join("  ·  ") : "—";
      q(".tt-limits").innerHTML = TT.LIMITS.map(([k, max]) => {
        const left = max - st.chars;
        return `<li class="${left < 0 ? "over" : ""}"><span>${esc(t(k))} (${num(max)})</span><b>${left < 0 ? esc(t("Characters over: {n}").replace("{n}", num(-left))) : esc(t("Characters left: {n}").replace("{n}", num(left)))}</b></li>`;
      }).join("");
    }
    let timer = 0;                                                  // a long text is counted once the typing pauses
    const later = () => { clearTimeout(timer); timer = setTimeout(draw, ta.value.length > 20000 ? 250 : 0); };
    ta.addEventListener("input", later); goalIn.addEventListener("input", draw); findIn.addEventListener("input", draw);

    /* tabs */
    const show = (k) => { for (const b of d.querySelectorAll(".tt-tabs button")) b.setAttribute("aria-selected", String(b.dataset.tab === k)); for (const p of d.querySelectorAll(".tt-panel")) p.hidden = p.dataset.panel !== k; };
    for (const b of d.querySelectorAll(".tt-tabs button")) b.onclick = () => show(b.dataset.tab);
    for (const b of d.querySelectorAll("[data-case]")) b.onclick = () => set(TT.cases[b.dataset.case](ta.value));
    q(".tt-clean").onclick = () => {
      const o = { blank: q('[name="blank"]').value };
      for (const [k] of O) o[k] = q(`[name="${k}"]`).checked;
      set(TT.clean(ta.value, o));
    };
    q(".tt-undo").onclick = () => { if (hist.length) { ta.value = hist.pop(); draw(); } q(".tt-undo").disabled = !hist.length; };
    q(".tt-clear").onclick = () => { set(""); ta.focus(); };
    q(".tt-copy").onclick = async () => {
      let ok = false;
      try { await navigator.clipboard.writeText(ta.value); ok = true; } catch (e) { try { ta.select(); ok = document.execCommand("copy"); ta.setSelectionRange(0, 0); } catch (x) { ok = false; } }
      if (window.toast) toast(ok ? t("Text copied.") : t("The browser did not allow copying. Select the text and copy it."), !ok);
    };
    q(".tt-save").onclick = () => TOOLS.saveOut(new TextEncoder().encode(ta.value), `${docName ? TOOLS.base(docName) : t("text")}.txt`);

    /* closing */
    let onKey;
    const done = () => { clearTimeout(timer); document.removeEventListener("keydown", onKey, true); d.remove(); };
    onKey = (e) => { if (e.key === "Escape" && d.isConnected) { e.preventDefault(); done(); } };
    document.addEventListener("keydown", onKey, true);
    q(".close").onclick = done;
    d.addEventListener("pointerdown", (e) => { if (e.target === d) done(); });
    draw();
    setTimeout(() => ta.focus(), 30);
  };

  /* the start screen: a link next to "Create a PDF from pictures" */
  function startScreen() {
    const p = document.querySelector("#empty .from-images");
    if (!p || document.getElementById("btnTextTools")) return;
    p.insertAdjacentHTML("beforeend", ` · <button id="btnTextTools" class="link">${esc(t("Text tools"))}</button>`);
    document.getElementById("btnTextTools").onclick = () => TT.open(false);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startScreen); else startScreen();
})();
