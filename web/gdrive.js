/* Quicktou.ch - Google Drive: open a PDF (or a Word / LibreOffice file) from Drive, and save it back there
 *  (uses the globals of app.js and tools.js).
 *  Only when the site is set up for it (site.json "google": the OAuth client, the API key and the project
 *  number, written to /app/google.json by the build). The person signs in with Google in a pop-up; the access
 *  (scope drive.file: only the files they pick or that this site makes) stays in this tab's memory. The file
 *  travels between this browser and Google directly: Quicktou.ch's server never sees it. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const SCOPE = "https://www.googleapis.com/auth/drive.file";
  const TYPES = ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.oasis.opendocument.text"];
  const GD = (window.GDRIVE = { cfg: null, token: null, expires: 0 });
  const DRIVE_ICON = I('<path d="M8.5 4h7l5.5 9.5-3.5 6h-11L3 13.5z" /><path d="M8.5 4 12 10l-5.5 9.5M15.5 4 12 10h9M3 13.5h12"/>');

  const load = (src) => new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) return res();
    const s = document.createElement("script"); s.src = src; s.async = true; s.onload = res; s.onerror = () => rej(new Error(t("Google Drive could not be reached. Check the connection and try again.")));
    document.head.appendChild(s);
  });
  /** Google's two libraries, loaded only when Drive is used. */
  async function libs() {
    if (!window.google || !google.accounts) await load("https://accounts.google.com/gsi/client");
    if (!window.gapi) await load("https://apis.google.com/js/api.js");
    if (!window.google.picker) await new Promise((res, rej) => gapi.load("picker", { callback: res, onerror: () => rej(new Error(t("Google Drive could not be reached. Check the connection and try again."))) }));
  }
  /** An access token for drive.file: a Google pop-up the first time (needs the click that started it). */
  async function token() {
    if (GD.token && Date.now() < GD.expires - 60000) return GD.token;
    await libs();
    return new Promise((res, rej) => {
      const c = google.accounts.oauth2.initTokenClient({
        client_id: GD.cfg.clientId, scope: SCOPE,
        callback: (r) => { if (r && r.access_token) { GD.token = r.access_token; GD.expires = Date.now() + (+r.expires_in || 3600) * 1000; res(GD.token); } else rej(new Error(t("Google did not give access to Drive."))); },
        error_callback: (e) => rej(new Error(e && e.type === "popup_closed" ? t("The Google window was closed.") : t("Google did not give access to Drive."))),
      });
      c.requestAccessToken({ prompt: GD.token ? "" : undefined });
    });
  }
  async function drive(path, o = {}) {
    const tok = await token();
    const r = await fetch("https://www.googleapis.com" + path, { method: o.method || "GET", headers: { Authorization: "Bearer " + tok, ...(o.type ? { "Content-Type": o.type } : {}) }, body: o.body, credentials: "omit", referrerPolicy: "no-referrer" });
    if (r.status === 401) { GD.token = null; throw new Error(t("Google asks you to sign in again: try once more.")); }
    if (!r.ok) { let m = ""; try { m = (await r.json()).error.message; } catch (e) {} throw new Error(t("Google Drive refused: {e}").replace("{e}", m || r.status)); }
    return o.raw ? new Uint8Array(await r.arrayBuffer()) : r.json();
  }
  /** Google's file picker: -> the chosen item (a file, or a folder with folders: true), or null. */
  async function pick(folders) {
    const tok = await token();
    return new Promise((res) => {
      const P = google.picker;
      const view = folders
        ? new P.DocsView(P.ViewId.FOLDERS).setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes("application/vnd.google-apps.folder")
        : new P.DocsView(P.ViewId.DOCS).setMimeTypes(TYPES.join(",")).setIncludeFolders(true);
      const picker = new P.PickerBuilder().addView(view).setOAuthToken(tok).setDeveloperKey(GD.cfg.apiKey).setAppId(GD.cfg.appId)
        .setTitle(folders ? t("Choose the folder") : t("Open from Google Drive")).setLocale((window.I18N && I18N.lang) || "en").setOrigin(location.origin)
        .setCallback((d) => { if (d.action === P.Action.PICKED) res(d.docs[0]); else if (d.action === P.Action.CANCEL) res(null); }).build();
      picker.setVisible(true);
    });
  }

  GD.open = async () => {
    try {
      const f = await pick(false);
      if (!f) return;
      const bytes = await busy(() => drive(`/drive/v3/files/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`, { raw: true }));
      if (!bytes) return;
      const file = new File([bytes], f.name, { type: f.mimeType || "application/pdf" });
      await openFile(file);
      if (S.doc && S.doc.name === f.name) { S.driveFile = { id: f.id, name: f.name, mimeType: f.mimeType }; note(); }
      window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "drive" });
    } catch (e) { toast(e.message, true, 7000); }
  };
  /** Into the Drive file it came from, or a new file in a folder chosen in Drive. */
  GD.save = async (asNew) => {
    if (!S.doc) return false;
    try {
      if (window.ACTIVE) await ACTIVE.remove(false);
      await closeEditor(true);
      const bytes = await call("export");
      const df = S.driveFile;
      if (df && !asNew) {
        await busy(() => drive(`/upload/drive/v3/files/${encodeURIComponent(df.id)}?uploadType=media&supportsAllDrives=true`, { method: "PATCH", type: "application/pdf", body: bytes }));
        toast(t("Saved in Google Drive: {name}").replace("{name}", df.name));
      } else {
        const folder = await pick(true);
        if (folder === null) return true;
        const name = df ? df.name : S.doc.name;
        const meta = { name: /\.pdf$/i.test(name) ? name : name + ".pdf", mimeType: "application/pdf", parents: folder && folder.id ? [folder.id] : undefined };
        const bound = "qtb" + Math.random().toString(36).slice(2);
        const head = new TextEncoder().encode(`--${bound}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${bound}\r\nContent-Type: application/pdf\r\n\r\n`);
        const tail = new TextEncoder().encode(`\r\n--${bound}--`);
        const body = new Uint8Array(head.length + bytes.length + tail.length); body.set(head); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
        const r = await busy(() => drive("/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType", { method: "POST", type: "multipart/related; boundary=" + bound, body }));
        if (!r) return true;
        S.driveFile = { id: r.id, name: r.name, mimeType: r.mimeType };
        toast(t("Saved in Google Drive: {name}").replace("{name}", r.name));
      }
      S.dirty = false;
      call("markSaved").catch(() => {});
      note();
      window.PDFE_STATS && PDFE_STATS.event("pdf_saved");
      return true;
    } catch (e) { toast(e.message, true, 7000); return true; }
  };
  function note() {
    const b = document.getElementById("btnDrive");
    if (b) b.classList.toggle("linked", !!(S.doc && S.driveFile));
  }

  /* ---------------------------------------------------------------- buttons (only once the site is set up for Drive) */
  function menu(btn) {
    let m = document.getElementById("driveMenu");
    if (!m) {
      m = document.createElement("div");
      m.id = "driveMenu"; m.className = "tools-menu"; m.setAttribute("role", "menu"); m.hidden = true;
      m.innerHTML = `<button role="menuitem" data-a="open">${I('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>')}<span><b>${esc(t("Open from Google Drive"))}</b><small>${esc(t("A PDF, Word or LibreOffice file"))}</small></span></button>
        <button role="menuitem" data-a="save" class="needs-doc">${I('<path d="M12 16V5m0 0-4 4m4-4 4 4M5 19h14"/>')}<span><b>${esc(t("Save to Google Drive"))}</b><small class="dm-sub"></small></span></button>
        <button role="menuitem" data-a="saveas" class="needs-doc">${I('<path d="M12 5v14M5 12h14"/>')}<span><b>${esc(t("Save as a new file in Google Drive…"))}</b><small>${esc(t("In the folder you choose"))}</small></span></button>`;
      document.body.appendChild(m);
      m.querySelectorAll("button").forEach((b) => (b.onclick = () => { m.hidden = true; const a = b.dataset.a; if (a === "open") GD.open(); else GD.save(a === "saveas"); }));
      document.addEventListener("pointerdown", (e) => { if (!m.hidden && !m.contains(e.target) && !btn.contains(e.target)) m.hidden = true; }, true);
    }
    m.querySelectorAll(".needs-doc").forEach((b) => (b.disabled = !S.doc || !!(window.DOCS && DOCS.isOpen())));
    m.querySelector(".dm-sub").textContent = S.driveFile && S.doc ? t("Into “{name}”").replace("{name}", S.driveFile.name) : t("In the folder you choose");
    const r = btn.getBoundingClientRect();
    m.hidden = false;
    Object.assign(m.style, { top: r.bottom + 6 + "px", left: Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8)) + "px" });
    m.querySelector("button:not(:disabled)").focus();
  }
  function mount() {
    const open = document.getElementById("btnDownload");
    if (!open || document.getElementById("btnDrive")) return;
    const b = document.createElement("button");
    b.id = "btnDrive"; b.title = t("Google Drive: open and save your PDFs there");
    b.innerHTML = `${DRIVE_ICON}<span>${esc(t("Drive"))}</span>`;
    open.after(b);
    b.onclick = (e) => { e.stopPropagation(); menu(b); };
    const slot = document.querySelector("#empty .start-actions");
    if (slot && !document.getElementById("btnDrive2")) {
      const s = document.createElement("button");
      s.id = "btnDrive2"; s.className = "big-btn drive-btn";
      s.innerHTML = `${DRIVE_ICON}<span>${esc(t("Open from Google Drive"))}</span>`;
      s.onclick = () => GD.open();
      slot.appendChild(s);
    }
  }
  // a file opened another way is not the Drive file any more
  const origLoad = window.loadDoc;
  if (typeof origLoad === "function") window.loadDoc = function (info, fresh) { if (fresh) S.driveFile = null; return origLoad.apply(this, arguments); };
  GD.ready = fetch("google.json", { cache: "no-store", credentials: "omit" }).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((c) => {
    if (!c || !c.clientId || !c.apiKey || !c.appId) return false;
    GD.cfg = c;
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount); else mount();
    return true;
  });
})();
