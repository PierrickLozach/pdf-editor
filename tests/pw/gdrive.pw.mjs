// Google Drive in the editor, with Google's services simulated (no Google account in tests): the Drive button
// appears only once the site is set up (google.json); Open from Google Drive downloads the picked file and opens
// it; Save writes it back into the same Drive file; "Save as a new file" uploads it into the chosen folder.
// Without google.json, no Google address is ever contacted.
// Run: node gdrive.pw.mjs [chromium|firefox|webkit|all] [url]
import fs from "node:fs";
import { chromium, firefox, webkit } from "playwright";

const which = process.argv[2] || "all", URL0 = process.argv[3] || "http://127.0.0.1:8766/";
const pdf = fs.readFileSync(new URL("../fixtures/demo-invoice.pdf", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let total = 0;
setTimeout(() => { console.log("TIMEOUT"); process.exit(2); }, 240000);
const FAKE_GSI = `window.google = window.google || {}; google.accounts = { oauth2: { initTokenClient(c) { return { requestAccessToken() { window.__tokens = (window.__tokens || 0) + 1; setTimeout(() => c.callback({ access_token: "tok-" + window.__tokens, expires_in: 3600 }), 10); } }; } } };`;
const FAKE_GAPI = `window.gapi = { load(name, o) {
  class V { constructor(id) { this.id = id; } setMimeTypes(m) { this.mime = m; return this; } setIncludeFolders() { return this; } setSelectFolderEnabled() { return this; } }
  class B { addView(v) { this.v = v; return this; } setOAuthToken(t) { this.t = t; return this; } setDeveloperKey(k) { this.k = k; return this; } setAppId(a) { this.a = a; return this; }
    setTitle() { return this; } setLocale() { return this; } setOrigin() { return this; } setCallback(c) { this.c = c; return this; }
    build() { const b = this; return { setVisible() { window.__picker = { view: b.v.id, mime: b.v.mime, token: b.t, key: b.k, app: b.a };
      setTimeout(() => b.c(b.v.id === "folders" ? { action: "picked", docs: [{ id: "folder9", name: "Quotes", mimeType: "application/vnd.google-apps.folder" }] } : { action: "picked", docs: [{ id: "file1", name: "quote.pdf", mimeType: "application/pdf" }] }), 20); } }; } }
  google.picker = { ViewId: { DOCS: "docs", FOLDERS: "folders" }, DocsView: V, PickerBuilder: B, Action: { PICKED: "picked", CANCEL: "cancel" } };
  o.callback(); } };`;

for (const [name, engine] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  if (which !== "all" && which !== name) continue;
  let fails = 0;
  const ok = (c, m) => { console.log(`  ${c ? "ok  " : "FAIL"} [${name}] ${m}`); if (!c) fails++; };
  const browser = await engine.launch();
  try {
    // 1. not set up: no button, no Google request
    {
      const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 } });
      const seen = [];
      ctx.on("request", (r) => { if (/google/.test(new URL(r.url()).hostname)) seen.push(r.url()); });
      const page = await ctx.newPage();
      await page.goto(URL0);
      await page.waitForFunction(() => document.body.classList.contains("engine-ready"), null, { timeout: 60000 });
      await page.evaluate(() => GDRIVE.ready);
      ok(!(await page.$("#btnDrive")) && !(await page.$("#btnDrive2")) && !seen.length, "site not set up for Drive: no Drive button, no request to Google");
      await ctx.close();
    }
    // 2. set up (google.json), Google simulated
    // Google is simulated with routes: WebKit cannot route the requests of a page a service worker controls
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 860 }, bypassCSP: true, serviceWorkers: "block" });
    await ctx.addInitScript(() => { localStorage.setItem("pdfe.fontIntroSeen", "1"); localStorage.setItem("pdfe.coachSeen", "1"); window.PDFE_STATS_TEST = 1; });
    await ctx.route("**/google.json", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ clientId: "123-abc.apps.googleusercontent.com", apiKey: "AIzaTEST", appId: "123" }) }));
    await ctx.route("https://accounts.google.com/gsi/client", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_GSI }));
    await ctx.route("https://apis.google.com/js/api.js", (r) => r.fulfill({ contentType: "text/javascript", body: FAKE_GAPI }));
    const uploads = [];
    await ctx.route("https://www.googleapis.com/**", async (r) => {
      const req = r.request(), u = new URL(req.url()), auth = req.headers()["authorization"];
      if (!/^Bearer tok-/.test(auth || "")) return r.fulfill({ status: 401, body: "{}" });
      if (req.method() === "GET" && u.pathname === "/drive/v3/files/file1" && u.searchParams.get("alt") === "media") return r.fulfill({ contentType: "application/pdf", body: pdf });
      if (req.method() === "PATCH" && u.pathname === "/upload/drive/v3/files/file1") { uploads.push({ kind: "update", size: req.postDataBuffer().length, head: req.postDataBuffer().slice(0, 5).toString() }); return r.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "file1" }) }); }
      if (req.method() === "POST" && u.pathname === "/upload/drive/v3/files") { const b = req.postDataBuffer().toString("latin1"); uploads.push({ kind: "new", meta: JSON.parse(b.split("\r\n\r\n")[1].split("\r\n")[0]), pdf: b.includes("%PDF") }); return r.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "file2", name: "quote.pdf", mimeType: "application/pdf" }) }); }
      return r.fulfill({ status: 404, body: "{}" });
    });
    const page = await ctx.newPage();
    const errs = []; page.on("pageerror", (e) => errs.push(e.message));
    await page.goto(URL0);
    await page.waitForFunction(() => document.body.classList.contains("engine-ready"), null, { timeout: 60000 });
    ok(await page.waitForSelector("#btnDrive2", { timeout: 10000 }).then(() => true, () => false), "set up: “Open from Google Drive” on the start screen, a Drive button in the toolbar");
    await page.click("#btnDrive2");
    ok(await page.waitForFunction(() => S.doc && S.doc.name === "quote.pdf" && S.driveFile && S.driveFile.id === "file1", null, { timeout: 20000 }).then(() => true, () => false), "the picked Drive file opens in the editor");
    const pk = await page.evaluate(() => window.__picker);
    ok(pk && pk.key === "AIzaTEST" && pk.app === "123" && /^tok-/.test(pk.token) && /application\/pdf/.test(pk.mime), "Google's picker gets the site's key and project, the person's token, PDFs, Word and LibreOffice files");
    await page.evaluate(async () => { applyInfo(await call("addText", 0, 60, 760, "Approved", {})); });
    await page.keyboard.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
    ok(await page.waitForFunction(() => !S.dirty, null, { timeout: 10000 }).then(() => true, () => false) && uploads.some((u) => u.kind === "update" && u.head === "%PDF-"), "Save (⌘S) writes the PDF back into the same Drive file");
    await page.click("#btnDrive");
    await page.click('#driveMenu [data-a="saveas"]');
    await sleep(800);
    const nw = uploads.find((u) => u.kind === "new");
    ok(nw && nw.pdf && nw.meta.name === "quote.pdf" && nw.meta.parents[0] === "folder9", "Save as a new file in Google Drive: uploaded into the chosen folder");
    ok(await page.evaluate(() => window.__tokens === 1), "one Google sign-in for the whole session (the token stays in this tab's memory)");
    ok(!errs.length, "no script errors" + (errs.length ? ": " + errs.join(" | ") : ""));
    await ctx.close();
  } catch (e) { ok(false, "crashed: " + e.message.split("\n").slice(0, 4).join(" / ")); }
  await browser.close();
  total += fails;
}
console.log(total ? `${total} FAILED` : "all ok");
process.exit(total ? 1 : 0);
