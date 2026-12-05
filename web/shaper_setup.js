/* Input Shaper: Sensor einrichten – für (fast) jeden Drucker und Sensor.
 * Schreibt monolith_shaper.cfg (wird über monolith_macros.cfg eingebunden)
 * und nimmt alte Sensor-Abschnitte aus printer.cfg heraus.
 * Die reinen Funktionen oben sind auch unter Node testbar (tests/test_shaper_setup.js). */
"use strict";

const SHAPER_FILE = "monolith_shaper.cfg";
const META_PREFIX = "# monolith-shaper: ";

const ACCEL_CONN = {
  usb: { label: "USB-Sensor", text: "Eigener kleiner Sensor mit USB-Kabel, z. B. BTT ADXL345, Fysetc PIS, Mellow" },
  pi: { label: "Am Raspberry Pi", text: "Sensor mit Kabeln an den Pins des Pi (SPI oder I²C)" },
  board: { label: "Am Drucker- oder Kopfplatine", text: "Sensor auf dem Toolhead-Board oder am Mainboard angeschlossen" },
  probe: { label: "Im Taster eingebaut", text: "Beacon, Cartographer und ähnliche bringen einen Sensor mit" },
};

const ACCEL_PRESETS = {
  usb: [
    { id: "btt_adxl", label: "BTT ADXL345 V2", chip: "adxl345", cs: "gpio9", sclk: "gpio10", mosi: "gpio11", miso: "gpio8", axes: "-x,-y,-z" },   // laut BTT-Wiki
    { id: "btt_s2dw", label: "BTT S2DW (LIS2DW)", chip: "lis2dw", cs: "gpio9", sclk: "gpio10", mosi: "gpio11", miso: "gpio8", axes: "x,z,y" },
    { id: "fysetc_pis", label: "Fysetc Portable Input Shaper", chip: "adxl345", cs: "gpio13", sclk: "gpio10", mosi: "gpio11", miso: "gpio12", axes: "x,-z,y" },
    { id: "mellow", label: "Mellow Fly-ADXL345 USB", chip: "adxl345", cs: "gpio9", sclk: "gpio10", mosi: "gpio11", miso: "gpio12", axes: "x,y,z" },
    { id: "pico", label: "Pico, KUSBA, RP2040-Zero (Standard-Verdrahtung)", chip: "adxl345", cs: "gpio1", bus: "spi0a", axes: "x,y,z" },
    { id: "pico_lis", label: "Pico mit LIS2DW", chip: "lis2dw", cs: "gpio1", bus: "spi0a", axes: "x,y,z" },
  ],
  pi: [
    { id: "pi_adxl", label: "ADXL345 (SPI)", chip: "adxl345", cs: "None", axes: "x,y,z",
      wiring: "3V3 → Pin 1, GND → Pin 6, CS → Pin 24, SDO → Pin 21, SDA → Pin 19, SCL → Pin 23" },
    { id: "pi_lis", label: "LIS2DW (SPI)", chip: "lis2dw", cs: "None", axes: "x,y,z",
      wiring: "3V3 → Pin 1, GND → Pin 6, CS → Pin 24, SDO → Pin 21, SDA → Pin 19, SCL → Pin 23" },
    { id: "pi_mpu", label: "MPU-6050 / MPU-9250 (I²C)", chip: "mpu9250", i2c: "i2c.1", axes: "x,y,z",
      wiring: "VCC → Pin 1, GND → Pin 9, SDA → Pin 3, SCL → Pin 5" },
  ],
  board: [
    { id: "board_adxl", label: "ADXL345", chip: "adxl345", axes: "x,y,z" },
    { id: "board_lis", label: "LIS2DW", chip: "lis2dw", axes: "x,y,z" },
    { id: "board_mpu", label: "MPU-6050 / MPU-9250 (I²C)", chip: "mpu9250", axes: "x,y,z" },
  ],
  probe: [
    { id: "beacon", label: "Beacon", name: "beacon" },
    { id: "probe_other", label: "Anderer (Name eintragen)", name: "" },
  ],
};

