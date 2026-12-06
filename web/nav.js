/* monolithOS – Navigation: Reiter, Seitenmenü und dessen Statuszeilen */
"use strict";
// =================================================================== Bedienelemente
const TAB_TITLE = { printers: "Alle Drucker", overview: "Übersicht", files: "Dateien", history: "Verlauf", stats: "Statistik", spools: "Spulen",
                    calib: "Kalibrierung", settings: "Einstellungen" };
/* Seiten mit Menü links: je Punkt genau ein Widget */
const SIDENAV = {
  calib: { numbered: true, groups: [{ items: [
    ["zoffset", "Z-Offset"], ["first-layer", "Erste Schicht"], ["mesh", "Bettnetz"],
    ["mesh-plan", "Netz vor dem Druck"], ["pa", "Pressure Advance"], ["shaper", "Input Shaper"]] }] },
  settings: { groups: [
    { title: "Drucker", items: [["startseq", "Startablauf"], ["maint", "Wartung"], ["config", "Konfiguration"], ["device", "Gerätedaten"], ["cams", "Kamera"], ["setup", "Einrichtungsassistent"], ["printers", "Weitere Drucker"]] },
    { title: "Benutzer & Zugang", items: [["users", "Benutzer"], ["slicer", "Slicer-Verbindung"], ["notify", "Benachrichtigungen"]] },
    { title: "System", items: [["updates", "Updates"], ["backups", "Sicherungen"], ["services", "Dienste"], ["firmware", "Firmware"], ["diag", "Diagnose"]] },
  ] },
};
const lastSub = { calib: "zoffset", settings: "startseq" };
const subItems = (main) => SIDENAV[main].groups.flatMap((g) => g.items);

/** "monolithOS v0.9.0" – installierter Stand laut Moonraker (z. B. v0.9.0-3 nach weiteren
 *  Änderungen), sonst die Nummer aus der App */
function versionText() {
  const v = App.installedVersion || (App.version ? "v" + App.version : "");
  return "monolithOS " + v;
}
async function loadInstalledVersion() {
  try {
    const r = await App.api.call("machine.update.status", { refresh: false });
    setInstalledVersion(((r.version_info || {})["monolith-os"] || {}).version);
  } catch (e) { /* ohne Update-Manager: Nummer aus der App */ }
}
function setInstalledVersion(v) {
  if (!v || v === "?") return;
  App.installedVersion = v;
  const el = document.querySelector("#sn-version");
  if (el) el.textContent = versionText();
}

function showTab(name) {
  // Unterseiten: calib-mesh, settings-updates, … (Widget-Namen können selbst "-" enthalten)
  const cut = name.indexOf("-");
  let main = cut > 0 ? name.slice(0, cut) : name;
  let sub = cut > 0 ? name.slice(cut + 1) : "";
  if (main === "settings" && ["printer", "access", "system"].includes(sub)) sub = "";   // alte Adressen
  if (SIDENAV[main]) {
    if (!subItems(main).some(([id]) => id === sub)) sub = lastSub[main];
    lastSub[main] = sub;
    name = main + "-" + sub;
  }
  const btn = document.querySelector(`.tabs button[data-tab="${main}"]`);
  if (!btn || btn.hidden) { main = "overview"; name = "overview"; sub = ""; }
  $("#page-title").textContent = TAB_TITLE[main] || "";
  $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === main));
  $$(".tab").forEach((t) => (t.hidden = t.id !== "tab-" + main));
  if (main === "overview" && window.layout) requestAnimationFrame(() => layout.fitAll());
  $("#layout-edit").hidden = !!SIDENAV[main] || main === "printers";
  renderSidenav(main, sub);
  if (main === "printers" && window.printers) printers.onTabShown();
  if (main === "history") loadHistory();
  if (main === "stats") loadStats();
  if (main === "overview") { printQueue.load(); maintenance.load(); }
  if (main === "spools") loadSpools();
  if (main === "calib") {
    if (["mesh", "pa", "shaper"].includes(sub)) calib.refresh().then(() => { admin._meshKey = null; admin.renderMesh(); });
    if (sub === "mesh-plan") meshPlan.refresh();
  }
  if (main === "settings" && App.can("admin")) {
    if (sub === "config") admin.loadFiles();
    if (sub === "startseq") printCtl.loadStart();
    if (sub === "users") loadUsers();
    if (sub === "notify") { loadNotifications(); topMenus.refresh(); topMenus.rulesKey = ""; topMenus.renderRules(); }
    if (sub === "slicer") admin.loadSlicer();
    if (sub === "updates") admin.refreshUpdates(false);
    if (sub === "backups") admin.loadBackups();
    if (sub === "services") admin.loadServices();
    if (sub === "firmware") firmware.load();
    if (sub === "printers") printers.loadSettings();
    if (sub === "maint") maintenance.load();
  }
  updateCameraStream();
  if (chart) chart.render();
  window.dispatchEvent(new Event("monolith-layout"));
  try { history.replaceState(null, "", "#" + name); } catch (e) { /* egal */ }
}

