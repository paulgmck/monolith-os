/* monolithOS – mehrere Drucker: Liste und Umschalten (Kopfleiste), Seite „Alle Drucker",
 * weitere Drucker am selben Pi einrichten (Einstellungen → Weitere Drucker).
 *
 * Die Liste liegt im Browser (localStorage, siehe printerList() in core.js). Umschalten lädt
 * die Seite neu und verbindet die App mit dem anderen Moonraker – alle Teile der App arbeiten
 * so unverändert mit genau einem Drucker. Andere Drucker werden für die Übersicht per HTTP
 * abgefragt (je Drucker eigene Anmeldung). */
"use strict";

const PF_POLL_MS = 5000;
const PF_SNAP_MS = 10000;

function pfNormalizeHost(text) {
  let h = String(text || "").trim().replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
  if (/^[\w.-]+(:\d{1,5})?(\/[\w-]+)?$/.test(h)) return h;
  return null;
}

/** Status aus /printer/objects/query in eine Zeile für die Anzeige */
function pfSummarize(st) {
  const wh = st.webhooks || {}, ps = st.print_stats || {}, vs = st.virtual_sdcard || {};
  const ext = st.extruder || {}, bed = st.heater_bed || {};
  const temps = { ext: ext.temperature, extT: ext.target, bed: bed.temperature, bedT: bed.target };
  if (wh.state && wh.state !== "ready") {
    return Object.assign({ cls: "err", text: wh.state === "startup" ? "Klipper startet …" : "Klipper meldet ein Problem", file: "", progress: 0 }, temps);
  }
  const progress = Math.max(0, Math.min(1, vs.progress || 0));
  const file = ps.filename || "";
  const map = {
    printing: ["warn", "Druckt " + Math.round(progress * 100) + " %"],
    paused: ["warn", "Pausiert"],
    complete: ["ok", "Fertig"],
    cancelled: ["ok", "Abgebrochen"],
    error: ["err", "Fehler beim Druck"],
  };
  const [cls, text] = map[ps.state] || ["ok", "Bereit"];
  return Object.assign({ cls, text, file: ps.state === "standby" ? "" : file, progress, printing: ps.state === "printing" || ps.state === "paused" }, temps);
}

class Printers {
  constructor() {
    this.status = new Map();      // id -> Zusammenfassung
    this.snaps = new Map();       // id -> Schnappschuss-URL (oder "")
    this.timer = null;
    this.snapTimer = null;
    this.instances = null;        // Antwort von server.monolith.get_instances
    this.ensureLocal();
    this.bind();
    this.render();
    this.discoverLocal();
  }

  q(sel) { return document.querySelector(sel); }

  // ------------------------------------------------------------------ Liste
  ensureLocal() {
    const list = printerList();
    if (!list.some((p) => p.id === "local")) {
      list.unshift({ id: "local", name: "Dieser Drucker", host: "" });
      savePrinterList(list);
    }
  }
  list() { this.ensureLocal(); return printerList(); }
  activeId() { const a = activePrinter(); return a ? a.id : "local"; }
  get(id) { return this.list().find((p) => p.id === id); }
  update(id, changes) {
    const list = this.list().map((p) => (p.id === id ? Object.assign({}, p, changes) : p));
    savePrinterList(list);
    this.render();
  }
  remove(id) {
    if (id === "local") return;
    const p = this.get(id);
    savePrinterList(this.list().filter((x) => x.id !== id));
    if (p) { storageSet(printerKey("monolith.token", p), null); storageSet(printerKey("monolith.refresh", p), null); }
    if (this.activeId() === id) this.switchTo("local");
    this.render();
  }
  add(entry) {
    const list = this.list();
    const id = entry.id || "p" + Date.now().toString(36);
    if (list.some((p) => p.host === entry.host && entry.host)) return list.find((p) => p.host === entry.host).id;
    list.push({ id, name: entry.name || entry.host, host: entry.host });
    savePrinterList(list);
    this.render();
    return id;
  }

  /** Kein monolithOS (z. B. Mainsail/Fluidd): nicht in diese App wechseln – deren Oberfläche passt
   *  zu den eigenen Makros und Einstellungen; die App würde sonst z. B. ihren Einrichtungsassistenten
   *  auf fremde Drucker loslassen. */
  isForeign(p) { return !!(p && p.kind === "other"); }

