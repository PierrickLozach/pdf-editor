/* Quicktou.ch - the comments register (uses MARKS from markup.js and the globals of app.js and tools.js).
 *  Every markup is a comment: its text, who made it and when, a status (Open, Accepted, Rejected, Completed,
 *  Cancelled, as in Acrobat and Bluebeam) and replies. The panel lists them all, filters them, and exports the
 *  register to Excel (.xlsx) or CSV for RFIs and close-out paperwork. Saved in the PDF as standard annotations. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const STATUS = [["open", "Pending"], ["accepted", "Accepted"], ["rejected", "Rejected"], ["completed", "Completed"], ["cancelled", "Cancelled"]];
  const statusName = (k) => t((STATUS.find((s) => s[0] === k) || STATUS[0])[1]);
  const C = (window.COMMENTS = { open: null });
  const MK = () => window.MARKS;
  let panel = null, filter = { q: "", status: "all" }, current = null, refreshT = null;
  const date = (iso) => { if (!iso) return ""; try { return new Date(iso).toLocaleString((window.I18N && I18N.lang) || undefined, { dateStyle: "short", timeStyle: "short" }); } catch (e) { return iso; } };
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;

  function build() {
    if (panel) return panel;
    panel = document.createElement("aside");
    panel.id = "commentsPanel"; panel.hidden = true;
    panel.setAttribute("aria-label", t("Comments"));
    panel.innerHTML = `<div class="panel-head"><b class="cm-title">${esc(t("Comments"))}</b>
        <span class="cm-head-actions"><button class="cm-export" title="${esc(t("Export the comments register"))}" aria-haspopup="menu">${I('<path d="M12 4v11m0 0-4-4m4 4 4-4M5 19h14"/>')}<span>${esc(t("Export"))}</span></button>
        <button class="icon cm-close" title="${esc(t("Close (Esc)"))}">${I('<path d="M6 6l12 12M18 6 6 18"/>')}</button></span></div>
      <div class="cm-menu" role="menu" hidden><button role="menuitem" data-x="xlsx">${esc(t("Excel workbook (.xlsx)"))}</button><button role="menuitem" data-x="csv">${esc(t("CSV file (.csv)"))}</button></div>
      <div class="cm-filters"><input type="search" class="cm-q" placeholder="${esc(t("Search the comments"))}" aria-label="${esc(t("Search the comments"))}">
        <select class="cm-status" aria-label="${esc(t("Status"))}"><option value="all">${esc(t("All statuses"))}</option>${STATUS.map(([k, l]) => `<option value="${k}">${esc(t(l))}</option>`).join("")}</select></div>
      <div class="cm-me"></div>
      <ol class="cm-list" aria-live="polite"></ol>
      <p class="cm-empty muted small" hidden></p>`;
    const main = document.getElementById("main");
    main.appendChild(panel);
    panel.querySelector(".cm-close").onclick = () => C.close();
    panel.querySelector(".cm-q").oninput = (e) => { filter.q = e.target.value.trim().toLowerCase(); render(); };
    panel.querySelector(".cm-status").onchange = (e) => { filter.status = e.target.value; render(); };
    const menu = panel.querySelector(".cm-menu");
    panel.querySelector(".cm-export").onclick = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; };
    menu.querySelectorAll("button").forEach((b) => (b.onclick = () => { menu.hidden = true; C.exportRegister(b.dataset.x); }));
    document.addEventListener("pointerdown", (e) => { if (!menu.hidden && !menu.contains(e.target) && !e.target.closest(".cm-export")) menu.hidden = true; }, true);
    panel.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.target.closest("textarea, input")) { e.preventDefault(); C.close(); } });
    return panel;
  }
  C.toggle = () => (panel && !panel.hidden ? C.close() : C.show());
  C.show = () => {
    if (!S.doc) return;
    build().hidden = false;
    const f = document.getElementById("findPanel"); if (f && !f.hidden && typeof closeFind === "function") closeFind();
    document.body.classList.add("comments-open");
    render();
  };
  C.close = () => { if (panel) panel.hidden = true; document.body.classList.remove("comments-open"); };
  C.isOpen = () => !!(panel && !panel.hidden);
  /** Open the panel on one markup, with the cursor in its comment (focus) */
  C.open = (id, focus) => {
    C.show(); current = id; render();
    const li = panel.querySelector(`li[data-id="${CSS.escape(id)}"]`);
    if (li) { li.scrollIntoView({ block: "nearest" }); if (focus) { const ta = li.querySelector(".cm-text"); if (ta && !ta.disabled) ta.focus(); else { const r = li.querySelector(".cm-reply-in"); if (r) r.focus(); } } }
  };
  C.selected = (id) => { if (!C.isOpen()) return; current = id; render(); const li = id && panel.querySelector(`li[data-id="${CSS.escape(id)}"]`); if (li) li.scrollIntoView({ block: "nearest" }); };
  C.refresh = () => {
    if (!C.isOpen()) return;
    clearTimeout(refreshT);
    // never under the person's fingers: what they are typing stays as it is
    const busy = () => panel.contains(document.activeElement) && /TEXTAREA|INPUT/.test(document.activeElement.tagName) && document.activeElement.closest(".cm-list");
    const go = () => (busy() ? (refreshT = setTimeout(go, 600)) : render());
    refreshT = setTimeout(go, 60);
  };

  const visible = () => {
    const mk = MK();
    return mk.list.filter((m) => {
      if (filter.status !== "all" && (m.status || "open") !== filter.status) return false;
      if (!filter.q) return true;
      const hay = [m.text, m.author, mk.typeName(m), mk.valueOf(m), ...(m.replies || []).map((r) => r.text + " " + r.author)].join(" ").toLowerCase();
      return hay.includes(filter.q);
    }).sort((a, b) => a.page - b.page || mk.bbox(a)[1] - mk.bbox(b)[1] || String(a.created).localeCompare(String(b.created)));
  };
  function render() {
    if (!panel || panel.hidden) return;
    const mk = MK(), list = visible(), ol = panel.querySelector(".cm-list");
    panel.querySelector(".cm-title").textContent = t("Comments") + (mk.list.length ? ` (${mk.list.length})` : "");
    const me = mk.author();
    panel.querySelector(".cm-me").innerHTML = `<span class="small muted">${esc(t("Your name"))}: </span><button class="link cm-name">${esc(me || t("not set"))}</button>`;
    panel.querySelector(".cm-name").onclick = async () => {
      const v = await TOOLS.ask("authorDlg", t("Your name"), `<label class="field">${esc(t("Name"))} <input name="name" type="text" maxlength="60" value="${esc(me)}" autocomplete="name"></label>`, t("OK"));
      if (v) { mk.setAuthor(v.name); render(); }
    };
    const empty = panel.querySelector(".cm-empty");
    empty.hidden = list.length > 0;
    empty.textContent = mk.list.length ? t("No comment matches.") : t("No markups yet. Choose Mark up, then a tool, and draw on the page: each markup is a comment here.");
    ol.innerHTML = "";
    let lastPage = -1;
    list.forEach((m) => {
      if (m.page !== lastPage) { lastPage = m.page; const h = document.createElement("li"); h.className = "cm-page"; h.textContent = t("Page {n}").replace("{n}", m.page + 1); ol.appendChild(h); }
      ol.appendChild(item(m, m.id === current));
    });
  }
  function item(m, open) {
    const mk = MK(), li = document.createElement("li"), locked = mk.locked(m), val = mk.valueOf(m);
    li.className = "cm-item" + (open ? " open" : "") + " st-" + (m.status || "open");
    li.dataset.id = m.id;
    const reps = m.replies || [];
    li.innerHTML = `<button class="cm-row" aria-expanded="${open}"><span class="cm-dot"></span>
        <span class="cm-main"><span class="cm-line1"><b>${esc(mk.typeName(m))}</b>${val ? ` <span class="cm-val">${esc(val)}</span>` : ""}<span class="cm-status-pill">${esc(statusName(m.status))}</span></span>
        <span class="cm-line2">${esc(m.author || t("Unknown author"))} · ${esc(date(m.modified || m.created))}${reps.length ? ` · ${reps.length === 1 ? esc(t("1 reply")) : esc(t("{n} replies").replace("{n}", reps.length))}` : ""}</span>
        ${!open && m.text ? `<span class="cm-snip">${esc(m.text.slice(0, 140))}</span>` : ""}</span></button>`;
    li.querySelector(".cm-dot").style.background = m.color || "#e5322d";
    li.querySelector(".cm-row").onclick = () => { current = open ? null : m.id; mk.reveal(m.id); render(); };
    if (!open) return li;
    const body = document.createElement("div");
    body.className = "cm-body";
    body.innerHTML = `<textarea class="cm-text" rows="3" dir="auto" placeholder="${esc(t("Add a comment"))}" aria-label="${esc(t("Comment"))}" ${locked ? "disabled" : ""}></textarea>
      <label class="cm-st">${esc(t("Status"))} <select>${STATUS.map(([k, l]) => `<option value="${k}" ${k === (m.status || "open") ? "selected" : ""}>${esc(t(l))}</option>`).join("")}</select></label>
      <ol class="cm-replies">${reps.map((r) => `<li><span class="small"><b>${esc(r.author || t("Unknown author"))}</b> · ${esc(date(r.date))}</span><p dir="auto">${esc(r.text)}</p></li>`).join("")}</ol>
      <div class="cm-reply"><textarea class="cm-reply-in" rows="2" dir="auto" placeholder="${esc(t("Reply"))}" aria-label="${esc(t("Reply"))}"></textarea><button class="cm-send primary">${esc(t("Reply"))}</button></div>
      <div class="cm-actions"><button class="link cm-goto">${esc(t("Show on the page"))}</button>${locked ? "" : `<button class="link danger cm-delete">${esc(t("Delete"))}</button>`}</div>`;
    li.appendChild(body);
    const ta = body.querySelector(".cm-text");
    ta.value = m.text || "";
    const save = () => {
      const cur = mk.get(m.id); if (!cur || (cur.text || "") === ta.value) return;
      const snap = mk.begin(); cur.text = ta.value; cur.modified = new Date().toISOString(); mk.commit(snap);
    };
    ta.addEventListener("change", save); ta.addEventListener("blur", save);
    ta.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); ta.blur(); } });
    body.querySelector(".cm-st select").onchange = async (e) => {
      const cur = mk.get(m.id); if (!cur) return;
      if (!mk.author()) await mk.askAuthor();
      const snap = mk.begin(); cur.status = e.target.value; cur.statusBy = mk.author(); cur.statusDate = new Date().toISOString(); cur.modified = cur.statusDate; mk.commit(snap); render();
    };
    const rin = body.querySelector(".cm-reply-in");
    const send = async () => {
      const text = rin.value.trim(); if (!text) return;
      if (!mk.author()) await mk.askAuthor();
      const cur = mk.get(m.id); if (!cur) return;
      const snap = mk.begin();
      cur.replies = [...(cur.replies || []), { id: "qr" + Math.random().toString(36).slice(2, 10), author: mk.author(), date: new Date().toISOString(), text }];
      cur.modified = new Date().toISOString();
      mk.commit(snap);
      rin.value = "";
      render();
      const again = panel.querySelector(`li[data-id="${CSS.escape(m.id)}"] .cm-reply-in`); if (again) again.focus();
    };
    body.querySelector(".cm-send").onclick = send;
    rin.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
    body.querySelector(".cm-goto").onclick = () => mk.reveal(m.id);
    const del = body.querySelector(".cm-delete"); if (del) del.onclick = () => { mk.remove(m.id); current = null; render(); };
    return li;
  }

  /* ---------------------------------------------------------------- the register: Excel and CSV */
  function rows() {
    const mk = MK();
    const list = [...mk.list].sort((a, b) => a.page - b.page || mk.bbox(a)[1] - mk.bbox(b)[1]);
    const head = [t("No."), t("Page"), t("Type"), t("Comment"), t("Measurement"), t("Author"), t("Created"), t("Status"), t("Status changed by"), t("Replies"), t("Last change")];
    const body = list.map((m, i) => [i + 1, m.page + 1, mk.typeName(m), m.text || "", mk.valueOf(m), m.author || "", date(m.created), statusName(m.status),
      m.statusBy ? `${m.statusBy} (${date(m.statusDate)})` : "", (m.replies || []).map((r) => `${r.author || "?"} (${date(r.date)}): ${r.text}`).join("\n"), date(m.modified || m.created)]);
    return [head, ...body];
  }
  C.rows = rows;
  const xml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  /** A small, valid Excel workbook (Office Open XML): one sheet, a bold header row, filters, wrapped text. */
  C.xlsx = (data, title) => {
    const col = (n) => { let s = ""; n++; while (n) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
    const widths = [6, 7, 14, 50, 14, 18, 17, 12, 24, 50, 17];
    const sheetRows = data.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => typeof v === "number"
      ? `<c r="${col(j)}${i + 1}" s="${i ? 2 : 1}"><v>${v}</v></c>`
      : `<c r="${col(j)}${i + 1}" t="inlineStr" s="${i ? 2 : 1}"><is><t xml:space="preserve">${xml(v)}</t></is></c>`).join("")}</row>`).join("");
    const last = `${col(data[0].length - 1)}${data.length}`;
    const files = [
      { name: "[Content_Types].xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>` },
      { name: "_rels/.rels", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>` },
      { name: "docProps/core.xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xml(title)}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().replace(/\.\d+Z$/, "Z")}</dcterms:created></cp:coreProperties>` },
      { name: "xl/workbook.xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(t("Comments").slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
      { name: "xl/_rels/workbook.xml.rels", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
      { name: "xl/styles.xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F4F7"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf fontId="1" fillId="2" applyFont="1" applyFill="1"/><xf applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs></styleSheet>` },
      { name: "xl/worksheets/sheet1.xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols><sheetData>${sheetRows}</sheetData><autoFilter ref="A1:${last}"/></worksheet>` },
    ];
    return call("zip", files);
  };
  C.csv = (data) => "\ufeff" + data.map((r) => r.map((v) => { const s = String(v); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(",")).join("\r\n") + "\r\n";
  C.exportRegister = async (kind) => {
    const mk = MK();
    if (!mk.list.length) return toast(t("There are no comments to export yet"), true);
    const base = (window.TOOLS ? TOOLS.base() : "document") + " - " + t("comments");
    if (kind === "csv") await TOOLS.saveOut(new TextEncoder().encode(C.csv(rows())), base + ".csv");
    else await TOOLS.saveOut(await C.xlsx(rows(), S.doc.name), base + ".xlsx");
    window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "comments" });
  };
})();
