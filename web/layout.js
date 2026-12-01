/* Anpassbare Widgets: Reihenfolge, Breite, Höhe und Sichtbarkeit je Seite.
 * Gespeichert pro Benutzer in Moonrakers Datenbank (Namespace monolith_user),
 * ersatzweise lokal im Browser. */
"use strict";

const WIDGET_WIDTHS = [[2, "⅓"], [3, "½"], [4, "⅔"], [6, "Ganz"]];
const WIDGET_HEIGHTS = [["auto", "Auto"], ["m", "Mittel"], ["l", "Groß"]];
const WIDGET_DEFAULTS = {
  print: { w: 3 }, objects: { w: 3 }, camera: { w: 3, h: "m" }, temps: { w: 3 }, motion: { w: 3 }, maintenance: { w: 3 }, console: { w: 6 },
  files: { w: 6 },
  stats: { w: 6 }, jobs: { w: 6 },
  "spool-active": { w: 2 }, "spool-list": { w: 4 }, materials: { w: 6 },
  mesh: { w: 6 }, "mesh-plan": { w: 6 }, "first-layer": { w: 6 }, shaper: { w: 6 }, pa: { w: 6 },
  account: { w: 2 }, device: { w: 2 }, users: { w: 2 }, notify: { w: 2 }, cams: { w: 2 },
  config: { w: 6 }, backups: { w: 2 }, updates: { w: 2 }, diag: { w: 2 }, services: { w: 4 }, setup: { w: 2 }, slicer: { w: 4 },
};

const ICON = {
  drag: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5" cy="4" r="1.3"/><circle cx="11" cy="4" r="1.3"/><circle cx="5" cy="8" r="1.3"/><circle cx="11" cy="8" r="1.3"/><circle cx="5" cy="12" r="1.3"/><circle cx="11" cy="12" r="1.3"/></svg>',
  up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  hide: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
};

class LayoutManager {
  constructor() {
    this.layouts = {};       // {tab: {order:[], size:{id:{w,h}}, hidden:[]}}
    this.editing = false;
    this.userKey = "_";
    this.dragId = null;
    this.saveTimer = null;
  }

  tabs() { return [...document.querySelectorAll(".tab")]; }
  widgetsOf(tabEl) { return [...tabEl.querySelectorAll(":scope > .widget")]; }
  tabName(tabEl) { return tabEl.id.replace("tab-", ""); }