  switchTo(id) {
    const p = this.get(id);
    if (this.isForeign(p)) { window.open(this.originUrl(p) + "/", "_blank", "noopener"); return; }
    storageSet("monolith.activePrinter", id === "local" ? null : id);
    const url = new URL(location.href);
    url.searchParams.delete("printer");
    url.searchParams.delete("host");
    url.hash = "";
    location.href = url.toString();
  }

  /** Name des verbundenen Druckers übernehmen (aus loadSettings) */
  onConnected(name) {
    const id = this.activeId();
    const p = this.get(id);
    if (p && name && p.name !== name) this.update(id, { name });
  }

  baseUrl(p) { return location.protocol + "//" + printerHost(p); }
  originUrl(p) { return location.protocol + "//" + printerHost(p).replace(/\/.*$/, ""); }
  tokenFor(p) {
    if (p.id === this.activeId() && App.token) return App.token;
    return storageGet(printerKey("monolith.token", p.host ? p : null));
  }
  async fetchJson(p, path, timeoutMs = 4000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const headers = {};
      const tok = this.tokenFor(p);
      if (tok) headers.Authorization = "Bearer " + tok;
      const res = await fetch(this.baseUrl(p) + path, { headers, signal: ctl.signal });
      if (res.status === 401 || res.status === 403) { const e = new Error("Anmeldung nötig"); e.auth = true; throw e; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      return (await res.json()).result;
    } finally { clearTimeout(timer); }
  }

  /** Weitere Drucker an diesem Pi automatisch in die Liste aufnehmen */
  async discoverLocal() {
    if (!/^https?:$/.test(location.protocol) || !location.host) return;
    try {
      const r = await this.fetchJson({ id: "local", host: "" }, "/server/monolith/instances");
      this.instances = r;
      if (!r.main) return;
      const want = new Map(r.instances.map((i) => ["pi-" + i.n, i]));
      let list = this.list().filter((p) => !(/^\/p\d$/.test(p.host) && !want.has(p.id)));
      for (const [id, i] of want) {
        const have = list.find((p) => p.id === id);
        if (!have) list.push({ id, name: i.name, host: i.path });
        else if (have.host !== i.path) have.host = i.path;
      }
      savePrinterList(list);
      this.render();
    } catch (e) { /* ältere Version oder keine Berechtigung */ }
  }

  // ------------------------------------------------------------------ Abfrage
  /** monolithOS oder andere Moonraker-Oberfläche? (einmal je Drucker, in der Liste gemerkt) */
  async detectKind(p) {
    if (!p.host || /^\/p\d$/.test(p.host) || p.kind) return;
    try {
      const info = await this.fetchJson(p, "/server/info");
      const kind = (info.components || []).includes("monolith") ? "monolith" : "other";
      this.update(p.id, { kind });
    } catch (e) { /* Anmeldung nötig oder offline – später noch einmal */ }
  }

