/* Kalibrierung: Input Shaper (automatisch) und Pressure Advance (Assistent).
 * Nutzt window.App aus app.js und PaPattern aus pa_pattern.js. */
"use strict";

const SHAPER_NAME = "monolith";
const RE = {
  testing: /Testing frequency ([\d.]+) Hz/,
  axis: /Testing axis (\w)/,
  calc: /Calculating the best input shaper parameters for (\w) axis/,
  fitted: /Fitted shaper '(\w+)' frequency = ([\d.]+) Hz \(vibrations = ([\d.]+)%, smoothing ~= ([\d.]+)\)/,
  accel: /suggested max_accel <= ([\d.]+)/,
  recommended: /Recommended shaper_type_(\w) = (\w+), shaper_freq_\w = ([\d.]+) Hz/,
};

/** "adxl345 bett" -> "bett", "adxl345" -> "adxl345" (für CHIP=) */
function chipArg(chip) { return String(chip).trim().split(/\s+/).pop(); }

const SHAPER_LAST_KEY = "shaper_last";

class Calibration {
  constructor() {
    this.cfg = {};            // configfile.settings
    this.savePending = false;
    this.shaper = { running: false, results: {}, axis: null, minF: 5, maxF: 135 };
    this.pa = { step: 1, selected: null, half: false, file: null };
    this.charts = {};
    this.setup = new ShaperSetup(this);
    this.bind();
  }

  q(sel) { return document.querySelector(sel); }