  // ---------------------------------------------------------------- Laden/Speichern
  async load(username) {
    this.userKey = username && !username.startsWith("_") ? username : "_";
    let data = null;
    try {
      const r = await App.api.call("server.database.get_item", { namespace: "monolith_user", key: "layout_" + this.userKey });
      data = r.value;
    } catch (e) { /* noch nichts gespeichert */ }
    if (!data) {
      try { data = JSON.parse(localStorage.getItem("monolith.layout." + this.userKey) || "null"); } catch (e) { data = null; }
    }
    this.layouts = data && typeof data === "object" ? data : {};
    this.applyAll();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try { localStorage.setItem("monolith.layout." + this.userKey, JSON.stringify(this.layouts)); } catch (e) { /* egal */ }
      try {
        await App.api.call("server.database.post_item", { namespace: "monolith_user", key: "layout_" + this.userKey, value: this.layouts });
      } catch (e) { /* Zuschauer dürfen nicht schreiben – lokal reicht */ }
    }, 400);
  }

  layoutFor(tab) {
    const l = this.layouts[tab] || (this.layouts[tab] = {});
    l.order = l.order || [];
    l.size = l.size || {};
    l.hidden = l.hidden || [];
    return l;
  }

  sizeOf(tab, id) {
    const s = this.layoutFor(tab).size[id] || {};
    const d = WIDGET_DEFAULTS[id] || { w: 3 };
    return { w: s.w || d.w || 3, h: s.h || d.h || "auto" };
  }

  // ---------------------------------------------------------------- Anwenden
  applyAll() { this.tabs().forEach((t) => this.apply(t)); }

  apply(tabEl) {
    const tab = this.tabName(tabEl);
    const l = this.layoutFor(tab);
    const widgets = this.widgetsOf(tabEl);
    const byId = Object.fromEntries(widgets.map((w) => [w.dataset.widget, w]));
    // Reihenfolge: gespeicherte zuerst, neue Widgets hinten anhängen
    const order = l.order.filter((id) => byId[id]).concat(widgets.map((w) => w.dataset.widget).filter((id) => !l.order.includes(id)));
    order.forEach((id) => tabEl.appendChild(byId[id]));
    for (const w of widgets) {
      const id = w.dataset.widget, sz = this.sizeOf(tab, id);
      w.dataset.w = sz.w;
      w.dataset.h = sz.h;
      w.classList.toggle("widget-hidden", l.hidden.includes(id));
      if (this.editing) this.decorate(w, tab);
    }
    this.renderTray(tabEl);
    window.dispatchEvent(new Event("resize"));
  }

  // ---------------------------------------------------------------- Bearbeiten
  setEditing(on) {
    this.editing = on;
    document.body.classList.toggle("layout-editing", on);
    document.querySelectorAll(".widget-tools").forEach((t) => t.remove());
    this.applyAll();
    const btn = document.querySelector("#layout-edit");
    if (btn) { btn.textContent = on ? "Fertig" : "Anpassen"; btn.classList.toggle("btn-primary", on); btn.setAttribute("aria-pressed", on); }
  }

  decorate(w, tab) {
    if (w.querySelector(":scope > .widget-tools")) {
      this.syncTools(w, tab);
      return;
    }
    const id = w.dataset.widget;
    const tools = document.createElement("div");
    tools.className = "widget-tools";
    tools.innerHTML = `
      <span class="wt-drag" draggable="true" title="Ziehen zum Verschieben">${ICON.drag}</span>
      <span class="wt-title">${escapeHtml(w.dataset.title || id)}</span>
      <span class="wt-group" role="group" aria-label="Breite">${WIDGET_WIDTHS.map(([v, l]) => `<button type="button" data-w="${v}">${l}</button>`).join("")}</span>
      <span class="wt-group" role="group" aria-label="Höhe">${WIDGET_HEIGHTS.map(([v, l]) => `<button type="button" data-h="${v}">${l}</button>`).join("")}</span>
      <span class="wt-group">
        <button type="button" data-move="-1" title="Nach vorne" aria-label="Nach vorne">${ICON.up}</button>
        <button type="button" data-move="1" title="Nach hinten" aria-label="Nach hinten">${ICON.down}</button>
        <button type="button" data-hide title="Ausblenden" aria-label="Ausblenden">${ICON.hide}</button>
      </span>`;
    w.prepend(tools);
    tools.querySelectorAll("[data-w]").forEach((b) => (b.onclick = () => this.setSize(tab, id, { w: +b.dataset.w })));
    tools.querySelectorAll("[data-h]").forEach((b) => (b.onclick = () => this.setSize(tab, id, { h: b.dataset.h })));
    tools.querySelectorAll("[data-move]").forEach((b) => (b.onclick = () => this.move(w, +b.dataset.move)));
    tools.querySelector("[data-hide]").onclick = () => this.setHidden(tab, id, true);
    const handle = tools.querySelector(".wt-drag");
    handle.addEventListener("dragstart", (e) => {
      this.dragId = id;
      w.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", id); e.dataTransfer.setDragImage(w, 20, 20); } catch (err) { /* egal */ }
    });
    handle.addEventListener("dragend", () => { w.classList.remove("dragging"); this.dragId = null; this.storeOrder(w.parentElement); });
    w.addEventListener("dragover", (e) => {
      if (!this.dragId || this.dragId === id) return;
      e.preventDefault();
      const dragged = w.parentElement.querySelector(`[data-widget="${this.dragId}"]`);
      const r = w.getBoundingClientRect();
      const after = (e.clientY - r.top) / r.height > 0.5 || (e.clientX - r.left) / r.width > 0.66;
      w.parentElement.insertBefore(dragged, after ? w.nextSibling : w);
    });
    this.syncTools(w, tab);
  }

  syncTools(w, tab) {
    const sz = this.sizeOf(tab, w.dataset.widget);
    w.querySelectorAll(".widget-tools [data-w]").forEach((b) => b.classList.toggle("on", +b.dataset.w === +sz.w));
    w.querySelectorAll(".widget-tools [data-h]").forEach((b) => b.classList.toggle("on", b.dataset.h === sz.h));
  }

  setSize(tab, id, patch) {
    const l = this.layoutFor(tab);
    l.size[id] = Object.assign({}, this.sizeOf(tab, id), patch);
    this.apply(document.getElementById("tab-" + tab));
    this.save();
  }

  setHidden(tab, id, hidden) {
    const l = this.layoutFor(tab);
    l.hidden = l.hidden.filter((x) => x !== id);
    if (hidden) l.hidden.push(id);
    this.apply(document.getElementById("tab-" + tab));
    this.save();
  }

  move(w, dir) {
    const parent = w.parentElement;
    const list = this.widgetsOf(parent).filter((x) => !x.classList.contains("widget-hidden") && !x.hidden);
    const i = list.indexOf(w), j = i + dir;
    if (j < 0 || j >= list.length) return;
    parent.insertBefore(w, dir < 0 ? list[j] : list[j].nextSibling);
    this.storeOrder(parent);
  }

  storeOrder(tabEl) {
    if (!tabEl) return;
    this.layoutFor(this.tabName(tabEl)).order = this.widgetsOf(tabEl).map((w) => w.dataset.widget);
    this.save();
  }

  reset() {
    const tabEl = document.querySelector(".tab:not([hidden])");
    if (!tabEl || !confirm("Anordnung dieser Seite auf Standard zurücksetzen?")) return;
    delete this.layouts[this.tabName(tabEl)];
    location.reload();
  }

  renderTray(tabEl) {
    let tray = tabEl.querySelector(":scope > .widget-tray");
    const tab = this.tabName(tabEl);
    const hidden = this.layoutFor(tab).hidden.filter((id) => tabEl.querySelector(`[data-widget="${id}"]`));
    if (!this.editing) { if (tray) tray.remove(); return; }
    if (!tray) {
      tray = document.createElement("div");
      tray.className = "widget-tray";
      tabEl.prepend(tray);
    }
    const names = hidden.map((id) => {
      const w = tabEl.querySelector(`[data-widget="${id}"]`);
      return `<button type="button" class="btn btn-small" data-show="${id}">+ ${escapeHtml(w.dataset.title || id)}</button>`;
    }).join("");
    tray.innerHTML = `<span class="muted small">Ziehen am Griff verschiebt, die Knöpfe ändern Breite und Höhe.</span>
      ${hidden.length ? `<span class="tray-hidden"><span class="small">Ausgeblendet:</span> ${names}</span>` : ""}
      <button type="button" class="btn btn-small" data-reset>Standard wiederherstellen</button>`;
    tray.querySelectorAll("[data-show]").forEach((b) => (b.onclick = () => this.setHidden(tab, b.dataset.show, false)));
    tray.querySelector("[data-reset]").onclick = () => this.reset();
  }
}

window.LayoutManager = LayoutManager;
