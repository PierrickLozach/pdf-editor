/* Quicktou.ch - eSign: send a link, your client signs online (uses the globals of app.js, tools.js, sign.js, collab.js).
 *  The sender marks where the signature goes and gets a link. The client opens it, reads the PDF, signs (drawn,
 *  typed or a picture). Only the signature picture and the name go back; the sender's browser places them on its own
 *  copy of the PDF it sent, with a certificate page (who, when by the server's clock, the PDF's fingerprint), so the
 *  signer cannot send back a changed document. A simple electronic signature (eIDAS, article 3(10)).
 *  End-to-end encrypted: the PDF is encrypted in the browser and the key is in the link after "#", which is never
 *  sent to a server. The site keeps the scrambled file 14 days at most (site/worker/live.js), then deletes it. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const ES = (window.ESIGN = {});
  const KEY = "pdfe.signRequests", PART = 1.5 * 1024 * 1024, MAX = 14 * PART;
  const when = (ms) => { try { return new Date(ms).toLocaleString((window.I18N && I18N.lang) || undefined, { dateStyle: "medium", timeStyle: "short" }); } catch (e) { return new Date(ms).toISOString(); } };
  const mine = () => { try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch (e) { return []; } };
  const keepMine = (l) => { try { localStorage.setItem(KEY, JSON.stringify(l.slice(0, 50))); } catch (e) {} };
  async function api(path, o = {}) {
    const r = await fetch("/api/sign" + path, { method: o.method || "GET", headers: { ...(o.owner ? { "X-Owner": o.owner } : {}), ...(o.json ? { "Content-Type": "application/json" } : {}) },
      body: o.json ? JSON.stringify(o.json) : o.body, credentials: "omit", cache: "no-store" });
    if (o.raw && r.ok) return new Uint8Array(await r.arrayBuffer());
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error((j && j.error) || t("The signature service did not answer ({n}). Try again in a moment.").replace("{n}", r.status));
    return j;
  }
  async function upload(id, kind, key, bytes, owner, onStep) {
    const parts = Math.max(1, Math.ceil(bytes.length / PART));
    for (let i = 0; i < parts; i++) {
      const sealed = await E2E.seal(key, bytes.subarray(i * PART, (i + 1) * PART));
      await api(`/${id}/${kind}/${i}`, { method: "PUT", body: sealed, owner });
      if (onStep) onStep((i + 1) / parts);
    }
    return parts;
  }
  async function download(id, kind, key, parts, onStep) {
    const chunks = [];
    for (let i = 0; i < parts; i++) { chunks.push(await E2E.open(key, await api(`/${id}/${kind}/${i}`, { raw: true }))); if (onStep) onStep((i + 1) / parts); }
    const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  /* ---------------------------------------------------------------- sender: where the signature goes */
  function placeBox() {
    return new Promise((resolve) => {
      const bar = document.createElement("div");
      bar.className = "redact-bar esign-bar";
      bar.innerHTML = `<span><b>${esc(t("Request a signature"))}</b> – ${esc(t("drag a box where your client signs (or click for a standard size)"))}</span><span class="rb-actions"><button class="rb-cancel">${esc(t("Cancel"))}</button></span>`;
      document.body.appendChild(bar);
      document.body.classList.add("esign-placing");
      const pages = document.getElementById("pages");
      const done = (v) => { bar.remove(); document.body.classList.remove("esign-placing"); pages.removeEventListener("pointerdown", down, true); document.removeEventListener("keydown", key, true); resolve(v); };
      const key = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(null); } };
      bar.querySelector(".rb-cancel").onclick = () => done(null);
      const down = (e) => {
        const el = e.target.closest(".page"); if (!el || e.button > 0) return;
        e.preventDefault(); e.stopPropagation();
        const i = +el.dataset.i, a = ptFromEvent(el, e), rb = document.createElement("div");
        rb.className = "esign-box drawing"; el.appendChild(rb);
        let b = a;
        const mv = (ev) => { b = ptFromEvent(el, ev); Object.assign(rb.style, { left: Math.min(a.x, b.x) * S.zoom + "px", top: Math.min(a.y, b.y) * S.zoom + "px", width: Math.abs(b.x - a.x) * S.zoom + "px", height: Math.abs(b.y - a.y) * S.zoom + "px" }); };
        const up = () => {
          window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up);
          rb.remove();
          const pg = S.doc.pages[i];
          let r = [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
          if (r[2] - r[0] < 20 || r[3] - r[1] < 10) r = [a.x - 90, a.y - 25, a.x + 90, a.y + 25];
          r = [Math.max(0, r[0]), Math.max(0, r[1]), Math.min(pg.w, r[2]), Math.min(pg.h, r[3])].map((v) => Math.round(v * 100) / 100);
          done({ page: i, rect: r });
        };
        window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up);
      };
      pages.addEventListener("pointerdown", down, true);
      document.addEventListener("keydown", key, true);
      toast(t("Drag a box where your client signs"), false, 5000);
    });
  }

  /* ---------------------------------------------------------------- sender: the request */
  ES.start = async () => {
    if (!S.doc) return;
    await closeEditor(true);
    const reqs = mine();
    const body = `<p class="small">${esc(t("Your client gets a link, reads the PDF and signs it online. The signed PDF, with a certificate page, comes back to you here."))}</p>
      <label class="field">${esc(t("Name of the person who signs"))} <input name="signer" type="text" maxlength="80" autocomplete="off"></label>
      <label class="field">${esc(t("Their email (optional, to write the email for you)"))} <input name="email" type="email" maxlength="120" autocomplete="off"></label>
      <label class="field">${esc(t("Message (optional)"))} <input name="message" type="text" maxlength="300" autocomplete="off"></label>
      <p class="small muted">${esc(t("End-to-end encrypted: the PDF is encrypted on this computer and the key is in the link. Our server keeps the scrambled file 14 days at most, then deletes it."))}</p>
      ${reqs.length ? `<button class="link es-list">${esc(t("Your signature requests ({n})").replace("{n}", reqs.length))}</button>` : ""}`;
    const pending = TOOLS.ask("esignDlg", t("Request a signature"), body, t("Choose where they sign"), (v) => (v.signer.trim() ? null : t("Type the name of the person who signs")));
    const lb = TOOLS.open && TOOLS.open.querySelector(".es-list");
    if (lb) lb.onclick = () => { TOOLS.open.querySelector(".td-cancel").click(); ES.list(); };
    const v = await pending;
    if (!v) return;
    const box = await placeBox();
    if (!box) return;
    const bytes = await call("export");
    if (bytes.length > MAX) return toast(t("This PDF is too large to send for signature (21 MB at most). Reduce its size first (Tools › Reduce file size)."), true, 8000);
    const prog = TOOLS.progress(t("Request a signature"));
    try {
      prog.set(t("Encrypting and sending the PDF…"), 0, 0.9);
      const k = await E2E.newKey();
      const { id, owner } = await api("/new", { method: "POST" });
      const parts = await upload(id, "doc", k.key, bytes, owner, (p) => prog.step(p));
      const info = await E2E.sealJSON(k.key, { v: 1, doc: S.doc.name, from: MARKS.author() || "", signer: v.signer.trim(), email: v.email.trim(), message: v.message.trim(),
        box, hash: await E2E.sha256(bytes), size: bytes.length, created: Date.now() });
      await api(`/${id}/meta`, { method: "PUT", json: { info, parts }, owner });
      prog.close();
      const link = `${location.origin}/app/#sign=${id}.${k.raw}`;
      keepMine([{ id, key: k.raw, owner, doc: S.doc.name, signer: v.signer.trim(), email: v.email.trim(), created: Date.now(), link }, ...mine()]);
      window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "esign" });
      sent(link, v, S.doc.name);
    } catch (e) { prog.close(); toast(e.message, true, 8000); }
  };
  function sent(link, v, doc) {
    const subject = t("Please sign: {doc}").replace("{doc}", doc);
    const mail = `mailto:${encodeURIComponent(v.email || "")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent((v.message ? v.message + "\n\n" : "") + t("Please read and sign the document here:") + "\n" + link + "\n")}`;
    const d = TOOLS.ask("esignSent", t("Signature request ready"), `<p class="small">${esc(t("Send this link to {name}. It works for 14 days. When they have signed, open Tools › Request a signature › Your signature requests to get the signed PDF.").replace("{name}", v.signer))}</p>
      <div class="es-link"><input type="text" readonly value="${esc(link)}" aria-label="${esc(t("Link"))}"><button class="es-copy">${esc(t("Copy"))}</button></div>
      <p><a class="es-mail" href="${esc(mail)}">${esc(t("Write the email"))}</a></p>`, t("OK"));
    const box = TOOLS.open;
    box.querySelector(".es-copy").onclick = async () => { try { await navigator.clipboard.writeText(link); toast(t("Link copied")); } catch (e) { box.querySelector("input").select(); } };
    return d;
  }

  /** The sender's requests: their state, the signed PDF. */
  ES.list = async () => {
    const reqs = mine();
    const rows = reqs.map((r, i) => `<li data-i="${i}"><div><b>${esc(r.doc)}</b> <span class="small muted">· ${esc(r.signer)} · ${esc(when(r.created))}</span></div>
      <div class="es-row"><span class="es-state small">${esc(t("Checking…"))}</span><span class="es-acts"></span></div></li>`).join("");
    TOOLS.ask("esignList", t("Your signature requests"), reqs.length ? `<ol class="es-reqs">${rows}</ol><p class="small muted">${esc(t("Kept in this browser. Each request is deleted from the server 14 days after it was sent."))}</p>` : `<p class="small">${esc(t("No signature request yet."))}</p>`, t("Close"));
    const dlg = TOOLS.open;
    for (const [i, r] of reqs.entries()) {
      const li = dlg.querySelector(`li[data-i="${i}"]`), stEl = li.querySelector(".es-state"), acts = li.querySelector(".es-acts");
      const btn = (label, fn, cls = "") => { const b = document.createElement("button"); b.className = "es-btn " + cls; b.textContent = label; b.onclick = fn; acts.appendChild(b); return b; };
      const forget = () => { keepMine(mine().filter((x) => x.id !== r.id)); li.remove(); };
      try {
        const s = await api(`/${r.id}`, { owner: r.owner });
        const key = await E2E.importKey(r.key);
        if (s.status === "signed") {
          const res = s.result ? await E2E.openJSON(key, s.result).catch(() => ({})) : {};
          stEl.textContent = t("Signed by {name} on {date}").replace("{name}", res.name || r.signer).replace("{date}", when(s.signedAt));
          stEl.classList.add("ok");
          btn(t("Open the signed PDF"), async () => {
            try {
              const out = await busy(async () => {
                const info = await E2E.openJSON(key, s.info);
                // the document as the sender sent it: uploaded and frozen by the sender, checked against its fingerprint
                const orig = await download(r.id, "doc", key, s.parts);
                if ((await E2E.sha256(orig)) !== info.hash) throw new Error(t("The document did not arrive complete. Open the link again."));
                if (res.v !== 2) return { legacy: await download(r.id, "signed", key, s.signedParts), info };
                const png = checkPicture(await download(r.id, "signed", key, s.signedParts));
                if (res.picture && (await E2E.sha256(png)) !== res.picture) throw new Error(t("The signature that came back is not a picture. Ask for a new signature."));
                return { orig, png, info };
              });
              if (!out) return;
              dlg.querySelector(".td-ok").click();
              if (S.doc && !(await closePdf(false))) return;
              const name = r.doc.replace(/\.pdf$/i, "") + " - " + t("signed") + ".pdf";
              if (out.legacy) {
                // a request signed before 29/11/2026: the signer's browser sent the whole PDF; it is shown with a warning
                loadDoc(await call("open", out.legacy, name), true);
                await modal({ title: t("Check this signed PDF"), text: t("This request was signed with an earlier version of Quicktou.ch, which sent back the whole PDF from the signer's browser. Compare it with your document (Tools › Compare revisions) before relying on it.") });
              } else {
                loadDoc(await call("open", out.orig, name), true);
                // the server's time of the signature, not one the signer's browser wrote
                await placeSignature({ info: out.info, hash: out.info.hash, id: r.id, name: clean(res.name || r.signer, 80), email: clean(res.email, 120), now: s.signedAt || res.signedAt, png: out.png });
              }
              if (window.FILES) FILES.opened(null);
              S.dirty = true; if (window.FILES) FILES.afterChange();
              toast(t("The signed PDF is open: save it to keep it."), false, 6000);
            } catch (e) { toast(e.message, true); }
          }, "primary");
        } else if (s.status === "declined") {
          const res = s.result ? await E2E.openJSON(key, s.result).catch(() => ({})) : {};
          stEl.textContent = t("Declined") + (res.reason ? ": " + res.reason : "");
          stEl.classList.add("bad");
        } else {
          const opened = (s.events || []).some((e) => e.e === "opened");
          stEl.textContent = (opened ? t("Opened, not signed yet") : t("Waiting for the signature")) + " · " + t("until {date}").replace("{date}", when(s.expires));
          btn(t("Copy the link"), async () => { try { await navigator.clipboard.writeText(r.link); toast(t("Link copied")); } catch (e) {} });
        }
        btn(t("Delete"), async () => { if (!(await modal({ title: t("Delete this request?"), text: t("The link stops working and the files are deleted from the server."), ok: t("Delete"), danger: true }))) return; try { await api(`/${r.id}`, { method: "DELETE", owner: r.owner }); } catch (e) {} forget(); }, "danger");
      } catch (e) {
        stEl.textContent = e.message;
        btn(t("Forget it"), forget, "danger");
      }
    }
  };

  /* ---------------------------------------------------------------- the client: reading and signing */
  let job = null;   // {id, key, info, status}
  ES.receive = async (id, raw) => {
    let key;
    try { key = await E2E.importKey(raw); } catch (e) { return toast(t("This signature link is not complete"), true); }
    const prog = TOOLS.progress(t("Document to sign"));
    try {
      prog.set(t("Opening the document…"), 0, 1);
      const s = await api(`/${id}`);
      const info = await E2E.openJSON(key, s.info);
      if (s.status === "signed") { prog.close(); return modal({ title: t("Already signed"), text: t("“{doc}” was signed on {date}. The sender has the signed PDF.").replace("{doc}", info.doc).replace("{date}", when(s.signedAt)) }); }
      if (s.status === "declined") { prog.close(); return modal({ title: t("Declined"), text: t("You declined to sign “{doc}”.").replace("{doc}", info.doc) }); }
      const bytes = await download(id, "doc", key, s.parts, (p) => prog.step(p));
      if ((await E2E.sha256(bytes)) !== info.hash) throw new Error(t("The document did not arrive complete. Open the link again."));
      prog.close();
      await engineReady;
      if (S.doc && !(await closePdf(false))) return;
      const doc = await call("open", bytes, info.doc);
      loadDoc(doc, true);
      if (window.FILES) FILES.opened(null);
      job = { id, key, info, status: s, hash: info.hash };
      document.body.classList.add("esign-mode");
      bar();
      showBox();
    } catch (e) { prog.close(); modal({ title: t("Document to sign"), text: e.message }); }
  };
  function bar() {
    let b = document.getElementById("esignBar");
    if (!b) { b = document.createElement("div"); b.id = "esignBar"; b.className = "esign-sign-bar"; document.body.appendChild(b); }
    const i = job.info;
    b.innerHTML = `<div class="es-ask">${I('<path d="M3 17c3-6 5-6 6-3s2 3 4-1 3-4 4 0"/><path d="M3 21h18"/>')}<span><b>${esc(i.from ? t("{name} asks you to sign “{doc}”").replace("{name}", i.from).replace("{doc}", i.doc) : t("You are asked to sign “{doc}”").replace("{doc}", i.doc))}</b>
      ${i.message ? `<span class="small">${esc(i.message)}</span>` : ""}<span class="small muted">${esc(t("Read it, then sign where the yellow box is."))}</span></span></div>
      <div class="es-acts"><button class="es-goto">${esc(t("Show where to sign"))}</button><button class="es-decline">${esc(t("Decline"))}</button><button class="primary es-sign">${esc(t("Sign"))}</button></div>`;
    b.querySelector(".es-goto").onclick = () => showBox(true);
    b.querySelector(".es-sign").onclick = () => sign();
    b.querySelector(".es-decline").onclick = () => decline();
  }
  function showBox(scroll = true) {
    const bx = job && job.info.box;
    if (!bx) return;
    const draw = () => {
      const el = pageEl(bx.page); if (!el) return;
      let d = el.querySelector(".esign-box.target");
      if (!d) { d = document.createElement("button"); d.className = "esign-box target"; d.textContent = t("Sign here"); d.onclick = () => sign(); el.appendChild(d); }
      Object.assign(d.style, { left: bx.rect[0] * S.zoom + "px", top: bx.rect[1] * S.zoom + "px", width: (bx.rect[2] - bx.rect[0]) * S.zoom + "px", height: (bx.rect[3] - bx.rect[1]) * S.zoom + "px" });
    };
    draw();
    if (!ES._zoomHook) { ES._zoomHook = true; document.getElementById("viewer").addEventListener("scroll", () => { if (job && !job.done) draw(); }, { passive: true }); new ResizeObserver(() => { if (job && !job.done) draw(); }).observe(document.getElementById("pages")); }
    if (scroll) { const el = pageEl(bx.page), v = document.getElementById("viewer"); if (el) v.scrollTo({ top: el.offsetTop + bx.rect[1] * S.zoom - v.clientHeight / 2, behavior: "smooth" }); }
  }
  /** Puts a signature on the open document: the picture in the box, the name and time under it, a certificate page.
   *  The sender's browser runs this on ITS OWN copy of the document it sent, with only the picture and the name the
   *  signer sent back: a signer cannot send back a different document (OWASP A08). The signer runs it too, for their
   *  own copy. */
  async function placeSignature({ info, hash, id, name, email, now, png }) {
    const bx = info.box, stamp = new Date(now).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
    applyInfo(await call("addImage", bx.page, bx.rect, png.slice(), false));   // a copy: the engine takes the bytes it gets
    const pg = S.doc.pages[bx.page];
    if (bx.rect[3] + 10 < pg.h) applyInfo(await call("addText", bx.page, bx.rect[0], bx.rect[3] + 9, `${name} · ${stamp}`, { size: 7.5, color: "#374151" }));
    const rows = [
      [t("Document"), info.doc],
      [t("Fingerprint of the document sent for signature (SHA-256)"), hash],
      [t("Requested by"), (info.from || "—") + " · " + new Date(info.created).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")],
      [t("Signed by"), name + (email ? " <" + email + ">" : "")],
      [t("Signed on (server time)"), stamp],
      [t("Signature"), t("Simple electronic signature (eIDAS, article 3(10)): signed online with the link sent by the requester. The signer typed their name, ticked “I have read this document and I agree to sign it electronically” and drew, typed or uploaded the signature shown on page {n}.").replace("{n}", bx.page + 1)],
      [t("Request"), id],
    ];
    applyInfo(await call("appendCertificate", t("Electronic signature certificate"), rows));
  }
  // what a signer sends back is checked before it is used: a PNG or JPEG picture of a sensible size, short texts
  const SIG_MAX = 1024 * 1024;
  function checkPicture(b) {
    const png = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    const jpg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    if (!(png || jpg) || b.length > SIG_MAX) throw new Error(t("The signature that came back is not a picture. Ask for a new signature."));
    return b;
  }
  const clean = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, n);

  async function sign() {
    if (!job || job.done) return;
    const sig = await SIGN.pick({ title: t("Your signature"), ok: t("Use this signature"), name: job.info.signer });
    if (!sig) return;
    const v = await TOOLS.ask("esignOk", t("Sign “{doc}”").replace("{doc}", job.info.doc), `<label class="field">${esc(t("Your full name"))} <input name="name" type="text" maxlength="80" value="${esc(job.info.signer || "")}" autocomplete="name"></label>
      <label class="field">${esc(t("Your email (optional)"))} <input name="email" type="email" maxlength="120" value="${esc(job.info.email || "")}" autocomplete="email"></label>
      <label class="check"><input type="checkbox" name="agree"> <span>${esc(t("I have read this document and I agree to sign it electronically."))}</span></label>
      <p class="small muted">${esc(t("Your signature is placed in the box, and a certificate page is added: your name, the date and time, and the document's fingerprint. The signed PDF goes back to the sender."))}</p>`,
      t("Sign and send"), (x) => (!x.name.trim() ? t("Type your full name") : !x.agree ? t("Tick the box to agree to sign electronically") : null));
    if (!v) return;
    const prog = TOOLS.progress(t("Signing"));
    try {
      prog.set(t("Signing…"), 0, 0.3);
      const now = (await api(`/${job.id}`)).now || Date.now();         // the server's clock, not this computer's
      const png = checkPicture(new Uint8Array(await sig.blob.arrayBuffer()));
      document.querySelectorAll(".esign-box.target").forEach((x) => x.remove());
      // the signer's own copy, made here; the sender makes theirs from the document they sent
      await placeSignature({ info: job.info, hash: job.hash, id: job.id, name: clean(v.name, 80), email: clean(v.email, 120), now, png });
      const bytes = await call("export");
      prog.set(t("Sending the signature…"), 0.3, 0.65);
      // only the signature picture goes back (encrypted), never a document
      const parts = await upload(job.id, "signed", job.key, png, null, (p) => prog.step(p));
      const result = await E2E.sealJSON(job.key, { v: 2, name: clean(v.name, 80), email: clean(v.email, 120), signedAt: now, hashOriginal: job.hash, picture: await E2E.sha256(png) });
      await api(`/${job.id}/done`, { method: "POST", json: { parts, result } });
      prog.close();
      job.done = true;
      S.dirty = false;
      document.body.classList.remove("esign-mode");
      const b = document.getElementById("esignBar");
      if (b) { b.innerHTML = `<div class="es-ask">${I('<path d="m5 12 5 5 9-10"/>')}<span><b>${esc(t("Signed. The signed PDF was sent to the person who asked."))}</b></span></div><div class="es-acts"><button class="primary es-copy">${esc(t("Download my copy"))}</button></div>`; b.querySelector(".es-copy").onclick = () => TOOLS.saveOut(bytes, job.info.doc.replace(/\.pdf$/i, "") + " - " + t("signed") + ".pdf"); }
      window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "esigned" });
    } catch (e) { prog.close(); toast(e.message, true, 8000); }
  }
  async function decline() {
    const v = await TOOLS.ask("esignNo", t("Decline to sign"), `<label class="field">${esc(t("Reason (optional, the sender sees it)"))} <input name="reason" type="text" maxlength="300"></label>`, t("Decline"));
    if (!v) return;
    try {
      await api(`/${job.id}/decline`, { method: "POST", json: { result: await E2E.sealJSON(job.key, { reason: v.reason.trim(), at: Date.now() }) } });
      job.done = true;
      document.querySelectorAll(".esign-box.target").forEach((x) => x.remove());
      const b = document.getElementById("esignBar"); if (b) b.innerHTML = `<div class="es-ask"><span><b>${esc(t("You declined to sign. The sender is told."))}</b></span></div>`;
    } catch (e) { toast(e.message, true); }
  }
  // arriving with a signature link
  const m = /^#sign=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (m) {
    const go = () => (typeof engineReady !== "undefined" && engineReady ? engineReady.then(() => ES.receive(m[1], m[2])) : setTimeout(go, 100));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go); else go();
  }
})();