  bind() {
    this.q("#shaper-check").onclick = () => this.checkSensor();
    this.q("#shaper-run").onclick = () => this.measure();
    this.q("#shaper-save").onclick = () => this.saveShaper();
    this.q("#shaper-setup-btn").onclick = () => this.setup.toggle();
    this.q("#shaper-activate").onclick = () => this.activateSensor();
    this.q("#shaper-deactivate").onclick = () => this.setup.setActive(false)
      .then(() => { App.toast("Sensor abgemeldet – du kannst ihn abstecken. Klipper startet neu."); this.setShaperMsg("Sensor abgemeldet – du kannst ihn jetzt abstecken.", "ok"); })
      .catch((e) => App.toast(e.message, true));
    this.q("#shaper-refresh").onclick = () => this.setup.refreshFile().catch((e) => App.toast(e.message, true));
    this.q("#pa-print").onclick = () => this.printPattern();
    this.q("#pa-skip-print").onclick = () => this.paGo(3);
    this.q("#pa-back").onclick = () => this.paGo(Math.max(1, this.pa.step - 1));
    this.q("#pa-save").onclick = () => this.savePa();
    this.q("#pa-to-pick").onclick = () => this.paGo(3);
    this.q("#pa-to-save").onclick = () => this.paGo(4);
    this.q("#pa-half").onchange = (e) => { this.pa.half = e.target.checked; this.renderPaPick(); };
    this.q("#pa-drive").onchange = () => this.renderPaPick();
    const sel = this.q("#pa-material");
    sel.innerHTML = Object.entries(PaPattern.PA_PRESETS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join("");
    sel.onchange = () => this.fillPaPreset();
    this.q("#pa-drive").innerHTML = Object.entries(PaPattern.PA_DRIVES).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join("");
    this.fillPaPreset();
  }

  // ================================================================ Allgemein
  async refresh() {
    try {
      const r = await App.api.call("printer.objects.query", { objects: { configfile: ["settings", "save_config_pending"] } });
      this.cfg = r.status.configfile.settings || {};
      this.savePending = !!r.status.configfile.save_config_pending;
      const rt = this.cfg.resonance_tester || {};
      this.shaper.minF = rt.min_freq || 5;
      this.shaper.maxF = rt.max_freq || 135;
    } catch (e) { /* Klipper nicht bereit */ }
    await this.setup.load();
    this.renderStatus();
    // Nach Neuladen/Neustart: letzte gespeicherte Messung wieder anzeigen
    if (!this.shaper.running && !Object.keys(this.shaper.results).length && !this._savedShown) {
      this._savedShown = true;
      await this.loadSavedResults();
    }
  }

  /** Letzte Messung (Tabellen) liegt in Moonrakers Datenbank, die Messkurven in logs/monolith_shaper_*.csv */
  async loadSavedResults() {
    try {
      const r = await App.api.call("server.database.get_item", { namespace: "monolith_user", key: SHAPER_LAST_KEY });
      const v = r.value || {};
      if (!v.results || !Object.keys(v.results).length || this.shaper.running || Object.keys(this.shaper.results).length) return;
      this.shaper.results = v.results;
      this.shaper.savedTime = v.time || 0;
      await this.showResults({ saved: true });
    } catch (e) {
      // Messung von vor dieser Funktion: Kurven aus logs/*.csv, Shaper aus printer.cfg
      const is = (this.cfg || {}).input_shaper || {};
      const results = {};
      for (const ax of ["x", "y"]) {
        const name = is["shaper_type_" + ax], freq = parseFloat(is["shaper_freq_" + ax]);
        if (name && freq > 0) results[ax] = { shapers: [], recommended: { name, freq } };
      }
      if (!Object.keys(results).length || this.shaper.running || Object.keys(this.shaper.results).length) return;
      this.shaper.results = results;
      this.shaper.savedTime = 0;
      await this.showResults({ saved: true });
    }
  }

  async storeResults() {
    try {
      let old = {};
      try { old = ((await App.api.call("server.database.get_item", { namespace: "monolith_user", key: SHAPER_LAST_KEY })).value || {}).results || {}; } catch (e) { /* neu */ }
      const results = Object.assign({}, old, JSON.parse(JSON.stringify(this.shaper.results)));
      await App.api.call("server.database.post_item", { namespace: "monolith_user", key: SHAPER_LAST_KEY, value: { time: Math.round(Date.now() / 1000), results } });
    } catch (e) { /* Anzeige klappt trotzdem */ }
  }

  renderStatus() {
    if (!this.q("#tab-calib") || this.q("#tab-calib").hidden) return;
    const m = App.state.monolith || {};
    const mode = m.accel_mode || "none";
    const mount = m.shaper_mount || "move";
    const pill = this.q("#shaper-mode");
    const meta = this.setup.meta;
    const texts = mode === "dual"
      ? ["2 Sensoren", "pill-ok", "Druckkopf und Bett haben je einen Sensor – beide Achsen werden mit einem Klick gemessen."]
      : mode === "single" && mount === "head"
        ? ["1 Sensor", "pill-ok", "Der Sensor bleibt am Druckkopf – beide Achsen werden mit einem Klick gemessen."]
        : mode === "single"
          ? ["1 Sensor", "pill-ok", "Ein Sensor: Für X sitzt er am Druckkopf, für Y am Bett. Die App sagt Bescheid, wann umgesteckt wird."]
          : meta && !meta.active
            ? ["Abgesteckt", "", "Der Sensor ist eingerichtet, aber gerade nicht in der Konfiguration. Zum Messen anstecken und aktivieren."]
            : ["Kein Sensor", "pill-warn", "Noch kein Beschleunigungssensor eingerichtet. „Sensor einrichten“ führt durch die Einstellungen – für USB-Sensoren, Sensoren am Pi oder an der Kopfplatine."];
    pill.textContent = texts[0]; pill.className = "pill " + texts[1];
    this.q("#shaper-mode-text").textContent = texts[2];
    this.q("#shaper-run").disabled = mode === "none" || this.shaper.running || this.printing();
    this.q("#shaper-check").disabled = mode === "none" || this.shaper.running;
    this.setup.renderHead();

    const is = this.cfg.input_shaper || {};
    const fmt = (ax) => is["shaper_freq_" + ax]
      ? `${(is["shaper_type_" + ax] || "mzv").toUpperCase()} · ${(+is["shaper_freq_" + ax]).toFixed(1).replace(".", ",")} Hz`
      : "nicht kalibriert";
    this.q("#shaper-cur-x").textContent = fmt("x");
    this.q("#shaper-cur-y").textContent = fmt("y");
    const th = App.state.toolhead || {};
    this.q("#shaper-cur-accel").textContent = th.max_accel ? `${Math.round(th.max_accel)} mm/s²` : "–";
    this.q("#shaper-pending").hidden = !this.savePending || this.shaper.running;

    // Pressure Advance
    const vars = (App.state.save_variables || {}).variables || {};
    const mat = this.q("#pa-material").value;
    const key = "pa_" + mat.toLowerCase();
    this.q("#pa-cur").textContent = vars[key] != null ? `${mat}: ${String(vars[key]).replace(".", ",")}` : `${mat}: noch nicht kalibriert`;
    const ex = App.state.extruder || {};
    this.q("#pa-active").textContent = ex.pressure_advance != null ? String(+ex.pressure_advance.toFixed(4)).replace(".", ",") : "–";

    if (this.pa.step === 2) this.renderPaPrint();
  }

  printing() {
    const st = (App.state.print_stats || {}).state;
    return st === "printing" || st === "paused";
  }

  async gcode(script) { return App.api.gcode(script); }

  ask(text, okLabel) {
    const box = this.q("#shaper-prompt");
    box.hidden = false;
    box.querySelector("p").textContent = text;
    const ok = box.querySelector("[data-ok]"), cancel = box.querySelector("[data-cancel]");
    ok.textContent = okLabel || "Weiter";
    return new Promise((resolve) => {
      ok.onclick = () => { box.hidden = true; resolve(true); };
      cancel.onclick = () => { box.hidden = true; resolve(false); };
    });
  }

  // ================================================================ Input Shaper
  async checkSensor() {
    const m = App.state.monolith || {};
    const chips = m.accel_chips || ["adxl345"];
    this.setShaperMsg("Prüfe Sensor …");
    this.q("#shaper-axes").hidden = true;
    try {
      for (const chip of chips) await this.gcode(`ACCELEROMETER_QUERY CHIP=${chipArg(chip)}`);
    } catch (e) {
      this.setShaperMsg("Sensor antwortet nicht: " + e.message + " – Verkabelung, USB-Verbindung und Firmware des Sensors prüfen.", "err");
      return;
    }
    if (this.printing()) { this.setShaperMsg("Sensor antwortet ✓", "ok"); return; }
    if (!confirm("Sensor antwortet ✓\n\nJetzt noch die Einbaulage prüfen? Der Drucker referenziert und fährt dafür kurz hin und her.")) {
      this.setShaperMsg("Sensor antwortet ✓", "ok");
      return;
    }
    try {
      const mount = m.shaper_mount || "move";
      const plan = mount === "dual" ? [[chips[0], "X", 0], [chips[1], "Y", 1]]
        : mount === "head" ? [[chips[0], "XY", 0]] : [[chips[0], "X", 0]];
      if (mount === "move") this.setShaperMsg("Sensor muss dafür am Druckkopf sitzen …");
      const results = [];
      for (const [chip, axes, idx] of plan) results.push([await this.axesCheck(chip, axes), idx]);
      this.showAxes(results, mount);
      this.setShaperMsg(results.every(([r]) => r.ok) ? "Sensor antwortet, Einbaulage passt ✓" : "Sensor antwortet – aber die Einbaulage passt nicht zur Einstellung.", results.every(([r]) => r.ok) ? "ok" : "err");
    } catch (e) { this.setShaperMsg("Prüfung der Einbaulage: " + e.message, "err"); }
  }

  /** Kopf an den Messpunkt fahren und MONOLITH_ACCEL_AXES ausführen */
  async axesCheck(chip, axes) {
    if ((App.state.toolhead || {}).homed_axes !== "xyz") { this.setShaperMsg("Referenzfahrt …"); await this.gcode("G28"); }
    const pp = String((this.cfg.resonance_tester || {}).probe_points || "").split(/[,\s]+/).map(Number).filter(Number.isFinite);
    if (pp.length >= 3) await this.gcode(`G90\nG1 Z${pp[2]} F600\nG1 X${pp[0]} Y${pp[1]} F6000`);
    this.setShaperMsg("Prüfe Einbaulage …");
    await this.gcode(`MONOLITH_ACCEL_AXES CHIP=${chipArg(chip)} AXES=${axes}`);
    const r = await App.api.call("printer.objects.query", { objects: { monolith: ["axes_check"] } });
    const res = r.status.monolith.axes_check;
    if (!res) throw new Error("kein Ergebnis");
    return res;
  }

  showAxes(results, mount) {
    const box = this.q("#shaper-axes");
    const word = { x: "X", y: "Y", z: "Z" };
    box.innerHTML = results.map(([r, idx]) => Object.entries(r.axes).map(([ax, a]) => {
      const line = a.ok ? `${word[ax]}-Bewegung kommt auf der richtigen Sensorachse an ✓`
        : !a.clear ? `${word[ax]}-Bewegung: kein eindeutiges Signal (Sensor locker? fest anschrauben)`
          : `${word[ax]}-Bewegung kommt auf der Sensorachse ${a.sensor_axis.toUpperCase()} an – eingestellt ist eine andere.`;
      return `<p class="${a.ok ? "" : "err-text"}">${escapeHtml(line)}</p>`;
    }).join("") + (r.proposed && r.proposed !== r.current
      ? `<p>Passende Ausrichtung: <code>axes_map: ${escapeHtml(r.proposed)}</code> (bisher ${escapeHtml(r.current)})
          ${this.setup.meta && App.can("admin") ? `<button class="btn btn-small" data-axes="${escapeHtml(r.proposed)}" data-idx="${idx}">Übernehmen</button>` : ""}</p>`
      : !r.ok && mount === "move" ? '<p class="muted small">Tipp: Sensor so drehen, dass seine Achsen-Pfeile zu den Druckerachsen passen – am Kopf und am Bett gleich herum.</p>' : "")).join("");
    box.hidden = false;
    box.querySelectorAll("[data-axes]").forEach((b) => (b.onclick = async () => {
      try { await this.setup.applyAxes(+b.dataset.idx, b.dataset.axes); box.hidden = true; this.setShaperMsg("Ausrichtung gespeichert – Klipper startet neu."); }
      catch (e) { this.setShaperMsg(e.message, "err"); }
    }));
  }

  /** Vor der Messung (umgesteckter Sensor): kurz prüfen, ob die Achse ankommt */
  async quickAxisCheck(chip, axis) {
    try {
      const r = await this.axesCheck(chip, axis);
      const a = r.axes[axis.toLowerCase()];
      if (a && a.ok) return true;
      const why = a && a.clear ? `Die ${axis}-Bewegung kommt auf der Sensorachse ${a.sensor_axis.toUpperCase()} an – der Sensor sitzt gedreht.` : `Bei der ${axis}-Bewegung kommt kaum etwas am Sensor an – sitzt er fest an der richtigen Stelle?`;
      return await this.ask(why + " Die Messung wäre so falsch. Sensor richtig montieren und erneut starten, oder trotzdem messen?", "Trotzdem messen");
    } catch (e) {
      return await this.ask(`Einbaulage konnte nicht geprüft werden (${e.message}). Trotzdem messen?`, "Trotzdem messen");
    }
  }

  async activateSensor() {
    try {
      this.setShaperMsg("Sensor wird aktiviert – Klipper startet neu …");
      await this.setup.setActive(true);
      App.toast("Sensor aktiviert");
    } catch (e) { this.setShaperMsg(e.message, "err"); }
  }

  setShaperMsg(text, kind) {
    const el = this.q("#shaper-msg");
    el.textContent = text;
    el.className = kind === "ok" ? "ok-text small" : kind === "err" ? "err-text small" : "muted small";
  }

  onGcode(line) {
    if (this.listener) this.listener(line);
    if (!this.shaper.running) return;
    const s = this.shaper;
    let m;
    if ((m = RE.axis.exec(line))) { s.axis = m[1].toLowerCase(); s.phase = "measure"; }
    else if ((m = RE.testing.exec(line))) {
      const f = +m[1];
      const pct = Math.max(0, Math.min(100, ((f - s.minF) / (s.maxF - s.minF)) * 100));
      this.q("#shaper-progress div").style.width = pct + "%";
      this.setShaperMsg(`Messe ${s.axis ? s.axis.toUpperCase() + "-Achse" : ""}: ${Math.round(f)} Hz …`);
    } else if ((m = RE.calc.exec(line))) {
      s.axis = m[1].toLowerCase();
      s.results[s.axis] = { shapers: [], recommended: null };
      this.setShaperMsg(`Berechne beste Einstellung für ${s.axis.toUpperCase()} …`);
    } else if ((m = RE.fitted.exec(line)) && s.axis && s.results[s.axis]) {
      s.results[s.axis].shapers.push({ name: m[1], freq: +m[2], vibr: +m[3], smooth: +m[4], accel: null });
    } else if ((m = RE.accel.exec(line)) && s.axis && s.results[s.axis]) {
      const list = s.results[s.axis].shapers;
      if (list.length) list[list.length - 1].accel = +m[1];
    } else if ((m = RE.recommended.exec(line))) {
      const ax = m[1].toLowerCase();
      if (s.results[ax]) s.results[ax].recommended = { name: m[2], freq: +m[3] };
    } else if (/numpy/i.test(line) && /^!!/.test(line)) {
      this.setShaperMsg("numpy fehlt in Klipper: ~/klippy-env/bin/pip install numpy", "err");
    }
  }

  async measure() {
    const mode = (App.state.monolith || {}).accel_mode;
    if (mode === "none" || this.shaper.running) return;
    if (!confirm("Die Messung schüttelt den Drucker kräftig und ist laut (ca. 1–2 Minuten pro Achse).\nDas Bett muss frei sein. Starten?")) return;
    const s = this.shaper;
    s.running = true; s.results = {}; s.axis = null;
    this.q("#shaper-results").innerHTML = "";
    this.q("#shaper-save-row").hidden = true;
    this.q("#shaper-progress").hidden = false;
    this.renderStatus();
    try {
      if ((App.state.toolhead || {}).homed_axes !== "xyz") { this.setShaperMsg("Referenzfahrt …"); await this.gcode("G28"); }
      const m = App.state.monolith || {};
      const chips = m.accel_chips || ["adxl345"];
      const mount = mode === "dual" ? "dual" : (m.shaper_mount || "move");
      if (mount === "dual" || mount === "head") {
        if (mount === "dual") {
          if (!(await this.quickAxisCheck(chips[0], "X")) || !(await this.quickAxisCheck(chips[1], "Y"))) throw new Error("Abgebrochen");
        } else if (!(await this.quickAxisCheck(chips[0], "X")) || !(await this.quickAxisCheck(chips[0], "Y"))) throw new Error("Abgebrochen");
        this.setShaperMsg("Messe beide Achsen …");
        await this.gcode(`SHAPER_CALIBRATE NAME=${SHAPER_NAME}`);
      } else {
        if (!(await this.ask("Sensor fest am Druckkopf montiert? Dann wird jetzt die X-Achse gemessen.", "X messen"))) throw new Error("Abgebrochen");
        if (!(await this.quickAxisCheck(chips[0], "X"))) throw new Error("Abgebrochen");
        s.axis = "x";
        await this.gcode(`SHAPER_CALIBRATE AXIS=X NAME=${SHAPER_NAME}`);
        if (!(await this.ask("X fertig ✓  Jetzt den Sensor fest am Bett montieren – gleich herum wie am Kopf, Kabel nicht spannen. Dann wird Y gemessen.", "Y messen"))) throw new Error("Abgebrochen nach X");
        if (!(await this.quickAxisCheck(chips[0], "Y"))) throw new Error("Abgebrochen nach X");
        s.axis = "y";
        await this.gcode(`SHAPER_CALIBRATE AXIS=Y NAME=${SHAPER_NAME}`);
      }
      this.q("#shaper-progress div").style.width = "100%";
      await this.gcode(`MONOLITH_SHAPER_EXPORT NAME=${SHAPER_NAME}`).catch(() => {});
      await this.showResults();
      await this.storeResults();
      this.setShaperMsg("Messung fertig. Ergebnis prüfen und speichern.", "ok");
    } catch (e) {
      this.setShaperMsg(e.message, "err");
      if (Object.keys(s.results).length) { await this.showResults(); await this.storeResults(); }
    } finally {
      s.running = false;
      this.q("#shaper-progress").hidden = true;
      this.renderStatus();
    }
  }

  async loadCsv(axis) {
    const res = await App.authFetch(`/server/files/logs/monolith_shaper_${axis}.csv?t=${Date.now()}`);
    if (!res.ok) throw new Error("CSV " + res.status);
    return parseShaperCsv(await res.text());
  }

  async showResults(opts = {}) {
    const box = this.q("#shaper-results");
    box.innerHTML = "";
    const accels = [];
    for (const axis of ["x", "y"]) {
      const r = this.shaper.results[axis];
      if (!r || (!r.shapers.length && !(opts.saved && r.recommended))) continue;
      const rec = r.recommended || r.shapers[0];
      const recFull = r.shapers.find((s) => s.name === rec.name && Math.abs(s.freq - rec.freq) < 0.05) || r.shapers.find((s) => s.name === rec.name);
      if (recFull && recFull.accel) accels.push(recFull.accel);
      const div = document.createElement("div");
      div.className = "shaper-axis";
      div.innerHTML = `
        <div class="card-head"><h3>${axis.toUpperCase()}-Achse</h3>
          <span class="pill pill-ok">${r.shapers.length ? "Empfohlen" : "Eingestellt"}: ${rec.name.toUpperCase()} · ${rec.freq.toFixed(1).replace(".", ",")} Hz</span></div>
        <div class="legend"><span><span class="swatch s1"></span>ohne Shaper</span><span><span class="swatch s2"></span>mit ${rec.name.toUpperCase()}</span><span>Schwingung relativ zur Spitze</span></div>
        <div class="chart spectrum" role="img" aria-label="Schwingungsspektrum ${axis.toUpperCase()}-Achse"></div>
        ${r.shapers.length ? "" : '<p class="muted small">Aktuell eingestellt (Messwerte der Tabelle aus dieser Messung nicht gespeichert).</p>'}
        <table class="shaper-table"${r.shapers.length ? "" : " hidden"}>
          <thead><tr><th>Shaper</th><th>Frequenz</th><th>Restschwingung</th><th>Glättung</th><th>max. Beschl.</th></tr></thead>
          <tbody>${r.shapers.map((s) => `<tr class="${s === recFull ? "rec" : ""}">
            <td>${s.name.toUpperCase()}${s === recFull ? " ★" : ""}</td><td>${s.freq.toFixed(1)} Hz</td>
            <td>${s.vibr.toFixed(1)} %</td><td>${s.smooth.toFixed(3)}</td><td>${s.accel ? s.accel + " mm/s²" : "–"}</td></tr>`).join("")}</tbody>
        </table>`;
      box.appendChild(div);
      const chartEl = div.querySelector(".spectrum");
      try {
        const csv = await this.loadCsv(axis);
        // Wirkung des Shapers selbst berechnen – die Shaper-Spalten in Klippers CSV
        // liegen auf einem anderen Frequenzraster (siehe shaper_math.js)
        const gain = shaperResponse(rec.name, rec.freq, csv.freq);
        const col = gain ? { values: gain } : null;
        const peak = Math.max(...csv.psd) || 1;
        const raw = csv.psd.map((v) => (v / peak) * 100);   // relativ in %
        chartEl.hidden = false;
        const ch = new SpectrumChart(chartEl);
        ch.set({
          freq: csv.freq,
          series: [
            { label: "ohne Shaper", cls: "s1", values: raw },
            ...(col ? [{ label: "mit " + rec.name.toUpperCase(), cls: "s2", values: raw.map((v, i) => v * col.values[i]) }] : []),
          ],
          marker: { freq: rec.freq, label: rec.freq.toFixed(1).replace(".", ",") + " Hz" },
        });
      } catch (e) {
        chartEl.outerHTML = '<p class="muted small">Diagramm nicht verfügbar (Messdatei nicht lesbar).</p>';
        div.querySelector(".legend").hidden = true;
      }
    }
    if (box.children.length && opts.saved) {
      const t = this.shaper.savedTime ? new Date(this.shaper.savedTime * 1000) : null;
      const cap = document.createElement("p");
      cap.className = "muted small shaper-saved-cap";
      cap.textContent = "Letzte Messung" + (t ? " vom " + t.toLocaleDateString("de-DE") + ", " + t.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) + " Uhr" : "") + ".";
      box.prepend(cap);
      this.q("#shaper-save-row").hidden = true;
      return;
    }
    if (box.children.length) {
      const sug = accels.length ? Math.min(...accels) : 0;
      // nicht über die Grenze aus printer.cfg hinaus – die Messung sagt nur etwas
      // über Schwingungen, nicht ob die Motoren das schaffen
      const cfgMax = parseFloat((this.cfg.printer || {}).max_accel) || 20000;
      const val = sug ? Math.min(20000, cfgMax, Math.round(sug / 100) * 100) : 0;
      this.q("#shaper-accel").value = val || "";
      this.q("#shaper-accel-hint").textContent = !sug ? ""
        : sug > cfgMax
          ? `Die Messung erlaubt bis ${Math.round(sug)} mm/s² – begrenzt auf ${cfgMax} mm/s² aus printer.cfg (max_accel).`
          : `Vorschlag aus der Messung (kleinster Wert beider Achsen): ${Math.round(sug)} mm/s².`;
      this.q("#shaper-save-row").hidden = false;
    }
  }