const MOUNTS = {
  move: { label: "Ein Sensor, wird umgesteckt", text: "Für X am Druckkopf, für Y am Bett – typisch für Bettschubser wie Ender 3, Prusa i3" },
  head: { label: "Ein Sensor bleibt am Druckkopf", text: "Das Bett fährt nicht in X/Y – z. B. CoreXY (Voron, Bambu-Bauart), Ender 5" },
  dual: { label: "Zwei Sensoren (Kopf und Bett)", text: "Beide Achsen in einem Rutsch, ohne Umstecken" },
};

function findPreset(conn, id) {
  return (ACCEL_PRESETS[conn] || []).find((p) => p.id === id) || (ACCEL_PRESETS[conn] || [])[0] || {};
}

const RX = {
  serial: /^\/dev\/serial\/by-(id|path)\/[\w.:\-+]+$/,
  pin: /^[!^~]*[\w.]+$/,
  mcu: /^[a-zA-Z_]\w{0,30}$/,
  chipName: /^[a-zA-Z_][\w ]{0,40}$/,
  axes: /^-?[xyz],-?[xyz],-?[xyz]$/,
};

function normAxes(a) { return String(a || "x,y,z").replace(/\s+/g, "").toLowerCase(); }

function validateShaper(conf) {
  const n = conf.mount === "dual" ? 2 : 1;
  if (!MOUNTS[conf.mount]) return "Bitte angeben, wo der Sensor sitzt.";
  if (!conf.sensors || conf.sensors.length < n) return "Bitte den zweiten Sensor angeben.";
  const sens = conf.sensors.slice(0, n);
  for (const [i, s] of sens.entries()) {
    const who = n === 2 ? (i ? "Sensor am Bett: " : "Sensor am Kopf: ") : "";
    if (!ACCEL_CONN[s.conn]) return who + "Anschluss wählen.";
    if (s.conn === "usb" && !RX.serial.test(s.serial || "")) return who + "USB-Gerät auswählen.";
    if (s.conn === "board") {
      if (!RX.mcu.test(s.mcu || "")) return who + "Name der Platine (MCU) angeben, z. B. mcu oder EBBCan.";
      const p = findPreset("board", s.preset);
      if (p.chip === "mpu9250") { if (!RX.pin.test(s.bus || "")) return who + "I²C-Bus angeben."; }
      else {
        if (!RX.pin.test(s.cs || "")) return who + "CS-Pin angeben.";
        const soft = [s.sclk, s.mosi, s.miso].filter(Boolean);
        if (!s.bus && soft.length !== 3) return who + "SPI-Bus oder alle drei Software-SPI-Pins angeben.";
        if (s.bus && soft.length) return who + "Entweder SPI-Bus oder Software-SPI-Pins – nicht beides.";
        if (![s.bus, ...soft].filter(Boolean).every((p) => RX.pin.test(p))) return who + "Ungültiger Pin-Name.";
      }
    }
    if (s.conn === "probe" && !RX.chipName.test(String(s.name || "").trim())) return who + "Namen des Sensors angeben (z. B. beacon).";
    if (s.conn !== "probe" && !RX.axes.test(normAxes(s.axes))) return who + "Ausrichtung (axes_map) muss so aussehen: x,y,z";
    if (s.conn !== "probe" && new Set(normAxes(s.axes).replace(/-/g, "").split(",")).size !== 3) return who + "Jede Achse darf in der Ausrichtung nur einmal vorkommen.";
  }
  if (n === 2) {
    if (sens.every((s) => s.conn === "pi")) return "Zwei Sensoren am Pi werden nicht unterstützt – einer davon per USB.";
    if (sens[0].conn === "usb" && sens[1].conn === "usb" && sens[0].serial === sens[1].serial) return "Kopf und Bett brauchen zwei verschiedene USB-Geräte.";
  }
  if (!conf.point || conf.point.length !== 3 || conf.point.some((v) => !Number.isFinite(+v))) return "Messpunkt (X, Y, Z) angeben.";
  return "";
}

