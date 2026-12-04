/* monolithOS – Glocke (Hinweise) und Ein/Aus-Menü (Neustart, Dienste, Pi) in der Kopfleiste */
"use strict";

const ADM = () => (typeof admin !== "undefined" ? admin : null);

const TI = {
  restart: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="1.5"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5z"/></svg>',
  power: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v9"/><path d="M6.3 6.5a8 8 0 1 0 11.4 0"/></svg>',
};
const THROTTLE_TEXT = {
  "Under-Voltage Detected": ["err", "Unterspannung – das Netzteil des Pi liefert gerade zu wenig Strom."],
  "Previously Under-Volted": ["warn", "Seit dem Start gab es Unterspannung am Pi. Netzteil prüfen (Pi 4: 5,1 V / 3 A)."],
  "Currently Throttled": ["err", "Der Pi bremst sich gerade selbst aus (zu heiß oder zu wenig Strom)."],
  "Previously Throttled": ["warn", "Der Pi hat sich seit dem Start zeitweise ausgebremst."],
  "Frequency Capped": ["warn", "Der Takt des Pi ist gerade begrenzt."],
  "Previously Frequency Capped": ["warn", "Der Takt des Pi war seit dem Start zeitweise begrenzt."],
  "Temperature Limit Active": ["err", "Der Pi ist zu heiß."],
  "Previously Reached Temperature Limit": ["warn", "Der Pi war seit dem Start zeitweise zu heiß."],
};