  async saveShaper() {
    const accel = parseInt(this.q("#shaper-accel").value, 10);
    const useAccel = this.q("#shaper-use-accel").checked && accel >= 500;
    try {
      if (useAccel) await this.gcode(`MONOLITH_SET_ACCEL ACCEL=${accel}`);
      // Portabler Sensor: gleich mit abmelden, damit Klipper ohne ihn startet (ein Neustart für beides)
      const meta = this.setup.meta;
      const unplug = !!(meta && meta.portable && meta.active);
      if (unplug) {
        await App.api.upload(new File([buildShaperCfg(Object.assign({}, meta, { active: false }))], SHAPER_FILE, { type: "text/plain" }), null, "config", "");
        meta.active = false;
      }
      this.setShaperMsg("Speichere – Klipper startet kurz neu …");
      await this.gcode("SAVE_CONFIG").catch((e) => {
        if (!/disconnect|shutdown|restart|getrennt/i.test(e.message)) throw e;
      });
      App.toast("Input Shaper gespeichert");
      this.setShaperMsg(unplug ? "Gespeichert ✓ Du kannst den Sensor jetzt abstecken – Klipper startet ohne ihn neu." : "Gespeichert ✓ Klipper startet neu und übernimmt die Werte.", "ok");
      this.q("#shaper-save-row").hidden = true;
      setTimeout(() => this.refresh(), 6000);
    } catch (e) { this.setShaperMsg(e.message, "err"); }
  }

