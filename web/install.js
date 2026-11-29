/* Quicktou.ch - the editor as an app on the computer (uses the globals of app.js and tools.js).
 *  Chrome and Edge can install it: its own window, an icon on the desktop, the Dock or the Start menu, and it
 *  can then be chosen as the app that opens PDFs (and Word / LibreOffice files) on a double-click. The file
 *  arrives here (launchQueue) with its handle, so Save writes into it. It is still this same web page: the
 *  files are opened on this computer and never uploaded. */
(function () {
  "use strict";
  const t = (s) => (window.I18N ? I18N.t(s) : s);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const IN = (window.INSTALL = { prompt: null, installed: false });
  const standalone = () => matchMedia("(display-mode: standalone)").matches || matchMedia("(display-mode: window-controls-overlay)").matches || navigator.standalone === true;
  IN.standalone = standalone;
  const os = () => { const u = navigator.userAgent; return /Windows/.test(u) ? "win" : /CrOS/.test(u) ? "cros" : /Mac/.test(u) && navigator.maxTouchPoints < 2 ? "mac" : /Android/.test(u) ? "android" : /iPhone|iPad|Mac/.test(u) ? "ios" : "linux"; };

  /* ---------------------------------------------------------------- a file double-clicked on the computer */
  if ("launchQueue" in window && window.launchQueue && typeof launchQueue.setConsumer === "function") {
    launchQueue.setConsumer(async (params) => {
      const h = params && params.files && params.files[0];
      if (!h) return;
      try {
        const f = await h.getFile();
        f.__handle = h;                                   // Save writes into this file (files.js)
        if (typeof engineReady !== "undefined" && engineReady) await engineReady.catch(() => {});
        openFile(f);
        window.PDFE_STATS && PDFE_STATS.event("tool_used", { tool: "launch" });
      } catch (e) { toast(e.message, true); }
    });
  }

  /* ---------------------------------------------------------------- installing */
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); IN.prompt = e; show(); });
  window.addEventListener("appinstalled", () => { IN.installed = true; IN.prompt = null; show(); ls("pdfe.installed", "1"); });
  const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } };

  IN.install = async () => {
    if (!IN.prompt) return IN.help();
    const p = IN.prompt; IN.prompt = null;
    try { await p.prompt(); const r = await p.userChoice; if (r && r.outcome === "accepted") { IN.installed = true; setTimeout(() => IN.help(true), 600); } } catch (e) {}
    show();
  };
  /** How to make it the app that opens PDFs, on this computer's system. */
  IN.help = async (afterInstall) => {
    const o = os();
    const can = !!IN.prompt || standalone() || IN.installed;
    const steps = {
      win: [t("Right-click a PDF in File Explorer, then Open with › Choose another app."), t("Pick Quicktou.ch, tick “Always use this app”, then OK.")],
      mac: [t("In the Finder, select a PDF and press ⌘I (Get Info)."), t("Under “Open with”, pick Quicktou.ch, then click “Change All…”.")],
      cros: [t("In the Files app, right-click a PDF, then Open with › Change default."), t("Pick Quicktou.ch.")],
      linux: [t("Right-click a PDF in your file manager, then Properties › Open With."), t("Pick Quicktou.ch and set it as the default.")],
      android: [t("Open a PDF from the Files app and pick Quicktou.ch when the phone asks which app to use.")],
      ios: [t("On an iPhone or iPad, PDFs open with Apple's apps: share a PDF to Safari, or open it here.")],
    }[o];
    const body = `${afterInstall ? `<p class="okbox">${esc(t("Quicktou.ch is installed: it has its own window and icon."))}</p>` : ""}
      <p class="small">${esc(t("Installed, the editor opens in its own window and can open your PDFs when you double-click them. It is the same editor: your files stay on this computer."))}</p>
      ${standalone() || IN.installed ? "" : `<h3 class="small">1. ${esc(t("Install it"))}</h3><p class="small">${esc(IN.prompt ? t("Click “Install the app” below.")
        : /Edg\//.test(navigator.userAgent) ? t("In Edge: menu ⋯ › Apps › Install Quicktou.ch.")
        : /Chrome\//.test(navigator.userAgent) ? t("In Chrome: menu ⋮ › Cast, save and share › Install page as app (or the install icon in the address bar).")
        : /Safari\//.test(navigator.userAgent) && o === "mac" ? t("In Safari: File › Add to Dock. (Safari's apps cannot open PDFs by double-click: use Chrome or Edge for that.)")
        : t("Your browser cannot install it as an app: use Chrome or Edge on a computer."))}</p>`}
      <h3 class="small">${standalone() || IN.installed ? "" : "2. "}${esc(t("Make it the app for PDFs"))}</h3><ol class="small">${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>
      ${can ? "" : ""}`;
    const v = await TOOLS.ask("installDlg", t("Use Quicktou.ch as your PDF app"), body, IN.prompt ? t("Install the app") : t("OK"));
    if (v && IN.prompt) IN.install();
  };

  /* ---------------------------------------------------------------- where it is offered */
  function show() {
    let b = document.getElementById("btnInstall");
    const slot = document.querySelector("#empty .from-images");
    if (!b && slot) {
      b = document.createElement("button");
      b.id = "btnInstall"; b.className = "link";
      b.onclick = () => (IN.prompt ? IN.install() : IN.help());
      slot.append(" · ", b);
    }
    if (b) {
      b.textContent = standalone() || IN.installed ? t("Open PDFs with a double-click") : t("Install as an app");
      b.hidden = false;
    }
  }
  IN.show = show;
  const later = () => { if (!document.querySelector("#empty .from-images")) return setTimeout(later, 250); show(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", later); else later();
  if (standalone()) document.documentElement.classList.add("pwa");
})();
