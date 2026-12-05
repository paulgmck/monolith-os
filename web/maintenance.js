/* Wartungserinnerungen: Punkte mit Intervall in Druckstunden oder Tagen.
 * Druckstunden kommen aus Moonrakers Verlauf (Summe aller Drucke).
 * Gespeichert in Moonrakers Datenbank (namespace monolith_user, key maintenance). */
"use strict";

const MAINT_KEY = "maintenance";
const MAINT_DEFAULTS = [
  { id: "bed", label: "Druckbett reinigen (Spülmittel oder Isopropanol)", every: 14, unit: "d" },
  { id: "belts", label: "Riemenspannung prüfen", every: 100, unit: "h" },
  { id: "wheels", label: "Rollen und Exzentermuttern prüfen (kein Spiel)", every: 150, unit: "h" },
  { id: "zscrew", label: "Z-Spindel reinigen und leicht schmieren", every: 200, unit: "h" },
  { id: "nozzle", label: "Düse prüfen, ggf. tauschen", every: 250, unit: "h" },
  { id: "fans", label: "Lüfter und Kühlkörper entstauben", every: 300, unit: "h" },
  { id: "screws", label: "Rahmenschrauben nachziehen", every: 90, unit: "d" },
  { id: "ptfe", label: "PTFE-Schlauch und Extruderzahnrad prüfen", every: 500, unit: "h" },
];

/** Stand eines Punktes: wie viel vom Intervall ist verbraucht? (rein, testbar) */
function maintStatus(item, hoursNow, nowSec) {
  let used;
  if (item.unit === "d") used = ((nowSec - (item.last_t || nowSec)) / 86400);
  else used = hoursNow - (item.last_h != null && item.last_h <= hoursNow ? item.last_h : 0);
  const frac = item.every > 0 ? used / item.every : 0;
  const left = item.every - used;
  return { used, frac, left, state: frac >= 1 ? "due" : frac >= 0.9 ? "soon" : "ok" };
}

function maintLeftText(item, st) {
  const unit = (n) => (item.unit === "d" ? `${n} ${n === 1 ? "Tag" : "Tagen"}` : `${n} ${n === 1 ? "Druckstunde" : "Druckstunden"}`);
  const n = Math.max(0, Math.round(Math.abs(st.left)));
  if (st.state === "due") return n >= 1 && st.left < 0 ? `seit ${unit(n)} fällig` : "jetzt fällig";
  return `in ${unit(n)}`;
}

if (typeof module !== "undefined") module.exports = { maintStatus, maintLeftText, MAINT_DEFAULTS };

class Maintenance {
  constructor() {
    this.items = null;
    this.hours = 0;
    this.loaded = false;
  }

  q(sel) { return document.querySelector(sel); }

  async load() {
    if (!App.api) return;
    try {
      const t = await App.api.call("server.history.totals");
      this.hours = ((t.job_totals || {}).total_print_time || 0) / 3600;
    } catch (e) { /* ohne Verlauf: 0 h */ }
    try {
      const r = await App.api.call("server.database.get_item", { namespace: "monolith_user", key: MAINT_KEY });
      this.items = Array.isArray(r.value && r.value.items) ? r.value.items : null;
    } catch (e) { this.items = null; }
    if (!this.items) {
      // Erster Start: alle Intervalle beginnen jetzt
      const now = Date.now() / 1000;
      this.items = MAINT_DEFAULTS.map((d) => Object.assign({}, d, { last_h: this.hours, last_t: now }));
      // gleich speichern – sonst beginnen die Tage-Intervalle bei jedem Laden von vorn
      if (App.can("bediener")) {
        App.api.call("server.database.post_item", { namespace: "monolith_user", key: MAINT_KEY, value: { v: 1, items: this.items } }).catch(() => {});
      }
    }
    this.loaded = true;
    this.render();
    if (window.topMenus) topMenus.render();
  }

  async save() {
    try {
      await App.api.call("server.database.post_item", { namespace: "monolith_user", key: MAINT_KEY, value: { v: 1, items: this.items } });
    } catch (e) { App.toast("Nicht gespeichert: " + e.message, true); }
    this.render();
    if (window.topMenus) topMenus.render();
  }

  statuses() {
    const now = Date.now() / 1000;
    return (this.items || []).map((it) => ({ it, st: maintStatus(it, this.hours, now) }));
  }

  due() { return this.statuses().filter((x) => x.st.state === "due"); }

  done(id) {
    const it = this.items.find((x) => x.id === id);
    if (!it) return;
    it.last_h = this.hours; it.last_t = Date.now() / 1000;
    this.save();
    App.toast(`Erledigt: ${it.label}`);
  }

  render() {
    if (!this.loaded) return;
    this.renderOverview();
    this.renderSettings();
  }