  // ================================================================ Pressure Advance
  fillPaPreset() {
    const p = PaPattern.PA_PRESETS[this.q("#pa-material").value];
    this.q("#pa-nozzle").value = p.nozzle;
    this.q("#pa-bed").value = p.bed;
    this.renderStatus();
  }

  paGo(step) {
    this.pa.step = step;
    document.querySelectorAll("#pa-steps li").forEach((li, i) => {
      li.className = i + 1 === step ? "current" : i + 1 < step ? "done" : "";
    });
    document.querySelectorAll("[data-pa-step]").forEach((el) => (el.hidden = +el.dataset.paStep !== step));
    this.q("#pa-back").hidden = step === 1;
    if (step === 2) this.renderPaPrint();
    if (step === 3) this.renderPaPick();
    if (step === 4) this.q("#pa-final").textContent = String(this.paSelectedValue()).replace(".", ",");
  }

  async printPattern() {
    if (this.printing()) { App.toast("Es läuft bereits ein Druck.", true); return; }
    const material = this.q("#pa-material").value;
    const drive = this.q("#pa-drive").value;
    const gcode = PaPattern.generatePaGcode({
      material, drive,
      nozzle: +this.q("#pa-nozzle").value, bed: +this.q("#pa-bed").value,
    });
    const name = `monolith_pa_${material.toLowerCase()}.gcode`;
    try {
      const file = new File([gcode], name, { type: "text/plain" });
      await App.api.upload(file);
      await App.api.call("printer.print.start", { filename: name });
      this.pa.file = name;
      this.pa.selected = null;
      this.paGo(2);
    } catch (e) { App.toast(e.message, true); }
  }

