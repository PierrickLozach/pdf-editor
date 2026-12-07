/* PDF Editor - browser engine (MuPDF.js).
 *
 * Runs in a Web Worker in the browser, and in Node.js for tests.
 * Coordinates: everything the UI sees is in the *display* frame of a page
 * (rotation applied, y down, origin at the top-left corner), which is MuPDF's
 * own page space. Content is written to the PDF in its user space through the
 * inverse of the page transform, so rotated pages need no special case.
 *
 * Text replacement = real removal of the glyphs (redaction of text only; images
 * and vector graphics are left untouched) + new text drawn at the same baseline,
 * size, colour and alignment, with the best font available:
 *   1. the same font installed on the computer (Chrome/Edge, when allowed),
 *   2. the font embedded in the PDF, when it has every character needed,
 *   3. a bundled metric-compatible font (same widths: Liberation, Carlito, Caladea),
 *   4. a generic bundled font.
 */
import * as mupdf from "./vendor/mupdf/mupdf.js";
import { readFontFile } from "./fontfile.js";
export { readFontFile };

export class EditError extends Error {}

// MuPDF reports problems it repairs by itself ("bogus font ...") as warnings: keep them out of the error log.
try { mupdf.setLog({ warning: () => {}, error: (m) => console.warn("mupdf:", m) }); } catch (e) { /* older library */ }

const NORM_MAP = { "\u00ad": "-", "\u00a0": " ", "\u2007": " ", "\u202f": " " };
const norm = (s) => s.replace(/[\u00ad\u00a0\u2007\u202f]/g, (c) => NORM_MAP[c]);
const isSpace = (c) => /\s/.test(c);
const DIR_TO_ROT = { "1,0": 0, "0,-1": 90, "-1,0": 180, "0,1": 270 };
const MAX_UNDO = 40;
const MAX_UNDO_BYTES = 250 * 1024 * 1024;

/* ------------------------------------------------------------------ fonts */

const BOLD = new Set(["bold", "heavy", "extrabold", "ultrabold", "black"]);
const ITALIC = new Set(["italic", "oblique", "it", "inclined"]);
const REGULAR = new Set(["regular", "normal", "plain", "roman", "book"]);
const EXTRA = new Set(["light", "medium", "semibold", "demibold", "demi", "narrow", "condensed", "thin",
  "extralight", "ultralight", "semilight", "compressed", "extended"]);
const normKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/* PDF family names -> bundled metric-compatible family */
const COMPATIBLE = {
  arial: "liberationsans", helvetica: "liberationsans", helveticaneue: "liberationsans", arimo: "liberationsans",
  liberationsans: "liberationsans", nimbussans: "liberationsans", nimbussansl: "liberationsans",
  timesnewroman: "liberationserif", times: "liberationserif", timesroman: "liberationserif", tinos: "liberationserif",
  liberationserif: "liberationserif", nimbusroman: "liberationserif", nimbusromanno9l: "liberationserif",
  couriernew: "liberationmono", courier: "liberationmono", cousine: "liberationmono", liberationmono: "liberationmono",
  nimbusmono: "liberationmono", nimbusmonol: "liberationmono",
  calibri: "carlito", carlito: "carlito",
  cambria: "caladea", caladea: "caladea",
  dejavusans: "dejavusans", verdana: "dejavusans",
};

function splitWords(s) {
  return s.match(/[A-Z]+(?![a-z])|[A-Z][a-z]*|[a-z]+|\d+/g) || [];
}

/** "ABCDEF+Arial-BoldItalicMT" -> {key:"arial", bold:true, italic:true, display:"Arial"} */
export function parsePdfFont(name) {
  let n = String(name || "").replace(/^[A-Z]{6}\+/, "").replace(/^\*/, "").replace(/-\d+$/, "").trim();
  let fam = n, style = "";
  const m = n.match(/^([^,\-]+)[,\-](.*)$/);
  if (m) { fam = m[1]; style = m[2]; }
  fam = fam.replace(/(PSMT|PS|MT)$/, "");
  style = style.replace(/(PSMT|PS|MT)$/, "");
  let words = [];
  for (const w of fam.split(/\s+/).filter(Boolean)) words.push(...(splitWords(w).length ? splitWords(w) : [w]));
  let stoks = splitWords(style).map((w) => w.toLowerCase());
  while (words.length > 1) {
    const last = words[words.length - 1].toLowerCase();
    if (BOLD.has(last) || ITALIC.has(last) || EXTRA.has(last) || REGULAR.has(last) || ["semi", "extra", "ultra"].includes(last)) stoks.unshift(words.pop().toLowerCase());
    else break;
  }
  // "semi bold" -> "semibold"
  const joined = [];
  for (const t of stoks) {
    const prev = joined[joined.length - 1];
    if (prev && ["semi", "demi", "extra", "ultra"].includes(prev) && (t === "bold" || t === "light")) joined[joined.length - 1] = prev + t;
    else joined.push(t);
  }
  const bold = joined.some((t) => BOLD.has(t) || t === "semibold" || t === "demibold");
  const italic = joined.some((t) => ITALIC.has(t));
  const extras = joined.filter((t) => EXTRA.has(t) && t !== "semibold" && t !== "demibold");
  const base = normKey(words.join(""));
  return { key: base + extras.sort().join(""), base, bold, italic, display: words.join(" ") || n };
}

/** CSS weight from a font name ("Roboto-SemiBoldItalic" -> 600). */
export function weightOf(name, bold) {
  const t = String(name || "").replace(/^[A-Z]{6}\+/, "").toLowerCase().replace(/[^a-z]/g, "");
  const W = { hairline: 100, thin: 100, extralight: 200, ultralight: 200, light: 300, medium: 500, semibold: 600, demibold: 600,
              demi: 600, extrabold: 800, ultrabold: 800, heavy: 800, black: 900, bold: 700 };
  // the last weight word wins ("Montserrat Thin SemiBold" is the SemiBold instance)
  const m = t.match(/(hairline|extralight|ultralight|semibold|demibold|extrabold|ultrabold|thin|light|medium|demi|heavy|black|bold)/g);
  return m ? W[m[m.length - 1]] : bold ? 700 : 400;
}
const FREE_CDN = "https://cdn.jsdelivr.net/fontsource/fonts/";

/** character -> byte, for the PDF's standard encodings of simple fonts */
function byteTable(enc) {
  try {
    const d = new TextDecoder(enc), m = new Map();
    for (let b = 32; b < 256; b++) { const ch = d.decode(new Uint8Array([b])); if (ch && ch !== "\ufffd" && !m.has(ch)) m.set(ch, b); }
    return m;
  } catch (e) { return null; }
}
const ENC = { winansi: byteTable("windows-1252"), macroman: byteTable("macintosh") };
const hexN = (n, w) => n.toString(16).padStart(w, "0");

function styleOf(styleStr) {
  const t = String(styleStr || "").toLowerCase();
  return { bold: /bold|black|heavy|semibold|demibold/.test(t), italic: /italic|oblique/.test(t) };
}

/** Bundled fonts (fonts/fonts.json) and, optionally, the computer's installed fonts. */
class FontLibrary {
  constructor(manifest, fetchBytes) {
    this.fetchBytes = fetchBytes;   // async (source) -> Uint8Array
    this.entries = [];              // {id, family, key, bold, italic, ps, source, kind}
    this.cache = new Map();         // id -> mupdf.Font
    this.bytes = new Map();         // id -> Uint8Array
    for (const f of manifest.fonts) {
      this.entries.push({ id: "b:" + f.file, family: f.family, key: f.key, bold: !!f.bold, italic: !!f.italic,
        ps: normKey(f.ps || ""), source: { type: "bundled", file: f.file }, kind: "bundled", label: f.label || f.family });
    }
    this.compatibleOf = manifest.compatible || {};
    this.free = null;               // catalogue of free fonts (fonts/free-fonts.json), set by the worker
  }
  /** Free font entries (one per character subset, best weight/style) for a PDF font, or []. */
  freeEntries(info, psname, bold, italic) {
    if (!this.free) return [];
    let c = this.free[info.base] || this.free[info.key];
    let fam = info.base;
    if (!c) {                        // "OpenSansCondensed" etc.: try the longest known prefix
      for (let n = info.key.length; n >= 4 && !c; n--) if (this.free[info.key.slice(0, n)]) { c = this.free[info.key.slice(0, n)]; fam = info.key.slice(0, n); }
      if (!c || fam.length < info.base.length) return [];
    }
    const [id, family, weights, styles, subsets, ver] = c;
    if (!ver || !/^\d+\.\d+\.\d+$/.test(ver) || !/^[a-z0-9-]+$/.test(id)) return [];   // only pinned, well-formed fonts
    const want = weightOf(psname, bold);
    const w = weights.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a), weights[0]);
    const st = italic && styles & 2 ? "italic" : styles & 1 ? "normal" : "italic";
    return subsets.map((sub) => {
      const eid = `f:${id}:${sub}:${w}:${st}`;
      let e = this.entries.find((x) => x.id === eid);
      if (!e) {
        e = { id: eid, family, key: normKey(family), bold: w >= 600, italic: st === "italic", ps: "", kind: "free",
              source: { type: "free", url: `${FREE_CDN}${id}@${ver}/${sub}-${w}-${st}.ttf` }, label: family, subset: sub };
        this.entries.push(e);
      }
      return e;
    });
  }
  addLocal(list) {
    this.entries = this.entries.filter((e) => e.kind !== "local" || e.source.type === "user");
    for (const f of list) {
      const st = styleOf(f.style);
      this.entries.push({ id: "l:" + f.postscriptName, family: f.family, key: normKey(f.family), bold: st.bold, italic: st.italic,
        ps: normKey(f.postscriptName), source: { type: "local", postscriptName: f.postscriptName }, kind: "local", label: f.family });
    }
  }
  /** Fonts the person added from files. They count as "this computer's fonts" and win over
   *  the browser's list (same font, but already in memory). */
  addUser(list) {
    const ids = new Set(list.map((f) => "u:" + f.id));
    this.entries = this.entries.filter((e) => !ids.has(e.id));
    const user = list.map((f) => ({ id: "u:" + f.id, family: f.family, key: normKey(f.family), bold: !!f.bold, italic: !!f.italic,
      ps: normKey(f.ps), psName: f.ps, size: f.size || 0, source: { type: "user", id: f.id, file: f.file, index: f.index || 0 }, kind: "local", label: f.family }));
    this.entries = [...user, ...this.entries];
  }
  removeUser(ids) {
    const drop = new Set(ids.map((i) => "u:" + i));
    this.entries = this.entries.filter((e) => !drop.has(e.id));
    for (const id of drop) { this.cache.delete(id); this.bytes.delete(id); }
  }
  userFonts() {
    return this.entries.filter((e) => e.source.type === "user").map((e) => ({ id: e.source.id, family: e.family, bold: e.bold, italic: e.italic, file: e.source.file }));
  }
  hasLocal() { return this.entries.some((e) => e.kind === "local"); }
  static pick(cands, bold, italic) {
    let best = null, bs = -1;
    for (const e of cands) {
      const s = (e.bold === bold ? 2 : 0) + (e.italic === italic ? 1 : 0);
      if (s > bs) { best = e; bs = s; }
    }
    return best;
  }
  /** kind: "local" | "bundled" | undefined (any) */
  lookup(key, bold, italic, kind, psname) {
    const pool = this.entries.filter((e) => !kind || e.kind === kind);
    if (psname) {
      const ps = normKey(String(psname).replace(/^[A-Z]{6}\+/, ""));
      const e = pool.find((x) => x.ps && x.ps === ps && x.bold === bold && x.italic === italic);
      if (e) return e;
    }
    const cands = pool.filter((e) => e.key === key);
    if (!cands.length) return null;
    const e = FontLibrary.pick(cands, bold, italic);
    return e;
  }
  async font(entry) {
    if (!this.cache.has(entry.id)) {
      const data = await this.load(entry);
      this.cache.set(entry.id, new mupdf.Font(entry.family, data, entry.source.index || 0));
    }
    return this.cache.get(entry.id);
  }
  async load(entry) {
    if (!this.bytes.has(entry.id)) this.bytes.set(entry.id, await this.fetchBytes(entry.source));
    return this.bytes.get(entry.id);
  }
  families() {
    const seen = new Map();
    for (const e of this.entries) {
      if (e.kind === "free") continue;
      const k = (e.kind === "local" ? "l:" : "b:") + e.key;
      if (!seen.has(k)) seen.set(k, { key: k, label: e.kind === "bundled" ? e.label : e.family, kind: e.kind });
    }
    const all = [...seen.values()];
    return {
      bundled: all.filter((f) => f.kind === "bundled"),
      local: all.filter((f) => f.kind === "local").sort((a, b) => a.label.localeCompare(b.label)),
    };
  }
}

/* ------------------------------------------------------------------ font files */

/* ------------------------------------------------------------------ the PDF's own fonts */

/** Does this glyph draw anything? (subset fonts keep empty slots for the glyphs they dropped,
 *  with a bounding box, so the only sure test is to draw it) */
let INK_PIX = null;
function hasInk(font, gid) {
  try {
    INK_PIX = INK_PIX || new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 24, 24], false);
    INK_PIX.clear(255);
    const t = new mupdf.Text();
    t.showGlyph(font, [20, 0, 0, -20, 2, 18], gid, 0, 0);
    const dev = new mupdf.DrawDevice(M.identity, INK_PIX);
    dev.fillText(t, M.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
    dev.close(); dev.destroy(); t.destroy();
    const px = INK_PIX.getPixels();
    for (let i = 0; i < px.length; i++) if (px[i] < 200) return true;
    return false;
  } catch (e) { return false; }
}

/** Vertical extent of a glyph's ink, in em above the baseline: [bottom, top], or null if empty. */
/** Centre of a glyph's outline on the page (where a removal looks for it). */
let SS_C = null;
function glyphCentre(g) {
  try {
    SS_C = SS_C || new mupdf.StrokeState({ lineCap: "Butt", lineJoin: "Miter", lineWidth: 1, miterLimit: 10 });
    const t = new mupdf.Text();
    t.showGlyph(g.fontObj, g.m, g.gid, g.unicode || 0, 0);
    const b = t.getBounds(SS_C, M.identity);
    t.destroy();
    if (b[2] > b[0] && b[3] > b[1]) return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  } catch (e) {}
  return [g.x, g.y];
}
let INK_PIX2 = null;
function inkSpan(font, gid) {
  try {
    const S = 60;
    INK_PIX2 = INK_PIX2 || new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 100, 200], false);
    INK_PIX2.clear(255);
    const t = new mupdf.Text();
    t.showGlyph(font, [S, 0, 0, -S, 20, 140], gid, 0, 0);
    const dev = new mupdf.DrawDevice(M.identity, INK_PIX2);
    dev.fillText(t, M.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
    dev.close(); dev.destroy(); t.destroy();
    const px = INK_PIX2.getPixels();
    let top = -1, bot = -1;
    for (let y = 0; y < 200; y++) for (let x = 0; x < 100; x++) if (px[y * 100 + x] < 128) { if (top < 0) top = y; bot = y; }
    return top < 0 ? null : [(140 - bot) / S, (140 - top) / S];
  } catch (e) { return null; }
}
/* Characters whose ink normally starts on the baseline (no descender): used to spot glyphs that
 * a PDF stores shifted up or down (it then moves them back when it draws them). */
const ON_BASELINE = /^[0-9A-IK-PR-Zabcdefhiklmnorstuvwxz]$/;

function parseToUnicode(src) {
  // char -> code, from a ToUnicode CMap (bfchar + bfrange); single characters only
  const map = new Map(), byCode = new Map();
  map.byCode = byCode;
  const u16 = (h) => { let s = ""; for (let i = 0; i + 3 < h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
  const put = (code, str) => {
    if ([...str].length !== 1 || str === "\ufffd") return;
    if (!byCode.has(code)) byCode.set(code, str);
    if (!map.has(str)) map.set(str, code);
  };
  for (const blk of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) put(parseInt(m[1], 16), u16(m[2]));
  }
  for (const blk of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (hi - lo > 65535) continue;
      if (m[4] !== undefined) {
        const base = u16(m[4]);
        if (!base) continue;
        const last = base.charCodeAt(base.length - 1);
        for (let c = lo; c <= hi; c++) put(c, base.slice(0, -1) + String.fromCharCode(last + c - lo));
      } else {
        const list = [...m[5].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => u16(x[1]));
        list.forEach((str, i) => put(lo + i, str));
      }
    }
  }
  return map;
}

/** Can new text be written with this font dictionary? -> {names, kind, map, width, hasToUnicode} */
function readPdfFont(f, nm) {
  const sub = nm(f.get("Subtype"));
  const tu = f.get("ToUnicode");
  let tmap = null;
  if (tu && tu.isStream()) { try { tmap = parseToUnicode(tu.readStream().asString()); } catch (e) { tmap = null; } }
  if (sub === "Type0") {
    if (nm(f.get("Encoding")) !== "Identity-H" || !tmap || !tmap.size) return null;
    const d = f.get("DescendantFonts").get(0);
    const dw = d.get("DW").isNumber() ? d.get("DW").asNumber() : 1000;
    const W = new Map(), w = d.get("W");
    if (w && w.isArray()) {
      for (let i = 0; i < w.length; ) {
        const a = w.get(i).asNumber(), b = w.get(i + 1);
        if (b.isArray()) { for (let k = 0; k < b.length; k++) W.set(a + k, b.get(k).asNumber()); i += 2; }
        else { const hi = b.asNumber(), v = w.get(i + 2).asNumber(); for (let c = a; c <= hi && c - a < 65536; c++) W.set(c, v); i += 3; }
      }
    }
    const c2g = d.get("CIDToGIDMap");
    const gidIsCid = nm(d.get("Subtype")) === "CIDFontType2" && (!c2g || c2g.isNull() || nm(c2g) === "Identity");
    return { names: [nm(f.get("BaseFont")), nm(d.get("BaseFont"))], kind: "cid", map: tmap, byCode: tmap.byCode, hasToUnicode: true, gidIsCid,
             width: (code) => (W.has(code) ? W.get(code) : dw) / 1000 };
  }
  if (sub === "TrueType" || sub === "Type1") {
    const e = nm(f.get("Encoding"));
    const kind = e === "WinAnsiEncoding" ? "winansi" : e === "MacRomanEncoding" ? "macroman" : null;
    if (!kind || !ENC[kind]) return null;
    const first = f.get("FirstChar").isNumber() ? f.get("FirstChar").asNumber() : 0;
    const ws = f.get("Widths");
    // no widths (one of the 14 standard fonts, only named): its letters can be put back where they
    // were, but it is not used to write new text (no letter is offered: empty map)
    if (!ws || !ws.isArray()) return { names: [nm(f.get("BaseFont"))], kind, map: new Map(), width: () => 0, hasToUnicode: !!(tmap && tmap.size), putBackOnly: true };
    const width = (code) => { const i = code - first; return i >= 0 && i < ws.length ? ws.get(i).asNumber() / 1000 : 0; };
    const map = new Map();
    for (const [ch, code] of ENC[kind]) {
      if (width(code) <= 0) continue;                       // not in the font
      if (tmap && tmap.size && !tmap.has(ch)) continue;     // the table says what the subset holds
      map.set(ch, code);
    }
    return { names: [nm(f.get("BaseFont"))], kind, map, width, hasToUnicode: !!(tmap && tmap.size) };
  }
  return null;
}




/* ------------------------------------------------------------------ ZIP (stored, no compression) */
let crcTable = null;
/** files: [{name, bytes: Uint8Array | string}] -> the bytes of a .zip (used for .docx and bundles). */
export function makeZip(files) {
  const enc = new TextEncoder();
  if (!crcTable) { crcTable = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; } }
  const crc = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const d = new Date();
  const stamp = (((d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate()) << 16 | (d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1)) >>> 0;
  const local = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = f.bytes instanceof Uint8Array ? f.bytes : enc.encode(String(f.bytes)), c = crc(data);
    const h = new DataView(new ArrayBuffer(30));
    const flags = f.store ? 0 : 0x0800;                                   // EPUB: the mimetype entry must carry no flags
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, flags, true); h.setUint16(8, 0, true);
    h.setUint32(10, stamp, true); h.setUint32(14, c, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true);
    h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    local.push(new Uint8Array(h.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, flags, true); ch.setUint16(10, 0, true);
    ch.setUint32(12, stamp, true); ch.setUint32(16, c, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), name);
    off += 30 + name.length + data.length;
  }
  const csize = central.reduce((a, b) => a + b.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
  const parts = [...local, ...central, new Uint8Array(e.buffer)];
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let p = 0; for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

/* ------------------------------------------------------------------ no trace of the editor in saved files */
/** The file the engine wrote, without what would tell that it was rewritten: the engine's
 *  "% Written by MuPDF" comment (blanked, same length, so every offset stays valid) and a newer
 *  PDF version number than the original's. The title, author, dates and producer are never
 *  changed, and the file ID is kept (regenerate-id=no). */
function untraced(bytes, version) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 96));
  const m = head.match(/% Written by MuPDF[^\r\n]*/);
  if (m) for (let i = m.index + 1; i < m.index + m[0].length; i++) bytes[i] = 0x20;       // keep "%": a blank comment
  const v = head.match(/^%PDF-(\d)\.(\d)/);
  if (v && version && /^\d\.\d$/.test(version) && version < `${v[1]}.${v[2]}`) {
    bytes[5] = version.charCodeAt(0); bytes[7] = version.charCodeAt(2);
  }
  return bytes;
}

/* ------------------------------------------------------------------ active content */
// GoToR / GoToE open another file (a \\\\server\\share path leaks Windows credentials); the others run code or media
const DANGEROUS_ACTIONS = new Set(["JavaScript", "Launch", "SubmitForm", "ImportData", "Rendition", "Sound", "Movie", "RichMediaExecute", "GoToE", "GoToR", "GoTo3DView"]);
// links are fine (web, mail, phone, or written without a scheme like "www.example.com");
// a link that runs code or opens local files is not
const BAD_URI = /^\s*(javascript|vbscript|data|file|blob|about|chrome|ms-[a-z-]+|jar|smb|\\\\)/i;
/** Find (and with fix, remove) active content. Every numbered object is visited once, and inside it every dictionary
 *  and array written in place, at any depth: an action chained in /Next, an annotation written inside a page's
 *  /Annots, an action inside an action (OWASP A08). References to other numbered objects are not followed (those
 *  objects are visited on their own). */
function scanActive(doc, fix) {
  const kinds = {};
  const hit = (k) => (kinds[k] = (kinds[k] || 0) + 1);
  const nm = (o) => { try { return o && o.isName() ? o.asName() : null; } catch (e) { return null; } };
  const str = (o) => { try { return o && o.isString() ? o.asString() : ""; } catch (e) { return ""; } };
  const isDict = (o) => { try { return !!(o && o.isDictionary && o.isDictionary()); } catch (e) { return false; } };
  const isArr = (o) => { try { return !!(o && o.isArray && o.isArray()); } catch (e) { return false; } };
  const isRef = (o) => { try { return !!(o && o.isIndirect && o.isIndirect()); } catch (e) { return false; } };
  // an action dictionary: dangerous types, and URI actions that are not plain web or mail links
  const badAction = (a) => {
    if (!isDict(a)) return null;
    const t = nm(a.get("S"));
    if (DANGEROUS_ACTIONS.has(t)) return t;
    if (t === "URI" && BAD_URI.test(str(a.get("URI")).replace(/[\u0000-\u0020]+/g, ""))) return "URI";
    return null;
  };
  // a dangerous action becomes an empty "go to" (its place in a chain stays valid)
  const neuter = (a) => { a.put("S", doc.newName("GoTo")); a.put("D", doc.newArray()); for (const k of ["JS", "F", "Win", "Mac", "Unix", "URI", "Fields", "R", "Sound", "Movie", "Next", "T", "Instance", "Command", "CO", "Params"]) a.delete(k); };
  const checkDict = (o, top) => {
    const self = badAction(o);
    if (self) { hit(self); if (fix) neuter(o); }
    // an /OpenAction or /A that points at a dangerous numbered action: the link to it goes too
    for (const key of ["A", "OpenAction"]) {
      const a = o.get(key);
      if (isRef(a)) { const b = badAction(a.resolve ? a.resolve() : a); if (b && fix) o.delete(key); }
    }
    const aa = o.get("AA");
    if (isDict(aa) || isRef(aa)) { hit("automatic"); if (fix) o.delete("AA"); }
    // document-level scripts and attached files (Names tree), XFA forms, attachments on pages
    const names = o.get("Names");
    if (isDict(names)) {
      for (const k of ["JavaScript", "EmbeddedFiles"]) if (names.get(k) && !names.get(k).isNull()) { hit(k === "JavaScript" ? "JavaScript" : "attachment"); if (fix) names.delete(k); }
    }
    const af = o.get("AcroForm");
    if (isDict(af) && af.get("XFA") && !af.get("XFA").isNull()) { hit("XFA"); if (fix) af.delete("XFA"); }
    if (nm(o.get("Subtype")) === "FileAttachment") { hit("attachment"); if (fix) { o.delete("FS"); o.put("Subtype", doc.newName("Text")); } }
    void top;
  };
  // inline dictionaries and arrays, at most 32 levels deep (a hostile file cannot make the walk endless)
  const walk = (o, depth, top) => {
    if (depth > 32 || isRef(o)) return;
    if (isDict(o)) {
      checkDict(o, top);
      const kids = [];
      o.forEach((v) => { if (!isRef(v) && (isDict(v) || isArr(v))) kids.push(v); });
      for (const v of kids) walk(v, depth + 1, false);
    } else if (isArr(o)) {
      const kids = [];
      o.forEach((v) => { if (!isRef(v) && (isDict(v) || isArr(v))) kids.push(v); });
      for (const v of kids) walk(v, depth + 1, false);
    }
  };
  const n = doc.countObjects();
  for (let i = 1; i < n; i++) {
    let o;
    try { o = doc.newIndirect(i).resolve(); if (!isDict(o) && !isArr(o)) continue; } catch (e) { continue; }
    try { walk(o, 0, true); } catch (e) { /* unusual object: skipped */ }
  }
  // the trailer is not a numbered object: its inline catalog (rare) is checked too
  try { const tr = doc.getTrailer(); if (tr) { const root = tr.get("Root"); if (isDict(root) && !isRef(root)) walk(root, 0, true); } } catch (e) {}
  const total = Object.values(kinds).reduce((a, v) => a + v, 0);
  return { total, kinds };
}

