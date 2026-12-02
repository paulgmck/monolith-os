/* monolithOS – Adaptives Netz: Einstellung + Vorschau, welche Punkte vor dem Druck gemessen werden. */
"use strict";

const MESH_MODE_LABEL = { adaptive: "Adaptiv", full: "Ganzes Bett", saved: "Gespeichertes Netz", off: "Aus" };
const PREVIEW_BYTES = 512 * 1024;   // Objektdefinitionen stehen am Dateianfang

class MeshPlan {
  constructor() {
    this.root = document.querySelector('[data-widget="mesh-plan"]');
    this.geom = null;          // { bed, meshMin, meshMax, count }
    this.objCache = new Map(); // Datei -> Objekte
    this.objects = [];
    this.source = "";
    this.dirty = false;        // Formular wurde verändert, noch nicht gespeichert
    if (!this.root) return;
    this.q("#mesh-mode-save").addEventListener("click", () => this.save());
    this.root.querySelectorAll("input[name=mesh-mode]").forEach((r) => r.addEventListener("change", () => { this.dirty = true; this.draw(); }));
    this.q("#mesh-margin").addEventListener("input", () => { this.dirty = true; this.draw(); });
    this.q("#plan-source").addEventListener("change", (e) => this.pick(e.target.value));
    let lastW = window.innerWidth;
    window.addEventListener("resize", () => { if (window.innerWidth !== lastW) { lastW = window.innerWidth; this.draw(); } });
    window.addEventListener("monolith-layout", () => this.draw());
  }

  q(sel) { return this.root.querySelector(sel); }

  vars() { return ((App.state.save_variables || {}).variables) || {}; }
  savedMode() { return String(this.vars().mesh_mode || "adaptive").toLowerCase(); }
  savedMargin() { const m = this.vars().mesh_margin; return m != null ? +m : 5; }
  formMode() { const r = this.root.querySelector("input[name=mesh-mode]:checked"); return r ? r.value : this.savedMode(); }
  formMargin() { const v = parseFloat(this.q("#mesh-margin").value); return isFinite(v) ? Math.min(50, Math.max(0, v)) : this.savedMargin(); }

  /** Beim Öffnen der Kalibrierung: Geometrie und Dateiliste holen. */
  async refresh() {
    if (!this.root || !App.api) return;
    try {
      const r = await App.api.call("printer.objects.query", { objects: { configfile: ["settings"] } });
      const s = (((r || {}).status || {}).configfile || {}).settings || {};
      const bm = s.bed_mesh;
      if (bm) {
        const pair = (v, d) => (Array.isArray(v) ? v.map(Number) : String(v || d).split(",").map(Number));
        const cnt = pair(bm.probe_count, "3,3");
        this.geom = {
          bed: [+((s.stepper_x || {}).position_max || 235), +((s.stepper_y || {}).position_max || 235)],
          meshMin: pair(bm.mesh_min), meshMax: pair(bm.mesh_max),
          count: [cnt[0], cnt.length > 1 ? cnt[1] : cnt[0]],
        };
      } else this.geom = null;
    } catch (e) { this.geom = null; }
    await this.loadFiles();
    this.renderStatus();
  }

  async loadFiles() {
    const sel = this.q("#plan-source");
    let files = [];
    try {
      const r = await App.api.call("server.files.list", { root: "gcodes" });
      files = (Array.isArray(r) ? r : []).filter((f) => /\.gcode$/i.test(f.path)).sort((a, b) => b.modified - a.modified).slice(0, 30);
    } catch (e) { files = []; }
    const opts = ['<option value="">Laufender Druck</option>'].concat(files.map((f) => `<option value="${escapeHtml(f.path)}">${escapeHtml(f.path)}</option>`));
    sel.innerHTML = opts.join("");
    const keep = this.source && files.some((f) => f.path === this.source) ? this.source : (files[0] ? files[0].path : "");
    sel.value = keep;
    await this.pick(keep);
  }

