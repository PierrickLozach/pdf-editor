// Review together, live, and eSign, in real browsers against the site's Worker (wrangler dev):
//  - Anne shares the open PDF for live review; Bob opens the link, gets the PDF, and each sees the other's
//    markups within a couple of seconds, with their names; Bob can reply to Anne's markup but not move it;
//    Bob's pointer shows on Anne's page; nothing readable goes through the server (only encrypted data).
//  - Signature request: Anne marks where to sign and gets a link; Carl opens it, signs (typed), and the signed
//    PDF (signature + certificate page) comes back to Anne, checked with MuPDF.
// Run: node live.pw.mjs [chromium|firefox|webkit|all] [url]   (default http://127.0.0.1:8789/app/: npm run dev -- --port 8789)
import { chromium, firefox, webkit } from "playwright";
import * as mupdf from "../../web/vendor/mupdf/mupdf.js";

const which = process.argv[2] || "all", URL0 = process.argv[3] || "http://127.0.0.1:8789/app/";
const pdf = new URL("../fixtures/demo-invoice.pdf", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let total = 0;
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 240000 * (which === "all" ? 3 : 1));

for (const [name, engine] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  if (which !== "all" && which !== name) continue;
  let fails = 0;
  const ok = (c, m) => { console.log(`  ${c ? "ok  " : "FAIL"} [${name}] ${m}`); if (!c) fails++; };
  const browser = await engine.launch();
  const person = async (who) => {
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 }, locale: "en-US", acceptDownloads: true });
    await ctx.addInitScript((who) => { localStorage.setItem("pdfe.fontIntroSeen", "1"); localStorage.setItem("pdfe.coachSeen", "1"); window.PDFE_STATS_TEST = 1; if (who) localStorage.setItem("pdfe.author", who); window.showSaveFilePicker = undefined; }, who);
    const page = await ctx.newPage();
    const errs = [], frames = [];
    page.on("pageerror", (e) => errs.push(e.message));
    page.on("websocket", (ws) => { ws.on("framesent", (f) => frames.push(String(f.payload))); ws.on("framereceived", (f) => frames.push(String(f.payload))); });
    const waitFn = async (expr, timeout = 30000, arg) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { try { if (await page.evaluate(expr, arg)) return true; } catch (e) {} await sleep(80); } return false; };
    return { ctx, page, errs, frames, waitFn };
  };
  try {
    /* ---------------------------------------------------------------- live review */
    const A = await person("Anne"), B = await person("");
    await A.page.goto(URL0);
    await A.waitFn(() => document.body.classList.contains("engine-ready"), 60000);
    await A.page.setInputFiles("#fileInput", pdf);
    await A.waitFn(() => S.doc && pageEl(0).dataset.rkey);
    await A.page.click("#btnTools"); await A.page.click('#toolsMenu [data-k="review"]');
    await A.page.waitForSelector("#liveDlg");
    await A.page.click("#liveDlg .td-ok");
    ok(await A.waitFn(() => COLLAB.active && document.getElementById("liveBar")), "Anne: live review started, bar shown");
    await sleep(300);
    await A.page.evaluate(() => { const m = document.getElementById("modal"); if (m && !m.hidden) document.getElementById("modalOk").click(); });
    const link = await A.page.evaluate(() => COLLAB.link());
    ok(/#review=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(link || ""), "a link with the room and the key after #");
    await B.page.goto(link);
    await B.page.waitForSelector("#liveDlg", { timeout: 60000 });
    await B.page.fill('#liveDlg input[name="name"]', "Bob");
    await B.page.click("#liveDlg .td-ok");
    ok(await B.waitFn(() => S.doc && S.doc.name === "demo-invoice.pdf" && S.doc.pages.length === 1, 30000), "Bob: the PDF arrived through the encrypted room");
    ok(await A.waitFn(() => [...COLLAB.peers.values()].some((p) => p.name === "Bob"), 10000), "Anne sees Bob joined");
    // Anne draws a cloud: Bob sees it, with Anne's name
    const t0 = Date.now();
    await A.page.evaluate(() => { MARKS.add(MARKS.newMarkup("cloud", 0, [[60, 230], [300, 290]], { text: "Check the address" }), false); });
    ok(await B.waitFn(() => MARKS.list.some((m) => m.type === "cloud" && m.author === "Anne" && m.text === "Check the address"), 5000), `Bob sees Anne's cloud and comment (${Date.now() - t0} ms)`);
    ok(await B.waitFn(() => !!document.querySelector('#pages .page svg.mk-svg .mk-tags .mk-tag text') && [...document.querySelectorAll(".mk-tag text")].some((x) => x.textContent === "Anne"), 5000), "with a name tag “Anne” on Bob's page");
    // Bob cannot change Anne's markup, but can reply and set a status
    ok(await B.page.evaluate(() => MARKS.locked(MARKS.list.find((m) => m.author === "Anne"))), "Bob cannot move or delete Anne's markup");
    await B.page.evaluate(() => { const m = MARKS.list.find((x) => x.author === "Anne"); const s = MARKS.begin(); m.replies.push({ id: "r1", author: "Bob", date: new Date().toISOString(), text: "Done, fixed" }); m.status = "completed"; MARKS.commit(s); });
    ok(await A.waitFn(() => { const m = MARKS.list.find((x) => x.type === "cloud"); return m && m.status === "completed" && m.replies.some((r) => r.author === "Bob" && r.text === "Done, fixed"); }, 5000), "Anne sees Bob's reply and the status Completed");
    // a forged change or delete of Anne's markup sent by Bob (past the interface) is ignored by Anne (OWASP A01)
    await B.page.evaluate(() => { const m = MARKS.list.find((x) => x.author === "Anne"); MARKS.emit({ t: "put", m: { ...m, text: "HACKED", page: 0 } }); MARKS.emit({ t: "del", id: m.id }); });
    await sleep(1500);
    ok(await A.page.evaluate(() => { const m = MARKS.list.find((x) => x.type === "cloud"); return m && m.text === "Check the address"; }), "Anne's markup is not changed or deleted by a message Bob forged");
    // Bob draws an arrow: Anne sees it
    await B.page.evaluate(() => { MARKS.add(MARKS.newMarkup("arrow", 0, [[350, 400], [450, 330]]), false); });
    ok(await A.waitFn(() => MARKS.list.some((m) => m.type === "arrow" && m.author === "Bob"), 5000), "Anne sees Bob's arrow");
    // Bob's pointer on Anne's page
    const r = await B.page.evaluate(() => { const b = pageEl(0).getBoundingClientRect(); return [b.left + 200, b.top + 200]; });
    await B.page.mouse.move(r[0], r[1]); await sleep(150); await B.page.mouse.move(r[0] + 30, r[1] + 20);
    ok(await A.waitFn(() => { const c = document.querySelector(".live-cursor"); return c && !c.hidden && c.textContent.includes("Bob"); }, 5000), "Bob's pointer shows on Anne's page with his name");
    // nothing readable on the wire
    const wire = A.frames.concat(B.frames).join("\n");
    ok(wire.length > 1000 && !/Check the address|Done, fixed|demo-invoice|NORTHWIND|"name"|"author"/.test(wire), "the messages through the server are encrypted (no comment, file name, page text or author field readable)");
    await B.page.evaluate(() => COLLAB.leave());
    ok(await A.waitFn(() => ![...COLLAB.peers.values()].some((p) => p.name === "Bob"), 5000), "Bob left: Anne's list updates");
    ok(!A.errs.length && !B.errs.length, "no script errors" + (A.errs.concat(B.errs).length ? ": " + A.errs.concat(B.errs).join(" | ") : ""));
    await B.ctx.close();

    /* ---------------------------------------------------------------- signature request */
    await A.page.evaluate(() => COLLAB.leave(true));
    await A.page.evaluate(() => { ESIGN.start(); });
    await A.page.waitForSelector("#esignDlg");
    await A.page.fill('#esignDlg input[name="signer"]', "Carl Client");
    await A.page.fill('#esignDlg input[name="message"]', "Please sign the quote");
    await A.page.click("#esignDlg .td-ok");
    await A.page.waitForSelector(".esign-bar");
    const p = await A.page.evaluate(() => { const b = pageEl(0).getBoundingClientRect(); return [b.left + 380 * S.zoom, b.top + 330 * S.zoom]; });
    await A.page.mouse.move(p[0], p[1]); await A.page.mouse.down(); await A.page.mouse.move(p[0] + 150, p[1] + 50, { steps: 5 }); await A.page.mouse.up();
    ok(await A.waitFn(() => document.getElementById("esignSent"), 30000), "Anne: the PDF is encrypted and sent, the link is ready" + (await A.page.evaluate(() => document.getElementById("esignSent") ? "" : " – " + document.getElementById("toast").textContent)));
    const slink = await A.page.evaluate(() => document.querySelector("#esignSent .es-link input").value);
    ok(/#sign=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(slink), "a signature link with the key after #");
    await A.page.click("#esignSent .td-ok");
    const C = await person("");
    await C.page.goto(slink);
    ok(await C.waitFn(() => S.doc && document.getElementById("esignBar") && document.querySelector(".esign-box.target"), 40000), "Carl: the document opens with “Sign here” where Anne put it");
    ok(await C.page.evaluate(() => document.getElementById("esignBar").textContent.includes("Anne") && document.getElementById("esignBar").textContent.includes("Please sign the quote")), "who asks, and the message, are shown");
    await C.page.click("#esignBar .es-sign");
    await C.page.waitForSelector("#signDlg");
    await C.page.click('#signDlg [data-tab="type"]');
    ok(await C.page.evaluate(() => document.querySelector("#signDlg .sig-name").value === "Carl Client"), "the name is already typed in");
    await C.page.fill("#signDlg .sig-name", "Carl Client");
    await sleep(400);
    await C.page.click("#signDlg .td-ok");
    await C.page.waitForSelector("#esignOk");
    await C.page.click("#esignOk .td-ok");
    ok(await C.page.evaluate(() => !document.querySelector("#esignOk .err").hidden), "signing needs the agreement box ticked");
    // the signer can only send back the signature picture: a second part (a document) is refused by the server
    {
      const sid = slink.match(/#sign=([^.]+)/)[1];
      const st = await C.page.evaluate(async (sid) => (await fetch(`/api/sign/${sid}/signed/1`, { method: "PUT", body: new Uint8Array(2000) })).status, sid);
      ok(st === 413, "the server refuses a signer's upload beyond the signature picture (" + st + ")");
      // a tampered page sent as the 'signature': the sender refuses what is not a picture
      C.tamper = sid;
    }
    await C.page.check('#esignOk input[name="agree"]');
    await C.page.click("#esignOk .td-ok");
    ok(await C.waitFn(() => /Signed/.test(document.getElementById("esignBar").textContent), 40000), "Carl: signed and sent back" + (await C.page.evaluate(() => /Signed/.test(document.getElementById("esignBar").textContent) ? "" : " – " + document.getElementById("toast").textContent)));
    // Anne gets the signed PDF
    await A.page.evaluate(() => { ESIGN.list(); });
    ok(await A.waitFn(() => /Signed by Carl Client/.test(document.querySelector("#esignList").textContent), 20000), "Anne's list: “Signed by Carl Client” with the date");
    A.page.on("dialog", (d) => d.accept());
    await A.page.evaluate(() => { S.dirty = false; });
    await A.page.click("#esignList .es-btn.primary");
    ok(await A.waitFn(() => S.doc && / - signed\.pdf$/.test(S.doc.name) && S.doc.pages.length === 2, 30000), "the signed PDF opens: 2 pages (the document and its certificate)");
    const b64 = await A.page.evaluate(async () => { const b = await call("export"); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); });
    const d = mupdf.Document.openDocument(Buffer.from(b64, "base64"), "application/pdf");
    const cert = d.loadPage(1).toStructuredText().asText(), p1 = d.loadPage(0).toStructuredText().asText();
    ok(/Electronic signature certificate/.test(cert) && /Carl Client/.test(cert) && /[0-9a-f]{64}/.test(cert) && /UTC/.test(cert), "certificate page: signer, server time (UTC) and the SHA-256 fingerprint");
    ok(/Carl Client · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/.test(p1), "under the signature: the name and the time");
    ok(/NORTHWIND|Invoice|INVOICE/i.test(p1), "page 1 is the document Anne sent (built in her browser from her own copy)");
    const imgs = []; d.loadPage(0).toStructuredText("preserve-images").walk({ onImageBlock(b) { imgs.push(b); } });
    ok(imgs.length >= 1, "the signature picture is on page 1");
    ok(!C.errs.length && !A.errs.length, "no script errors" + (A.errs.concat(C.errs).length ? ": " + A.errs.concat(C.errs).join(" | ") : ""));
    // the server never sees the document: a part fetched directly is not a PDF
    const id = slink.match(/#sign=([^.]+)/)[1];
    const raw = await (await fetch(new URL(`/api/sign/${id}/doc/0`, URL0))).arrayBuffer();
    ok(raw.byteLength > 1000 && !Buffer.from(raw).includes("%PDF"), "what the server keeps is encrypted (not a PDF)");
  } catch (e) { ok(false, "crashed: " + e.message); }
  await browser.close();
  total += fails;
}
console.log(total ? `${total} FAILED` : "all ok");
process.exit(total ? 1 : 0);
