// Mark up, measure, comments register, compare revisions, merge, the app's file handling, Google Drive (simulated):
// real pointer drags and clicks in Chrome, Firefox and Safari's engine; every saved PDF is checked with MuPDF in Node.
// Run: node markup.pw.mjs [chromium|firefox|webkit|all] [url]   (default: the editor served by tools/serve.py on 8766)
import fs from "node:fs";
import { chromium, firefox, webkit } from "playwright";
import * as mupdf from "../../web/vendor/mupdf/mupdf.js";

const which = process.argv[2] || "all", URL0 = process.argv[3] || "http://127.0.0.1:8766/";
const fx = (f) => new URL("../fixtures/" + f, import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let total = 0;
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 300000 * (which === "all" ? 3 : 1));

for (const [name, engine] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  if (which !== "all" && which !== name) continue;
  let fails = 0;
  const ok = (c, m) => { console.log(`  ${c ? "ok  " : "FAIL"} [${name}] ${m}`); if (!c) fails++; };
  const browser = await engine.launch();
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "en-US", acceptDownloads: true, bypassCSP: false });
  await ctx.addInitScript(() => { localStorage.setItem("pdfe.fontIntroSeen", "1"); localStorage.setItem("pdfe.coachSeen", "1"); localStorage.setItem("pdfe.author", "Pierrick"); window.PDFE_STATS_TEST = 1; window.showSaveFilePicker = undefined; });
  const page = await ctx.newPage();
  const errs = [], viol = [];
  page.on("pageerror", (e) => errs.push(e.message));
  await ctx.exposeFunction("__v", (x) => viol.push(x));
  await ctx.addInitScript(() => document.addEventListener("securitypolicyviolation", (e) => window.__v(`${e.violatedDirective} ${e.blockedURI}`)));
  const waitFn = async (expr, timeout = 30000, arg) => { const t0 = Date.now(); while (Date.now() - t0 < timeout) { try { if (await page.evaluate(expr, arg)) return true; } catch (e) {} await sleep(80); } return false; };
  const idle = () => waitFn(() => !document.body.classList.contains("busy"));
  const open = async (f) => { await page.evaluate(() => { S.dirty = false; }); await page.setInputFiles("#fileInput", fx(f)); await waitFn((n) => S.doc && S.doc.name === n && pageEl(0).dataset.rkey, 30000, f); await idle(); };
  /** Screen point of a page point, the page scrolled so it is visible. */
  const at = (x, y, pg = 0) => page.evaluate(([x, y, pg]) => {
    const v = $("#viewer"), el = pageEl(pg);
    v.scrollTop = Math.max(0, el.offsetTop + y * S.zoom - v.clientHeight / 2);
    const r = el.getBoundingClientRect();
    return [r.left + x * S.zoom, r.top + y * S.zoom];
  }, [x, y, pg]);
  const drag = async (tool, a, b) => {
    await page.click(`#markBar .mb-tool[data-mk="${tool}"]`);
    const p = await at(...a), q = await page.evaluate(([x, y]) => { const r = pageEl(0).getBoundingClientRect(); return [r.left + x * S.zoom, r.top + y * S.zoom]; }, b);
    await page.mouse.move(...p); await page.mouse.down(); await page.mouse.move((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, { steps: 4 }); await page.mouse.move(...q, { steps: 4 }); await page.mouse.up();
    await sleep(60);
  };
  const exported = async () => Buffer.from(await page.evaluate(async () => { const b = await call("export"); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); }), "base64");
  const annots = (buf) => { const d = mupdf.Document.openDocument(buf, "application/pdf"); const out = []; for (let i = 0; i < d.countPages(); i++) for (const a of d.loadPage(i).getAnnotations()) out.push({ page: i, type: a.getType(), text: a.getContents(), author: a.getAuthor(), o: a.getObject() }); return out; };
  const download = async (fn) => { const [d] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), fn()]); return { name: d.suggestedFilename(), bytes: fs.readFileSync(await d.path()) }; };

  try {
    await page.goto(URL0);
    await waitFn(() => document.body.classList.contains("engine-ready"), 60000);
    await open("demo-invoice.pdf");
    await page.evaluate(() => setZoom(1));

    /* ---------------------------------------------------------------- mark up */
    await page.click('[data-tool="markup"]');
    ok(await page.isVisible("#markBar"), "Mark up: the tool bar shows");
    await drag("cloud", [60, 230], [300, 290]);
    await drag("arrow", [350, 400], [450, 330]);
    await drag("rect", [60, 420], [200, 480]);
    await drag("ellipse", [230, 420], [330, 480]);
    await drag("line", [60, 500], [200, 500]);
    await page.click('#markBar .mb-tool[data-mk="pen"]');
    { const p = await at(400, 450); await page.mouse.move(...p); await page.mouse.down(); for (let k = 1; k <= 8; k++) await page.mouse.move(p[0] + k * 8, p[1] + (k % 2 ? 10 : -6)); await page.mouse.up(); }
    await drag("text", [60, 600], [260, 640]);
    await page.keyboard.type("Revised per RFI 12");
    await page.click('#markBar .mb-tool[data-mk="select"]');
    await page.mouse.click(...(await at(560, 790)));
    await page.click('#markBar .mb-tool[data-mk="note"]');
    await page.mouse.click(...(await at(520, 230)));
    ok(await waitFn(() => COMMENTS.isOpen() && document.activeElement && document.activeElement.classList.contains("cm-text")), "a note opens its comment in the Comments panel");
    await page.keyboard.type("Please check this amount");
    await page.evaluate(() => document.activeElement.blur());
    const r1 = await page.evaluate(() => document.querySelector("#commentsPanel .cm-list").innerHTML.length); await sleep(700);
    ok(await page.evaluate(() => MARKS.list.find((m) => m.type === "note").text === "Please check this amount"), "the note's comment is kept");
    // a cloud drawn point by point
    await page.click('#markBar .mb-tool[data-mk="cloud"]');
    for (const q of [[330, 520], [500, 520], [520, 590], [340, 600]]) { await page.mouse.click(...(await at(...q))); await sleep(40); }
    await page.keyboard.press("Enter");
    await sleep(100);
    const types = await page.evaluate(() => MARKS.list.map((m) => m.type).sort().join(","));
    ok(types === "arrow,cloud,cloudpoly,ellipse,ink,line,note,rect,text", "9 markups drawn with the pointer: " + types);
    ok(await page.evaluate(() => MARKS.list.find((m) => m.type === "text").text === "Revised per RFI 12" && MARKS.list.every((m) => m.author === "Pierrick")), "text box typed in place; every markup carries the author's name");
    ok(await page.evaluate(() => document.querySelectorAll("#pages .page svg.mk-svg .mk-items .mk").length === 9 && !!document.querySelector(".mk path[d*='A']")), "drawn over the page as vector shapes (the clouds with scallops)");
    // select, move, restyle, delete, undo
    const before = await page.evaluate(() => MARKS.list.find((m) => m.type === "rect").pts[0].slice()), z = await page.evaluate(() => S.zoom);
    await page.click('#markBar .mb-tool[data-mk="select"]');
    { const p = await at(130, 420); await page.mouse.move(...p); await page.mouse.down(); await page.mouse.move(p[0] + 20, p[1] + 10, { steps: 5 }); await page.mouse.move(p[0] + 40, p[1] + 30, { steps: 5 }); await page.mouse.up(); }
    const after = await page.evaluate(() => MARKS.list.find((m) => m.type === "rect").pts[0].slice());
    ok(Math.abs(after[0] - before[0] - 40 / z) < 2 && Math.abs(after[1] - before[1] - 30 / z) < 2, `a drag moves the selected markup (${before} -> ${after})`);
    await page.click('#markBar .mb-color[data-c="#2563eb"]');
    ok(await page.evaluate(() => MARKS.list.find((m) => m.type === "rect").color === "#2563eb"), "a colour applies to the selected markup");
    await page.keyboard.press("Delete");
    ok(await page.evaluate(() => !MARKS.list.some((m) => m.type === "rect")), "Delete removes it");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    ok(await page.evaluate(() => MARKS.list.some((m) => m.type === "rect" && m.color === "#2563eb")), "⌘Z brings it back");
    await page.click("#btnUndo");
    ok(await page.evaluate(() => MARKS.list.find((m) => m.type === "rect").color === "#e5322d"), "Undo goes back one more step (its colour)");
    await page.click("#btnRedo");
    // undo across a page edit and markups
    await page.evaluate(async () => { applyInfo(await call("addText", 0, 60, 760, "Page edit", {})); });
    await page.evaluate(() => MARKS.add(MARKS.newMarkup("rect", 0, [[400, 700], [500, 760]]), false));
    await page.click("#btnUndo"); await idle();
    const s1 = await page.evaluate(() => [MARKS.list.length, S.doc.canUndo]);
    await page.click("#btnUndo"); await idle();
    const txt = await page.evaluate(async () => (await call("find", "Page edit")).length);
    ok(s1[0] === 9 && txt === 0, "one history for markups and page edits: undone in the order they were made");
    await page.click("#btnRedo"); await idle(); await page.click("#btnRedo"); await idle();
    ok(await page.evaluate(async () => MARKS.list.length === 10 && (await call("find", "Page edit")).length === 1), "and redone in order");

    /* ---------------------------------------------------------------- saved as PDF annotations */
    let saved = await exported();
    let an = annots(saved);
    const sub = an.filter((a) => !(a.type === "Text" && a.o.get("IRT") && !a.o.get("IRT").isNull())).map((a) => a.type).sort().join(",");
    ok(sub === "Circle,FreeText,Ink,Line,Line,Polygon,Square,Square,Square,Text", "saved as standard annotations: " + sub);
    ok(an.some((a) => a.type === "Square" && a.o.get("BE").get("S").asName() === "C"), "clouds are cloudy borders (/BE /S /C), as Acrobat and Bluebeam draw them");
    ok(an.some((a) => a.type === "FreeText" && a.text === "Revised per RFI 12") && an.some((a) => a.type === "Text" && a.text === "Please check this amount") && an.every((a) => a.author === "Pierrick"), "text box, note and author saved");

    /* ---------------------------------------------------------------- measure */
    await open("floor-plan.pdf");
    await page.evaluate(() => setZoom(1));
    await page.click('[data-tool="markup"]');
    await page.click("#markBar .mb-scale");
    await page.waitForSelector("#scaleDlg");
    await page.selectOption('#scaleDlg select[name="ratio"]', "100");
    await page.selectOption('#scaleDlg select[name="unit"]', "m");
    await page.click("#scaleDlg .td-ok");
    ok(await page.evaluate(() => MARKS.pageScale(0).label === "1:100" && /1:100/.test($("#markBar .mb-scale").textContent)), "scale 1:100 set for the page");
    const M = 28.3465, X0 = 80, Y0 = 120;
    await drag("length", [X0, Y0 + 9 * M], [X0 + 5 * M, Y0 + 9 * M]);
    const len = await page.evaluate(() => MARKS.valueOf(MARKS.list.find((m) => m.type === "length")));
    ok(/^5[.,]0\d m$/.test(len) || /^4[.,]9\d m$/.test(len), "the 5 m scale bar measures " + len);
    await page.click('#markBar .mb-tool[data-mk="room"]');
    await page.mouse.click(...(await at(X0 + 1 * M, Y0 + 1 * M)));
    ok(await waitFn(() => MARKS.list.some((m) => m.type === "area"), 15000), "a click inside the living room finds its outline");
    const area = await page.evaluate(() => parseFloat(MARKS.valueOf(MARKS.list.find((m) => m.type === "area")).replace(",", ".")));
    ok(area > 22.8 && area < 23.6, `its area: ${area} m² (6 × 4 m to the walls' centres, 5.93 × 3.93 = 23.3 m² inside)`);
    await page.mouse.click(...(await at(X0 + 7.5 * M, Y0 + 1 * M)));
    await waitFn(() => MARKS.list.filter((m) => m.type === "area").length === 2, 15000);
    const k2 = await page.evaluate(() => parseFloat(MARKS.valueOf(MARKS.list.filter((m) => m.type === "area")[1]).replace(",", ".")));
    ok(k2 > 11.1 && k2 < 11.8, `kitchen, through its door opening closed: ${k2} m²`);
    await page.click('#markBar .mb-tool[data-mk="area"]');
    for (const q of [[X0, Y0 + 4 * M], [X0 + 9 * M, Y0 + 4 * M], [X0 + 9 * M, Y0 + 7.5 * M], [X0, Y0 + 7.5 * M]]) { await page.mouse.click(...(await at(...q))); await sleep(40); }
    await page.mouse.click(...(await at(X0, Y0 + 4 * M)));
    const a3 = await page.evaluate(() => parseFloat(MARKS.valueOf(MARKS.list.filter((m) => m.type === "area").pop()).replace(",", ".")));
    ok(Math.abs(a3 - 31.5) < 0.3, `an area clicked corner by corner: ${a3} m² (9 × 3.5 = 31.5)`);
    saved = await exported();
    an = annots(saved);
    const meas = an.filter((a) => a.o.get("Measure") && !a.o.get("Measure").isNull());
    ok(meas.length === 4 && an.some((a) => a.type === "Line" && /m$/.test(a.text.split("\n")[0])), "measurements saved with their scale (/Measure) and value");
    const d2 = mupdf.Document.openDocument(saved, "application/pdf");
    ok(!!d2.loadPage(0).getObject().get("VP").get(0).get("Measure"), "the page's scale saved as a viewport (/VP), as CAD drawings carry it");
    // reopened: the markups and the scale come back, editable
    fs.writeFileSync("/tmp/pdfe-markups.pdf", saved);
    await page.evaluate(() => { S.dirty = false; });
    await page.setInputFiles("#fileInput", "/tmp/pdfe-markups.pdf");
    await waitFn(() => S.doc && S.doc.name === "pdfe-markups.pdf");
    ok(await page.evaluate(() => MARKS.list.length === 4 && MARKS.pageScale(0).unit === "m" && MARKS.list.filter((m) => m.type === "area").length === 3), "reopened: the 4 measurements and the page scale are back, as markups");

    /* ---------------------------------------------------------------- comments register */
    await open("demo-invoice.pdf");
    await page.evaluate(() => { for (const [i, txt] of [[0, "Address is wrong"], [1, "Amount should be 2,450.00"]]) MARKS.add(MARKS.newMarkup("cloud", 0, [[60, 100 + i * 120], [300, 160 + i * 120]], { text: txt }), false); });
    await page.evaluate(() => COMMENTS.show());
    ok(await waitFn(() => document.querySelectorAll("#commentsPanel .cm-item").length === 2), "Comments: the register lists every markup");
    await page.click("#commentsPanel .cm-item .cm-row");
    await page.fill("#commentsPanel .cm-item.open .cm-reply-in", "Fixed in Rev B");
    await page.keyboard.press("Enter");
    await page.selectOption("#commentsPanel .cm-item.open .cm-st select", "completed");
    ok(await page.evaluate(() => { const m = MARKS.list.find((x) => x.text === "Address is wrong"); return m.replies.length === 1 && m.replies[0].text === "Fixed in Rev B" && m.status === "completed"; }), "a reply and a status (Completed)");
    await page.selectOption("#commentsPanel .cm-status", "completed");
    ok(await page.evaluate(() => document.querySelectorAll("#commentsPanel .cm-item").length === 1), "filter by status");
    await page.selectOption("#commentsPanel .cm-status", "all");
    await page.click("#commentsPanel .cm-export");
    const x = await download(() => page.click('#commentsPanel .cm-menu [data-x="xlsx"]'));
    const xs = x.bytes.toString("latin1");
    ok(/\.xlsx$/.test(x.name) && x.bytes.slice(0, 2).toString() === "PK" && xs.includes("xl/worksheets/sheet1.xml") && xs.includes("Fixed in Rev B") && xs.includes("Address is wrong"), "exported to Excel (.xlsx) with comments and replies: " + x.name);
    await page.click("#commentsPanel .cm-export");
    const c = await download(() => page.click('#commentsPanel .cm-menu [data-x="csv"]'));
    ok(/\.csv$/.test(c.name) && c.bytes.toString("utf8").includes("Completed") && c.bytes.toString("utf8").split("\n").length >= 3, "and to CSV");
    an = annots(await exported());
    ok(an.some((a) => a.type === "Text" && a.text === "Fixed in Rev B" && a.o.get("IRT")) && an.some((a) => a.o.get("StateModel") && a.o.get("State").asName() === "Completed"), "replies and status saved the Acrobat way (/IRT, /StateModel /Review)");
    await page.evaluate(() => COMMENTS.close());

    /* ---------------------------------------------------------------- compare revisions */
    await page.evaluate(() => { MARKS.list = []; MARKS.redraw(); S.dirty = false; });
    await page.setInputFiles("#fileInput", fx("rev-b.pdf"));
    await waitFn(() => S.doc && S.doc.name === "rev-b.pdf" && pageEl(0).dataset.rkey);
    await page.click("#btnTools"); await page.click('#toolsMenu [data-k="compare"]');
    await page.waitForSelector("#cmpDlg");
    const fc = page.waitForEvent("filechooser");
    await page.click("#cmpDlg .td-ok");
    await (await fc).setFiles(fx("demo-invoice.pdf"));
    ok(await waitFn(() => document.querySelector(".cmp-draft") && !document.querySelector(".cmp-draft").disabled, 30000), "Compare: the changes are found" + (await page.evaluate(() => document.querySelector(".cmp-draft") ? "" : ` (view: ${!!document.getElementById("cmpView")}, toast: ${$("#toast").textContent}, dlg: ${!!document.getElementById("cmpDlg")})`)));
    const items = await page.evaluate(() => [...document.querySelectorAll(".cmp-item")].map((x) => x.textContent));
    ok(items.some((s) => /“2,100.00” changed to “2,450.00”/.test(s)) && items.some((s) => /Added: “Delivery in March”/.test(s)), "changes listed with the words: " + items.join(" | "));
    const px = await page.evaluate(() => { const c = document.querySelector(".cmp-page canvas"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let red = 0, green = 0; for (let i = 0; i < d.length; i += 4) { if (d[i] > 180 && d[i + 1] < 120 && d[i + 2] < 120) red++; if (d[i + 1] > 100 && d[i] < 80 && d[i + 2] < 80) green++; } return [red, green]; });
    ok(px[0] > 50 && px[1] > 50, `overlay: red for removed (${px[0]} px), green for new (${px[1]} px)`);
    await page.click('.cmp-seg [data-m="side"]');
    ok(await waitFn(() => document.querySelectorAll(".cmp-row:first-child .cmp-page").length === 2), "side by side: Rev A and Rev B");
    await page.click(".cmp-draft");
    await page.waitForSelector(".cmp-drafts textarea");
    await page.click(".tool-dlg .td-ok");
    ok(await waitFn(() => !document.getElementById("cmpView") && MARKS.list.length >= 3 && MARKS.list.every((m) => m.type === "cloud" && m.status === "open" && m.text)), "drafted review comments become clouds with a comment each, status Open");

    /* ---------------------------------------------------------------- merge */
    await page.evaluate(() => { S.dirty = false; });
    await page.click("#btnTools"); await page.click('#toolsMenu [data-k="merge"]');
    const ch = await page.waitForEvent("filechooser");
    await ch.setFiles([fx("demo-invoice.pdf"), fx("floor-plan.pdf")]);
    await page.waitForSelector("#mergeDlg .merge-list li[data-i='2']");
    await page.click("#mergeDlg li[data-i='2'] .mg-up");
    const order = await page.evaluate(() => [...document.querySelectorAll("#mergeDlg .mg-name")].map((x) => x.textContent.split(" ")[0]));
    ok(order.join(",") === "rev-b.pdf,floor-plan.pdf,demo-invoice.pdf", "Merge: put in order: " + order.join(", "));
    await page.click("#mergeDlg .td-ok");
    ok(await waitFn(() => S.doc && S.doc.name === "merged.pdf" && S.doc.pages.length === 3), "merged into one 3-page PDF, opened in the editor");
    ok(await page.evaluate(() => MARKS.list.length >= 3 && MARKS.list.every((m) => m.page === 0)), "the open PDF's markups came along, on its page");
    const mt = mupdf.Document.openDocument(await exported(), "application/pdf");
    ok(/Living room/.test(mt.loadPage(1).toStructuredText().asText()) && /NORTHWIND/.test(mt.loadPage(2).toStructuredText().asText()), "pages in the chosen order");

    /* ---------------------------------------------------------------- the app: a PDF double-clicked on the computer */
    ok(await page.evaluate(() => typeof INSTALL.help === "function" && !!document.getElementById("btnInstall")), "start screen offers “Install as an app”, with how to make it the PDF app");
    {
      // the installed app receives the double-clicked file from the system (launchQueue): simulated here
      const p2 = await ctx.newPage();
      await p2.addInitScript(() => { Object.defineProperty(window, "launchQueue", { configurable: true, value: { setConsumer(fn) { window.__launch = fn; } } }); });
      await p2.goto(URL0);
      await p2.waitForFunction(() => document.body.classList.contains("engine-ready"), null, { timeout: 60000 });
      const b64 = fs.readFileSync(fx("floor-plan.pdf")).toString("base64");
      await p2.evaluate((b64) => { const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); const h = { kind: "file", name: "floor-plan.pdf", getFile: async () => new File([bytes], "floor-plan.pdf", { type: "application/pdf" }) }; window.__launch({ files: [h] }); }, b64);
      ok(await p2.waitForFunction(() => S.doc && S.doc.name === "floor-plan.pdf", null, { timeout: 20000 }).then(() => true, () => false), "a PDF opened with the installed app (double-click) opens in the editor");
      await p2.close();
    }

    ok(!errs.length, "no script errors" + (errs.length ? ": " + errs.join(" | ") : ""));
    ok(!viol.length, "no security-policy violation" + (viol.length ? ": " + viol.join(" | ") : ""));
  } catch (e) { ok(false, "crashed: " + e.message.split("\n").slice(0, 6).join(" / ")); }
  await browser.close();
  total += fails;
}
console.log(total ? `${total} FAILED` : "all ok");
process.exit(total ? 1 : 0);
