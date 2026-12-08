// Filling in a PDF form is free (no Pro): the fields of a real form (SSA-7050-F4, US government) are shown,
// a click ticks and unticks a checkbox, a text field is filled in, and the saved file keeps the values.
// Run: node forms.pw.mjs [url]   (needs: python3 tools/serve.py 8766)
import fs from "node:fs";
import { chromium } from "playwright";
const url = process.argv[2] || "http://127.0.0.1:8766/";
const pdf = new URL("../fixtures/ssa-7050.pdf", import.meta.url).pathname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log(`  ${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
// a real mouse click in the middle of the n-th field of a type on page 2 (the layer is redrawn while scrolling)
const clickField = async (p, type, n = 0) => {
  for (let k = 0; k < 30; k++) {
    const xy = await p.evaluate(([type, n]) => { const d = pageEl(1).querySelectorAll(".ffield.ff-" + type)[n]; if (!d) return null;
      d.scrollIntoView({ block: "center" }); const r = d.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, [type, n]);
    if (xy) { await sleep(250); const again = await p.evaluate(([type, n]) => { const d = pageEl(1).querySelectorAll(".ffield.ff-" + type)[n]; if (!d) return null; const r = d.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }, [type, n]);
      if (again) { await p.mouse.click(...again); return; } }
    await sleep(150);
  }
  throw new Error("no " + type + " field to click");
};
const waitFn = async (p, expr, t = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < t) { try { if (await p.evaluate(`(async () => !!(await (${expr})))()`)) return true; } catch (e) {} await sleep(80); } return false; };
const b = await chromium.launch();
try {
  const c = await b.newContext({ viewport: { width: 1300, height: 900 }, locale: "en-US" });
  await c.addInitScript(() => { localStorage.setItem("pdfe.fontIntroSeen", "1"); localStorage.setItem("pdfe.coachSeen", "1"); });
  await c.route("**/api/**", (r) => r.fulfill({ status: 204, body: "" }));
  const p = await c.newPage(); const errs = []; p.on("pageerror", (e) => errs.push(e.message));
  await p.goto(url);
  await p.waitForFunction(() => document.body.classList.contains("engine-ready"), null, { timeout: 60000 });
  ok(await p.evaluate(() => !(window.PRO && PRO.has("forms"))), "no Pro licence in this browser");
  await p.setInputFiles("#fileInput", pdf);
  ok(await waitFn(p, "S.doc && pageEl(1).dataset.rkey"), "the form opens");
  await p.evaluate(() => pageEl(1).scrollIntoView()); 
  ok(await waitFn(p, "pageEl(1).querySelectorAll('.ffield.ff-checkbox').length === 3"), "the 3 checkboxes of page 2 are shown");
  await clickField(p, "checkbox");
  const checked = () => p.evaluate(() => call("formFields", 1).then((f) => f.filter((x) => x.type === "checkbox").map((x) => x.checked)));
  ok(await waitFn(p, `call("formFields", 1).then((f) => f.find((x) => x.type === "checkbox").checked)`), "a click ticks the box: " + JSON.stringify(await checked()));
  ok(await waitFn(p, "pageEl(1).querySelector('.ffield.ff-checkbox.on')"), "the box is drawn as ticked");
  await clickField(p, "checkbox");
  ok(await waitFn(p, `call("formFields", 1).then((f) => !f.find((x) => x.type === "checkbox").checked)`), "a second click unticks it");
  await clickField(p, "checkbox");
  await waitFn(p, `call("formFields", 1).then((f) => f.find((x) => x.type === "checkbox").checked)`);
  // a text field
  await clickField(p, "text");
  await p.waitForSelector(".ff-input"); await p.keyboard.type("Lozach"); await p.keyboard.press("Enter");
  ok(await waitFn(p, `call("formFields", 1).then((f) => f.some((x) => x.type === "text" && x.value === "Lozach"))`), "a text field is filled in");
  // saved file keeps the values
  const bytes = await p.evaluate(async () => Array.from(await call("export")));
  const out = "/tmp/pdfe-forms-saved.pdf"; fs.writeFileSync(out, Buffer.from(bytes));
  const { PDF } = await import("../../web/lib.js");
  const again = await PDF.open(fs.readFileSync(out));
  const e = Object.values(again).find((v) => v && typeof v.formFields === "function");
  const f = e.formFields(1);
  ok(f.find((x) => x.type === "checkbox").checked && f.some((x) => x.value === "Lozach"), "the saved PDF keeps the ticked box and the text");
  ok(!errs.length, "no script errors " + errs.slice(0, 2).join(" | "));
} catch (x) { fails++; console.log("  FAIL exception: " + x.message.split("\n").slice(0, 8).join(" / ")); }
await b.close();
console.log(`  => forms: ${fails ? fails + " FAILED" : "ALL OK"}`);
process.exit(fails ? 1 : 0);
