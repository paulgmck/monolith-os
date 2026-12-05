/* Verwaltung: Konfiguration bearbeiten, Sicherungen, Diagnose-Paket,
 * Updates und Bettnetz-Karte. Nutzt window.App aus app.js. */
"use strict";

const SAVE_MARKER = "#*# <---------------------- SAVE_CONFIG ---------------------->";
const READ_ONLY = new Set(["moonraker.conf", "monolith_notify.conf", "monolith_macros.cfg"]);
const UPDATE_LABEL = {
  klipper: "Klipper (Firmware-Steuerung)", moonraker: "Moonraker (API-Dienst)",
  crowsnest: "Kamera-Dienst (crowsnest)", Spoolman: "Spulenverwaltung (Spoolman)",
  system: "Betriebssystem-Pakete", "monolith-os": "monolithOS",
};
const BACKUP_KIND = {
  good: ["Funktionierend", "pill-ok"], manuell: ["Manuell", ""],
  vor_wiederherstellung: ["Vor Wiederherstellung", "pill-warn"],
};

/** Prüft eine Klipper-Konfiguration auf typische Fehler, bevor sie gespeichert wird. */
function lintConfig(text) {
  const issues = [];
  const lines = text.split("\n");
  let section = null, sawMarker = false;
  const seen = {};
  lines.forEach((raw, n) => {
    const line = raw.replace(/\r$/, "");
    const no = n + 1;
    if (line.trim() === SAVE_MARKER) {
      if (sawMarker) issues.push({ level: "error", line: no, msg: "SAVE_CONFIG-Markierung kommt doppelt vor" });
      sawMarker = true; return;
    }
    if (sawMarker) {
      if (line.trim() && !line.startsWith("#*#")) {
        issues.push({ level: "error", line: no, msg: "Unter der SAVE_CONFIG-Markierung sind nur #*#-Zeilen erlaubt" });
      }
      return;
    }
    const t = line.trim();
    if (!t || t.startsWith("#") || t.startsWith(";")) return;
    if (t.startsWith("[")) {
      if (!/^\[[^\[\]]+\]\s*([#;].*)?$/.test(t)) { issues.push({ level: "error", line: no, msg: "Ungültige Sektion: " + t }); return; }
      section = t.slice(1, t.indexOf("]")).trim();
      seen[section] = seen[section] || {};
      return;
    }
    if (/^\s/.test(line)) {
      if (!section) issues.push({ level: "error", line: no, msg: "Eingerückte Zeile außerhalb einer Sektion" });
      return;                                    // Fortsetzung, z. B. gcode:
    }
    const m = /^([A-Za-z0-9_.\-]+)\s*[:=]/.exec(t);
    if (!m) { issues.push({ level: "error", line: no, msg: "Zeile ist weder „name: wert“ noch Kommentar: " + t.slice(0, 40) }); return; }
    if (!section) { issues.push({ level: "error", line: no, msg: `„${m[1]}“ steht vor der ersten [Sektion]` }); return; }
    const key = m[1].toLowerCase();
    if (seen[section][key]) issues.push({ level: "warn", line: no, msg: `„${key}“ kommt in [${section}] doppelt vor (Zeile ${seen[section][key]}) – der spätere Wert gilt` });
    seen[section][key] = no;
    if (/\t/.test(line)) issues.push({ level: "warn", line: no, msg: "Tabulator gefunden – besser Leerzeichen verwenden" });
  });
  return issues;
}

const SERVICE_INFO = {
  klipper: { label: "Klipper", text: "Druckersteuerung" },
  moonraker: { label: "Moonraker", text: "Schnittstelle zur App" },
  crowsnest: { label: "Kamera", text: "Kamerabild (crowsnest)" },
  Spoolman: { label: "Spulenverwaltung", text: "Filament-Datenbank" },
  "klipper-mcu": { label: "Pi-Sensor", text: "Pi als Zusatz-MCU (Beschleunigungssensor)" },
  nginx: { label: "Webserver", text: "liefert die App aus" },
};

function serviceWord(st) {
  const a = st.active_state, sub = st.sub_state;
  if (a === "active") return ["pill-ok", "läuft"];
  if (a === "activating" || a === "reloading") return ["pill-warn", "startet …"];
  if (a === "deactivating") return ["pill-warn", "stoppt …"];
  if (a === "failed") return ["pill-off", "Fehler"];
  if (a === "inactive") return ["", "gestoppt"];
  return ["", sub || a || "–"];
}

class AdminTools {
  constructor() {
    this.file = null;
    this.original = "";
    this.updating = false;
    this.bind();
  }
  q(s) { return document.querySelector(s); }

  bind() {
    this.q("#cfg-file").onchange = () => this.openFile(this.q("#cfg-file").value);
    this.q("#cfg-text").oninput = () => this.markDirty();
    this.q("#cfg-text").onkeydown = (e) => {        // Tab fügt Leerzeichen ein
      if (e.key === "Tab") {
        e.preventDefault();
        const ta = e.target, s = ta.selectionStart;
        ta.setRangeText("    ", s, ta.selectionEnd, "end");
        this.markDirty();
      }
    };
    this.q("#cfg-check").onclick = () => this.showLint();
    this.q("#cfg-revert").onclick = () => { this.q("#cfg-text").value = this.original; this.markDirty(); };
    this.q("#cfg-save").onclick = () => this.save();
    this.q("#backup-now").onclick = () => this.createBackup();
    this.q("#diag-run").onclick = () => this.diagnostics();
    this.q("#svc-refresh").onclick = () => this.loadServices();
    this.q("#slicer-show").onclick = () => this.toggleKey();
    this.q("#slicer-new").onclick = () => this.newKey();
    document.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = () => this.copy(b.dataset.copy)));
    this.q("#svc-reboot").onclick = () => this.machine("reboot");
    this.q("#svc-shutdown").onclick = () => this.machine("shutdown");
    this.q("#upd-refresh").onclick = () => this.refreshUpdates(true);
    this.q("#upd-all").onclick = () => this.upgrade(null);
    this.q("#mesh-run").onclick = () => this.runMesh();
    this.q("#mesh-save").onclick = () => this.saveMesh();
    this.q("#mesh-table-toggle").onclick = () => {
      const t = this.q("#mesh-table"); t.hidden = !t.hidden;
      this.q("#mesh-table-toggle").textContent = t.hidden ? "Als Tabelle" : "Tabelle ausblenden";
    };
    this.meshMap = new BedMeshMap(this.q("#mesh-map"));
  }

  // ================================================================ Slicer-Verbindung
  async loadSlicer() {
    const host = location.host && !/^(localhost|127\.)/.test(location.hostname) ? location.host : "monolith.local";
    this.q("#slicer-url").textContent = `http://${host}`;
    try {
      this.apiKey = await App.api.call("access.get_api_key");
    } catch (e) { this.apiKey = ""; }
    this.renderKey();
  }

  renderKey() {
    const el = this.q("#slicer-key");
    el.textContent = !this.apiKey ? "–" : this.showKey ? this.apiKey : "•".repeat(12);
    this.q("#slicer-show").textContent = this.showKey ? "Verbergen" : "Anzeigen";
  }

  toggleKey() { this.showKey = !this.showKey; this.renderKey(); }

  async newKey() {
    if (!confirm("Neuen API-Schlüssel erzeugen? Der alte funktioniert danach nicht mehr – Slicer neu einrichten.")) return;
    try {
      this.apiKey = await App.api.call("access.post_api_key");
      this.showKey = true;
      this.renderKey();
      App.toast("Neuer API-Schlüssel erzeugt");
    } catch (e) { App.toast(e.message, true); }
  }

  async copy(sel) {
    const text = sel === "#slicer-key" ? this.apiKey : this.q(sel).textContent;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {            // http:// ohne sicheren Kontext: Fallback
      const ta = document.createElement("textarea");
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); } catch (e2) { /* egal */ }
      ta.remove();
    }
    App.toast("Kopiert");
  }

  // ================================================================ Dienste
  async loadServices() {
    try {
      const r = await App.api.call("machine.system_info");
      const si = (r && r.system_info) || {};
      this.services = si.available_services || [];
      this.svcState = Object.assign({}, si.service_state || {});
    } catch (e) { this.services = []; this.svcError = e.message; }
    this.renderServices();
    if (window.topMenus) topMenus.render();
  }

  onServiceState(changes) {
    if (!this.svcState) return;
    for (const [name, st] of Object.entries(changes || {})) this.svcState[name] = Object.assign({}, this.svcState[name], st);
    this.renderServices();
  }

  renderServices() {
    const ul = this.q("#svc-list");
    if (!this.services || !this.services.length) {
      ul.innerHTML = `<li class="muted">${escapeHtml(this.svcError || "Keine Dienste freigegeben (moonraker.asvc).")}</li>`;
      return;
    }
    const order = Object.keys(SERVICE_INFO);
    const list = this.services.slice().sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
    ul.innerHTML = list.map((name) => {
      const info = SERVICE_INFO[name] || { label: name, text: "" };
      const st = (this.svcState || {})[name] || {};
      const [pill, word] = serviceWord(st);
      const running = st.active_state === "active";
      const self = name === "moonraker";
      return `<li data-svc="${escapeHtml(name)}">
        <div class="svc-name"><b>${escapeHtml(info.label)}</b><span class="muted small">${escapeHtml(info.text)} · <span class="mono">${escapeHtml(name)}</span></span></div>
        <span class="pill ${pill}">${word}</span>
        <div class="svc-actions">
          <button class="btn btn-small" data-svc-do="restart">Neu starten</button>
          ${self ? "" : running ? '<button class="btn btn-small btn-ghost" data-svc-do="stop">Stoppen</button>'
                                : '<button class="btn btn-small btn-ghost" data-svc-do="start">Starten</button>'}
        </div></li>`;
    }).join("");
    ul.querySelectorAll("[data-svc-do]").forEach((b) => {
      b.onclick = () => this.serviceAction(b.closest("li").dataset.svc, b.dataset.svcDo);
    });
  }

  async serviceAction(name, action) {
    const info = SERVICE_INFO[name] || { label: name };
    const st = (App.state.print_stats || {}).state;
    const printing = st === "printing" || st === "paused";
    if (printing && (name === "klipper" || (name === "klipper-mcu"))) {
      if (!confirm(`Es läuft ein Druck. ${info.label} ${action === "stop" ? "stoppen" : "neu starten"} bricht ihn ab.\n\nTrotzdem?`)) return;
    } else if (action === "stop" && !confirm(`${info.label} stoppen?`)) return;
    if (name === "moonraker") App.toast("Moonraker startet neu – die App verbindet sich gleich wieder.");
    try {
      await App.api.call(`machine.services.${action}`, { service: name });
      if (name !== "moonraker") App.toast(`${info.label}: ${action === "restart" ? "wird neu gestartet" : action === "stop" ? "gestoppt" : "gestartet"}`);
    } catch (e) {
      if (name !== "moonraker") App.toast(e.message, true);
    }
  }

  machine(what) {
    const text = what === "reboot"
      ? "Raspberry Pi neu starten? Die App ist etwa eine Minute nicht erreichbar."
      : "Raspberry Pi herunterfahren? Danach nur durch Aus- und Einstecken wieder einschalten.";
    const st = (App.state.print_stats || {}).state;
    if (st === "printing" || st === "paused") { App.toast("Erst den Druck beenden.", true); return; }
    if (!confirm(text)) return;
    App.api.call(`machine.${what}`).catch(() => {});
    App.toast(what === "reboot" ? "Pi startet neu …" : "Pi fährt herunter …");
  }

  // ================================================================ Konfiguration
  async loadFiles() {
    try {
      const files = await App.api.call("server.files.list", { root: "config" });
      const names = files.map((f) => f.path)
        .filter((p) => /\.(cfg|conf)$/.test(p) && !/\.bak/.test(p) && !/-\d{8}_\d{6}\.cfg$/.test(p))
        .sort((a, b) => (a === "printer.cfg" ? -1 : b === "printer.cfg" ? 1 : a.localeCompare(b)));
      const sel = this.q("#cfg-file");
      const cur = this.file || "printer.cfg";
      sel.innerHTML = names.map((n) => `<option ${n === cur ? "selected" : ""}>${escapeHtml(n)}</option>`).join("");
      if (!this.file && names.length) this.openFile(sel.value);
    } catch (e) { /* kein Zugriff */ }
    this.loadBackups();
  }

  async fetchText(path) {
    const res = await App.authFetch(`/server/files/config/${path.split("/").map(encodeURIComponent).join("/")}?t=${Date.now()}`);
    if (!res.ok) throw new Error("Datei nicht lesbar (" + res.status + ")");
    return res.text();
  }

  async openFile(path) {
    if (this.isDirty() && !confirm("Ungespeicherte Änderungen verwerfen?")) { this.q("#cfg-file").value = this.file; return; }
    try {
      const text = await this.fetchText(path);
      this.file = path; this.original = text;
      const ta = this.q("#cfg-text");
      ta.value = text;
      const ro = READ_ONLY.has(path);
      ta.readOnly = ro;
      this.q("#cfg-ro").hidden = !ro;
      this.q("#cfg-save").disabled = ro;
      this.q("#cfg-issues").innerHTML = "";
      this.markDirty();
    } catch (e) { App.toast(e.message, true); }
  }

  isDirty() { return this.file && this.q("#cfg-text").value !== this.original; }
  markDirty() {
    const lines = this.q("#cfg-text").value.split("\n").length;
    this.q("#cfg-status").textContent = (this.isDirty() ? "● Geändert · " : "") + `${lines} Zeilen`;
    this.q("#cfg-revert").disabled = !this.isDirty();
  }

  showLint() {
    const issues = lintConfig(this.q("#cfg-text").value);
    const box = this.q("#cfg-issues");
    if (!issues.length) { box.innerHTML = '<p class="ok-text small">Keine Auffälligkeiten gefunden. Ob alle Werte stimmen, zeigt erst der Neustart.</p>'; return issues; }
    box.innerHTML = "<ul class='issues'>" + issues.map((i) =>
      `<li class="${i.level === "error" ? "err-text" : "warn-text"}"><button class="linkish" data-line="${i.line}">Zeile ${i.line}</button> ${escapeHtml(i.msg)}</li>`).join("") + "</ul>";
    box.querySelectorAll("[data-line]").forEach((b) => (b.onclick = () => this.gotoLine(+b.dataset.line)));
    return issues;
  }

  gotoLine(n) {
    const ta = this.q("#cfg-text");
    const lines = ta.value.split("\n");
    const start = lines.slice(0, n - 1).join("\n").length + (n > 1 ? 1 : 0);
    ta.focus();
    ta.setSelectionRange(start, start + (lines[n - 1] || "").length);
    ta.scrollTop = Math.max(0, (n - 5) * 18);
  }

  printing() { const s = (App.state.print_stats || {}).state; return s === "printing" || s === "paused"; }

  async save() {
    if (!this.file || READ_ONLY.has(this.file)) return;
    if (this.printing()) { App.toast("Während eines Drucks nicht möglich – Klipper müsste neu starten.", true); return; }
    const issues = this.showLint();
    if (issues.some((i) => i.level === "error")) { App.toast("Bitte zuerst die rot markierten Fehler beheben.", true); return; }
    const text = this.q("#cfg-text").value;
    this.setCfgMsg("Sichere bisherige Version …");
    try {
      await App.api.call("server.monolith.post_backups", { action: "create", label: "Vor Bearbeitung von " + this.file });
      const dir = this.file.includes("/") ? this.file.slice(0, this.file.lastIndexOf("/")) : "";
      const name = this.file.split("/").pop();
      await App.api.upload(new File([text], name, { type: "text/plain" }), null, "config", dir);
      this.original = text; this.markDirty();
      this.setCfgMsg("Gespeichert – Klipper startet neu und prüft die Konfiguration …");
      await this.restartAndCheck();
    } catch (e) { this.setCfgMsg(e.message, "err"); }
    this.loadBackups();
  }

  async restartAndCheck() {
    await App.api.call("printer.firmware_restart").catch(() => {});
    const deadline = Date.now() + 40000;
    await new Promise((r) => setTimeout(r, 2500));
    while (Date.now() < deadline) {
      let st = "";
      try { st = (await App.api.call("server.info")).klippy_state; } catch (e) { /* Neustart */ }
      if (st === "ready") { this.setCfgMsg("Klipper läuft mit der neuen Konfiguration ✓", "ok"); return true; }
      if (st === "error" || st === "shutdown") {
        let msg = "";
        try { msg = (await App.api.call("printer.info")).state_message; } catch (e) { /* egal */ }
        this.setCfgMsg("Klipper startet nicht: " + msg, "err", true);
        return false;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    this.setCfgMsg("Keine Rückmeldung von Klipper – Status oben prüfen.", "err", true);
    return false;
  }

  setCfgMsg(text, kind, offerRestore) {
    const el = this.q("#cfg-msg");
    el.textContent = text;
    el.className = kind === "ok" ? "ok-text small" : kind === "err" ? "err-text small" : "muted small";
    this.q("#cfg-restore-good").hidden = !offerRestore;
  }

  // ================================================================ Sicherungen
  async loadBackups() {
    const ul = this.q("#backups");
    try {
      const r = await App.api.call("server.monolith.get_backups");
      this.lastGood = r.last_good;
      ul.innerHTML = r.backups.length ? "" : '<li class="muted">Noch keine Sicherung – sie entsteht beim nächsten erfolgreichen Klipper-Start.</li>';
      for (const b of r.backups.slice(0, 12)) {
        const [label, cls] = BACKUP_KIND[b.kind] || [b.kind, ""];
        const li = document.createElement("li");
        li.innerHTML = `<div class="job-main"><span class="name">${new Date(b.time * 1000).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
          <span class="muted small"></span></div><span class="pill ${cls}">${label}${b.id === r.last_good ? " · zuletzt" : ""}</span>`;
        li.querySelector(".muted").textContent = (b.label ? b.label + " · " : "") + `${(b.files || []).length} Dateien`;
        const btn = document.createElement("button");
        btn.className = "btn btn-small"; btn.textContent = "Wiederherstellen";
        btn.onclick = () => this.restore(b.id, label);
        li.appendChild(btn);
        ul.appendChild(li);
      }
      document.querySelectorAll("[data-restore-good]").forEach((b) => (b.hidden = !this.lastGood || !App.can("admin")));
    } catch (e) {
      ul.innerHTML = '<li class="muted">Sicherungen nicht verfügbar (MonolithONE-Moonraker-Komponente fehlt?)</li>';
    }
  }

  async createBackup() {
    try {
      const r = await App.api.call("server.monolith.post_backups", { action: "create", label: "Von Hand" });
      App.toast(r.created ? "Sicherung erstellt" : "Nichts zu sichern");
      this.loadBackups();
    } catch (e) { App.toast(e.message, true); }
  }

  async restore(id, label) {
    if (this.printing()) { App.toast("Während eines Drucks nicht möglich.", true); return; }
    if (!confirm(`Sicherung „${label}“ wiederherstellen?\nDer aktuelle Stand wird vorher automatisch gesichert. Klipper startet danach neu.`)) return;
    try {
      const r = await App.api.call("server.monolith.post_backups", { action: "restore", id });
      App.toast(`${r.restored.length} Dateien wiederhergestellt – Klipper startet neu`);
      this.file = null;
      await this.restartAndCheck();
      this.loadFiles();
    } catch (e) { App.toast(e.message, true); }
  }

  async restoreLastGood() {
    if (!this.lastGood) await this.loadBackups();
    if (!this.lastGood) { App.toast("Keine funktionierende Sicherung vorhanden.", true); return; }
    await this.restore(this.lastGood, "Letzte funktionierende Version");
  }

  // ================================================================ Diagnose
  async diagnostics() {
    const btn = this.q("#diag-run");
    btn.disabled = true;
    this.q("#diag-msg").textContent = "Erstelle Paket …";
    try {
      const r = await App.api.call("server.monolith.diagnostics");
      const bin = atob(r.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
      const a = document.createElement("a");
      a.href = url; a.download = r.filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      this.q("#diag-msg").textContent = `${r.filename} (${Math.round(r.size / 1024)} KB) heruntergeladen.`;
    } catch (e) {
      this.q("#diag-msg").textContent = "Fehler: " + e.message;
    } finally { btn.disabled = false; }
  }

  // ================================================================ Updates
  async refreshUpdates(remote) {
    const ul = this.q("#updates");
    if (remote) {
      ul.innerHTML = '<li class="muted">Suche nach Updates … (kann bis zu einer Minute dauern)</li>';
      try { await App.api.call("machine.update.refresh", {}); } catch (e) { App.toast(e.message, true); }
    }
    try {
      const r = await App.api.call("machine.update.status", {});
      this.renderUpdates(r);
    } catch (e) { ul.innerHTML = '<li class="muted">Update-Status nicht verfügbar: ' + escapeHtml(e.message) + "</li>"; }
  }

  updateState(name, v) {
    if (name === "system") return v.package_count ? ["upd", `${v.package_count} Pakete`] : ["ok", "Aktuell"];
    if (v.is_valid === false || v.corrupt) return ["err", "Fehler"];
    if (v.is_dirty) return ["warn", "Lokal verändert"];
    const behind = v.commits_behind_count || (v.commits_behind || []).length;
    if (behind || (v.remote_version && v.version && v.remote_version !== "?" && v.remote_version !== v.version)) return ["upd", "Update verfügbar"];
    return ["ok", "Aktuell"];
  }

  renderUpdates(r) {
    const ul = this.q("#updates");
    const info = r.version_info || {};
    if (info["monolith-os"]) setInstalledVersion(info["monolith-os"].version);
    ul.innerHTML = "";
    let anyUpdate = false;
    this.updateCount = 0;
    const order = ["monolith-os", "klipper", "moonraker", "system", "crowsnest", "Spoolman"];
    const names = Object.keys(info).sort((a, b) => (order.indexOf(a) + 99 * (order.indexOf(a) < 0)) - (order.indexOf(b) + 99 * (order.indexOf(b) < 0)));
    for (const name of names) {
      const v = info[name];
      const [state, label] = this.updateState(name, v);
      if (state === "upd") { anyUpdate = true; this.updateCount++; }
      const cls = { ok: "pill-ok", upd: "pill-warn", warn: "pill-warn", err: "pill-off" }[state];
      const ver = name === "system" ? "" : `${v.version || "?"}${state === "upd" && v.remote_version ? " → " + v.remote_version : ""}`;
      const li = document.createElement("li");
      li.innerHTML = `<div class="job-main"><span class="name"></span><span class="muted small mono"></span></div><span class="pill ${cls}">${label}</span>`;
      li.querySelector(".name").textContent = UPDATE_LABEL[name] || name;
      const warn = (v.warnings || [])[0] || (v.anomalies || [])[0] || "";
      li.querySelector(".mono").textContent = ver + (warn ? (ver ? " · " : "") + warn : "");
      if (state === "upd") {
        const b = document.createElement("button");
        b.className = "btn btn-small"; b.textContent = "Aktualisieren";
        b.onclick = () => this.upgrade(name);
        li.appendChild(b);
      }
      // Lokal verändert / kaputt: Moonraker aktualisiert dann nicht mehr -> reparieren anbieten
      // Klipper selbst hängt "-dirty" schon wegen unserer Erweiterung in klippy/extras an –
      // maßgeblich ist hier nur, was der Update-Manager meldet
      const dirty = /dirty/.test(String(v.version || "") + String(v.full_version_string || ""));
      if ((state === "warn" || state === "err" || dirty) && name !== "system") {
        const b = document.createElement("button");
        b.className = "btn btn-small"; b.textContent = "Reparieren";
        b.title = "Setzt den Programmstand auf die offizielle Version zurück";
        b.onclick = () => this.repoAction(name, "recover");
        li.appendChild(b);
      }
      // Nach einem Update: zurück zur vorigen Version, falls die neue Probleme macht
      if (state !== "upd" && v.rollback_version && v.version && v.rollback_version !== v.version && name !== "system") {
        const b = document.createElement("button");
        b.className = "btn btn-small btn-ghost"; b.textContent = "Vorige Version";
        b.title = `Zurück zu ${v.rollback_version}`;
        b.onclick = () => this.repoAction(name, "rollback", v.rollback_version);
        li.appendChild(b);
      }
      ul.appendChild(li);
    }
    if (!names.length) ul.innerHTML = '<li class="muted">Keine Einträge im Update-Manager.</li>';
    this.q("#upd-all").disabled = !anyUpdate || r.busy;
    if (window.topMenus) topMenus.render();
    this.q("#upd-busy").hidden = !r.busy;
  }

  async upgrade(name) {
    if (this.printing()) { App.toast("Updates sind während eines Drucks gesperrt.", true); return; }
    const what = name ? (UPDATE_LABEL[name] || name) : "alle Komponenten";
    if (!confirm(`${what} jetzt aktualisieren?\nDienste starten dabei neu, die App verbindet sich danach selbst wieder.`)) return;
    const log = this.q("#upd-log");
    log.hidden = false; log.textContent = "";
    this.updating = true;
    try {
      await App.api.call("machine.update.upgrade", name ? { name } : {});
      log.textContent += "Fertig.\n";
    } catch (e) {
      if (!/getrennt|disconnect/i.test(e.message)) log.textContent += "Fehler: " + e.message + "\n";
      else log.textContent += "Verbindung kurz unterbrochen (Dienst startet neu) …\n";
    } finally {
      this.updating = false;
      setTimeout(() => this.refreshUpdates(false), 2000);
    }
  }

  /** recover: lokale Änderungen verwerfen; rollback: vorige Version */
  async repoAction(name, action, version) {
    if (this.printing()) { App.toast("Während eines Drucks gesperrt.", true); return; }
    const label = UPDATE_LABEL[name] || name;
    const text = action === "rollback"
      ? `${label} auf die vorige Version ${version} zurücksetzen?\nDienste starten dabei neu.`
      : `${label} reparieren?\nLokale Änderungen an den Programmdateien gehen dabei verloren (deine Konfiguration und Drucke nicht). Dienste starten neu.`;
    if (!confirm(text)) return;
    const log = this.q("#upd-log");
    log.hidden = false; log.textContent = "";
    this.updating = true;
    try {
      await App.api.call(`machine.update.${action}`, { name });
      log.textContent += "Fertig.\n";
    } catch (e) {
      if (!/getrennt|disconnect/i.test(e.message)) log.textContent += "Fehler: " + e.message + "\n";
      else log.textContent += "Verbindung kurz unterbrochen (Dienst startet neu) …\n";
    } finally {
      this.updating = false;
      setTimeout(() => this.refreshUpdates(false), 2000);
    }
  }

  onUpdateResponse(p) {
    if (!p) return;
    const log = this.q("#upd-log");
    log.hidden = false;
    log.textContent += (p.application ? `[${p.application}] ` : "") + p.message + "\n";
    log.scrollTop = log.scrollHeight;
    if (p.complete) setTimeout(() => this.refreshUpdates(false), 1500);
  }

  // ================================================================ Bettnetz
  currentMesh() {
    const bm = App.state.bed_mesh || {};
    if (bm.probed_matrix && bm.probed_matrix.length && bm.probed_matrix[0].length) {
      return { matrix: bm.probed_matrix, min: bm.mesh_min, max: bm.mesh_max, name: bm.profile_name || "aktuell" };
    }
    const prof = (bm.profiles || {})["default"];
    if (prof && prof.points && prof.points.length) {
      const mp = prof.mesh_params || {};
      return { matrix: prof.points, min: [mp.min_x, mp.min_y], max: [mp.max_x, mp.max_y], name: "default (gespeichert)" };
    }
    return null;
  }

  renderMesh() {
    if (this.q("#tab-calib").hidden) return;
    const mesh = this.currentMesh();
    const has = !!mesh;
    this.q("#mesh-empty").hidden = has;
    this.q("#mesh-body").hidden = !has;
    if (!has) return;
    const key = JSON.stringify(mesh.matrix);
    if (key === this._meshKey) return;
    this._meshKey = key;
    this.meshMap.set(mesh);
    const screwsCfg = (typeof calib !== "undefined" && calib && calib.cfg && calib.cfg.bed_screws) || {};
    const screws = [];
    for (let n = 1; n <= 8; n++) {
      const pos = screwsCfg["screw" + n];
      if (pos) screws.push({ name: screwsCfg[`screw${n}_name`] || `Schraube ${n}`, x: pos[0], y: pos[1] });
    }
    const a = meshAnalysis(mesh, screws);
    this.q("#mesh-name").textContent = mesh.name;
    this.q("#mesh-range").textContent = a.range.toFixed(3).replace(".", ",") + " mm";
    this.q("#mesh-min").textContent = fmtMm(a.min) + " mm";
    this.q("#mesh-max").textContent = fmtMm(a.max) + " mm";
    const verdict = a.range < 0.15 ? ["Sehr eben", "pill-ok"] : a.range < 0.3 ? ["Gut – Klipper gleicht aus", "pill-ok"] : a.range < 0.6 ? ["Nachjustieren empfohlen", "pill-warn"] : ["Deutlich schief – Schrauben einstellen", "pill-off"];
    const v = this.q("#mesh-verdict"); v.textContent = verdict[0]; v.className = "pill " + verdict[1];
    const ul = this.q("#mesh-advice");
    ul.innerHTML = a.advice.length ? "" : '<li class="muted">Keine Bettschrauben in der Konfiguration ([bed_screws]).</li>';
    for (const ad of a.advice) {
      const li = document.createElement("li");
      li.innerHTML = ad.ok ? `<b></b> passt (${fmtMm(ad.delta, 2)} mm)` :
        `<b></b> ${ad.delta > 0 ? "absenken" : "anheben"} um ${Math.abs(ad.delta).toFixed(2).replace(".", ",")} mm <span class="muted">(ca. ${turnsText(ad.turns)})</span>`;
      li.querySelector("b").textContent = /^\d+$/.test(ad.name) ? `Schraube ${ad.name}` : ad.name;
      ul.appendChild(li);
    }
    // Tabellenansicht (Barrierefreiheit)
    const rows = mesh.matrix.length;
    this.q("#mesh-table").innerHTML = "<table class='shaper-table'><tbody>" +
      mesh.matrix.slice().reverse().map((r, k) => `<tr><th>${k === 0 ? "hinten" : k === rows - 1 ? "vorne" : ""}</th>${r.map((x) => `<td>${x.toFixed(3).replace(".", ",")}</td>`).join("")}</tr>`).join("") +
      "</tbody></table>";
  }

  async runMesh() {
    if (this.printing()) { App.toast("Während eines Drucks nicht möglich.", true); return; }
    this.q("#mesh-run").disabled = true;
    try { await App.api.gcode("MONOLITH_MESH"); App.toast("Bett vermessen"); }
    catch (e) { App.toast(e.message, true); }
    finally { this.q("#mesh-run").disabled = false; this._meshKey = null; this.renderMesh(); }
  }

  async saveMesh() {
    try {
      await App.api.gcode("BED_MESH_PROFILE SAVE=default");
      await App.api.gcode("SAVE_CONFIG").catch((e) => { if (!/disconnect|shutdown|restart|getrennt/i.test(e.message)) throw e; });
      App.toast("Bettnetz gespeichert – Klipper startet kurz neu");
    } catch (e) { App.toast(e.message, true); }
  }
}

window.AdminTools = AdminTools;
window.lintConfig = lintConfig;