/** Text für monolith_shaper.cfg */
function buildShaperCfg(conf) {
  const dual = conf.mount === "dual";
  const n = dual ? 2 : 1;
  const out = [
    "# Von monolithOS geschrieben – Kalibrierung → Input Shaper → Sensor einrichten.",
    "# Bitte in der App ändern; Handänderungen werden beim nächsten Speichern überschrieben.",
    META_PREFIX + JSON.stringify(conf),
    "",
    "[gcode_macro _MONOLITH_SHAPER]",
    `variable_mount: "${conf.mount}"`,
    `variable_active: ${conf.active ? "True" : "False"}`,
    "gcode:",
    "",
  ];
  if (!conf.active) {
    out.push("# Sensor ist gerade deaktiviert (abgesteckt). In der App: „Sensor anstecken und aktivieren“.", "");
    return out.join("\n");
  }
  const chips = [];
  const mcus = new Set();
  conf.sensors.slice(0, n).forEach((s, i) => {
    const role = dual ? (i ? "bett" : "kopf") : "";
    if (s.conn === "probe") { chips.push(String(s.name).trim()); return; }
    const p = findPreset(s.conn, s.preset);
    const type = p.chip || "adxl345";
    let mcu = "mcu";
    if (s.conn === "usb") mcu = dual ? "accel_" + role : "accel";
    else if (s.conn === "pi") mcu = "rpi";
    else mcu = s.mcu;
    const pin = (v) => (mcu === "mcu" ? v : `${mcu}:${v}`);
    if (!mcus.has(mcu)) {
      if (s.conn === "usb") out.push(`[mcu ${mcu}]`, `serial: ${s.serial}`, "restart_method: command", "");
      if (s.conn === "pi") out.push("[mcu rpi]", "serial: /tmp/klipper_host_mcu", "");
      mcus.add(mcu);
    }
    const section = dual ? `${type} ${role}` : type;
    out.push(`[${section}]`);
    if (type === "mpu9250") {
      out.push(`i2c_mcu: ${mcu}`, `i2c_bus: ${s.conn === "pi" ? p.i2c : s.bus}`);
    } else {
      const src = s.conn === "board" ? s : p;
      out.push(`cs_pin: ${pin(src.cs)}`);
      if (src.bus) out.push(`spi_bus: ${src.bus}`);
      else if (src.sclk) out.push(`spi_software_sclk_pin: ${pin(src.sclk)}`, `spi_software_mosi_pin: ${pin(src.mosi)}`, `spi_software_miso_pin: ${pin(src.miso)}`);
    }
    out.push(`axes_map: ${normAxes(s.axes)}`, "");
    chips.push(section);
  });
  out.push("[resonance_tester]");
  if (dual) out.push(`accel_chip_x: ${chips[0]}`, `accel_chip_y: ${chips[1]}`);
  else out.push(`accel_chip: ${chips[0]}`);
  const pt = conf.point.map((v) => +(+v).toFixed(1)).join(", ");
  out.push("probe_points:", `    ${pt}`, "");
  return out.join("\n");
}

function parseShaperMeta(text) {
  const line = String(text || "").split("\n").find((l) => l.startsWith(META_PREFIX));
  if (!line) return null;
  try { return JSON.parse(line.slice(META_PREFIX.length)); } catch (e) { return null; }
}

const CONFLICT_RX = /^\[(adxl345|lis2dw|lis3dh|mpu9250|mpu6050|mpu6500|icm20948|resonance_tester)(\s+[^\]]*)?\]/i;

