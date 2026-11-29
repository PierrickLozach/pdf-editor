/* Quicktou.ch - Compare revisions (uses the globals of app.js, tools.js and MARKS from markup.js).
 *  Pick the other revision of the open PDF: both are drawn on top of each other (red: only in the old
 *  revision, removed; green: only in the new one, added; grey: unchanged), side by side, or one at a time.
 *  The changes are listed page by page with the words that changed, and "Draft review comments" turns them
 *  into clouds with a drafted comment each, for the reviewer to check, edit and keep. Drafted on this device
 *  from the differences found (no outside service): nothing leaves the computer. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const CP = (window.COMPARE = { on: false });
  let st = null;       // {name, otherIsOld, other: {pages}, mode, zoom, changes: [{page, regions}], text, view, observer}

  async function pickFile() {
    return new Promise((res) => {
      const i = document.createElement("input");
      i.type = "file"; i.accept = "application/pdf,.pdf"; i.hidden = true;
      document.body.appendChild(i);                 // in the page: Firefox does not open a picker for a detached input
      document.querySelectorAll("input.cmp-pick").forEach((x) => x !== i && x.remove());
      i.className = "cmp-pick";
      // no "cancel" handling: some browsers send it before the file arrives; a cancelled choice simply ends here
      i.onchange = () => { res(i.files[0] || null); i.remove(); };
      i.click();
    });
  }
  CP.start = async (file) => {
    if (!S.doc) return;
    await closeEditor(true);
    const v = await TOOLS.ask("cmpDlg", t("Compare revisions"), `<p class="small">${esc(t("Choose the other revision of “{name}”. Both are shown on top of each other: red is what was removed, green what is new."))}`.replace("{name}", esc(S.doc.name)) + `</p>
      <label class="opt"><input type="radio" name="role" value="old" checked> <span>${esc(t("The file I choose is the older revision (Rev A); the open PDF is the newer one (Rev B)"))}</span></label>
      <label class="opt"><input type="radio" name="role" value="new"> <span>${esc(t("The file I choose is the newer revision (Rev B); the open PDF is the older one (Rev A)"))}</span></label>`, t("Choose the other revision…"));
    if (!v) return;
    const f = file || (await pickFile());
    if (!f) return;
    let res, bytes = new Uint8Array(await f.arrayBuffer()), pw;
    for (;;) {
      try { res = await busy(() => call("compareOpen", bytes.slice(), pw)); break; }
      catch (e) {
        if (e.message === "PASSWORD_REQUIRED" || e.message === "WRONG_PASSWORD") {
          pw = await modal({ title: t("Password-protected PDF"), text: e.message === "WRONG_PASSWORD" ? t("Wrong password, try again:") : t("“{name}” needs a password to open:").replace("{name}", f.name), input: true, ok: t("Open") });
          if (!pw) return; continue;
        }
        return toast(e.message, true);
      }
    }
    if (!res) return;
    st = { name: f.name, otherIsOld: v.role === "old", other: res, mode: "overlay", zoom: 1, changes: null, text: null, boxes: true };
    CP.on = true;
    window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "compare" });
    build();
    analyse();
  };
  const revName = (old) => (old ? t("Rev A (older)") : t("Rev B (newer)"));
  const names = () => ({ old: st.otherIsOld ? st.name : S.doc.name, nw: st.otherIsOld ? S.doc.name : st.name });

  function build() {
    const old = document.getElementById("cmpView"); if (old) old.remove();
    const v = document.createElement("section");
    v.id = "cmpView";
    v.setAttribute("aria-label", t("Compare revisions"));
    const n = names();
    v.innerHTML = `<div class="cmp-bar">
        <b>${esc(t("Compare revisions"))}</b>
        <span class="cmp-seg" role="radiogroup" aria-label="${esc(t("View"))}">
          <button data-m="overlay" class="on">${esc(t("Overlay"))}</button><button data-m="side">${esc(t("Side by side"))}</button>
          <button data-m="old" title="${esc(n.old)}">${esc(t("Rev A"))}</button><button data-m="new" title="${esc(n.nw)}">${esc(t("Rev B"))}</button></span>
        <span class="cmp-legend"><i class="lg-del"></i>${esc(t("Removed (only in Rev A)"))} <i class="lg-add"></i>${esc(t("New (only in Rev B)"))} <i class="lg-same"></i>${esc(t("Unchanged"))}</span>
        <span class="cmp-zoom"><button class="icon cmp-zo" title="${esc(t("Zoom out"))}">${I('<path d="M6 12h12"/>')}</button><button class="icon cmp-zi" title="${esc(t("Zoom in"))}">${I('<path d="M6 12h12M12 6v12"/>')}</button></span>
        <button class="primary cmp-draft" disabled>${I('<path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4z"/><path d="M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>')}<span>${esc(t("Draft review comments"))}</span></button>
        <button class="icon cmp-close" title="${esc(t("Close the comparison (Esc)"))}">${I('<path d="M6 6l12 12M18 6 6 18"/>')}</button>
      </div>
      <div class="cmp-wrap"><div class="cmp-pages" tabindex="-1"></div>
        <aside class="cmp-list" aria-live="polite"><div class="cmp-files small"><div><i class="lg-del"></i> <b>${esc(t("Rev A"))}</b> ${esc(n.old)}</div><div><i class="lg-add"></i> <b>${esc(t("Rev B"))}</b> ${esc(n.nw)}</div></div>
          <p class="cmp-status small muted">${esc(t("Looking for the changes…"))}</p><ol></ol></aside></div>`;
    document.getElementById("main").appendChild(v);
    document.body.classList.add("comparing");
    v.querySelectorAll(".cmp-seg button").forEach((b) => (b.onclick = () => setMode(b.dataset.m)));
    v.querySelector(".cmp-close").onclick = () => CP.close();
    v.querySelector(".cmp-zi").onclick = () => zoom(1.25);
    v.querySelector(".cmp-zo").onclick = () => zoom(0.8);
    v.querySelector(".cmp-draft").onclick = () => draft();
    v.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.target.closest("textarea, input")) { e.preventDefault(); CP.close(); } });
    st.view = v;
    fit();
    layout();
    v.querySelector(".cmp-pages").focus();
  }
  CP.close = () => {
    if (!st) return;
    if (st.observer) st.observer.disconnect();
    if (st.view) st.view.remove();
    st = null; CP.on = false;
    document.body.classList.remove("comparing");
    call("compareClose").catch(() => {});
  };
  const pageCount = () => Math.max(S.doc.pages.length, st.other.pages.length);
  const sizeOf = (i) => { const a = S.doc.pages[i], b = st.other.pages[i]; return { w: Math.max(a ? a.w : 0, b ? b.w : 0), h: Math.max(a ? a.h : 0, b ? b.h : 0) }; };
  function fit() {
    const box = st.view.querySelector(".cmp-pages"), avail = box.clientWidth - 40;
    const w = Math.max(...Array.from({ length: pageCount() }, (_, i) => sizeOf(i).w));
    st.zoom = Math.max(0.2, Math.min(2, (st.mode === "side" ? avail / 2 - 12 : avail) / w));
  }
  function zoom(k) { st.zoom = Math.max(0.2, Math.min(4, st.zoom * k)); layout(); }
  function setMode(m) {
    st.mode = m;
    st.view.querySelectorAll(".cmp-seg button").forEach((b) => b.classList.toggle("on", b.dataset.m === m));
    fit(); layout();
  }
  /** What each column shows: the engine's view names ("overlay", "this" = the open PDF, "other" = the chosen file). */
  const cols = () => {
    const oldV = st.otherIsOld ? "other" : "this", newV = st.otherIsOld ? "this" : "other";
    if (st.mode === "side") return [[oldV, t("Rev A")], [newV, t("Rev B")]];
    if (st.mode === "old") return [[oldV, t("Rev A")]];
    if (st.mode === "new") return [[newV, t("Rev B")]];
    return [["overlay", ""]];
  };
  function layout() {
    const box = st.view.querySelector(".cmp-pages");
    const keep = box.scrollTop / Math.max(1, box.scrollHeight);
    box.innerHTML = "";
    if (st.observer) st.observer.disconnect();
    st.observer = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) draw(e.target); }, { root: box, rootMargin: "600px 0px" });
    const c = cols();
    for (let i = 0; i < pageCount(); i++) {
      const sz = sizeOf(i), row = document.createElement("div");
      row.className = "cmp-row"; row.dataset.i = i;
      row.innerHTML = c.map(([view, label]) => `<figure class="cmp-page" data-view="${view}">
        <canvas></canvas><div class="cmp-boxes"></div>${label ? `<figcaption>${esc(label)} · ${i + 1}</figcaption>` : `<figcaption>${esc(t("Page {n}").replace("{n}", i + 1))}</figcaption>`}</figure>`).join("");
      row.querySelectorAll(".cmp-page").forEach((f) => { f.style.width = sz.w * st.zoom + "px"; f.style.height = sz.h * st.zoom + "px"; });
      box.appendChild(row);
      st.observer.observe(row);
    }
    box.scrollTop = keep * box.scrollHeight;
    drawBoxes();
  }
  function draw(row) {
    const i = +row.dataset.i, scale = Math.min(4, st.zoom * (window.devicePixelRatio || 1));
    for (const fig of row.querySelectorAll(".cmp-page")) {
      const key = fig.dataset.view + "@" + scale;
      if (fig.dataset.k === key) continue;
      fig.dataset.k = key;
      call("compareRender", i, scale, fig.dataset.view, st.otherIsOld).then((r) => {
        if (!st || fig.dataset.k !== key) return;
        const cv = fig.querySelector("canvas");
        if (!r.w) { fig.classList.add("cmp-none"); fig.setAttribute("data-none", t("No such page in this revision")); return; }
        cv.width = r.w; cv.height = r.h;
        cv.getContext("2d").putImageData(new ImageData(r.pixels, r.w, r.h), 0, 0);
      }).catch((e) => console.warn(e));
    }
  }
  function drawBoxes() {
    if (!st || !st.changes) return;
    for (const ch of st.changes) {
      const row = st.view.querySelector(`.cmp-row[data-i="${ch.page}"]`);
      if (!row) continue;
      row.querySelectorAll(".cmp-boxes").forEach((bx) => {
        bx.innerHTML = "";
        ch.regions.forEach((r, k) => {
          const e = document.createElement("span");
          e.className = "cmp-box " + (r.added > r.removed * 2 ? "add" : r.removed > r.added * 2 ? "del" : "");
          e.dataset.k = k;
          Object.assign(e.style, { left: r.bbox[0] * st.zoom + "px", top: r.bbox[1] * st.zoom + "px", width: (r.bbox[2] - r.bbox[0]) * st.zoom + "px", height: (r.bbox[3] - r.bbox[1]) * st.zoom + "px" });
          bx.appendChild(e);
        });
      });
    }
  }

  /* ---------------------------------------------------------------- finding the changes */
  const inside = (b, r, pad = 3) => b[0] < r[2] + pad && b[2] > r[0] - pad && b[1] < r[3] + pad && b[3] > r[1] - pad;
  const q = (s, n = 80) => { s = String(s).trim().replace(/\s+/g, " "); return "“" + (s.length > n ? s.slice(0, n - 1) + "…" : s) + "”"; };
  /** The words that changed in a pair of lines: removed and added runs. */
  function wordChange(c) {
    const del = [], ins = [];
    let d = [], a = [];
    const flush = () => { if (d.length || a.length) { del.push(d.join(" ")); ins.push(a.join(" ")); } d = []; a = []; };
    for (const o of c.ops) { if (o.op === "del") d.push(o.t); else if (o.op === "ins") a.push(o.t); else flush(); }
    flush();
    return del.map((x, i) => (x && ins[i] ? t("{a} changed to {b}").replace("{a}", q(x)).replace("{b}", q(ins[i])) : x ? t("Removed {a}").replace("{a}", q(x)) : t("Added {a}").replace("{a}", q(ins[i]))));
  }
  async function analyse() {
    const my = st;
    let text = null;
    try { text = await call("compareWith", "open", !my.otherIsOld); } catch (e) { text = null; }
    if (st !== my) return;
    my.text = text;
    const out = [];
    for (let i = 0; i < pageCount(); i++) {
      let r;
      try { r = await call("compareChanges", i, my.otherIsOld); } catch (e) { r = { regions: [] }; }
      if (st !== my) return;
      const tp = text && text.pages[i];
      for (const g of r.regions) {
        const parts = [];
        if (tp) {
          for (const c of tp.changed) if (inside(c.bbox, g.bbox)) parts.push(...wordChange(c));
          // a line gone and a line come at the same place: one changed into the other ("2,100.00" -> "2,450.00")
          const adds = tp.added.filter((a) => inside(a.bbox, g.bbox)), dels = (tp.removedAt || []).filter((d) => inside(d.bbox, g.bbox));
          const n = Math.min(adds.length, dels.length);
          for (let k = 0; k < n; k++) parts.push(t("{a} changed to {b}").replace("{a}", q(dels[k].text)).replace("{b}", q(adds[k].text)));
          for (const a of adds.slice(n)) parts.push(t("Added: {a}").replace("{a}", q(a.text)));
          for (const d of dels.slice(n)) parts.push(t("Removed: {a}").replace("{a}", q(d.text)));
        }
        g.texts = [...new Set(parts)];
        g.kind = g.added > g.removed * 2 ? "add" : g.removed > g.added * 2 ? "del" : "chg";
      }
      out.push({ page: i, regions: r.regions, missing: r.missing });
      my.changes = out;
      drawBoxes();
      list();
    }
    const total = out.reduce((a, c) => a + c.regions.length + (c.missing ? 1 : 0), 0);
    const s = my.view.querySelector(".cmp-status");
    s.textContent = total ? (total === 1 ? t("1 change found") : t("{n} changes found").replace("{n}", total)) : t("No change found: the two revisions look the same.");
    my.view.querySelector(".cmp-draft").disabled = !total;
  }
  const describe = (g) => g.texts.length ? g.texts.join("; ") : g.kind === "add" ? t("New lines or symbols drawn here.") : g.kind === "del" ? t("Lines or symbols removed here.") : t("The drawing changed here.");
  function list() {
    const ol = st.view.querySelector(".cmp-list ol");
    ol.innerHTML = "";
    for (const ch of st.changes) {
      if (ch.missing) { const li = document.createElement("li"); li.className = "cmp-item"; li.innerHTML = `<b>${esc(t("Page {n}").replace("{n}", ch.page + 1))}</b> ${esc(ch.missing === "this" ? (st.otherIsOld ? t("only in Rev A (removed)") : t("only in Rev B (new)")) : (st.otherIsOld ? t("only in Rev B (new)") : t("only in Rev A (removed)")))}`; ol.appendChild(li); continue; }
      ch.regions.forEach((g, k) => {
        const li = document.createElement("li");
        li.className = "cmp-item " + g.kind;
        li.innerHTML = `<button><span class="small muted">${esc(t("Page {n}").replace("{n}", ch.page + 1))}</span> ${esc(describe(g))}</button>`;
        li.querySelector("button").onclick = () => show(ch.page, k);
        ol.appendChild(li);
      });
    }
  }
  function show(page, k) {
    const row = st.view.querySelector(`.cmp-row[data-i="${page}"]`), box = st.view.querySelector(".cmp-pages");
    if (!row) return;
    const g = st.changes.find((c) => c.page === page).regions[k];
    box.scrollTo({ top: row.offsetTop + g.bbox[1] * st.zoom - box.clientHeight / 3, behavior: "smooth" });
    row.querySelectorAll(`.cmp-box[data-k="${k}"]`).forEach((b) => { b.classList.remove("flash"); void b.offsetWidth; b.classList.add("flash"); });
  }

  /* ---------------------------------------------------------------- drafted review comments */
  async function draft() {
    if (!st || !st.changes) return;
    const items = [];
    for (const ch of st.changes) for (const g of ch.regions) if (ch.page < S.doc.pages.length) items.push({ page: ch.page, bbox: g.bbox, text: describe(g), kind: g.kind });
    if (!items.length) return toast(t("No change to comment on this PDF's pages"), true);
    const d = document.createElement("div");
    d.className = "dlg tool-dlg"; d.setAttribute("role", "dialog"); d.setAttribute("aria-modal", "true");
    d.innerHTML = `<div class="box wide"><div class="dlg-head"><h2>${esc(t("Draft review comments"))}</h2></div>
      <p class="small">${esc(t("One comment per change, drafted from the differences found. Check each one: correct it, untick what needs no comment. They are added to the open PDF as clouds with the status Pending."))}</p>
      <ol class="cmp-drafts">${items.map((it, i) => `<li><label class="check"><input type="checkbox" data-i="${i}" checked> <span class="small muted">${esc(t("Page {n}").replace("{n}", it.page + 1))}</span></label><textarea data-i="${i}" rows="2" dir="auto">${esc(it.text)}</textarea></li>`).join("")}</ol>
      <div class="actions"><button class="td-cancel">${esc(t("Cancel"))}</button><button class="primary td-ok">${esc(t("Add the comments"))}</button></div></div>`;
    document.body.appendChild(d);
    const close = () => d.remove();
    d.querySelector(".td-cancel").onclick = close;
    d.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } });
    d.querySelector(".td-ok").onclick = async () => {
      const keep = items.map((it, i) => ({ ...it, text: d.querySelector(`textarea[data-i="${i}"]`).value.trim(), on: d.querySelector(`input[data-i="${i}"]`).checked })).filter((x) => x.on);
      close();
      if (!keep.length) return;
      const mk = window.MARKS;
      if (!mk.author()) await mk.askAuthor();
      const snap = mk.begin();
      for (const it of keep) {
        const pad = 4, b = it.bbox;
        mk.list.push(mk.newMarkup("cloud", it.page, [[b[0] - pad, b[1] - pad], [b[2] + pad, b[3] + pad]], {
          color: it.kind === "add" ? "#16a34a" : it.kind === "del" ? "#e5322d" : "#2563eb", width: 1.5, fill: null, opacity: 1, text: it.text, subject: "Revision change" }));
      }
      mk.commit(snap);
      const n = keep.length;
      CP.close();
      setTool("markup");
      if (window.COMMENTS) COMMENTS.show();
      toast(n === 1 ? t("1 review comment added: check it in Comments") : t("{n} review comments added: check them in Comments").replace("{n}", n), false, 6000);
    };
    setTimeout(() => d.querySelector("textarea").focus(), 30);
  }
  CP.draftsFor = () => (st && st.changes ? st.changes.flatMap((c) => c.regions.map((g) => ({ page: c.page, text: describe(g), kind: g.kind }))) : []);
  window.addEventListener("resize", () => { if (st) { fit(); layout(); } });
})();