  async refreshAll() {
    await Promise.all(this.list().map(async (p) => {
      this.detectKind(p);
      try {
        const r = await this.fetchJson(p, "/printer/objects/query?webhooks=state&print_stats=state,filename&virtual_sdcard=progress"
          + "&extruder=temperature,target&heater_bed=temperature,target");
        this.status.set(p.id, Object.assign({ online: true }, pfSummarize(r.status || {})));
      } catch (e) {
        this.status.set(p.id, e.auth ? { online: true, cls: "warn", text: "Anmeldung nötig", auth: true }
          : { online: false, cls: "", text: "Nicht erreichbar" });
      }
    }));
    this.renderPop();
    this.renderGrid();
  }
  async refreshSnaps() {
    await Promise.all(this.list().map(async (p) => {
      if (!this.snaps.has(p.id)) {
        try {
          const r = await this.fetchJson(p, "/server/webcams/list");
          const cam = (r.webcams || []).find((c) => c.enabled !== false && c.snapshot_url);
          let url = cam ? cam.snapshot_url : "";
          if (url && !/^https?:\/\//.test(url)) url = this.originUrl(p) + (url.startsWith("/") ? url : "/" + url);
          this.snaps.set(p.id, url);
        } catch (e) { return; }
      }
      const url = this.snaps.get(p.id);
      const img = document.querySelector(`.pf-card[data-id="${CSS.escape(p.id)}"] img.pf-snap`);
      if (img && url) img.src = url + (url.includes("?") ? "&" : "?") + "t=" + Date.now();
    }));
  }
  wantPolling() {
    const pop = !this.q("#printer-pop").hidden;
    const tab = this.q("#tab-printers") && !this.q("#tab-printers").hidden;
    return (pop || tab) && !document.hidden;
  }
  startPolling() {
    if (this.timer) return;
    const tick = () => {
      if (!this.wantPolling()) { this.stopPolling(); return; }
      this.refreshAll();
    };
    tick();
    this.timer = setInterval(tick, PF_POLL_MS);
    if (this.q("#tab-printers") && !this.q("#tab-printers").hidden) {
      this.refreshSnaps();
      this.snapTimer = setInterval(() => this.refreshSnaps(), PF_SNAP_MS);
    }
  }
  stopPolling() {
    clearInterval(this.timer); this.timer = null;
    clearInterval(this.snapTimer); this.snapTimer = null;
  }

  // ------------------------------------------------------------------ Kopfleiste
  bind() {
    const btn = this.q("#printer-switch"), pop = this.q("#printer-pop");
    if (!btn) return;
    btn.onclick = (e) => {
      e.stopPropagation();
      const open = pop.hidden;
      pop.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      if (open) { this.renderPop(); this.startPolling(); }
    };
    document.addEventListener("click", (e) => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== btn) { pop.hidden = true; btn.setAttribute("aria-expanded", "false"); }
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !pop.hidden) { pop.hidden = true; btn.focus(); } });
    document.addEventListener("visibilitychange", () => { if (this.wantPolling()) this.startPolling(); });
    this.q("#pf-add").onclick = () => this.openDialog();
    this.q("#pd-test").onclick = () => this.testAddress();
    this.q("#pd-save").onclick = (e) => { e.preventDefault(); this.saveDialog(); };
    this.q("#pd-delete").onclick = (e) => { e.preventDefault(); this.deleteFromDialog(); };
    this.q("#pd-cancel").onclick = () => this.q("#printer-dialog").close();
    this.q("#inst-find").onclick = () => this.findNewDevice();
    this.q("#inst-submit").onclick = (e) => { e.preventDefault(); this.submitInstance(); };
    this.q("#inst-cancel").onclick = () => this.q("#instance-dialog").close();
  }

  render() {
    const list = this.list();
    const many = list.length > 1;
    const tabBtn = document.querySelector('.tabs button[data-tab="printers"]');
    if (tabBtn) tabBtn.hidden = !many;
    const chev = this.q("#printer-switch .ps-chev");
    if (chev) chev.hidden = false;
    this.renderPop();
    this.renderGrid();
    this.renderSettings();
  }

  renderPop() {
    const pop = this.q("#printer-pop");
    if (!pop || pop.hidden) return;
    const act = this.activeId();
    const list = this.list();
    pop.innerHTML = `<p class="tp-title">Drucker</p>` + list.map((p) => {
      const s = this.status.get(p.id) || {};
      return `<button type="button" class="tp-row pf-row${p.id === act ? " active" : ""}" data-id="${escapeHtml(p.id)}">
        <span class="tp-dot ${s.cls || ""}"></span>
        <span class="tp-name">${escapeHtml(p.name || p.host || "Drucker")}<small>${escapeHtml((s.text || (p.host ? p.host : "dieser Pi")) + (this.isForeign(p) ? " · öffnet Mainsail/Fluidd" : ""))}</small></span>
        ${p.id === act ? '<span class="pf-check" aria-label="aktiv">✓</span>' : ""}
      </button>`;
    }).join("") + `<div class="tp-sep"></div>
      <div class="pf-pop-actions">
        ${list.length > 1 ? '<button type="button" class="btn btn-small" data-pf="all">Alle Drucker</button>' : ""}
        <button type="button" class="btn btn-small" data-pf="add">Drucker hinzufügen</button>
      </div>`;
    pop.querySelectorAll(".pf-row").forEach((b) => (b.onclick = () => {
      if (b.dataset.id !== act) this.switchTo(b.dataset.id);
      else pop.hidden = true;
    }));
    const all = pop.querySelector('[data-pf="all"]');
    if (all) all.onclick = () => { pop.hidden = true; showTab("printers"); };
    pop.querySelector('[data-pf="add"]').onclick = () => { pop.hidden = true; this.openDialog(); };
  }

  // ------------------------------------------------------------------ Seite „Alle Drucker"
  onTabShown() { this.snaps.clear(); this.renderGrid(); this.startPolling(); this.discoverLocal(); }

  renderGrid() {
    const grid = this.q("#pf-grid");
    if (!grid || this.q("#tab-printers").hidden) return;
    const act = this.activeId();
    grid.innerHTML = this.list().map((p) => {
      const s = this.status.get(p.id) || { text: "Frage ab …" };
      const temps = s.ext != null
        ? `<span>Düse ${Math.round(s.ext)}${s.extT ? " / " + Math.round(s.extT) : ""} °C</span><span>Bett ${Math.round(s.bed)}${s.bedT ? " / " + Math.round(s.bedT) : ""} °C</span>` : "";
      const local = !p.host || /^\/p\d$/.test(p.host);
      return `<article class="card pf-card${p.id === act ? " is-active" : ""}" data-id="${escapeHtml(p.id)}">
        <div class="pf-snap-wrap">${this.snaps.get(p.id) ? `<img class="pf-snap" alt="Kamerabild ${escapeHtml(p.name || "")}">` : '<span class="muted small">Keine Kamera</span>'}</div>
        <div class="pf-body">
          <div class="pf-title"><b>${escapeHtml(p.name || p.host)}</b><span class="pill ${s.cls === "err" ? "pill-err" : s.cls === "warn" ? "pill-warn" : s.online ? "pill-ok" : "pill-off"}">${escapeHtml(s.text || "–")}</span></div>
          <p class="muted small pf-host">${escapeHtml(local ? (p.host ? "an diesem Pi (" + p.host + ")" : "dieser Pi") : p.host + (this.isForeign(p) ? " · Mainsail/Fluidd" : ""))}</p>
          ${s.file ? `<p class="pf-file small" title="${escapeHtml(s.file)}">${escapeHtml(s.file)}</p>
            <div class="progress"><div style="width:${Math.round((s.progress || 0) * 100)}%"></div></div>` : ""}
          <p class="pf-temps small muted">${temps}</p>
          <div class="row tight">
            ${p.id === act ? '<span class="muted small">Gerade geöffnet</span>' : `<button type="button" class="btn btn-small btn-primary" data-open="${escapeHtml(p.id)}"${this.isForeign(p) ? ' title="Öffnet die Oberfläche dieses Druckers in einem neuen Tab"' : ""}>${this.isForeign(p) ? "Öffnen ↗" : s.auth ? "Öffnen und anmelden" : "Öffnen"}</button>`}
            ${!local ? `<button type="button" class="btn btn-small" data-edit="${escapeHtml(p.id)}">Bearbeiten</button>` : ""}
          </div>
        </div>
      </article>`;
    }).join("");
    grid.querySelectorAll("[data-open]").forEach((b) => (b.onclick = () => this.switchTo(b.dataset.open)));
    grid.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => this.openDialog(b.dataset.edit)));
    this.refreshSnaps();
  }

  // ------------------------------------------------------------------ Drucker hinzufügen / bearbeiten
  openDialog(id) {
    const p = id ? this.get(id) : null;
    this.editId = p ? p.id : null;
    this.q("#pd-title").textContent = p ? "Drucker bearbeiten" : "Drucker hinzufügen";
    this.q("#pd-name").value = p ? p.name : "";
    this.q("#pd-host").value = p ? p.host : "";
    this.q("#pd-msg").textContent = "";
    this.q("#pd-msg").className = "small";
    this.q("#pd-delete").hidden = !p;
    this.q("#printer-dialog").showModal();
    this.q(p ? "#pd-name" : "#pd-host").focus();
  }
  dlgMsg(text, cls) { const m = this.q("#pd-msg"); m.textContent = text; m.className = "small " + (cls || ""); }

  async testAddress() {
    const host = pfNormalizeHost(this.q("#pd-host").value);
    if (!host) { this.dlgMsg("Adresse z. B. keller.local oder keller.local:7125", "err"); return false; }
    this.dlgMsg("Prüfe …");
    try {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 5000);
      const res = await fetch(location.protocol + "//" + host + "/server/info", { signal: ctl.signal });
      if (res.ok || res.status === 401 || res.status === 403) {
        this.testKind = null;
        if (res.ok) {
          try { this.testKind = ((await res.json()).result.components || []).includes("monolith") ? "monolith" : "other"; } catch (e) { /* egal */ }
        }
        this.dlgMsg(this.testKind === "other"
          ? "Erreichbar ✓ – dort läuft kein monolithOS (z. B. Mainsail oder Fluidd). Er erscheint in der Übersicht; „Öffnen“ zeigt seine eigene Oberfläche in einem neuen Tab."
          : res.ok ? "Erreichbar ✓" : "Erreichbar ✓ – dort ist eine Anmeldung nötig (beim ersten Öffnen).", "ok");
        return true;
      }
      this.dlgMsg("Antwortet, aber nicht wie ein monolithOS/Moonraker (HTTP " + res.status + ").", "err");
    } catch (e) {
      this.dlgMsg(/^\d+\.\d+\.\d+\.\d+/.test(host)
        ? "Nicht erreichbar. Mit IP-Adressen klappt es oft nicht – nimm den Namen mit .local (z. B. keller.local)."
        : "Nicht erreichbar. Ist der Pi an und im selben Netz? Name richtig geschrieben (z. B. keller.local)?", "err");
    }
    return false;
  }
  async saveDialog() {
    const host = pfNormalizeHost(this.q("#pd-host").value);
    const name = this.q("#pd-name").value.trim();
    if (!host) { this.dlgMsg("Adresse z. B. keller.local oder keller.local:7125", "err"); return; }
    if (host === location.host) { this.dlgMsg("Das ist der Drucker, den du gerade offen hast.", "err"); return; }
    if (this.editId) {
      const old = this.get(this.editId);
      this.update(this.editId, Object.assign({ name: name || host, host }, old && old.host !== host ? { kind: undefined } : {}));
    } else {
      const ok = await this.testAddress();
      if (!ok && !confirm("Der Drucker ist gerade nicht erreichbar. Trotzdem speichern?")) return;
      const id = this.add({ name: name || host, host });
      if (ok && this.testKind) this.update(id, { kind: this.testKind });
    }
    this.q("#printer-dialog").close();
    toast("Drucker gespeichert");
  }
  deleteFromDialog() {
    if (!this.editId || !confirm("Drucker aus der Liste entfernen? (Am Drucker selbst ändert sich nichts.)")) return;
    this.remove(this.editId);
    this.q("#printer-dialog").close();
  }

  // ------------------------------------------------------------------ Einstellungen → Weitere Drucker
  async loadSettings() {
    try { this.instances = await App.api.call("server.monolith.get_instances"); } catch (e) { this.instances = null; }
    this.renderSettings();
  }

  renderSettings() {
    const box = this.q("#pf-settings");
    if (!box) return;
    const r = this.instances;
    const remote = this.list().filter((p) => p.host && !/^\/p\d$/.test(p.host));
    const act = this.activeId();
    let local = "";
    if (!r) local = '<p class="muted small">Weitere Drucker an diesem Pi brauchen eine neuere monolithOS-Version auf dem Pi.</p>';
    else if (!r.main) local = '<p class="muted small">Weitere Drucker an diesem Pi werden über den ersten Drucker des Pi verwaltet. Öffne dafür „Dieser Drucker" in der Druckerliste oben.</p>';
    else {
      const rows = [`<li class="pf-li"><span><b>${escapeHtml((this.get("local") || {}).name || "Drucker 1")}</b><small class="muted"> · erster Drucker</small></span></li>`]
        .concat(r.instances.map((i) => `<li class="pf-li"><span><b>${escapeHtml(i.name)}</b><small class="muted"> · Drucker ${i.n}, ${escapeHtml(i.path)}</small></span>
          <span class="row tight">${act === "pi-" + i.n ? '<span class="muted small">geöffnet</span>' : `<button type="button" class="btn btn-small" data-inst-open="${i.n}">Öffnen</button>`}
          <button type="button" class="btn btn-small btn-warn" data-inst-remove="${i.n}">Entfernen</button></span></li>`));
      local = `<ul class="pf-list">${rows.join("")}</ul>
        <button type="button" class="btn btn-small btn-primary" id="inst-open-dialog">Drucker an diesem Pi hinzufügen</button>`;
    }
    box.innerHTML = `
      <h3>An diesem Pi</h3>
      <p class="muted small">Mehrere Drucker per USB an einem Pi: Jeder bekommt ein eigenes Klipper mit eigener Konfiguration, eigenem Verlauf und eigener Kalibrierung. Ein Pi 4 schafft zwei Drucker gut.</p>
      ${local}
      <h3>Andere Pis</h3>
      <p class="muted small">Weitere Pis mit monolithOS im Netz. Die Liste gilt für diesen Browser.</p>
      ${remote.length ? `<ul class="pf-list">${remote.map((p) => `<li class="pf-li"><span><b>${escapeHtml(p.name)}</b><small class="muted"> · ${escapeHtml(p.host)}</small></span>
        <span class="row tight"><button type="button" class="btn btn-small" data-pf-edit="${escapeHtml(p.id)}">Bearbeiten</button></span></li>`).join("")}</ul>` : '<p class="muted small">Noch keine.</p>'}
      <button type="button" class="btn btn-small" id="pf-add-remote">Drucker hinzufügen</button>`;
    box.querySelectorAll("[data-inst-open]").forEach((b) => (b.onclick = () => this.switchTo("pi-" + b.dataset.instOpen)));
    box.querySelectorAll("[data-inst-remove]").forEach((b) => (b.onclick = () => this.removeInstance(+b.dataset.instRemove)));
    box.querySelectorAll("[data-pf-edit]").forEach((b) => (b.onclick = () => this.openDialog(b.dataset.pfEdit)));
    const addLocal = box.querySelector("#inst-open-dialog");
    if (addLocal) addLocal.onclick = () => this.openInstanceDialog();
    box.querySelector("#pf-add-remote").onclick = () => this.openDialog();
  }

  /** Aufruf, der root braucht: fragt bei Bedarf nach dem Passwort des Pi-Benutzers */
  async withSudo(fn, msgEl) {
    try { return await fn(); } catch (e) {
      if (!/sudo_required/.test(e.message || "")) throw e;
      const pw = this.q("#inst-password");
      if (pw && pw.value) {
        await App.api.call("machine.sudo.password", { password: pw.value });
        pw.value = "";
        return fn();
      }
      const err = new Error("Bitte unten das Passwort des Pi-Benutzers eingeben (dasselbe wie für SSH) und noch einmal klicken.");
      err.sudo = true;
      throw err;
    }
  }

  async openInstanceDialog() {
    const dlg = this.q("#instance-dialog");
    this.q("#inst-name").value = "";
    this.q("#inst-template").value = "copy";
    this.q("#inst-pw-row").hidden = true;
    this.q("#inst-password").value = "";
    this.instMsg("");
    this.q("#inst-submit").disabled = false;
    this.q("#inst-done").hidden = true;
    this.q("#inst-form-body").hidden = false;
    dlg.showModal();
    try {
      const r = await App.api.call("server.monolith.get_instances");
      this.devBefore = new Set((r.devices || []).map((d) => d.dev));
      this.fillDevices(r.devices || [], null);
    } catch (e) { this.instMsg(e.message, "err"); }
  }
  instMsg(text, cls) { const m = this.q("#inst-msg"); m.textContent = text; m.className = "small " + (cls || ""); }

  fillDevices(devices, preselect) {
    const sel = this.q("#inst-serial");
    const label = (d) => {
      const port = (d.by_path || d.dev).split("/").pop();
      const id = d.by_id ? d.by_id.split("/").pop() : "";
      return (id ? id + " – " : "") + "USB " + port;
    };
    sel.innerHTML = '<option value="">– bitte wählen –</option>' + devices.map((d) => {
      const val = d.by_path || d.by_id || d.dev;
      return `<option value="${escapeHtml(val)}"${preselect && preselect === d.dev ? " selected" : ""}>${escapeHtml(label(d))}</option>`;
    }).join("");
  }

  async findNewDevice() {
    try {
      const r = await App.api.call("server.monolith.get_instances");
      const devs = r.devices || [];
      const fresh = devs.filter((d) => !this.devBefore || !this.devBefore.has(d.dev));
      this.fillDevices(devs, fresh.length === 1 ? fresh[0].dev : null);
      if (fresh.length === 1) this.instMsg("Neuer Drucker gefunden ✓", "ok");
      else if (fresh.length > 1) this.instMsg("Mehrere neue Geräte – bitte den richtigen Anschluss wählen.", "warn");
      else this.instMsg("Kein neues Gerät gefunden. Ist der Drucker eingeschaltet und per USB am Pi? Sonst den Anschluss in der Liste wählen.", "warn");
    } catch (e) { this.instMsg(e.message, "err"); }
  }

  async submitInstance() {
    const name = this.q("#inst-name").value.trim();
    const serial = this.q("#inst-serial").value;
    const template = this.q("#inst-template").value;
    if (!serial) { this.instMsg("Bitte den USB-Anschluss des neuen Druckers wählen.", "err"); return; }
    const btn = this.q("#inst-submit");
    btn.disabled = true;
    this.instMsg("Richte ein … (dauert etwa eine Minute)");
    try {
      const r = await this.withSudo(() => App.api.call("server.monolith.post_instances", { action: "add", name, template, serial }));
      const id = this.add({ id: "pi-" + r.n, name: r.name, host: r.path });
      this.q("#inst-form-body").hidden = true;
      const done = this.q("#inst-done");
      done.hidden = false;
      done.innerHTML = `<p class="ok"><b>${escapeHtml(r.name)}</b> ist eingerichtet ✓</p>
        <p class="small muted">Er hat seine eigene Konfiguration. Beim ersten Öffnen startet der Einrichtungsassistent – dort legst du auch die Anmeldung für diesen Drucker an.</p>
        ${r.first_serial_changed ? `<p class="small warn">Weil beide Drucker gleiche Boards haben, nutzt „${escapeHtml((this.get("local") || {}).name || "Drucker 1")}" jetzt seinen festen USB-Anschluss. Die Drucker deshalb bitte nicht umstecken.</p>` : ""}
        <div class="row tight"><button type="button" class="btn btn-primary" id="inst-go">Jetzt öffnen</button>
        <button type="button" class="btn" id="inst-close">Später</button></div>`;
      done.querySelector("#inst-go").onclick = () => this.switchTo(id);
      done.querySelector("#inst-close").onclick = () => this.q("#instance-dialog").close();
      this.loadSettings();
    } catch (e) {
      if (e.sudo) { this.q("#inst-pw-row").hidden = false; this.q("#inst-password").focus(); }
      this.instMsg(e.message, "err");
    } finally { btn.disabled = false; }
  }

  async removeInstance(n) {
    const i = ((this.instances || {}).instances || []).find((x) => x.n === n);
    if (!confirm(`„${i ? i.name : "Drucker " + n}" entfernen?\nDer Dienst wird gestoppt; Konfiguration und Verlauf bleiben als Ordner printer_${n}_data.entfernt-… auf dem Pi.`)) return;
    try {
      let pw = null;
      const call = () => App.api.call("server.monolith.post_instances", { action: "remove", n });
      try { await call(); } catch (e) {
        if (!/sudo_required/.test(e.message || "")) throw e;
        pw = prompt("Passwort des Pi-Benutzers (wie bei SSH):");
        if (!pw) return;
        await App.api.call("machine.sudo.password", { password: pw });
        await call();
      }
      this.remove("pi-" + n);
      toast("Drucker entfernt");
      this.loadSettings();
    } catch (e) { toast(e.message, true); }
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { pfNormalizeHost, pfSummarize };
