/* monolithOS – Komfort beim Drucken:
 *   Materialprofile · Objekte überspringen · Pause/Filamentwechsel · Z-Offset live · Erste-Schicht-Test
 */
"use strict";

const MAT_FIELDS = [
  { key: "extruder", label: "Düse", unit: "°C", min: 150, max: 300, step: 5 },
  { key: "bed", label: "Bett", unit: "°C", min: 0, max: 120, step: 5 },
  { key: "fan", label: "Lüfter max.", unit: "%", min: 0, max: 100, step: 5 },
  { key: "retract", label: "Rückzug", unit: "mm", min: 0, max: 10, step: 0.1 },
  { key: "retract_speed", label: "Rückzug", unit: "mm/s", min: 5, max: 100, step: 5 },
];
const PAUSE_TEXT = {
  runout: ["Filament leer", "Neues Filament einlegen: erst entladen, dann laden, dann fortsetzen."],
  filament_change: ["Filamentwechsel", "Der Slicer hat einen Farbwechsel angefordert. Entladen, neue Farbe laden, fortsetzen."],
  user: ["Pausiert", "Der Druckkopf ist geparkt. Beim Fortsetzen heizt der Drucker bei Bedarf wieder auf."],
};
const fmtNum = (v, d = 2) => String(+(+v).toFixed(d)).replace(".", ",");
const sgn = (v) => (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v).toFixed(3).replace(".", ",");

/** Feinstellung des Z-Offsets (Babystep). Mehrfach verwendbar. */
class Babystep {
  constructor(el, ctl) {
    this.el = el; this.ctl = ctl;
    el.classList.add("babystep");
    el.innerHTML = `
      <div class="babystep-now"><span class="label">Z-Offset</span><b class="mono" data-zoff>±0,000 mm</b></div>
      <div class="babystep-keys" role="group" aria-label="Düse näher oder weiter weg">
        <button class="btn" data-z="-0.05" title="Düse 0,05 mm näher ans Bett">−0,05</button>
        <button class="btn" data-z="-0.01" title="Düse 0,01 mm näher ans Bett">−0,01</button>
        <button class="btn" data-z="0.01" title="Düse 0,01 mm weiter weg">+0,01</button>
        <button class="btn" data-z="0.05" title="Düse 0,05 mm weiter weg">+0,05</button>
      </div>
      <div class="babystep-foot">
        <span class="muted small" data-zhint>− näher ans Bett · + weiter weg</span>
        <button class="btn btn-small" data-zreset>Zurücksetzen</button>
        <button class="btn btn-small btn-primary" data-zsave>Dauerhaft speichern</button>
      </div>`;
    el.querySelectorAll("[data-z]").forEach((b) => (b.onclick = () => this.ctl.adjustZ(+b.dataset.z)));
    el.querySelector("[data-zreset]").onclick = () => this.ctl.send("SET_GCODE_OFFSET Z=0 MOVE=1");
    el.querySelector("[data-zsave]").onclick = () => this.ctl.saveZ();
  }

  render(z, printing) {
    this.el.querySelector("[data-zoff]").textContent = sgn(z) + " mm";
    const changed = Math.abs(z) > 0.0005;
    this.el.querySelector("[data-zreset]").hidden = !changed;
    const save = this.el.querySelector("[data-zsave]");
    save.hidden = !changed;
    save.disabled = printing;
    save.title = printing ? "Speichern geht nach dem Druck (Klipper startet dafür neu)" : "";
    this.el.querySelector("[data-zhint]").textContent = changed
      ? (printing ? "Gilt jetzt. Nach dem Druck dauerhaft speichern." : "Noch nicht gespeichert – geht beim Neustart verloren.")
      : "− näher ans Bett · + weiter weg";
  }
}

class PrintControls {
  constructor() {
    this.cfg = {};
    this.baby = [...document.querySelectorAll("[data-babystep]")].map((el) => new Babystep(el, this));
    this.matKey = null;
    this.objKey = null;
    this.dirtyRows = new Set();
    this.bind();
  }

  send(script) { return App.api.gcode(script).catch((e) => App.toast(e.message, true)); }
  q(sel) { return document.querySelector(sel); }
  printing() { const st = (App.state.print_stats || {}).state; return st === "printing" || st === "paused"; }

  // ================================================================ Materialprofile
  defaults() { return ((App.state["gcode_macro _MONOLITH_MATERIALS"] || {}).defaults) || {}; }
  vars() { return ((App.state.save_variables || {}).variables) || {}; }
  materials() { return Object.keys(this.defaults()); }
  profile(mat) {
    const d = this.defaults()[mat] || {}, v = this.vars(), p = {};
    for (const f of MAT_FIELDS) p[f.key] = v[`mat_${mat}_${f.key}`] != null ? +v[`mat_${mat}_${f.key}`] : d[f.key];
    p.pa = v["pa_" + mat];
    return p;
  }
  currentMaterial() { return ((App.state["gcode_macro _MONOLITH_STATE"] || {}).material) || this.vars().loaded_material || "pla"; }

