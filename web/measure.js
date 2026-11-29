/* Quicktou.ch - measuring on drawings (uses MARKS from markup.js and the globals of app.js and tools.js).
 *  The scale of each page: from the drawing's ratio (1:50, 1:100, 1/4" = 1'...), or from a line drawn over a
 *  known length. Room areas: a click inside a room asks the engine for the closed outline around it (walls,
 *  with door openings closed), which becomes an Area markup that can be adjusted like any other. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const MM = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };
  const PT_MM = 25.4 / 72;
  const RATIOS = [1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 200, 250, 500, 1000, 2000, 5000];
  // architectural (paper inches per foot) and engineering (feet per paper inch)
  const IMPERIAL = [["1/16\" = 1'", 1 / 16], ["3/32\" = 1'", 3 / 32], ["1/8\" = 1'", 1 / 8], ["3/16\" = 1'", 3 / 16], ["1/4\" = 1'", 1 / 4], ["3/8\" = 1'", 3 / 8],
    ["1/2\" = 1'", 1 / 2], ["3/4\" = 1'", 3 / 4], ["1\" = 1'", 1], ["1 1/2\" = 1'", 1.5], ["3\" = 1'", 3],
    ["1\" = 10'", 1 / 10], ["1\" = 20'", 1 / 20], ["1\" = 30'", 1 / 30], ["1\" = 40'", 1 / 40], ["1\" = 50'", 1 / 50], ["1\" = 60'", 1 / 60], ["1\" = 100'", 1 / 100]];
  const ME = (window.MEASURE = {});
  const MK = () => window.MARKS;

  /** Units per point for a ratio drawing (1:100 in metres: 1 pt on paper = 0.3528 mm x 100 = 0.0353 m). */
  const ratioScale = (ratio, unit) => ({ f: PT_MM * ratio / MM[unit], unit, label: `1:${ratio}` });
  const imperialScale = (label, inPerFt) => ({ f: 1 / 72 / inPerFt, unit: "ft", label });
  function setScale(sc, every) {
    const mk = MK(), snap = mk.begin(), page = S.current || 0;
    const v = sc ? { ...sc, user: true } : null;
    if (every) { mk.scales = {}; if (v) S.doc.pages.forEach((_, i) => (mk.scales[i] = { ...v })); }
    else if (v) mk.scales[page] = v; else delete mk.scales[page];
    // measurements made on these pages follow the new scale (an imported one with its own scale keeps it)
    for (const m of mk.list) if (mk.isMeasure(m) && m.scale && m.scale.user && (every || m.page === page)) delete m.scale;
    mk.commit(snap);
    mk.syncBar();
    toast(v ? t("Scale set: {s}").replace("{s}", v.label) + (every ? " · " + t("every page") : "") : t("Scale removed: values are the paper size"));
  }
  ME.setScale = setScale;

  ME.scaleDialog = async () => {
    if (!S.doc) return;
    const mk = MK(), cur = mk.pageScale(S.current || 0);
    const metric = !/ft|in/.test(cur.unit);
    const body = `<p class="small muted">${esc(t("Measurements on this page use its scale. Pick the ratio printed on the drawing, or draw a line over a length you know."))}</p>
      <label class="opt"><input type="radio" name="mode" value="ratio" ${metric ? "checked" : ""}> <span>${esc(t("Metric ratio"))}</span></label>
      <div class="row-fields"><select name="ratio" aria-label="${esc(t("Ratio"))}">${RATIOS.map((r) => `<option value="${r}" ${cur.label === "1:" + r || (!cur.label && r === 100) ? "selected" : ""}>1:${r}</option>`).join("")}</select>
        <select name="unit" aria-label="${esc(t("Unit"))}">${["m", "cm", "mm"].map((u) => `<option ${cur.unit === u ? "selected" : ""}>${u}</option>`).join("")}</select></div>
      <label class="opt"><input type="radio" name="mode" value="imperial" ${!metric ? "checked" : ""}> <span>${esc(t("Imperial (feet)"))}</span></label>
      <div class="row-fields"><select name="imp" aria-label="${esc(t("Imperial (feet)"))}">${IMPERIAL.map(([l]) => `<option ${cur.label === l || (!cur.label && l === "1/4\" = 1'") ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>
      <label class="opt"><input type="radio" name="mode" value="known"> <span>${esc(t("From a known length: draw a line over it"))}</span></label>
      <label class="opt"><input type="radio" name="mode" value="none"> <span>${esc(t("No scale (paper size)"))}</span></label>
      <label class="check"><input type="checkbox" name="every" ${S.doc.pages.length > 1 ? "" : "disabled"}> <span>${esc(t("Use it on every page"))}</span></label>`;
    const v = await TOOLS.ask("scaleDlg", t("Scale"), body, t("Set the scale"));
    if (!v) return;
    if (v.mode === "ratio") setScale(ratioScale(+v.ratio, v.unit), v.every);
    else if (v.mode === "imperial") { const it = IMPERIAL.find(([l]) => l === v.imp); if (it) setScale(imperialScale(it[0], it[1]), v.every); }
    else if (v.mode === "none") setScale(null, v.every);
    else { ME._every = !!v.every; mk.setTool("calibrate"); toast(t("Drag along a dimension whose real length you know"), false, 6000); }
  };

  /** The line drawn over a known length: ask how long it really is. */
  ME.calibrated = async (page, a, b) => {
    const mk = MK(), L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    mk.setTool("select");
    if (L < 2) return;
    const cur = mk.pageScale(page);
    const v = await TOOLS.ask("calDlg", t("How long is this line?"), `<p class="small muted">${esc(t("The real length of the line you drew, as the drawing gives it."))}</p>
      <div class="row-fields"><input name="len" type="text" inputmode="decimal" autocomplete="off" aria-label="${esc(t("Length"))}" value="">
      <select name="unit" aria-label="${esc(t("Unit"))}">${Object.keys(MM).map((u) => `<option ${(cur.paper ? "m" : cur.unit) === u ? "selected" : ""}>${u}</option>`).join("")}</select></div>`,
      t("Set the scale"), (x) => (parseFloat(String(x.len).replace(",", ".")) > 0 ? null : t("Type a length greater than 0")));
    if (!v) return;
    const real = parseFloat(String(v.len).replace(",", "."));
    S.current = page;
    setScale({ f: real / L, unit: v.unit, label: `${(+real.toPrecision(6)).toLocaleString()} ${v.unit} / ${Math.round(L)} pt` }, ME._every);
    ME._every = false;
  };

  /** A click inside a room: the area markup of its outline. */
  ME.room = async (page, p) => {
    const mk = MK(), sc = mk.pageScale(page);
    // door openings are closed first: about 1 m (3 ft) once the scale is known, else a few sizes are tried
    const toPt = (mm) => mm / (sc.f * MM[sc.unit]);
    const tries = sc.paper ? [0, 10, 20, 36] : [toPt(1000), toPt(1600), toPt(2400)].filter((g) => g > 0 && g < 400);
    let res = null;
    document.body.classList.add("busy");
    try {
      for (const g of tries) {
        res = await call("roomAt", page, p[0], p[1], g);
        if (res && !res.open) break;
      }
    } catch (e) { return toast(e.message, true); }
    finally { document.body.classList.remove("busy"); }
    if (!res || res.open) return toast(t("No closed room around this point: draw its outline with the Area tool"), true, 6000);
    const m = mk.newMarkup("area", page, res.pts, { room: true });
    mk.add(m, false);
    toast(t("Room area: {v}").replace("{v}", mk.valueOf(m)));
  };
})();