/* ------------------------------------------------------------------ tick boxes drawn as text */
// The characters forms use for tick boxes, by font family. Symbol fonts give either their private-use
// code (U+F0xx) or the plain code (Latin-1 / ASCII) depending on how the PDF maps them.
const BOXES = {
  wingdings: { empty: ["\uf0a8", "\uf06f", "\uf071", "\uf072", "\u00a8", "o", "q", "r"], checked: ["\uf0fe", "\uf0fd", "\uf078", "\u00fe", "\u00fd", "x"],
               tick: { pua: "\uf0fe", plain: "\u00fe" }, untick: { pua: "\uf0a8", plain: "\u00a8" } },
  wingdings2: { empty: ["\uf0a3", "\u00a3"], checked: ["\uf052", "\uf054", "\uf053", "\uf051", "R", "T", "S", "Q"],
                tick: { pua: "\uf052", plain: "R" }, untick: { pua: "\uf0a3", plain: "\u00a3" } },
  unicode: { empty: ["☐", "□", "◻", "⬜", "❏", "❐", "❑", "❒", "▢"], checked: ["☑", "☒", "⊠", "▣"],
             tick: { pua: "☑", plain: "☑" }, untick: { pua: "☐", plain: "☐" } },
};
/** {family, state, ch} when this span is a lone tick box, else null. */
function boxKind(font, text) {
  const t = String(text || "").trim();
  if ([...t].length !== 1) return null;
  const f = String(font || "");
  const fams = /wingdings.?2/i.test(f) ? ["wingdings2", "unicode"] : /wingdings.?3/i.test(f) ? ["unicode"] : /wingdings/i.test(f) ? ["wingdings", "unicode"] : ["unicode"];
  for (const family of fams) {
    const b = BOXES[family];
    if (b.empty.includes(t)) return { family, state: "empty", ch: t };
    if (b.checked.includes(t)) return { family, state: "checked", ch: t };
  }
  return null;
}
/** The character a box becomes when clicked; an empty box like the others of the page when unticked. */
function boxTwin(k, others) {
  const b = BOXES[k.family], form = /[\uf000-\uf0ff]/.test(k.ch) ? "pua" : "plain";
  if (k.state === "empty") return b.tick[form];
  const counts = new Map();
  for (const o of others) if (o.state === "empty") counts.set(o.ch, (counts.get(o.ch) || 0) + 1);
  const best = [...counts].sort((x, y) => y[1] - x[1])[0];
  return best ? best[0] : b.untick[form];
}

/* ------------------------------------------------------------------ geometry helpers */

