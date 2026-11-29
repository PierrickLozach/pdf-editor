// Rev B of the fictional invoice, for the "Compare revisions" tests: an amount changed (2,100.00 -> 2,450.00),
// a line added ("Delivery in March"), the client's street address whited out. Run: node make-revisions.mjs -> rev-b.pdf
import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { Engine } from "../../web/engine.js";
const here = path.dirname(fileURLToPath(import.meta.url)), web = path.join(here, "..", "..", "web");
const e = new Engine({ manifest: JSON.parse(fs.readFileSync(path.join(web, "fonts", "fonts.json"), "utf8")), fetchBytes: async (s) => new Uint8Array(fs.readFileSync(path.join(web, "fonts", s.file))) });
e.open(new Uint8Array(fs.readFileSync(path.join(here, "demo-invoice.pdf"))), "rev-b.pdf");
await e.replaceAll("2,100.00", "2,450.00", true, false);
await e.addText(0, 60, 400, "Delivery in March", {});
await e.erase(0, [40, 160, 200, 190]);
fs.writeFileSync(path.join(here, "rev-b.pdf"), e.export());
console.log("rev-b.pdf written");