  renderMaterials() {
    const box = this.q("#materials");
    if (!box) return;
    const mats = this.materials();
    const key = JSON.stringify([this.defaults(), Object.entries(this.vars()).filter(([k]) => /^(mat_|pa_)/.test(k)), this.currentMaterial(), App.can("bediener")]);
    if (key === this.matKey) return;
    if (box.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    this.matKey = key;
    if (!mats.length) { box.innerHTML = '<p class="muted">Materialprofile kommen mit monolith_macros.cfg – nach dem Update Klipper neu starten.</p>'; return; }
    const edit = App.can("bediener");
    const cur = this.currentMaterial();
    box.innerHTML = `<table class="mat-table">
      <thead><tr><th>Material</th>${MAT_FIELDS.map((f) => `<th>${f.label} <span class="muted">${f.unit}</span></th>`).join("")}<th>PA</th><th></th></tr></thead>
      <tbody>${mats.map((m) => {
        const p = this.profile(m), d = this.defaults()[m];
        const custom = MAT_FIELDS.some((f) => +p[f.key] !== +d[f.key]);
        return `<tr data-mat="${m}">
          <th scope="row"><b>${m.toUpperCase()}</b>${m === cur ? ' <span class="pill pill-ok">aktiv</span>' : ""}${custom ? ' <span class="pill">angepasst</span>' : ""}</th>
          ${MAT_FIELDS.map((f) => `<td><input type="number" data-k="${f.key}" min="${f.min}" max="${f.max}" step="${f.step}" value="${p[f.key]}"
            aria-label="${m.toUpperCase()} ${f.label} in ${f.unit}" ${edit ? "" : "disabled"}></td>`).join("")}
          <td class="mono">${p.pa != null ? fmtNum(p.pa, 4) : '<span class="muted" title="Unter Kalibrierung → Pressure Advance ermitteln">–</span>'}</td>
          <td class="mat-actions">${edit ? `<button class="btn btn-small btn-primary" data-mat-save disabled>Speichern</button>
            <button class="btn btn-small" data-mat-reset ${custom ? "" : "hidden"}>Werkseinstellung</button>` : ""}</td>
        </tr>`;
      }).join("")}</tbody></table>`;
    box.querySelectorAll("tr[data-mat]").forEach((tr) => {
      const m = tr.dataset.mat;
      tr.querySelectorAll("input").forEach((i) => (i.oninput = () => { tr.querySelector("[data-mat-save]").disabled = false; }));
      const save = tr.querySelector("[data-mat-save]");
      if (save) save.onclick = () => this.saveMaterial(m, Object.fromEntries([...tr.querySelectorAll("input")].map((i) => [i.dataset.k, i.value])));
      const reset = tr.querySelector("[data-mat-reset]");
      if (reset) reset.onclick = () => this.saveMaterial(m, this.defaults()[m], true);
    });
    this.renderMaterialSelects();
  }

  async saveMaterial(mat, values, reset) {
    const parts = [];
    for (const f of MAT_FIELDS) {
      const v = parseFloat(String(values[f.key]).replace(",", "."));
      if (!isFinite(v) || v < f.min || v > f.max) { App.toast(`${f.label}: ${f.min}–${f.max} ${f.unit}`, true); return; }
      parts.push(`${f.key.toUpperCase()}=${v}`);
    }
    try {
      await App.api.gcode(`MONOLITH_SET_MATERIAL MATERIAL=${mat} ${parts.join(" ")}`);
      this.matKey = null;
      App.toast(reset ? `${mat.toUpperCase()}: Werkseinstellung wiederhergestellt` : `Materialprofil ${mat.toUpperCase()} gespeichert`);
    } catch (e) { App.toast(e.message, true); }
  }

  /** Auswahlfelder (Laden/Entladen, Pause) und Temperatur-Schnellwahl aus den Profilen. */
  renderMaterialSelects() {
    const mats = this.materials();
    if (!mats.length) return;
    const cur = this.vars().loaded_material || this.currentMaterial();
    document.querySelectorAll("[data-mat-select]").forEach((sel) => {
      const keep = sel.value || cur;
      sel.innerHTML = mats.map((m) => `<option value="${m}">${m.toUpperCase()} · ${this.profile(m).extruder} °C</option>`).join("");
      sel.value = mats.includes(keep) ? keep : mats[0];
    });
    const pre = this.q("#temp-presets");
    if (pre) {
      pre.innerHTML = mats.map((m) => { const p = this.profile(m); return `<button class="btn" data-mat-preset="${m}">${m.toUpperCase()} ${p.extruder}/${p.bed}</button>`; }).join("") +
        '<button class="btn" data-mat-preset="off">Aus</button>';
      pre.querySelectorAll("[data-mat-preset]").forEach((b) => (b.onclick = () => {
        const p = b.dataset.matPreset === "off" ? { extruder: 0, bed: 0 } : this.profile(b.dataset.matPreset);
        this.send(`SET_HEATER_TEMPERATURE HEATER=extruder TARGET=${p.extruder}\nSET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${p.bed}`);
      }));
    }
  }

  filament(action, sel) {
    const mat = (this.q(sel) || {}).value;
    const cmd = action === "load" ? "LOAD_FILAMENT" : "UNLOAD_FILAMENT";
    App.toast(`${action === "load" ? "Laden" : "Entladen"}: Düse heizt auf ${mat ? this.profile(mat).extruder + " °C" : ""} …`);
    return this.send(`${cmd}${mat ? " MATERIAL=" + mat.toUpperCase() : ""}`);
  }

  // ================================================================ Objekte überspringen
  renderObjects() {
    const card = this.q('[data-widget="objects"]');
    if (!card) return;
    const eo = App.state.exclude_object || {};
    const objects = eo.objects || [];
    const excluded = new Set(eo.excluded_objects || []);
    const active = this.printing();
    const map = this.q("#objects-map");
    if (!(active && objects.length)) {
      // Kachel bleibt sichtbar – mit Erklärung statt leerer Fläche
      const key = active ? "noobj" : "idle";
      if (this.objKey === key) return;
      this.objKey = key;
      map.innerHTML = "";
      this.q("#objects-count").textContent = "–";
      this.q("#objects-list").innerHTML = `<li class="obj-empty muted small">${active
        ? "Diese Datei enthält keine Objektdaten. Im Slicer „Objekte beschriften“ einschalten (PrusaSlicer: Druckeinstellungen → Ausgabeoptionen → Objekte beschriften)."
        : "Misslingt beim Drucken ein Teil, lässt es sich hier überspringen – der Rest druckt weiter."}</li>`;
      card.classList.add("is-empty");
      return;
    }
    card.classList.remove("is-empty");
    if (App.scrolling && map.childElementCount) return;
    const key = JSON.stringify([objects.map((o) => o.name), [...excluded], eo.current_object, map.clientWidth, map.clientHeight, App.can("bediener")]);
    if (key === this.objKey) return;
    this.objKey = key;
    const th = App.state.toolhead || {};
    const m = App.state.monolith || {};
    const bed = (th.axis_maximum && [th.axis_maximum[0], th.axis_maximum[1]]) || m.bed_size || [235, 235];
    const avail = map.clientWidth || 300, pad = 6;
    // Übersicht auf einer Bildschirmhöhe: Karte so hoch, wie Platz ist
    const availH = card.closest(".fit") ? Math.max(80, map.clientHeight - 2 * pad) : 260;
    const scale = Math.min((avail - 2 * pad) / bed[0], availH / bed[1]);
    const W = bed[0] * scale + 2 * pad, H = bed[1] * scale + 2 * pad;
    const X = (x) => pad + x * scale, Y = (y) => pad + (bed[1] - y) * scale;
    const edit = App.can("bediener");
    const left = objects.filter((o) => !excluded.has(o.name)).length;
    const parts = [`<rect class="plan-bed" x="${pad}" y="${pad}" width="${bed[0] * scale}" height="${bed[1] * scale}" rx="6"/>`];
    for (const o of objects) {
      if (!o.polygon || !o.polygon.length) continue;
      const cls = excluded.has(o.name) ? "obj-excluded" : o.name === eo.current_object ? "obj-current" : "obj";
      parts.push(`<polygon class="${cls}${edit && !excluded.has(o.name) ? " obj-click" : ""}" data-obj="${escapeHtml(o.name)}"
        points="${o.polygon.map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}"><title>${escapeHtml(o.name)}</title></polygon>`);
    }
    map.innerHTML = `<svg class="plan-svg" viewBox="0 0 ${W} ${H}" style="width:${W}px;height:${H}px" role="img"
      aria-label="Druckbett mit ${objects.length} Objekten, ${excluded.size} übersprungen">${parts.join("")}</svg>`;
    const list = this.q("#objects-list");
    list.innerHTML = objects.map((o) => {
      const ex = excluded.has(o.name), cur = o.name === eo.current_object;
      return `<li class="${ex ? "is-excluded" : ""}">
        <span class="obj-dot ${ex ? "obj-excluded" : cur ? "obj-current" : "obj"}"></span>
        <span class="obj-name">${escapeHtml(o.name)}</span>
        ${ex ? '<span class="muted small">übersprungen</span>' : cur ? '<span class="pill">wird gedruckt</span>' : ""}
        ${edit && !ex ? `<button class="btn btn-small" data-obj="${escapeHtml(o.name)}">Überspringen</button>` : ""}</li>`;
    }).join("");
    this.q("#objects-count").textContent = `${left} von ${objects.length}`;
    card.querySelectorAll("[data-obj]").forEach((el) => {
      if (el.tagName === "polygon" && !el.classList.contains("obj-click")) return;
      el.onclick = () => this.excludeObject(el.dataset.obj, left);
    });
  }

  excludeObject(name, left) {
    if (left <= 1) {
      if (!confirm(`„${name}“ ist das letzte Objekt. Überspringen beendet den Druck praktisch – lieber „Abbrechen“ verwenden?\n\nTrotzdem überspringen?`)) return;
    } else if (!confirm(`„${name}“ ab sofort nicht mehr drucken?\n\nDas lässt sich nicht rückgängig machen.`)) return;
    const n = /\s/.test(name) ? `"${name}"` : name;
    this.send(`EXCLUDE_OBJECT NAME=${n}`).then(() => App.toast(`„${name}“ wird übersprungen`));
  }

  // ================================================================ Pause & Filament-Sensor
  /** Sensor nur, wenn Klipper ihn wirklich meldet (sonst liefert Moonraker ein leeres Objekt). */
  sensor() {
    const s = App.state["filament_switch_sensor filament"];
    return s && typeof s.filament_detected === "boolean" ? s : null;
  }

  renderPause() {
    const ps = App.state.print_stats || {};
    const st = App.state["gcode_macro _MONOLITH_STATE"] || {};
    const panel = this.q("#pause-panel");
    const paused = ps.state === "paused";
    panel.hidden = !paused;
    if (paused) {
      const [title, text] = PAUSE_TEXT[st.pause_reason] || PAUSE_TEXT.user;
      this.q("#pause-title").textContent = title;
      this.q("#pause-text").textContent = text;
      panel.classList.toggle("is-alert", st.pause_reason === "runout");
    }
    const sensor = this.sensor();
    const fs = this.q("#fil-sensor");
    fs.hidden = !sensor;
    if (sensor) {
      const on = sensor.enabled !== false;
      fs.innerHTML = `<span class="label">Filament-Sensor</span>
        <span class="pill ${!on ? "" : sensor.filament_detected ? "pill-ok" : "pill-warn"}">${!on ? "aus" : sensor.filament_detected ? "Filament erkannt" : "kein Filament"}</span>
        ${App.can("bediener") ? `<button class="btn btn-small" data-sensor-toggle>${on ? "Ausschalten" : "Einschalten"}</button>` : ""}`;
      const t = fs.querySelector("[data-sensor-toggle]");
      if (t) t.onclick = () => this.send(`SET_FILAMENT_SENSOR SENSOR=filament ENABLE=${on ? 0 : 1}`);
    }
  }

  /** Vor dem Druck: Filament da? Reicht die Spule? Passt das Material? */
  async confirmPrint(filename) {
    const warn = [];
    const sensor = this.sensor();
    if (sensor && sensor.enabled !== false && !sensor.filament_detected) warn.push("Der Filament-Sensor meldet: kein Filament eingelegt.");
    try {
      const [meta, st] = await Promise.all([
        App.api.call("server.files.metadata", { filename }).catch(() => ({})),
        App.api.call("server.spoolman.status").catch(() => null),
      ]);
      if (st && st.spoolman_connected && st.spool_id != null) {
        const r = await App.api.call("server.spoolman.proxy", { request_method: "GET", path: `/v1/spool/${st.spool_id}`, use_v2_response: true });
        const sp = (r && r.response) || {};
        const need = +meta.filament_weight_total || 0;
        if (need && sp.remaining_weight != null && sp.remaining_weight < need) {
          warn.push(`Auf der aktiven Spule sind noch ca. ${Math.round(sp.remaining_weight)} g – der Druck braucht ${Math.round(need)} g.`);
        }
        const want = String(meta.filament_type || "").split(";")[0].trim().toUpperCase();
        const have = String((sp.filament || {}).material || "").trim().toUpperCase();
        if (want && have && want !== have) warn.push(`Die Datei ist für ${want} geschnitten, auf der aktiven Spule ist ${have}.`);
      }
    } catch (e) { /* Prüfung ist eine Hilfe, kein Muss */ }
    return !warn.length || confirm(warn.join("\n\n") + "\n\nTrotzdem drucken?");
  }

  // ================================================================ Z-Offset
  zOffset() { return +(((App.state.gcode_move || {}).homing_origin || [0, 0, 0])[2] || 0); }

  adjustZ(delta) {
    const next = this.zOffset() + delta;
    if (Math.abs(next) > 2) { App.toast("Mehr als 2 mm Korrektur – bitte Z-Offset neu kalibrieren.", true); return; }
    this.send(`SET_GCODE_OFFSET Z_ADJUST=${delta} MOVE=1`);
  }

  hasProbe() { return Object.keys(this.cfg).some((k) => k === "probe" || k === "bltouch" || k.startsWith("probe_eddy_current") || k === "smart_effector"); }

  async saveZ() {
    if (this.printing()) return;
    const z = this.zOffset();
    const how = this.hasProbe() ? "Z_OFFSET_APPLY_PROBE" : "Z_OFFSET_APPLY_ENDSTOP";
    if (!confirm(`Korrektur ${sgn(z)} mm dauerhaft in printer.cfg übernehmen?\n\nKlipper startet dafür kurz neu.`)) return;
    try {
      await App.api.gcode(how);
      await App.api.gcode("SAVE_CONFIG");
      App.toast("Z-Offset gespeichert – Klipper startet neu");
    } catch (e) { App.toast(e.message, true); }
  }

  // ================================================================ Erste Schicht
  async refresh() {
    try {
      const r = await App.api.call("printer.objects.query", { objects: { configfile: ["settings"] } });
      this.cfg = (((r || {}).status || {}).configfile || {}).settings || {};
    } catch (e) { /* bleibt leer */ }
  }

  firstLayerArea() {
    const pair = (v) => (Array.isArray(v) ? v.map(Number) : String(v || "").split(",").map(Number));
    const bm = this.cfg.bed_mesh;
    if (bm && bm.mesh_min && bm.mesh_max) return { min: pair(bm.mesh_min), max: pair(bm.mesh_max) };
    const th = App.state.toolhead || {};
    const mx = th.axis_maximum || [235, 235];
    return { min: [30, 30], max: [mx[0] - 30, mx[1] - 30] };
  }

  async printFirstLayer() {
    if (this.printing()) { App.toast("Es läuft bereits ein Druck.", true); return; }
    const mat = this.q("#fl-material").value || "pla";
    const p = this.profile(mat);
    const area = this.firstLayerArea();
    const gcode = FirstLayer.generateFirstLayerGcode({ material: mat.toUpperCase(), nozzle: p.extruder, bed: p.bed, min: area.min, max: area.max });
    const name = "monolith_erste_schicht.gcode";
    try {
      await App.api.upload(new File([gcode], name, { type: "text/plain" }));
      await App.api.call("printer.print.start", { filename: name });
      App.toast("Testdruck startet – Z-Offset während der Schicht anpassen");
    } catch (e) { App.toast(e.message, true); }
  }

  renderFirstLayer() {
    const btn = this.q("#fl-print");
    if (!btn) return;
    const ps = App.state.print_stats || {};
    const mine = /monolith_erste_schicht/.test(ps.filename || "") && this.printing();
    btn.disabled = this.printing();
    this.q("#fl-status").textContent = mine
      ? "Testdruck läuft – jetzt die Fläche beobachten und mit den Tasten nachstellen."
      : ps.state === "complete" && /monolith_erste_schicht/.test(ps.filename || "")
        ? "Testdruck fertig. Passt die Fläche, Korrektur dauerhaft speichern."
        : "";
  }

  // ================================================================ Geschwindigkeit & Fluss
  bindFactors() {
    const F = { speed: { cmd: "M220", min: 10, max: 300 }, flow: { cmd: "M221", min: 50, max: 150 } };
    document.querySelectorAll("[data-factor]").forEach((box) => {
      const kind = box.dataset.factor, f = F[kind];
      const range = box.querySelector("input[type=range]"), num = box.querySelector("input[type=number]");
      const apply = (v) => {
        v = Math.round(Math.min(f.max, Math.max(f.min, +v)));
        if (!isFinite(v)) return;
        range.value = num.value = v;
        this.factorEdit[kind] = Date.now();
        this.send(`${f.cmd} S${v}`);
      };
      range.oninput = () => { num.value = range.value; this.factorEdit[kind] = Date.now(); };
      range.onchange = () => apply(range.value);
      num.onchange = () => apply(num.value);
      box.querySelectorAll("[data-fstep]").forEach((b) => (b.onclick = () => apply(+num.value + +b.dataset.fstep)));
    });
  }

  renderFactors() {
    const gm = App.state.gcode_move || {};
    const vals = { speed: gm.speed_factor, flow: gm.extrude_factor };
    for (const [kind, v] of Object.entries(vals)) {
      const box = document.querySelector(`[data-factor="${kind}"]`);
      if (!box || v == null) continue;
      if (Date.now() - (this.factorEdit[kind] || 0) < 1500) continue;     // gerade bedient
      if (box.contains(document.activeElement)) continue;
      const pct = Math.round(v * 100);
      box.querySelector("input[type=range]").value = pct;
      box.querySelector("input[type=number]").value = pct;
      box.classList.toggle("is-changed", pct !== 100);
    }
  }

  // ================================================================ Position anfahren
  gotoPosition() {
    const th = App.state.toolhead || {};
    const homed = th.homed_axes || "";
    const min = th.axis_minimum || [0, 0, 0], max = th.axis_maximum || [999, 999, 999];
    const parts = [], missing = [];
    ["x", "y", "z"].forEach((ax, i) => {
      const raw = this.q(`#goto-${ax}`).value.replace(",", ".");
      if (raw === "") return;
      const v = +raw;
      if (!isFinite(v)) return;
      if (!homed.includes(ax)) { missing.push(ax.toUpperCase()); return; }
      if (v < min[i] || v > max[i]) { parts.push(null); App.toast(`${ax.toUpperCase()} muss zwischen ${min[i]} und ${max[i]} mm liegen`, true); return; }
      parts.push(`${ax.toUpperCase()}${v}`);
    });
    if (missing.length) { App.toast(`${missing.join(", ")} ist nicht referenziert – erst „⌂ Alle“`, true); return; }
    if (!parts.length || parts.includes(null)) return;
    if (this.printing()) { App.toast("Während eines Drucks nicht möglich", true); return; }
    const z = parts.some((p) => p.startsWith("Z"));
    this.send(`SAVE_GCODE_STATE NAME=_goto\nG90\nG1 ${parts.join(" ")} F${z ? 1200 : 6000}\nRESTORE_GCODE_STATE NAME=_goto`);
    ["x", "y", "z"].forEach((ax) => (this.q(`#goto-${ax}`).value = ""));
  }

  renderGoto() {
    const gp = (App.state.gcode_move || {}).gcode_position || (App.state.toolhead || {}).position;
    if (!gp) return;
    ["x", "y", "z"].forEach((ax, i) => {
      const el = this.q(`#goto-cur-${ax}`);
      if (el) el.textContent = `[${(+gp[i]).toFixed(ax === "z" ? 3 : 2).replace(".", ",")}]`;
    });
  }

  // ================================================================ Extruder
  bindExtruder() {
    if (!this.q("#ext-extrude")) return;
    const seg = (segSel, inpSel, key) => {
      document.querySelectorAll(`${segSel} [data-${key}]`).forEach((b) => (b.onclick = () => {
        this.q(inpSel).value = b.dataset[key];
        document.querySelectorAll(`${segSel} button`).forEach((x) => x.classList.toggle("active", x === b));
        this.renderFlow();
      }));
      this.q(inpSel).oninput = () => {
        document.querySelectorAll(`${segSel} button`).forEach((x) => x.classList.toggle("active", x.dataset[key] === this.q(inpSel).value));
        this.renderFlow();
      };
    };
    seg("#ext-len-seg", "#ext-len", "len");
    seg("#ext-speed-seg", "#ext-speed", "speed");
    this.q("#ext-extrude").onclick = () => this.extrude(1);
    this.q("#ext-retract").onclick = () => this.extrude(-1);
    this.q("#ext-pa-set").onclick = () => this.setExtruderValue("ADVANCE", "#ext-pa", 0, 2);
    this.q("#ext-st-set").onclick = () => this.setExtruderValue("SMOOTH_TIME", "#ext-st", 0, 0.2);
    this.q("#ext-pa").onkeydown = (e) => { if (e.key === "Enter") this.q("#ext-pa-set").click(); };
    this.q("#ext-st").onkeydown = (e) => { if (e.key === "Enter") this.q("#ext-st-set").click(); };
    this.q("#ext-pa-save").onclick = () => {
      const v = parseFloat(this.q("#ext-pa").value);
      const mat = this.currentMaterial();
      if (!isFinite(v) || v < 0 || v > 2) { App.toast("Pressure Advance: 0 bis 2", true); return; }
      this.send(`MONOLITH_SET_PA MATERIAL=${mat.toUpperCase()} VALUE=${v}`).then(() => App.toast(`PA ${v} für ${mat.toUpperCase()} gespeichert`));
    };
    this.renderFlow();
  }

  extrude(dir) {
    const len = parseFloat(this.q("#ext-len").value), speed = parseFloat(this.q("#ext-speed").value);
    // Klipper lehnt längere reine Extruder-Bewegungen ab (max_extrude_only_distance, Standard 50 mm)
    const maxLen = Math.min(200, parseFloat((this.cfg.extruder || {}).max_extrude_only_distance) || 50);
    if (!(len > 0 && len <= maxLen)) { App.toast(`Länge: 0,1 bis ${String(maxLen).replace(".", ",")} mm`, true); return; }
    if (!(speed > 0 && speed <= 30)) { App.toast("Geschwindigkeit: 0,5 bis 30 mm/s", true); return; }
    if (this.printing()) { App.toast("Während eines Drucks nicht möglich", true); return; }
    const ex = App.state.extruder || {};
    if (ex.can_extrude === false) { App.toast("Düse zu kalt – erst aufheizen (mind. 170 °C)", true); return; }
    this.send(`SAVE_GCODE_STATE NAME=_ext\nM83\nG1 E${dir * len} F${Math.round(speed * 60)}\nRESTORE_GCODE_STATE NAME=_ext`);
  }

  setExtruderValue(param, sel, min, max) {
    const v = parseFloat(String(this.q(sel).value).replace(",", "."));
    if (!isFinite(v) || v < min || v > max) { App.toast(`Wert zwischen ${min} und ${max}`, true); return; }
    this.extEdit = Date.now();
    this.send(`SET_PRESSURE_ADVANCE ${param}=${v}`);
  }

  renderFlow() {
    const speed = parseFloat(this.q("#ext-speed").value) || 0;
    const area = Math.PI * (1.75 / 2) ** 2;
    this.q("#ext-flow").textContent = `≈ ${fmtNum(speed * area, 1)} mm³/s Filament`;
  }

  renderExtruder() {
    if (!this.q("#ext-extrude")) return;
    const ex = App.state.extruder || {};
    const cold = ex.can_extrude === false;
    this.q("#ext-cold").hidden = !cold;
    const busy = this.printing();
    this.q("#ext-extrude").disabled = this.q("#ext-retract").disabled = cold || busy;
    this.q("#ext-extrude").title = this.q("#ext-retract").title = cold ? "Düse zu kalt – erst aufheizen (mind. 170 °C)" : busy ? "Während eines Drucks gesperrt" : "";
    const recent = Date.now() - (this.extEdit || 0) < 1500;
    for (const [sel, v, d] of [["#ext-pa", ex.pressure_advance, 4], ["#ext-st", ex.smooth_time, 3]]) {
      const el = this.q(sel);
      if (v == null || recent || document.activeElement === el) continue;
      el.value = (+v).toFixed(d).replace(/0+$/, "").replace(/\.$/, ".0");
    }
    const mat = this.currentMaterial().toUpperCase();
    this.q("#ext-pa-save").textContent = `Als PA für ${mat} speichern`;
    const saved = this.vars()["pa_" + this.currentMaterial()];
    this.q("#ext-pa-hint").textContent = saved != null
      ? `Gespeichert für ${mat}: ${fmtNum(saved, 4)} – Änderungen gelten bis zum nächsten Druckstart.`
      : `Gilt bis zum nächsten Druckstart. Für ${mat} ist noch kein PA gespeichert.`;
  }

  // ================================================================ Z-Offset kalibrieren (PROBE_CALIBRATE)
  probeName() { return ["bltouch", "probe"].find((k) => this.cfg[k]) || Object.keys(this.cfg).find((k) => k.startsWith("probe_eddy_current")); }

  bindZCal() {
    if (!this.q("#zc-start")) return;
    this.q("#zc-start").onclick = () => this.startZCal();
    document.querySelectorAll("[data-tz]").forEach((b) => (b.onclick = () => this.send(`TESTZ Z=${b.dataset.tz}`)));
    this.q("#zc-accept").onclick = () => this.send("ACCEPT").then(() => App.toast("Übernommen – jetzt speichern"));
    this.q("#zc-abort").onclick = () => this.send("ABORT");
    this.q("#zc-save").onclick = () => {
      if (this.printing()) { App.toast("Erst nach dem Druck speichern", true); return; }
      if (!confirm("Neuen Z-Offset in printer.cfg speichern? Klipper startet dafür kurz neu.")) return;
      this.send("SAVE_CONFIG").then(() => App.toast("Gespeichert – Klipper startet neu"));
    };
  }

  startZCal() {
    if (this.printing()) { App.toast("Während eines Drucks nicht möglich", true); return; }
    if (!this.probeName()) { App.toast("Kein Sensor (BLTouch/CR Touch) in der Konfiguration", true); return; }
    const lines = ["SET_GCODE_OFFSET Z=0", "BED_MESH_CLEAR"];
    if (this.q("#zc-heat").checked) {
      const bed = this.profile(this.currentMaterial()).bed || 60;
      lines.push(`M140 S${bed}`, "M104 S150", "G28", `M190 S${bed}`, "M109 S150");
    } else lines.push("G28");
    lines.push("PROBE_CALIBRATE");
    App.toast(this.q("#zc-heat").checked ? "Heizt auf und referenziert – das dauert ein paar Minuten …" : "Referenziert und misst …");
    this.send(lines.join("\n"));
  }

  renderZCal() {
    if (!this.q("#zc-start")) return;
    const mp = App.state.manual_probe || {};
    const active = !!mp.is_active;
    const pending = !!(App.state.configfile || {}).save_config_pending;
    this.q("#zc-idle").hidden = active;
    this.q("#zc-active").hidden = !active;
    this.q("#zc-pending").hidden = active || !pending;
    if (active) this.q("#zc-z").textContent = mp.z_position != null ? (+mp.z_position).toFixed(3).replace(".", ",") + " mm" : "–";
    this.q("#zc-start").disabled = this.printing();
    const name = this.probeName();
    const zo = name && this.cfg[name] ? this.cfg[name].z_offset : null;
    this.q("#zc-current").textContent = zo != null ? `aktuell ${fmtNum(zo, 3)} mm` : "kein Sensor";
  }

  // ================================================================ Startablauf
  startCfg() {
    const d = ((App.state["gcode_macro _MONOLITH_START_DEFAULTS"] || {}).cfg) || {};
    const v = this.vars(), c = {};
    for (const k of ["soak", "wipe", "wipe_x0", "wipe_x1", "wipe_y", "wipe_z", "wipe_count", "purge", "purge_len", "purge_e",
                     "end_park", "end_lift", "end_front"]) {
      c[k] = v["start_" + k] != null ? v["start_" + k] : d[k];
    }
    return c;
  }

  async loadStart() {
    if (!this.q("#ss-form")) return;
    this.ssDirty = false;
    this.fillStart();
    let text = "";
    try {
      const res = await App.authFetch(`/server/files/config/monolith_user.cfg?t=${Date.now()}`);
      if (res.ok) text = await res.text();
    } catch (e) { /* keine Datei */ }
    const part = (name) => {
      const m = new RegExp(`\\[gcode_macro ${name}\\]\\s*\\ngcode:\\n([\\s\\S]*?)(?=\\n\\[|$)`).exec(text);
      return m ? m[1].split("\n").map((l) => l.replace(/^    /, "")).join("\n").trim() : "";
    };
    this.userStart = part("_MONOLITH_USER_START");
    this.userEnd = part("_MONOLITH_USER_END");
    this.q("#ss-user-start").value = this.userStart;
    this.q("#ss-user-end").value = this.userEnd;
  }

  fillStart() {
    const c = this.startCfg();
    if (c.purge == null) return;
    this.q("#ss-soak").value = +c.soak;
    this.q("#ss-wipe").checked = +c.wipe === 1;
    this.q("#ss-wipe-x0").value = +c.wipe_x0; this.q("#ss-wipe-x1").value = +c.wipe_x1;
    this.q("#ss-wipe-y").value = +c.wipe_y; this.q("#ss-wipe-z").value = +c.wipe_z;
    this.q("#ss-wipe-count").value = +c.wipe_count;
    document.querySelectorAll("input[name=ss-purge]").forEach((r) => (r.checked = r.value === String(c.purge)));
    this.q("#ss-purge-len").value = +c.purge_len;
    this.q("#ss-end-park").value = String(c.end_park || "left");
    this.q("#ss-end-lift").value = c.end_lift != null ? +c.end_lift : 10;
    this.q("#ss-end-front").checked = c.end_front == null || +c.end_front === 1;
    this.renderStartSteps();
  }

  renderStartSteps() {
    const ol = this.q("#ss-steps");
    if (!ol) return;
    const f = (sel) => this.q(sel);
    const soak = +f("#ss-soak").value || 0;
    const wipe = f("#ss-wipe").checked;
    const purge = (document.querySelector("input[name=ss-purge]:checked") || {}).value || "left";
    const mesh = { adaptive: "adaptiv", full: "ganzes Bett", saved: "gespeichertes Netz", off: "aus" }[String(this.vars().mesh_mode || "adaptive")] || "adaptiv";
    const custom = f("#ss-user-start").value.trim();
    const steps = [
      ["Bett heizen, Düse vorwärmen", "Düse auf 75 % der Drucktemperatur, damit nichts tropft", true],
      ["Referenzieren", "alle Achsen", true],
      ["Warten, bis das Bett heiß ist", "", true],
      ["Bett durchwärmen", soak ? `${fmtNum(soak, 1)} min` : "aus", soak > 0],
      ["Z neu messen und Bettnetz", mesh + " – am heißen Bett (Kalibrierung → Netz vor dem Druck)", true],
      ["Düse auf Drucktemperatur", "", true],
      ["Düse abstreifen", wipe ? `${f("#ss-wipe-count").value}× an der Bürste` : "aus", wipe],
      ["Reinigungslinie", { left: "am linken Rand", adaptive: "vor dem Druckteil", off: "keine" }[purge], purge !== "off"],
      ["Eigene Befehle", custom ? `${custom.split("\n").length} Zeile(n)` : "keine", !!custom],
      ["Nach dem Druck", [`Düse ${f("#ss-end-lift").value || 0} mm hoch`,
        { left: "Kopf nach links", right: "Kopf nach rechts", off: "" }[f("#ss-end-park").value],
        f("#ss-end-front").checked ? "Bett nach vorne" : ""].filter(Boolean).join(", "), true],
    ];
    ol.innerHTML = steps.map(([t, d, on]) => `<li class="${on ? "" : "is-off"}"><b>${escapeHtml(t)}</b>${d ? `<span class="muted small">${escapeHtml(d)}</span>` : ""}</li>`).join("");
    this.q("#ss-wipe-fields").hidden = !wipe;
  }

  async saveStart() {
    const num = (sel) => parseFloat(String(this.q(sel).value).replace(",", "."));
    const purge = (document.querySelector("input[name=ss-purge]:checked") || {}).value || "left";
    const parts = [`SOAK=${num("#ss-soak") || 0}`, `WIPE=${this.q("#ss-wipe").checked ? 1 : 0}`, `PURGE=${purge}`,
      `PURGE_LEN=${num("#ss-purge-len")}`,
      `END_PARK=${this.q("#ss-end-park").value}`, `END_LIFT=${num("#ss-end-lift")}`, `END_FRONT=${this.q("#ss-end-front").checked ? 1 : 0}`];
    if (this.q("#ss-wipe").checked) {
      parts.push(`WIPE_X0=${num("#ss-wipe-x0")}`, `WIPE_X1=${num("#ss-wipe-x1")}`, `WIPE_Y=${num("#ss-wipe-y")}`,
        `WIPE_Z=${num("#ss-wipe-z")}`, `WIPE_COUNT=${Math.round(num("#ss-wipe-count"))}`);
    }
    if (parts.some((p) => /=NaN$/.test(p))) { App.toast("Bitte alle Felder ausfüllen", true); return; }
    const us = this.q("#ss-user-start").value.trim(), ue = this.q("#ss-user-end").value.trim();
    const customChanged = us !== (this.userStart || "") || ue !== (this.userEnd || "");
    if (customChanged && this.printing()) { App.toast("Eigene Befehle erst nach dem Druck ändern (Klipper startet neu)", true); return; }
    const msg = this.q("#ss-msg");
    try {
      await App.api.gcode(`MONOLITH_SET_START ${parts.join(" ")}`);
      if (customChanged) {
        const block = (name, body) => `[gcode_macro ${name}]\ngcode:\n${body ? body.split("\n").map((l) => "    " + l).join("\n") + "\n" : ""}`;
        const text = "# Von monolithOS geschrieben (Einstellungen → Drucker → Startablauf)\n\n" +
          block("_MONOLITH_USER_START", us) + "\n" + block("_MONOLITH_USER_END", ue);
        await App.api.call("server.monolith.post_backups", { action: "create", label: "Vor Änderung des Startablaufs" }).catch(() => {});
        await App.api.upload(new File([text], "monolith_user.cfg", { type: "text/plain" }), null, "config", "");
        this.userStart = us; this.userEnd = ue;
        msg.textContent = "Gespeichert – Klipper startet neu …";
        await App.api.call("printer.restart").catch(() => {});
      } else msg.textContent = "Gespeichert ✓";
      App.toast("Startablauf gespeichert");
    } catch (e) { msg.textContent = e.message; App.toast(e.message, true); }
  }

  testStart() {
    if (this.printing()) { App.toast("Es läuft gerade ein Druck", true); return; }
    const mat = this.currentMaterial().toUpperCase();
    if (!confirm(`Startablauf jetzt einmal ausführen (Material ${mat})?\n\nDer Drucker heizt auf, referenziert, misst und druckt die Reinigungslinie. Für das adaptive Netz und die Reinigungslinie wird ein 40 × 40 mm großes Test-Teil in der Bettmitte angenommen. Danach schaltet er wieder ab.`)) return;
    // Ohne Datei gibt es keine Objektdaten – ein gedachtes Teil in der Bettmitte,
    // damit "adaptiv" (Netz und Reinigungslinie) wie bei einem echten Druck läuft.
    const th = App.state.toolhead || {};
    const mx = th.axis_maximum || [220, 220], mn = th.axis_minimum || [0, 0];
    const cx = Math.round((Math.max(mn[0], 0) + mx[0]) / 2), cy = Math.round((Math.max(mn[1], 0) + mx[1]) / 2);
    const poly = `[[${cx - 20},${cy - 20}],[${cx + 20},${cy - 20}],[${cx + 20},${cy + 20}],[${cx - 20},${cy + 20}]]`;
    this.send(`EXCLUDE_OBJECT_DEFINE RESET=1\nEXCLUDE_OBJECT_DEFINE NAME=testlauf CENTER=${cx},${cy} POLYGON=${poly}\n` +
              `PRINT_START MATERIAL=${mat}\nPRINT_END\nEXCLUDE_OBJECT_DEFINE RESET=1`).then(() => App.toast("Testlauf gestartet"));
  }

  bindStart() {
    const form = this.q("#ss-form");
    if (!form) return;
    form.onsubmit = (e) => { e.preventDefault(); this.saveStart(); };
    form.oninput = () => { this.ssDirty = true; this.renderStartSteps(); };
    form.onchange = () => this.renderStartSteps();
    this.q("#ss-test").onclick = () => this.testStart();
  }

  // ================================================================ gemeinsam
  bind() {
    this.bindStart();
    this.bindZCal();
    this.bindExtruder();
    this.factorEdit = {};
    this.bindFactors();
    const gf = this.q("#goto-form");
    if (gf) gf.onsubmit = (e) => { e.preventDefault(); this.gotoPosition(); };
    const fl = this.q("#fl-print");
    if (fl) fl.onclick = () => this.printFirstLayer();
    document.querySelectorAll("[data-fil]").forEach((b) => (b.onclick = () => this.filament(b.dataset.fil, b.dataset.filSelect)));
    // iPhone meldet beim Ein-/Ausblenden der Adressleiste ständig "resize" – nur auf Breite reagieren
    let lastW = window.innerWidth;
    window.addEventListener("resize", () => {
      if (window.innerWidth === lastW) return;
      lastW = window.innerWidth;
      this.objKey = null; this.renderObjects();
    });
    window.addEventListener("monolith-layout", () => { this.objKey = null; this.renderObjects(); });
  }

  renderStatus() {
    this.renderMaterials();
    this.renderObjects();
    this.renderPause();
    this.renderFirstLayer();
    this.renderFactors();
    this.renderGoto();
    this.renderExtruder();
    this.renderZCal();
    if (!this.ssDirty && this.q("#ss-form") && !this.q("#ss-form").contains(document.activeElement)) {
      const key = JSON.stringify(this.startCfg()) + (this.vars().mesh_mode || "");
      if (key !== this.ssKey) { this.ssKey = key; this.fillStart(); }
    }
    const z = this.zOffset(), printing = this.printing();
    this.baby.forEach((b) => b.render(z, printing));
    const pb = this.q("#print-babystep");
    if (pb) pb.hidden = !printing || !App.can("bediener");
  }
}

window.PrintControls = PrintControls;
