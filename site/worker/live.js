// Quicktou.ch - live review rooms and signature requests (Durable Objects).
//
// Both only ever see data the browsers encrypted first (AES-GCM, 256 bits). The key is in the part of the
// link after "#", which browsers never send to a server: this Worker cannot read a PDF, a markup, a comment,
// a name or a signature. It passes messages on (live review) or keeps scrambled files for a while (signature
// requests), and forgets them.
//
//   /api/review/<room>        WebSocket. Messages from one browser are passed on to the others in the room
//                             (or to one of them, "to"); nothing is stored. A room ends with its last person.
//   /api/sign/new             POST   -> {id, owner}: a signature request (14 days, then deleted)
//   /api/sign/<id>            GET    -> its state;  DELETE (X-Owner) -> deleted now
//   /api/sign/<id>/meta       PUT    (X-Owner, before it is sent) the encrypted details
//   /api/sign/<id>/doc/<i>    PUT    (X-Owner) / GET  the encrypted PDF, in parts of up to 1.5 MB
//   /api/sign/<id>/signed/0   PUT    (signer, while it waits for a signature) / GET  the signature picture (encrypted).
//                             The signer never sends a document back: the sender's browser places the picture on
//                             its own copy of the PDF it sent (requests signed before 29/11/2026 hold a whole PDF)
//   /api/sign/<id>/done       POST   {parts, meta}  the signer has signed: the server's time is recorded
//   /api/sign/<id>/decline    POST   {meta}         the signer declined
import { DurableObject } from "cloudflare:workers";

const ID = /^[A-Za-z0-9_-]{22}$/;                 // 128 random bits, base64url
const PART = 1.5 * 1024 * 1024, MAX_PARTS = 14;   // up to 21 MB per PDF
const KEEP_DAYS = 14;
const DAILY_REQUESTS = 2000;                      // new signature requests per day, for everyone (bounds the costs)
const MAX_PEERS = 25, MAX_MSG = 900 * 1024;
const MAX_BYTES_10S = 40 * 1024 * 1024;           // per connection: a 21 MB PDF handed to a newcomer fits, a flood does not
const SIGNED_PARTS = 1;                           // the signature picture, sealed (at most 1.5 MB)

/** Per visitor (IP address) limits, with the Workers Rate Limiting binding when it is configured (wrangler.jsonc
 *  "ratelimits"); without it (local tests) nothing is limited here and the day's quota still applies. */
async function tooFast(env, binding, request) {
  const rl = env[binding];
  if (!rl || typeof rl.limit !== "function") return false;
  const ip = request.headers.get("CF-Connecting-IP") || "?";
  try { const { success } = await rl.limit({ key: ip }); return !success; } catch (e) { return false; }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const rand = (n = 16) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sha(s) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join(""); }

/** Only the site's own pages may use these (another site cannot make a visitor's browser open rooms or requests). */
export function sameSite(request, env) {
  const o = request.headers.get("Origin");
  if (!o) return request.method === "GET" || request.method === "HEAD";
  try {
    const h = new URL(o).hostname, self = new URL(request.url).hostname;
    if (h === self) return true;
    if (h === "quicktou.ch" || h === "www.quicktou.ch" || h === "pdf-editor.pierrick35.workers.dev") return true;
    return env.LOCAL_DEV === "1" && (h === "localhost" || h === "127.0.0.1");
  } catch (e) { return false; }
}