const M = mupdf.Matrix;
const xform = (p, m) => [p[0] * m[0] + p[1] * m[2] + m[4], p[0] * m[1] + p[1] * m[3] + m[5]];
const rd = (v) => Math.round(v * 100) / 100;
const fmt = (v) => {
  const s = (Math.abs(v) < 1e-9 ? 0 : v).toFixed(4);
  return s.replace(/\.?0+$/, "") || "0";
};
function quadRect(q) {
  const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
/** Character box; fonts that declare absurd ascent/descent get a sane height instead. */
function tightBox(q, o, size, dir) {
  const hx = q[0] - q[4], hy = q[1] - q[5];             // lower-left -> upper-left
  if (Math.hypot(hx, hy) <= 1.35 * size || !size) return quadRect(q);
  const len = Math.hypot(dir[0], dir[1]) || 1, dx = dir[0] / len, dy = dir[1] / len, ux = dy, uy = -dx;
  const adv = Math.hypot(q[2] - q[0], q[3] - q[1]);
  const pts = [];
  for (const t of [0, adv]) for (const u of [-0.22 * size, 0.92 * size]) pts.push([o[0] + t * dx + u * ux, o[1] + t * dy + u * uy]);
  return [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
}
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
/** Writing direction of a line as a unit vector, or null when it is really tilted.
 *  Lines within 6° of an axis (a slightly skewed scan or table) keep their own exact angle. */
const MAX_TILT = Math.cos(6 * Math.PI / 180);
function rdir(d) {
  const x = Math.round(d[0]), y = Math.round(d[1]);
  if (Math.abs(d[0] - x) < 0.02 && Math.abs(d[1] - y) < 0.02 && Math.abs(x) + Math.abs(y) === 1) return [x, y];
  const n = Math.hypot(d[0], d[1]);
  if (!n) return null;
  const ux = d[0] / n, uy = d[1] / n;
  return Math.max(Math.abs(ux), Math.abs(uy)) >= MAX_TILT ? [ux, uy] : null;
}
const axisKey = (d) => `${Math.round(d[0])},${Math.round(d[1])}`;
function hex(color) {
  const c = (color || [0, 0, 0]).map((v) => Math.max(0, Math.min(255, Math.round(v * 255))));
  return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
}
function rgb(c) {
  if (Array.isArray(c)) return c;
  const s = String(c || "#000000").replace("#", "");
  const n = parseInt(s.length === 3 ? s.split("").map((x) => x + x).join("") : s, 16) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/* ------------------------------------------------------------------ writing into a page */

/** True when appended content would inherit a transformed state from the page
 *  (top-level "cm" outside q/Q, or unbalanced q/Q) - then the old content is wrapped. */
function needsWrap(src) {
  let depth = 0, i = 0;
  const n = src.length;
  const ws = (c) => c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0";
  const delim = (c) => "()<>[]{}/%".includes(c);
  while (i < n) {
    const c = src[i];
    if (ws(c)) { i++; continue; }
    if (c === "%") { while (i < n && src[i] !== "\n" && src[i] !== "\r") i++; continue; }
    if (c === "(") {                       // literal string with nesting and escapes
      let d = 1; i++;
      while (i < n && d > 0) { const ch = src[i]; if (ch === "\\") i += 2; else { if (ch === "(") d++; else if (ch === ")") d--; i++; } }
      continue;
    }
    if (c === "<") { if (src[i + 1] === "<") { i += 2; continue; } while (i < n && src[i] !== ">") i++; i++; continue; }
    if (c === ">" || c === "[" || c === "]" || c === "{" || c === "}") { i++; continue; }
    if (c === "/") { i++; while (i < n && !ws(src[i]) && !delim(src[i])) i++; continue; }
    let j = i;
    while (j < n && !ws(src[j]) && !delim(src[j])) j++;
    const tok = src.slice(i, j) || src[i];
    i = Math.max(j, i + 1);
    if (tok === "q") depth++;
    else if (tok === "Q") { depth--; if (depth < 0) return true; }
    else if (tok === "cm" && depth === 0) return true;
    else if (tok === "ID") {               // inline image data: skip to EI
      const k = src.indexOf("EI", i);
      i = k < 0 ? n : k + 2;
    }
  }
  return depth !== 0;
}

function readContents(pobj) {
  const c = pobj.get("Contents");
  if (!c || c.isNull()) return "";
  if (c.isArray()) {
    let s = "";
    for (let i = 0; i < c.length; i++) { const it = c.get(i); if (it.isStream()) s += it.readStream().asString() + "\n"; }
    return s;
  }
  return c.isStream() ? c.readStream().asString() : "";
}

function subDict(doc, dict, name) {
  let d = dict.get(name);
  if (!d || d.isNull()) { dict.put(name, doc.newDictionary()); d = dict.get(name); }
  return d;
}

function pageResources(doc, pobj) {
  let res = pobj.get("Resources");
  if (!res || res.isNull()) {
    const inh = pobj.getInheritable("Resources");
    const fresh = doc.newDictionary();
    if (inh && !inh.isNull()) inh.forEach((v, k) => fresh.put(k, v));
    pobj.put("Resources", fresh);
    res = pobj.get("Resources");
  }
  return res;
}

/** Append a content stream to a page, wrapping the existing content in q/Q if needed. */
function appendContent(doc, page, ops) {
  const pobj = page.getObject();
  const old = pobj.get("Contents");
  const arr = doc.newArray();
  const items = [];
  if (old && !old.isNull()) {
    if (old.isArray()) for (let i = 0; i < old.length; i++) items.push(old.get(i));
    else items.push(old);
  }
  if (items.length && needsWrap(readContents(pobj))) {
    arr.push(doc.addStream("q\n", {}));
    for (const it of items) arr.push(it);
    arr.push(doc.addStream("\nQ\n", {}));
  } else {
    for (const it of items) arr.push(it);
  }
  arr.push(doc.addStream("\n" + ops + "\n", {}));
  pobj.put("Contents", arr);
}

/** Some PDFs (generated certificates, scanned-then-annotated letters) put their visible text in Stamp
 *  annotations: a layer drawn above the page. Text editing, whiteout and redaction work on the page itself, so
 *  that text could not be edited, and a whiteout box ended up hidden under it. On opening, such stamps (a Stamp
 *  whose appearance draws text) are merged into the page content: the page looks exactly the same, and its text
 *  becomes ordinary page text. Other annotations (comments, highlights, links, form fields) are left alone. */
export function flattenTextStamps(pdf) {
  const n = pdf.countPages(), keep = [];
  let any = false;
  for (let i = 0; i < n; i++) {
    const pobj = pdf.loadPage(i).getObject();
    const annots = pobj.get("Annots");
    if (!annots || !annots.isArray() || !annots.length) continue;
    const targets = [], others = [];
    for (let k = 0; k < annots.length; k++) {
      const a = annots.get(k);
      let isText = false;
      try {
        if (a.get("Subtype").asName() === "Stamp" && !(a.get("F").isNumber() && (a.get("F").asNumber() & 2))) {   // not hidden
          const ap = a.get("AP"), nrm = ap && ap.isDictionary() ? ap.get("N") : null;
          isText = !!(nrm && nrm.isStream() && /\bBT\b/.test(nrm.readStream().asString()));
        }
      } catch (e) { isText = false; }
      (isText ? targets : others).push(a);
    }
    if (!targets.length) continue;
    any = true;
    const gone = new Set(targets.map((t) => t.isIndirect() ? t.asIndirect() : -1));
    const rest = others.filter((o) => {             // a pop-up note that belonged to a merged stamp goes with it
      try { const par = o.get("Parent"); return !(par && par.isIndirect() && gone.has(par.asIndirect())); } catch (e) { return true; }
    });
    const only = pdf.newArray(); for (const t of targets) only.push(t);
    pobj.put("Annots", only);
    keep.push([pobj, rest]);
  }
  if (!any) return false;
  pdf.bake(true, false);                            // merges what is left in each page's Annots: the text stamps only
  for (const [pobj, rest] of keep) {
    if (!rest.length) { pobj.delete("Annots"); continue; }
    const arr = pdf.newArray(); for (const o of rest) arr.push(o);
    pobj.put("Annots", arr);
  }
  return true;
}

/* ------------------------------------------------------------------ markups (review annotations)
 * The editor keeps markups (clouds, arrows, shapes, text boxes, notes, measurements, with their
 * comments, replies and statuses) as a plain list beside the PDF, so they can be drawn, moved and
 * shared live without touching the page content. They are written as standard PDF annotations on
 * save (Acrobat, Bluebeam, Preview and others show them), and read back from them when a PDF opens.
 * A markup: {id, page, type, pts:[[x,y]...], strokes?, color, fill, width, opacity, text, size,
 *            author, created, modified, status, replies:[{id, author, date, text}], scale?}
 * Coordinates are those of the editor: points from the page's top-left corner. */
const MK_SUBTYPES = new Set(["Square", "Circle", "Line", "PolyLine", "Polygon", "Ink", "FreeText", "Text"]);
const MK_STATES = { accepted: "Accepted", rejected: "Rejected", cancelled: "Cancelled", completed: "Completed" };
const MK_SUBJ = { rect: "Rectangle", ellipse: "Ellipse", cloud: "Cloud", cloudpoly: "Cloud", line: "Line", arrow: "Arrow", polyline: "Polyline",
  polygon: "Polygon", ink: "Pen", text: "Text box", note: "Note", length: "Length", area: "Area", perimeter: "Perimeter" };
function toHex(c) {
  if (!c || !c.length) return null;
  let r, g, b;
  if (c.length === 1) r = g = b = c[0];
  else if (c.length === 3) [r, g, b] = c;
  else if (c.length === 4) { const k = c[3]; r = (1 - c[0]) * (1 - k); g = (1 - c[1]) * (1 - k); b = (1 - c[2]) * (1 - k); }
  else return null;
  return "#" + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("");
}
function fromHex(h) {
  const m = /^#?([0-9a-f]{6})$/i.exec(h || "");
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const mkId = () => "qm" + Math.random().toString(36).slice(2, 12);
const isoOf = (d) => { try { return d && !isNaN(d.getTime()) ? d.toISOString() : null; } catch (e) { return null; } };
const objStr = (o, k) => { try { const v = o.get(k); return v && v.isString() ? v.asString() : null; } catch (e) { return null; } };
const objName = (o, k) => { try { const v = o.get(k); return v && v.isName() ? v.asName() : null; } catch (e) { return null; } };
const objNum = (o) => { try { return o.isIndirect() ? o.asIndirect() : -1; } catch (e) { return -1; } };
/** The scale of a Measure dictionary: {f: real units per point, unit, label}. */
function readMeasure(m) {
  try {
    if (!m || !m.isDictionary()) return null;
    const x = m.get("X"), f0 = x && x.isArray() && x.length ? x.get(0) : null;
    if (!f0 || !f0.isDictionary()) return null;
    const f = f0.get("C").asNumber(), unit = f0.get("U").isString() ? f0.get("U").asString() : "";
    return f > 0 && isFinite(f) ? { f, unit: unit.trim() || "pt", label: objStr(m, "R") || "" } : null;
  } catch (e) { return null; }
}
function writeMeasure(doc, sc) {
  const fmt = (u, c) => { const d = doc.newDictionary(); d.put("Type", doc.newName("NumberFormat")); d.put("U", doc.newString(u)); d.put("C", c); d.put("D", 100); return d; };
  const m = doc.newDictionary();
  m.put("Type", doc.newName("Measure")); m.put("Subtype", doc.newName("RL"));
  m.put("R", doc.newString(sc.label || `1 pt = ${+(sc.f.toPrecision(6))} ${sc.unit}`));
  const arr = (u, c) => { const a = doc.newArray(); a.push(fmt(u, c)); return a; };
  m.put("X", arr(sc.unit, sc.f)); m.put("D", arr(sc.unit, 1)); m.put("A", arr(sc.unit + "²", 1));
  return m;
}

/** Read the markups of a PDF and take them off its pages. -> {markups, scales: {page: scale}, any} */
export function takeMarkups(pdf) {
  const out = [], scales = {};
  let any = false;
  const n = pdf.countPages();
  for (let p = 0; p < n; p++) {
    let page;
    try { page = pdf.loadPage(p); } catch (e) { continue; }
    const pobj = page.getObject();
    const b = page.getBounds(), ox = b[0], oy = b[1];
    const P = (q) => [rd(q[0] - ox), rd(q[1] - oy)];
    try {                                                  // the page's scale (drawings exported from CAD often carry one)
      const vp = pobj.get("VP");
      if (vp && vp.isArray()) for (let k = 0; k < vp.length && !scales[p]; k++) { const sc = readMeasure(vp.get(k).get("Measure")); if (sc) scales[p] = sc; }
    } catch (e) {}
    let annots;
    try { annots = page.getAnnotations(); } catch (e) { continue; }
    if (!annots.length) continue;
    const byNum = new Map(), taken = new Set(), later = [];
    for (const a of annots) {
      let type, o;
      try { type = a.getType(); o = a.getObject(); } catch (e) { continue; }
      if (!MK_SUBTYPES.has(type)) continue;
      const num = objNum(o);
      if (type === "Text" && o.get("IRT") && !o.get("IRT").isNull()) { later.push(a); continue; }   // a reply or a status
      if (type === "FreeText" && objStr(o, "Subj") === "Measurement label") { taken.add(num); continue; }   // drawn again from its measurement
      try {
        const it = objName(o, "IT") || "";
        const cloudy = a.hasBorderEffect() && /^C/.test(String(a.getBorderEffect()));
        const m = { id: objStr(o, "NM") || mkId(), page: p, author: a.getAuthor() || "", text: a.getContents() || "",
          created: isoOf(a.getCreationDate()), modified: isoOf(a.getModificationDate()), status: "open", replies: [],
          color: toHex(a.getColor()) || "#e5322d", width: 1.5, opacity: 1, fill: null };
        try { m.width = a.hasBorder() ? a.getBorderWidth() : 1.5; } catch (e) {}
        try { m.opacity = a.getOpacity(); } catch (e) {}
        try { if (a.hasInteriorColor()) m.fill = toHex(a.getInteriorColor()); } catch (e) {}
        const sc = readMeasure(o.get("Measure"));
        if (type === "Square" || type === "Circle") {
          let r = a.getRect();
          const rdf = o.get("RD");
          if (rdf && rdf.isArray() && rdf.length === 4) r = [r[0] + rdf.get(0).asNumber(), r[1] + rdf.get(1).asNumber(), r[2] - rdf.get(2).asNumber(), r[3] - rdf.get(3).asNumber()];
          m.type = type === "Circle" ? "ellipse" : cloudy ? "cloud" : "rect";
          m.pts = [P([r[0], r[1]]), P([r[2], r[3]])];
        } else if (type === "Line") {
          const [l0, l1] = a.getLine();
          const ends = a.getLineEndingStyles ? a.getLineEndingStyles() : {};
          const arrow = /Arrow/.test(String(ends.end || ends[1] || "")) || /Arrow/.test(String(ends.start || ends[0] || ""));
          m.type = it === "LineDimension" || sc ? "length" : arrow ? "arrow" : "line";
          m.pts = [P(l0), P(l1)];
        } else if (type === "PolyLine" || type === "Polygon") {
          const v = a.getVertices();
          m.pts = v.map(P);
          m.type = type === "PolyLine" ? (it === "PolyLineDimension" || sc ? "perimeter" : "polyline")
            : it === "PolygonDimension" || sc ? "area" : cloudy ? "cloudpoly" : "polygon";
        } else if (type === "Ink") {
          m.type = "ink";
          m.strokes = a.getInkList().map((st) => st.map(P));
          const all = m.strokes.flat();
          if (!all.length) continue;
          m.pts = [[Math.min(...all.map((q) => q[0])), Math.min(...all.map((q) => q[1]))], [Math.max(...all.map((q) => q[0])), Math.max(...all.map((q) => q[1]))]];
        } else if (type === "FreeText") {
          const r = a.getRect();
          m.type = "text";
          m.pts = [P([r[0], r[1]]), P([r[2], r[3]])];
          try { const da = a.getDefaultAppearance(); m.size = da.size || 12; m.color = toHex(da.color) || "#000000"; } catch (e) { m.size = 12; m.color = "#000000"; }
          m.fill = toHex(a.getColor());
        } else {                                             // Text: a sticky note
          const r = a.getRect();
          m.type = "note";
          m.pts = [P([r[0], r[1]])];
          m.color = toHex(a.getColor()) || "#f5b301";
        }
        if (sc) { m.scale = sc; if (!scales[p]) scales[p] = sc; }
        if (m.type === "length" || m.type === "area" || m.type === "perimeter") {   // the caption is the value; what follows it is the comment
          const lines = String(m.text).split(/\r?\n/);
          m.label = lines[0].trim();                       // kept: saved again as it is unless the editor recomputes it
          m.text = lines.slice(1).join("\n").trim();
        }
        out.push(m); byNum.set(num, m); taken.add(num);
      } catch (e) { /* an unusual annotation stays on the page as it is */ }
    }
    for (const a of later) {
      try {
        const o = a.getObject(), parent = byNum.get(objNum(o.get("IRT")));
        if (!parent) continue;
        const model = objName(o, "StateModel"), state = objName(o, "State");
        const date = isoOf(a.getModificationDate()) || isoOf(a.getCreationDate());
        if (model === "Review" && state) {
          const k = Object.keys(MK_STATES).find((x) => MK_STATES[x] === state) || "open";
          if (!parent._sd || (date && date > parent._sd)) { parent.status = k; parent._sd = date || ""; }
        } else parent.replies.push({ id: objStr(o, "NM") || mkId(), author: a.getAuthor() || "", date, text: a.getContents() || "" });
        taken.add(objNum(o));
      } catch (e) {}
    }
    if (!taken.size) continue;
    any = true;
    const arr = pobj.get("Annots"), keep = pdf.newArray();
    for (let k = 0; k < arr.length; k++) {
      const o = arr.get(k);
      let par = -1;
      try { const pp = o.get("Parent"); if (pp && !pp.isNull()) par = objNum(pp); } catch (e) {}
      if (taken.has(objNum(o)) || (objName(o, "Subtype") === "Popup" && taken.has(par))) continue;
      keep.push(o);
    }
    if (keep.length) pobj.put("Annots", keep); else pobj.delete("Annots");
  }
  for (const m of out) { delete m._sd; m.replies.sort((x, y) => String(x.date).localeCompare(String(y.date))); }
  return { markups: out, scales, any };
}

/** Write markups on the pages of doc (a copy being saved) as standard annotations. */
export function writeMarkups(doc, list, scales = {}) {
  const pages = new Map();
  const pageOf = (p) => { if (!pages.has(p)) { const pg = doc.loadPage(p); const b = pg.getBounds(); pages.set(p, { pg, ox: b[0], oy: b[1] }); } return pages.get(p); };
  const n = doc.countPages();
  for (const [p, sc] of Object.entries(scales || {})) {
    if (!sc || !sc.user || !(+p < n)) continue;             // a scale set in the editor: the page's viewport carries it
    const { pg } = pageOf(+p), b = pg.getBounds();
    const vp = doc.newDictionary(), bb = doc.newArray();
    for (const v of [0, 0, b[2] - b[0], b[3] - b[1]]) bb.push(v);
    vp.put("Type", doc.newName("Viewport")); vp.put("BBox", bb); vp.put("Measure", writeMeasure(doc, sc));
    const arr = doc.newArray(); arr.push(vp);
    pg.getObject().put("VP", arr);
  }
  for (const m of list || []) {
    if (!m || !(m.page >= 0 && m.page < n) || !Array.isArray(m.pts) || !m.pts.length) continue;
    const { pg, ox, oy } = pageOf(m.page);
    const T = (q) => [q[0] + ox, q[1] + oy];
    const R = () => { const [a, c] = m.pts; return [Math.min(a[0], c[0]) + ox, Math.min(a[1], c[1]) + oy, Math.max(a[0], c[0]) + ox, Math.max(a[1], c[1]) + oy]; };
    const sub = { rect: "Square", cloud: "Square", ellipse: "Circle", line: "Line", arrow: "Line", length: "Line", polyline: "PolyLine", perimeter: "PolyLine",
      polygon: "Polygon", cloudpoly: "Polygon", area: "Polygon", ink: "Ink", text: "FreeText", note: "Text" }[m.type];
    if (!sub) continue;
    try {
      const a = pg.createAnnotation(sub), o = a.getObject();
      const color = fromHex(m.color) || [0.9, 0.2, 0.18];
      const measure = m.type === "length" || m.type === "area" || m.type === "perimeter";
      if (sub === "Square" || sub === "Circle") a.setRect(R());
      else if (sub === "Line") a.setLine(T(m.pts[0]), T(m.pts[1] || m.pts[0]));
      else if (sub === "PolyLine" || sub === "Polygon") a.setVertices(m.pts.map(T));
      else if (sub === "Ink") a.setInkList((m.strokes && m.strokes.length ? m.strokes : [m.pts]).map((st) => st.map(T)));
      else if (sub === "FreeText") a.setRect(R());
      else { const q = T(m.pts[0]); a.setRect([q[0], q[1], q[0] + 20, q[1] + 20]); a.setIcon("Comment"); }
      if (sub === "FreeText") {
        a.setDefaultAppearance("Helv", Math.max(4, Math.min(144, +m.size || 12)), color);
        if (m.fill) a.setColor(fromHex(m.fill));
      } else {
        a.setColor(color);
        if (sub !== "Text") a.setBorderWidth(Math.max(0.25, Math.min(40, +m.width || 1.5)));
      }
      if (m.fill && (sub === "Square" || sub === "Circle" || sub === "Polygon")) a.setInteriorColor(fromHex(m.fill));
      if (m.type === "cloud" || m.type === "cloudpoly") { a.setBorderEffect("Cloudy"); a.setBorderEffectIntensity(1); }
      if (m.type === "arrow") a.setLineEndingStyles("None", "OpenArrow");
      if (m.type === "length") a.setLineEndingStyles("Butt", "Butt");
      if (m.opacity != null && m.opacity < 1) a.setOpacity(Math.max(0.05, +m.opacity));
      if (measure) {
        o.put("IT", doc.newName(m.type === "length" ? "LineDimension" : m.type === "area" ? "PolygonDimension" : "PolyLineDimension"));
        const sc = m.scale || scales[m.page];
        if (sc && sc.f > 0) o.put("Measure", writeMeasure(doc, sc));
      }
      const caption = measure ? [m.label || "", m.text || ""].filter(Boolean).join("\n") : m.text || "";
      a.setContents(caption);
      if (m.type === "length") a.setLineCaption(true);
      if (m.author) a.setAuthor(String(m.author));
      try { if (m.created) a.setCreationDate(new Date(m.created)); if (m.modified || m.created) a.setModificationDate(new Date(m.modified || m.created)); } catch (e) {}
      o.put("NM", doc.newString(String(m.id || mkId())));
      o.put("Subj", doc.newString(MK_SUBJ[m.type] || m.type));
      a.update();
      if ((m.type === "area" || m.type === "perimeter") && m.label) {     // polygons show no caption: the value as a text box at the centre
        const xs = m.pts.map((q) => q[0]), ys = m.pts.map((q) => q[1]);
        const cx = (Math.min(...xs) + Math.max(...xs)) / 2 + ox, cy = (Math.min(...ys) + Math.max(...ys)) / 2 + oy;
        const fs = 10, w = String(m.label).length * fs * 0.6 + 8;
        const lb = pg.createAnnotation("FreeText");
        lb.setRect([cx - w / 2, cy - fs * 0.8, cx + w / 2, cy + fs * 0.8]);
        lb.setDefaultAppearance("Helv", fs, color); lb.setQuadding(1); lb.setContents(String(m.label));
        lb.getObject().put("Subj", doc.newString("Measurement label")); lb.getObject().put("NM", doc.newString(String(m.id) + "-label"));
        lb.setFlags(4 | 128);                                  // printed, locked
        lb.update();
      }
      const reply = (text, author, date, id) => {
        const q = T(m.pts[0]), r = pg.createAnnotation("Text"), ro = r.getObject();
        r.setRect([q[0], q[1], q[0] + 20, q[1] + 20]);
        r.setContents(String(text || "")); if (author) r.setAuthor(String(author));
        try { if (date) { r.setCreationDate(new Date(date)); r.setModificationDate(new Date(date)); } } catch (e) {}
        ro.put("IRT", o); ro.put("NM", doc.newString(String(id || mkId())));
        r.setFlags(2 | 4);                                     // hidden on the page: viewers show it in the thread of its markup
        r.update();
        return ro;
      };
      for (const rp of m.replies || []) reply(rp.text, rp.author, rp.date, rp.id);
      if (m.status && MK_STATES[m.status]) {
        const ro = reply(`${MK_STATES[m.status]}`, m.statusBy || m.author, m.statusDate || m.modified || m.created, null);
        ro.put("StateModel", doc.newName("Review")); ro.put("State", doc.newName(MK_STATES[m.status]));
      }
    } catch (e) { /* one markup that cannot be written does not stop the others */ }
  }
}

/* ------------------------------------------------------------------ the engine */

export class Engine {
  /**
   * @param {object} opts
   *   manifest: fonts/fonts.json contents
   *   fetchBytes: async (source) -> Uint8Array   (bundled file or local font)
   *   persist: optional async (name, bytes) -> void, called after each change
   */
  constructor(opts) {
    this.fonts = new FontLibrary(opts.manifest, opts.fetchBytes);
    this.persist = opts.persist || null;
    this.allowFree = opts.allowFree !== false;   // download free fonts (Google Fonts...) when a PDF uses them
    this.s = null;   // current session
  }

  /* -------------------------------------------------- session & history */
  open(bytes, name, password) {
    let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let doc;
    try { doc = mupdf.Document.openDocument(data, "application/pdf"); }
    catch (e) { throw new EditError("This file could not be read as a PDF"); }
    let encrypted = false;                   // it asked for a password: what is saved no longer does
    if (doc.needsPassword()) {
      if (!password) throw new EditError("PASSWORD_REQUIRED");
      if (!doc.authenticatePassword(password)) throw new EditError("WRONG_PASSWORD");
      data = doc.asPDF().saveToBuffer("decrypt,regenerate-id=no").asUint8Array().slice();
      doc = mupdf.Document.openDocument(data, "application/pdf");
      encrypted = true;
    }
    let pdf = doc.asPDF();
    if (!pdf) throw new EditError("Not a PDF file");
    const head = new TextDecoder("latin1").decode(data.subarray(0, 16)).match(/^%PDF-(\d\.\d)/);   // the original's version, kept on save
    // text drawn in Stamp annotations becomes page text; the document is then reloaded, because MuPDF keeps the
    // pages it has loaded (with their old annotations) in memory
    try {
      if (flattenTextStamps(pdf)) {
        const merged = pdf.saveToBuffer("regenerate-id=no").asUint8Array().slice();
        pdf = mupdf.Document.openDocument(merged, "application/pdf").asPDF();
      }
    } catch (e) { /* left as they are: the page is still shown as it is */ }
    // markups (clouds, arrows, notes, measurements...) leave the pages and become the editor's list; they are
    // written back as annotations on save
    let marks = { markups: [], scales: {} };
    try {
      marks = takeMarkups(pdf);
      if (marks.any) pdf = mupdf.Document.openDocument(pdf.saveToBuffer("regenerate-id=no").asUint8Array().slice(), "application/pdf").asPDF();
    } catch (e) { marks = { markups: [], scales: {} }; }
    // check the new document fully before it replaces the open one (a broken PDF must not
    // leave the editor half-switched: OWASP A10)
    let fileId = null;                       // the original file ID, put back on every save
    try {
      const id = pdf.getTrailer().get("ID");
      if (id && id.isArray() && id.length === 2) fileId = [id.get(0).asByteString().slice(), id.get(1).asByteString().slice()];
    } catch (e) {}
    const next = { name: name || "document.pdf", doc: pdf, version: head ? head[1] : null, fileId, encrypted, tokens: [], undo: [], redo: [], fontRefs: new Map(),
                   markups: marks.markups, scales: marks.scales,
                   embCache: new Map(), textCache: new Map() };
    let n;
    try {
      n = pdf.countPages();
      if (!n) throw new Error("no page");
      for (let i = 0; i < n; i++) next.tokens.push(this._tok());
      const prev = this.s;
      this.s = next;
      try { return { ...this.info(), markups: next.markups, scales: next.scales }; }
      catch (e) { this.s = prev; throw e; }
    } catch (e) {
      if (e instanceof EditError) throw e;
      throw new EditError(/cycle|page tree/i.test(e.message) ? "This PDF is damaged (its page list is broken) and cannot be opened" : "This file could not be read as a PDF");
    }
  }

  _tok() { return Math.random().toString(36).slice(2, 10); }
  _need() { if (!this.s) throw new EditError("No document is open"); return this.s; }

  info() {
    const s = this._need();
    const pages = [];
    for (let i = 0; i < s.doc.countPages(); i++) {
      const p = s.doc.loadPage(i);
      const b = p.getBounds();
      const rot = p.getObject().getInheritable("Rotate");
      pages.push({ w: b[2] - b[0], h: b[3] - b[1], rotation: rot && !rot.isNull() ? ((rot.asNumber() % 360) + 360) % 360 : 0, v: s.tokens[i] });
    }
    return { name: s.name, pages, canUndo: s.undo.length > 0, canRedo: s.redo.length > 0, step: s.steps || 0, encrypted: !!s.encrypted };
  }

  _snapshot() {
    const s = this.s;
    return { data: s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice(), tokens: [...s.tokens] };
  }

  _checkpoint() {
    const s = this.s;
    s.steps = (s.steps || 0) + 1;                // each change made (undo and redo do not count): the page's history follows it
    s.undo.push(this._snapshot());
    s.lastRedo = s.redo.slice();             // kept in case the change turns out to be empty
    s.redo.length = 0;
    let total = s.undo.reduce((a, x) => a + x.data.length, 0);
    while (s.undo.length > MAX_UNDO || (s.undo.length > 1 && total > MAX_UNDO_BYTES)) {
      total -= s.undo.shift().data.length;
    }
  }

  /** The change just started did nothing: forget its undo step, give the redo history back. */
  _dropCheckpoint() {
    const s = this.s;
    if (!s.undo.length) return;
    s.undo.pop();
    s.steps = (s.steps || 1) - 1;
    s.redo = s.lastRedo || [];
    s.lastRedo = null;
  }

  _reload(data) {
    const s = this.s;
    s.doc = mupdf.Document.openDocument(data, "application/pdf").asPDF();
    s.fontRefs = new Map();
    s.embCache = new Map();
    s.textCache = new Map();
    s.origCache = null;
  }

  async _changed(pages) {
    const s = this.s;
    for (const p of pages) { s.tokens[p] = this._tok(); s.textCache.delete(p); }
    s.embCache = new Map();
    if (this.persist) this._schedulePersist();
  }

  _schedulePersist() {
    clearTimeout(this._pt);
    this._pt = setTimeout(() => this.flushPersist(), 800);
  }
  /** Write the recovery copy now (before the PDF is marked as saved, so a late copy cannot undo that). */
  flushPersist() {
    if (!this._pt || !this.persist || !this.s) return;
    clearTimeout(this._pt); this._pt = null;
    try { return this.persist(this.s.name, this.s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice()); } catch (e) { /* best effort */ }
  }

  undo() {
    const s = this._need();
    if (!s.undo.length) return this.info();
    s.redo.push(this._snapshot());
    const snap = s.undo.pop();
    this._reload(snap.data);
    s.tokens = snap.tokens;
    if (this.persist) this._schedulePersist();
    return this.info();
  }

  redo() {
    const s = this._need();
    if (!s.redo.length) return this.info();
    s.undo.push(this._snapshot());
    const snap = s.redo.pop();
    this._reload(snap.data);
    s.tokens = snap.tokens;
    if (this.persist) this._schedulePersist();
    return this.info();
  }

  /* -------------------------------------------------- rendering */
  render(pno, scale) {
    const s = this._need();
    scale = Math.max(0.1, Math.min(Number(scale) || 1, 5));
    const page = s.doc.loadPage(pno);
    const pix = page.toPixmap(M.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    const w = pix.getWidth(), h = pix.getHeight(), n = pix.getNumberOfComponents(), stride = pix.getStride();
    const src = pix.getPixels();
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      let si = y * stride, di = y * w * 4;
      for (let x = 0; x < w; x++, si += n, di += 4) {
        out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255;
      }
    }
    pix.destroy();
    return { w, h, pixels: out, v: s.tokens[pno] };
  }

  /* -------------------------------------------------- fonts used for new text */
  _embedded(page, fontObj) {
    // The PDF's own font (a Font from the text extraction), usable when it can encode the text.
    if (!fontObj) return null;
    const key = fontObj.getName();
    const s = this.s;
    if (!s.embCache.has(key)) s.embCache.set(key, fontObj);
    return s.embCache.get(key);
  }

  static covers(font, text) {
    for (const ch of text) {
      if (isSpace(ch)) continue;
      if (!font.encodeCharacter(ch.codePointAt(0))) return false;
    }
    return true;
  }

  /** The page's fonts that new text can be written with directly, by font name:
   *  name -> {num, kind, map: char -> code, width: code -> advance (1/1000 em)}.
   *  Type0 Identity-H fonts (the most common) use the PDF's own ToUnicode table, so every letter
   *  the document can show is available; simple fonts with a standard encoding use that encoding. */
  _origFonts(pno) {
    const s = this.s, key = pno + ":" + s.tokens[pno];
    s.origCache = s.origCache || new Map();
    if (s.origCache.has(key)) return s.origCache.get(key);
    const out = new Map();
    const nm = (o) => (o && o.isName() ? o.asName() : "");
    const strip = (n) => n.replace(/^[A-Z]{6}\+/, "").replace(/-Identity-[HV]$/, "");
    const done = new Set();
    const scan = (res, depth) => {
      if (!res || res.isNull() || depth > 2) return;
      const fonts = res.get("Font");
      if (fonts && !fonts.isNull()) fonts.forEach((f) => {
        try {
          if (!f.isIndirect() || done.has(f.asIndirect())) return;
          done.add(f.asIndirect());
          const info = readPdfFont(f, nm);
          if (!info) return;
          for (const n of info.names) if (n && !out.has(strip(n))) out.set(strip(n), { num: f.asIndirect(), ...info });
        } catch (e) { /* unusual font dictionary: skip */ }
      });
      const xo = res.get("XObject");
      if (xo && !xo.isNull()) xo.forEach((x) => { try { if (nm(x.get("Subtype")) === "Form") scan(x.get("Resources"), depth + 1); } catch (e) {} });
    };
    try { scan(s.doc.loadPage(pno).getObject().getInheritable("Resources"), 0); } catch (e) {}
    s.origCache.set(key, out);
    return out;
  }

  /** Chain entries for the PDF's own fonts of the same family and style as `sp`, on its page.
   *  A letter is reused only when its glyph is surely in the embedded font: the document already
   *  shows it in that font, or (TrueType, where the glyph can be checked) it has visible ink. */
  _origEntries(pno, sp, text) {
    const strip = (n) => n.replace(/^[A-Z]{6}\+/, "").replace(/-Identity-[HV]$/, "");
    const dicts = this._origFonts(pno);
    const need = new Set([...(text || "")].filter((ch) => !isSpace(ch)));
    const seen = new Map();                     // font name -> {sp, chars it shows, glyphs used per char}
    const collect = (q) => {
      for (const l of this._lines(q)) for (const x of l.spans) {
        const v = seen.get(x.fontName) || { sp: x, chars: new Set(), gids: new Map(), checked: 0, agree: 0 };
        for (const c of x.chars) {
          if (c.font.getName() !== x.fontName) continue;      // a look-alike letter merged into the text
          v.chars.add(c.c);
          if (c.gid == null || isSpace(c.c)) continue;
          const g = v.gids.get(c.c) || new Map();
          g.set(c.gid, (g.get(c.gid) || 0) + 1);
          v.gids.set(c.c, g);
        }
        seen.set(x.fontName, v);
      }
    };
    collect(pno);
    const sameFont = (x) => x.fontName === sp.fontName || (x.info.key === sp.info.key && x.bold === sp.bold && x.italic === sp.italic);
    const has = (ch) => [...seen.values()].some((v) => sameFont(v.sp) && v.chars.has(ch));
    const n = this.s.doc.countPages();
    for (let d = 1; d < n && d <= 10 && [...need].some((ch) => !has(ch)); d++) for (const q of [pno - d, pno + d]) if (q >= 0 && q < n) collect(q);
    const same = [...seen.values()].filter((v) => sameFont(v.sp));
    same.sort((a, b) => (b.sp.fontName === sp.fontName) - (a.sp.fontName === sp.fontName));
    const out = [], done = new Set();
    for (const { sp: x, chars, gids } of same) {
      const d = dicts.get(strip(x.fontName));
      if (!d || done.has(d.num)) continue;
      done.add(d.num);
      // Are the glyph numbers the codes of this font? (true for most embedded CID fonts) Then each
      // letter is written with the very glyph the document uses for it, not just any glyph that
      // the font labels with that letter (a PDF may label border pieces "1" or "-").
      let agree = 0, total = 0;
      if (d.kind === "cid" && d.byCode) for (const [ch, g] of gids) for (const [gid, n] of g) { total += n; if (d.byCode.get(gid) === ch) agree += n; }
      const known = total >= 3 && agree >= 0.95 * total;
      const map = new Map(), rise = new Map();
      if (known) {
        for (const [ch, g] of gids) {
          // the glyph used most often for this letter
          const gid = [...g].sort((a, b) => b[1] - a[1])[0][0];
          map.set(ch, gid);
        }
      }
      for (const [ch, code] of d.map) {
        if (map.has(ch)) continue;
        if (chars.has(ch) || ((d.gidIsCid || known) && hasInk(x.fontObj, code))) map.set(ch, code);
      }
      // glyphs this page uses as drawings (borders, rules) are never used to write letters
      for (const l of this._lines(pno)) for (const c of l.deco || []) if (c.gid != null && map.get(c.c) === c.gid) map.delete(c.c);
      if (!map.size) continue;
      // glyphs whose outline is stored shifted (the PDF moves them back where it draws them)
      if (known || d.gidIsCid) for (const [ch, code] of map) {
        if (!ON_BASELINE.test(ch)) continue;
        const ink = inkSpan(x.fontObj, code);
        if (ink && Math.abs(ink[0]) > 0.12) rise.set(code, ink[0]);
      }
      out.push({ id: "o:" + d.num, font: x.fontObj, label: sp.info.display, kind: "exact",
                 orig: { num: d.num, kind: d.kind, map, width: d.width, rise, known, fontName: x.fontName } });
    }
    return out;
  }

  /** Glyph id (or code, for the PDF's own fonts) of a character in a chain entry; 0 = not available. */
  _gid(fr, ch) {
    if (fr.orig) { const c = fr.orig.map.get(ch); return c === undefined ? 0 : c + 1; }   // +1: code 0 is valid
    try { return fr.font.encodeCharacter(ch.codePointAt(0)); } catch (e) { return 0; }
  }
  /** What to write in the content stream for this glyph. */
  _code(fr, ch, gid) {
    if (fr.orig) return hexN(gid - 1, fr.orig.kind === "cid" ? 4 : 2);
    return hexN(gid, 4);
  }
  /** Advance of a glyph, in text space units (size 1). */
  _adv(fr, gid) {
    if (fr.orig) return fr.orig.width(gid - 1);
    return fr.font.advanceGlyph(gid);
  }

  /** Fonts to draw `text` replacing span `sp` (or new text when sp is null), best first.
   *  Each character is drawn with the first font of the chain that has it, so a letter missing
   *  from the PDF's embedded subset does not switch the whole text to a look-alike font.
   *  Returns {fonts, font, id, label, kind, mixed}: font/id/label/kind describe the main font. */
  async resolveFont(sp, text, fontKey, bold, italic) {
    const info = sp ? sp.info : parsePdfFont("Arial");
    const b0 = sp ? sp.bold : false, i0 = sp ? sp.italic : false;
    bold = bold == null ? b0 : bold;
    italic = italic == null ? i0 : italic;
    const styled = bold !== b0 || italic !== i0;
    const lib = this.fonts, chain = [], seen = new Set();
    const push = (fr) => { if (fr && !seen.has(fr.id)) { seen.add(fr.id); chain.push(fr); } };
    let unreachable = false;                        // a font file could not be downloaded (offline, network error)
    const add = async (e, kind) => {
      if (!e || seen.has(e.id)) return;
      try { push({ id: e.id, font: await lib.font(e), label: e.label, kind, entry: e }); } catch (err) { unreachable = true; }
    };
    const missing = () => [...new Set([...text].filter((ch) => !isSpace(ch)))].filter((ch) => !chain.some((fr) => this._gid(fr, ch)));
    if (fontKey) {                                  // explicit user choice "b:key" / "l:key"
      const [k, key] = [fontKey.slice(0, 1), fontKey.slice(2)];
      await add(lib.lookup(key, bold, italic, k === "l" ? "local" : "bundled"), "chosen");
    } else if (sp) {
      // 0. the PDF's own font: every letter the document already shows in it is reused as is
      if (!styled && sp.pno != null) { try { for (const fr of this._origEntries(sp.pno, sp, text)) if (missing().length) push(fr); } catch (e) {} }
      // 1. same font installed on this computer (or added from a file)
      if (missing().length) await add(lib.lookup(info.key, bold, italic, "local", styled ? null : sp.font) || lib.lookup(info.base, bold, italic, "local"), styled ? "chosen" : "exact");
      // 2. the font embedded in the PDF, re-embedded (when its letters can be looked up)
      if (!styled && sp.fontObj && missing().length) {
        try { if (this._canEmbed(sp.fontObj) && missing().some((ch) => sp.fontObj.encodeCharacter(ch.codePointAt(0)))) push({ id: "e:" + sp.fontObj.getName(), font: sp.fontObj, label: info.display, kind: "exact" }); } catch (e) {}
      }
      // 3. the same font from the free font library, when it is a free font (downloaded on demand)
      if (this.allowFree && missing().length) {
        for (const e of lib.freeEntries(info, sp.font, bold, italic)) {
          if (!missing().length) break;
          if (e.subset !== "latin" && !missing().some((ch) => ch.codePointAt(0) > 0x7f)) continue;
          await add(e, styled ? "chosen" : "free");
        }
      }
      // 4. bundled font with the same character widths
      const ck = COMPATIBLE[info.key] || COMPATIBLE[info.base];
      if (ck && missing().length) await add(lib.lookup(ck, bold, italic, "bundled"), "compatible");
    }
    // 5. generic bundled fonts, for whatever is still missing
    const generic = sp && sp.serif ? "liberationserif" : sp && sp.mono ? "liberationmono" : "liberationsans";
    for (const k of [generic, "liberationsans", "dejavusans"]) if (!chain.length || missing().length) await add(lib.lookup(k, bold, italic, "bundled"), "fallback");
    // 6. the standard fonts built into the engine: no download, so editing works offline too
    if (!chain.length || missing().length) {
      const fam = sp && sp.serif ? "Times" : sp && sp.mono ? "Courier" : "Helvetica";
      const style = bold && italic ? (fam === "Times" ? "-BoldItalic" : "-BoldOblique") : bold ? "-Bold" : italic ? (fam === "Times" ? "-Italic" : "-Oblique") : (fam === "Times" ? "-Roman" : "");
      for (const nm of [...new Set([fam + style, fam === "Times" ? "Times-Roman" : fam, "Helvetica"])]) {
        if (chain.length && !missing().length) break;
        try { push({ id: "base:" + nm, font: new mupdf.Font(nm), label: nm.replace(/-(Roman|Oblique|BoldOblique)$/, ""), kind: "fallback" }); } catch (e) {}
      }
    }
    // never write a text with letters silently left out (“2,450.00” must not become “2,40.00”)
    const lost = missing();
    if (lost.length) throw new EditError((lost.length === 1 ? "This character cannot be written with the fonts available: " : "These characters cannot be written with the fonts available: ") +
      lost.slice(0, 8).join(" ") + "." + (unreachable ? " The editor's fonts could not be downloaded: check the internet connection and try again." : ""));
    // which font draws how many characters
    const counts = new Map();
    for (const ch of text) if (!isSpace(ch)) { const fr = this._pick(chain, ch); counts.set(fr, (counts.get(fr) || 0) + 1); }
    // entries of the same font (the PDF's own subsets, a downloaded copy...) count as one
    const byLabel = new Map();
    for (const [fr, n] of counts) { const k = fr.label + "|" + (fr.kind === "fallback" || fr.kind === "compatible" ? fr.kind : "same"); const v = byLabel.get(k) || [fr, 0]; v[1] += n; byLabel.set(k, v); }
    const used = [...byLabel.values()].sort((a, b) => b[1] - a[1]);
    const main = used.length ? used[0][0] : chain[0];
    const others = used.slice(1).filter((x) => x[0].label !== main.label);
    const n = others.reduce((a, x) => a + x[1], 0);
    let label = main.label;
    if (others.length) label += ` + ${others.map((x) => x[0].label).join(", ")} for ${n} character${n > 1 ? "s" : ""} it lacks`;
    const installed = [...counts.keys()].filter((fr) => fr.entry && fr.entry.source && fr.entry.source.type === "local").map((fr) => fr.entry.source.postscriptName);
    return { fonts: chain, font: main.font, id: main.id, label, kind: main.kind, mixed: n, mainLabel: main.label, installed };
  }

  /** First font of the chain that has this character (spaces: preferably the previous one). */
  _pick(chain, ch, prev) {
    if (isSpace(ch)) {
      if (prev && this._gid(prev, " ")) return prev;
      return chain.find((fr) => this._gid(fr, " ")) || chain[chain.length - 1];
    }
    return chain.find((fr) => this._gid(fr, ch)) || chain[chain.length - 1];
  }

  /** Split a line into runs of one font: [{fr, codes, adv}] (adv in text space units, size 1). */
  _runs(chain, line) {
    const runs = [];
    let prev = null;
    for (let ch of line) {
      if (isSpace(ch)) ch = " ";
      const fr = this._pick(chain, ch, prev);
      const gid = this._gid(fr, ch);
      if (!gid && !isSpace(ch)) continue;            // no font at all has it
      if (!gid) {                                    // a space no font has: leave a gap instead
        const w = 0.278, last = runs[runs.length - 1];
        if (last) { last.codes += `> -${w * 1000} <`; last.adv += w; }
        else runs.push({ fr, codes: `> -${w * 1000} <`, adv: w, rise: 0 });
        continue;
      }
      const adv = this._adv(fr, gid);
      const code = this._code(fr, ch, gid);
      const rise = (fr.orig && fr.orig.rise && fr.orig.rise.get(gid - 1)) || 0;
      const last = runs[runs.length - 1];
      if (last && last.fr === fr && last.rise === rise) { last.codes += code; last.adv += adv; }
      else runs.push({ fr, codes: code, adv, rise });
      prev = fr;
    }
    return runs;
  }

  /** Can this font of the PDF be embedded again? Not when it has no font file (Type3 fonts, whose
   *  letters are drawings, or fonts the PDF only names). Checked once per font, in a scratch PDF. */
  _canEmbed(font) {
    if (!font) return false;
    const k = font.getName();
    this._embedOk = this._embedOk || new Map();
    if (!this._embedOk.has(k)) {
      let ok = false;
      try { (this._scratch = this._scratch || new mupdf.PDFDocument()).addFont(font); ok = true; } catch (e) {}
      this._embedOk.set(k, ok);
    }
    return this._embedOk.get(k);
  }

  _fontRef(fontRes) {
    const s = this.s;
    if (!s.fontRefs.has(fontRes.id)) s.fontRefs.set(fontRes.id, s.doc.addFont(fontRes.font).asIndirect());
    return s.doc.newIndirect(s.fontRefs.get(fontRes.id));
  }

  _aliasFor(dict, num) {
    let found = null;
    dict.forEach((v, k) => { if (!found && v.isIndirect() && v.asIndirect() === num) found = k; });
    if (found) return found;
    let name = "PDFO" + num, n = 0;
    while (!dict.get(name).isNull()) name = "PDFO" + num + "_" + (++n);
    return name;
  }

  _alias(dict, prefix, id) {
    let h = 0;
    for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    let name = prefix + h.toString(36);
    let n = 0;
    while (true) {
      const ex = dict.get(name);
      if (!ex || ex.isNull()) return name;
      if (ex.isIndirect() && ex.asIndirect() === this.s.fontRefs.get(id)) return name;
      name = prefix + h.toString(36) + "_" + (++n);
    }
  }

  /** Font resource names on a page for every font of a chain. */
  _aliases(page, chain) {
    const doc = this.s.doc;
    const fdict = subDict(doc, pageResources(doc, page.getObject()), "Font");
    const out = new Map();
    for (const fr of chain) {
      const ref = fr.orig ? doc.newIndirect(fr.orig.num) : this._fontRef(fr);
      const alias = fr.orig ? this._aliasFor(fdict, fr.orig.num) : this._alias(fdict, "PDFE", fr.id);
      fdict.put(alias, ref);
      out.set(fr, alias);
    }
    return out;
  }

  /** Draw text lines. origin/dir in display coords; align uses extent [t0,t1] along dir. */
  _drawText(page, origin, dir, text, fontRes, size, color, align = "left", extent = [0, 0], opacity = 1) {
    const chain = fontRes.fonts || [fontRes];
    const inv = M.invert(page.getTransform());
    const [dx, dy] = dir, down = [-dy, dx];
    const [r, g, b] = rgb(color);
    const lines = text.split("\n").map((line) => (line.trim() ? this._runs(chain, line) : null));
    const used = [...new Set(lines.flat().filter(Boolean).map((run) => run.fr))];
    const alias = this._aliases(page, used);
    const gs = opacity < 1 ? `/${this._alphaState(page, opacity)} gs\n` : "";
    let ops = `q\n${gs}${fmt(r)} ${fmt(g)} ${fmt(b)} rg\nBT\n`;
    lines.forEach((runs, n) => {
      if (!runs) return;
      const w = runs.reduce((a, run) => a + run.adv, 0) * size;
      const t = align === "right" ? extent[1] - w : align === "center" ? (extent[0] + extent[1] - w) / 2 : 0;
      const off = n * 1.2 * size;
      const ox = origin[0] + t * dx + off * down[0], oy = origin[1] + t * dy + off * down[1];
      const trm = M.concat([size * dx, size * dy, size * dy, -size * dx, ox, oy], inv);
      ops += `${trm.map(fmt).join(" ")} Tm\n`;
      for (const run of runs) {
        // a glyph stored shifted is put back on the baseline with the text rise
        ops += `/${alias.get(run.fr)} 1 Tf ${run.rise ? fmt(-run.rise) + " Ts " : ""}[<${run.codes}>] TJ${run.rise ? " 0 Ts" : ""}\n`;
      }
    });
    ops += "ET\nQ";
    appendContent(this.s.doc, page, ops);
  }

  /** Draw characters at their original positions shifted by delta (moving keeps the exact
   *  letter spacing, kerning and justification of the original). */
  _drawChars(page, chars, dir, delta, fontRes, color) {
    const chain = fontRes.fonts || [fontRes];
    const inv = M.invert(page.getTransform());
    const [dx, dy] = dir;
    const [r, g, b] = rgb(color);
    const picks = chars.map((c) => (isSpace(c.c) ? null : this._pick(chain, c.c)));
    const alias = this._aliases(page, [...new Set(picks.filter(Boolean))]);
    let ops = `q\n${fmt(r)} ${fmt(g)} ${fmt(b)} rg\nBT\n`;
    let prev = null, cur = null, prevOwn = false;   // prev: {origin, adv} of the last glyph drawn
    chars.forEach((c, i) => {
      const fr = picks[i];
      if (!fr) { prev = null; return; }
      // the character's own glyph when it comes from the same font (moving keeps it identical);
      // the following letters of a ligature (ff, fi…) come with the same glyph: it is drawn once
      const own = fr.orig && fr.orig.known && c.gid != null && fr.orig.fontName === c.font.getName();
      const wNow = Math.abs((c.bbox[2] - c.bbox[0]) * dx) + Math.abs((c.bbox[3] - c.bbox[1]) * dy);
      if (prevOwn && c.gid == null && wNow < 0.05 * c.size && !/\p{M}/u.test(c.c)) return;   // drawn by the ligature glyph
      prevOwn = own;
      const gid = own ? c.gid + 1 : this._gid(fr, c.c);
      if (!gid) return;
      const sz = c.size;
      const adv = this._adv(fr, gid) * sz;
      const rise = own ? 0 : (fr.orig && fr.orig.rise && fr.orig.rise.get(gid - 1)) || 0;
      // the 2nd+ letters of a ligature (ff, fi, ffl...) come with zero width at the end of the
      // ligature: draw them right after the previous letter instead, at its natural advance
      const w = Math.abs((c.bbox[2] - c.bbox[0]) * dx) + Math.abs((c.bbox[3] - c.bbox[1]) * dy);
      let o = c.origin;
      if (prev && w < 0.05 * sz && !/\p{M}/u.test(c.c)) o = [prev.origin[0] + prev.adv * dx, prev.origin[1] + prev.adv * dy];
      const up = [dy, -dx];
      const trm = M.concat([sz * dx, sz * dy, sz * dy, -sz * dx, o[0] + delta[0] - rise * sz * up[0], o[1] + delta[1] - rise * sz * up[1]], inv);
      if (fr !== cur) { ops += `/${alias.get(fr)} 1 Tf\n`; cur = fr; }
      ops += `${trm.map(fmt).join(" ")} Tm\n<${this._code(fr, c.c, gid)}> Tj\n`;
      prev = { origin: o, adv };
    });
    ops += "ET\nQ";
    appendContent(this.s.doc, page, ops);
  }

  _fillRect(page, rect, color) {
    const inv = M.invert(page.getTransform());
    const pts = [[rect[0], rect[1]], [rect[2], rect[1]], [rect[2], rect[3]], [rect[0], rect[3]]].map((p) => xform(p, inv));
    const [r, g, b] = rgb(color);
    const path = pts.map((p, i) => `${fmt(p[0])} ${fmt(p[1])} ${i ? "l" : "m"}`).join("\n");
    appendContent(this.s.doc, page, `q\n${fmt(r)} ${fmt(g)} ${fmt(b)} rg\n${path}\nh f\nQ`);
  }

  _redact(page, rects, full = false) {
    for (const r of rects) {
      const a = page.createAnnotation("Redact");
      a.setRect(r);
    }
    if (full) page.applyRedactions(true, mupdf.PDFPage.REDACT_IMAGE_PIXELS, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    else page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
  }

  /** Font descriptors on a page whose Ascent/Descent are far too large. MuPDF decides
   *  which glyphs a removal touches from these values, so such fonts would make it
   *  take characters from the neighbouring lines too. */
  _badFontDescs(page) {
    const bad = new Map();
    const scan = (res, depth) => {
      if (!res || res.isNull() || depth > 2) return;
      const fonts = res.get("Font");
      if (fonts && !fonts.isNull()) fonts.forEach((f) => {
        let fd = f.get("FontDescriptor");
        if (!fd || fd.isNull()) { const ds = f.get("DescendantFonts"); if (ds && ds.isArray() && ds.length) fd = ds.get(0).get("FontDescriptor"); }
        if (!fd || fd.isNull() || !fd.isIndirect()) return;
        const a = fd.get("Ascent"), d = fd.get("Descent");
        const asc = a && a.isNumber() ? a.asNumber() : 0, desc = d && d.isNumber() ? d.asNumber() : 0;
        if (asc > 1100 || desc < -350) bad.set(fd.asIndirect(), { num: fd.asIndirect(), asc, desc });
      });
      const xo = res.get("XObject");
      if (xo && !xo.isNull()) xo.forEach((x) => {
        const sub = x.get("Subtype");
        if (sub && sub.isName() && sub.asName() === "Form") scan(x.get("Resources"), depth + 1);
      });
    };
    try { scan(page.getObject().getInheritable("Resources"), 0); } catch (e) { /* unusual structure: skip */ }
    return [...bad.values()];
  }

  /** Remove the text under `rects` on page pno - and only that text. */
  /** Remove the text under `rects` - and only that text. The PDF library sometimes takes more
   *  (glyphs whose box merely touches the area) or moves the glyphs that follow the removed ones
   *  on a slanted line; so the page's glyphs are compared before and after, and every glyph that
   *  was not meant to go is put back exactly where it was. */
  _redactPage(pno, rects, keepOthers = true, onlyKeys = null) {
    if (!keepOthers) { this._redactOnly(pno, rects); return; }
    const before = this._glyphSnapshot(pno);
    const inside = (g) => { const c = glyphCentre(g); return rects.some((r) => c[0] >= r[0] - 0.05 && c[0] <= r[2] + 0.05 && c[1] >= r[1] - 0.05 && c[1] <= r[3] + 0.05); };
    // the edited text is level (or vertical): letters drawn at a slant across it - a stamp, a
    // watermark - are not part of it and are always put back
    const level = (g) => { const a = Math.abs(Math.atan2(g.m[1], g.m[0])) % (Math.PI / 2); return Math.min(a, Math.PI / 2 - a) < 0.05; };
    const intended = onlyKeys || new Set(before.filter((g) => inside(g) && level(g)).map((g) => g.key));
    this._redactOnly(pno, rects);
    const was = new Set(before.map((g) => g.key));
    for (let round = 0; round < 4; round++) {
      // glyphs that moved by themselves: take them away (they are redrawn at their place below);
      // a removal matches a glyph by the centre of its outline, so aim there
      const moved = this._glyphSnapshot(pno).filter((g) => !was.has(g.key));
      if (!moved.length) break;
      this._redactOnly(pno, moved.map((g) => { const c = glyphCentre(g); return [c[0] - 0.05, c[1] - 0.05, c[0] + 0.05, c[1] + 0.05]; }));
    }
    const now = new Set(this._glyphSnapshot(pno).map((g) => g.key));
    const lost = before.filter((g) => !intended.has(g.key) && !now.has(g.key));
    // in reading order: line by line (direction, then distance across), then along the line
    const keyOf = (g) => { const l = Math.hypot(g.m[0], g.m[1]) || 1, d = [g.m[0] / l, g.m[1] / l];
      return [Math.round(Math.atan2(d[1], d[0]) * 50), Math.round((g.x * -d[1] + g.y * d[0]) * 2), g.x * d[0] + g.y * d[1]]; };
    lost.sort((a, b) => { const ka = keyOf(a), kb = keyOf(b); return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2]; });
    if (lost.length) this._putGlyphs(pno, lost);
    this._lastLost = lost;
  }

  /** Every glyph drawn on a page: font, glyph id, character, exact matrix, colour. */
  _glyphSnapshot(pno) {
    const out = [];
    const toRgb = (cs, c) => {
      const n = cs ? cs.getNumberOfComponents() : c.length;
      if (n === 1) return [c[0], c[0], c[0]];
      if (n === 4) return [(1 - c[0]) * (1 - c[3]), (1 - c[1]) * (1 - c[3]), (1 - c[2]) * (1 - c[3])];
      return [c[0] || 0, c[1] || 0, c[2] || 0];
    };
    try {
      const dev = new mupdf.Device({ fillText(text, ctm, cs, color, alpha) {
        const rgbc = toRgb(cs, color || [0]), a = alpha == null ? 1 : Math.round(alpha * 100) / 100;
        text.walk({ showGlyph(font, trm, gid, unicode) {
          if (gid < 0) return;
          const m = M.concat(trm, ctm), name = font.getName();
          out.push({ font: name, fontObj: font, gid, unicode, m, x: m[4], y: m[5], rgb: rgbc, alpha: a, key: `${name}|${gid}|${Math.round(m[4] * 8)}|${Math.round(m[5] * 8)}` });
        } });
      } });
      this.s.doc.loadPage(pno).run(dev, M.identity);
      dev.close();
    } catch (e) { /* page with unreadable content: compare nothing */ }
    return out;
  }

  /** Draw glyphs exactly as they were (same font object, glyph, matrix and colour). */
  _putGlyphs(pno, glyphs) {
    const s = this.s, page = s.doc.loadPage(pno);
    const strip = (n) => n.replace(/^[A-Z]{6}\+/, "").replace(/-Identity-[HV]$/, "");
    s.origCache = null;
    const dicts = this._origFonts(pno);
    const byFont = new Map();
    for (const g of glyphs) {
      const d = dicts.get(strip(g.font));
      if (!d) continue;
      let code = null;
      const ch = g.unicode > 0 ? String.fromCodePoint(g.unicode) : "";
      if (d.kind === "cid") { if (!d.byCode || d.byCode.get(g.gid) === ch || !d.byCode.has(g.gid) && !ch) code = hexN(g.gid, 4); }
      else if (ENC[d.kind] && ENC[d.kind].has(ch)) code = hexN(ENC[d.kind].get(ch), 2);
      if (code === null) continue;
      if (!byFont.has(d.num)) byFont.set(d.num, []);
      byFont.get(d.num).push({ ...g, code });
    }
    if (!byFont.size) return;
    const fdict = subDict(s.doc, pageResources(s.doc, page.getObject()), "Font");
    const inv = M.invert(page.getTransform());
    let ops = "q\nBT\n";
    for (const [num, list] of byFont) {
      const alias = this._aliasFor(fdict, num);
      fdict.put(alias, s.doc.newIndirect(num));
      ops += `/${alias} 1 Tf\n`;
      // each letter with its colour and its transparency (a stamp or a watermark is often see-through)
      let alpha = 1;
      for (const g of list) {
        if ((g.alpha ?? 1) !== alpha) { alpha = g.alpha ?? 1; ops += `/${this._alphaState(page, alpha)} gs\n`; }
        ops += `${g.rgb.map(fmt).join(" ")} rg ${M.concat(g.m, inv).map(fmt).join(" ")} Tm <${g.code}> Tj\n`;
      }
      if (alpha !== 1) ops += `/${this._alphaState(page, 1)} gs\n`;
    }
    ops += "ET\nQ";
    appendContent(s.doc, page, ops);
  }

  _redactOnly(pno, rects, full = false) {
    const s = this.s;
    const bad = this._badFontDescs(s.doc.loadPage(pno));
    if (!bad.length) { this._redact(s.doc.loadPage(pno), rects, full); return; }
    // Work on a fresh copy in which those fonts are loaded with sane metrics, then restore them.
    const tmp = mupdf.Document.openDocument(s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice(), "application/pdf").asPDF();
    for (const b of bad) { const fd = tmp.newIndirect(b.num); fd.put("Ascent", Math.min(b.asc, 950)); fd.put("Descent", Math.max(b.desc, -250)); }
    this._redact(tmp.loadPage(pno), rects, full);
    for (const b of bad) { const fd = tmp.newIndirect(b.num); fd.put("Ascent", b.asc); fd.put("Descent", b.desc); }
    s.doc = tmp;            // object numbers are unchanged, so fontRefs stay valid
    s.origCache = null;
    s.textCache = new Map();
  }

  /* -------------------------------------------------- text model */
  _offset(page) { const b = page.getBounds(); return [b[0], b[1]]; }

  /** Lines of a page: [{bi, li, dir, spans:[{id, chars, ...}]}], cached per page version. */
  _lines(pno) {
    const s = this.s;
    const cached = s.textCache.get(pno);
    if (cached && cached.v === s.tokens[pno]) return cached.lines;
    const page = s.doc.loadPage(pno);
    const st = page.toStructuredText("preserve-whitespace,preserve-ligatures");
    const lines = [];
    let bi = -1, li = 0, cur = null;
    st.walk({
      beginTextBlock() { bi++; li = 0; },
      beginLine(bbox, wmode, dir) { cur = { bi, li: li++, dir, chars: [] }; },
      onChar(c, origin, font, size, quad, color) {
        cur.chars.push({ c, origin, bbox: tightBox(quad, origin, size, cur.dir), size, font, color });
      },
      endLine() { if (cur && cur.chars.length) lines.push(cur); cur = null; },
    });
    st.destroy();
    // which glyph draws each character, and exactly where (to move text and restore drawings
    // with their own glyphs, never with another glyph that has the same letter)
    try {
      const drawn = new Map();
      const dev = new mupdf.Device({ fillText(text, ctm) {
        text.walk({ showGlyph(font, trm, glyph, unicode) {
          if (glyph < 0) return;                  // 2nd+ letters of a ligature: no glyph of their own
          const m = M.concat(trm, ctm), k = font.getName() + "|" + unicode;
          if (!drawn.has(k)) drawn.set(k, []);
          drawn.get(k).push({ gid: glyph, m });
        } });
      } });
      page.run(dev, M.identity);
      dev.close();
      for (const l of lines) for (const c of l.chars) {
        const list = drawn.get(c.font.getName() + "|" + c.c.codePointAt(0));
        if (!list) continue;
        const i = list.findIndex((g) => Math.abs(g.m[4] - c.origin[0]) < 0.3 && Math.abs(g.m[5] - c.origin[1]) < 0.3);
        if (i >= 0) { c.gid = list[i].gid; c.dtrm = list[i].m; list.splice(i, 1); }
      }
    } catch (e) { /* glyphs unknown: the text model still works */ }
    // Some generators draw table borders and dotted rules with glyphs and label them as text
    // ("1" for a vertical border, "-" for rule pieces). They are part of the drawing, not of the
    // words: keep them on the page untouched, but out of the text that is searched and edited.
    //  - zero-width characters that are not letters (rule pieces between digits)
    //  - "digits" much narrower than the font's real digits (digits are all the same width)
    const width = (c, d) => Math.abs((c.bbox[2] - c.bbox[0]) * d[0]) + Math.abs((c.bbox[3] - c.bbox[1]) * d[1]);
    const digitW = new Map();
    for (const l of lines) {
      const d = rdir(l.dir) || [1, 0];
      for (const c of l.chars) {
        if (!/\p{Nd}/u.test(c.c)) continue;
        const k = c.font.getName() + "|" + rd(c.size);
        if (!digitW.has(k)) digitW.set(k, []);
        digitW.get(k).push(width(c, d));
      }
    }
    for (const [k, ws] of digitW) { ws.sort((a, b) => a - b); digitW.set(k, ws[Math.floor(ws.length / 2)]); }
    for (const l of lines) {
      const d = rdir(l.dir) || [1, 0];
      l.deco = [];
      l.chars = l.chars.filter((c) => {
        if (isSpace(c.c)) return true;
        const w = width(c, d);
        let deco = (w < 0.08 * c.size && !/[\p{L}\p{M}]/u.test(c.c)) ||
                   (/[-_=~\ufffd]/.test(c.c) && w > 0.9 * c.size);       // a "-" wider than a letter is a rule
        if (!deco && /\p{Nd}/u.test(c.c)) {
          const ref = digitW.get(c.font.getName() + "|" + rd(c.size));
          deco = ref >= 0.4 * c.size && w < 0.6 * ref;
        }
        if (deco) l.deco.push(c);
        return !deco;
      });
    }
    for (let i = lines.length - 1; i >= 0; i--) if (!lines[i].chars.some((c) => !isSpace(c.c))) lines.splice(i, 1);
    for (const l of lines) {
      l.spans = [];
      let sp = null, lastInk = null;
      const d = rdir(l.dir) || [1, 0];
      const along = (p) => p[0] * d[0] + p[1] * d[1];
      for (const ch of l.chars) {
        const fname = ch.font.getName();
        const key = fname + "|" + rd(ch.size) + "|" + hex(ch.color);
        // a wide gap (another column of a table) starts a new piece of text
        const start = Math.min(along([ch.bbox[0], ch.bbox[1]]), along([ch.bbox[2], ch.bbox[3]]));
        const far = lastInk !== null && !isSpace(ch.c) && start - lastInk > 2 * ch.size;
        if (!isSpace(ch.c)) lastInk = Math.max(along([ch.bbox[0], ch.bbox[1]]), along([ch.bbox[2], ch.bbox[3]]));
        if (far) {
          while (sp && sp.chars.length && isSpace(sp.chars[sp.chars.length - 1].c)) sp.chars.pop();
          sp = null;
        }
        if (!sp || sp.key !== key) {
          sp = { key, chars: [], fontName: fname, fontObj: ch.font, size: ch.size, color: ch.color, gap: far };
          l.spans.push(sp);
        }
        sp.chars.push(ch);
      }
      // A few letters an edit drew with a look-alike font (the PDF's font lacked them) stay part
      // of the surrounding text, so clicking it edits the whole piece again.
      const lookalike = (x) => /^(liberation(sans|serif|mono)|carlito|caladea|dejavusans)/.test(parsePdfFont(x.fontName).key);
      const style = (x) => { const i = parsePdfFont(x.fontName); let b = i.bold, it = i.italic; try { b = b || x.fontObj.isBold(); it = it || x.fontObj.isItalic(); } catch (e) {} return (b ? "B" : "") + (it ? "I" : ""); };
      const near = (a, b) => a && b && Math.abs(a.size - b.size) < 0.05 && hex(a.color) === hex(b.color) && style(a) === style(b);
      for (let i = 0; i < l.spans.length; i++) {
        const x = l.spans[i];
        if (!lookalike(x) || x.chars.filter((c) => !isSpace(c.c)).length > 3) continue;
        const prev = l.spans[i - 1], next = l.spans[i + 1];
        // the host is the PDF's own text: another font, or the same family (when the PDF's font is
        // itself one of the look-alikes, e.g. a PDF made with Liberation Sans)
        const fam = (a) => parsePdfFont(a.fontName).key;
        const ok = (h) => near(h, x) && (!lookalike(h) || fam(h) === fam(x)) && !(h === next && next.gap);
        const host = ok(prev) && !x.gap ? prev : next && ok(next) ? next : null;
        if (!host) continue;
        if (host === prev) { prev.chars.push(...x.chars); l.spans.splice(i, 1); i--; }
        else { next.chars.unshift(...x.chars); l.spans.splice(i, 1); i--; }
      }
      // pieces of one text: the same font, or the same family drawn from two copies of it (the PDF's
      // subset and the full font an edit added for the letters the subset lacks)
      for (let i = 1; i < l.spans.length; i++) {
        const a = l.spans[i - 1], b = l.spans[i];
        const sameFam = parsePdfFont(a.fontName).key === parsePdfFont(b.fontName).key && near(a, b);
        if ((b.key === a.key || sameFam) && !b.gap) { a.chars.push(...b.chars); l.spans.splice(i, 1); i--; }
      }
      l.spans.forEach((sp, si) => {
        sp.id = `${l.bi}.${l.li}.${si}`;
        sp.text = norm(sp.chars.map((c) => c.c).join(""));
        sp.info = parsePdfFont(sp.fontName);
        let fb = false, fi = false, fs = false, fm = false;
        try { fb = sp.fontObj.isBold(); fi = sp.fontObj.isItalic(); fs = sp.fontObj.isSerif(); fm = sp.fontObj.isMono(); } catch (e) {}
        // the family name says more than the PDF's flags ("Microsoft Sans Serif" is flagged serif)
        const nm = sp.info.base;
        if (/mono|courier|consol|menlo|typewriter/.test(nm)) { fm = true; fs = false; }
        else if (/sans|arial|helvet|calibri|verdana|tahoma|segoe|aptos|roboto|gothic|grotesk/.test(nm)) { fs = false; fm = false; }
        else if (/serif|times|roman|minion|garamond|georgia|cambria|book|palat|caslon|baskerv/.test(nm)) { fs = true; fm = false; }
        sp.bold = sp.info.bold || fb;
        sp.italic = sp.info.italic || fi;
        sp.serif = fs; sp.mono = fm;
        sp.font = sp.fontName;
        sp.pno = pno;
      });
      delete l.chars;
    }
    s.textCache.set(pno, { v: s.tokens[pno], lines });
    return lines;
  }

  /** Guess each span's alignment from nearby lines sharing its left/right edge or centre. */
  _alignMap(lines) {
    const groups = new Map();
    for (const l of lines) {
      const dr = rdir(l.dir);
      if (!dr) continue;
      for (const sp of l.spans) {
        const cs = sp.chars.filter((c) => !isSpace(c.c));
        if (!cs.length) continue;
        let a = Infinity, z = -Infinity;
        for (const c of cs) {
          const p1 = c.bbox[0] * dr[0] + c.bbox[1] * dr[1], p2 = c.bbox[2] * dr[0] + c.bbox[3] * dr[1];
          a = Math.min(a, p1, p2); z = Math.max(z, p1, p2);
        }
        const o = cs[0].origin;
        const perp = o[0] * -dr[1] + o[1] * dr[0];
        const k = axisKey(dr);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push({ perp, id: sp.id, a, z, size: sp.size });
      }
    }
    const out = new Map(), tol = 0.8;
    for (const items of groups.values()) {
      items.sort((x, y) => x.perp - y.perp);
      for (const it of items) {
        const reach = 4 * Math.max(it.size, 4);
        let nl = 0, nr = 0, nc = 0;
        for (const o of items) {
          if (o.id === it.id || Math.abs(o.perp - it.perp) < 0.5 || Math.abs(o.perp - it.perp) > reach) continue;
          const L = Math.abs(it.a - o.a) <= tol, R = Math.abs(it.z - o.z) <= tol;
          if (L && R) continue;
          if (L) nl++;
          else if (R) nr++;
          else if (Math.abs((it.a + it.z) - (o.a + o.z)) / 2 <= tol && Math.abs((it.z - it.a) - (o.z - o.a)) > 3) nc++;
        }
        out.set(it.id, nr > nl && nr >= nc ? "right" : nc > nl && nc > nr ? "center" : "left");
      }
    }
    return out;
  }

  /** What resolveFont will most likely pick, without loading any font file. */
  _predictFont(sp, origOk) {
    const lib = this.fonts, info = sp.info;
    const local = lib.lookup(info.key, sp.bold, sp.italic, "local", sp.font) || lib.lookup(info.base, sp.bold, sp.italic, "local");
    const ck = COMPATIBLE[info.key] || COMPATIBLE[info.base];
    const compat = ck ? lib.lookup(ck, sp.bold, sp.italic, "bundled") : null;
    const generic = lib.lookup(sp.serif ? "liberationserif" : sp.mono ? "liberationmono" : "liberationsans", sp.bold, sp.italic, "bundled");
    const free = this.allowFree ? lib.freeEntries(info, sp.font, sp.bold, sp.italic) : [];
    const backup = free.length ? free[0].label + " (free font)" : compat ? compat.label : null;
    if (local) return { label: local.family, kind: "exact", previewId: local.id };
    if (origOk) return { label: info.display, kind: "embedded", previewId: (free[0] || compat || generic || {}).id || null, compatLabel: backup };
    let emb = false;
    try { emb = this._canEmbed(sp.fontObj) && (sp.fontObj.encodeCharacter(65) > 0 || [...sp.text].some((ch) => !isSpace(ch) && sp.fontObj.encodeCharacter(ch.codePointAt(0)) > 0)); } catch (e) {}
    if (emb) return { label: info.display, kind: "embedded", previewId: (free[0] || compat || generic || {}).id || null, compatLabel: backup };
    if (free.length) return { label: free[0].label, kind: "free", previewId: free[0].id };
    if (compat) return { label: compat.label, kind: "compatible", previewId: compat.id };
    return { label: generic ? generic.label : "Helvetica", kind: "fallback", previewId: generic ? generic.id : null };
  }

  /** Names of the fonts that draw characters on a page, letter by letter (for checks and tests). */
  fontsUsed(pno, contains) {
    const out = new Set();
    for (const l of this._lines(pno)) {
      const line = l.spans.map((sp) => sp.text).join("");
      if (contains && !line.includes(contains)) continue;
      for (const sp of l.spans) for (const c of sp.chars) if (!isSpace(c.c)) out.add(c.font.getName().replace(/^[A-Z]{6}\+/, ""));
    }
    return [...out];
  }

  setFreeCatalog(cat) { this.fonts.free = cat; if (this.s) this.s.textCache = new Map(); }
  setFreeFonts(on) { this.allowFree = !!on; if (this.s) this.s.textCache = new Map(); return this.allowFree; }

  pageText(pno) {
    const s = this._need();
    const page = s.doc.loadPage(pno);
    const [ox, oy] = this._offset(page);
    const lines = this._lines(pno);
    const amap = this._alignMap(lines);
    const out = [], origOk = new Map();
    for (const l of lines) {
      for (const sp of l.spans) {
        if (!sp.text.trim()) continue;
        const ink = sp.chars.filter((c) => !isSpace(c.c));
        let bbox = sp.chars[0].bbox, tbox = ink[0].bbox;
        for (const c of sp.chars) bbox = union(bbox, c.bbox);
        for (const c of ink) tbox = union(tbox, c.bbox);
        if (!origOk.has(sp.fontName)) { let ok = false; try { ok = this._origEntries(pno, sp, "").length > 0; } catch (e) {} origOk.set(sp.fontName, ok); }
        const pred = this._predictFont(sp, origOk.get(sp.fontName));
        const sh = (r) => [rd(r[0] - ox), rd(r[1] - oy), rd(r[2] - ox), rd(r[3] - oy)];
        out.push({
          id: sp.id, text: sp.text, bbox: sh(bbox), tbox: sh(tbox),
          origin: [rd(ink[0].origin[0] - ox), rd(ink[0].origin[1] - oy)],
          size: rd(sp.size), color: hex(sp.color), font: sp.font.replace(/^[A-Z]{6}\+/, ""), family: sp.info.display,
          bold: sp.bold, italic: sp.italic, serif: sp.serif, mono: sp.mono,
          editable: !!rdir(l.dir) && !/GlyphLess/i.test(sp.fontName), ocr: /GlyphLess/i.test(sp.fontName), garbled: sp.text.includes("\ufffd"),
          displayDir: [rd(l.dir[0]), rd(l.dir[1])],
          matchedFont: pred.label, fontKind: pred.kind, exact: ["exact", "embedded", "free"].includes(pred.kind),
          compatLabel: pred.compatLabel || null, previewId: pred.previewId,
          align: amap.get(sp.id) || "left",
        });
      }
    }
    // tick boxes drawn as text: a click ticks or unticks them (box: "empty" | "checked" | "mark")
    try { for (const [id, v] of this.checkboxes(pno, out)) { const x = out.find((o) => o.id === id); if (x) x.box = v.kind === "mark" ? "mark" : v.state; } } catch (e) {}
    return out;
  }

  /** Removal rectangle for chars[i0:i1] (baseline band only, so neighbour lines are safe). */
  _band(l, chars, i0, i1, size) {
    const d = rdir(l.dir);
    if (!d) throw new EditError("This text is tilted and cannot be edited");
    const [dx, dy] = d, up = [dy, -dx];
    const o = chars[i0].origin;
    const proj = (c) => {
      const r = c.bbox;
      const ts = [[r[0], r[1]], [r[2], r[3]]].map((p) => (p[0] - o[0]) * dx + (p[1] - o[1]) * dy);
      return [Math.min(...ts), Math.max(...ts)];
    };
    const [t0a, t0b] = proj(chars[i0]), [t1a, t1b] = proj(chars[i1 - 1]);
    const t0 = t0a + 0.15 * (t0b - t0a), t1 = t1b - 0.15 * (t1b - t1a);
    const pts = [];
    for (const t of [t0, t1]) for (const u of [-0.08 * size, 0.6 * size]) pts.push([o[0] + t * dx + u * up[0], o[1] + t * dy + u * up[1]]);
    const rect = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
    return { rect, origin: o, dir: d, extent: [t0a, t1b] };
  }

  /** Length along the line of characters i0..i1-1 (start of the first to end of the last). */
  _extent(l, chars, i0, i1) {
    const d = rdir(l.dir) || [1, 0], o = chars[i0].origin;
    const t = (p) => (p[0] - o[0]) * d[0] + (p[1] - o[1]) * d[1];
    const last = chars[i1 - 1].bbox;
    return Math.max(t([last[0], last[1]]), t([last[2], last[3]])) - Math.min(0, t([chars[i0].bbox[0], chars[i0].bbox[1]]));
  }

  _findSpan(pno, id) {
    for (const l of this._lines(pno)) for (const sp of l.spans) if (sp.id === id) return { l, sp };
    return null;
  }

  /* -------------------------------------------------- operations */
  async editSpan(pno, spanId, expected, newText, o = {}) {
    const s = this._need();
    const t = this._findSpan(pno, spanId);
    if (!t || t.sp.text !== expected) throw new EditError("The page changed: click the text again");
    const { l, sp } = t;
    const auto = this._alignMap(this._lines(pno)).get(spanId) || "left";
    let align = o.align;
    const realign = ["left", "right", "center"].includes(align) && align !== auto;
    if (!["left", "right", "center"].includes(align)) align = auto;
    const chars = sp.chars;
    let i0 = 0;
    while (i0 < chars.length && isSpace(chars[i0].c)) i0++;
    let i1 = chars.length;
    while (i1 > i0 && isSpace(chars[i1 - 1].c)) i1--;
    const old = sp.text.slice(i0, i1);
    newText = String(newText).replace(/\r/g, "");
    const styled = realign || ["fontKey", "size", "color", "bold", "italic"].some((k) => o[k] != null);
    if (newText === old && !styled && !Number(o.dx) && !Number(o.dy)) return { ...this.info(), changed: [], font: null };
    const band = this._band(l, chars, i0, i1, sp.size);
    let size = o.size ? Number(o.size) : sp.size;
    const color = o.color || sp.color;
    let fontRes = null;
    if (newText.trim()) fontRes = await this.resolveFont(sp, newText, o.fontKey, o.bold, o.italic);
    this._checkpoint();
    this._redactPage(pno, [band.rect]);
    if (fontRes) {
      if (o.fit) {
        const w = Math.max(...newText.split("\n").map((ln) => this._runs(fontRes.fonts, ln).reduce((a, r) => a + r.adv, 0) * size));
        const width = band.extent[1] - band.extent[0];
        if (w > width && width > 0) size = Math.max(size * width / w, size * 0.5);
      }
      const mdx = Number(o.dx) || 0, mdy = Number(o.dy) || 0;     // edited AND moved in one step
      this._drawText(s.doc.loadPage(pno), [band.origin[0] + mdx, band.origin[1] + mdy], band.dir, newText, fontRes, size, color, align, band.extent);
    }
    await this._changed([pno]);
    return { ...this.info(), changed: [pno], font: fontRes && fontRes.label, fontKind: fontRes && fontRes.kind,
             exact: !!fontRes && fontRes.kind === "exact", mixed: fontRes ? fontRes.mixed : 0, size: rd(size), align,
             installed: fontRes ? fontRes.installed : [] };
  }

  _width(font, line, size) {
    let w = 0;
    for (const ch of line) { let g = font.encodeCharacter(ch.codePointAt(0)); if (!g && isSpace(ch)) g = font.encodeCharacter(32); w += font.advanceGlyph(g) * size; }
    return w;
  }

  _matcher(query, matchCase, wholeWord) {
    let pat = norm(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (wholeWord) pat = "(?<![\\p{L}\\p{N}_])" + pat + "(?![\\p{L}\\p{N}_])";
    return new RegExp(pat, "gu" + (matchCase ? "" : "i"));
  }

  find(query, matchCase, wholeWord) {
    const s = this._need();
    if (!query) return [];
    const rx = this._matcher(query, matchCase, wholeWord);
    const hits = [];
    for (let pno = 0; pno < s.doc.countPages(); pno++) {
      const [ox, oy] = this._offset(s.doc.loadPage(pno));
      for (const l of this._lines(pno)) {
        const chars = l.spans.flatMap((sp) => sp.chars);
        const text = l.spans.map((sp) => sp.text).join("");
        for (const m of text.matchAll(rx)) {
          if (!m[0].length) continue;
          let r = chars[m.index].bbox;
          for (const c of chars.slice(m.index, m.index + m[0].length)) r = union(r, c.bbox);
          hits.push({ page: pno, bbox: [rd(r[0] - ox), rd(r[1] - oy), rd(r[2] - ox), rd(r[3] - oy)] });
        }
      }
    }
    return hits;
  }

  /** Replace every match, or only the k-th match of a page (only = [page, k], in find() order). */
  async replaceAll(query, repl, matchCase, wholeWord, only) {
    const s = this._need();
    if (!query) throw new EditError("Nothing to search for");
    const rx = this._matcher(query, matchCase, wholeWord);
    const plan = [];
    let total = 0, skipped = 0;
    for (let pno = 0; pno < s.doc.countPages(); pno++) {
      if (only && pno !== only[0]) continue;
      const lines = this._lines(pno);
      const amap = this._alignMap(lines);
      const ops = [];
      let k = -1;
      for (const l of lines) {
        const texts = l.spans.map((sp) => sp.text);
        const starts = [];
        let pos = 0;
        for (const t of texts) { starts.push(pos); pos += t.length; }
        const per = new Map();
        for (const m of texts.join("").matchAll(rx)) {
          if (!m[0].length) continue;
          k++;
          if (only && k !== only[1]) continue;
          let si = 0;
          for (let i = 0; i < starts.length; i++) if (starts[i] <= m.index) si = i;
          const a = m.index - starts[si], z = a + m[0].length;
          if (z > texts[si].length || !rdir(l.dir)) { skipped++; continue; }
          if (!per.has(si)) per.set(si, []);
          per.get(si).push([a, z]);
        }
        for (const [si, ms] of per) {
          const sp = l.spans[si], text = texts[si], chars = sp.chars;
          const align = amap.get(sp.id) || "left";
          // Preferred: redraw only the matched characters, so nothing else on the line is touched
          // (other text keeps its exact glyphs, borders drawn as text stay borders). Possible when
          // nothing but spaces follows the match, or when the replacement has the same width.
          const first = chars.findIndex((c) => !isSpace(c.c));
          const local = ms.map(([a, z]) => {
            const tailEmpty = !text.slice(z).trim(), whole = a <= first && tailEmpty;
            const al = whole ? align : tailEmpty && align === "right" ? "right" : "left";
            const band = this._band(l, chars, a, z, sp.size);
            band.origin = chars[a].origin;          // start exactly where the replaced text started
            return { band, tail: repl, sp, align: al, width: this._extent(l, chars, a, z), tailEmpty };
          });
          let i0 = ms[0][0];
          if (align !== "left") i0 = Math.min(first < 0 ? i0 : first, i0);
          let i1 = chars.length;
          while (i1 > Math.max(i0, ms[ms.length - 1][1]) && isSpace(chars[i1 - 1].c)) i1--;
          let out = "", cur = i0;
          for (const [a, z] of ms) { out += text.slice(cur, a) + repl; cur = z; }
          out += text.slice(cur, i1);
          ops.push({ band: this._band(l, chars, i0, i1, sp.size), tail: out, sp, align, local });
          total += ms.length;
        }
      }
      if (ops.length) plan.push({ pno, ops });
    }
    if (!plan.length) return { ...this.info(), replaced: 0, skipped, changed: [], fonts: [] };
    for (const p of plan) {
      for (let i = 0; i < p.ops.length; i++) {
        const op = p.ops[i];
        // a single match followed only by spaces, or same-width replacements: only the matches change
        if (op.local && repl.trim()) {
          const font = await this.resolveFont(op.sp, repl);
          const w = this._runs(font.fonts, repl).reduce((a, r) => a + r.adv, 0) * op.sp.size;
          if (op.local.every((m) => m.tailEmpty && op.local.length === 1 || Math.abs(m.width - w) < 0.3)) {
            p.ops.splice(i, 1, ...op.local.map((m) => ({ ...m, font })));
            i += op.local.length - 1;
            continue;
          }
        }
        op.font = op.tail.trim() ? await this.resolveFont(op.sp, op.tail) : null;
      }
    }
    this._checkpoint();
    const fonts = new Map();
    for (const { pno, ops } of plan) {
      this._redactPage(pno, ops.map((o) => o.band.rect));
      for (const op of ops) {
        if (!op.font) continue;
        fonts.set(op.font.label, op.font.kind);
        this._drawText(s.doc.loadPage(pno), op.band.origin, op.band.dir, op.tail, op.font, op.sp.size, op.sp.color, op.align, op.band.extent);
      }
    }
    const changed = plan.map((p) => p.pno);
    await this._changed(changed);
    const installed = [...new Set(plan.flatMap((p) => p.ops.flatMap((op) => (op.font ? op.font.installed : []))))];
    return { ...this.info(), replaced: total, skipped, changed, installed,
             fonts: [...fonts].map(([label, kind]) => ({ label, kind, exact: kind === "exact" })) };
  }

  /** Move text blocks by (dx, dy) display points: items = [{id, expected}] from pageText().
   *  The original characters are really removed and redrawn at the same relative positions,
   *  with the original size, colour and (when available) font. One undo step. */
  async moveSpans(pno, items, dx, dy) {
    const s = this._need();
    dx = Number(dx) || 0; dy = Number(dy) || 0;
    if (!items || !items.length) throw new EditError("Nothing selected");
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return { ...this.info(), changed: [], moved: 0 };
    const plan = [];
    for (const it of items) {
      const t = this._findSpan(pno, it.id);
      if (!t || t.sp.text !== it.expected) throw new EditError("The page changed: select the text again");
      const { l, sp } = t;
      if (!rdir(l.dir)) throw new EditError("Tilted text cannot be moved");
      const chars = sp.chars;
      let i0 = 0; while (i0 < chars.length && isSpace(chars[i0].c)) i0++;
      let i1 = chars.length; while (i1 > i0 && isSpace(chars[i1 - 1].c)) i1--;
      if (i1 <= i0) continue;
      const kept = chars.slice(i0, i1);
      const band = this._band(l, chars, i0, i1, sp.size);
      const text = kept.map((c) => c.c).join("");
      plan.push({ sp, kept, band, font: await this.resolveFont(sp, text), color: sp.color });
    }
    if (!plan.length) return { ...this.info(), changed: [], moved: 0 };
    this._checkpoint();
    this._redactPage(pno, plan.map((p) => p.band.rect));
    for (const p of plan) this._drawChars(s.doc.loadPage(pno), p.kept, p.band.dir, [dx, dy], p.font, p.color);
    await this._changed([pno]);
    const fonts = [...new Map(plan.map((p) => [p.font.label, p.font.kind]))].map(([label, kind]) => ({ label, kind }));
    const installed = [...new Set(plan.flatMap((p) => p.font.installed || []))];
    return { ...this.info(), changed: [pno], moved: plan.length, fonts, installed };
  }

  async addText(pno, x, y, text, o = {}) {
    const s = this._need();
    if (!String(text).trim()) throw new EditError("Empty text");
    const page = s.doc.loadPage(pno);
    const [ox, oy] = this._offset(page);
    const fontRes = await this.resolveFont(null, text, o.fontKey || "b:liberationsans", !!o.bold, !!o.italic);
    this._checkpoint();
    this._drawText(s.doc.loadPage(pno), [x + ox, y + oy], [1, 0], String(text), fontRes, Number(o.size) || 12, o.color || "#000000");
    await this._changed([pno]);
    return { ...this.info(), changed: [pno], font: fontRes.label };
  }

  async erase(pno, rect, color = "#ffffff") {
    const s = this._need();
    const page = s.doc.loadPage(pno);
    const [ox, oy] = this._offset(page);
    const r = [Math.min(rect[0], rect[2]) + ox, Math.min(rect[1], rect[3]) + oy, Math.max(rect[0], rect[2]) + ox, Math.max(rect[1], rect[3]) + oy];
    if (r[2] - r[0] < 0.5 || r[3] - r[1] < 0.5) throw new EditError("Empty area");
    // Remove only the characters whose centre is under the white box (what it visibly hides):
    // one thin band through the centres of each run, so lines it merely grazes are kept.
    const bands = [];
    for (const l of this._lines(pno)) {
      let run = null;
      for (const sp of l.spans) for (const c of sp.chars) {
        const cx = (c.bbox[0] + c.bbox[2]) / 2, cy = (c.bbox[1] + c.bbox[3]) / 2;
        const inside = cx >= r[0] && cx <= r[2] && cy >= r[1] && cy <= r[3] && !isSpace(c.c);
        if (inside) {
          if (!run) { run = [cx, cy, cx, cy]; bands.push(run); }
          else { run[0] = Math.min(run[0], cx); run[1] = Math.min(run[1], cy); run[2] = Math.max(run[2], cx); run[3] = Math.max(run[3], cy); }
        } else if (!isSpace(c.c)) run = null;
      }
    }
    this._checkpoint();
    if (bands.length) this._redactPage(pno, bands.map((b) => [b[0] - 0.3, b[1] - 0.3, b[2] + 0.3, b[3] + 0.3]), false);
    this._fillRect(s.doc.loadPage(pno), r, color);
    await this._changed([pno]);
    return { ...this.info(), changed: [pno] };
  }

  /** fill: true = exactly the rectangle (what the placing frame shows); false = proportions kept, centred */
  async addImage(pno, rect, bytes, fill = false) {
    const s = this._need();
    let img;
    try { img = new mupdf.Image(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); }
    catch (e) { throw new EditError("This image could not be read"); }
    const page = s.doc.loadPage(pno);
    const [ox, oy] = this._offset(page);
    let [x0, y0, x1, y1] = [rect[0] + ox, rect[1] + oy, rect[2] + ox, rect[3] + oy];
    const iw = img.getWidth(), ih = img.getHeight();
    const bw = x1 - x0, bh = y1 - y0;
    let w = bw, h = bh;
    if (!fill) {                                          // keep proportions, centred in the box
      const sc = Math.min(bw / iw, bh / ih);
      w = iw * sc; h = ih * sc;
      x0 += (bw - w) / 2; y0 += (bh - h) / 2;
    }
    this._checkpoint();
    const doc = s.doc;
    const ref = doc.addImage(img);
    const p2 = doc.loadPage(pno);
    const res = pageResources(doc, p2.getObject());
    const xo = subDict(doc, res, "XObject");
    let name = "PDFEImg" + this._tok().slice(0, 5);
    xo.put(name, ref);
    const cm = M.concat([w, 0, 0, -h, x0, y0 + h], M.invert(p2.getTransform()));
    appendContent(doc, p2, `q\n${cm.map(fmt).join(" ")} cm\n/${name} Do\nQ`);
    await this._changed([pno]);
    return { ...this.info(), changed: [pno] };
  }

  async pageOp(op, pno, angle = 90, to = null) {
    const s = this._need();
    const doc = s.doc, n = doc.countPages(), t = s.tokens;
    if (!(pno >= 0 && pno < n)) throw new EditError("No such page");
    if (op === "delete" && n === 1) throw new EditError("A PDF needs at least one page");
    if (op === "move") {
      to = Math.max(0, Math.min(Number(to), n - 1));
      if (to === pno) return this.info();
    }
    this._checkpoint();
    if (op === "rotate") {
      const pobj = doc.loadPage(pno).getObject();
      const cur = pobj.getInheritable("Rotate");
      const r = ((cur && !cur.isNull() ? cur.asNumber() : 0) + Number(angle)) % 360;
      pobj.put("Rotate", (r + 360) % 360);
      t[pno] = this._tok();
    } else if (op === "delete") {
      doc.deletePage(pno);
      t.splice(pno, 1);
    } else if (op === "move") {
      const order = [...Array(n).keys()];
      order.splice(to, 0, order.splice(pno, 1)[0]);
      doc.rearrangePages(order);
      t.splice(to, 0, t.splice(pno, 1)[0]);
    } else if (op === "blank") {
      const b = doc.loadPage(pno).getBounds();
      const obj = doc.addPage([0, 0, b[2] - b[0], b[3] - b[1]], 0, {}, "");
      doc.insertPage(pno + 1, obj);
      t.splice(pno + 1, 0, this._tok());
    } else if (op === "duplicate") {
      const copy = new mupdf.PDFDocument(doc.saveToBuffer("regenerate-id=no"));
      doc.graftPage(pno + 1, copy, pno);
      t.splice(pno + 1, 0, this._tok());
    } else {
      s.undo.pop();
      throw new EditError("Unknown page operation");
    }
    s.textCache = new Map();
    await this._changed([]);
    return this.info();
  }

  /** Turn several pages at once, as ONE step to undo: pages = page numbers (0-based), angle = 90, 180 or 270
   *  (clockwise; 270 = a quarter to the left). The pages that are not listed stay as they are. */
  async rotatePages(pages, angle) {
    const s = this._need();
    const n = s.doc.countPages(), a = Number(angle);
    if (![90, 180, 270].includes(a)) throw new EditError("Choose a quarter turn to the right, to the left, or a half turn");
    const list = [...new Set((pages || []).map(Number))].sort((x, y) => x - y);
    if (!list.length || list.some((p) => !Number.isInteger(p) || p < 0 || p >= n)) throw new EditError("No such page");
    this._checkpoint();
    for (const pno of list) {
      const pobj = s.doc.loadPage(pno).getObject();
      const cur = pobj.getInheritable("Rotate");
      pobj.put("Rotate", ((((cur && !cur.isNull() ? cur.asNumber() : 0) + a) % 360) + 360) % 360);
      s.tokens[pno] = this._tok();
    }
    s.textCache = new Map();
    await this._changed([]);
    return this.info();
  }

  async merge(bytes) {
    const s = this._need();
    let src;
    try { src = mupdf.Document.openDocument(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), "application/pdf"); }
    catch (e) { throw new EditError("That file could not be read as a PDF"); }
    if (src.needsPassword()) throw new EditError("That PDF is password-protected");
    src = src.asPDF();
    this._checkpoint();
    const map = s.doc.newGraftMap();
    const n = src.countPages();
    for (let i = 0; i < n; i++) { map.graftPage(-1, src, i); s.tokens.push(this._tok()); }
    // the markups of the added pages join the editor's list, like those of a PDF that is opened
    let newMarkups = [], newScales = {};
    try {
      const tk = takeMarkups(s.doc);
      if (tk.any || Object.keys(tk.scales).length) {
        if (tk.any) this._reload(s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice());
        newMarkups = tk.markups; s.markups.push(...newMarkups);
        for (const [p, v] of Object.entries(tk.scales)) if (!s.scales[p]) { s.scales[p] = v; newScales[p] = v; }
      }
    } catch (e) {}
    await this._changed([]);
    return { ...this.info(), added: n, newMarkups, newScales };
  }

  /** Final, compact PDF: fonts added by the editor are subset to the characters used. */
  /** Make the PDF smaller. Large photos and scans are re-encoded as JPEG at a lower resolution
   *  (the main reason PDFs are heavy); text, vector drawings and small images are not touched.
   *  level "smaller": at most 2200 px on the long side (about 200 dpi on A4), JPEG quality 80;
   *  "smallest": 1400 px (about 120 dpi), quality 65. One undo step. -> {before, after, images} */
  async reduceSize(level = "smaller") {
    const s = this._need();
    const maxSide = level === "smallest" ? 1400 : 2200, quality = level === "smallest" ? 65 : 80;
    const before = this.export().length;
    const doc = s.doc;
    const nm = (o) => { try { return o && o.isName() ? o.asName() : null; } catch (e) { return null; } };
    // images used as soft masks (transparency) stay lossless
    const smasks = new Set(), images = [];
    const n = doc.countObjects();
    for (let i = 1; i < n; i++) {
      let o;
      try { o = doc.newIndirect(i); if (!o.isStream() || nm(o.get("Subtype")) !== "Image") continue; } catch (e) { continue; }
      images.push(o);
      const sm = o.get("SMask");
      if (sm && sm.isIndirect()) smasks.add(sm.asIndirect());
    }
    this._checkpoint();
    let changed = 0;
    for (const o of images) {
      try {
        if (smasks.has(o.asIndirect())) continue;
        const im = o.get("ImageMask"), mk = o.get("Mask"), bpc = o.get("BitsPerComponent");
        if ((im && im.isBoolean() && im.asBoolean()) || (mk && mk.isArray())) continue;     // stencils, colour-key masks
        if (bpc && bpc.isNumber() && bpc.asNumber() < 8) continue;                         // 1-bit scans: already compact
        const rawLen = o.readRawStream().asUint8Array().length;    // read at once: the view is lost when memory grows
        if (rawLen < 80 * 1024) continue;                                                  // small images: not worth it
        const img = doc.loadImage(o);
        const w = img.getWidth(), h = img.getHeight();
        const k = Math.min(1, maxSide / Math.max(w, h));
        const nw = Math.max(1, Math.round(w * k)), nh = Math.max(1, Math.round(h * k));
        const base = img.toPixmap();
        const gray = base.getNumberOfComponents() - (base.getAlpha() ? 1 : 0) === 1;
        const cs = gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
        const plain = new mupdf.Image(base);                                               // without its mask
        const pix = new mupdf.Pixmap(cs, [0, 0, nw, nh], false);
        pix.clear(255);
        const dev = new mupdf.DrawDevice(M.identity, pix);
        dev.fillImage(plain, [nw, 0, 0, nh, 0, 0], 1);
        dev.close(); dev.destroy();
        const jpg = pix.asJPEG(quality, false);
        const bytes = (jpg.asUint8Array ? jpg.asUint8Array() : jpg).slice();
        pix.destroy(); plain.destroy(); base.destroy(); img.destroy();
        if (bytes.length > rawLen * 0.85) continue;                                        // no real gain
        o.writeRawStream(bytes);
        o.put("Filter", doc.newName("DCTDecode"));
        o.put("Width", nw); o.put("Height", nh); o.put("BitsPerComponent", 8);
        o.put("ColorSpace", doc.newName(gray ? "DeviceGray" : "DeviceRGB"));
        for (const key of ["DecodeParms", "Decode", "Intent"]) o.delete(key);
        changed++;
      } catch (e) { /* an image this engine cannot read: left as it is */ }
    }
    if (changed) await this._changed([...Array(doc.countPages()).keys()]);
    else this._dropCheckpoint();                 // nothing to compress: no undo step
    const after = this.export().length;
    return { ...this.info(), before, after, images: changed, changed: changed ? [...Array(doc.countPages()).keys()] : [] };
  }




  /* -------------------------------------------------- Pro: smart redaction, forms, comparison */
  /** Personal data in the text: email addresses, phone numbers, IBANs (checked), card numbers (checked),
   *  French social security numbers (checked). kinds: subset of those. -> [{page, kind, text, bbox}] */
  findPersonal(kinds) {
    const s = this._need();
    const want = new Set(kinds && kinds.length ? kinds : ["email", "phone", "iban", "card", "nir"]);
    const digits = (t) => t.replace(/\D/g, "");
    const luhn = (n) => { let sum = 0, alt = false; for (let i = n.length - 1; i >= 0; i--) { let d = +n[i]; if (alt) { d *= 2; if (d > 9) d -= 9; } sum += d; alt = !alt; } return sum % 10 === 0; };
    const ibanOk = (t) => {
      const x = t.replace(/\s+/g, "").toUpperCase();
      if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(x)) return false;
      const r = (x.slice(4) + x.slice(0, 4)).replace(/[A-Z]/g, (c) => c.charCodeAt(0) - 55);
      let m = 0; for (const ch of r) m = (m * 10 + +ch) % 97;
      return m === 1;
    };
    const nirOk = (t) => {
      const x = t.replace(/\s+/g, "").toUpperCase();
      if (!/^[12]\d{4}(\d{2}|2A|2B)\d{6}(\d{2})?$/.test(x)) return false;
      if (x.length < 15) return true;
      const body = x.slice(0, 13).replace("2A", "19").replace("2B", "18");
      return 97 - (Number(BigInt(body) % 97n)) === +x.slice(13);
    };
    const RX = [
      ["email", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => true],
      ["iban", /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,3})?\b/g, ibanOk],
      ["nir", /\b[12]\s?\d{2}\s?(?:0[1-9]|1[0-2]|[2-9]\d)\s?(?:\d{2}|2[AB])\s?\d{3}\s?\d{3}(?:\s?\d{2})?\b/g, nirOk],
      ["card", /\b(?:\d[ -]?){12,18}\d\b/g, (t) => { const d = digits(t); return d.length >= 13 && d.length <= 19 && luhn(d); }],
      ["phone", /(?<![\w.,])(?:\+\d{1,3}[\s.-]?)?(?:\(0\)[\s.-]?)?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,5}(?![\w,])/g,
        (t) => { const d = digits(t); return d.length >= 9 && d.length <= 15 && /[\s.\-()+]/.test(t) && !/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(t.trim()); }],
    ];
    const hits = [], taken = new Set();
    for (let pno = 0; pno < s.doc.countPages(); pno++) {
      const [ox, oy] = this._offset(s.doc.loadPage(pno));
      for (const l of this._lines(pno)) {
        const chars = l.spans.flatMap((sp) => sp.chars);
        const text = l.spans.map((sp) => sp.text).join("");
        const used = [];                               // a card number is not also a phone number
        for (const [kind, rx, ok] of RX) {
          if (!want.has(kind)) continue;
          for (const m of text.matchAll(rx)) {
            const a = m.index, z = a + m[0].length;
            if (!m[0].trim() || !ok(m[0]) || used.some(([u, v]) => a < v && z > u)) continue;
            used.push([a, z]);
            let r = chars[a].bbox;
            for (const c of chars.slice(a, z)) r = union(r, c.bbox);
            const bbox = [rd(r[0] - ox), rd(r[1] - oy), rd(r[2] - ox), rd(r[3] - oy)], key = pno + ":" + bbox.join(",");
            if (taken.has(key)) continue;
            taken.add(key);
            hits.push({ page: pno, kind, text: m[0].trim(), bbox });
          }
        }
      }
    }
    return hits;
  }

  /** The form fields of a page: [{id, type, name, value, options, bbox, readOnly, multiline, checked}]. */
  formFields(pno) {
    const s = this._need(), page = s.doc.loadPage(pno), [ox, oy] = this._offset(page);
    const out = [];
    page.getWidgets().forEach((w, id) => {
      const type = w.getFieldType();
      if (!["text", "checkbox", "radiobutton", "combobox", "listbox"].includes(type)) return;
      const r = w.getRect();
      if (!(r[2] > r[0] && r[3] > r[1])) return;
      const value = w.getValue() || "";
      out.push({ id, type, name: (() => { try { return w.getName(); } catch (e) { return ""; } })(), value,
        options: type === "combobox" || type === "listbox" ? w.getOptions() : [],
        bbox: [rd(r[0] - ox), rd(r[1] - oy), rd(r[2] - ox), rd(r[3] - oy)], readOnly: w.isReadOnly(),
        multiline: type === "text" && w.isMultiline(), checked: (type === "checkbox" || type === "radiobutton") && !!value && value !== "Off" });
    });
    return out;
  }
  hasForm() {
    const s = this._need();
    for (let p = 0; p < s.doc.countPages(); p++) if (this.formFields(p).length) return true;
    return false;
  }
  /** Fill one field: text or choice value, or checked true/false for a box. One undo step. */
  async setField(pno, id, value) {
    const s = this._need();
    const w = s.doc.loadPage(pno).getWidgets()[id];
    if (!w) throw new EditError("This field no longer exists");
    if (w.isReadOnly()) throw new EditError("This field is read-only");
    this._checkpoint();
    const type = w.getFieldType();
    if (type === "checkbox" || type === "radiobutton") {
      const on = !!w.getValue() && w.getValue() !== "Off";
      if (on !== !!value) w.toggle();
    } else if (type === "combobox" || type === "listbox") w.setChoiceValue(String(value));
    else w.setTextValue(String(value));
    try { w.update(); } catch (e) {}
    await this._changed([pno]);
    return { ...this.info(), changed: [pno] };
  }
  /** Add a form field: type "text" or "checkbox", rect in page points (like pageText), a unique name. */
  async addField(pno, rect, type, name) {
    const s = this._need(), doc = s.doc, page = doc.loadPage(pno), [ox, oy] = this._offset(page);
    const [x0, y0, x1, y1] = rect, H = page.getBounds()[3];
    if (!(x1 - x0 >= 6 && y1 - y0 >= 6)) throw new EditError("Draw a larger box for the field");
    this._checkpoint();
    const root = doc.getTrailer().get("Root");
    let acro = root.get("AcroForm");
    if (!acro || acro.isNull()) { acro = doc.addObject(doc.newDictionary()); root.put("AcroForm", acro); }
    let fields = acro.get("Fields");
    if (!fields || fields.isNull()) { fields = doc.newArray(); acro.put("Fields", fields); }
    let dr = acro.get("DR");
    if (!dr || dr.isNull()) { dr = doc.newDictionary(); acro.put("DR", dr); }
    let fonts = dr.get("Font");
    if (!fonts || fonts.isNull()) { fonts = doc.newDictionary(); dr.put("Font", fonts); }
    if (fonts.get("Helv").isNull()) {
      const f = doc.newDictionary();
      f.put("Type", doc.newName("Font")); f.put("Subtype", doc.newName("Type1")); f.put("BaseFont", doc.newName("Helvetica")); f.put("Encoding", doc.newName("WinAnsiEncoding"));
      fonts.put("Helv", doc.addObject(f));
    }
    if (acro.get("DA").isNull()) acro.put("DA", doc.newString("/Helv 0 Tf 0 g"));
    acro.put("NeedAppearances", true);
    const taken = new Set(); for (let p = 0; p < doc.countPages(); p++) for (const f of this.formFields(p)) taken.add(f.name);
    let nm = String(name || (type === "checkbox" ? "Checkbox" : "Field")).replace(/[.\s]+/g, "_").slice(0, 60) || "Field", n = 1, base = nm;
    while (taken.has(nm)) nm = base + "_" + ++n;
    const w = doc.addObject(doc.newDictionary());
    w.put("Type", doc.newName("Annot")); w.put("Subtype", doc.newName("Widget"));
    w.put("FT", doc.newName(type === "checkbox" ? "Btn" : "Tx")); w.put("T", doc.newString(nm)); w.put("F", 4);
    // PDF coordinates: from the bottom of the page
    w.put("Rect", [x0 + ox, H - (y1 + oy), x1 + ox, H - (y0 + oy)]);
    w.put("DA", doc.newString(type === "checkbox" ? "/ZaDb 0 Tf 0 g" : `/Helv ${Math.min(12, Math.max(6, (y1 - y0) * 0.6)).toFixed(1)} Tf 0 g`));
    const mk = doc.newDictionary(); mk.put("BC", [0.55, 0.6, 0.7]); mk.put("BG", [1, 1, 1]);
    if (type === "checkbox") mk.put("CA", doc.newString("4"));
    w.put("MK", mk);
    const bs = doc.newDictionary(); bs.put("W", 1); bs.put("S", doc.newName("S")); w.put("BS", bs);
    if (type === "checkbox") { w.put("V", doc.newName("Off")); w.put("AS", doc.newName("Off")); }
    w.put("P", page.getObject());
    fields.push(w);
    let annots = page.getObject().get("Annots");
    if (!annots || annots.isNull()) { annots = doc.newArray(); page.getObject().put("Annots", annots); }
    annots.push(w);
    this._reload(doc.saveToBuffer("regenerate-id=no").asUint8Array().slice());    // the page sees its new widget
    const made = this.formFields(pno).find((f) => f.name === nm);
    if (made) { const ww = this.s.doc.loadPage(pno).getWidgets()[made.id]; try { if (type !== "checkbox") ww.setTextValue(""); ww.update(); } catch (e) {} }
    await this._changed([pno]);
    return { ...this.info(), changed: [pno], name: nm };
  }

  /** Compare with another PDF, word by word. For each page of this PDF:
   *   changed: lines found in both with some words different: {old, new, ops:[{op:"same"|"del"|"ins", t}],
   *            bbox (the line), ins:[bbox] (the new or changed words), del:[{x, y0, y1, text}] (where words went missing)}
   *   added:   lines only in this PDF: {text, bbox};  removed: lines only in the other PDF: [text]
   *  -> {pages:[{page, changed, added, removed, missing}], extra:[{page, removed}], otherPages, samePages} */
  compareWith(bytes, otherIsNew = false) {
    const s = this._need();
    let other;
    if (bytes === "open" && this.cmp) other = this.cmp.doc;                // the revision opened with compareOpen
    else {
      try { other = mupdf.Document.openDocument(bytes, "application/pdf"); } catch (e) { throw new EditError("This file could not be read as a PDF"); }
      if (other.needsPassword()) throw new EditError("This PDF is protected by a password");
    }
    // old -> new: by default the other file is the older one and the open PDF the newer one
    const newDoc = otherIsNew ? other : s.doc, oldDoc = otherIsNew ? s.doc : other;
    // the lines of a page as words, each word with its box. Slanted text (a watermark, a stamp) is kept apart,
    // one line per run; horizontal text is rebuilt into whole lines: a watermark crossing a line, or letters
    // redrawn after one was removed, cut the PDF's own lines into pieces drawn in another order.
    const linesOf = (doc, pno) => {
      const runs = [];
      let cur = null;
      try {
        doc.loadPage(pno).toStructuredText("preserve-whitespace").walk({
          beginLine() { cur = { h: [], t: [] }; runs.push(cur); },
          onChar(c, o, f, sz, q) {
            if (!cur) { cur = { h: [], t: [] }; runs.push(cur); }
            const dx = q[6] - q[4], dy = q[7] - q[5];
            const box = [Math.min(q[0], q[4]), Math.min(q[1], q[3]), Math.max(q[2], q[6]), Math.max(q[5], q[7])];
            (dx > 0 && Math.abs(dy) <= dx * 0.08 ? cur.h : cur.t).push({ c, box, base: o[1], size: sz || box[3] - box[1] });
          },
        });
      } catch (e) {}
      const ink = (ch) => !/\s/.test(ch.c);
      const toWords = (chars) => {           // spaces, or a wide gap between letters, end a word
        const words = [];
        let w = null, prev = null;
        for (const ch of chars) {
          if (!ink(ch)) { w = null; prev = null; continue; }
          if (w && prev && ch.box[0] - prev.box[2] > Math.max(1, prev.size * 0.3)) w = null;
          if (!w) { w = { t: "", box: ch.box }; words.push(w); }
          w.t += ch.c; w.box = union(w.box, ch.box); prev = ch;
        }
        return words;
      };
      const out = [];
      // horizontal pieces -> rows (same baseline) -> whole lines (pieces side by side)
      const trim = (h) => { let a = 0, z = h.length; while (a < z && !ink(h[a])) a++; while (z > a && !ink(h[z - 1])) z--; return h.slice(a, z); };
      const pieces = runs.map((r) => trim(r.h)).filter((h) => h.length).map((h) => {     // spaces at the ends of a piece: the gap decides
        const k = h.filter(ink);
        return { chars: h, base: k[0].base, x0: Math.min(...k.map((c) => c.box[0])), x1: Math.max(...k.map((c) => c.box[2])), size: Math.max(...k.map((c) => c.size)) };
      }).sort((a, b) => a.base - b.base);
      const rows = [];
      for (const pc of pieces) {
        const row = rows[rows.length - 1];
        if (row && Math.abs(pc.base - row.base) <= Math.max(0.6, 0.3 * Math.min(pc.size, row.size))) row.items.push(pc);
        else rows.push({ base: pc.base, size: pc.size, items: [pc] });
      }
      for (const row of rows) {
        row.items.sort((a, b) => a.x0 - b.x0);
        let line = null;
        for (const pc of row.items) {
          const gap = line ? pc.x0 - line.x1 : 0;
          if (line && gap >= -1.5 && gap < 2.5 * Math.max(pc.size, line.size)) {
            if (gap > 0.2 * pc.size) line.chars.push({ c: " " });
            line.chars.push(...pc.chars); line.x1 = Math.max(line.x1, pc.x1); line.size = Math.max(line.size, pc.size);
          } else { line = { chars: [...pc.chars], x0: pc.x0, x1: pc.x1, size: pc.size, key: row.base }; out.push(line); }
        }
      }
      // slanted runs: one line each, where they start
      for (const r of runs) if (r.t.some(ink)) out.push({ chars: r.t, key: Math.min(...r.t.filter(ink).map((c) => c.box[1])), x0: Math.min(...r.t.filter(ink).map((c) => c.box[0])), slanted: true });
      out.sort((a, b) => a.key - b.key || a.x0 - b.x0);
      return out.map((l) => {
        // slanted letters are not side by side: only spaces split their words
        const ws = l.slanted ? (() => { const r = []; let w = null; for (const ch of l.chars) { if (!ink(ch)) { w = null; continue; } if (!w) { w = { t: "", box: ch.box }; r.push(w); } w.t += ch.c; w.box = union(w.box, ch.box); } return r; })() : toWords(l.chars);
        return { words: ws, text: ws.map((w) => w.t).join(" "), box: ws.map((w) => w.box).reduce(union), slanted: !!l.slanted };
      }).filter((l) => l.words.length);
    };
    const lcs = (a, b) => {
      const L = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
      for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
      return L;
    };
    // the word-level difference of two lines
    const wordDiff = (A, B) => {
      const a = A.words.map((w) => w.t), b = B.words.map((w) => w.t), L = lcs(a, b), ops = [];
      let i = 0, j = 0;
      while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) { ops.push({ op: "same", t: b[j], w: B.words[j] }); i++; j++; }
        else if (i < a.length && (j >= b.length || L[i + 1][j] >= L[i][j + 1])) { ops.push({ op: "del", t: a[i] }); i++; }   // the old word first
        else { ops.push({ op: "ins", t: b[j], w: B.words[j] }); j++; }
      }
      return { ops, common: L[0][0] };
    };
    const n = newDoc.countPages(), m = oldDoc.countPages(), pages = [];
    let same = 0;
    for (let p = 0; p < n; p++) {
      const [ox, oy] = this._offset(newDoc.loadPage(p));
      const sh = (r) => [rd(r[0] - ox), rd(r[1] - oy), rd(r[2] - ox), rd(r[3] - oy)];
      const A = p < m ? linesOf(oldDoc, p) : [], B = linesOf(newDoc, p);
      const L = lcs(A.map((x) => x.text), B.map((x) => x.text));
      // lines found in both are matched in order; the others are paired afterwards with the old line they
      // resemble most, anywhere on the page (an edited line is often drawn last, so it moves in the text order)
      const changed = [], added = [], removed = [], onlyA = [], onlyB = [];
      let i = 0, j = 0;
      while (i < A.length || j < B.length) {
        if (i < A.length && j < B.length && A[i].text === B[j].text) { i++; j++; }
        else if (j < B.length && (i >= A.length || L[i][j + 1] >= L[i + 1][j])) onlyB.push(B[j++]);
        else onlyA.push(A[i++]);
      }
      const cands = [];
      onlyB.forEach((nb, bi) => onlyA.forEach((na, ai) => {
        const d = wordDiff(na, nb), sim = (2 * d.common) / (na.words.length + nb.words.length);
        if (sim >= 0.4) cands.push({ ai, bi, d, na, nb, score: sim - Math.abs(na.box[1] - nb.box[1]) / 2000 });
      }));
      cands.sort((x, y) => y.score - x.score);
      const usedA = new Set(), usedB = new Set(), pairs = [];
      for (const c of cands) { if (usedA.has(c.ai) || usedB.has(c.bi)) continue; usedA.add(c.ai); usedB.add(c.bi); pairs.push(c); }
      pairs.sort((x, y) => x.bi - y.bi);
      for (const { d, na, nb } of pairs) {
        const ins = [], del = [];
        let run = null, lastRight = nb.box[0], open = false;
        for (const o of d.ops) {
          if (o.op === "ins") run = run ? union(run, o.w.box) : o.w.box;
          else if (run) { ins.push(sh(run)); run = null; }
          if (o.op === "del") {
            if (open) del[del.length - 1].text += " " + o.t;
            else { del.push({ x: lastRight, y0: nb.box[1], y1: nb.box[3], text: o.t }); open = true; }
          } else { open = false; lastRight = o.w.box[2]; }
        }
        if (run) ins.push(sh(run));
        changed.push({ old: na.text, new: nb.text, ops: d.ops.map((o) => ({ op: o.op, t: o.t })), bbox: sh(nb.box), ins,
          del: del.map((x) => ({ x: rd(x.x - ox), y0: rd(x.y0 - oy), y1: rd(x.y1 - oy), text: x.text })) });
      }
      onlyB.forEach((nb, bi) => { if (!usedB.has(bi)) added.push({ text: nb.text, bbox: sh(nb.box) }); });
      // lines only in the old PDF, with their place there (same page, its own coordinates)
      const [aox, aoy] = p < m ? this._offset(oldDoc.loadPage(p)) : [0, 0];
      const removedAt = [];
      onlyA.forEach((na, ai) => { if (!usedA.has(ai)) { removed.push(na.text); removedAt.push({ text: na.text, bbox: [rd(na.box[0] - aox), rd(na.box[1] - aoy), rd(na.box[2] - aox), rd(na.box[3] - aoy)] }); } });
      if (!changed.length && !added.length && !removed.length) same++;
      pages.push({ page: p, changed, added, removed, removedAt, missing: p >= m });
    }
    const extra = [];
    for (let p = n; p < m; p++) extra.push({ page: p, removed: linesOf(oldDoc, p).map((x) => x.text) });
    return { pages, extra, otherPages: m, samePages: same };
  }

  /* -------------------------------------------------- deleting items: lines of text (stamps, watermarks), pictures */
  /** The glyphs that draw a line of text (pageText id), as the glyph snapshot sees them. */
  _spanGlyphs(pno, id, snap) {
    const line = this._lines(pno).flatMap((l) => l.spans).find((x) => x.id === id);
    if (!line) return [];
    const out = [];
    for (const c of line.chars) {
      if (isSpace(c.c)) continue;
      const name = c.font.getName();
      const g = snap.find((g) => g.font === name && Math.abs(g.x - c.origin[0]) < 0.05 && Math.abs(g.y - c.origin[1]) < 0.05);
      if (g) out.push(g);
    }
    return out;
  }

  /** Other lines that belong with this one: the rest of a stamp or watermark (text that cannot be edited,
   *  same font, size and colour on the page), and the same text at the same place on other pages.
   *  -> {group: [ids on this page], pages: [{page, ids}] (other pages)} */
  similarText(pno, id) {
    const s = this._need();
    const all = this.pageText(pno), sp = all.find((x) => x.id === id);
    if (!sp) return { group: [], pages: [] };
    const same = (a, b) => a.font === b.font && Math.abs(a.size - b.size) < 0.1 && a.color === b.color && a.editable === b.editable;
    const group = sp.editable ? [sp] : all.filter((x) => same(x, sp));
    const pages = [];
    for (let q = 0; q < s.doc.countPages(); q++) {
      if (q === pno) continue;
      const other = this.pageText(q), ids = [];
      for (const g of group) {
        const cx = (g.bbox[0] + g.bbox[2]) / 2, cy = (g.bbox[1] + g.bbox[3]) / 2;
        // a stamp often carries a date or a name that differs a little: same place, size and look is enough
        const m = other.find((o) => same(o, g) && Math.abs((o.bbox[0] + o.bbox[2]) / 2 - cx) < 3 && Math.abs((o.bbox[1] + o.bbox[3]) / 2 - cy) < 3 &&
          (o.text === g.text || !g.editable));
        if (m) ids.push(m.id);
      }
      if (ids.length === group.length) pages.push({ page: q, ids });
    }
    return { group: group.map((g) => g.id), pages };
  }

  /** Delete lines of text, whatever their angle (a tilted watermark too). items: [{page, ids}].
   *  Only those letters go: the text, pictures and drawings around them are kept. One undo step. */
  async removeText(items) {
    const s = this._need();
    const plan = [];
    for (const { page, ids } of items || []) {
      if (!(page >= 0 && page < s.doc.countPages())) continue;
      const snap = this._glyphSnapshot(page);
      const glyphs = ids.flatMap((id) => this._spanGlyphs(page, id, snap));
      if (glyphs.length) plan.push({ page, glyphs });
    }
    if (!plan.length) throw new EditError("Nothing to delete");
    this._checkpoint();
    for (const { page, glyphs } of plan) {
      const rects = glyphs.map((g) => { const c = glyphCentre(g); return [c[0] - 0.05, c[1] - 0.05, c[0] + 0.05, c[1] + 0.05]; });
      this._redactPage(page, rects, true, new Set(glyphs.map((g) => g.key)));
    }
    const changed = plan.map((p) => p.page);
    await this._changed(changed);
    return { ...this.info(), changed, removed: plan.reduce((a, p) => a + p.glyphs.length, 0) };
  }

  /** The pictures a page draws: [{id, bbox}] (bbox like pageText's), the biggest last. */
  pageImages(pno) {
    const s = this._need(), page = s.doc.loadPage(pno), [ox, oy] = this._offset(page);
    const out = [];
    try {
      const dev = new mupdf.Device({ fillImage(img, ctm) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        out.push({ raw: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], w: img.getWidth(), h: img.getHeight() });
      } });
      page.run(dev, M.identity); dev.close();
    } catch (e) {}
    return out.map((im, i) => ({ id: i, bbox: [im.raw[0] - ox, im.raw[1] - oy, im.raw[2] - ox, im.raw[3] - oy].map(rd), raw: im.raw, w: im.w, h: im.h }));
  }

  /** The same picture at the same place on other pages (a logo, a watermark picture). -> [page] */
  similarImages(pno, id) {
    const im = this.pageImages(pno).find((x) => x.id === id);
    if (!im) return [];
    const out = [];
    for (let q = 0; q < this.s.doc.countPages(); q++) {
      if (q === pno) continue;
      if (this.pageImages(q).some((o) => o.w === im.w && o.h === im.h && o.bbox.every((v, k) => Math.abs(v - im.bbox[k]) < 2))) out.push(q);
    }
    return out;
  }

  /** Delete pictures. items: [{page, id}] for this page, or {page, like: {w, h, bbox}} on other pages.
   *  Refused, with nothing changed, when another picture would go with it (one lying under it). */
  async removeImages(items) {
    const s = this._need();
    const work = [];
    for (const it of items || []) {
      const list = this.pageImages(it.page);
      const im = it.like ? list.find((o) => o.w === it.like.w && o.h === it.like.h && o.bbox.every((v, k) => Math.abs(v - it.like.bbox[k]) < 2)) : list.find((x) => x.id === it.id);
      if (im) work.push({ page: it.page, im, count: list.length });
    }
    if (!work.length) throw new EditError("Nothing to delete");
    const keep = s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice();
    this._checkpoint();
    for (const { page, im, count } of work) {
      const pg = s.doc.loadPage(page);
      const cx = (im.raw[0] + im.raw[2]) / 2, cy = (im.raw[1] + im.raw[3]) / 2;
      const a = pg.createAnnotation("Redact");
      a.setRect([cx - 0.05, cy - 0.05, cx + 0.05, cy + 0.05]);
      pg.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_NONE);
      const after = this.pageImages(page);
      const gone = after.length < count && !after.some((o) => o.w === im.w && o.h === im.h && o.bbox.every((v, k) => Math.abs(v - im.bbox[k]) < 0.5));
      if (!gone || after.length !== count - 1) {
        this._reload(keep); this._dropCheckpoint();
        throw new EditError(gone ? "This picture lies over another one: deleting it would remove both. Use Whiteout or Redact instead." : "This picture could not be deleted");
      }
    }
    const changed = [...new Set(work.map((w) => w.page))];
    s.textCache = new Map();
    await this._changed(changed);
    return { ...this.info(), changed, removed: work.length };
  }

  /** Move and/or resize a picture (a signature placed earlier, a logo): rect = its new box, in the
   *  coordinates of pageImages. It is drawn the same way as before (rotation, flip, transparency
   *  kept), just mapped from its old box to the new one, over the page. like = {w, h, bbox} as the
   *  caller saw it, so a page that changed meanwhile is refused. One undo step. */
  async moveImage(pno, id, rect, like) {
    const s = this._need();
    if (!(pno >= 0 && pno < s.doc.countPages())) throw new EditError("No such page");
    const page = s.doc.loadPage(pno), [ox, oy] = this._offset(page);
    const draws = [];
    try {
      const dev = new mupdf.Device({ fillImage(img, ctm) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        draws.push({ img, ctm, raw: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] });
      } });
      page.run(dev, M.identity); dev.close();
    } catch (e) {}
    const d = draws[id];
    const bbox = d && [d.raw[0] - ox, d.raw[1] - oy, d.raw[2] - ox, d.raw[3] - oy];
    if (!d || (like && (d.img.getWidth() !== like.w || d.img.getHeight() !== like.h || bbox.some((v, k) => Math.abs(v - like.bbox[k]) > 0.5))))
      throw new EditError("The page changed: click the picture again");
    const r = [Math.min(rect[0], rect[2]) + ox, Math.min(rect[1], rect[3]) + oy, Math.max(rect[0], rect[2]) + ox, Math.max(rect[1], rect[3]) + oy];
    if (r[2] - r[0] < 1 || r[3] - r[1] < 1 || r.some((v) => !Number.isFinite(v))) throw new EditError("Empty area");
    const [a0, b0, a1, b1] = d.raw;
    if (a1 - a0 < 0.01 || b1 - b0 < 0.01) throw new EditError("This picture could not be moved");
    if (r.every((v, k) => Math.abs(v - d.raw[k]) < 0.01)) return { ...this.info(), changed: [] };
    const w = d.img.getWidth(), h = d.img.getHeight();
    // the picture's own object, when the page names it once: drawn again as is (its transparency
    // mask, colours and compression kept, and no second copy in the file)
    let own = null;
    try {
      const found = new Map();
      const xo = s.doc.loadPage(pno).getObject().getInheritable("Resources").get("XObject");
      if (xo && !xo.isNull()) xo.forEach((x) => {
        try {
          const o = x.resolve();
          if (o.get("Subtype").asName() === "Image" && o.get("Width").asNumber() === w && o.get("Height").asNumber() === h && x.isIndirect()) found.set(x.asIndirect(), x);
        } catch (e) {}
      });
      // a copy of it, made now: removing the old drawing below may rewrite its transparency mask
      const clone = (ref) => {
        const o = ref.resolve(), dict = s.doc.newDictionary();
        o.forEach((v, k) => {
          if (k === "Length") return;
          if ((k === "SMask" || k === "Mask") && v.isIndirect() && v.resolve().isStream()) dict.put(k, clone(v));
          else dict.put(k, v);
        });
        return s.doc.addRawStream(o.readRawStream(), dict);
      };
      if (found.size === 1) own = clone([...found.values()][0]);
    } catch (e) { own = null; }
    const keep = s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice();
    this._checkpoint();
    // 1. take it off the page (only this picture: the text and drawings around it stay)
    const count = draws.length, cx = (a0 + a1) / 2, cy = (b0 + b1) / 2;
    const a = page.createAnnotation("Redact");
    a.setRect([cx - 0.05, cy - 0.05, cx + 0.05, cy + 0.05]);
    page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_REMOVE, mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_NONE);
    const after = this.pageImages(pno);
    const gone = after.length < count && !after.some((o) => o.w === w && o.h === h && o.raw.every((v, k) => Math.abs(v - d.raw[k]) < 0.5));
    if (!gone || after.length !== count - 1) {
      this._reload(keep); this._dropCheckpoint();
      throw new EditError(gone ? "This picture lies over another one: moving it would move both." : "This picture could not be moved");
    }
    // 2. draw it again in its new box: unit square -> old box (as the PDF drew it) -> new box -> PDF space
    const sx = (r[2] - r[0]) / (a1 - a0), sy = (r[3] - r[1]) / (b1 - b0);
    const fit = [sx, 0, 0, sy, r[0] - a0 * sx, r[1] - b0 * sy];
    const doc = s.doc;
    let ref = own;
    if (!ref) {
      const mask = d.img.getMask();
      ref = doc.addImage(mask ? new mupdf.Image(d.img.toPixmap(), mask) : d.img);
    }
    const p2 = doc.loadPage(pno);
    const xo = subDict(doc, pageResources(doc, p2.getObject()), "XObject");
    const name = "PDFEImg" + this._tok().slice(0, 5);
    xo.put(name, ref);
    // the device sees the image's unit square with its first row at the top (MuPDF flips it when it
    // draws a PDF image): flip it back, or every move would turn the picture upside down
    const unflip = [1, 0, 0, -1, 0, 1];
    const cm = M.concat(M.concat(M.concat(unflip, d.ctm), fit), M.invert(p2.getTransform()));
    appendContent(doc, p2, `q\n${cm.map(fmt).join(" ")} cm\n/${name} Do\nQ`);
    s.textCache = new Map();
    await this._changed([pno]);
    const now = this.pageImages(pno).length - 1;            // drawn last: it is the page's last picture
    return { ...this.info(), changed: [pno], id: now, bbox: [r[0] - ox, r[1] - oy, r[2] - ox, r[3] - oy].map(rd) };
  }

  /* -------------------------------------------------- tick boxes drawn as text (☐ ☑, Wingdings, Dingbats) */
  /** pageText spans that are tick boxes, and the marks typed over them (a ✓ placed by a form filler).
   *  -> Map id -> {kind: "box", state: "empty"|"checked", mark: id of the mark over it} | {kind: "mark", box: id} */
  checkboxes(pno, spans) {
    spans = spans || this.pageText(pno);
    const out = new Map(), boxes = [];
    for (const sp of spans) {
      if (!sp.editable) continue;
      const k = boxKind(sp.font, sp.text);
      if (k) { boxes.push({ sp, k }); out.set(sp.id, { kind: "box", state: k.state, glyph: k.state }); }
    }
    if (!boxes.length) return out;
    const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
    for (const sp of spans) {
      const t = sp.text.trim();
      if (!t || [...t].length !== 1 || out.has(sp.id)) continue;
      const c = [(sp.tbox[0] + sp.tbox[2]) / 2, (sp.tbox[1] + sp.tbox[3]) / 2];
      const b = boxes.find(({ sp: x }) => c[0] >= x.tbox[0] - 0.5 && c[0] <= x.tbox[2] + 0.5 && c[1] >= x.tbox[1] - 0.5 && c[1] <= x.tbox[3] + 0.5 && area(sp.tbox) < 0.9 * area(x.tbox));
      if (!b) continue;
      out.set(sp.id, { kind: "mark", box: b.sp.id });
      const o = out.get(b.sp.id);
      o.state = "checked"; o.mark = sp.id;
    }
    return out;
  }

  /** Tick or untick a box drawn as text: spanId = the box, or the mark over it.
   *  A mark over the box is removed; otherwise the box glyph is swapped for its ticked / empty twin in
   *  the PDF's own font; when that font does not have it, a ✓ is written over the empty box. */
  async toggleCheck(pno, spanId) {
    this._need();
    const spans = this.pageText(pno), cb = this.checkboxes(pno, spans);
    let info = cb.get(spanId);
    if (!info) throw new EditError("This is not a tick box");
    const boxId = info.kind === "mark" ? info.box : spanId;
    info = cb.get(boxId);
    const box = spans.find((x) => x.id === boxId);
    // an empty box with a mark typed over it: the mark goes
    if (info.mark != null && info.glyph === "empty") {
      let r = await this.removeText([{ page: pno, ids: [info.mark] }]);
      // the box itself must stay: when it went with the mark (and could not be put back), write the
      // box again in its own font instead, over a removal that takes both
      const still = (list) => list.some((x) => x.text.trim() === box.text.trim() && x.font === box.font && x.tbox.every((v, i) => Math.abs(v - box.tbox[i]) < 0.6));
      if (!still(this.pageText(pno))) {
        this.undo(); this.s.redo.pop();
        r = await this.editSpan(pno, boxId, box.text, box.text.trim(), { align: "left", size: box.size });
        const left = this.pageText(pno).find((x) => x.box === "mark");
        const was = spans.find((x) => x.id === info.mark);
        if (left && was && left.text === was.text && left.tbox.every((v, i) => Math.abs(v - was.tbox[i]) < 0.2)) r = await this.removeText([{ page: pno, ids: [left.id] }]);
      }
      return { ...r, checked: false };
    }
    const k = boxKind(box.font, box.text);
    const twin = boxTwin(k, spans.map((x) => boxKind(x.font, x.text)).filter((x) => x && x.family === k.family));
    if (twin) {
      const t = this._findSpan(pno, boxId);
      const own = this._origEntries(pno, t.sp, twin).some((fr) => this._gid(fr, twin));
      if (own || k.family === "unicode") {
        try {
          let r = await this.editSpan(pno, boxId, box.text, box.text.trim().replace(k.ch, twin), { align: "left" });
          // a ticked box with a mark over it too: the mark usually went with the box, else it goes now
          if (info.mark != null) {
            const left = this.pageText(pno).find((x) => x.id === info.mark);
            const was = spans.find((x) => x.id === info.mark);
            if (left && was && left.text === was.text && left.tbox.every((v, i) => Math.abs(v - was.tbox[i]) < 0.2)) r = await this.removeText([{ page: pno, ids: [left.id] }]);
          }
          return { ...r, checked: k.state === "empty" };
        } catch (e) { if (k.state !== "empty") throw e; }
      }
    }
    if (k.state !== "empty") throw new EditError("This tick box cannot be unticked");
    // a ✓ over the box, the box's colour, sized to fit inside it
    const b = box.tbox, side = Math.min(b[2] - b[0], b[3] - b[1]);
    const size = Math.max(3, side * 1.05);
    const fontRes = await this.resolveFont(null, "✓", "b:dejavusans", false, false);
    const g = this._gid(fontRes.fonts ? fontRes.fonts[0] : fontRes, "✓");
    const adv = g ? this._adv(fontRes.fonts ? fontRes.fonts[0] : fontRes, g) : 0.84;
    const x = (b[0] + b[2]) / 2 - (adv * size) / 2, y = (b[1] + b[3]) / 2 + 0.36 * size;
    const r = await this.addText(pno, x, y, "✓", { fontKey: "b:dejavusans", size, color: box.color });
    return { ...r, checked: true };
  }

  /* -------------------------------------------------- tools: redact, split, convert, protect, stamps, OCR */
  /** Redact for good: what is under each box (text, pictures, drawings) is removed from the file and
   *  a black box drawn. areas: [{page, rect: [x0, y0, x1, y1]}] in page coordinates. One undo step. */
  async redact(areas) {
    const s = this._need();
    const by = new Map();
    for (const a of areas || []) {
      if (!(a.page >= 0 && a.page < s.doc.countPages())) continue;
      const [ox, oy] = this._offset(s.doc.loadPage(a.page)), r = a.rect;
      const rr = [Math.min(r[0], r[2]) + ox, Math.min(r[1], r[3]) + oy, Math.max(r[0], r[2]) + ox, Math.max(r[1], r[3]) + oy];
      if (rr[2] - rr[0] < 0.5 || rr[3] - rr[1] < 0.5) continue;
      if (!by.has(a.page)) by.set(a.page, []);
      by.get(a.page).push(rr);
    }
    if (!by.size) throw new EditError("Nothing to redact");
    this._checkpoint();
    for (const [pno, rects] of by) this._redactOnly(pno, rects, true);
    const changed = [...by.keys()];
    await this._changed(changed);
    return { ...this.info(), changed, redacted: [...by.values()].reduce((a, r) => a + r.length, 0) };
  }

  /** New PDFs made of some pages (the open document is not changed). parts: [[0, 1], [2]] -> [bytes] */
  extract(parts) {
    const s = this._need();
    const base = new mupdf.PDFDocument(this.export());
    const n = base.countPages();
    const info = base.getTrailer().get("Info");
    return parts.map((pages) => {
      if (!pages.length) throw new EditError("No page chosen");
      const out = new mupdf.PDFDocument();
      const map = out.newGraftMap();
      for (const p of pages) { if (!(p >= 0 && p < n)) throw new EditError("No such page"); map.graftPage(-1, base, p); }
      if (info && !info.isNull()) out.getTrailer().put("Info", map.graftObject(info));    // same title, author…
      return untraced(out.saveToBuffer("garbage=deduplicate,compress").asUint8Array().slice(), s.version);
    });
  }

  /** Pages as pictures: [{page, bytes}], PNG or JPEG, 72 to 300 dpi. */
  toImages(format = "png", dpi = 150, pages = null) {
    const s = this._need();
    const list = pages && pages.length ? pages : [...Array(s.doc.countPages()).keys()];
    const sc = Math.max(72, Math.min(Number(dpi) || 150, 300)) / 72;
    const src = s.markups.length ? new mupdf.PDFDocument(this.export()) : s.doc;     // the pictures show the markups too
    return list.map((p) => {
      const pix = src.loadPage(p).toPixmap(M.scale(sc, sc), mupdf.ColorSpace.DeviceRGB, false, true);
      const b = format === "jpg" ? pix.asJPEG(90, false) : pix.asPNG();
      const bytes = (b.asUint8Array ? b.asUint8Array() : b).slice();
      pix.destroy();
      return { page: p, bytes };
    });
  }

  /** A page as a grey PNG, for text recognition. */
  pagePng(pno, dpi = 300) {
    const s = this._need();
    const sc = Math.max(72, Math.min(Number(dpi) || 300, 400)) / 72;
    const pix = s.doc.loadPage(pno).toPixmap(M.scale(sc, sc), mupdf.ColorSpace.DeviceGray, false, true);
    const b = pix.asPNG(), bytes = (b.asUint8Array ? b.asUint8Array() : b).slice();
    const w = pix.getWidth(), h = pix.getHeight();
    pix.destroy();
    return { bytes, w, h };
  }

  /** Pages with (almost) no text: the scans worth recognising. */
  textlessPages() {
    const s = this._need(), out = [];
    for (let p = 0; p < s.doc.countPages(); p++) {
      const t = s.doc.loadPage(p).toStructuredText("preserve-whitespace").asText().replace(/\s+/g, "");
      if (t.length < 20) out.push(p);
    }
    return out;
  }

  /** The text, page after page. */
  toText() {
    const s = this._need(), out = [];
    for (let p = 0; p < s.doc.countPages(); p++) out.push(s.doc.loadPage(p).toStructuredText("preserve-whitespace").asText().replace(/\s+$/, ""));
    return out.join("\n\f\n") + "\n";
  }

  /** A Word document (.docx): the text in reading order, one paragraph per block, with its size,
   *  bold and italic, and a page break between pages. Layout, pictures and tables are not kept. */
  toDocx() {
    const s = this._need();
    const esc = (t) => String(t).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const n = s.doc.countPages();
    let body = "";
    for (let p = 0; p < n; p++) {
      const j = JSON.parse(s.doc.loadPage(p).toStructuredText("preserve-whitespace").asJSON());
      for (const blk of j.blocks || []) {
        if (blk.type !== "text" || !blk.lines) continue;
        let runs = "";
        blk.lines.forEach((ln, i) => {
          const f = ln.font || {};
          let t = String(ln.text || "").replace(/\s+$/, "");
          if (!t) return;
          const next = blk.lines[i + 1];
          if (next) t = /[-\u00ad]$/.test(t) ? t.replace(/[-\u00ad]$/, "") : t + " ";      // re-join hyphenated lines
          const font = String(f.name || "").replace(/^[A-Z]{6}\+/, "").replace(/[-,](Bold|Italic|Oblique|Regular|BoldItalic|MT|PS)+$/i, "").replace(/MT$|PSMT$/, "");
          const bold = f.weight === "bold" || /bold|black|heavy/i.test(f.name || ""), italic = f.style === "italic" || /italic|oblique/i.test(f.name || "");
          const sz = Math.max(2, Math.round((f.size || 11) * 2));
          runs += `<w:r><w:rPr>${font ? `<w:rFonts w:ascii="${esc(font)}" w:hAnsi="${esc(font)}" w:cs="${esc(font)}"/>` : ""}${bold ? "<w:b/>" : ""}${italic ? "<w:i/>" : ""}<w:sz w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
        });
        if (runs) body += `<w:p>${runs}</w:p>`;
      }
      if (p < n - 1) body += `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
    }
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    return makeZip([
      { name: "[Content_Types].xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>` },
      { name: "_rels/.rels", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
      { name: "word/document.xml", bytes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>` },
    ]);
  }

  /** The document as structure, for Markdown, EPUB and Word: in reading order, per page, a list of
   *  {kind: "heading", level 1-3, text} | {kind: "para", runs:[{text, bold, italic}]} | {kind: "list", items:[runs]}
   *  | {kind: "image", name, bytes (PNG), w, h}. Headings: the lines whose size stands out from the body size
   *  (the most common size by amount of text). Lists: lines starting with a bullet or "1." style numbers.
   *  Repeated header/footer lines (the same text at the same place on most pages) and page numbers are dropped. */
  structure(opts = {}) {
    const s = this._need(), n = s.doc.countPages();
    const pages = [];
    for (let p = 0; p < n; p++) {
      const page = s.doc.loadPage(p);
      const j = JSON.parse(page.toStructuredText("preserve-whitespace,preserve-images").asJSON());
      const H = page.getBounds()[3] - page.getBounds()[1];
      pages.push({ blocks: j.blocks || [], H, page });
    }
    // body size: the size covering the most characters
    const sizeCount = new Map();
    for (const pg of pages) for (const b of pg.blocks) if (b.type === "text") for (const l of b.lines || []) {
      const sz = Math.round((l.font && l.font.size) || 0); if (!sz) continue;
      sizeCount.set(sz, (sizeCount.get(sz) || 0) + String(l.text || "").length);
    }
    const body = [...sizeCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 11;
    // heading levels: distinct sizes clearly above the body, largest = level 1 (at most 3)
    const big = [...sizeCount.keys()].filter((z) => z >= body * 1.15 && z - body >= 1.5).sort((a, b) => b - a).slice(0, 3);
    const levelOf = (sz) => { const i = big.indexOf(sz); return i < 0 ? 0 : i + 1; };
    // repeated lines: same normalised text on ≥ 60 % of the pages (≥ 3 pages) and near the top or bottom
    const seen = new Map();
    if (n >= 3) for (const pg of pages) {
      const here = new Set();
      for (const b of pg.blocks) if (b.type === "text") for (const l of b.lines || []) {
        const y = l.bbox.y / pg.H;
        if (y > 0.12 && y < 0.88) continue;
        const k = String(l.text || "").replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
        if (k.length > 1) here.add(k);
      }
      for (const k of here) seen.set(k, (seen.get(k) || 0) + 1);
    }
    const repeated = new Set([...seen.entries()].filter(([, c]) => c >= Math.max(3, Math.ceil(n * 0.6))).map(([k]) => k));
    const isPageNo = (t) => /^\s*(page\s*)?\d{1,4}(\s*(\/|of|sur|de|von)\s*\d{1,4})?\s*$/i.test(t);
    const bullet = /^\s*([•·▪■◦●\-–—*]|\d{1,3}[.)]|[a-z][.)]|[ivx]{1,4}[.)])\s+/i;
    const out = [];
    let imgNo = 0;
    for (const [pi, pg] of pages.entries()) {
      const items = [];
      const blocks = pg.blocks.slice().sort((a, b) => (a.bbox.y - b.bbox.y) || (a.bbox.x - b.bbox.x));
      for (const b of blocks) {
        if (b.type === "image") {
          if (!opts.images) continue;
          if (b.bbox.w < 24 || b.bbox.h < 24) continue;                     // rules, bullets, hairlines
          try {
            const pix = pg.page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true);
            const r = [b.bbox.x * 2, b.bbox.y * 2, (b.bbox.x + b.bbox.w) * 2, (b.bbox.y + b.bbox.h) * 2].map(Math.round);
            const pb = pg.page.getBounds(), W = Math.round((pb[2] - pb[0]) * 2);
            const sub = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, r[2] - r[0], r[3] - r[1]], false);
            const src = pix.getPixels(), dst = sub.getPixels(), ws = r[2] - r[0];
            for (let y = 0; y < r[3] - r[1]; y++) dst.set(src.subarray(((r[1] + y) * W + r[0]) * 3, ((r[1] + y) * W + r[2]) * 3), y * ws * 3);
            imgNo++;
            // photographs (many colours) as JPEG, drawings and screenshots (few colours) as PNG
            const px = sub.getPixels(), colours = new Set(); for (let i = 0; i < px.length && colours.size <= 64; i += 3 * 97) colours.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
            const jpeg = colours.size > 64 && (r[2] - r[0]) * (r[3] - r[1]) > 40000;
            items.push({ kind: "image", name: `image-${imgNo}.${jpeg ? "jpg" : "png"}`, mime: jpeg ? "image/jpeg" : "image/png", bytes: jpeg ? sub.asJPEG(85, false) : sub.asPNG(), w: r[2] - r[0], h: r[3] - r[1] });
            sub.destroy(); pix.destroy();
          } catch (e) { /* an image that cannot be drawn is left out */ }
          continue;
        }
        if (b.type !== "text" || !b.lines) continue;
        // merge the block's lines into runs; a size jump or a bullet starts a new paragraph
        let cur = null;
        const flush = () => { if (cur && (cur.kind === "list" ? cur.items.length : cur.runs.some((r) => r.text.trim()))) items.push(cur); cur = null; };
        let prevLine = null;
        for (const l of b.lines) {
          let t = String(l.text || "").replace(/\s+$/, "");
          if (!t.trim()) continue;
          if (prevLine && l.bbox && prevLine.bbox && l.bbox.y - (prevLine.bbox.y + prevLine.bbox.h) > Math.max(prevLine.bbox.h, l.bbox.h) * 0.8 && !(cur && cur.kind === "list" && bullet.test(t))) flush();   // a blank gap: new paragraph
          prevLine = l;
          const key = t.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
          if (repeated.has(key) || isPageNo(t)) continue;
          const f = l.font || {}, sz = Math.round(f.size || body);
          const bold = f.weight === "bold" || /bold|black|heavy/i.test(f.name || ""), italic = f.style === "italic" || /italic|oblique/i.test(f.name || "");
          const lvl = levelOf(sz);
          if (lvl) { flush(); items.push({ kind: "heading", level: lvl, text: t.trim() }); continue; }
          const m = bullet.exec(t);
          if (m) {
            const ordered = /\d|[a-z]\)|[ivx]/i.test(m[1]);
            if (cur && cur.kind === "list" && cur.ordered === ordered) cur.items.push([{ text: t.slice(m[0].length), bold, italic }]);
            else { flush(); cur = { kind: "list", items: [[{ text: t.slice(m[0].length), bold, italic }]], ordered }; }
            continue;
          }
          if (cur && cur.kind === "list") {                                   // continuation of the last item
            const last = cur.items[cur.items.length - 1];
            last.push({ text: (/[-\u00ad]$/.test(last[last.length - 1].text) ? "" : " ") + t.trim(), bold, italic }); continue;
          }
          if (!cur) cur = { kind: "para", runs: [] };
          const prev = cur.runs[cur.runs.length - 1];
          if (prev && /[-\u00ad]$/.test(prev.text)) prev.text = prev.text.replace(/[-\u00ad]$/, "");
          else if (prev) t = " " + t.trim();
          if (prev && prev.bold === bold && prev.italic === italic) prev.text += t; else cur.runs.push({ text: t, bold, italic });
        }
        flush();
      }
      out.push({ page: pi, items });
    }
    const title = (out.flatMap((p) => p.items).find((i) => i.kind === "heading" && i.level === 1) || {}).text
      || (s.doc.getMetaData("info:Title") || "").trim() || s.name.replace(/\.pdf$/i, "");
    return { title, pages: out, bodySize: body };
  }

  /** Markdown (.md) of the whole document, plus its images as files: {text, files:[{name, bytes}]}. */
  toMarkdown() {
    const st = this.structure({ images: true });
    const esc = (t) => t.replace(/([\\`*_{}\[\]#+!|<>])/g, "\\$1");
    const runs = (rs) => rs.map((r) => { const t = esc(r.text); return !t.trim() ? t : r.bold && r.italic ? ` ***${t.trim()}*** ` : r.bold ? ` **${t.trim()}** ` : r.italic ? ` *${t.trim()}* ` : t; }).join("").replace(/\s+/g, " ").replace(/ ([,.;:!?)])/g, "$1").trim();
    const lines = [], files = [];
    for (const pg of st.pages) {
      for (const it of pg.items) {
        if (it.kind === "heading") lines.push("#".repeat(it.level) + " " + it.text, "");
        else if (it.kind === "para") lines.push(runs(it.runs), "");
        else if (it.kind === "list") { it.items.forEach((rs, i) => lines.push((it.ordered ? `${i + 1}. ` : "- ") + runs(rs))); lines.push(""); }
        else if (it.kind === "image") { files.push({ name: it.name, bytes: it.bytes }); lines.push(`![](${it.name})`, ""); }
      }
    }
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    return { text: lines.join("\n") + "\n", files, title: st.title };
  }

  /** An EPUB 3 ebook: one chapter per level-1 heading (or per page group when there is none), a table of
   *  contents, the images; opens in Apple Books, Kobo, Calibre (Kindle after conversion). */
  toEpub(opts = {}) {
    const st = this.structure({ images: true });
    const esc = (t) => String(t).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const runs = (rs) => rs.map((r) => { const t = esc(r.text); return r.bold && r.italic ? `<strong><em>${t}</em></strong>` : r.bold ? `<strong>${t}</strong>` : r.italic ? `<em>${t}</em>` : t; }).join("");
    const title = esc(opts.title || st.title || "Document"), author = esc(opts.author || this.s.doc.getMetaData("info:Author") || "");
    const lang = opts.language || "en";
    // chapters: split at level-1 headings; without any, one chapter per 20 pages
    const chapters = []; let cur = null, images = [];
    const start = (name) => { cur = { name, parts: [] }; chapters.push(cur); };
    const all = st.pages.flatMap((p) => p.items);
    const h1s = all.filter((i) => i.kind === "heading" && i.level === 1).length;
    st.pages.forEach((pg, pi) => {
      if (!h1s && pi % 20 === 0) start(h1s ? "" : `${pi + 1}`);
      for (const it of pg.items) {
        if (it.kind === "heading" && it.level === 1 && h1s) start(it.text);
        if (!cur) start(title);
        if (it.kind === "heading") cur.parts.push(`<h${it.level}>${esc(it.text)}</h${it.level}>`);
        else if (it.kind === "para") cur.parts.push(`<p>${runs(it.runs)}</p>`);
        else if (it.kind === "list") cur.parts.push(`<${it.ordered ? "ol" : "ul"}>${it.items.map((rs) => `<li>${runs(rs)}</li>`).join("")}</${it.ordered ? "ol" : "ul"}>`);
        else if (it.kind === "image") { images.push(it); cur.parts.push(`<figure><img src="images/${it.name}" alt=""/></figure>`); }
      }
    });
    if (!chapters.length) start(title);
    const uid = "urn:uuid:" + [...crypto.getRandomValues(new Uint8Array(16))].map((b, i) => b.toString(16).padStart(2, "0") + ([3, 5, 7, 9].includes(i) ? "-" : "")).join("");
    const xhtml = (t, body) => `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}"><head><title>${esc(t)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>${body}</body></html>`;
    const files = [
      { name: "mimetype", bytes: "application/epub+zip", store: true },
      { name: "META-INF/container.xml", bytes: `<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>` },
      { name: "OEBPS/style.css", bytes: `body{font-family:serif;line-height:1.45;margin:1em}h1,h2,h3{font-family:sans-serif;line-height:1.2}figure{margin:1em 0;text-align:center}img{max-width:100%;height:auto}` },
    ];
    const items = [], spine = [], navLis = [];
    chapters.forEach((c, i) => {
      const id = `ch${i + 1}`, f = `${id}.xhtml`;
      files.push({ name: `OEBPS/${f}`, bytes: xhtml(c.name || title, c.parts.join("\n")) });
      items.push(`<item id="${id}" href="${f}" media-type="application/xhtml+xml"/>`); spine.push(`<itemref idref="${id}"/>`);
      navLis.push(`<li><a href="${f}">${esc(c.name || `${i + 1}`)}</a></li>`);
    });
    images.forEach((im, i) => { files.push({ name: `OEBPS/images/${im.name}`, bytes: im.bytes }); items.push(`<item id="img${i + 1}" href="images/${im.name}" media-type="${im.mime || "image/png"}"/>`); });
    files.push({ name: "OEBPS/nav.xhtml", bytes: xhtml(title, `<nav epub:type="toc" id="toc"><h1>${title}</h1><ol>${navLis.join("")}</ol></nav>`) });
    const date = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    files.push({ name: "OEBPS/content.opf", bytes: `<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${lang}"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${uid}</dc:identifier><dc:title>${title}</dc:title><dc:language>${lang}</dc:language>${author ? `<dc:creator>${author}</dc:creator>` : ""}<meta property="dcterms:modified">${date}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="style.css" media-type="text/css"/>${items.join("")}</manifest><spine>${spine.join("")}</spine></package>` });
    return makeZip(files);
  }

  /** A copy that needs a password to open (AES-256). The open document is not changed. */
  protect(password, allowPrint = true, allowCopy = false) {
    this._need();
    password = String(password || "");
    if (password.length < 4) throw new EditError("Choose a password of at least 4 characters");
    if (password.includes(",")) throw new EditError("The password cannot contain a comma");
    // permission bits (ISO 32000, table 22): 3 print, 4 modify, 5 copy, 11 assemble, 12 high-quality print
    let perm = -1 & ~8 & ~1024;
    if (!allowCopy) perm &= ~16;
    if (!allowPrint) perm &= ~(4 | 2048);
    const owner = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const doc = new mupdf.PDFDocument(this.export());
    const out = doc.saveToBuffer(`encrypt=aes-256,user-password=${password},owner-password=${owner},permissions=${perm},garbage=deduplicate,compress,regenerate-id=no`).asUint8Array().slice();
    return untraced(out, null);                     // AES-256 needs PDF 1.7+: the version is not lowered
  }

  /** Page numbers. o: {format: "{n}" | "{n} / {total}" | "Page {n} of {total}" (already translated),
   *  position: "bottom-center" | "bottom-right" | "bottom-left" | "top-right", size, start, skipFirst}. */
  async pageNumbers(o = {}) {
    const s = this._need();
    const n = s.doc.countPages(), first = o.skipFirst ? 1 : 0;
    if (first >= n) throw new EditError("No page to number");
    const start = Number.isFinite(+o.start) ? Math.round(+o.start) : 1, size = Math.max(5, Math.min(Number(o.size) || 10, 48));
    const format = String(o.format || "{n}"), pos = String(o.position || "bottom-center");
    const total = start + (n - first) - 1;
    const sample = format.replace(/\{n\}|\{total\}/g, "0123456789");
    const fontRes = await this.resolveFont(null, sample, "b:liberationsans", false, false);
    this._checkpoint();
    const changed = [];
    for (let p = first; p < n; p++) {
      const page = s.doc.loadPage(p), b = page.getBounds(), m = 28;
      const text = format.replace("{n}", String(start + p - first)).replace("{total}", String(total));
      const y = pos.startsWith("top") ? b[1] + m + size * 0.8 : b[3] - m;
      const align = pos.endsWith("right") ? "right" : pos.endsWith("left") ? "left" : "center";
      this._drawText(page, [b[0] + m, y], [1, 0], text, fontRes, size, o.color || "#333333", align, [0, b[2] - b[0] - 2 * m]);
      changed.push(p);
    }
    await this._changed(changed);
    return { ...this.info(), changed };
  }

  /** A watermark across every page: semi-transparent text along the diagonal. */
  async watermark(text, o = {}) {
    const s = this._need();
    text = String(text || "").replace(/\s+/g, " ").trim();
    if (!text) throw new EditError("Empty text");
    const fontRes = await this.resolveFont(null, text, "b:liberationsans", true, false);
    const chain = fontRes.fonts || [fontRes];
    const adv = this._runs(chain, text).reduce((a, r) => a + r.adv, 0) || 1;
    const opacity = Math.max(0.05, Math.min(Number(o.opacity) || 0.18, 1));
    this._checkpoint();
    const changed = [];
    for (let p = 0; p < s.doc.countPages(); p++) {
      const page = s.doc.loadPage(p), b = page.getBounds(), w = b[2] - b[0], h = b[3] - b[1];
      const a = Math.atan2(h, w), dir = [Math.cos(a), -Math.sin(a)], down = [-dir[1], dir[0]];
      const size = Math.min(Number(o.size) || 1e9, (Math.hypot(w, h) * 0.75) / adv, h / 4);
      const c = [b[0] + w / 2, b[1] + h / 2], half = (adv * size) / 2;
      const origin = [c[0] - dir[0] * half + down[0] * size * 0.35, c[1] - dir[1] * half + down[1] * size * 0.35];
      this._drawText(page, origin, dir, text, fontRes, size, o.color || "#c0392b", "left", [0, 0], opacity);
      changed.push(p);
    }
    await this._changed(changed);
    return { ...this.info(), changed };
  }

  _alphaState(page, alpha) {
    const doc = this.s.doc, res = pageResources(doc, page.getObject()), gs = subDict(doc, res, "ExtGState");
    const name = "PDFEa" + Math.round(alpha * 100);
    const cur = gs.get(name);
    if (!cur || cur.isNull()) {
      const d = doc.newDictionary();
      d.put("Type", doc.newName("ExtGState")); d.put("ca", alpha); d.put("CA", alpha);
      gs.put(name, doc.addObject(d));
    }
    return name;
  }

  /** Make scans searchable. layers: [{page, pdf}] where pdf is the one-page PDF the text recogniser
   *  made from a picture of the page (picture + invisible text). Only its invisible text is laid over
   *  the page, stretched to the page: nothing visible changes. One undo step. */
  async addTextLayer(layers) {
    const s = this._need();
    this._checkpoint();
    const changed = [];
    for (const { page: pno, pdf } of layers || []) {
      let src;
      try { src = new mupdf.PDFDocument(pdf instanceof Uint8Array ? pdf : new Uint8Array(pdf)); } catch (e) { continue; }
      const sp = src.loadPage(0), sb = sp.getBounds(), spo = sp.getObject();
      const W = sb[2] - sb[0], H = sb[3] - sb[1];
      const ops = readContents(spo).replace(/q\s+[-\d.\s]+cm\s+\/[^\s/]+\s+Do\s+Q/g, "");      // drop the picture
      if (!/BT[\s\S]*?Tj|BT[\s\S]*?TJ/.test(ops)) continue;
      const map = s.doc.newGraftMap();
      const res = s.doc.newDictionary();
      const fonts = spo.get("Resources") && spo.get("Resources").get("Font");
      if (fonts && !fonts.isNull()) res.put("Font", map.graftObject(fonts));
      const xo = s.doc.addStream(ops, {});
      xo.put("Type", s.doc.newName("XObject")); xo.put("Subtype", s.doc.newName("Form"));
      const bbox = s.doc.newArray(); for (const v of [0, 0, W, H]) bbox.push(v); xo.put("BBox", bbox);
      xo.put("Resources", res);
      const page = s.doc.loadPage(pno), b = page.getBounds(), w = b[2] - b[0], h = b[3] - b[1];
      const cm = M.concat([w / W, 0, 0, -h / H, b[0], b[1] + h], M.invert(page.getTransform()));
      const xod = subDict(s.doc, pageResources(s.doc, page.getObject()), "XObject");
      const name = "PDFEOcr" + this._tok().slice(0, 5);
      xod.put(name, xo);
      appendContent(s.doc, page, `q\n${cm.map(fmt).join(" ")} cm\n/${name} Do\nQ`);
      changed.push(pno);
    }
    if (!changed.length) { this._dropCheckpoint(); return { ...this.info(), changed: [] }; }
    await this._changed(changed);
    return { ...this.info(), changed };
  }

  /** A new PDF from pictures (JPEG, PNG, GIF, BMP, TIFF), one page each, then opened.
   *  o.size: "a4" (fitted on A4 with margins, portrait or landscape) or "fit" (the picture's size). */
  fromImages(list, o = {}) {
    if (!list || !list.length) throw new EditError("No picture chosen");
    const out = new mupdf.PDFDocument();
    for (const im of list) {
      let img;
      try { img = new mupdf.Image(im.bytes instanceof Uint8Array ? im.bytes : new Uint8Array(im.bytes)); }
      catch (e) { throw new EditError(`“${im.name}” is not a picture this editor can read`); }
      const iw = img.getWidth(), ih = img.getHeight(), xr = img.getXResolution() || 96, yr = img.getYResolution() || 96;
      let pw, ph, w, h, x, y;
      if (o.size === "fit") { pw = w = iw * 72 / xr; ph = h = ih * 72 / yr; x = y = 0; }
      else {
        const land = iw > ih; pw = land ? 842 : 595; ph = land ? 595 : 842;
        const m = 28, sc = Math.min((pw - 2 * m) / iw, (ph - 2 * m) / ih);
        w = iw * sc; h = ih * sc; x = (pw - w) / 2; y = (ph - h) / 2;
      }
      const ref = out.addImage(img);
      const res = out.addObject({ XObject: { Im0: ref } });
      out.insertPage(-1, out.addPage([0, 0, pw, ph], 0, res, `q ${fmt(w)} 0 0 ${fmt(h)} ${fmt(x)} ${fmt(y)} cm /Im0 Do Q`));
    }
    const bytes = out.saveToBuffer("garbage=deduplicate,compress").asUint8Array().slice();
    return this.open(untraced(bytes, null), o.name || "images.pdf");
  }

  /** Active content in the PDF: scripts, actions that open programs or web pages on their own,
   *  attached files, XFA forms. -> { total, kinds: { javascript, launch, ... } } */
  /* -------------------------------------------------- markups, measurements, revisions */
  /** The editor's markups and page scales (kept beside the PDF, written as annotations on save). */
  setMarkups(list, scales) {
    const s = this._need();
    s.markups = Array.isArray(list) ? list.filter((m) => m && typeof m === "object" && m.page >= 0 && m.page < s.doc.countPages()) : [];
    if (scales && typeof scales === "object") s.scales = scales;
    if (this.persist) this._schedulePersist();
    return s.markups.length;
  }
  getMarkups() { const s = this._need(); return { markups: s.markups, scales: s.scales }; }

  /** The room around a point of a drawing: the closed area bounded by the lines around (x, y), found on
   *  the page drawn in black and white. gap (points): door openings and small breaks up to this width are
   *  closed first. -> {pts: outline in points, area: square points} or {open: true} when the area is not closed. */
  roomAt(pno, x, y, gap = 0) {
    const s = this._need();
    const page = s.doc.loadPage(pno), b = page.getBounds();
    const pw = b[2] - b[0], ph = b[3] - b[1];
    const k = Math.max(0.5, Math.min(3, 3200 / Math.max(pw, ph)));
    const pix = page.toPixmap(M.scale(k, k), mupdf.ColorSpace.DeviceGray, false, true);
    const W = pix.getWidth(), H = pix.getHeight(), st = pix.getStride(), src = pix.getPixels();
    let wall = new Uint8Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) wall[j * W + i] = src[j * st + i] < 170 ? 1 : 0;
    pix.destroy();
    // the text of the drawing (room names, dimensions) is not a wall: its letters are taken out first, so that
    // closing the door openings does not turn a label into a block in the middle of the room
    try {
      page.toStructuredText("preserve-whitespace").walk({ onChar(c, o, f, sz, q) {
        const x0 = Math.max(0, Math.floor((Math.min(q[0], q[4]) - b[0]) * k) - 1), x1 = Math.min(W - 1, Math.ceil((Math.max(q[2], q[6]) - b[0]) * k) + 1);
        const y0 = Math.max(0, Math.floor((Math.min(q[1], q[3]) - b[1]) * k) - 1), y1 = Math.min(H - 1, Math.ceil((Math.max(q[5], q[7]) - b[1]) * k) + 1);
        if ((x1 - x0) * (y1 - y0) > W * H / 50) return;        // a huge character is drawing, not lettering
        for (let j = y0; j <= y1; j++) wall.fill(0, j * W + x0, j * W + x1 + 1);
      } });
    } catch (e) {}
    const r = Math.max(0, Math.round((gap * k) / 2));
    const dilate = (m, rad) => {                      // square dilation, rows then columns (running window)
      if (!rad) return m;
      const t = new Uint8Array(W * H), o = new Uint8Array(W * H);
      for (let j = 0; j < H; j++) { let c = 0; const row = j * W;
        for (let i = -rad; i < W; i++) { if (i + rad < W && m[row + i + rad]) c++; if (i - rad - 1 >= 0 && m[row + i - rad - 1]) c--; if (i >= 0) t[row + i] = c > 0 ? 1 : 0; } }
      for (let i = 0; i < W; i++) { let c = 0;
        for (let j = -rad; j < H; j++) { if (j + rad < H && t[(j + rad) * W + i]) c++; if (j - rad - 1 >= 0 && t[(j - rad - 1) * W + i]) c--; if (j >= 0) o[j * W + i] = c > 0 ? 1 : 0; } }
      return o;
    };
    const walls = dilate(wall, r);
    let sx = Math.round(x * k), sy = Math.round(y * k);
    if (sx < 0 || sy < 0 || sx >= W || sy >= H) throw new EditError("Click inside the page");
    if (walls[sy * W + sx]) {                         // on a line: the nearest free point
      let best = null;
      for (let d = 1; d < 12 && !best; d++) for (let dy = -d; dy <= d && !best; dy++) for (let dx = -d; dx <= d; dx++) {
        const X = sx + dx, Y = sy + dy;
        if (X >= 0 && Y >= 0 && X < W && Y < H && !walls[Y * W + X]) { best = [X, Y]; break; }
      }
      if (!best) throw new EditError("Click inside a room, not on a line");
      [sx, sy] = best;
    }
    const fill = new Uint8Array(W * H), stack = [sy * W + sx];
    fill[sy * W + sx] = 1;
    let count = 0, edge = false;
    while (stack.length) {
      const q = stack.pop(); count++;
      const i = q % W, j = (q - i) / W;
      if (i === 0 || j === 0 || i === W - 1 || j === H - 1) edge = true;
      if (i > 0 && !fill[q - 1] && !walls[q - 1]) { fill[q - 1] = 1; stack.push(q - 1); }
      if (i < W - 1 && !fill[q + 1] && !walls[q + 1]) { fill[q + 1] = 1; stack.push(q + 1); }
      if (j > 0 && !fill[q - W] && !walls[q - W]) { fill[q - W] = 1; stack.push(q - W); }
      if (j < H - 1 && !fill[q + W] && !walls[q + W]) { fill[q + W] = 1; stack.push(q + W); }
    }
    if (edge || count > W * H * 0.85) return { open: true };
    if (count < 30) throw new EditError("This area is too small to be a room");
    const grown = dilate(fill, r);                       // back to the real wall faces after closing the gaps
    // the outline (Moore neighbour tracing from the top-left pixel), then fewer points (Douglas-Peucker)
    let start = -1;
    for (let q = 0; q < W * H; q++) if (grown[q]) { start = q; break; }
    const at = (i, j) => i >= 0 && j >= 0 && i < W && j < H && grown[j * W + i] === 1;
    const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
    const s0 = [start % W, Math.floor(start / W)];
    let cur = s0, dir = 7;
    const path = [[cur[0], cur[1]]];
    for (let guard = 0; guard < 4 * W * H; guard++) {
      let found = false;
      for (let t = 0; t < 8; t++) {
        const d = (dir + 6 + t) % 8, nx = cur[0] + dirs[d][0], ny = cur[1] + dirs[d][1];
        if (at(nx, ny)) { cur = [nx, ny]; dir = d; found = true; break; }
      }
      if (!found || (cur[0] === s0[0] && cur[1] === s0[1])) break;
      path.push(cur);
    }
    const simplify = (pts, eps) => {
      if (pts.length < 3) return pts;
      const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
      const st2 = [[0, pts.length - 1]];
      while (st2.length) {
        const [a, z] = st2.pop();
        const [ax, ay] = pts[a], [zx, zy] = pts[z], L = Math.hypot(zx - ax, zy - ay) || 1;
        let md = 0, mi = -1;
        for (let i = a + 1; i < z; i++) { const d = Math.abs((zx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (zy - ay)) / L; if (d > md) { md = d; mi = i; } }
        if (md > eps && mi > 0) { keep[mi] = 1; st2.push([a, mi], [mi, z]); }
      }
      return pts.filter((_, i) => keep[i]);
    };
    // the outline runs through the centres of the edge pixels: half a pixel short of the wall face
    const out = simplify(path, 1.2).map(([i, j]) => [rd((i + 0.5) / k), rd((j + 0.5) / k)]);
    if (out.length < 3) throw new EditError("No room found here");
    let area = 0;
    for (let i = 0; i < out.length; i++) { const [x1, y1] = out[i], [x2, y2] = out[(i + 1) % out.length]; area += x1 * y2 - x2 * y1; }
    return { pts: out, area: Math.abs(area) / 2, filled: count / (k * k) };
  }

  /** A page added at the end: a title and label/value rows (an electronic signature's certificate). One undo step. */
  async appendCertificate(title, rows) {
    const s = this._need();
    const lines = [{ text: String(title), size: 17, bold: true, gap: 30 }];
    const wrap = (v, n) => { const out = []; for (const para of String(v).split(/\n/)) { let cur = ""; for (const w of para.split(/\s+/)) { if ((cur + " " + w).trim().length > n && cur) { out.push(cur); cur = w; } else cur = (cur + " " + w).trim(); } out.push(cur); } return out.filter((x) => x !== ""); };
    for (const [k, v] of rows || []) {
      lines.push({ text: String(k), size: 8.5, color: "#6b7280", gap: 12 });
      for (const l of wrap(v, 88)) lines.push({ text: l, size: 10.5, gap: 14 });
      lines[lines.length - 1].gap += 9;
    }
    const fonts = [];
    for (const l of lines) fonts.push(await this.resolveFont(null, l.text, "b:liberationsans", !!l.bold, false));
    this._checkpoint();
    const doc = s.doc;
    const obj = doc.addPage([0, 0, 595.28, 841.89], 0, doc.addObject(doc.newDictionary()), "");
    doc.insertPage(-1, obj);
    s.tokens.push(this._tok());
    const pno = doc.countPages() - 1, page = doc.loadPage(pno), [ox, oy] = this._offset(page);
    let y = 70;
    lines.forEach((l, i) => { if (y > 800) return; this._drawText(doc.loadPage(pno), [56 + ox, y + oy], [1, 0], l.text, fonts[i], l.size, l.color || "#111827"); y += l.gap; });
    await this._changed([pno]);
    return { ...this.info(), changed: [pno] };
  }

  /** Compare revisions: open the other revision beside the open PDF. -> {pages: [{w, h}]} */
  compareOpen(bytes, password) {
    this._need();
    let d;
    try { d = mupdf.Document.openDocument(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), "application/pdf"); }
    catch (e) { throw new EditError("That file could not be read as a PDF"); }
    if (d.needsPassword()) {
      if (!password) throw new EditError("PASSWORD_REQUIRED");
      if (!d.authenticatePassword(password)) throw new EditError("WRONG_PASSWORD");
    }
    this.cmp = { doc: d, cache: new Map() };
    const pages = [];
    for (let i = 0; i < d.countPages(); i++) { const b = d.loadPage(i).getBounds(); pages.push({ w: b[2] - b[0], h: b[3] - b[1] }); }
    return { pages };
  }
  compareClose() { this.cmp = null; return true; }
  _grey(doc, pno, k) {
    const pix = doc.loadPage(pno).toPixmap(M.scale(k, k), mupdf.ColorSpace.DeviceGray, false, true);
    const w = pix.getWidth(), h = pix.getHeight(), st = pix.getStride(), src = pix.getPixels(), out = new Uint8Array(w * h);
    for (let j = 0; j < h; j++) out.set(src.subarray(j * st, j * st + w), j * w);
    pix.destroy();
    return { w, h, px: out };
  }
  /** One page of the comparison. mode: "overlay" (red: only in the old revision, green: only in the new one, grey:
   *  in both), "this" or "other" (one revision alone). otherIsOld: the other file is the older revision. */
  compareRender(pno, scale, mode = "overlay", otherIsOld = true) {
    const s = this._need();
    if (!this.cmp) throw new EditError("No revision to compare with");
    scale = Math.max(0.1, Math.min(Number(scale) || 1, 4));
    const n = s.doc.countPages(), m = this.cmp.doc.countPages();
    const page = (doc, cnt) => (pno < cnt ? doc : null);
    if (mode === "this" || mode === "other") {
      const d = mode === "this" ? page(s.doc, n) : page(this.cmp.doc, m);
      if (!d) return { w: 0, h: 0, pixels: new Uint8ClampedArray(0) };
      const pix = d.loadPage(pno).toPixmap(M.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
      const w = pix.getWidth(), h = pix.getHeight(), nc = pix.getNumberOfComponents(), st = pix.getStride(), src = pix.getPixels();
      const out = new Uint8ClampedArray(w * h * 4);
      for (let j = 0; j < h; j++) for (let i = 0, si = j * st, di = j * w * 4; i < w; i++, si += nc, di += 4) { out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255; }
      pix.destroy();
      return { w, h, pixels: out };
    }
    const A = pno < n ? this._grey(s.doc, pno, scale) : null, B = pno < m ? this._grey(this.cmp.doc, pno, scale) : null;
    const w = Math.max(A ? A.w : 0, B ? B.w : 0), h = Math.max(A ? A.h : 0, B ? B.h : 0);
    const out = new Uint8ClampedArray(w * h * 4);
    const val = (G, i, j) => (G && i < G.w && j < G.h ? 255 - G.px[j * G.w + i] : 0);
    const [O, N] = otherIsOld ? [B, A] : [A, B];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const o = val(O, i, j), nw = val(N, i, j), c = Math.min(o, nw), rem = Math.max(0, o - nw), add = Math.max(0, nw - o);
      const g = 255 - c * 0.5, di = (j * w + i) * 4;
      out[di] = g - add * 0.95; out[di + 1] = g - rem * 0.9 - add * 0.38; out[di + 2] = g - rem * 0.9 - add * 0.95; out[di + 3] = 255;
    }
    return { w, h, pixels: out };
  }
  /** Where the revisions differ on a page: boxes around the changed parts (points), with the words changed
   *  in them. -> {regions: [{bbox, removed, added, texts: [...]}], missing} */
  compareChanges(pno, otherIsOld = true) {
    const s = this._need();
    if (!this.cmp) throw new EditError("No revision to compare with");
    const n = s.doc.countPages(), m = this.cmp.doc.countPages();
    if (pno >= n || pno >= m) return { regions: [], missing: pno >= n ? "this" : "other" };
    const k = 1.5, A = this._grey(s.doc, pno, k), B = this._grey(this.cmp.doc, pno, k);
    const [O, N] = otherIsOld ? [B, A] : [A, B];
    const w = Math.max(A.w, B.w), h = Math.max(A.h, B.h), C = 6, gw = Math.ceil(w / C), gh = Math.ceil(h / C);
    const rem = new Uint16Array(gw * gh), add = new Uint16Array(gw * gh);
    const val = (G, i, j) => (i < G.w && j < G.h ? 255 - G.px[j * G.w + i] : 0);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const d = val(N, i, j) - val(O, i, j);
      if (d > 90) add[((j / C) | 0) * gw + ((i / C) | 0)]++; else if (d < -90) rem[((j / C) | 0) * gw + ((i / C) | 0)]++;
    }
    const on = new Uint8Array(gw * gh);
    for (let q = 0; q < gw * gh; q++) on[q] = rem[q] + add[q] >= 3 ? 1 : 0;
    const seen = new Uint8Array(gw * gh), regions = [], R = 3;                 // cells within 3 cells of each other belong together
    for (let q = 0; q < gw * gh; q++) {
      if (!on[q] || seen[q]) continue;
      const st = [q]; seen[q] = 1;
      let x0 = gw, y0 = gh, x1 = 0, y1 = 0, nr = 0, na = 0;
      while (st.length) {
        const c = st.pop(), ci = c % gw, cj = (c - ci) / gw;
        x0 = Math.min(x0, ci); y0 = Math.min(y0, cj); x1 = Math.max(x1, ci); y1 = Math.max(y1, cj); nr += rem[c]; na += add[c];
        for (let dj = -R; dj <= R; dj++) for (let di = -R; di <= R; di++) {
          const X = ci + di, Y = cj + dj;
          if (X < 0 || Y < 0 || X >= gw || Y >= gh) continue;
          const z = Y * gw + X;
          if (on[z] && !seen[z]) { seen[z] = 1; st.push(z); }
        }
      }
      if (nr + na < 12) continue;                            // a speck: anti-aliasing, not a change
      const pad = 4;
      regions.push({ bbox: [rd(Math.max(0, x0 * C / k - pad)), rd(Math.max(0, y0 * C / k - pad)), rd(Math.min(w / k, (x1 + 1) * C / k + pad)), rd(Math.min(h / k, (y1 + 1) * C / k + pad))],
        removed: nr, added: na, texts: [] });
    }
    regions.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
    return { regions: regions.slice(0, 200), missing: null };
  }

  activeContent() {
    const s = this._need();
    return scanActive(s.doc, false);
  }
  /** Remove it (OWASP: a saved PDF must not carry a hidden attack). Text, images, links and forms
   *  stay; only what runs or opens something by itself goes. One undo step. */
  async removeActiveContent() {
    const s = this._need();
    this._checkpoint();
    const r = scanActive(s.doc, true);
    if (!r.total) { this._dropCheckpoint(); return { ...this.info(), removed: r, changed: [] }; }
    await this._changed([...Array(s.doc.countPages()).keys()]);
    return { ...this.info(), removed: r, changed: [...Array(s.doc.countPages()).keys()] };
  }

  /** The PDF to save: the pages, and the markups as annotations (withMarks false: the pages only). */
  export(withMarks = true) {
    const s = this._need();
    const data = s.doc.saveToBuffer("regenerate-id=no").asUint8Array().slice();
    let out;
    const keepId = (d) => {
      if (!s.fileId) return;
      try { const a = d.newArray(); a.push(d.newByteString(s.fileId[0])); a.push(d.newByteString(s.fileId[1])); d.getTrailer().put("ID", a); } catch (e) {}
    };
    try {
      const copy = new mupdf.PDFDocument(data);
      copy.subsetFonts();
      if (withMarks && (s.markups.length || Object.values(s.scales).some((x) => x && x.user))) writeMarkups(copy, s.markups, s.scales);
      keepId(copy);
      out = copy.saveToBuffer("garbage=deduplicate,compress,regenerate-id=no").asUint8Array().slice();
    } catch (e) {
      const copy = new mupdf.PDFDocument(data);
      if (withMarks && s.markups.length) { try { writeMarkups(copy, s.markups, s.scales); } catch (x) {} }
      keepId(copy);
      out = copy.saveToBuffer("garbage=compact,compress,regenerate-id=no").asUint8Array().slice();
    }
    return untraced(out, s.version);
  }

  fontList() { return this.fonts.families(); }
  setLocalFonts(list) { this.fonts.addLocal(list); if (this.s) this.s.textCache = new Map(); return this.fonts.families(); }
  /** Fonts added from files: list = [{id, file, index, family, ps, bold, italic}] (bytes come from fetchBytes). */
  setUserFonts(list) { this.fonts.addUser(list); if (this.s) this.s.textCache = new Map(); return this.fonts.families(); }
  removeUserFonts(ids) { this.fonts.removeUser(ids); if (this.s) this.s.textCache = new Map(); return this.fonts.families(); }
  userFonts() { return this.fonts.userFonts(); }
  async fontBytes(id) {
    const e = this.fonts.entries.find((x) => x.id === id);
    // a copy: the result is transferred to the page, which would empty the cached bytes
    return e ? (await this.fonts.load(e)).slice() : null;
  }
  /** Font used to preview a family in the editor box. */
  previewFor(fontKey, bold, italic) {
    const kind = fontKey.startsWith("l:") ? "local" : "bundled";
    const e = this.fonts.lookup(fontKey.slice(2), !!bold, !!italic, kind);
    return e ? e.id : null;
  }
  previewForSpan(sp, bold, italic) {
    // sp: a pageText() entry; used when the user toggles bold/italic on the original font
    const info = parsePdfFont(sp.font);
    const lib = this.fonts;
    const e = lib.lookup(info.key, bold, italic, "local") || lib.lookup(info.base, bold, italic, "local")
      || (this.allowFree && lib.freeEntries(info, sp.font + (bold ? "-Bold" : ""), bold, italic)[0])
      || lib.lookup(COMPATIBLE[info.key] || COMPATIBLE[info.base] || (sp.serif ? "liberationserif" : sp.mono ? "liberationmono" : "liberationsans"), bold, italic, "bundled");
    return e ? e.id : null;
  }
}
