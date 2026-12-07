/* Quicktou.ch - Mark up and Measure (uses the globals of app.js).
 *  Pick a tool and draw on the pages: pen, line, arrow, rectangle, ellipse, cloud (dragged or clicked point by
 *  point), text box, note; measure lengths, perimeters and areas, or click a room to get its area. Every markup
 *  is also a comment (comments.js lists them, with replies and statuses).
 *  The markups are a list kept beside the PDF (engine.js writes them as standard PDF annotations on save), so they
 *  can be moved, changed and shared live (collab.js) without touching the page content. Nothing leaves this device. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const NS = "http://www.w3.org/2000/svg";
  const ls = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} } };
  const uid = () => "qm" + Math.random().toString(36).slice(2, 12);
  const now = () => new Date().toISOString();
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const MK = (window.MARKS = {
    list: [], scales: {}, sel: null, tool: "select", hist: { undo: [], redo: [] }, listeners: new Set(), step: 0,
  });

  /* ---------------------------------------------------------------- style and author */
  const COLORS = ["#e5322d", "#f59e0b", "#16a34a", "#2563eb", "#7c3aed", "#111827"];
  const defStyle = { color: "#e5322d", width: 1.5, fill: false, opacity: 1, size: 12 };
  MK.style = (() => { try { return { ...defStyle, ...JSON.parse(ls.get("pdfe.markStyle") || "{}") }; } catch (e) { return { ...defStyle }; } })();
  const saveStyle = () => ls.set("pdfe.markStyle", JSON.stringify(MK.style));
  MK.author = () => ls.get("pdfe.author") || "";
  MK.setAuthor = (n) => { ls.set("pdfe.author", String(n || "").trim().slice(0, 60)); MK.emit({ t: "me" }); };
  /** Asked once, the first time a markup is made: the name shown on markups and comments. */
  MK.askAuthor = async () => {
    if (MK.author()) return MK.author();
    if (!window.TOOLS) return "";
    const v = await TOOLS.ask("authorDlg", t("Your name"), `<p class="small">${esc(t("It is shown on your markups and comments, and to the people you review with."))}</p>
      <label class="field">${esc(t("Name"))} <input name="name" type="text" maxlength="60" autocomplete="name"></label>`, t("OK"));
    if (v && v.name && v.name.trim()) MK.setAuthor(v.name);
    return MK.author();
  };
  const tint = (hex, k = 0.75) => {
    const m = /^#([0-9a-f]{6})$/i.exec(hex || ""); if (!m) return "#fde68a";
    const n = parseInt(m[1], 16), c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * k));
    return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  };
  MK.tint = tint;

  /* ---------------------------------------------------------------- scale and measurement values */
  const PT_MM = 25.4 / 72;
  const UNIT_MM = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };
  MK.UNITS = Object.keys(UNIT_MM);
  MK.PAPER = { f: PT_MM, unit: "mm", label: "1:1", paper: true };
  MK.scaleOf = (m) => (m && m.scale) || MK.scales[m && m.page] || MK.PAPER;
  MK.pageScale = (p) => MK.scales[p] || MK.PAPER;
  const dec = (u, v) => (u === "mm" ? 0 : u === "cm" || u === "in" ? 1 : 2) + (Math.abs(v) < 1 ? 1 : 0);
  const num = (v, d) => { try { return v.toLocaleString((window.I18N && I18N.lang) || undefined, { minimumFractionDigits: d, maximumFractionDigits: d }); } catch (e) { return v.toFixed(d); } };
  MK.fmtLen = (pt, sc) => { const v = pt * sc.f; return num(v, dec(sc.unit, v)) + " " + sc.unit; };
  MK.fmtArea = (pt2, sc) => { const v = pt2 * sc.f * sc.f; return num(v, Math.max(1, dec(sc.unit, v))) + " " + sc.unit + "²"; };
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const polyLen = (p, closed) => { let L = 0; for (let i = 1; i < p.length; i++) L += dist(p[i - 1], p[i]); if (closed && p.length > 2) L += dist(p[p.length - 1], p[0]); return L; };
  const polyArea = (p) => { let a = 0; for (let i = 0; i < p.length; i++) { const [x1, y1] = p[i], [x2, y2] = p[(i + 1) % p.length]; a += x1 * y2 - x2 * y1; } return Math.abs(a) / 2; };
  MK.polyArea = polyArea;
  /** The value a measurement shows ("3.52 m", "12.40 m²"), from its points and the page's scale. */
  MK.valueOf = (m) => {
    const sc = MK.scaleOf(m);
    if (m.type === "length") return MK.fmtLen(dist(m.pts[0], m.pts[1] || m.pts[0]), sc);
    if (m.type === "perimeter") return MK.fmtLen(polyLen(m.pts, false), sc);
    if (m.type === "area") return MK.fmtArea(polyArea(m.pts), sc) + (m.showPerimeter ? " · " + MK.fmtLen(polyLen(m.pts, true), sc) : "");
    return "";
  };
  MK.isMeasure = (m) => m.type === "length" || m.type === "area" || m.type === "perimeter";
  MK.TYPE_NAMES = { rect: "Rectangle", ellipse: "Ellipse", cloud: "Cloud", cloudpoly: "Cloud", line: "Line", arrow: "Arrow", polyline: "Polyline", polygon: "Polygon",
    ink: "Pen", text: "Text box", note: "Note", length: "Length", area: "Area", perimeter: "Perimeter" };
  MK.typeName = (m) => t(MK.TYPE_NAMES[m.type] || m.type);

  /* ---------------------------------------------------------------- geometry */
  const bbox = (m) => {
    const pts = m.type === "ink" && m.strokes ? m.strokes.flat() : m.pts;
    if (m.type === "note") { const [x, y] = m.pts[0]; return [x, y, x + 20, y + 20]; }
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  MK.bbox = bbox;
  const rectOf = (m) => { const [a, b] = m.pts; return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]; };
  /** A cloud around a polygon: scallops (half circles) bulging outwards along every side. */
  function cloudPath(poly, w) {
    if (poly.length < 3) return "";
    let s = 0;
    for (let i = 0; i < poly.length; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length]; s += x1 * y2 - x2 * y1; }
    const P = s < 0 ? [...poly].reverse() : poly;           // clockwise on screen: the arcs bulge outwards
    const seg = 7 + 2.5 * w, pts = [];
    for (let i = 0; i < P.length; i++) {
      const a = P[i], b = P[(i + 1) % P.length], L = dist(a, b), n = Math.max(1, Math.round(L / seg));
      for (let k = 0; k < n; k++) pts.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
    }
    let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length], r = Math.max(0.5, dist(a, b) / 2 * 1.05);
      d += `A${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${b[0].toFixed(2)} ${b[1].toFixed(2)}`;
    }
    return d + "Z";
  }
  const rectPoly = (r) => [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
  const ptsAttr = (p) => p.map((q) => q[0].toFixed(2) + "," + q[1].toFixed(2)).join(" ");
  const arrowHead = (a, b, w) => {
    const L = Math.max(6, 4 + w * 3.2), ang = Math.atan2(b[1] - a[1], b[0] - a[0]), sp = 0.45;
    const p1 = [b[0] - L * Math.cos(ang - sp), b[1] - L * Math.sin(ang - sp)], p2 = [b[0] - L * Math.cos(ang + sp), b[1] - L * Math.sin(ang + sp)];
    return `M${p1[0].toFixed(2)} ${p1[1].toFixed(2)}L${b[0].toFixed(2)} ${b[1].toFixed(2)}L${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
  };
  const ticks = (a, b, w) => {
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) + Math.PI / 2, L = 4 + w * 2, dx = Math.cos(ang) * L, dy = Math.sin(ang) * L;
    return `M${a[0] - dx} ${a[1] - dy}L${a[0] + dx} ${a[1] + dy}M${b[0] - dx} ${b[1] - dy}L${b[0] + dx} ${b[1] + dy}`;
  };
  const centroid = (p) => { const b = [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))]; return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; };

  /* ---------------------------------------------------------------- drawing */
  const svgEl = (tag, attrs = {}) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v); return e; };
  /** One markup as SVG (in page points). */
  function shape(m, preview) {
    const g = svgEl("g", { class: "mk" + (preview ? " mk-preview" : ""), "data-id": m.id });
    if (!preview && m.author) { const ti = svgEl("title"); ti.textContent = `${MK.typeName(m)} · ${m.author}`; g.appendChild(ti); }   // who made it, on hover
    const w = +m.width || 1.5, col = m.color || "#e5322d", op = m.opacity != null ? m.opacity : 1;
    const fill = m.fill ? m.fill : "none";
    const base = { stroke: col, "stroke-width": w, fill, "stroke-linejoin": "round", "stroke-linecap": "round" };
    if (op < 1) g.setAttribute("opacity", op);
    const hit = (el) => { const h = el.cloneNode(); h.setAttribute("class", "mk-hit"); h.setAttribute("stroke-width", Math.max(w, 10 / S.zoom)); h.setAttribute("stroke", "transparent"); h.setAttribute("fill", m.fill || m.type === "text" ? "transparent" : "none"); g.appendChild(h); };
    let main;
    const r = (m.type === "rect" || m.type === "ellipse" || m.type === "cloud" || m.type === "text") ? rectOf(m) : null;
    switch (m.type) {
      case "rect": main = svgEl("rect", { ...base, x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1] }); break;
      case "ellipse": main = svgEl("ellipse", { ...base, cx: (r[0] + r[2]) / 2, cy: (r[1] + r[3]) / 2, rx: (r[2] - r[0]) / 2, ry: (r[3] - r[1]) / 2 }); break;
      case "cloud": main = svgEl("path", { ...base, d: cloudPath(rectPoly(r), w) }); break;
      case "cloudpoly": main = svgEl("path", { ...base, d: m.pts.length > 2 && !preview ? cloudPath(m.pts, w) : "M" + m.pts.map((q) => q.join(" ")).join("L") }); break;
      case "line": case "arrow": case "length": {
        const [a, b] = [m.pts[0], m.pts[1] || m.pts[0]];
        main = svgEl("line", { ...base, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
        g.appendChild(main); hit(main);
        if (m.type === "arrow") g.appendChild(svgEl("path", { ...base, fill: "none", d: arrowHead(a, b, w) }));
        if (m.type === "length") {
          g.appendChild(svgEl("path", { ...base, d: ticks(a, b, w) }));
          label(g, m, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], col);
        }
        main = null;
        break;
      }
      case "polyline": case "perimeter": main = svgEl("polyline", { ...base, fill: "none", points: ptsAttr(m.pts) }); break;
      case "polygon": case "area": main = svgEl(preview && m.pts.length < 3 ? "polyline" : "polygon", { ...base, points: ptsAttr(m.pts) }); break;
      case "ink": {
        const strokes = m.strokes && m.strokes.length ? m.strokes : [m.pts];
        for (const st of strokes) { const p = svgEl("polyline", { ...base, fill: "none", points: ptsAttr(st) }); g.appendChild(p); hit(p); }
        break;
      }
      case "text": {
        const fo = svgEl("foreignObject", { x: r[0], y: r[1], width: Math.max(4, r[2] - r[0]), height: Math.max(4, r[3] - r[1]) });
        const div = document.createElement("div");
        div.className = "mk-text";
        Object.assign(div.style, { fontSize: (+m.size || 12) + "px", color: col, background: m.fill || "transparent" });
        div.textContent = m.text || "";
        div.dir = "auto";
        fo.appendChild(div);
        g.appendChild(fo);
        main = svgEl("rect", { x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1], fill: "transparent", stroke: "none", class: "mk-hit" });
        g.appendChild(main);
        main = null;
        break;
      }
      case "note": {
        const [x, y] = m.pts[0];
        const n = svgEl("g", { class: "mk-note", transform: `translate(${x} ${y})` });
        n.appendChild(svgEl("rect", { x: 0, y: 0, width: 20, height: 20, rx: 3, fill: m.color || "#f5b301", stroke: "rgba(0,0,0,.35)", "stroke-width": 0.8 }));
        n.appendChild(svgEl("path", { d: "M5 6h10M5 10h10M5 14h6", stroke: "#3b2f00", "stroke-width": 1.4, "stroke-linecap": "round", fill: "none" }));
        g.appendChild(n);
        break;
      }
    }
    if (main) { g.appendChild(main); hit(main); }
    if (op < 1) {                                   // see-through shapes; their value stays fully readable
      g.removeAttribute("opacity");
      const inner = svgEl("g", { opacity: op });
      for (const c of [...g.childNodes]) if (!(c.classList && c.classList.contains("mk-label"))) inner.appendChild(c);
      g.insertBefore(inner, g.firstChild);
    }
    if ((m.type === "area" || m.type === "perimeter") && m.pts.length > 1) label(g, m, m.type === "area" ? centroid(m.pts) : m.pts[m.pts.length - 1], col);
    return g;
  }
  function label(g, m, at, col) {
    const v = MK.valueOf(m);
    if (!v) return;
    const fs = Math.max(7, 11 / Math.max(0.6, Math.min(S.zoom, 2.5)) * 1.0);
    // a length's value above its line; an area's under the middle, where the room's own name usually is not
    const tx = svgEl("text", { x: at[0], y: at[1] + (m.type === "length" ? -fs * 0.45 : m.type === "area" ? fs * 1.5 : fs * 0.35), "font-size": fs, fill: col, class: "mk-label", "text-anchor": "middle" });
    tx.textContent = v;
    g.appendChild(tx);
  }
  /** The name of who made the markup, on a small tag at its top-left corner. */
  function tag(m) {
    if (!m.author) return null;
    const b = bbox(m), fs = 10 / S.zoom, pad = 3 / S.zoom;
    const g = svgEl("g", { class: "mk-tag", "data-id": m.id });
    const tx = svgEl("text", { x: b[0] + pad, y: b[1] - pad * 1.6, "font-size": fs });
    tx.textContent = m.author;
    const w = (m.author.length * fs * 0.58) + pad * 2;
    g.appendChild(svgEl("rect", { x: b[0], y: b[1] - fs - pad * 2.2, width: w, height: fs + pad * 2, rx: 2 / S.zoom, fill: MK.colorOf(m.author) }));
    g.appendChild(tx);
    return g;
  }
  /** A colour per person (name tags, live cursors). */
  MK.colorOf = (name) => { let h = 0; for (const c of String(name || "")) h = (h * 31 + c.codePointAt(0)) >>> 0; return `hsl(${h % 360} 70% 38%)`; };

  function svgFor(i) {
    const el = pageEl(i);
    if (!el) return null;
    let s = el.querySelector("svg.mk-svg");
    const p = S.doc.pages[i];
    if (!s) {
      s = svgEl("svg", { class: "mk-svg", viewBox: `0 0 ${p.w} ${p.h}`, preserveAspectRatio: "none" });
      s.innerHTML = `<g class="mk-items"></g><g class="mk-tags"></g><g class="mk-ui"></g>`;
      const layer = el.querySelector(".layer");
      layer ? el.insertBefore(s, layer.nextSibling) : el.appendChild(s);
      bindSvg(s, i);
    } else s.setAttribute("viewBox", `0 0 ${p.w} ${p.h}`);
    return s;
  }
  MK.drawPage = (i) => {
    if (!S.doc || !S.doc.pages[i]) return;
    const s = svgFor(i);
    if (!s) return;
    const items = s.querySelector(".mk-items"), tags = s.querySelector(".mk-tags");
    items.innerHTML = ""; tags.innerHTML = "";
    for (const m of MK.list) {
      if (m.page !== i) continue;
      items.appendChild(shape(m));
      const tg = tag(m); if (tg) tags.appendChild(tg);
    }
    drawSel();
  };
  MK.mount = (el, i) => { MK.drawPage(i); };
  MK.redraw = () => { if (S.doc) S.doc.pages.forEach((_, i) => MK.drawPage(i)); if (window.COMMENTS) COMMENTS.refresh(); };
  const pagesOf = (ids) => new Set(MK.list.filter((m) => ids.has(m.id)).map((m) => m.page));

  /* ---------------------------------------------------------------- changes, history, sync */
  const byId = (id) => MK.list.find((m) => m.id === id);
  MK.get = byId;
  const snapMap = () => new Map(MK.list.map((m) => [m.id, JSON.stringify(m)]));
  const scaleSnap = () => JSON.stringify(MK.scales);
  /** The differences between two states: [{id, b, a}] (null = no such markup). */
  function diffOf(before, beforeScales) {
    const out = [], after = snapMap();
    for (const [id, js] of before) if (after.get(id) !== js) out.push({ id, b: JSON.parse(js), a: after.has(id) ? JSON.parse(after.get(id)) : null });
    for (const [id, js] of after) if (!before.has(id)) out.push({ id, b: null, a: JSON.parse(js) });
    const sAfter = scaleSnap();
    if (beforeScales !== sAfter) out.push({ scales: true, b: JSON.parse(beforeScales), a: JSON.parse(sAfter) });
    return out;
  }
  /** Apply one side of a diff (undo: "b", redo: "a"). */
  function applyDiff(diff, side) {
    const pages = new Set();
    for (const d of diff) {
      if (d.scales) { MK.scales = clone(d[side]); MK.emit({ t: "scales", scales: MK.scales }); S.doc && S.doc.pages.forEach((_, i) => pages.add(i)); continue; }
      const v = d[side], i = MK.list.findIndex((m) => m.id === d.id);
      const old = i >= 0 ? MK.list[i] : null;
      if (old) pages.add(old.page);
      if (v) { if (i >= 0) MK.list[i] = clone(v); else MK.list.push(clone(v)); pages.add(v.page); MK.emit({ t: "put", m: v }); }
      else if (i >= 0) { MK.list.splice(i, 1); MK.emit({ t: "del", id: d.id }); }
    }
    return pages;
  }
  /** The list the engine saves: each measurement with the value it shows. */
  MK.forEngine = () => MK.list.map((m) => (MK.isMeasure(m) ? { ...m, label: MK.valueOf(m), scale: m.scale || (MK.scales[m.page] && !MK.scales[m.page].paper ? MK.scales[m.page] : null) } : m));
  // sent at once: the engine runs one request after the other, so a save that follows always has the latest
  const sendEngine = () => { if (S.doc) call("setMarkups", MK.forEngine(), MK.scales).catch(() => {}); };
  /** After any change: the engine keeps a copy (saved with the PDF, and in the crash-recovery copy). */
  function synced(pages) {
    for (const p of pages) MK.drawPage(p);
    sendEngine();
    if (window.COMMENTS) COMMENTS.refresh();
    if (typeof updateButtons === "function") updateButtons();
  }
  MK.flush = async () => { if (S.doc) await call("setMarkups", MK.forEngine(), MK.scales); };
  /** The last page edit is being undone outside the history (the font window redoes it). */
  MK.dropLastEngine = () => { for (let i = MK.hist.undo.length - 1; i >= 0; i--) if (MK.hist.undo[i].kind === "eng") { MK.hist.undo.splice(i, 1); break; } };
  function dirty() { S.dirty = true; if (window.FILES) FILES.afterChange(); }
  /** Change markups: fn changes MK.list / MK.scales; one undo step, drawn, sent to the people reviewing live. */
  MK.edit = (fn, opts = {}) => {
    const before = snapMap(), bs = scaleSnap();
    fn();
    const diff = diffOf(before, bs);
    if (!diff.length) return false;
    const pages = new Set();
    for (const d of diff) {
      if (d.scales) { S.doc.pages.forEach((_, i) => pages.add(i)); MK.emit({ t: "scales", scales: MK.scales }); continue; }
      if (d.b) pages.add(d.b.page);
      if (d.a) { pages.add(d.a.page); MK.emit({ t: "put", m: d.a }); } else MK.emit({ t: "del", id: d.id });
    }
    if (!opts.noUndo) { MK.hist.undo.push({ kind: "mk", diff }); MK.hist.redo.length = 0; }
    dirty();
    synced(pages);
    return true;
  };
  MK.canUndo = () => MK.hist.undo.length > 0;
  MK.canRedo = () => MK.hist.redo.length > 0;
  /** Undo / redo across markups and page edits, in the order they were made. */
  MK.undoRedo = async (which) => {
    const from = which === "undo" ? MK.hist.undo : MK.hist.redo, to = which === "undo" ? MK.hist.redo : MK.hist.undo;
    const e = from.pop();
    if (!e) return false;
    MK.select(null);
    if (e.kind === "eng") {
      S._histBusy = true;
      try { applyInfo(await call(which)); } finally { S._histBusy = false; }
    }
    const pages = applyDiff(e.diff || [], which === "undo" ? "b" : "a");
    to.push(e);
    dirty();
    synced(pages);
    return true;
  };
  /** app.js calls this after every change of the PDF itself (not undo/redo): one step in the same history. */
  MK.engineChanged = (info) => {
    if (S._histBusy || !info) return;
    if (info.step == null || info.step === MK.step) return;
    MK.step = info.step;
    if (window.COLLAB && COLLAB.active && !MK._liveNote) { MK._liveNote = true; toast(t("Changes to the pages themselves are not shared in the live review: only markups and comments are."), false, 7000); }
    const diff = MK._pendingDiff || [];
    MK._pendingDiff = null;
    MK.hist.undo.push({ kind: "eng", diff });
    MK.hist.redo.length = 0;
  };
  /** A markup turned a quarter clockwise on a page that was h points high: (x, y) -> (h - y, x). */
  const turnMarkup = (m, h) => {
    const rot = (q) => [Math.round((h - q[1]) * 100) / 100, q[0]];
    m.pts = m.pts.map(rot);
    if (m.strokes) m.strokes = m.strokes.map((st) => st.map(rot));
    if (m.type === "note" || m.type === "text") { const b = bbox(m); m.pts = m.type === "note" ? [[b[0], b[1]]] : [[b[0], b[1]], [b[2], b[3]]]; }
  };
  /** Several pages turned at once (Tools > Rotate pages): turns = [{page, quarters, w, h}] with the size the page had
   *  before. Every markup follows its page, as one change to undo. Called before applyInfo. */
  MK.pagesRotated = (turns) => {
    if (!MK.list.length) return;
    const before = snapMap(), bs = scaleSnap();
    const by = new Map(turns.map((x) => [x.page, x]));
    for (const m of MK.list) {
      const x = by.get(m.page);
      if (!x) continue;
      let { w, h } = x;
      for (let k = 0; k < x.quarters; k++) { turnMarkup(m, h); [w, h] = [h, w]; }
    }
    MK._pendingDiff = diffOf(before, bs);
    for (const d of MK._pendingDiff) { if (d.scales) MK.emit({ t: "scales", scales: MK.scales }); else if (d.a) MK.emit({ t: "put", m: d.a }); else MK.emit({ t: "del", id: d.id }); }
    sendEngine();
  };
  /** Pages deleted, moved, added or turned: the markups follow their page. Called before applyInfo. */
  MK.pagesChanged = (op, i, to, sizes) => {
    if (!MK.list.length) return;
    const before = snapMap(), bs = scaleSnap();
    const keep = [];
    for (const m of MK.list) {
      if (op === "delete") { if (m.page === i) continue; if (m.page > i) m.page--; }
      else if (op === "move") {
        if (m.page === i) m.page = to;
        else if (i < to && m.page > i && m.page <= to) m.page--;
        else if (i > to && m.page >= to && m.page < i) m.page++;
      } else if (op === "blank") { if (m.page > i) m.page++; }
      else if (op === "duplicate") { if (m.page > i) m.page++; else if (m.page === i) keep.push({ ...clone(m), id: uid(), page: i + 1 }); }
      else if (op === "rotate" && m.page === i && sizes) turnMarkup(m, sizes.h);          // turned a quarter clockwise
      keep.push(m);
    }
    MK.list = keep;
    if (op === "delete" || op === "move") {
      const sc = {};
      for (const [p, v] of Object.entries(MK.scales)) {
        let q = +p;
        if (op === "delete") { if (q === i) continue; if (q > i) q--; }
        else if (q === i) q = to; else if (i < to && q > i && q <= to) q--; else if (i > to && q >= to && q < i) q++;
        sc[q] = v;
      }
      MK.scales = sc;
    }
    MK._pendingDiff = diffOf(before, bs);
    for (const d of MK._pendingDiff) { if (d.scales) MK.emit({ t: "scales", scales: MK.scales }); else if (d.a) MK.emit({ t: "put", m: d.a }); else MK.emit({ t: "del", id: d.id }); }
    sendEngine();
  };
  /** Markups that came with pages added from another PDF: part of that change (one undo step). */
  MK.adopt = (list, scales) => {
    if (!(list && list.length) && !(scales && Object.keys(scales).length)) return;
    const before = snapMap(), bs = scaleSnap();
    MK.list.push(...(list || []));
    Object.assign(MK.scales, scales || {});
    MK._pendingDiff = diffOf(before, bs);
    for (const m of list || []) MK.emit({ t: "put", m });
  };
  /** A new PDF was opened (or restored). */
  MK.load = (list, scales) => {
    MK.list = Array.isArray(list) ? list : [];
    MK.scales = scales && typeof scales === "object" ? scales : {};
    for (const m of MK.list) {                 // a measurement made with its page's scale follows that scale
      const ps = MK.scales[m.page];
      if (m.scale && ps && m.scale.unit === ps.unit && Math.abs(m.scale.f - ps.f) <= ps.f * 1e-5) delete m.scale;
      delete m.label;
    }
    MK.hist = { undo: [], redo: [] };
    MK.sel = null;
    MK.step = S.doc && S.doc.step != null ? S.doc.step : 0;
    MK.redraw();
    MK.emit({ t: "load" });
  };
  /** A change made by someone else (live review): drawn, kept, not in this person's undo history. */
  MK.applyRemote = (op) => {
    const pages = new Set();
    if (op.t === "put" && op.m && op.m.id) {
      const i = MK.list.findIndex((m) => m.id === op.m.id);
      if (i >= 0) { pages.add(MK.list[i].page); MK.list[i] = op.m; } else MK.list.push(op.m);
      pages.add(op.m.page);
    } else if (op.t === "del") {
      const i = MK.list.findIndex((m) => m.id === op.id);
      if (i >= 0) { pages.add(MK.list[i].page); MK.list.splice(i, 1); if (MK.sel === op.id) MK.select(null); }
    } else if (op.t === "scales") { MK.scales = op.scales || {}; S.doc.pages.forEach((_, i) => pages.add(i)); }
    else if (op.t === "all") { MK.list = op.list || []; MK.scales = op.scales || {}; S.doc.pages.forEach((_, i) => pages.add(i)); }
    synced(pages);
  };
  MK.on = (fn) => { MK.listeners.add(fn); return () => MK.listeners.delete(fn); };
  MK.emit = (op) => { for (const fn of MK.listeners) { try { fn(op); } catch (e) { console.warn(e); } } };

  MK.begin = () => ({ m: snapMap(), s: scaleSnap() });
  /** End a change started with begin(): one undo step (nothing if nothing changed). */
  MK.commit = (snap, opts = {}) => {
    const diff = diffOf(snap.m, snap.s);
    if (!diff.length) return false;
    const pages = new Set();
    for (const d of diff) {
      if (d.scales) { S.doc.pages.forEach((_, i) => pages.add(i)); MK.emit({ t: "scales", scales: MK.scales }); continue; }
      if (d.b) pages.add(d.b.page);
      if (d.a) { pages.add(d.a.page); MK.emit({ t: "put", m: d.a }); } else MK.emit({ t: "del", id: d.id });
    }
    if (!opts.noUndo) { MK.hist.undo.push({ kind: "mk", diff }); MK.hist.redo.length = 0; }
    dirty();
    synced(pages);
    return true;
  };

  /* ---------------------------------------------------------------- selection */
  MK.select = (id, opts = {}) => {
    if (MK.sel === id) { if (opts.reveal) reveal(id); return; }
    const old = MK.sel && byId(MK.sel);
    MK.sel = id && byId(id) ? id : null;
    if (old) drawSelOn(old.page);
    drawSel();
    syncBar();
    if (window.COMMENTS) COMMENTS.selected(MK.sel, opts);
    if (opts.reveal) reveal(id);
  };
  function reveal(id) {
    const m = byId(id);
    if (!m) return;
    const b = bbox(m), el = pageEl(m.page), v = $("#viewer");
    if (!el || !v) return;
    const top = el.offsetTop + b[1] * S.zoom - v.clientHeight / 3;
    if (top < v.scrollTop || el.offsetTop + b[3] * S.zoom > v.scrollTop + v.clientHeight) v.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    const g = el.querySelector(`.mk[data-id="${CSS.escape(id)}"]`);
    if (g) { g.classList.remove("mk-flash"); void g.getBBox; requestAnimationFrame(() => g.classList.add("mk-flash")); }
  }
  MK.reveal = (id) => { const m = byId(id); if (!m) return; MK.select(id); reveal(id); };
  function drawSelOn(page) {
    const el = pageEl(page); if (!el) return;
    const ui = el.querySelector("svg.mk-svg .mk-ui"); if (ui) ui.innerHTML = "";
  }
  /** Handles of a markup: [{h, x, y}]: corners for boxes, the points of lines and outlines. */
  function handles(m) {
    if (m.type === "note") return [];
    if (["rect", "ellipse", "cloud", "text", "ink"].includes(m.type)) {
      const b = m.type === "ink" ? bbox(m) : rectOf(m);
      return [["c0", b[0], b[1]], ["c1", b[2], b[1]], ["c2", b[2], b[3]], ["c3", b[0], b[3]]].map(([h, x, y]) => ({ h, x, y }));
    }
    return m.pts.map((p, k) => ({ h: "v" + k, x: p[0], y: p[1] }));
  }
  function drawSel() {
    if (!S.doc) return;
    const m = MK.sel && byId(MK.sel);
    $$("#pages svg.mk-svg .mk-ui").forEach((u) => (u.innerHTML = ""));
    if (!m) return;
    const s = svgFor(m.page); if (!s) return;
    const ui = s.querySelector(".mk-ui"), b = bbox(m), pad = 4 / S.zoom, r = 4.5 / S.zoom;
    ui.appendChild(svgEl("rect", { class: "mk-selbox", x: b[0] - pad, y: b[1] - pad, width: b[2] - b[0] + 2 * pad, height: b[3] - b[1] + 2 * pad, "stroke-width": 1 / S.zoom, "stroke-dasharray": `${4 / S.zoom} ${3 / S.zoom}` }));
    if (S.tool === "markup" && !MK.locked(m)) for (const h of handles(m)) ui.appendChild(svgEl("circle", { class: "mk-handle", "data-h": h.h, cx: h.x, cy: h.y, r, "stroke-width": 1.2 / S.zoom }));
  }
  /** Someone else's markup in a live review can be read and answered, not changed. */
  MK.locked = (m) => !!(window.COLLAB && COLLAB.active && m.author && MK.author() && m.author !== MK.author() && !COLLAB.canEditAll);
  MK.remove = (id) => {
    const m = byId(id);
    if (!m) return;
    if (MK.locked(m)) return toast(t("Only its author can delete this markup"), true);
    const snap = MK.begin();
    MK.list = MK.list.filter((x) => x.id !== id);
    if (MK.sel === id) MK.sel = null;
    MK.commit(snap);
    drawSel(); syncBar();
  };

  /* ---------------------------------------------------------------- tools on the page */
  const DRAG = new Set(["rect", "ellipse", "cloud", "text", "line", "arrow", "length", "calibrate"]);
  const POLY = new Set(["cloudpoly", "area", "perimeter", "polygon", "polyline"]);
  MK.newMarkup = (type, page, pts, extra = {}) => {
    const st = MK.style;
    const m = { id: uid(), page, type, pts, color: st.color, width: st.width, opacity: 1, fill: null, size: st.size, text: "",
      author: MK.author(), created: now(), modified: now(), status: "open", replies: [] };
    if (st.fill && ["rect", "ellipse", "cloud", "cloudpoly", "polygon", "text"].includes(type)) m.fill = tint(st.color, type === "text" ? 0.85 : 0.75);
    if (type === "area") { m.fill = tint(st.color, 0.7); m.opacity = 0.6; }
    if (type === "text") m.width = 0;
    if (type === "note") m.color = "#f5b301";
    if (st.opacity < 1 && type !== "area") m.opacity = st.opacity;
    return Object.assign(m, extra);
  };
  function add(m, open = true) {
    const snap = MK.begin();
    MK.list.push(m);
    MK.commit(snap);
    MK.select(m.id);
    window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: MK.isMeasure(m) ? "measure" : "markup" });
    if (open && m.type === "text") editText(m.id, true);           // at once: the next key typed goes into the box
    if (open && m.type === "note" && window.COMMENTS) COMMENTS.open(m.id, true);
    return m;
  }
  MK.add = add;
  let draft = null;                 // a markup being drawn point by point: {page, type, pts, hover}
  const snap45 = (a, b, on) => {
    if (!on) return b;
    const ang = Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / (Math.PI / 4)) * (Math.PI / 4), L = dist(a, b);
    return [a[0] + L * Math.cos(ang), a[1] + L * Math.sin(ang)];
  };
  const pt = (el, e) => { const q = ptFromEvent(el, e); return [q.x, q.y]; };
  const rd2 = (p) => [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100];
  function preview(page, m) {
    const s = svgFor(page); if (!s) return;
    const ui = s.querySelector(".mk-ui");
    ui.querySelectorAll(".mk-preview").forEach((x) => x.remove());
    if (m) ui.appendChild(shape(m, true));
  }
  function endDraft(commit) {
    if (!draft) return;
    const d = draft; draft = null;
    preview(d.page, null);
    $$(".mk-draft-hint").forEach((x) => x.remove());
    if (!commit) return;
    const pts = d.pts.filter((p, k) => !k || dist(p, d.pts[k - 1]) > 0.5);
    const need = d.type === "perimeter" || d.type === "polyline" ? 2 : 3;
    if (pts.length < need) return toast(t("Click at least {n} points").replace("{n}", need), true);
    add(MK.newMarkup(d.type, d.page, pts.map(rd2)));
  }
  MK.cancelDraft = () => endDraft(false);

  function bindSvg(svg, i) {
    svg.addEventListener("pointerdown", (e) => {
      if (S.tool !== "markup" || e.button > 0) return;
      const el = pageEl(i);
      const p = pt(el, e);
      const h = e.target.closest("[data-h]");
      const tool = MK.tool;
      if (h && MK.sel) { e.preventDefault(); e.stopPropagation(); return dragHandle(e, i, h.dataset.h); }
      if (tool === "select") {
        const g = e.target.closest(".mk");
        if (!g) { MK.select(null); return; }
        e.preventDefault();
        const id = g.dataset.id;
        MK.select(id);
        if (e.detail >= 2) { const m = byId(id); if (m && m.type === "text" && !MK.locked(m)) return editText(id); if (window.COMMENTS) return COMMENTS.open(id, true); }
        return dragMove(e, i, id);
      }
      e.preventDefault();
      if (POLY.has(tool) || draft) return polyClick(e, i, p);
      if (tool === "note") return add(MK.newMarkup("note", i, [rd2([p[0] - 10, p[1] - 10])]));
      if (tool === "room") return window.MEASURE && MEASURE.room(i, p);
      if (tool === "pen") return drawInk(e, i, p);
      if (DRAG.has(tool)) return dragCreate(e, i, p, tool);
    });
    svg.addEventListener("pointermove", (e) => {
      if (!draft || draft.page !== i || S.tool !== "markup") return;
      draft.hover = snap45(draft.pts[draft.pts.length - 1], pt(pageEl(i), e), e.shiftKey);
      preview(i, MK.newMarkup(draft.type === "cloudpoly" ? "polyline" : draft.type === "area" ? "polygon" : draft.type, i, [...draft.pts, draft.hover]));
    });
    svg.addEventListener("dblclick", (e) => { if (draft && draft.page === i) { e.preventDefault(); draft.pts.pop(); endDraft(true); } });
  }
  function polyClick(e, i, p) {
    if (draft && draft.page !== i) endDraft(false);
    if (!draft) {
      draft = { page: i, type: MK.tool === "cloud" ? "cloudpoly" : MK.tool, pts: [rd2(p)] };
      toast(t("Click each corner. Double-click, press Enter or click the first point to finish; Esc cancels."), false, 5000);
      return;
    }
    const q = snap45(draft.pts[draft.pts.length - 1], p, e.shiftKey);
    const closes = draft.pts.length >= 3 && dist(q, draft.pts[0]) * S.zoom < 9 && draft.type !== "perimeter" && draft.type !== "polyline";
    if (closes) return endDraft(true);
    draft.pts.push(rd2(q));
  }
  function track(e, onMove, onUp) {
    let raf = 0, last = e;                       // window listeners (pointer capture on an SVG loses the moves in Safari)
    const mv = (ev) => { last = ev; if (!raf) raf = requestAnimationFrame(() => { raf = 0; onMove(last); }); };
    const up = (ev) => {
      window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
      if (raf) { cancelAnimationFrame(raf); raf = 0; onMove(last); }        // the last move not drawn yet still counts
      if (ev.type === "pointerup" && (ev.clientX !== last.clientX || ev.clientY !== last.clientY)) onMove(ev);
      onUp(ev, ev.type === "pointercancel");
    };
    window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
  }
  function dragCreate(e, i, a, tool) {
    const el = pageEl(i);
    let b = a, moved = false;
    track(e, (ev) => {
      b = pt(el, ev);
      if (tool === "line" || tool === "arrow" || tool === "length" || tool === "calibrate") b = snap45(a, b, ev.shiftKey);
      else if (ev.shiftKey) { const s = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])); b = [a[0] + Math.sign(b[0] - a[0] || 1) * s, a[1] + Math.sign(b[1] - a[1] || 1) * s]; }
      moved = moved || dist(a, b) * S.zoom > 4;
      if (moved) preview(i, MK.newMarkup(tool === "calibrate" ? "length" : tool, i, [a, b], tool === "calibrate" ? { color: "#2563eb" } : {}));
    }, (ev, cancelled) => {
      preview(i, null);
      if (cancelled) return;
      if (!moved) {
        if (tool === "cloud") return polyClick(ev, i, a);                 // a click: a cloud drawn point by point
        if (tool === "text") return add(MK.newMarkup("text", i, [rd2(a), rd2([a[0] + 160, a[1] + (MK.style.size || 12) * 2.2])]));
        return toast(tool === "rect" || tool === "ellipse" ? t("Drag on the page to draw it") : t("Drag from one end to the other"));
      }
      if (tool === "calibrate") return window.MEASURE && MEASURE.calibrated(i, a, b);
      add(MK.newMarkup(tool, i, [rd2(a), rd2(b)]));
    });
  }
  function drawInk(e, i, a) {
    const el = pageEl(i), pts = [a];
    track(e, (ev) => {
      const q = pt(el, ev);
      if (dist(q, pts[pts.length - 1]) * S.zoom > 1.5) pts.push(q);
      preview(i, MK.newMarkup("ink", i, pts, { strokes: [pts] }));
    }, (ev, cancelled) => {
      preview(i, null);
      if (cancelled || pts.length < 2) return;
      const simple = simplify(pts, 0.6 / S.zoom).map(rd2);
      const m = MK.newMarkup("ink", i, [], { strokes: [simple] });
      // strokes drawn one after the other on the same page soon after join the same pen markup
      const last = MK.sel && byId(MK.sel);
      if (last && last.type === "ink" && last.page === i && last.author === m.author && Date.now() - (MK._inkT || 0) < 1500) {
        const snap = MK.begin();
        last.strokes = [...(last.strokes || [last.pts]), simple]; last.pts = [bbox(last).slice(0, 2), bbox(last).slice(2)];
        last.modified = now();
        MK.commit(snap);
      } else { m.pts = [bbox(m).slice(0, 2), bbox(m).slice(2)]; add(m); }
      MK._inkT = Date.now();
    });
  }
  function simplify(pts, eps) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const st = [[0, pts.length - 1]];
    while (st.length) {
      const [a, z] = st.pop(), A = pts[a], Z = pts[z], L = dist(A, Z) || 1;
      let md = 0, mi = -1;
      for (let k = a + 1; k < z; k++) { const d = Math.abs((Z[0] - A[0]) * (A[1] - pts[k][1]) - (A[0] - pts[k][0]) * (Z[1] - A[1])) / L; if (d > md) { md = d; mi = k; } }
      if (md > eps) { keep[mi] = 1; st.push([a, mi], [mi, z]); }
    }
    return pts.filter((_, k) => keep[k]);
  }
  const movePts = (m, dx, dy) => {
    const mv = (q) => [Math.round((q[0] + dx) * 100) / 100, Math.round((q[1] + dy) * 100) / 100];
    m.pts = m.pts.map(mv);
    if (m.strokes) m.strokes = m.strokes.map((st) => st.map(mv));
  };
  MK.nudge = (dx, dy) => {
    const m = MK.sel && byId(MK.sel);
    if (!m || MK.locked(m)) return;
    const snap = MK.begin(); movePts(m, dx, dy); m.modified = now(); MK.commit(snap); drawSel();
  };
  function dragMove(e, i, id) {
    const m = byId(id); if (!m) return;
    if (MK.locked(m)) return;
    const el = pageEl(i), a = pt(el, e), snap = MK.begin(), orig = clone(m);
    let moved = false;
    track(e, (ev) => {
      const b = pt(el, ev);
      if (!moved && dist(a, b) * S.zoom < 3) return;
      moved = true;
      const cur = byId(id); if (!cur) return;
      cur.pts = orig.pts; if (orig.strokes) cur.strokes = orig.strokes;
      movePts(cur, b[0] - a[0], b[1] - a[1]);
      MK.drawPage(i);
    }, () => { if (moved) { const cur = byId(id); if (cur) cur.modified = now(); MK.commit(snap); drawSel(); } });
  }
  function dragHandle(e, i, h) {
    const m = byId(MK.sel); if (!m || MK.locked(m)) return;
    const el = pageEl(i), snap = MK.begin(), orig = clone(m);
    track(e, (ev) => {
      let q = pt(el, ev);
      const cur = byId(orig.id); if (!cur) return;
      if (h[0] === "v") {
        const k = +h.slice(1);
        if (cur.pts.length === 2 && ev.shiftKey) q = snap45(orig.pts[1 - k], q, true);
        cur.pts = orig.pts.map((p, j) => (j === k ? rd2(q) : p));
      } else {
        const b = orig.type === "ink" ? bbox(orig) : rectOf(orig), k = +h.slice(1);
        const fx = k === 0 || k === 3 ? b[2] : b[0], fy = k === 0 || k === 1 ? b[3] : b[1];   // the opposite corner stays
        if (orig.type === "ink") {
          const sx = (q[0] - fx) / ((k === 0 || k === 3 ? b[0] : b[2]) - fx || 1), sy = (q[1] - fy) / ((k === 0 || k === 1 ? b[1] : b[3]) - fy || 1);
          const sc = (p) => rd2([fx + (p[0] - fx) * sx, fy + (p[1] - fy) * sy]);
          cur.strokes = (orig.strokes || [orig.pts]).map((st) => st.map(sc));
          cur.pts = [bbox(cur).slice(0, 2), bbox(cur).slice(2)];
        } else cur.pts = [rd2([fx, fy]), rd2(q)];
      }
      MK.drawPage(i);
    }, () => { const cur = byId(orig.id); if (cur) cur.modified = now(); MK.commit(snap); drawSel(); });
  }

  /* ---------------------------------------------------------------- text boxes */
  function editText(id, fresh) {
    const m = byId(id); if (!m) return;
    const el = pageEl(m.page); if (!el) return;
    $$(".mk-edit").forEach((x) => x.remove());
    const r = rectOf(m), ta = document.createElement("textarea");
    ta.className = "mk-edit";
    ta.value = m.text || "";
    ta.dir = "auto";
    ta.setAttribute("aria-label", t("Text box"));
    Object.assign(ta.style, { left: r[0] * S.zoom + "px", top: r[1] * S.zoom + "px", width: Math.max(60, (r[2] - r[0]) * S.zoom) + "px",
      height: Math.max(24, (r[3] - r[1]) * S.zoom) + "px", fontSize: (+m.size || 12) * S.zoom + "px", color: m.color, background: m.fill || "rgba(255,255,255,.92)" });
    el.appendChild(ta);
    ta.focus(); ta.select();
    let done = false;
    const finish = (keep) => {
      if (done) return; done = true;
      const v = ta.value.replace(/\s+$/, "");
      ta.remove();
      const cur = byId(id); if (!cur) return;
      if (!keep) { if (fresh && !cur.text) { MK.hist.undo.pop(); MK.list = MK.list.filter((x) => x.id !== id); MK.select(null); synced(new Set([cur.page])); MK.emit({ t: "del", id }); } return; }
      if (!v) { if (fresh) { MK.hist.undo.pop(); MK.list = MK.list.filter((x) => x.id !== id); MK.emit({ t: "del", id }); MK.select(null); synced(new Set([cur.page])); } else MK.remove(id); return; }
      // the box grows to show all the text
      const lines = v.split("\n").length, need = lines * (+cur.size || 12) * 1.25 + 6;
      const snap = MK.begin();
      cur.text = v; cur.modified = now();
      const rr = rectOf(cur);
      if (rr[3] - rr[1] < need) cur.pts = [[rr[0], rr[1]], [rr[2], Math.round((rr[1] + need) * 100) / 100]];
      if (fresh) { MK.hist.undo.pop(); MK.hist.undo.push({ kind: "mk", diff: [{ id, b: null, a: clone(cur) }] }); MK.commit(snap, { noUndo: true }); }
      else MK.commit(snap);
    };
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); finish(!!ta.value.trim() || !fresh); }
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); finish(true); }
    });
    ta.addEventListener("blur", () => finish(true));
  }
  MK.editText = editText;

  /* ---------------------------------------------------------------- the markup bar */
  const I = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const TOOLS_LIST = [
    ["select", "Select, move and resize (V)", I('<path d="M5 3l13 8-6 1.5L9 19z"/>'), "v"],
    ["pen", "Pen (P)", I('<path d="M3 19c3-1 4-4 6-7s4-7 7-8c2 1 2 3 1 5-3 5-9 6-12 10"/>'), "p"],
    ["line", "Line (L)", I('<path d="M4 20 20 4"/>'), "l"],
    ["arrow", "Arrow (A)", I('<path d="M4 20 20 4M10 4h10v10"/>'), "a"],
    ["rect", "Rectangle (R)", I('<rect x="4" y="6" width="16" height="12" rx="1"/>'), "r"],
    ["ellipse", "Ellipse (O)", I('<ellipse cx="12" cy="12" rx="8" ry="6"/>'), "o"],
    ["cloud", "Cloud: drag a box, or click point by point (C)", I('<path d="M7 17a3 3 0 0 1-1-5.8A3.5 3.5 0 0 1 12 8a3.5 3.5 0 0 1 6 2.2A3 3 0 0 1 17 17z"/>'), "c"],
    ["text", "Text box (T)", I('<path d="M5 6V4h14v2M12 4v16M9 20h6"/>'), "t"],
    ["note", "Note: click where the comment belongs (N)", I('<path d="M5 4h14v12H9l-4 4z"/>'), "n"],
  ];
  const MEASURE_LIST = [
    ["length", "Length: drag from one end to the other (D)", I('<path d="M3 17 17 3l4 4L7 21z"/><path d="m7 13 2 2M10 10l2 2M13 7l2 2"/>'), "d"],
    ["perimeter", "Perimeter: click each point, double-click to finish", I('<path d="M4 18 9 7l6 8 5-10"/><circle cx="4" cy="18" r="1.5"/><circle cx="20" cy="5" r="1.5"/>'), ""],
    ["area", "Area: click each corner, double-click to finish (G)", I('<path d="M5 5h10l4 6-4 8H5z"/><path d="M9 10h3M9 13h5" stroke-width="1.4"/>'), "g"],
    ["room", "Room area: click inside a room (M)", I('<path d="M3 4h18v16H3zM12 4v7M12 15v5M3 12h5"/><circle cx="16.5" cy="9" r="1.2" fill="currentColor"/>'), "m"],
  ];
  function bar() {
    let b = document.getElementById("markBar");
    if (b) return b;
    const tb = (k, title, icon) => `<button class="mb-tool" data-mk="${k}" title="${esc(t(title))}" aria-label="${esc(t(title))}">${icon}</button>`;
    b = document.createElement("div");
    b.id = "markBar"; b.className = "mark-bar"; b.hidden = true;
    b.setAttribute("role", "toolbar"); b.setAttribute("aria-label", t("Mark up"));
    b.innerHTML = `<span class="mb-group">${TOOLS_LIST.map(([k, ti, ic]) => tb(k, ti, ic)).join("")}</span>
      <span class="mb-group">${MEASURE_LIST.map(([k, ti, ic]) => tb(k, ti, ic)).join("")}
        <button class="mb-scale" title="${esc(t("Scale of this page: set it from the drawing's ratio or from a known length"))}"></button></span>
      <span class="mb-group mb-style">
        <span class="mb-colors">${COLORS.map((c) => `<button class="mb-color" data-c="${c}" title="${esc(t("Colour"))}" aria-label="${esc(t("Colour"))} ${c}"></button>`).join("")}</span>
        <select class="mb-width" title="${esc(t("Line width"))}" aria-label="${esc(t("Line width"))}">${[0.5, 1, 1.5, 2, 3, 5, 8].map((w) => `<option value="${w}">${w} pt</option>`).join("")}</select>
        <select class="mb-size" title="${esc(t("Text size"))}" aria-label="${esc(t("Text size"))}">${[8, 9, 10, 11, 12, 14, 16, 18, 24, 32].map((w) => `<option value="${w}">${w}</option>`).join("")}</select>
        <label class="mb-fill" title="${esc(t("Fill the shape with a light colour"))}"><input type="checkbox"> ${esc(t("Fill"))}</label>
        <select class="mb-opacity" title="${esc(t("Opacity"))}" aria-label="${esc(t("Opacity"))}">${[1, 0.75, 0.5, 0.3].map((o) => `<option value="${o}">${Math.round(o * 100)}%</option>`).join("")}</select>
        <button class="mb-del" title="${esc(t("Delete the selected markup (Delete)"))}" aria-label="${esc(t("Delete the selected markup (Delete)"))}" disabled>${I('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>')}</button>
      </span>
      <span class="mb-group mb-end"><button class="mb-comments">${I('<path d="M4 5h16v10H8l-4 4z"/>')}<span>${esc(t("Comments"))}</span></button>
        <button class="primary mb-done">${esc(t("Done"))}</button></span>`;
    document.body.appendChild(b);
    b.querySelectorAll(".mb-tool").forEach((x) => (x.onclick = () => MK.setTool(x.dataset.mk)));
    b.querySelector(".mb-done").onclick = () => setTool("edit");
    b.querySelector(".mb-comments").onclick = () => window.COMMENTS && COMMENTS.toggle();
    b.querySelector(".mb-scale").onclick = () => window.MEASURE && MEASURE.scaleDialog();
    b.querySelector(".mb-del").onclick = () => MK.sel && MK.remove(MK.sel);
    const restyle = (k, v) => {
      MK.style[k] = v; saveStyle();
      const m = MK.sel && byId(MK.sel);
      if (!m || MK.locked(m)) return syncBar();
      const snap = MK.begin();
      if (k === "color") { m.color = v; if (m.fill) m.fill = tint(v, m.type === "area" ? 0.7 : m.type === "text" ? 0.85 : 0.75); }
      if (k === "width" && m.type !== "text" && m.type !== "note") m.width = v;
      if (k === "size" && m.type === "text") m.size = v;
      if (k === "fill" && m.type !== "note" && !/line|arrow|length|perimeter|ink/.test(m.type)) m.fill = v ? tint(m.color, m.type === "text" ? 0.85 : 0.75) : null;
      if (k === "opacity") m.opacity = v;
      m.modified = now();
      MK.commit(snap); drawSel(); syncBar();
    };
    b.querySelectorAll(".mb-color").forEach((x) => { x.style.setProperty("--c", x.dataset.c); x.onclick = () => restyle("color", x.dataset.c); });   // no style attribute: the CSP forbids them
    b.querySelector(".mb-width").onchange = (e) => restyle("width", +e.target.value);
    b.querySelector(".mb-size").onchange = (e) => restyle("size", +e.target.value);
    b.querySelector(".mb-opacity").onchange = (e) => restyle("opacity", +e.target.value);
    b.querySelector(".mb-fill input").onchange = (e) => restyle("fill", e.target.checked);
    return b;
  }
  function syncBar() {
    const b = document.getElementById("markBar");
    if (!b) return;
    b.querySelectorAll(".mb-tool").forEach((x) => { const on = x.dataset.mk === MK.tool; x.classList.toggle("on", on); x.setAttribute("aria-pressed", on ? "true" : "false"); });
    const m = MK.sel && byId(MK.sel), st = m ? { color: m.color, width: m.width || MK.style.width, size: m.size || MK.style.size, fill: !!m.fill, opacity: m.opacity != null ? m.opacity : 1 } : MK.style;
    b.querySelectorAll(".mb-color").forEach((x) => x.classList.toggle("on", String(st.color).toLowerCase() === x.dataset.c));
    const pick = (sel, v) => { const s = b.querySelector(sel), o = [...s.options].find((x) => +x.value === +v); if (o) s.value = o.value; };
    pick(".mb-width", st.width); pick(".mb-size", st.size); pick(".mb-opacity", st.opacity);
    b.querySelector(".mb-fill input").checked = !!st.fill;
    b.querySelector(".mb-del").disabled = !m || MK.locked(m);
    const sc = S.doc ? MK.pageScale(S.current || 0) : MK.PAPER;
    b.querySelector(".mb-scale").textContent = t("Scale") + ": " + (sc.paper ? t("not set") : sc.label || "—");
    b.querySelector(".mb-scale").classList.toggle("unset", !!sc.paper);
  }
  MK.syncBar = syncBar;
  /** The bar floats over the middle of the pages (not under the side panels). */
  function placeBar() {
    const b = document.getElementById("markBar"), v = document.getElementById("viewer");
    if (!b || b.hidden || !v) return;
    const r = v.getBoundingClientRect();
    b.style.left = Math.round(r.left + r.width / 2) + "px";
    b.style.maxWidth = Math.max(280, r.width - 16) + "px";
  }
  MK.placeBar = placeBar;
  window.addEventListener("resize", placeBar);
  if (window.ResizeObserver) document.addEventListener("DOMContentLoaded", () => { const v = document.getElementById("viewer"); if (v) new ResizeObserver(placeBar).observe(v); });
  MK.setTool = (k) => {
    if (draft) endDraft(false);
    MK.tool = k;
    if (k !== "select") MK.select(null);
    document.body.dataset.mk = k;
    syncBar();
    if ((k !== "select") && !MK.author()) MK.askAuthor();
    if (["length", "area", "perimeter", "room"].includes(k) && S.doc && MK.pageScale(S.current || 0).paper && !MK._scaleHint) {
      MK._scaleHint = true;
      toast(t("No scale set for this page: values are the paper size. Click “Scale” to set the drawing's scale."), false, 6000);
    }
    if (k === "room") toast(t("Click inside a room: its outline and area are found from the walls around"), false, 5000);
  };
  MK.open = () => { if (!S.doc) return; setTool("markup"); };
  document.addEventListener("DOMContentLoaded", () => {
    document.body.addEventListener("toolchange", () => {
      const on = S.tool === "markup";
      bar().hidden = !on;
      placeBar();
      if (!on) { endDraft(false); $$(".mk-edit").forEach((x) => x.blur()); }
      drawSel(); syncBar();
    });
  });

  /* ---------------------------------------------------------------- keyboard (while marking up) */
  document.addEventListener("keydown", (e) => {
    if (S.tool !== "markup" || !S.doc) return;
    const typing = e.target.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
    if (typing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (draft) {
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); return endDraft(true); }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return endDraft(false); }
      if (e.key === "Backspace") { e.preventDefault(); e.stopPropagation(); draft.pts.pop(); if (!draft.pts.length) endDraft(false); return; }
    }
    if ((e.key === "Delete" || e.key === "Backspace") && MK.sel) { e.preventDefault(); e.stopPropagation(); return MK.remove(MK.sel); }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (MK.sel) return MK.select(null); if (MK.tool !== "select") return MK.setTool("select"); return setTool("edit"); }
    if (MK.sel && /^Arrow/.test(e.key)) {
      e.preventDefault(); e.stopPropagation();
      const d = e.shiftKey ? 10 : 1;
      return MK.nudge(e.key === "ArrowLeft" ? -d : e.key === "ArrowRight" ? d : 0, e.key === "ArrowUp" ? -d : e.key === "ArrowDown" ? d : 0);
    }
    if (mod || e.altKey) return;
    const k = keyOf(e), all = TOOLS_LIST.concat(MEASURE_LIST).find((x) => x[3] && x[3] === k);
    if (all) { e.preventDefault(); e.stopPropagation(); MK.setTool(all[0]); }
  }, true);
})();