export async function handleLive(request, env, path) {
  if (!sameSite(request, env)) return json({ error: "Forbidden" }, 403);
  let m;
  if ((m = /^\/api\/review\/([A-Za-z0-9_-]+)$/.exec(path))) {
    if (!ID.test(m[1])) return json({ error: "No such room" }, 404);
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "WebSocket expected" }, 426);
    if (await tooFast(env, "RL_LIVE", request)) return json({ error: "Too many connections. Wait a minute and try again." }, 429);
    return env.REVIEW.get(env.REVIEW.idFromName(m[1])).fetch(request);
  }
  if (path === "/api/sign/new") {
    if (request.method !== "POST") return json({ error: "POST" }, 405);
    if (await tooFast(env, "RL_SIGN", request)) return json({ error: "Too many signature requests. Wait a minute and try again." }, 429);
    const day = new Date().toISOString().slice(0, 10);
    const q = await env.SIGN.get(env.SIGN.idFromName("quota:" + day)).fetch(new Request("https://q/count", { method: "POST" }));
    if (q.status !== 200) return json({ error: "Too many signature requests today. Try again tomorrow." }, 429);
    const id = rand(), owner = rand();
    const r = await env.SIGN.get(env.SIGN.idFromName(id)).fetch(new Request("https://s/create", { method: "POST", body: JSON.stringify({ owner: await sha(owner) }) }));
    if (!r.ok) return r;
    return json({ id, owner, keepDays: KEEP_DAYS });
  }
  if ((m = /^\/api\/sign\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(path))) {
    if (!ID.test(m[1])) return json({ error: "No such request" }, 404);
    const stub = env.SIGN.get(env.SIGN.idFromName(m[1]));
    const own = request.headers.get("X-Owner");
    const h = new Headers({ "X-Owner-Hash": own ? await sha(own) : "" });
    return stub.fetch(new Request("https://s" + (m[2] || "/"), { method: request.method, headers: h, body: /GET|HEAD/.test(request.method) ? null : request.body }));
  }
  return json({ error: "Not found" }, 404);
}

/* ------------------------------------------------------------------ a live review room */
export class ReviewRoom extends DurableObject {
  async fetch(request) {
    const peers = this.ctx.getWebSockets();
    if (peers.length >= MAX_PEERS) return json({ error: "This review is full" }, 429);
    const pair = new WebSocketPair();
    const id = rand(6), at = Date.now();
    this.ctx.acceptWebSocket(pair[1], [id]);
    pair[1].serializeAttachment({ id, at, n: 0, t: at, b: 0 });
    const order = peers.map((ws) => ws.deserializeAttachment()).filter(Boolean).sort((a, b) => a.at - b.at).map((a) => a.id);
    pair[1].send(JSON.stringify({ sys: "welcome", you: id, peers: order }));
    for (const ws of peers) { try { ws.send(JSON.stringify({ sys: "join", peer: id })); } catch (e) {} }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  async webSocketMessage(ws, msg) {
    const me = ws.deserializeAttachment();
    if (!me) return ws.close(1008, "unknown");
    // at most 300 messages in 10 seconds (cursors and markups); more closes the connection
    const now = Date.now();
    if (now - me.t > 10000) { me.t = now; me.n = 0; me.b = 0; }
    if (++me.n > 300) return ws.close(1008, "too fast");
    me.b = (me.b || 0) + (typeof msg === "string" ? msg.length : msg.byteLength || 0);
    if (me.b > MAX_BYTES_10S) return ws.close(1008, "too much");
    ws.serializeAttachment(me);
    if (typeof msg !== "string" || msg.length > MAX_MSG) return ws.close(1009, "too large");
    let m;
    try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m.d !== "string") return;
    const out = JSON.stringify({ from: me.id, d: m.d });
    for (const p of this.ctx.getWebSockets()) {
      if (p === ws) continue;
      const a = p.deserializeAttachment();
      if (m.to && (!a || a.id !== m.to)) continue;
      try { p.send(out); } catch (e) {}
    }
  }
  async webSocketClose(ws) { this.gone(ws); }
  async webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const me = ws.deserializeAttachment();
    try { ws.close(1000, "bye"); } catch (e) {}
    if (!me) return;
    for (const p of this.ctx.getWebSockets()) { if (p !== ws) { try { p.send(JSON.stringify({ sys: "leave", peer: me.id })); } catch (e) {} } }
  }
}

