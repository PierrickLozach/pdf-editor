/* Quicktou.ch - Merge PDFs ("fuse"), with no account and no watermark (uses the globals of app.js and tools.js).
 *  Choose PDFs, put them in order (the open PDF can be one of them), merge: the result opens in the editor,
 *  to check and save. Everything happens in this browser: the files never leave the computer. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const size = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
  const MG = (window.MERGE = {});

  MG.open = async (files = []) => {
    const items = [];
    if (S.doc) items.push({ current: true, name: S.doc.name });
    for (const f of files) if (/\.pdf$/i.test(f.name) || f.type === "application/pdf") items.push({ file: f, name: f.name, size: f.size });
    const d = document.createElement("div");
    d.id = "mergeDlg"; d.className = "dlg tool-dlg"; d.setAttribute("role", "dialog"); d.setAttribute("aria-modal", "true"); d.setAttribute("aria-labelledby", "mergeT");
    d.innerHTML = `<div class="box wide"><div class="dlg-head"><h2 id="mergeT">${esc(t("Merge PDFs"))}</h2><button class="icon close" title="${esc(t("Close (Esc)"))}">${I('<path d="M6 6l12 12M18 6 6 18"/>')}</button></div>
      <p class="small">${esc(t("Put the PDFs in the order you want, then merge them into one. No account, no watermark: the files never leave this computer."))}</p>
      <ol class="merge-list"></ol>
      <p><button class="merge-add">${I('<path d="M12 5v14M5 12h14"/>')} ${esc(t("Add PDFs…"))}</button> <span class="small muted">${esc(t("or drop them here"))}</span></p>
      <label class="field">${esc(t("Name of the merged PDF"))} <input name="name" type="text" value="${esc(t("merged"))}.pdf" autocomplete="off"></label>
      <p class="err warnbox" role="alert" hidden></p>
      <div class="actions"><button class="td-cancel">${esc(t("Cancel"))}</button><button class="primary td-ok">${esc(t("Merge"))}</button></div></div>`;
    document.body.appendChild(d);
    const ol = d.querySelector(".merge-list"), err = d.querySelector(".err");
    const draw = () => {
      ol.innerHTML = items.map((it, i) => `<li draggable="true" data-i="${i}"><span class="mg-n">${i + 1}</span><span class="mg-name">${esc(it.name)}${it.current ? ` <span class="small muted">(${esc(t("open PDF"))})</span>` : ` <span class="small muted">${size(it.size)}</span>`}</span>
        <button class="icon mg-up" title="${esc(t("Move up"))}" ${i ? "" : "disabled"}>${I('<path d="m6 15 6-6 6 6"/>')}</button><button class="icon mg-down" title="${esc(t("Move down"))}" ${i < items.length - 1 ? "" : "disabled"}>${I('<path d="m6 9 6 6 6-6"/>')}</button>
        <button class="icon mg-del" title="${esc(t("Remove from the list"))}">${I('<path d="M6 6l12 12M18 6 6 18"/>')}</button></li>`).join("") || `<li class="muted small">${esc(t("No PDF yet"))}</li>`;
      ol.querySelectorAll("li[data-i]").forEach((li) => {
        const i = +li.dataset.i;
        li.querySelector(".mg-up").onclick = () => { [items[i - 1], items[i]] = [items[i], items[i - 1]]; draw(); };
        li.querySelector(".mg-down").onclick = () => { [items[i + 1], items[i]] = [items[i], items[i + 1]]; draw(); };
        li.querySelector(".mg-del").onclick = () => { items.splice(i, 1); draw(); };
        li.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/x-merge", String(i)); e.dataTransfer.effectAllowed = "move"; });
        li.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("text/x-merge")) e.preventDefault(); });
        li.addEventListener("drop", (e) => {
          const from = +e.dataTransfer.getData("text/x-merge"); if (isNaN(from) || from === i) return;
          e.preventDefault(); e.stopPropagation(); const [x] = items.splice(from, 1); items.splice(i, 0, x); draw();
        });
      });
      d.querySelector(".td-ok").disabled = items.length < 2;
    };
    const add = (list) => { for (const f of list) if (/\.pdf$/i.test(f.name) || f.type === "application/pdf") items.push({ file: f, name: f.name, size: f.size }); draw(); };
    const input = document.createElement("input");
    input.type = "file"; input.accept = "application/pdf,.pdf"; input.multiple = true;
    input.hidden = true; d.appendChild(input);                 // in the page: Firefox does not open a picker for a detached input
    input.onchange = () => { add([...input.files]); input.value = ""; };
    d.querySelector(".merge-add").onclick = () => input.click();
    d.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); e.stopPropagation(); } });
    d.addEventListener("drop", (e) => { if (e.dataTransfer.files.length) { e.preventDefault(); e.stopPropagation(); add([...e.dataTransfer.files]); } });
    const close = () => { d.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
    document.addEventListener("keydown", onKey, true);
    d.querySelector(".close").onclick = d.querySelector(".td-cancel").onclick = close;
    d.querySelector(".td-ok").onclick = async () => {
      if (items.length < 2) return;
      if (S.dirty && S.doc && !items.some((x) => x.current) && !(await modal({ title: t("Merge and replace the open PDF?"), text: t("Your edits to “{name}” have not been saved. They will be lost.").replace("{name}", S.doc.name), ok: t("Merge anyway") }))) return;
      let name = d.querySelector("input[name=name]").value.trim() || "merged.pdf";
      if (!/\.pdf$/i.test(name)) name += ".pdf";
      err.hidden = true;
      try {
        const entries = [];
        for (const it of items) entries.push(it.current ? { current: true } : { name: it.name, bytes: new Uint8Array(await it.file.arrayBuffer()) });
        if (S.ed) await closeEditor(true);
        const info = await busy(() => call("fuse", entries, name));
        close();
        loadDoc(info, true);
        if (window.FILES) FILES.opened(null);
        S.dirty = true;
        if (window.FILES) FILES.afterChange();
        window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "merge" });
        toast(t("{n} PDFs merged into “{name}” ({p} pages). Save it to keep it.").replace("{n}", items.length).replace("{name}", name).replace("{p}", info.pages.length), false, 6000);
      } catch (e) { err.textContent = e.message; err.hidden = false; }
    };
    draw();
    if (!files.length && items.length < 2) setTimeout(() => input.click(), 50);
  };

  function startScreen() {
    const p = document.querySelector("#empty .from-images");
    if (!p || document.getElementById("btnMergeStart")) return false;
    const b = document.createElement("button");
    b.id = "btnMergeStart"; b.className = "link"; b.textContent = t("Merge PDFs");
    p.append(" · ", b);
    b.onclick = () => MG.open();
    return true;
  }
  const tryStart = () => { if (!startScreen()) setTimeout(tryStart, 200); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", tryStart); else tryStart();
})();
