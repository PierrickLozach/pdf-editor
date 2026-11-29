/* Quicktou.ch - Review together, live (uses MARKS from markup.js and the globals of app.js and tools.js).
 *  "Share for live review" makes a link. Everyone who opens it gets the PDF and sees everyone's markups and
 *  comments appear within about a second, with name tags, and where the others are pointing. Nobody saves over
 *  anybody: each markup belongs to its author; anyone can reply and set a status.
 *  End-to-end encrypted: the key is in the link after "#" (never sent to a server). The site's server only
 *  passes the scrambled messages from one browser to the others and keeps nothing (site/worker/live.js).
 *  Only the markups and comments are shared live; the PDF is sent to each person once, when they join. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;

  /* ---------------------------------------------------------------- end-to-end encryption (shared with esign.js) */
  const b64u = (bytes) => { let s = ""; const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes); for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const unb64u = (s) => { const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)); const out = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i); return out; };
  const E2E = (window.E2E = {
    b64u, unb64u,
    rid: (n = 16) => b64u(crypto.getRandomValues(new Uint8Array(n))),
    async newKey() { const raw = crypto.getRandomValues(new Uint8Array(32)); return { raw: b64u(raw), key: await E2E.importKey(b64u(raw)) }; },
    importKey: (raw) => crypto.subtle.importKey("raw", unb64u(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
    async seal(key, bytes) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes));
      const out = new Uint8Array(12 + c.length); out.set(iv); out.set(c, 12); return out;
    },
    async open(key, bytes) { const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes); return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12) }, key, b.subarray(12))); },
    async sealJSON(key, obj) { return b64u(await E2E.seal(key, new TextEncoder().encode(JSON.stringify(obj)))); },
    async openJSON(key, s) { return JSON.parse(new TextDecoder().decode(await E2E.open(key, unb64u(s)))); },
    async sha256(bytes) { const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)); return [...d].map((x) => x.toString(16).padStart(2, "0")).join(""); },
  });

  /* ---------------------------------------------------------------- the room */
  const CO = (window.COLLAB = { active: false, peers: new Map(), canEditAll: false });
  let ws = null, key = null, room = null, rawKey = null, me = null, order = [], hasDoc = false, retry = 0, closing = false, docWait = null;
  const CHUNK = 480 * 1024;
  const link = () => `${location.origin}${location.pathname}#review=${room}.${rawKey}`;
  const wsUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/review/${room}`;
  async function send(obj, to) {
    if (!ws || ws.readyState !== 1) return false;
    const d = await E2E.sealJSON(key, obj);
    ws.send(JSON.stringify(to ? { to, d } : { d }));
    return true;
  }
  const myHello = () => ({ k: "hello", name: window.MARKS ? MARKS.author() : "", hasDoc, needDoc: !hasDoc });
  function connect() {
    closing = false;
    try { ws = new WebSocket(wsUrl()); } catch (e) { return fail(t("The live review could not start: {e}").replace("{e}", e.message)); }
    ws.onmessage = async (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.sys === "welcome") { me = m.you; order = [...m.peers, m.you]; retry = 0; await send(myHello()); ui(); return; }
      if (m.sys === "join") { order.push(m.peer); return; }
      if (m.sys === "leave") { order = order.filter((x) => x !== m.peer); const p = CO.peers.get(m.peer); CO.peers.delete(m.peer); dropCursor(m.peer); if (p && p.name) toast(t("{name} left the review").replace("{name}", p.name)); ui(); return; }
      if (!m.from || typeof m.d !== "string") return;
      let msg;
      try { msg = await E2E.openJSON(key, m.d); } catch (e) { return; }      // not for this key: ignored
      handle(m.from, msg);
    };
    ws.onclose = (ev) => {
      ws = null;
      if (closing || !CO.active) return;
      if (ev.code === 1008 || ev.code === 1009) return fail(t("The live review was stopped by the server: {e}").replace("{e}", ev.reason || ev.code));
      const wait = [1000, 2000, 4000, 8000, 15000][Math.min(retry++, 4)];
      ui(t("Connection lost: trying again…"));
      setTimeout(() => { if (CO.active && !ws) connect(); }, wait);
    };
  }
  function fail(msg) { toast(msg, true, 8000); CO.leave(true); }

  async function handle(from, msg) {
    const p = CO.peers.get(from) || { name: "", hasDoc: false };
    if (msg.k === "hello" || msg.k === "here") {
      const isNew = !CO.peers.has(from) || !p.name;
      p.name = String(msg.name || "").slice(0, 60); p.hasDoc = !!msg.hasDoc;
      CO.peers.set(from, p);
      if (msg.k === "hello") {
        await send({ k: "here", name: MARKS.author(), hasDoc }, from);
        if (isNew && p.name) toast(t("{name} joined the review").replace("{name}", p.name));
        // the PDF goes to a newcomer from whoever has had it longest
        if (msg.needDoc && hasDoc && firstWithDoc(from) === me) sendDoc(from);
      }
      ui();
      return;
    }
    if (msg.k === "doc-meta" && !hasDoc && docWait && !docWait.from) {
      // a PDF of up to 21 MB, in parts of 480 KB: anything else is refused (a bad count would stop the page)
      if (!Number.isInteger(msg.parts) || msg.parts < 1 || msg.parts > 64 || typeof msg.hash !== "string") return;
      docWait.from = from; docWait.meta = msg; docWait.parts = new Array(msg.parts); progress(0); return;
    }
    if (msg.k === "doc-part" && docWait && docWait.from === from) {
      if (!Number.isInteger(msg.i) || msg.i < 0 || msg.i >= docWait.parts.length || typeof msg.b !== "string") return;
      docWait.parts[msg.i] = msg.b;
      const got = docWait.parts.filter(Boolean).length;
      progress(got / docWait.parts.length);
      if (got === docWait.parts.length) gotDoc();
      return;
    }
    if (msg.k === "state" && docWait && docWait.from === from) {          // may come before the PDF is open: kept until then
      if (!Array.isArray(msg.list)) return;
      if (docWait.ready) { MARKS.applyRemote({ t: "all", list: msg.list || [], scales: msg.scales || {} }); for (const op of docWait.ops || []) remoteOp(op); docWait = null; }
      else docWait.state = msg;
      return;
    }
    // only single changes travel as "op": a whole list ("all") comes once, from who sent the PDF ("state" above)
    if (msg.k === "op" && msg.op && ["put", "del", "scales"].includes(msg.op.t)) { msg.op.by = from; if (hasDoc && !docWait) remoteOp(msg.op); else if (docWait) (docWait.ops = docWait.ops || []).push(msg.op); return; }
    if (msg.k === "cursor") { cursor(from, p, msg); return; }
  }
  // in the order people joined: the one who has had the PDF longest answers
  const firstWithDoc = (exclude) => order.find((id) => id !== exclude && (id === me ? hasDoc : CO.peers.get(id) && CO.peers.get(id).hasDoc));

  /** A markup from someone else: kept, drawn; replies made at the same time on both sides are both kept.
   *  Each markup belongs to who made it (OWASP A01): only they change or delete it. Anyone else can add a reply or
   *  set its status; what they send for the rest is ignored. A markup made here belongs to this person. */
  const owners = new Map();                // markup id -> peer id ("me" for this browser)
  CO.ownMarkup = (id) => owners.set(id, "me");
  const mayEdit = (cur, by) => {
    const o = owners.get(cur.id);
    if (o) return o === by;
    // made before this browser joined: its author's name says whose it is (the first one to use it keeps it)
    const p = CO.peers.get(by);
    return !!(p && p.name && cur.author === p.name && cur.author !== (window.MARKS && MARKS.author()));
  };
  function remoteOp(op) {
    const by = op.by;
    delete op.by;
    if (op.t === "put" && op.m && typeof op.m.id === "string") {
      const cur = MARKS.get(op.m.id);
      if (cur && !mayEdit(cur, by)) {
        // someone else's markup: only new replies and the status are taken
        const replies = new Map((cur.replies || []).map((r) => [r.id, r]));
        for (const r of Array.isArray(op.m.replies) ? op.m.replies : []) if (r && r.id && !replies.has(r.id)) replies.set(r.id, r);
        op.m = { ...cur, replies: [...replies.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))), ...(typeof op.m.status === "string" ? { status: op.m.status.slice(0, 40) } : {}) };
      } else {
        if (cur && Array.isArray(cur.replies) && Array.isArray(op.m.replies)) {
          const all = new Map([...cur.replies, ...op.m.replies].map((r) => [r.id, r]));
          op.m.replies = [...all.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
        }
        if (by && !owners.has(op.m.id)) owners.set(op.m.id, by);
      }
    } else if (op.t === "del") {
      const cur = MARKS.get(op.id);
      if (!cur || !mayEdit(cur, by)) return;           // only its author deletes a markup
      owners.delete(op.id);
    } else if (op.t !== "scales") return;
    MARKS.applyRemote(op);
  }

  /* ---------------------------------------------------------------- sending the PDF to who joins */
  async function sendDoc(to) {
    const bytes = await call("export", false);                // the pages; the markups follow as a list
    const parts = Math.ceil(bytes.length / CHUNK) || 1;
    await send({ k: "doc-meta", name: S.doc.name, size: bytes.length, parts, hash: await E2E.sha256(bytes) }, to);
    for (let i = 0; i < parts; i++) {
      if (!ws) return;
      while (ws && ws.bufferedAmount > 2 * CHUNK) await new Promise((r) => setTimeout(r, 50));
      await send({ k: "doc-part", i, b: b64u(bytes.subarray(i * CHUNK, (i + 1) * CHUNK)) }, to);
    }
    await send({ k: "state", list: MARKS.list, scales: MARKS.scales }, to);
  }
  async function gotDoc() {
    const w = docWait, chunks = w.parts.map(unb64u), size = chunks.reduce((a, c) => a + c.length, 0), bytes = new Uint8Array(size);
    let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
    if ((await E2E.sha256(bytes)) !== w.meta.hash) return fail(t("The PDF did not arrive complete. Open the link again."));
    progress(null);
    try {
      await engineReady;
      const info = await call("open", bytes, w.meta.name);
      loadDoc(info, true);
      if (window.FILES) FILES.opened(null);
      hasDoc = true; w.ready = true;
      if (w.state) { MARKS.applyRemote({ t: "all", list: w.state.list || [], scales: w.state.scales || {} }); for (const op of w.ops || []) remoteOp(op); docWait = null; }
      await send({ k: "here", name: MARKS.author(), hasDoc: true });
      document.body.classList.add("live-review");
      setTool("markup");
      ui();
      toast(t("You are in the live review of “{name}”. Your markups and comments are seen by everyone in it.").replace("{name}", w.meta.name), false, 7000);
    } catch (e) { fail(e.message); }
  }
  function progress(v) {
    let p = document.getElementById("liveWait");
    if (v === null) { if (p) p.remove(); return; }
    if (!p) { p = document.createElement("div"); p.id = "liveWait"; p.className = "live-wait"; document.body.appendChild(p); }
    p.innerHTML = `<b>${esc(t("Live review"))}</b> <span>${v ? esc(t("Receiving the PDF… {p}%").replace("{p}", Math.round(v * 100))) : esc(t("Waiting for someone in the review to send the PDF…"))}</span>`;
  }

  /* ---------------------------------------------------------------- markups out, cursors */
  if (window.MARKS) MARKS.on((op) => {
    if (CO.active && hasDoc && (op.t === "put" || op.t === "del" || op.t === "scales")) {
      // made here by this person: theirs (a reply added to someone else's markup does not make it theirs)
      if (op.t === "put" && op.m && op.m.id && !owners.has(op.m.id) && op.m.author === MARKS.author()) owners.set(op.m.id, "me");
      send({ k: "op", op });
    }
    if (op.t === "me" && CO.active) send({ k: "here", name: MARKS.author(), hasDoc });
  });
  let lastCur = 0;
  document.addEventListener("pointermove", (e) => {
    if (!CO.active || !hasDoc || !S.doc || Date.now() - lastCur < 90) return;
    const pg = e.target.closest && e.target.closest("#pages .page");
    if (!pg) return;
    lastCur = Date.now();
    const r = pg.getBoundingClientRect();
    send({ k: "cursor", page: +pg.dataset.i, x: (e.clientX - r.left) / S.zoom, y: (e.clientY - r.top) / S.zoom });
  }, { passive: true });
  function cursor(from, p, m) {
    const el = pageEl(m.page);
    if (!el || !p.name) return;
    let c = document.querySelector(`.live-cursor[data-peer="${CSS.escape(from)}"]`);
    if (!c) {
      c = document.createElement("div"); c.className = "live-cursor"; c.dataset.peer = from;
      c.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1l5.5 13 1.8-5.2L13.5 7z"/></svg><span></span>`;
    }
    c.style.setProperty("--c", MARKS.colorOf(p.name));
    c.querySelector("span").textContent = p.name;
    if (c.parentNode !== el) el.appendChild(c);
    c.style.left = m.x * S.zoom + "px"; c.style.top = m.y * S.zoom + "px";
    clearTimeout(c._t); c.hidden = false;
    c._t = setTimeout(() => (c.hidden = true), 5000);
  }
  const dropCursor = (id) => { const c = document.querySelector(`.live-cursor[data-peer="${CSS.escape(id)}"]`); if (c) c.remove(); };

  /* ---------------------------------------------------------------- the bar */
  function ui(note) {
    let b = document.getElementById("liveBar");
    if (!CO.active) { if (b) b.remove(); return; }
    if (!b) { b = document.createElement("div"); b.id = "liveBar"; b.className = "live-bar"; b.setAttribute("role", "status"); document.body.appendChild(b); }
    const people = [{ name: MARKS.author() || t("You"), me: true }, ...[...CO.peers.values()].filter((p) => p.name)];
    b.innerHTML = `<span class="lv-dot" aria-hidden="true"></span><b>${esc(t("Live review"))}</b>
      <span class="lv-people">${people.map((p) => `<span class="lv-p" data-n="${esc(p.name)}" title="${esc(p.name)}">${esc(p.me ? t("You") : p.name)}</span>`).join("")}</span>
      ${note ? `<span class="small">${esc(note)}</span>` : ""}
      <button class="lv-copy">${I('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>')}<span>${esc(t("Copy the link"))}</span></button>
      <button class="lv-leave">${esc(t("Leave"))}</button>`;
    b.querySelectorAll(".lv-p").forEach((x) => x.style.setProperty("--c", MARKS.colorOf(x.dataset.n)));
    b.querySelector(".lv-copy").onclick = () => copyLink();
    b.querySelector(".lv-leave").onclick = () => CO.leave();
  }
  async function copyLink() {
    try { await navigator.clipboard.writeText(link()); toast(t("Link copied: send it to the people who review with you")); }
    catch (e) { await modal({ title: t("Live review link"), text: link() }); }
  }

  /* ---------------------------------------------------------------- start, join, leave */
  CO.start = async () => {
    if (!S.doc) return;
    if (CO.active) return copyLink();
    const v = await TOOLS.ask("liveDlg", t("Review together, live"), `<p class="small">${esc(t("Anyone you send the link to sees this PDF and everyone's markups and comments as they are made, with their names."))}</p>
      <p class="small muted">${esc(t("End-to-end encrypted: the key is in the link, so our server only passes on scrambled data and keeps nothing. Send the link only to the people who should see the PDF."))}</p>
      <label class="field">${esc(t("Your name"))} <input name="name" type="text" maxlength="60" value="${esc(MARKS.author())}" autocomplete="name"></label>`, t("Start and copy the link"),
      (x) => (x.name.trim() ? null : t("Type your name: it is shown on your markups")));
    if (!v) return;
    MARKS.setAuthor(v.name);
    room = E2E.rid(); const k = await E2E.newKey(); rawKey = k.raw; key = k.key;
    hasDoc = true; CO.active = true; CO.peers.clear();
    document.body.classList.add("live-review");
    connect();
    history.replaceState(null, "", "#review=" + room + "." + rawKey);
    setTool("markup");
    ui();
    copyLink();
    window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "review" });
  };
  CO.join = async (r, k) => {
    room = r; rawKey = k;
    try { key = await E2E.importKey(k); } catch (e) { return toast(t("This live review link is not complete"), true); }
    if (S.doc && !(await closePdf(false))) return;
    if (!MARKS.author()) {
      const v = await TOOLS.ask("liveDlg", t("Join the live review"), `<p class="small">${esc(t("Your markups and comments are seen by everyone in this review, with your name."))}</p>
        <label class="field">${esc(t("Your name"))} <input name="name" type="text" maxlength="60" autocomplete="name"></label>`, t("Join"), (x) => (x.name.trim() ? null : t("Type your name: it is shown on your markups")));
      if (!v) return;
      MARKS.setAuthor(v.name);
    }
    hasDoc = false; CO.active = true; CO.peers.clear();
    docWait = { from: null };
    progress(0);
    connect();
    ui();
    setTimeout(() => { if (CO.active && !hasDoc && docWait && !docWait.from) toast(t("Nobody with the PDF is in the review right now. It arrives as soon as the person who shared it has it open."), false, 9000); }, 6000);
  };
  CO.leave = (quiet) => {
    if (!CO.active) return;
    closing = true; CO.active = false;
    try { if (ws) ws.close(1000, "bye"); } catch (e) {}
    ws = null; CO.peers.clear(); docWait = null; progress(null);
    document.querySelectorAll(".live-cursor").forEach((c) => c.remove());
    document.body.classList.remove("live-review");
    if (/^#review=/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
    ui();
    if (!quiet) toast(t("You left the live review. The PDF and its markups stay open here: save them to keep them."));
  };
  CO.link = () => (CO.active ? link() : null);
  // arriving with a review link: join it once the editor is ready
  const m = /^#review=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (m) {
    const go = () => (typeof engineReady !== "undefined" && engineReady ? engineReady.then(() => CO.join(m[1], m[2])) : setTimeout(go, 100));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go); else go();
  }
  window.addEventListener("beforeunload", () => { if (ws) { closing = true; try { ws.close(1000, "bye"); } catch (e) {} } });
})();