  renderPaPrint() {
    const ps = App.state.print_stats || {};
    const mine = ps.filename === this.pa.file;
    const prog = (App.state.display_status || {}).progress || 0;
    const el = this.q("#pa-print-state");
    if (mine && (ps.state === "printing" || ps.state === "paused")) {
      el.textContent = `Testmuster wird gedruckt … ${Math.round(prog * 100)} % (Aufheizen und Bettvermessung zählen nicht mit)`;
    } else if (mine && ps.state === "complete") {
      el.textContent = "Fertig gedruckt ✓ Lass das Muster kurz abkühlen und sieh es dir von schräg oben im Licht an.";
      this.q("#pa-to-pick").disabled = false;
    } else if (mine && (ps.state === "cancelled" || ps.state === "error")) {
      el.textContent = "Druck wurde abgebrochen. Zurück und erneut drucken.";
    } else {
      el.textContent = "Warte auf den Druckstart …";
    }
  }

  paSelectedValue() {
    if (this.pa.selected == null) return null;
    const d = this.q("#pa-drive").value;
    const step = PaPattern.PA_DRIVES[d].step;
    const v = PaPattern.paValue(d, this.pa.selected) + (this.pa.half ? step / 2 : 0);
    return +v.toFixed(4);
  }

  renderPaPick() {
    const d = this.q("#pa-drive").value;
    const L = PaPattern.paPatternLayout({ count: PaPattern.PA_DRIVES[d].count });
    // Vorschau des Musters: von oben gesehen, vorne = unten
    const W = 420, rowH = 18, H = L.count * rowH + 34;
    const parts = [];
    for (const line of L.lines) {
      const yy = H - 26 - line.index * rowH;
      const sel = line.index === this.pa.selected;
      parts.push(`<g class="pa-row${sel ? " sel" : ""}" data-i="${line.index}">
        <rect x="0" y="${yy - rowH / 2}" width="${W}" height="${rowH}" class="pa-hit"/>
        <text x="8" y="${yy + 4}" class="pa-num">${line.index}</text>
        ${line.index % 5 === 0 ? `<line x1="40" x2="58" y1="${yy}" y2="${yy}" class="pa-mark"/>` : ""}
        <line x1="70" x2="140" y1="${yy}" y2="${yy}" class="pa-slow"/>
        <line x1="140" x2="280" y1="${yy}" y2="${yy}" class="pa-fast"/>
        <line x1="280" x2="350" y1="${yy}" y2="${yy}" class="pa-slow"/>
        <text x="${W - 4}" y="${yy + 4}" text-anchor="end" class="pa-val">${PaPattern.paValue(d, line.index)}</text>
      </g>`);
    }
    parts.push(`<text x="210" y="${H - 6}" text-anchor="middle" class="pa-front">▼ vorne (Bettkante zu dir) · langsam | schnell | langsam</text>`);
    const svg = this.q("#pa-preview");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.innerHTML = parts.join("");
    svg.querySelectorAll(".pa-row").forEach((g) => (g.onclick = () => {
      this.pa.selected = +g.dataset.i;
      this.renderPaPick();
    }));
    const v = this.paSelectedValue();
    this.q("#pa-selected").textContent = v == null ? "Noch keine Linie gewählt" : `Linie ${this.pa.selected}${this.pa.half ? " + ½" : ""} → Pressure Advance ${String(v).replace(".", ",")}`;
    this.q("#pa-to-save").disabled = v == null;
  }