/** Menü links zeichnen und nur das gewählte Widget zeigen */
function renderSidenav(main, sub) {
  const nav = $("#sidenav");
  const cfg = SIDENAV[main];
  document.querySelector("main").classList.toggle("has-sidenav", !!cfg);
  nav.hidden = !cfg;
  if (!cfg) return;
  const tab = $("#tab-" + main);
  tab.querySelectorAll(":scope > .widget").forEach((w) => w.classList.toggle("sub-hidden", (w.dataset.sub || w.dataset.widget) !== sub));
  const st = sidenavStatus(main);
  let n = 0;
  nav.innerHTML = cfg.groups.map((g) => `
    <div class="sn-group">
      ${g.title ? `<p class="sn-title">${escapeHtml(g.title)}</p>` : ""}
      ${g.items.filter(([id]) => { const w = tab.querySelector(`[data-widget="${id}"]`); return w && (!w.dataset.need || App.can(w.dataset.need)); })
        .map(([id, label]) => {
          n++;
          const s = st[id] || {};
          const mark = cfg.numbered ? `<span class="sn-num ${s.state || ""}">${s.state === "ok" ? "✓" : n}</span>` : "";
          const badge = !cfg.numbered && s.text ? `<span class="sn-badge ${s.state || ""}">${escapeHtml(s.text)}</span>` : "";
          return `<a href="#${main}-${id}" data-sub="${id}" class="${id === sub ? "active" : ""}" ${id === sub ? 'aria-current="page"' : ""}>
            ${mark}<span class="sn-label">${escapeHtml(label)}${cfg.numbered && s.text ? `<small class="${s.state || ""}">${escapeHtml(s.text)}</small>` : ""}</span>${badge}</a>`;
        }).join("")}
    </div>`).join("") + (main === "settings" ? `<p class="sn-foot muted small" id="sn-version">${escapeHtml(versionText())}</p>` : "");
  nav.querySelectorAll("[data-sub]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); showTab(main + "-" + a.dataset.sub); }));
  // "Weiter mit" unter dem Kalibrier-Schritt
  let next = tab.querySelector(":scope > .sub-next");
  if (main === "calib") {
    const items = subItems("calib"), i = items.findIndex(([id]) => id === sub);
    if (!next) { next = document.createElement("div"); next.className = "sub-next"; tab.appendChild(next); }
    const nx = items[i + 1];
    next.hidden = !nx;
    if (nx) {
      next.innerHTML = `<span>Weiter mit: <b>${escapeHtml(nx[1])}</b></span><a class="btn btn-small" href="#calib-${nx[0]}">Öffnen</a>`;
      next.querySelector("a").onclick = (e) => { e.preventDefault(); showTab("calib-" + nx[0]); };
    }
  }
  sidenavKey = main + sub + JSON.stringify(st);
}
let sidenavKey = "";

/** Kurzer Stand je Punkt (Kalibrierung) bzw. Hinweise (Einstellungen) */
function sidenavStatus(main) {
  const s = App.state, out = {};
  const v = (s.save_variables || {}).variables || {};
  if (main === "calib") {
    const cfgS = (printCtl && printCtl.cfg) || {};
    const probe = cfgS.bltouch || cfgS.probe;
    if (probe && probe.z_offset != null) out.zoffset = { text: `${String(+(+probe.z_offset).toFixed(3)).replace(".", ",")} mm`, state: "ok" };
    out["first-layer"] = { text: "Testdruck & Feinjustage" };
    const bm = s.bed_mesh || {};
    const pts = (bm.probed_matrix || []).flat();
    if (pts.length > 1) {
      const range = Math.max(...pts) - Math.min(...pts);
      out.mesh = { text: `${range < 0.15 ? "Sehr eben" : range < 0.3 ? "Eben" : "Uneben"} · ${range.toFixed(3).replace(".", ",")} mm`, state: range < 0.3 ? "ok" : "warn" };
    } else out.mesh = { text: "noch nicht gemessen" };
    const mode = { adaptive: "Adaptiv", full: "Ganzes Bett", saved: "Gespeichertes Netz", off: "Aus" }[String(v.mesh_mode || "adaptive")] || "Adaptiv";
    out["mesh-plan"] = { text: mode + (String(v.mesh_mode || "adaptive") === "adaptive" ? `, Rand ${v.mesh_margin != null ? v.mesh_margin : 5} mm` : "") };
    const mat = (printCtl && printCtl.currentMaterial()) || "pla";
    out.pa = v["pa_" + mat] != null ? { text: `${mat.toUpperCase()} ${String(v["pa_" + mat]).replace(".", ",")}`, state: "ok" } : { text: `${mat.toUpperCase()} nicht kalibriert` };
    const is = cfgS.input_shaper || {};
    const mode2 = (s.monolith || {}).accel_mode;
    out.shaper = is.shaper_type_x ? { text: `X ${is.shaper_type_x} · Y ${is.shaper_type_y || "–"}`, state: "ok" }
      : mode2 === "none" || !mode2 ? { text: "Sensor fehlt", state: "warn" } : { text: "nicht kalibriert" };
  } else {
    const upd = (admin && admin.updateCount) || 0;
    if (upd) out.updates = { text: `${upd} neu`, state: "warn" };
    const svc = admin && admin.svcState;
    if (svc && Object.keys(svc).length) {
      const bad = Object.values(svc).filter((x) => x.active_state !== "active").length;
      out.services = bad ? { text: `${bad} gestoppt`, state: "warn" } : { text: "alle laufen", state: "ok" };
    }
    const due = window.maintenance && maintenance.loaded ? maintenance.due().length : 0;
    if (due) out.maint = { text: `${due} fällig`, state: "warn" };
  }
  return out;
}