/* ------------------------------------------------------------------ a signature request (or the day's counter) */
export class SignBox extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url), p = url.pathname, st = this.ctx.storage;
    if (url.hostname === "q") {                                   // the day's counter
      const n = ((await st.get("n")) || 0) + 1;
      if (n > DAILY_REQUESTS) return json({ error: "quota" }, 429);
      await st.put("n", n);
      if (n === 1) await st.setAlarm(Date.now() + 2 * 86400000);
      return json({ n });
    }
    if (p === "/create") {
      if (await st.get("meta")) return json({ error: "exists" }, 409);
      const { owner } = await request.json();
      const expires = Date.now() + KEEP_DAYS * 86400000;
      await st.put("meta", { owner, created: Date.now(), expires, status: "draft", parts: 0, signedParts: 0, info: null, result: null, signedAt: null, events: [{ t: Date.now(), e: "created" }] });
      await st.setAlarm(expires);
      return json({ ok: true });
    }
    const meta = await st.get("meta");
    if (!meta) return json({ error: "This signature request does not exist any more (it is deleted 14 days after it was sent, or by its sender)." }, 404);
    const isOwner = !!request.headers.get("X-Owner-Hash") && request.headers.get("X-Owner-Hash") === meta.owner;
    const save = () => st.put("meta", meta);
    let m;
    if (p === "/" && request.method === "GET") {
      if (meta.status === "draft" && !isOwner) return json({ error: "This signature request is not ready yet." }, 404);
      if (!isOwner && meta.status === "sent") { meta.events.push({ t: Date.now(), e: "opened" }); meta.events = meta.events.slice(-50); await save(); }
      return json({ status: meta.status, parts: meta.parts, signedParts: meta.signedParts, info: meta.info, result: meta.result, created: meta.created,
        expires: meta.expires, signedAt: meta.signedAt, now: Date.now(), events: isOwner ? meta.events : undefined });
    }
    if (p === "/" && request.method === "DELETE") {
      if (!isOwner) return json({ error: "Only the sender can delete it" }, 403);
      await st.deleteAll();
      return json({ deleted: true });
    }
    if (p === "/meta" && request.method === "PUT") {
      if (!isOwner || meta.status !== "draft") return json({ error: "Forbidden" }, 403);
      const b = await request.json();
      if (typeof b.info !== "string" || b.info.length > 200000 || !(b.parts >= 1 && b.parts <= MAX_PARTS)) return json({ error: "Bad request" }, 400);
      for (let i = 0; i < b.parts; i++) if (!(await st.get("doc:" + i))) return json({ error: "The PDF is not complete" }, 400);
      // parts beyond the PDF's own are deleted (they would only take space)
      for (let i = b.parts; i < MAX_PARTS; i++) await st.delete("doc:" + i);
      meta.info = b.info; meta.parts = b.parts; meta.status = "sent"; meta.events.push({ t: Date.now(), e: "sent" });
      await save();
      return json({ ok: true });
    }
    if ((m = /^\/(doc|signed)\/(\d{1,2})$/.exec(p))) {
      const kind = m[1], i = +m[2];
      if (i >= MAX_PARTS) return json({ error: "Too large" }, 413);
      if (kind === "signed" && request.method === "PUT" && i >= SIGNED_PARTS) return json({ error: "Only the signature picture is sent back. Reload the page and sign again." }, 413);
      if (request.method === "GET") {
        if (kind === "doc" && meta.status === "draft" && !isOwner) return json({ error: "Not ready" }, 404);
        const v = await st.get(kind + ":" + i);
        return v ? new Response(v, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } }) : json({ error: "No such part" }, 404);
      }
      if (request.method !== "PUT") return json({ error: "Method" }, 405);
      if (kind === "doc" ? !isOwner || meta.status !== "draft" : meta.status !== "sent") return json({ error: kind === "doc" ? "Forbidden" : "This document is not waiting for a signature any more" }, 403);
      const body = new Uint8Array(await request.arrayBuffer());
      if (!body.length || body.length > PART + 64) return json({ error: "Part too large" }, 413);
      await st.put(kind + ":" + i, body);
      return json({ ok: true });
    }
    if ((p === "/done" || p === "/decline") && request.method === "POST") {
      if (meta.status !== "sent") return json({ error: "This document is not waiting for a signature any more" }, 409);
      const b = await request.json();
      if (typeof b.result !== "string" || b.result.length > 200000) return json({ error: "Bad request" }, 400);
      if (p === "/done") {
        if (!(b.parts >= 1 && b.parts <= SIGNED_PARTS)) return json({ error: "Only the signature picture is sent back. Reload the page and sign again." }, 400);
        for (let i = 0; i < b.parts; i++) if (!(await st.get("signed:" + i))) return json({ error: "The signed PDF is not complete" }, 400);
        meta.signedParts = b.parts; meta.status = "signed"; meta.signedAt = Date.now();
      } else meta.status = "declined";
      meta.result = b.result;
      meta.events.push({ t: Date.now(), e: meta.status });
      await save();
      return json({ status: meta.status, signedAt: meta.signedAt });
    }
    return json({ error: "Not found" }, 404);
  }
  async alarm() { await this.ctx.storage.deleteAll(); }
}