class TopMenus {
  constructor() {
    this.bellBtn = document.querySelector("#bell-btn");
    this.powerBtn = document.querySelector("#power-btn");
    this.bellPop = document.querySelector("#bell-pop");
    this.powerPop = document.querySelector("#power-pop");
    this.throttle = [];
    this.serverWarnings = [];
    this.key = "";
    this.bellBtn.onclick = (e) => { e.stopPropagation(); this.toggle("bell"); };
    this.powerBtn.onclick = (e) => { e.stopPropagation(); this.toggle("power"); };
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".top-menu")) this.close();
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") this.close(); });
  }

  toggle(which) {
    const pop = which === "bell" ? this.bellPop : this.powerPop;
    const open = pop.hidden;
    this.close();
    if (!open) return;
    pop.hidden = false;
    (which === "bell" ? this.bellBtn : this.powerBtn).setAttribute("aria-expanded", "true");
    if (which === "power" && App.can("admin")) admin.loadServices();
    if (which === "bell") this.refresh();
    this.key = "";
    this.render();
  }

  close() {
    this.bellPop.hidden = this.powerPop.hidden = true;
    this.bellBtn.setAttribute("aria-expanded", "false");
    this.powerBtn.setAttribute("aria-expanded", "false");
  }

  /** Beim Verbinden und beim Öffnen der Glocke: Warnungen von Moonraker und vom Pi holen */
  async refresh() {
    if (!App.api) return;
    try {
      const info = await App.api.call("server.info");
      this.serverWarnings = (info.warnings || []).slice(0, 5);
      this.failed = info.failed_components || [];
    } catch (e) { /* egal */ }
    try {
      const ps = await App.api.call("machine.proc_stats");
      this.throttle = ((ps && ps.throttled_state) || {}).flags || [];
    } catch (e) { /* kein Pi oder keine Rechte */ }
    if (App.can("admin")) {
      admin.refreshUpdates(false).catch(() => {});
      admin.loadServices().catch(() => {});
    }
    this.key = "";
    this.render();
  }

  onThrottle(state) { this.throttle = (state && state.flags) || []; this.key = ""; this.render(); }

  notes() {
    const out = [];
    const wh = App.state.webhooks || {};
    if (wh.state && wh.state !== "ready") {
      const proto = /protocol|version|mcu.*(mismatch|veraltet)/i.test(wh.state_message || "");
      out.push({ lvl: "err", text: `Klipper: ${wh.state_message || wh.state}`, action: ["Firmware neu starten", () => this.klipper("firmware")],
        link: proto && App.can("admin") ? ["Firmware passt nicht? Neu bauen", "settings-firmware"] : null });
    }
    const due = window.maintenance && maintenance.loaded ? maintenance.due() : [];
    for (const { it } of due) {
      out.push({ lvl: "warn", text: `Wartung fällig: ${it.label}`, link: App.can("admin") ? ["Zur Wartung", "settings-maint"] : ["Zur Übersicht", "overview"] });
    }
    const fwOld = window.firmware ? firmware.outdated() : [];
    if (fwOld.length && App.can("admin")) {
      out.push({ lvl: "warn", text: `Die Firmware auf ${fwOld.map((m) => m.name === "mcu" ? "dem Drucker-Board" : m.name).join(", ")} ist älter als Klipper (${versionTag(firmware.hostVersion)}).`,
        link: ["Firmware bauen", "settings-firmware"] });
    }
    for (const f of this.throttle) {
      const t = THROTTLE_TEXT[f];
      if (t) out.push({ lvl: t[0], text: t[1] });
    }
    if ((App.state.configfile || {}).save_config_pending) {
      out.push({ lvl: "warn", text: "Eine Kalibrierung ist noch nicht in printer.cfg gespeichert.", action: ["Jetzt speichern", () => this.saveConfig()] });
    }
    const upd = (ADM() && ADM().updateCount) || 0;
    if (upd) out.push({ lvl: "warn", text: `${upd} Update${upd > 1 ? "s" : ""} verfügbar.`, link: ["Zu den Updates", "settings-updates"] });
    const svc = (ADM() && ADM().svcState) || {};
    for (const [name, st] of Object.entries(svc)) {
      if (st.active_state === "active" || name === "moonraker") continue;
      const label = (SERVICE_INFO[name] || { label: name }).label;
      out.push({ lvl: st.active_state === "failed" ? "err" : "warn", text: `${label} ${st.active_state === "failed" ? "hat einen Fehler" : "läuft nicht"}.`, link: ["Zu den Diensten", "settings-services"] });
    }
    for (const w of this.serverWarnings) out.push({ lvl: "warn", text: w });
    for (const c of this.failed || []) out.push({ lvl: "err", text: `Moonraker-Komponente „${c}“ konnte nicht geladen werden.` });
    return out;
  }

  render() {
    const notes = this.notes();
    const svc = (ADM() && ADM().svcState) || {};
    const key = JSON.stringify([notes.map((n) => n.text), svc, !this.bellPop.hidden, !this.powerPop.hidden, App.can("admin"), this.printing()]);
    if (key === this.key) return;
    this.key = key;
    const badge = document.querySelector("#bell-count");
    badge.hidden = !notes.length;
    badge.textContent = notes.length;
    badge.classList.toggle("soft", !notes.some((n) => n.lvl === "err"));
    this.bellBtn.title = notes.length ? `${notes.length} Hinweis${notes.length > 1 ? "e" : ""}` : "Keine Hinweise";
    if (!this.bellPop.hidden) this.renderBell(notes);
    if (!this.powerPop.hidden) this.renderPower();
  }

  renderBell(notes) {
    const pop = this.bellPop;
    pop.innerHTML = `<p class="tp-title">Hinweise</p>` + (notes.length
      ? notes.map((n, i) => `<div class="tp-note"><span class="tp-dot ${n.lvl}"></span><div>
          <p>${escapeHtml(n.text)}</p>
          ${n.link ? `<p><a href="#${n.link[1]}" data-go="${n.link[1]}">${escapeHtml(n.link[0])}</a></p>` : ""}
          ${n.action ? `<p><button class="btn btn-small" data-act="${i}">${escapeHtml(n.action[0])}</button></p>` : ""}
        </div></div>`).join("")
      : '<p class="tp-empty">Alles in Ordnung – keine Hinweise.</p>');
    pop.querySelectorAll("[data-go]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); this.close(); showTab(a.dataset.go); }));
    pop.querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => { this.close(); notes[+b.dataset.act].action[1](); }));
  }

  renderPower() {
    const pop = this.powerPop;
    const isAdmin = App.can("admin");
    const svc = (ADM() && ADM().svcState) || {};
    const names = ((ADM() && ADM().services) || []).slice()
      .sort((a, b) => (Object.keys(SERVICE_INFO).indexOf(a) + 1 || 99) - (Object.keys(SERVICE_INFO).indexOf(b) + 1 || 99));
    let html = `<p class="tp-title">Klipper</p>
      <div class="tp-row"><span class="tp-name">Neu starten<small>Konfiguration neu laden</small></span><button class="tp-icon" data-k="restart" aria-label="Klipper neu starten">${TI.restart}</button></div>
      <div class="tp-row"><span class="tp-name">Firmware neu starten<small>auch nach „Drucker war aus“</small></span><button class="tp-icon" data-k="firmware" aria-label="Firmware neu starten">${TI.restart}</button></div>`;
    if (isAdmin) {
      html += `<div class="tp-sep"></div><p class="tp-title">Dienste</p>` + (names.length ? names.map((n) => {
        const st = svc[n] || {};
        const [cls] = serviceWord(st);
        const dot = st.active_state === "active" ? "ok" : st.active_state === "failed" ? "err" : "warn";
        const label = (SERVICE_INFO[n] || { label: n }).label;
        const running = st.active_state === "active";
        return `<div class="tp-row" data-svc="${escapeHtml(n)}"><span class="tp-dot ${dot}" title="${cls}"></span><span class="tp-name">${escapeHtml(label)}</span>
          <button class="tp-icon" data-s="restart" aria-label="${escapeHtml(label)} neu starten">${TI.restart}</button>
          ${n === "moonraker" ? '<span style="width:32px"></span>' : running
            ? `<button class="tp-icon" data-s="stop" aria-label="${escapeHtml(label)} stoppen">${TI.stop}</button>`
            : `<button class="tp-icon" data-s="start" aria-label="${escapeHtml(label)} starten">${TI.play}</button>`}</div>`;
      }).join("") : '<p class="tp-empty">Lade …</p>');
      html += `<div class="tp-sep"></div><p class="tp-title">Raspberry Pi</p>
        <div class="tp-row"><span class="tp-name">Neu starten</span><button class="tp-icon" data-h="reboot" aria-label="Raspberry Pi neu starten">${TI.power}</button></div>
        <div class="tp-row"><span class="tp-name">Herunterfahren</span><button class="tp-icon danger" data-h="shutdown" aria-label="Raspberry Pi herunterfahren">${TI.power}</button></div>`;
    }
    pop.innerHTML = html;
    pop.querySelectorAll("[data-k]").forEach((b) => (b.onclick = () => this.klipper(b.dataset.k)));
    pop.querySelectorAll("[data-s]").forEach((b) => (b.onclick = () => admin.serviceAction(b.closest("[data-svc]").dataset.svc, b.dataset.s)));
    pop.querySelectorAll("[data-h]").forEach((b) => (b.onclick = () => { this.close(); admin.machine(b.dataset.h); }));
  }

  printing() { const st = (App.state.print_stats || {}).state; return st === "printing" || st === "paused"; }

  async klipper(which) {
    if (this.printing() && !confirm("Es läuft ein Druck – ein Neustart bricht ihn ab. Trotzdem?")) return;
    this.close();
    try {
      await App.api.call(which === "firmware" ? "printer.firmware_restart" : "printer.restart");
      App.toast(which === "firmware" ? "Firmware startet neu …" : "Klipper startet neu …");
    } catch (e) { App.toast(e.message, true); }
  }

  async saveConfig() {
    if (this.printing()) { App.toast("Erst nach dem Druck speichern", true); return; }
    if (!confirm("Ausstehende Änderungen in printer.cfg speichern? Klipper startet dafür kurz neu.")) return;
    try { await App.api.gcode("SAVE_CONFIG"); App.toast("Gespeichert – Klipper startet neu"); } catch (e) { App.toast(e.message, true); }
  }
}

window.TopMenus = TopMenus;
