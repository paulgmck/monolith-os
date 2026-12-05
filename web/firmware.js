/* Firmware bauen: Klipper für das Drucker-Board oder einen USB-Sensor (RP2040).
 * Baut auf dem Pi aus ~/klipper (passt damit immer zur Klipper-Version) und bietet
 * die Datei zum Herunterladen an – mit Anleitung, wie sie aufs Board kommt. */
"use strict";

const FLASH_HELP = {
  sd_unique: [
    "microSD-Karte frisch formatieren (FAT32, Zuordnungseinheit 4096 Byte) und nur diese eine Datei draufkopieren. Der Name muss neu sein – das Board spielt keine Datei auf, deren Namen es schon kennt.",
    "USB-Kabel zum Pi abziehen (sonst startet das Board nicht neu). Drucker ausschalten, Karte einstecken, einschalten und 1 Minute warten.",
    "Drucker aus, Karte raus, USB wieder einstecken, Drucker an und unten „Klipper neu verbinden“ klicken.",
    "Kontrolle: Oben beim Drucker-Board steht jetzt die neue Version. Manche Boards (z. B. mit GD32-Chip) benennen die Datei nicht in .CUR um. Bleibt die alte Version stehen, wurde die Datei nicht übernommen – Karte neu formatieren und noch einmal versuchen.",
  ],
  sd_firmware: [
    "Datei als firmware.bin auf eine leere microSD-Karte kopieren (FAT32).",
    "Drucker ausschalten, Karte ins Board stecken, wieder einschalten und ca. 30 Sekunden warten.",
    "Auf der Karte heißt die Datei danach FIRMWARE.CUR – dann hat es geklappt.",
  ],
  uf2: [
    "Den kleinen Knopf am Sensor gedrückt halten und ihn per USB an deinen Computer stecken – es erscheint ein Laufwerk „RPI-RP2“.",
    "Die Datei klipper.uf2 auf das Laufwerk ziehen. Es verschwindet von selbst, fertig.",
    "Sensor an den Pi stecken und unter Kalibrierung → Input Shaper „Sensor einrichten“ wählen.",
  ],
};

/** "v0.12.0-345-gabc" -> "v0.12.0" */
function versionTag(v) { return String(v || "").split("-")[0]; }

class Firmware {
  constructor() {
    this.presets = [];
    this.status = { state: "idle", log: [] };
    this.mcus = [];            // [{name, version, constants}]
    this.hostVersion = "";
    this.selected = null;
    this.custom = null;        // eigene Kconfig-Zeilen (Text)
    this.loaded = false;
  }

  q(sel) { return document.querySelector(sel); }

  /** MCU-Versionen lesen – auch für die Glocke (passt die Firmware zu Klipper?) */
  async refreshMcus() {
    if (!App.api) return;
    try {
      const info = await App.api.call("printer.info");
      this.hostVersion = info.software_version || "";
      const list = (await App.api.call("printer.objects.list")).objects || [];
      const names = list.filter((n) => n === "mcu" || n.startsWith("mcu "));
      if (!names.length) { this.mcus = []; return; }
      const objs = {};
      names.forEach((n) => (objs[n] = ["mcu_version", "mcu_constants"]));
      const r = await App.api.call("printer.objects.query", { objects: objs });
      this.mcus = names.map((n) => ({ name: n === "mcu" ? "mcu" : n.slice(4), version: (r.status[n] || {}).mcu_version || "",
        constants: (r.status[n] || {}).mcu_constants || {} }));
    } catch (e) { /* Klipper nicht bereit */ }
    if (window.topMenus) topMenus.render();
  }

  /** Boards, deren Firmware nicht zur Klipper-Version passt (nur Versionssprung, nicht jeder Commit) */
  outdated() {
    const host = versionTag(this.hostVersion);
    if (!host) return [];
    return this.mcus.filter((m) => m.version && m.name !== "rpi" && versionTag(m.version) !== host);
  }

  async load() {
    try {
      const r = await App.api.call("server.monolith.get_firmware");
      this.presets = r.presets || [];
      this.status = r.status || this.status;
    } catch (e) {
      this.q("#fw-body").innerHTML = `<p class="muted">Firmware-Bau nicht verfügbar: ${escapeHtml(e.message)}</p>`;
      return;
    }
    await this.refreshMcus();
    if (!this.selected) this.selected = this.status.preset && this.presets.some((p) => p.id === this.status.preset) ? this.status.preset : this.suggest();
    this.loaded = true;
    this.render();
  }

  /** Vorlage passend zum Drucker-Board vorschlagen */
  suggest() {
    const main = this.mcus.find((m) => m.name === "mcu");
    const chip = String((main && main.constants.MCU) || "").toLowerCase();
    const serial = String((((window.printCtl && printCtl.cfg) || {}).mcu || {}).serial || "");
    const usb = /usb-Klipper/i.test(serial);
    const fits = this.presets.filter((p) => p.mcu && chip.startsWith(p.mcu));
    const best = fits.find((p) => (p.link === "usb") === usb) || fits[0];
    return (best || this.presets[0] || {}).id;
  }

  preset() { return this.presets.find((p) => p.id === this.selected); }