  row(x, compact) {
    const { it, st } = x;
    const pct = Math.min(100, Math.round(st.frac * 100));
    const can = App.can("bediener");
    return `<li class="mt-${st.state}" data-id="${escapeHtml(it.id)}">
      <div class="mt-main"><span class="mt-label">${escapeHtml(it.label)}</span>
        <span class="mt-meta small">${escapeHtml(maintLeftText(it, st))}${compact ? "" : ` · alle ${it.every} ${it.unit === "d" ? "Tage" : "Druckstunden"}`}</span>
        <span class="mt-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></span></div>
      ${can ? `<button class="btn btn-small" data-mt-done>Erledigt</button>` : ""}
    </li>`;
  }

  bindRows(root) {
    root.querySelectorAll("[data-mt-done]").forEach((b) => (b.onclick = () => this.done(b.closest("li").dataset.id)));
  }

  renderOverview() {
    const box = this.q("#maint-list");
    if (!box) return;
    const list = this.statuses().sort((a, b) => b.st.frac - a.st.frac);
    const urgent = list.filter((x) => x.st.state !== "ok");
    const next = list[0];
    box.innerHTML = urgent.length
      ? `<ul class="mt-list">${urgent.map((x) => this.row(x, true)).join("")}</ul>`
      : `<p class="muted small">Alles erledigt.${next ? ` Als Nächstes: ${escapeHtml(next.it.label)} – ${escapeHtml(maintLeftText(next.it, next.st))}.` : ""}
         <span class="mt-hours">Druckstunden gesamt: ${Math.round(this.hours)} h</span></p>`;
    this.bindRows(box);
  }

  renderSettings() {
    const box = this.q("#maint-settings");
    if (!box || box.closest(".sub-hidden")) return;
    const admin = App.can("admin");
    const list = this.statuses();
    box.innerHTML = `
      <p class="muted small">Druckstunden gesamt: <b>${Math.round(this.hours)} h</b> (aus dem Verlauf). Fällige Punkte erscheinen in der Übersicht und in der Glocke.</p>
      <ul class="mt-list mt-full">${list.map((x) => this.row(x, false).replace("</li>", admin
        ? `<span class="mt-edit"><input type="number" min="1" max="5000" value="${x.it.every}" data-mt-every aria-label="Intervall">
            <select data-mt-unit aria-label="Einheit"><option value="h" ${x.it.unit === "h" ? "selected" : ""}>Druckstunden</option><option value="d" ${x.it.unit === "d" ? "selected" : ""}>Tage</option></select>
            <button class="icon-btn small" data-mt-del aria-label="Entfernen" title="Entfernen">${LICON.close}</button></span></li>` : "</li>")).join("")}</ul>
      ${admin ? `<form class="row tight mt-add" id="mt-add">
          <input id="mt-new-label" placeholder="Eigener Punkt, z. B. Hotend-Schrauben nachziehen" required>
          <input id="mt-new-every" type="number" min="1" value="100" aria-label="Intervall">
          <select id="mt-new-unit" aria-label="Einheit"><option value="h">Druckstunden</option><option value="d">Tage</option></select>
          <button class="btn btn-small" type="submit">Hinzufügen</button></form>
        <p><button class="btn btn-small btn-ghost" id="mt-defaults">Standardliste wiederherstellen</button></p>` : ""}`;
    this.bindRows(box);
    box.querySelectorAll("li").forEach((li) => {
      const it = this.items.find((x) => x.id === li.dataset.id);
      const ev = li.querySelector("[data-mt-every]"), un = li.querySelector("[data-mt-unit]"), del = li.querySelector("[data-mt-del]");
      if (ev) ev.onchange = () => { const v = parseInt(ev.value, 10); if (v > 0) { it.every = v; this.save(); } };
      if (un) un.onchange = () => { it.unit = un.value; it.last_h = this.hours; it.last_t = Date.now() / 1000; this.save(); };
      if (del) del.onclick = () => { if (confirm(`„${it.label}“ entfernen?`)) { this.items = this.items.filter((x) => x !== it); this.save(); } };
    });
    const add = box.querySelector("#mt-add");
    if (add) add.onsubmit = (e) => {
      e.preventDefault();
      const label = box.querySelector("#mt-new-label").value.trim();
      const every = parseInt(box.querySelector("#mt-new-every").value, 10);
      if (!label || !(every > 0)) return;
      this.items.push({ id: "c" + Date.now().toString(36), label, every, unit: box.querySelector("#mt-new-unit").value, last_h: this.hours, last_t: Date.now() / 1000 });
      this.save();
    };
    const def = box.querySelector("#mt-defaults");
    if (def) def.onclick = () => {
      if (!confirm("Standardliste wiederherstellen? Eigene Punkte bleiben, fehlende Standardpunkte kommen dazu.")) return;
      for (const d of MAINT_DEFAULTS) if (!this.items.some((x) => x.id === d.id)) this.items.push(Object.assign({}, d, { last_h: this.hours, last_t: Date.now() / 1000 }));
      this.save();
    };
  }
}