  async savePa() {
    const v = this.paSelectedValue();
    const mat = this.q("#pa-material").value;
    if (v == null) return;
    try {
      await this.gcode(`MONOLITH_SET_PA MATERIAL=${mat} VALUE=${v}`);
      App.toast(`Pressure Advance ${mat} = ${String(v).replace(".", ",")} gespeichert`);
      this.paGo(1);
    } catch (e) { App.toast(e.message, true); }
  }
}

/** Klipper-CSV aus SHAPER_CALIBRATE: freq,psd_x,psd_y,psd_z,psd_xyz,shapers:,zv(59.0),… */
function parseShaperCsv(text) {
  const rows = text.trim().split(/\r?\n/);
  const head = rows[0].split(",");
  const iPsd = head.indexOf("psd_xyz") >= 0 ? head.indexOf("psd_xyz") : 1;
  const iSh = head.indexOf("shapers:");
  const shapers = iSh < 0 ? [] : head.slice(iSh + 1).map((h, k) => {
    const m = /^(\w+)\(([\d.]+)\)$/.exec(h.trim());
    return { name: m ? m[1] : h, freq: m ? +m[2] : null, col: iSh + 1 + k, values: [] };
  });
  const freq = [], psd = [];
  for (let r = 1; r < rows.length; r++) {
    const c = rows[r].split(",");
    freq.push(+c[0]);
    psd.push(+c[iPsd]);
    for (const s of shapers) s.values.push(+c[s.col]);
  }
  return { freq, psd, shapers };
}

window.Calibration = Calibration;
window.parseShaperCsv = parseShaperCsv;
