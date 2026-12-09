// The Tools menu in a real browser: sign (draw, type, saved, placed once), redact (areas and a word,
// apply), OCR on a scan, split / extract, convert, protect, page numbers, watermark, a PDF from
// pictures. Every file a tool makes is checked with MuPDF in Node.
// Run: node tools.pw.mjs [chromium|firefox|webkit|all] [url]
import fs from "node:fs";
import { chromium, firefox, webkit } from "playwright";
import * as mupdf from "../../web/vendor/mupdf/mupdf.js";

const which = process.argv[2] || "all";
const URL0 = process.argv[3] || "http://localhost:8787/app/";
const pdf = new URL("../fixtures/demo-invoice.pdf", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (bytes) => { const d = mupdf.Document.openDocument(bytes, "application/pdf"); let t = ""; for (let i = 0; i < d.countPages(); i++) t += d.loadPage(i).toStructuredText().asText(); return t; };
const unzip = (b) => {                           // names of the files in a stored zip
  const out = []; let i = 0;
  while (i + 30 < b.length && b.readUInt32LE(i) === 0x04034b50) { const n = b.readUInt16LE(i + 26), sz = b.readUInt32LE(i + 18); out.push(b.slice(i + 30, i + 30 + n).toString()); i += 30 + n + b.readUInt16LE(i + 28) + sz; }
  return out;
};

async function run(name, engine) {
  let fails = 0;
  const ok = (c, m) => { console.log(`  ${c ? "ok  " : "FAIL"} [${name}] ${m}`); if (!c) fails++; };
  const browser = await engine.launch();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "en-US", acceptDownloads: true });
  await ctx.addInitScript(() => { localStorage.setItem("pdfe.fontIntroSeen", "1"); window.showSaveFilePicker = undefined; });   // files a tool makes are downloaded
  const page = await ctx.newPage();
  const errs = [], viol = [];
  page.on("pageerror", (e) => errs.push(e.message));
  await ctx.exposeFunction("__v", (x) => viol.push(x));
  await ctx.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => window.__v(`${e.violatedDirective} ${e.blockedURI}`)));
  const waitFn = async (expr, timeout = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { try { if (await page.evaluate(`!!(${expr})`)) return true; } catch (e) {} await sleep(80); } return false; };
  const idle = () => waitFn(`!document.body.classList.contains("busy")`);
  const find = (q) => page.evaluate((q) => call("find", q).then((h) => h.length), q);
  const exported = async () => Buffer.from(await page.evaluate(async () => { const b = await call("export"); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); }), "base64");
  const tool = async (k) => { await page.click("#btnTools"); await page.click(`#toolsMenu [data-k="${k}"]`); };
  const download = async (fn) => { const [d] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), fn()]); return { name: d.suggestedFilename(), bytes: fs.readFileSync(await d.path()) }; };
  const pageXY = async (x, y, pg = 0) => page.evaluate(([x, y, pg]) => { const r = pageEl(pg).getBoundingClientRect(); return [r.left + x * S.zoom, r.top + y * S.zoom]; }, [x, y, pg]);
  const openFresh = async () => { await page.evaluate(() => { S.dirty = false; }); await page.setInputFiles("#fileInput", pdf); await waitFn(`S.doc && S.doc.name === "demo-invoice.pdf" && pageEl(0).dataset.rkey`); await idle(); };

  try {
    await page.goto(URL0);
    await waitFn(`document.body.classList.contains('engine-ready')`, 60000);
    ok(await page.isVisible("#btnFromImages"), "start screen: “Create a PDF from pictures”");
    ok(await page.isVisible("#btnTextTools"), "start screen: “Text tools” (no PDF needed)");
    await openFresh();
    await page.click("#btnTools");
    const items = await page.evaluate(() => [...document.querySelectorAll("#toolsMenu [data-k]")].map((b) => b.dataset.k));
    const names = await page.evaluate(() => [...document.querySelectorAll("#toolsMenu > button[data-k]")].map((b) => [...b.querySelector("b").childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim()));
    const sorted = names.slice().sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
    ok(items.length === 17 && ["rotate", "unlock", "texttools"].every((k) => items.includes(k)) && !items.some((k) => ["pro", "batch", "addfield"].includes(k)) && JSON.stringify(names) === JSON.stringify(sorted), "Tools menu: the 17 free tools, alphabetical, nothing of Pro (hidden on this site): " + names.join(", "));
    ok(await page.evaluate(async () => !document.querySelector(".pro-badge, #btnBatch, .rb-smart, #proDlg") && (await PROTOOLS.ocrPages([0, 1, 2, 3, 4, 5, 6])).length === 7 && !(await PRO.require("batch")) && !document.querySelector("#proDlg")),
      "Pro hidden: no badge, no batch link, no smart redaction, OCR without a page limit, a Pro feature asked for opens nothing");
    await page.keyboard.press("Escape");
    ok(await page.evaluate(() => document.querySelector("#toolsMenu").hidden), "Esc closes the menu");

    // ---------------------------------------------------------------- sign: draw
    await tool("sign");
    await page.waitForSelector("#signDlg .sig-pad");
    const pad = await page.evaluate(() => { const r = document.querySelector("#signDlg .sig-pad").getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
    await page.mouse.move(pad[0] + 40, pad[1] + pad[3] * 0.6); await page.mouse.down();
    for (let k = 1; k <= 24; k++) await page.mouse.move(pad[0] + 40 + k * 14, pad[1] + pad[3] * (0.6 - 0.25 * Math.sin(k / 3)));
    await page.mouse.up();
    await page.click("#signDlg .td-ok");
    ok(await waitFn(`S.tool === "image" && S.image && S.image.signature`), "draw a signature → placed like an image");
    await page.mouse.click(...await pageXY(380, 330));
    await waitFn(`PLACE.active`);
    await page.keyboard.press("Enter");
    ok(await waitFn(`!PLACE.active && S.tool === "edit"`), "signature added once, back to Edit text");
    let raw = (await exported()).toString("latin1");
    ok((raw.match(/\/SMask/g) || []).length >= 1, "the signature has a transparent background (soft mask)");
    // signature saved for next time; type one
    await tool("sign");
    await page.waitForSelector("#signDlg");
    ok(await page.evaluate(() => document.querySelectorAll("#signDlg .sig-use").length === 1), "the drawn signature is kept in this browser for next time");
    await page.click('#signDlg [data-tab="type"]');
    await page.fill("#signDlg .sig-name", "Jane Doe");
    ok(await waitFn(`document.querySelector('#signDlg .sig-preview canvas')`), "type a name: handwritten preview");
    await page.click("#signDlg .td-ok");
    await waitFn(`S.tool === "image" && S.image`);
    await page.mouse.click(...await pageXY(80, 600));
    await waitFn(`PLACE.active`); await page.keyboard.press("Enter");
    await waitFn(`!PLACE.active`);
    ok((await page.evaluate(() => JSON.parse(localStorage.getItem("pdfe.signatures") || "[]").length)) === 2, "two signatures remembered");
    // a saved signature: one click places it (it was blocked by the CSP: fetch() of a data: address)
    const v0 = viol.length;
    await tool("sign");
    await page.waitForSelector("#signDlg .sig-use");
    await page.click("#signDlg .sig-use >> nth=1");
    ok(await waitFn(`S.tool === "image" && S.image && S.image.signature && S.image.w > 10`, 8000), "a saved signature → placed like an image");
    ok(viol.length === v0, "no CSP violation using a saved signature" + (viol.length > v0 ? `: ${viol.slice(v0).join(", ")}` : ""));
    await page.mouse.click(...await pageXY(300, 450));      // inside the window (600 pt is below it at this zoom)
    await waitFn(`PLACE.active`, 5000); await page.keyboard.press("Enter");
    ok(await waitFn(`!PLACE.active && S.tool === "edit"`, 8000), "saved signature added once");
    // forget the first one, then use the one that was second: the right one is placed
    const want = await page.evaluate(() => JSON.parse(localStorage.getItem("pdfe.signatures"))[1].png);
    await tool("sign");
    await page.waitForSelector("#signDlg .sig-del");
    await page.click("#signDlg .sig-del >> nth=0");
    ok((await page.evaluate(() => JSON.parse(localStorage.getItem("pdfe.signatures")).length)) === 1, "forget a signature: one left");
    await page.click("#signDlg .sig-use");
    await waitFn(`S.tool === "image" && S.image && S.image.signature`, 8000);
    const size = await page.evaluate(() => S.image.blob.size);
    ok(size === Math.floor((want.length - want.indexOf(",") - 1) * 3 / 4) - (want.endsWith("==") ? 2 : want.endsWith("=") ? 1 : 0), "after forgetting one, the clicked signature is the one placed");
    await page.keyboard.press("Escape"); await waitFn(`S.tool === "edit"`, 3000);
    await page.evaluate(() => S.dirty = false);

    // ---------------------------------------------------------------- redact: a word everywhere + an area
    await openFresh();
    await tool("redact");
    ok(await waitFn(`!document.querySelector('#redactBar').hidden && S.tool === "redact"`), "Redact: the redaction bar opens");
    await page.fill("#redactBar .rb-word", "2026");
    await page.click("#redactBar .rb-mark");
    ok(await waitFn(`document.querySelectorAll('.redact-mark').length === 2`), "“2026” marked everywhere (2 places)");
    await page.evaluate(() => { const v = document.querySelector("#viewer"); v.scrollTop = 40; }); await sleep(150);   // the area is not under the floating bar
    const a = await pageXY(48, 155), b2 = await pageXY(260, 182);
    await page.mouse.move(...a); await page.mouse.down(); await page.mouse.move(...b2, { steps: 6 }); await page.mouse.up();
    ok(await waitFn(`document.querySelectorAll('.redact-mark').length === 3`) && /3 areas marked/.test(await page.textContent("#redactBar .rb-count")), "an area dragged by hand: 3 marked");
    ok(await find("Blue Harbor Consulting") === 1, "nothing removed before “Apply”");
    await page.click("#redactBar .rb-apply");
    await page.waitForSelector("#modal:not([hidden])");
    await page.click("#modalOk");
    await idle();
    ok(await waitFn(`document.querySelector('#redactBar').hidden && S.tool === "edit"`), "applied: back to Edit text");
    raw = (await exported());
    const txt = textOf(raw);
    ok(!/2026/.test(txt) && !/Blue Harbor/.test(txt) && /NORTHWIND STUDIO/.test(txt) && /Total due/.test(txt), "redacted for good in the saved PDF; the rest is kept");

    // ---------------------------------------------------------------- split / extract
    await openFresh();
    await page.evaluate(async () => { for (let i = 0; i < 3; i++) await pageAction("duplicate", 0); });
    await idle();
    await tool("split");
    await page.waitForSelector("#splitDlg");
    await page.fill('#splitDlg [name="pages"]', "2-3");
    let f = await download(() => page.click("#splitDlg .td-ok"));
    ok(f.name === "demo-invoice p2-3.pdf" && mupdf.Document.openDocument(f.bytes, "application/pdf").countPages() === 2, "extract pages 2-3 → one 2-page PDF: " + f.name);
    await tool("split");
    await page.waitForSelector("#splitDlg");
    await page.check('#splitDlg [value="each"]');
    f = await download(() => page.click("#splitDlg .td-ok"));
    ok(f.name === "demo-invoice.zip" && unzip(f.bytes).length === 4, "one PDF per page → a .zip of 4 PDFs: " + unzip(f.bytes).join(", "));
    await tool("split");
    await page.waitForSelector("#splitDlg");
    await page.fill('#splitDlg [name="pages"]', "1-9");
    await page.click("#splitDlg .td-ok");
    ok(await waitFn(`!document.querySelector('#splitDlg .err').hidden && /1 to 4/.test(document.querySelector('#splitDlg .err').textContent)`), "impossible pages: clear message (" + (await page.textContent("#splitDlg .err")) + ")");
    await page.keyboard.press("Escape");

    // ---------------------------------------------------------------- convert
    await openFresh();
    await tool("convert"); await page.waitForSelector("#convertDlg");
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice.docx" && f.bytes[0] === 0x50 && unzip(f.bytes).includes("word/document.xml"), "PDF → Word (.docx)");
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="png"]');
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice.png" && f.bytes[1] === 0x50, "PDF → PNG (one page: one picture)");
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="txt"]');
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(/NORTHWIND STUDIO/.test(f.bytes.toString()), "PDF → text");
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="md"]');
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice.md" && /^# INVOICE/m.test(f.bytes.toString()) && /\*\*Blue Harbor Consulting\*\*/.test(f.bytes.toString()), "PDF → Markdown (heading, bold)");
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="epub"]');
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice.epub" && f.bytes[0] === 0x50 && f.bytes.slice(30, 38).toString() === "mimetype" && unzip(f.bytes).includes("OEBPS/content.opf") && /<dc:title>INVOICE/.test(f.bytes.toString("latin1")), "PDF → EPUB (mimetype first, table of contents, title)");

    // ---------------------------------------------------------------- protect
    await tool("protect"); await page.waitForSelector("#protectDlg");
    await page.fill('#protectDlg [name="pw"]', "open-sesame"); await page.fill('#protectDlg [name="pw2"]', "open-sesam");
    await page.click("#protectDlg .td-ok");
    ok(await waitFn(`/different/.test(document.querySelector('#protectDlg .err').textContent)`), "two different passwords: refused");
    await page.fill('#protectDlg [name="pw2"]', "open-sesame");
    f = await download(() => page.click("#protectDlg .td-ok"));
    const pd = mupdf.Document.openDocument(f.bytes, "application/pdf");
    ok(pd.needsPassword() && pd.authenticatePassword("open-sesame") > 0, "protected copy: needs the password to open");
    ok(await find("NORTHWIND") === 1 && !(await page.evaluate(() => S.dirty)), "the PDF open in the editor is unchanged");

    // ---------------------------------------------------------------- page numbers, watermark
    await page.evaluate(async () => { await pageAction("duplicate", 0); }); await idle();
    await tool("numbers"); await page.waitForSelector("#numbersDlg");
    await page.selectOption('#numbersDlg [name="format"]', "page");
    await page.click("#numbersDlg .td-ok"); await idle();
    ok(await find("Page 1 of 2") === 1 && await find("Page 2 of 2") === 1, "page numbers: “Page 1 of 2”, “Page 2 of 2”");
    await tool("watermark"); await page.waitForSelector("#watermarkDlg");
    await page.fill('#watermarkDlg [name="text"]', "DRAFT");
    await page.click("#watermarkDlg .td-ok"); await idle();
    ok(await find("DRAFT") === 2, "watermark “DRAFT” on both pages");
    await page.click("#btnUndo"); await idle();
    ok(await find("DRAFT") === 0 && await find("Page 1 of 2") === 1, "undo removes the watermark only");

    // ---------------------------------------------------------------- rotate pages
    await openFresh();
    await page.evaluate(async () => { for (let i = 0; i < 3; i++) await pageAction("duplicate", 0); }); await idle();     // 4 pages
    const rots = () => page.evaluate(() => S.doc.pages.map((p) => p.rotation).join());
    const W0 = await page.evaluate(() => S.doc.pages[0].w);
    await page.evaluate(() => { for (const pg of [0, 1]) MARKS.add(MARKS.newMarkup("arrow", pg, [[100, 100], [200, 150]]), false); });
    const marks = () => page.evaluate(() => MARKS.list.map((m) => [m.page, m.pts.map((q) => q.map((v) => Math.round(v * 10) / 10))]));
    await tool("rotate"); await page.waitForSelector("#rotateDlg");
    await page.check('#rotateDlg [value="odd"]');
    await page.selectOption('#rotateDlg [name="angle"]', "270");
    await page.click("#rotateDlg .td-ok"); await idle();
    ok(await rots() === "270,0,270,0", "rotate: odd pages a quarter to the left → " + await rots());
    const mk = await marks();
    ok(JSON.stringify(mk.find((m) => m[0] === 0)[1]) === JSON.stringify([[100, W0 - 100], [150, W0 - 200]].map((q) => q.map((v) => Math.round(v * 10) / 10))) && JSON.stringify(mk.find((m) => m[0] === 1)[1]) === "[[100,100],[200,150]]", "rotate: the markup of a turned page turns with it (a quarter to the left), the other page's stays: " + JSON.stringify(mk));
    ok(await page.evaluate(() => /Pages turned: 2/.test(document.querySelector("#toast").textContent)), "rotate: the message says 2 pages were turned (Pages turned: 2)");
    await page.click("#btnUndo"); await idle();
    ok(await rots() === "0,0,0,0", "rotate: ONE undo brings both pages back");
    ok(JSON.stringify(await marks()) === JSON.stringify([[0, [[100, 100], [200, 150]]], [1, [[100, 100], [200, 150]]]]), "rotate: …and the markups too (the same undo): " + JSON.stringify(await marks()));
    await tool("rotate"); await page.waitForSelector("#rotateDlg");
    await page.fill('#rotateDlg [name="pages"]', "2-3");
    ok(await page.isChecked('#rotateDlg [value="these"]'), "rotate: typing page numbers selects “These pages”");
    await page.selectOption('#rotateDlg [name="angle"]', "180");
    await page.click("#rotateDlg .td-ok"); await idle();
    ok(await rots() === "0,180,180,0", "rotate: pages 2-3 half a turn → " + await rots());
    await tool("rotate"); await page.waitForSelector("#rotateDlg");
    await page.fill('#rotateDlg [name="pages"]', "9");
    await page.click("#rotateDlg .td-ok");
    ok(await waitFn(`!document.querySelector('#rotateDlg .err').hidden && /1 to 4/.test(document.querySelector('#rotateDlg .err').textContent)`) && await rots() === "0,180,180,0", "rotate: a page that does not exist → clear message, nothing turned");
    await page.keyboard.press("Escape");
    ok(await page.evaluate(() => !document.getElementById("rotateDlg")), "rotate: Esc closes the window");

    // ---------------------------------------------------------------- PDF → pictures: only some pages
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="png"]');
    await page.fill('#convertDlg [name="pages"]', "2, 4");
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice-png.zip" && unzip(f.bytes).join() === "demo-invoice-2.png,demo-invoice-4.png", "PDF → pictures of pages 2 and 4 only: " + unzip(f.bytes).join(", "));
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="jpg"]');
    await page.fill('#convertDlg [name="pages"]', "3");
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice-3.jpg" && f.bytes[0] === 0xff && f.bytes[1] === 0xd8, "PDF → JPEG of page 3 alone: " + f.name);
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="png"]');
    await page.fill('#convertDlg [name="pages"]', "5");
    await page.click("#convertDlg .td-ok");
    ok(await waitFn(`!document.querySelector('#convertDlg .err').hidden && /1 to 4/.test(document.querySelector('#convertDlg .err').textContent)`), "PDF → pictures: a page that does not exist → clear message");
    await page.check('#convertDlg [value="txt"]');
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice.txt", "the pages box is for pictures only: text still converts when it holds a wrong number");
    await tool("convert"); await page.waitForSelector("#convertDlg");
    await page.check('#convertDlg [value="png"]');
    f = await download(() => page.click("#convertDlg .td-ok"));
    ok(f.name === "demo-invoice-png.zip" && unzip(f.bytes).length === 4, "PDF → pictures with the box empty: every page (4)");

    // ---------------------------------------------------------------- remove the password
    await openFresh();
    await tool("unlock");
    ok(await waitFn(`/no password: there is nothing to remove/.test(document.querySelector("#toast").textContent)`), "remove the password: a PDF without one says so");
    await tool("protect"); await page.waitForSelector("#protectDlg");
    await page.fill('#protectDlg [name="pw"]', "open-sesame"); await page.fill('#protectDlg [name="pw2"]', "open-sesame");
    f = await download(() => page.click("#protectDlg .td-ok"));
    await page.evaluate(() => { S.dirty = false; });
    await page.setInputFiles("#fileInput", { name: "locked.pdf", mimeType: "application/pdf", buffer: f.bytes });
    await page.waitForSelector("#modal:not([hidden]) #modalInput:not([hidden])");
    await page.fill("#modalInput", "open-sesame"); await page.click("#modalOk");
    ok(await waitFn(`S.doc && S.doc.name === "locked.pdf" && S.doc.encrypted`), "a protected PDF opens with its password");
    ok(await waitFn(`/no longer asks for it/.test(document.querySelector("#toast").textContent)`), "…and the person is told what is saved no longer asks for it");
    await idle();
    f = await download(() => tool("unlock"));
    const ud = mupdf.Document.openDocument(f.bytes, "application/pdf");
    ok(f.name === "locked (no password).pdf" && !ud.needsPassword() && /NORTHWIND/.test(textOf(f.bytes)), "Remove the password: a copy that opens with no password, text intact: " + f.name);
    ok(!(await page.evaluate(() => S.dirty)), "…and the PDF open in the editor is unchanged");

    // ---------------------------------------------------------------- text tools
    await openFresh();
    await tool("texttools"); await page.waitForSelector("#textToolsDlg");
    ok(await page.evaluate(() => /NORTHWIND STUDIO/.test(document.querySelector("#textToolsDlg .tt-text").value)), "text tools: the text of the open PDF is there");
    await page.fill("#textToolsDlg .tt-text", "Hello world. How are you?\n\nA second paragraph, with don't and well-known words.");
    await waitFn(`document.querySelector("#textToolsDlg .tt-line").textContent.startsWith("Words: 13")`);
    const stat = (k) => page.evaluate((k) => { for (const d of document.querySelectorAll("#textToolsDlg .tt-stats div")) if (d.querySelector("dt").textContent === k) return d.querySelector("dd").textContent; }, k);
    ok(await stat("Words") === "13" && await stat("Sentences") === "3" && await stat("Paragraphs") === "2", "text tools: 13 words, 3 sentences, 2 paragraphs live as you type: " + [await stat("Words"), await stat("Sentences"), await stat("Paragraphs")].join("/"));
    ok(/Words: 13 · Characters: \d+/.test(await page.textContent("#textToolsDlg .tt-line")), "text tools: the line under the box gives the words and characters");
    await page.fill("#textToolsDlg .tt-goalin", "20");
    ok(/Words to go: 7/.test(await page.textContent("#textToolsDlg .tt-goaltxt")), "text tools: word goal 20 → 7 to go");
    await page.fill("#textToolsDlg .tt-find", "world");
    ok(/Found: 1/.test(await page.textContent("#textToolsDlg .tt-found")), "text tools: one 'world'");
    ok(await page.evaluate(() => [...document.querySelectorAll("#textToolsDlg .tt-limits li")].some((l) => /^X \(280\)/.test(l.textContent) && /Characters left/.test(l.textContent))), "text tools: length limits shown");
    await page.click('#textToolsDlg [data-tab="case"]');
    await page.click('#textToolsDlg [data-case="upper"]');
    ok(await page.inputValue("#textToolsDlg .tt-text") === "HELLO WORLD. HOW ARE YOU?\n\nA SECOND PARAGRAPH, WITH DON'T AND WELL-KNOWN WORDS.", "text tools: UPPERCASE");
    await page.click("#textToolsDlg .tt-undo");
    ok((await page.inputValue("#textToolsDlg .tt-text")).startsWith("Hello world."), "text tools: Undo brings the text back");
    await page.click('#textToolsDlg [data-case="snake"]');
    ok((await page.inputValue("#textToolsDlg .tt-text")).split("\n")[0] === "hello_world_how_are_you", "text tools: snake_case, line by line");
    await page.fill("#textToolsDlg .tt-text", "  Text   copied\u00A0from a PDF\nbroken in\nthe middle  \n\n\n\nNew\u200B paragraph  ");
    await page.click('#textToolsDlg [data-tab="clean"]');
    await page.check('#textToolsDlg [name="join"]');
    await page.click("#textToolsDlg .tt-clean");
    ok(await page.inputValue("#textToolsDlg .tt-text") === "Text copied from a PDF broken in the middle\n\nNew paragraph", "text tools: clean up (spaces, joined lines, one empty line, invisible characters): " + JSON.stringify(await page.inputValue("#textToolsDlg .tt-text")));
    f = await download(() => page.click("#textToolsDlg .tt-save"));
    ok(f.name === "demo-invoice.txt" && f.bytes.toString() === "Text copied from a PDF broken in the middle\n\nNew paragraph", "text tools: Save as .txt");
    await page.keyboard.press("Escape");
    ok(await page.evaluate(() => !document.getElementById("textToolsDlg")), "text tools: Esc closes the window");

    // ---------------------------------------------------------------- a PDF from pictures, then OCR
    const png = Buffer.from(await page.evaluate(async () => { const [im] = await call("toImages", "png", 200); return [...im.bytes]; }));
    await page.evaluate(() => { S.dirty = false; });
    await page.setInputFiles("#imagesInput", [{ name: "scan.png", mimeType: "image/png", buffer: png }, { name: "scan2.png", mimeType: "image/png", buffer: png }]);
    ok(await waitFn(`S.doc && S.doc.name === "scan.pdf" && S.doc.pages.length === 2`), "Create a PDF from 2 pictures: a 2-page PDF");
    await idle();
    ok(await find("Harbour Street") === 0, "the scan has no text yet");
    await tool("ocr"); await page.waitForSelector("#ocrDlg");
    ok(/No page of this PDF has text/.test(await page.textContent("#ocrDlg")), "OCR: the scanned pages are detected");
    await page.click("#ocrDlg .td-ok");
    ok(await waitFn(`/searched/.test(document.querySelector('#toast').textContent)`, 120000), "OCR done: " + (await page.textContent("#toast")));
    ok(await find("Harbour Street") === 2, "the scan is now searchable, on both pages");
    ok(/Harbour Street/.test(textOf(await exported())), "…in the saved PDF too (other readers)");

    ok(viol.length === 0, "no security-policy violation " + viol.slice(0, 3).join(" | "));
    ok(errs.length === 0, "no script errors " + errs.slice(0, 3).join(" | "));
  } catch (e) {
    fails++; console.log(`  FAIL [${name}] exception: ${e.message.split("\n")[0]}`);
    await page.screenshot({ path: `/tmp/pdfe-site/tools-${name}-failure.png` }).catch(() => {});
  }
  await browser.close();
  console.log(`  => ${name}: ${fails ? fails + " FAILED" : "ALL OK"}`);
  return fails;
}

let total = 0;
for (const [n, e] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) if (which === "all" || which === n) total += await run(n, e);
console.log(total ? `${total} FAILED` : "ALL BROWSERS OK");
process.exit(total ? 1 : 0);