/** Sensor-Abschnitte und input_shaper-Includes in printer.cfg auskommentieren. */
function commentOutConflicts(text) {
  const lines = String(text).split("\n");
  const removed = [];
  const mcuRefs = new Set();
  let inConflict = false, auto = false;
  const pass1 = lines.map((l) => {
    if (l.startsWith("#*#")) auto = true;
    if (auto) return l;
    const t = l.trim();
    if (/^\[include\s+input_shaper\//i.test(t)) { removed.push(t); inConflict = false; return "# " + l; }
    if (t.startsWith("[")) {
      inConflict = CONFLICT_RX.test(t);
      if (inConflict) { removed.push(t); return "# " + l; }
      return l;
    }
    if (inConflict && t && !t.startsWith("#")) {
      const m = /^(?:cs_pin|i2c_mcu|spi_software_\w+_pin)\s*[:=]\s*([A-Za-z_]\w*)(:|$)/.exec(t);
      if (m && (m[2] === ":" || /^i2c_mcu/.test(t))) mcuRefs.add(m[1]);
      return "# " + l;
    }
    return l;
  });
  // [mcu xyz], das nur von den entfernten Sensoren benutzt wurde (z. B. ein USB-Sensor).
  // Das Haupt-MCU und den Pi selbst (rpi/host) nie anfassen – die sind immer da.
  for (const keep of ["mcu", "rpi", "host"]) mcuRefs.delete(keep);
  const used = new Set();
  let cur = null; auto = false;
  for (const l of pass1) {
    if (l.startsWith("#*#")) auto = true;
    if (auto) break;
    const t = l.trim();
    if (t.startsWith("[")) { cur = t; continue; }
    if (!t || t.startsWith("#") || /^\[mcu/i.test(cur || "")) continue;
    const value = t.replace(/^[\w ]+[:=]\s*/, "");
    // benutzt als Pin-Präfix ("adxl:gpio9") oder als Wert ("sensor_mcu: adxl")
    for (const name of mcuRefs) if (new RegExp(`(^|[^\\w])${name}(:|\\s*$)`).test(value)) used.add(name);
  }
  inConflict = false; auto = false;
  const pass2 = pass1.map((l) => {
    if (l.startsWith("#*#")) auto = true;
    if (auto) return l;
    const t = l.trim();
    if (t.startsWith("[")) {
      const m = /^\[mcu\s+(\w+)\]/i.exec(t);
      inConflict = !!(m && mcuRefs.has(m[1]) && !used.has(m[1]));
      if (inConflict) { removed.push(t); return "# " + l; }
      return l;
    }
    if (inConflict && t && !t.startsWith("#")) return "# " + l;
    return l;
  });
  return { text: pass2.join("\n"), removed };
}

/** USB-Geräte, die als Sensor in Frage kommen (nicht das Drucker-Board). */
function usbCandidates(devices, usedSerials) {
  const used = new Set((usedSerials || []).filter(Boolean));
  return (devices || [])
    .map((d) => ({ path: d.path_by_id || d.device_path, name: d.device_name, product: d.product, manufacturer: d.manufacturer }))
    .filter((d) => d.path && /^\/dev\/serial\/by-id\//.test(d.path) && !used.has(d.path))
    .map((d) => Object.assign(d, { klipper: /klipper/i.test(d.path), rp2040: /rp2040/i.test(d.path) }))
    .sort((a, b) => (b.klipper - a.klipper) || a.path.localeCompare(b.path));
}

function defaultMount(kinematics) {
  return String(kinematics || "cartesian").toLowerCase() === "cartesian" ? "move" : "head";
}

if (typeof module !== "undefined") {
  module.exports = { ACCEL_PRESETS, MOUNTS, validateShaper, buildShaperCfg, parseShaperMeta, commentOutConflicts, usbCandidates, defaultMount, findPreset };
}

// ===================================================================== Oberfläche
class ShaperSetup {
  constructor(calib) {
    this.calib = calib;
    this.meta = null;          // Inhalt von monolith_shaper.cfg (falls von der App)
    this.loaded = false;
    this.devices = [];
    this.form = null;
    this.open = false;
  }

  q(sel) { return document.querySelector(sel); }

  async load() {
    try {
      const res = await App.authFetch(`/server/files/config/${SHAPER_FILE}?t=${Date.now()}`);
      const text = res.ok ? await res.text() : "";
      this.meta = res.ok ? parseShaperMeta(text) : null;
      // Datei passt nicht mehr zu dem, was die App heute schreiben würde (z. B. korrigierte Pins einer Vorlage)
      this.stale = false;
      if (this.meta) { try { this.stale = buildShaperCfg(this.meta).trim() !== text.trim(); } catch (e) { /* egal */ } }
    } catch (e) { this.meta = null; this.stale = false; }
    this.loaded = true;
  }

  cfg() { return (this.calib && this.calib.cfg) || {}; }

  defaults() {
    const c = this.cfg();
    const kin = (c.printer || {}).kinematics;
    const sx = c.stepper_x || {}, sy = c.stepper_y || {};
    const mid = (s, fb) => (s.position_max != null ? ((+s.position_min || 0) + +s.position_max) / 2 : fb);
    const blank = () => ({ conn: "usb", preset: "btt_adxl", serial: "", mcu: "mcu", cs: "", bus: "", sclk: "", mosi: "", miso: "", name: "beacon", axes: "x,y,z" });
    return {
      v: 1, active: true, portable: true, mount: defaultMount(kin),
      point: [+mid(sx, 110).toFixed(1), +mid(sy, 110).toFixed(1), 20],
      sensors: [blank(), Object.assign(blank(), { conn: "pi", preset: "pi_adxl" })],
    };
  }

  /** Kurzbeschreibung für die Karte */
  summary() {
    const m = this.meta;
    if (!m) return "";
    const n = m.mount === "dual" ? 2 : 1;
    const names = m.sensors.slice(0, n).map((s) => s.conn === "probe" ? (s.name || "Taster") : findPreset(s.conn, s.preset).label);
    return `${names.join(" + ")} · ${MOUNTS[m.mount].label}${m.active ? "" : " · gerade deaktiviert"}`;
  }

  toggle(force) {
    this.open = force != null ? force : !this.open;
    if (this.open && !this.form) this.form = JSON.parse(JSON.stringify(this.meta || this.defaults()));
    if (this.open) { this.form.active = true; this.scanUsb(); }
    this.render();
  }

  async scanUsb() {
    try {
      const r = await App.api.call("machine.peripherals.serial");
      const c = this.cfg();
      const used = Object.entries(c).filter(([k]) => /^mcu( |$)/.test(k) && !/^mcu accel/.test(k)).map(([, v]) => v.serial);
      this.devices = usbCandidates(r.serial_devices, used);
    } catch (e) { this.devices = []; }
    for (const s of this.form ? this.form.sensors : []) {
      if (s.conn === "usb" && !s.serial && this.devices.length) {
        const free = this.devices.find((d) => d.klipper && !this.form.sensors.some((o) => o !== s && o.serial === d.path));
        if (free) s.serial = free.path;
      }
    }
    this.render();
  }

  /** Kopfzeile in der Karte – darf oft aufgerufen werden (zerstört keine Eingaben). */
  renderHead() {
    const box = this.q("#shaper-setup");
    if (!box) return;
    this.q("#shaper-setup-sum").textContent = this.summary();
    const btn = this.q("#shaper-setup-btn");
    btn.textContent = this.open ? "Schließen" : this.meta ? "Sensor ändern" : "Sensor einrichten";
    btn.hidden = !App.can("admin");
    const act = this.q("#shaper-activate");
    act.hidden = !(this.meta && !this.meta.active) || !App.can("admin");
    const off = this.q("#shaper-deactivate");
    if (off) off.hidden = !(this.meta && this.meta.active && this.meta.portable) || !App.can("admin");
    const fix = this.q("#shaper-refresh");
    if (fix) fix.hidden = !(this.meta && this.stale) || !App.can("admin");
    box.hidden = !this.open;
  }

  render() {
    this.renderHead();
    const box = this.q("#shaper-setup");
    if (!box || !this.open) return;
    const f = this.form;
    const n = f.mount === "dual" ? 2 : 1;
    const radio = (name, val, cur, label, text) => `<label class="choice${val === cur ? " on" : ""}">
        <input type="radio" name="${name}" value="${val}" ${val === cur ? "checked" : ""}>
        <span><b>${escapeHtml(label)}</b><small>${escapeHtml(text)}</small></span></label>`;
    const sensorBlock = (s, i) => {
      const k = `sh${i}`;
      const presets = ACCEL_PRESETS[s.conn];
      const p = findPreset(s.conn, s.preset);
      let fields = "";
      if (s.conn === "usb") {
        const opts = this.devices.map((d) => `<option value="${escapeHtml(d.path)}" ${d.path === s.serial ? "selected" : ""}>${escapeHtml(d.path.replace("/dev/serial/by-id/", ""))}${d.klipper ? "" : " (ohne Klipper-Firmware?)"}</option>`).join("");
        fields = `<label class="field">USB-Gerät
            <span class="row tight"><select data-f="serial">${s.serial && !this.devices.some((d) => d.path === s.serial) ? `<option value="${escapeHtml(s.serial)}" selected>${escapeHtml(s.serial.replace("/dev/serial/by-id/", ""))} (nicht angesteckt)</option>` : ""}${opts || (s.serial ? "" : '<option value="">Kein USB-Gerät gefunden</option>')}</select>
            <button type="button" class="btn btn-small" data-scan>Neu suchen</button></span></label>
          ${this.devices.some((d) => d.klipper) ? "" : `<p class="muted small">Kein Sensor mit Klipper-Firmware gefunden. Neue Sensoren brauchen einmal Klipper-Firmware: <a href="#settings-firmware" data-go="settings-firmware">Firmware bauen</a>.</p>`}`;
      } else if (s.conn === "pi") {
        fields = `<p class="muted small">Verkabelung: ${escapeHtml(p.wiring || "")}${p.chip === "mpu9250" ? ". I²C muss am Pi eingeschaltet sein (macht das monolithOS-Image)." : ""}</p>`;
      } else if (s.conn === "board") {
        const mpu = p.chip === "mpu9250";
        fields = `<div class="form-grid">
            <label class="field">Platine (MCU-Name)<input data-f="mcu" value="${escapeHtml(s.mcu || "mcu")}" placeholder="mcu, EBBCan, sht36 …"></label>
            ${mpu ? `<label class="field">I²C-Bus<input data-f="bus" value="${escapeHtml(s.bus || "")}" placeholder="z. B. i2c1"></label>`
              : `<label class="field">CS-Pin<input data-f="cs" value="${escapeHtml(s.cs || "")}" placeholder="z. B. PB12"></label>
                 <label class="field">SPI-Bus <small>(oder Software-Pins)</small><input data-f="bus" value="${escapeHtml(s.bus || "")}" placeholder="z. B. spi2"></label>
                 <label class="field">SCLK<input data-f="sclk" value="${escapeHtml(s.sclk || "")}" placeholder="optional"></label>
                 <label class="field">MOSI<input data-f="mosi" value="${escapeHtml(s.mosi || "")}" placeholder="optional"></label>
                 <label class="field">MISO<input data-f="miso" value="${escapeHtml(s.miso || "")}" placeholder="optional"></label>`}
          </div><p class="muted small">Die Pins stehen in der Anleitung bzw. Beispiel-Config deiner Platine.</p>`;
      } else {
        fields = `<label class="field">Name des Sensors in Klipper<input data-f="name" value="${escapeHtml(s.name || "")}" placeholder="beacon"></label>`;
      }
      return `<fieldset class="sh-sensor" data-i="${i}">
          ${n === 2 ? `<legend>${i ? "Sensor am Bett (Y)" : "Sensor am Druckkopf (X)"}</legend>` : '<legend>Sensor</legend>'}
          <div class="choices">${Object.entries(ACCEL_CONN).map(([v, c]) => radio(`${k}-conn`, v, s.conn, c.label, c.text)).join("")}</div>
          ${presets.length > 1 ? `<label class="field">Modell<select data-f="preset">${presets.map((o) => `<option value="${o.id}" ${o.id === p.id ? "selected" : ""}>${escapeHtml(o.label)}</option>`).join("")}</select></label>` : ""}
          ${fields}
          ${s.conn !== "probe" ? `<details class="sh-adv"><summary>Ausrichtung (axes_map)</summary>
            <label class="field"><input data-f="axes" value="${escapeHtml(normAxes(s.axes))}" aria-label="axes_map"></label>
            <p class="muted small">Muss meist nicht von Hand geändert werden: „Sensor prüfen“ misst die Einbaulage und schlägt den Wert vor.</p></details>` : ""}
        </fieldset>`;
    };
    box.innerHTML = `
      <h3>Sensor einrichten</h3>
      <div class="sh-step"><p class="sh-q">Wo sitzt der Sensor beim Messen?</p>
        <div class="choices">${Object.entries(MOUNTS).map(([v, m]) => radio("sh-mount", v, f.mount, m.label, m.text)).join("")}</div></div>
      ${f.sensors.slice(0, n).map(sensorBlock).join("")}
      <div class="sh-step"><p class="sh-q">Messpunkt <span class="muted small">– Bettmitte, 20 mm hoch</span></p>
        <div class="row tight">${["X", "Y", "Z"].map((a, i) => `<label class="field inline">${a}<input type="number" step="0.1" data-pt="${i}" value="${f.point[i]}"></label>`).join("")}</div></div>
      ${f.mount !== "dual" && f.sensors[0].conn === "usb" ? `<label class="small"><input type="checkbox" id="sh-portable" ${f.portable ? "checked" : ""}>
        Sensor nur zum Messen anstecken – danach nimmt ihn die App wieder aus der Konfiguration, damit Klipper ohne ihn startet</label>` : ""}
      <p id="sh-msg" class="small"></p>
      <div class="row"><button class="btn btn-primary" id="sh-save">Speichern (Klipper startet neu)</button>
        ${this.meta ? '<button class="btn btn-ghost" id="sh-remove">Sensor entfernen</button>' : ""}</div>`;
    this.bindForm(box);
  }

  bindForm(box) {
    const f = this.form;
    box.querySelectorAll("input[name=sh-mount]").forEach((r) => (r.onchange = () => { f.mount = r.value; this.render(); }));
    box.querySelectorAll(".sh-sensor").forEach((fs) => {
      const s = f.sensors[+fs.dataset.i];
      fs.querySelectorAll(`input[type=radio]`).forEach((r) => (r.onchange = () => {
        s.conn = r.value; s.preset = ACCEL_PRESETS[s.conn][0].id;
        s.axes = ACCEL_PRESETS[s.conn][0].axes || "x,y,z";
        if (s.conn === "probe") s.name = ACCEL_PRESETS.probe[0].name;
        this.render();
      }));
      fs.querySelectorAll("[data-f]").forEach((el) => (el.onchange = () => {
        s[el.dataset.f] = el.value.trim();
        if (el.dataset.f === "preset") {
          const p = findPreset(s.conn, s.preset);
          if (p.axes) s.axes = p.axes;
          if (s.conn === "probe") s.name = p.name;
          this.render();
        }
      }));
      const scan = fs.querySelector("[data-scan]");
      if (scan) scan.onclick = () => this.scanUsb();
      const go = fs.querySelector("[data-go]");
      if (go) go.onclick = (e) => { e.preventDefault(); showTab(go.dataset.go); };
    });
    box.querySelectorAll("[data-pt]").forEach((el) => (el.onchange = () => { f.point[+el.dataset.pt] = parseFloat(el.value); }));
    const port = box.querySelector("#sh-portable");
    if (port) port.onchange = () => { f.portable = port.checked; };
    box.querySelector("#sh-save").onclick = () => this.save();
    const rm = box.querySelector("#sh-remove");
    if (rm) rm.onclick = () => this.remove();
  }

  msg(text, err) {
    const el = this.q("#sh-msg") || this.q("#shaper-msg");
    if (el) { el.textContent = text; el.classList.toggle("err-text", !!err); }
  }

  /** USB-Sensoren der Einstellung, die gerade nicht angesteckt sind (sonst startet Klipper nicht) */
  async missingUsb(conf) {
    const n = conf.mount === "dual" ? 2 : 1;
    const want = conf.sensors.slice(0, n).filter((s) => s.conn === "usb").map((s) => s.serial);
    if (!want.length) return [];
    let present;
    try {
      const r = await App.api.call("machine.peripherals.serial");
      present = new Set((r.serial_devices || []).map((d) => d.path_by_id).filter(Boolean));
    } catch (e) { return []; }          // Liste nicht abrufbar: nicht blockieren
    return want.filter((p) => !present.has(p));
  }

  async write(conf, fixPrinterCfg) {
    if (this.calib.printing()) throw new Error("Erst nach dem Druck – Klipper startet dabei neu.");
    if (conf.active && (await this.missingUsb(conf)).length) {
      throw new Error("Der USB-Sensor ist nicht angesteckt. Bitte an den Pi stecken – sonst startet Klipper nicht.");
    }
    await App.api.call("server.monolith.post_backups", { action: "create", label: "Vor Änderung des Beschleunigungssensors" }).catch(() => {});
    if (fixPrinterCfg) {
      const res = await App.authFetch(`/server/files/config/printer.cfg?t=${Date.now()}`);
      if (res.ok) {
        const r = commentOutConflicts(await res.text());
        if (r.removed.length) {
          if (!confirm(`In printer.cfg stehen schon Sensor-Einstellungen. Diese Abschnitte werden auskommentiert (eine Sicherung wurde angelegt):\n\n${r.removed.join("\n")}`)) throw new Error("Abgebrochen");
          await App.api.upload(new File([r.text], "printer.cfg", { type: "text/plain" }), null, "config", "");
        }
      }
    }
    await App.api.upload(new File([buildShaperCfg(conf)], SHAPER_FILE, { type: "text/plain" }), null, "config", "");
    this.meta = JSON.parse(JSON.stringify(conf));
    this.stale = false;
    await App.api.call("printer.restart").catch(() => {});
  }

  async save() {
    const conf = this.form;
    conf.sensors = conf.sensors.map((s) => Object.assign(s, { axes: normAxes(s.axes), name: String(s.name || "").trim() }));
    if (conf.mount === "dual" || conf.sensors[0].conn !== "usb") conf.portable = false;
    const err = validateShaper(conf);
    if (err) { this.msg(err, true); return; }
    conf.active = true;
    try {
      this.msg("Speichere …");
      await this.write(conf, true);
      this.open = false; this.form = null;
      App.toast("Sensor gespeichert – Klipper startet neu");
      this.render();
      this.calib.setShaperMsg("Klipper startet neu … danach „Sensor prüfen“.");
    } catch (e) { this.msg(e.message, true); }
  }

  async remove() {
    if (!confirm("Sensor aus der Konfiguration nehmen? Die Messwerte (Input Shaper) bleiben erhalten.")) return;
    try {
      if (this.calib.printing()) throw new Error("Erst nach dem Druck – Klipper startet dabei neu.");
      await App.api.call("server.monolith.post_backups", { action: "create", label: "Vor Entfernen des Beschleunigungssensors" }).catch(() => {});
      await App.api.call("server.files.delete_file", { path: "config/" + SHAPER_FILE });
      this.meta = null; this.open = false; this.form = null;
      await App.api.call("printer.restart").catch(() => {});
      App.toast("Sensor entfernt");
      this.render();
    } catch (e) { this.msg(e.message, true); }
  }

  /** Datei mit den aktuellen Vorlagen neu schreiben (z. B. nach korrigierten Pins) */
  async refreshFile() {
    if (!this.meta) return;
    const conf = JSON.parse(JSON.stringify(this.meta));
    if (conf.active && (await this.missingUsb(conf)).length) conf.active = false;   // abgesteckt: abgemeldet schreiben
    await this.write(conf, false);
    this.stale = false;
    this.render();
    App.toast("Sensor-Einstellungen aktualisiert – Klipper startet neu");
  }

  /** Portabler Sensor: an- und abmelden */
  async setActive(active) {
    if (!this.meta) return;
    const conf = Object.assign(JSON.parse(JSON.stringify(this.meta)), { active });
    await this.write(conf, false);
    this.render();
  }

  /** Ausrichtung aus der Prüfung übernehmen */
  async applyAxes(sensorIndex, axes) {
    const conf = JSON.parse(JSON.stringify(this.meta));
    conf.sensors[sensorIndex].axes = axes;
    await this.write(conf, false);
    App.toast("Ausrichtung übernommen – Klipper startet neu");
  }
}