  async pick(path) {
    this.source = path;
    if (!path) { this.draw(); return; }
    if (!this.objCache.has(path)) {
      try {
        const res = await App.authFetch("/server/files/gcodes/" + path.split("/").map(encodeURIComponent).join("/"),
                                        { headers: { Range: "bytes=0-" + (PREVIEW_BYTES - 1) } });
        if (!res.ok) throw new Error(String(res.status));
        let text = await res.text();
        if (text.length > PREVIEW_BYTES) text = text.slice(0, PREVIEW_BYTES);   // Server ohne Range-Support
        this.objCache.set(path, parseObjects(text));
      } catch (e) { this.objCache.set(path, null); }
    }
    this.draw();
  }

  currentObjects() {
    if (this.source) return this.objCache.get(this.source);
    const eo = App.state.exclude_object || {};
    return (eo.objects || []).map((o) => ({ name: o.name, polygon: o.polygon || [] }));
  }

  /** Bei jedem Statusupdate: Formular aus den gespeicherten Werten, solange nichts verändert wurde. */
  renderStatus() {
    if (!this.root) return;
    const mode = this.savedMode();
    this.q("#plan-mode-pill").textContent = MESH_MODE_LABEL[mode] || mode;
    if (!this.dirty) {
      this.root.querySelectorAll("input[name=mesh-mode]").forEach((r) => (r.checked = r.value === mode));
      if (document.activeElement !== this.q("#mesh-margin")) this.q("#mesh-margin").value = this.savedMargin();
    }
    if (!this.source) this.draw();
  }

  draw() {
    if (!this.root || this.root.closest(".tab[hidden]")) return;
    const map = this.q("#plan-map"), sum = this.q("#plan-summary");
    if (!this.geom) {
      map.innerHTML = "";
      sum.textContent = "Kein [bed_mesh] in der Druckerkonfiguration – ohne Sensor kein Netz.";
      return;
    }
    const mode = this.formMode(), margin = this.formMargin();
    const objs = this.currentObjects();
    const objects = objs || [];
    const g = this.geom;
    let plan = adaptivePlan({ meshMin: g.meshMin, meshMax: g.meshMax, count: g.count, objects: mode === "adaptive" ? objects : [], margin });
    renderBedPlan(map, { bed: g.bed, plan, objects });

    const full = g.count[0] * g.count[1];
    const n = plan.counts[0] * plan.counts[1];
    let text;
    if (objs === null) text = "Datei konnte nicht gelesen werden.";
    else if (mode === "off") text = "Kein Netz: Es wird ohne Ausgleich gedruckt.";
    else if (mode === "saved") text = "Keine Messung: Das gespeicherte Profil „default“ wird geladen (fehlt es, wird das ganze Bett gemessen).";
    else if (mode === "full") text = `Ganzes Bett: ${full} Messpunkte (${g.count[0]} × ${g.count[1]}).`;
    else if (!objects.length) text = this.source
      ? "Diese Datei enthält keine Objektdaten – der Drucker misst das ganze Bett. Im Slicer „Objekte ausschließen“ bzw. „Objekte beschriften“ aktivieren."
      : "Gerade läuft kein Druck mit Objektdaten. Wähle eine Datei für die Vorschau.";
    else {
      const saved = full - n;
      text = `${objects.length} ${objects.length === 1 ? "Objekt" : "Objekte"}: ${n} statt ${full} Messpunkte (${plan.counts[0]} × ${plan.counts[1]})` +
        (saved > 0 ? `, ${Math.round((saved / full) * 100)} % weniger.` : ".");
    }
    sum.textContent = text;
  }

  async save() {
    const mode = this.formMode(), margin = this.formMargin();
    try {
      await App.api.gcode(`MONOLITH_SET_MESH MODE=${mode} MARGIN=${margin}`);
      this.dirty = false;
      toast(`Bettvermessung gespeichert: ${MESH_MODE_LABEL[mode]}${mode === "adaptive" ? `, Rand ${margin} mm` : ""}`);
    } catch (e) { toast(e.message, true); }
  }
}

window.MeshPlan = MeshPlan;