  render() {
    const body = this.q("#fw-body");
    if (!body || !this.loaded) return;
    const p = this.preset() || {};
    const sug = this.suggest();
    const st = this.status;
    const building = st.state === "building";
    const out = this.outdated();
    const mcuRows = this.mcus.map((m) => {
      const old = out.includes(m);
      return `<li><span><b>${escapeHtml(m.name === "mcu" ? "Drucker-Board" : m.name === "rpi" ? "Raspberry Pi (Linux-MCU)" : m.name)}</b>
          <span class="muted small">${escapeHtml(m.constants.MCU || "")}</span></span>
        <span class="mono small">${escapeHtml(m.version || "–")}</span>
        <span class="pill ${old ? "pill-warn" : "pill-ok"}">${old ? "älter als Klipper" : "passt"}</span></li>`;
    }).join("");
    const done = st.state === "done" && st.file;
    const doneFlash = st.flash || (this.presets.find((x) => x.id === st.preset) || {}).flash || "sd_firmware";
    body.innerHTML = `
      ${this.mcus.length ? `<ul class="fw-mcus">${mcuRows}</ul>
        <p class="muted small">Klipper auf dem Pi: <span class="mono">${escapeHtml(String(this.hostVersion || "–").replace(/-dirty$/, ""))}</span>${/-dirty$/.test(this.hostVersion) ? ' <span title="Klipper markiert sich als &quot;dirty&quot;, sobald eine Erweiterung in klippy/extras liegt – hier die von monolithOS. Das ist normal und hat keine Auswirkungen.">(mit monolithOS-Erweiterung)</span>' : ""}.
        ${out.length ? "Nach einem größeren Klipper-Update muss die Firmware auf dem Board neu gebaut und aufgespielt werden." : ""}</p>` : ""}
      <label class="field">Für welches Board?
        <select id="fw-preset" ${building ? "disabled" : ""}>${this.presets.map((x) => `<option value="${x.id}" ${x.id === p.id ? "selected" : ""}>${escapeHtml(x.label)}${x.id === sug ? " – passt zu deinem Drucker" : ""}</option>`).join("")}</select></label>
      <details class="fw-adv" ${this.custom != null ? "open" : ""}><summary>Eigene Einstellungen (wie make menuconfig)</summary>
        <textarea id="fw-config" rows="6" spellcheck="false" ${building ? "disabled" : ""}>${escapeHtml(this.custom != null ? this.custom : (p.config || []).join("\n"))}</textarea>
        <p class="muted small">Nur Zeilen der Form <code>CONFIG_…=…</code>. Was fehlt, ergänzt Klipper mit Standardwerten.
          ${this.custom != null ? '<button class="btn btn-small btn-ghost" id="fw-reset">Vorlage wiederherstellen</button>' : ""}</p></details>
      <div class="row"><button class="btn btn-primary" id="fw-build" ${building ? "disabled" : ""}>${building ? "Wird gebaut …" : "Firmware bauen"}</button>
        <span class="muted small">dauert auf dem Pi 1–3 Minuten</span></div>
      ${st.state !== "idle" ? `<pre class="fw-log" id="fw-log">${escapeHtml((st.log || []).slice(-80).join("\n"))}</pre>` : ""}
      ${st.state === "error" ? `<p class="err-text small">${escapeHtml(st.error || "Fehler beim Bauen")}</p>` : ""}
      ${done ? `<div class="fw-done">
          <div class="row"><button class="btn btn-primary" id="fw-download">Herunterladen: ${escapeHtml(st.file)}</button>
            <span class="muted small">${Math.round(st.size / 1024)} KB · gebaut ${escapeHtml(fmtDate(st.time))}</span></div>
          <ol class="fw-steps">${(FLASH_HELP[doneFlash] || FLASH_HELP.sd_firmware).map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ol>
          ${doneFlash !== "uf2" ? '<div class="row"><button class="btn" id="fw-restart">Aufgespielt – Klipper neu verbinden</button></div>' : ""}
        </div>` : ""}`;
    const log = this.q("#fw-log");
    if (log) log.scrollTop = log.scrollHeight;
    this.q("#fw-preset").onchange = (e) => { this.selected = e.target.value; this.custom = null; this.render(); };
    this.q("#fw-config").oninput = (e) => { this.custom = e.target.value; };
    const reset = this.q("#fw-reset");
    if (reset) reset.onclick = () => { this.custom = null; this.render(); };
    this.q("#fw-build").onclick = () => this.build();
    const dl = this.q("#fw-download");
    if (dl) dl.onclick = () => this.download();
    const rs = this.q("#fw-restart");
    if (rs) rs.onclick = () => App.api.call("printer.firmware_restart").then(() => App.toast("Klipper verbindet neu …")).catch((e) => App.toast(e.message, true));
  }

  async build() {
    const params = { action: "build", preset: this.selected };
    if (this.custom != null) params.config = this.custom.split("\n");
    try {
      this.status = { state: "building", preset: this.selected, log: [] };
      this.render();
      await App.api.call("server.monolith.post_firmware", params);
    } catch (e) {
      this.status = { state: "error", error: e.message, log: [] };
      this.render();
    }
  }

  /** Websocket: notify_monolith_firmware */
  onEvent(ev) {
    if (!ev) return;
    this.status.log = (this.status.log || []).concat(ev.line ? [ev.line] : []);
    if (/^== (Fertig|Fehler)/.test(ev.line || "")) { this.load(); return; }
    const log = this.q("#fw-log");
    if (log && !this.q("[data-widget=firmware]").classList.contains("sub-hidden")) {
      log.textContent = this.status.log.slice(-80).join("\n");
      log.scrollTop = log.scrollHeight;
    } else if (!log) this.render();
  }

  async download() {
    const name = this.status.file;
    try {
      const res = await App.authFetch("/server/files/monolith_firmware/" + encodeURIComponent(name));
      if (!res.ok) throw new Error("Download fehlgeschlagen (" + res.status + ")");
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { App.toast(e.message, true); }
  }
}
