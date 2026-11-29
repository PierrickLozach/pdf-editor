// Markups in the engine (Node): written as standard PDF annotations on save and read back from them on open
// (types, cloudy borders, arrows, text boxes, notes, replies, statuses, measurements with their scale, the page's
// viewport scale); room areas found from a floor plan's walls; the two revisions of a drawing compared.
// Run: node tests/markups.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as mupdf from "../web/vendor/mupdf/mupdf.js";
import { Engine } from "../web/engine.js";

const here = path.dirname(fileURLToPath(import.meta.url)), web = path.join(here, "..", "web");
const mk = () => new Engine({ manifest: JSON.parse(fs.readFileSync(path.join(web, "fonts", "fonts.json"), "utf8")), fetchBytes: async (s) => new Uint8Array(fs.readFileSync(path.join(web, "fonts", s.file))) });
let fails = 0;
const ok = (c, m) => { console.log((c ? "  ok   " : "  FAIL ") + m); if (!c) fails++; };
const fx = (f) => new Uint8Array(fs.readFileSync(path.join(here, "fixtures", f)));
const now = new Date().toISOString();

// 1. written and read back
const e = mk(); e.open(fx("demo-invoice.pdf"), "d.pdf");
const sc = { f: 0.0254 / 72 * 100, unit: "m", label: "1:100", user: true };
const list = [
  { id: "c1", page: 0, type: "cloud", pts: [[50, 300], [250, 400]], color: "#e5322d", width: 2, text: "Check the address", author: "Anne", created: now, status: "completed", statusBy: "Bob", statusDate: now, replies: [{ id: "r1", author: "Bob", date: now, text: "Fixed in Rev B" }] },
  { id: "a1", page: 0, type: "arrow", pts: [[300, 400], [400, 330]], color: "#2563eb", width: 1.5, text: "", author: "Anne", created: now, status: "open", replies: [] },
  { id: "t1", page: 0, type: "text", pts: [[60, 600], [260, 640]], color: "#111827", size: 12, text: "Revised per RFI 12", author: "Anne", created: now, status: "open", replies: [] },
  { id: "n1", page: 0, type: "note", pts: [[520, 40]], color: "#f5b301", text: "Please check this amount", author: "Bob", created: now, status: "rejected", replies: [] },
  { id: "i1", page: 0, type: "ink", pts: [[60, 700], [120, 730]], strokes: [[[60, 700], [80, 730], [120, 710]]], color: "#7c3aed", width: 3, text: "", author: "Anne", created: now, status: "open", replies: [] },
  { id: "l1", page: 0, type: "length", pts: [[60, 500], [360, 500]], color: "#e5322d", width: 1.5, label: "1.06 m", text: "", author: "Anne", created: now, status: "open", replies: [] },
  { id: "p1", page: 0, type: "area", pts: [[60, 560], [300, 560], [300, 690], [60, 690]], color: "#2563eb", fill: "#bfdbfe", opacity: 0.6, label: "2.52 m²", text: "Kitchen", author: "Anne", created: now, status: "open", replies: [] },
];
e.setMarkups(list, { 0: sc });
const out = e.export();
const d = mupdf.Document.openDocument(out, "application/pdf");
const an = d.loadPage(0).getAnnotations();
const types = an.map((a) => a.getType());
ok(["Square", "Line", "FreeText", "Text", "Ink", "Polygon"].every((t) => types.includes(t)), "saved as standard annotations: " + [...new Set(types)].join(", "));
ok(an.some((a) => a.getType() === "Square" && a.getBorderEffect() === "Cloudy"), "the cloud is a cloudy border");
ok(an.some((a) => a.getType() === "Text" && a.getContents() === "Fixed in Rev B" && a.getObject().get("IRT").isIndirect()), "the reply points to its markup (/IRT)");
ok(an.some((a) => a.getObject().get("State") && a.getObject().get("State").asName() === "Completed"), "the status is a /StateModel /Review /State");
ok(an.some((a) => a.getType() === "Line" && a.getObject().get("IT").asName() === "LineDimension" && a.getObject().get("Measure").get("X").get(0).get("U").asString() === "m"), "the length is a dimension line with its scale");
ok(!!d.loadPage(0).getObject().get("VP").get(0).get("Measure"), "the page scale is a viewport (/VP)");
const e2 = mk(); const info = e2.open(out, "d2.pdf");
const back = info.markups;
ok(back.length === 7 && ["cloud", "arrow", "text", "note", "ink", "length", "area"].every((t) => back.some((m) => m.type === t)), "reopened: 7 markups of the same types: " + back.map((m) => m.type).join(","));
const c = back.find((m) => m.type === "cloud");
ok(c.author === "Anne" && c.text === "Check the address" && c.status === "completed" && c.replies.length === 1 && c.replies[0].author === "Bob", "author, comment, status and reply back");
ok(back.find((m) => m.type === "area").text === "Kitchen" && back.find((m) => m.type === "note").status === "rejected", "measurement comment and note status back");
ok(info.scales[0] && info.scales[0].unit === "m" && Math.abs(info.scales[0].f - sc.f) < sc.f * 1e-5, "page scale back");
ok(d.loadPage(0).getAnnotations().length > 7 && mupdf.Document.openDocument(e2.export(), "application/pdf").loadPage(0).getAnnotations().length === an.length, "saved again: the same annotations, none doubled");
ok(e2.pageText(0).every((s) => !/Measurement label/.test(s.text)), "the pages themselves are unchanged by the markups");

