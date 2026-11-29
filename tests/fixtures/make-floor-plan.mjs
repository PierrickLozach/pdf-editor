// A fictional floor plan at 1:100 for the measuring tests: three rooms (walls 2 pt wide, door openings of
// 0.9 m = 25.5 pt), room names, and a 5 m scale bar. Run: node make-floor-plan.mjs  -> floor-plan.pdf
import fs from "node:fs";
import * as mupdf from "../../web/vendor/mupdf/mupdf.js";
const doc = new mupdf.PDFDocument();
const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
const res = doc.addObject({ Font: { F1: font } });
// 1 m at 1:100 = 10 mm on paper = 28.3465 pt. Living room 6 x 4 m, kitchen 3 x 4 m, bedroom 9 x 3.5 m.
const m = 28.3465, X = 80, Y = 120;
const P = (x, y) => `${(X + x * m).toFixed(2)} ${(842 - (Y + y * m)).toFixed(2)}`;
const seg = (a, b) => `${P(...a)} m ${P(...b)} l S`;
const walls = [
  seg([0, 0], [9, 0]), seg([9, 0], [9, 7.5]), seg([9, 7.5], [0, 7.5]), seg([0, 7.5], [0, 0]),
  seg([6, 0], [6, 1.5]), seg([6, 2.4], [6, 4]),              // living | kitchen, with a door
  seg([0, 4], [2, 4]), seg([2.9, 4], [9, 4]),                 // living+kitchen | bedroom, with a door
];
const text = (s, x, y, size = 10) => `BT /F1 ${size} Tf ${P(x, y)} Td (${s}) Tj ET`;
const content = ["2 w 0 0 0 RG", ...walls, text("Living room", 2.2, 2), text("Kitchen", 6.9, 2), text("Bedroom", 3.8, 5.8),
  "1 w", seg([0, 9], [5, 9]), seg([0, 8.8], [0, 9.2]), seg([5, 8.8], [5, 9.2]), text("5 m", 2.2, 8.7, 9), text("Scale 1:100", 0, 10, 9)].join("\n");
doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, content));
fs.writeFileSync(new URL("floor-plan.pdf", import.meta.url), doc.saveToBuffer("compress").asUint8Array());
console.log("floor-plan.pdf written");