// 2. room areas on a floor plan at 1:100 (rooms 6 x 4 m, 3 x 4 m, 9 x 3.5 m; walls 2 pt, doors 0.9 m)
const f = mk(); f.open(fx("floor-plan.pdf"), "plan.pdf");
const M = 28.3465, X = 80, Y = 120, mpp = 0.0254 / 72 * 100;
const area = (x, y) => { const r = f.roomAt(0, X + x * M, Y + y * M, 1 / mpp); return r.open ? null : r.area * mpp * mpp; };
const [a1, a2, a3] = [area(1, 1), area(7.5, 1), area(4, 6)];
ok(a1 > 22.8 && a1 < 23.6, `living room ${a1.toFixed(2)} m² (5.93 × 3.93 = 23.3 inside the walls)`);
ok(a2 > 11.1 && a2 < 11.8, `kitchen ${a2.toFixed(2)} m² (2.93 × 3.93 = 11.5), its door closed`);
ok(a3 > 30 && a3 < 31, `bedroom ${a3.toFixed(2)} m² (8.93 × 3.43 = 30.6), the room name not counted as a wall`);
ok(f.roomAt(0, 30, 30, 0).open === true, "outside the walls: no closed room");

// 3. two revisions
const r = mk(); r.open(fx("rev-b.pdf"), "rev-b.pdf");
r.compareOpen(fx("demo-invoice.pdf"));
const ch = r.compareChanges(0, true), words = r.compareWith("open", false);
ok(ch.regions.length >= 3, `changed regions found: ${ch.regions.length}`);
ok(words.pages[0].added.some((x) => x.text === "Delivery in March") && words.pages[0].removedAt.some((x) => x.text === "2,100.00"), "the words: “Delivery in March” added, “2,100.00” gone");
const ov = r.compareRender(0, 1, "overlay", true);
let red = 0, green = 0;
for (let i = 0; i < ov.pixels.length; i += 4) { const [R, G, B] = [ov.pixels[i], ov.pixels[i + 1], ov.pixels[i + 2]]; if (R > 180 && G < 120 && B < 120) red++; if (G > 100 && R < 80 && B < 80) green++; }
ok(red > 50 && green > 50, `overlay: red (removed) ${red} px, green (new) ${green} px`);

// 4. a certificate page
const s = mk(); s.open(fx("demo-invoice.pdf"), "s.pdf");
await s.appendCertificate("Electronic signature certificate", [["Signed by", "Carl Client"], ["Signed on (server time)", "2026-11-29 08:00:00 UTC"]]);
const sd = mupdf.Document.openDocument(s.export(), "application/pdf");
ok(sd.countPages() === 2 && /Carl Client/.test(sd.loadPage(1).toStructuredText().asText()), "certificate page added at the end");

console.log(fails ? `${fails} FAILED` : "all ok");
process.exit(fails ? 1 : 0);
