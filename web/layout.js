/* Anpassbare Seiten: Widgets in Spalten anordnen, ein- und ausblenden.
 * Je Seite und Gerätegröße (Handy, Tablet, Desktop, Breitbild) eigene Anordnung.
 * Die Kacheln einer Zeile sind gleich hoch, die letzte Kachel jeder Spalte
 * reicht bis ganz unten – so schließen alle Spalten bündig ab.
 * Gespeichert pro Benutzer in Moonrakers Datenbank (Namespace monolith_user),
 * ersatzweise lokal im Browser. */
"use strict";

const DEVICES = [
  { id: "mobile", label: "Handy", max: 1, min: 0,
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/></svg>' },
  { id: "tablet", label: "Tablet", max: 2, min: 760,
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M17.5 12h.01"/></svg>' },
  { id: "desktop", label: "Desktop", max: 3, min: 1200,
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16v4"/></svg>' },
  { id: "wide", label: "Breitbild", max: 4, min: 1800,
    icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="1.5" y="5" width="21" height="11" rx="1.5"/><path d="M8 20h8M12 16v4"/></svg>' },
];

/* Standard-Spaltenzahl je Seite und Gerät; optional feste Startaufteilung */
const PAGE_DEFAULTS = {
  overview: {
    cols: { mobile: 1, tablet: 2, desktop: 3, wide: 4 },
    preset: {
      2: [["print", "temps", "extruder", "maintenance", "queue"], ["camera", "motion", "layers", "objects", "console"]],
      3: [["print", "maintenance", "queue"], ["camera", "temps", "layers"], ["motion", "extruder", "objects", "console"]],
      4: [["print", "maintenance"], ["camera", "temps"], ["motion", "extruder"], ["layers", "objects", "queue", "console"]],
    },
  },
  files: { cols: { mobile: 1, tablet: 1, desktop: 1, wide: 1 } },
  history: { cols: { mobile: 1, tablet: 1, desktop: 1, wide: 1 } },
  stats: { cols: { mobile: 1, tablet: 1, desktop: 2, wide: 2 },
    preset: { 2: [["stats", "stats-material"], ["stats-months", "stats-costs"]] } },
  spools: { cols: { mobile: 1, tablet: 2, desktop: 2, wide: 2 },
    preset: { 2: [["spool-active", "materials"], ["spool-list"]] } },
  calib: { cols: { mobile: 1, tablet: 1, desktop: 2, wide: 2 },
    preset: { 2: [["zoffset", "mesh", "pa"], ["first-layer", "mesh-plan", "shaper"]] } },
  "settings-printer": { cols: { mobile: 1, tablet: 1, desktop: 2, wide: 2 },
    preset: { 2: [["startseq", "setup"], ["config", "device", "cams"]] } },
  "settings-access": { cols: { mobile: 1, tablet: 2, desktop: 2, wide: 3 },
    preset: { 2: [["users", "notify"], ["slicer"]], 3: [["users"], ["slicer"], ["notify"]] } },
  "settings-updates": { cols: { mobile: 1, tablet: 2, desktop: 2, wide: 2 } },
  "settings-system": { cols: { mobile: 1, tablet: 2, desktop: 2, wide: 2 } },
};

const LICON = {
  drag: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5.5" cy="3.5" r="1.2"/><circle cx="10.5" cy="3.5" r="1.2"/><circle cx="5.5" cy="8" r="1.2"/><circle cx="10.5" cy="8" r="1.2"/><circle cx="5.5" cy="12.5" r="1.2"/><circle cx="10.5" cy="12.5" r="1.2"/></svg>',
  up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>',
  down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>',
  left: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 4l-4 4 4 4"/></svg>',
  right: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
};

const PAGE_NAMES = { overview: "Übersicht", files: "Dateien", history: "Verlauf", stats: "Statistik", spools: "Spulen", calib: "Kalibrierung",
  "settings-printer": "Einstellungen · Drucker", "settings-access": "Einstellungen · Benutzer & Zugang",
  "settings-updates": "Einstellungen · Updates & Sicherungen", "settings-system": "Einstellungen · System" };

class LayoutManager {
  constructor() {
    this.data = { v: 2, tabs: {} };   // {tabs: {tab: {device: {cols: [[id]], hidden: [id]}}}}
    this.userKey = "_";
    this.saveTimer = null;
    this.device = this.currentDevice();
    this.editDevice = this.device;
    // Nur reagieren, wenn sich "hidden" wirklich ändert (gleicher Wert erzeugt auch einen Eintrag)
    this.observer = new MutationObserver((recs) => {
      if (recs.some((r) => (r.oldValue !== null) !== r.target.hasAttribute("hidden"))) this.schedulePlace();
    });
    window.addEventListener("resize", () => {
      const d = this.currentDevice();
      if (d !== this.device) { this.device = d; this.applyAll(); }
      this.fitAll();
    });
    // Kopf- oder Seitenleiste ändert ihre Höhe (Banner, Umbruch): Übersicht neu einpassen
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => this.fitAll());
      document.querySelectorAll(".appbar, .pagebar").forEach((el) => ro.observe(el));
    }
  }

  currentDevice() {
    const w = window.innerWidth;
    return DEVICES.slice().reverse().find((d) => w >= d.min).id;
  }
  dev(id) { return DEVICES.find((d) => d.id === id); }
  tabs() { return [...document.querySelectorAll(".tab:not([data-sidenav])")]; }
  widgetsOf(tabEl) { return [...tabEl.querySelectorAll(":scope > .widget, :scope > .lay-col > .widget")]; }
  tabName(tabEl) { return tabEl.id.replace("tab-", ""); }
  title(tabEl, id) { const w = this.widgetsOf(tabEl).find((x) => x.dataset.widget === id); return (w && w.dataset.title) || id; }

  /** Übersicht auf Desktop/Breitbild: alles auf einen Bildschirm, ohne Scrollen.
   *  Die Spalten bekommen die freie Höhe, Kacheln mit Kamera/Diagramm/Liste teilen sich den Rest. */
  fit(tabEl) {
    if (!tabEl || !tabEl.hasAttribute("data-fit")) return;
    const on = (this.device === "desktop" || this.device === "wide") && window.innerHeight >= 760 && !tabEl.hidden;
    tabEl.classList.toggle("fit", on);
    if (!on) { tabEl.style.height = ""; return; }
    const top = tabEl.getBoundingClientRect().top + window.scrollY;
    const h = Math.max(480, Math.floor(window.innerHeight - top - 12));
    if (tabEl.style.height !== h + "px") {
      tabEl.style.height = h + "px";
      window.dispatchEvent(new Event("monolith-layout"));
    }
  }
  fitAll() { document.querySelectorAll(".tab[data-fit]").forEach((t) => this.fit(t)); }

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
    this.data = data && data.v === 2 && data.tabs ? data : { v: 2, tabs: {} };   // alte Anordnung (v1) verwerfen
    // Übersicht passt jetzt auf eine Bildschirmhöhe: einmalig die neue Standardaufteilung
    // für Desktop/Breitbild nehmen (die alte war für eine lange, scrollende Seite gedacht)
    if (!this.data.overviewFit) {
      const ov = this.data.tabs.overview;
      if (ov) { delete ov.desktop; delete ov.wide; }
      this.data.overviewFit = 1;
      if (data) this.save();
    }
    this.applyAll();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try { localStorage.setItem("monolith.layout." + this.userKey, JSON.stringify(this.data)); } catch (e) { /* egal */ }
      try {
        await App.api.call("server.database.post_item", { namespace: "monolith_user", key: "layout_" + this.userKey, value: this.data });
      } catch (e) { /* Zuschauer dürfen nicht schreiben – lokal reicht */ }
    }, 400);
  }

  /** Anordnung einer Seite für ein Gerät; fehlende Widgets werden ergänzt. */
  layoutFor(tabEl, device) {
    const tab = this.tabName(tabEl);
    const t = this.data.tabs[tab] || (this.data.tabs[tab] = {});
    const ids = this.widgetsOf(tabEl).map((w) => w.dataset.widget);
    let l = t[device];
    if (!l || !Array.isArray(l.cols) || !l.cols.length) l = t[device] = this.defaultLayout(tab, device, ids);
    l.hidden = (l.hidden || []).filter((id) => ids.includes(id));
    const max = this.dev(device).max;
    if (l.cols.length > max) l.cols = this.reshape(l.cols, max);
    l.cols = l.cols.map((c) => c.filter((id) => ids.includes(id)));
    const known = new Set(l.cols.flat());
    for (const id of ids) {
      if (known.has(id)) continue;
      const shortest = l.cols.reduce((a, c, i) => (c.length < l.cols[a].length ? i : a), 0);
      l.cols[shortest].push(id);
    }
    return l;
  }

  defaultLayout(tab, device, ids) {
    const pd = PAGE_DEFAULTS[tab] || { cols: { mobile: 1, tablet: 2, desktop: 2, wide: 3 } };
    const n = Math.min(this.dev(device).max, pd.cols[device] || 1);
    const preset = pd.preset && pd.preset[n];
    let cols;
    if (n === 1) cols = [ids.slice()];
    else if (preset) cols = preset.map((c) => c.filter((id) => ids.includes(id)));
    else { cols = Array.from({ length: n }, () => []); ids.forEach((id, i) => cols[i % n].push(id)); }
    return { cols, hidden: [] };
  }

  /** Spaltenzahl ändern: Reihenfolge bleibt, Widgets werden neu verteilt. */
  reshape(cols, n) {
    const flat = [];
    const longest = Math.max(...cols.map((c) => c.length));
    for (let r = 0; r < longest; r++) cols.forEach((c) => { if (c[r]) flat.push(c[r]); });
    const out = Array.from({ length: n }, () => []);
    if (n === 1) { out[0] = cols.flat(); return out; }
    flat.forEach((id, i) => out[i % n].push(id));
    return out;
  }

  // ---------------------------------------------------------------- Anwenden
  applyAll() { this.tabs().forEach((t) => this.apply(t)); }

  apply(tabEl) {
    const l = this.layoutFor(tabEl, this.device);
    for (const w of this.widgetsOf(tabEl)) {
      w.classList.toggle("widget-hidden", l.hidden.includes(w.dataset.widget));
      this.observer.observe(w, { attributes: true, attributeFilter: ["hidden"], attributeOldValue: true });
    }
    this.place(tabEl);
  }

  schedulePlace() {
    if (this._placing) return;
    this._placing = requestAnimationFrame(() => { this._placing = null; this.tabs().forEach((t) => this.place(t)); });
  }

  /** Widgets ins Raster setzen: Spalte = Spalte, Zeile = Position in der Spalte. */
  place(tabEl) {
    const l = this.layoutFor(tabEl, this.device);
    const byId = Object.fromEntries(this.widgetsOf(tabEl).map((w) => [w.dataset.widget, w]));
    const visible = (id) => byId[id] && !byId[id].hidden && !byId[id].classList.contains("widget-hidden");
    const cols = l.cols.map((c) => c.filter(visible)).filter((c, i, all) => c.length || all.every((x) => !x.length));
    const n = Math.max(1, cols.length);
    const sig = JSON.stringify(cols);
    this.fit(tabEl);
    if (tabEl._layoutSig === sig) return;
    tabEl._layoutSig = sig;
    // Mittlere Spalten etwas breiter (Kamera, Bewegung), äußere schmaler – wie bei Mainsail
    tabEl.style.gridTemplateColumns = n >= 3
      ? Array.from({ length: n }, (_, i) => (i === 0 || i === n - 1 ? "minmax(0, 1fr)" : "minmax(0, 1.35fr)")).join(" ")
      : `repeat(${n}, minmax(0, 1fr))`;
    if (tabEl.hasAttribute("data-columns")) {
      this.placeColumns(tabEl, cols, byId);
      this.fit(tabEl);
      window.dispatchEvent(new Event("monolith-layout"));
      return;
    }
    const rows = Math.max(1, ...cols.map((c) => c.length));
    cols.forEach((c, ci) => c.forEach((id, ri) => {
      const w = byId[id];
      w.style.gridColumn = String(ci + 1);
      // Letzte Kachel der Spalte füllt bis unten, damit alle Spalten bündig enden
      w.style.gridRow = ri === c.length - 1 ? `${ri + 1} / ${rows + 1}` : String(ri + 1);
    }));
    // DOM-Reihenfolge = Lesereihenfolge (Spalte für Spalte), wichtig für Tastatur und Screenreader.
    // Nur umsortieren, wenn nötig (verschieben lädt z. B. den Kamerastrom neu).
    const order = cols.flat().concat(Object.keys(byId).filter((id) => !cols.flat().includes(id)));
    const now = this.widgetsOf(tabEl).map((w) => w.dataset.widget);
    if (order.join() !== now.join()) order.forEach((id) => tabEl.appendChild(byId[id]));
    window.dispatchEvent(new Event("monolith-layout"));
  }

  /** Echte Spalten (div.lay-col): jede Spalte ist unabhängig hoch – nötig, damit die
   *  Übersicht auf eine Bildschirmhöhe passt. Verschiebt nur, was sich geändert hat. */
  placeColumns(tabEl, cols, byId) {
    const colEls = [...tabEl.querySelectorAll(":scope > .lay-col")];
    while (colEls.length < cols.length) {
      const d = document.createElement("div");
      d.className = "lay-col";
      tabEl.appendChild(d);
      colEls.push(d);
    }
    while (colEls.length > cols.length) {
      const d = colEls.pop();
      [...d.children].forEach((w) => tabEl.appendChild(w));
      d.remove();
    }
    const placed = new Set(cols.flat());
    // Nicht sichtbare Kacheln aus den Spalten nehmen (bleiben versteckt im Reiter)
    Object.entries(byId).forEach(([id, w]) => { if (!placed.has(id) && w.parentElement !== tabEl) tabEl.appendChild(w); });
    cols.forEach((c, ci) => c.forEach((id, ri) => {
      const w = byId[id];
      w.style.gridColumn = ""; w.style.gridRow = "";
      if (colEls[ci].children[ri] !== w) colEls[ci].insertBefore(w, colEls[ci].children[ri] || null);
    }));
  }

  // ---------------------------------------------------------------- Dialog „Oberfläche anpassen“
  open() {
    this.tabEl = document.querySelector(".tab:not([hidden]):not([data-sidenav])");
    if (!this.tabEl) return;
    this.editDevice = this.device;
    let dlg = document.querySelector("#layout-dialog");
    if (!dlg) {
      dlg = document.createElement("dialog");
      dlg.id = "layout-dialog";
      dlg.className = "layout-dialog";
      document.body.appendChild(dlg);
      dlg.addEventListener("close", () => { this.applyAll(); });
    }
    this.dlg = dlg;
    this.renderDialog();
    dlg.showModal();
  }

  renderDialog() {
    const tab = this.tabName(this.tabEl), dev = this.editDevice;
    const l = this.layoutFor(this.tabEl, dev);
    const max = this.dev(dev).max;
    const here = this.device;
    this.dlg.style.width = `min(calc(100vw - 24px), ${Math.max(720, l.cols.length * 300 + 60)}px)`;
    this.dlg.innerHTML = `
      <form method="dialog" class="ld-head">
        <h2>Oberfläche anpassen <span class="muted">– ${escapeHtml(PAGE_NAMES[tab] || tab)}</span></h2>
        <button class="ld-x" aria-label="Schließen">${LICON.close}</button>
      </form>
      <div class="ld-devices" role="group" aria-label="Gerätegröße">
        ${DEVICES.map((d) => `<button type="button" data-dev="${d.id}" class="${d.id === dev ? "on" : ""}" aria-pressed="${d.id === dev}">
          ${d.icon}<span>${d.label}</span>${d.id === here ? '<i class="ld-here">dieses Gerät</i>' : ""}</button>`).join("")}
      </div>
      <div class="ld-cols-pick">
        <span class="label">Spalten</span>
        <div class="seg" role="group" aria-label="Anzahl Spalten">
          ${Array.from({ length: max }, (_, i) => i + 1).map((n) => `<button type="button" data-ncols="${n}" class="${n === l.cols.length ? "active" : ""}">${n}</button>`).join("")}
        </div>
        <span class="muted small">Ziehen am Griff verschiebt, das Häkchen blendet ein und aus.</span>
      </div>
      <div class="ld-board" style="grid-template-columns: repeat(${l.cols.length}, minmax(0, 1fr))">
        ${l.cols.map((c, ci) => `<ol class="ld-col" data-col="${ci}" aria-label="Spalte ${ci + 1}">
          ${c.filter((id) => this.allowed(id)).map((id, ri, cc) => {
            const on = !l.hidden.includes(id);
            return `<li class="ld-item ${on ? "" : "is-off"}" data-id="${id}" draggable="true">
              <span class="ld-grip" aria-hidden="true">${LICON.drag}</span>
              <label><input type="checkbox" ${on ? "checked" : ""} data-toggle="${id}"> <span>${escapeHtml(this.title(this.tabEl, id))}</span></label>
              <span class="ld-move">
                ${ri > 0 ? `<button type="button" data-mv="up" aria-label="${escapeHtml(this.title(this.tabEl, id))} nach oben">${LICON.up}</button>` : ""}
                ${ri < cc.length - 1 ? `<button type="button" data-mv="down" aria-label="nach unten">${LICON.down}</button>` : ""}
                ${ci > 0 ? `<button type="button" data-mv="left" aria-label="in die Spalte links">${LICON.left}</button>` : ""}
                ${ci < l.cols.length - 1 ? `<button type="button" data-mv="right" aria-label="in die Spalte rechts">${LICON.right}</button>` : ""}
              </span>
            </li>`;
          }).join("")}
        </ol>`).join("")}
      </div>
      <div class="ld-foot">
        <button type="button" class="btn btn-warn" data-ld-reset>Standard wiederherstellen</button>
        <button type="button" class="btn btn-primary" data-ld-done>Fertig</button>
      </div>`;
    const d = this.dlg;
    d.querySelectorAll("[data-dev]").forEach((b) => (b.onclick = () => { this.editDevice = b.dataset.dev; this.renderDialog(); }));
    d.querySelectorAll("[data-ncols]").forEach((b) => (b.onclick = () => { l.cols = this.reshape(l.cols, +b.dataset.ncols); this.changed(); }));
    d.querySelectorAll("[data-toggle]").forEach((cb) => (cb.onchange = () => {
      l.hidden = l.hidden.filter((x) => x !== cb.dataset.toggle);
      if (!cb.checked) l.hidden.push(cb.dataset.toggle);
      this.changed();
    }));
    d.querySelectorAll("[data-mv]").forEach((b) => (b.onclick = () => {
      const id = b.closest("[data-id]").dataset.id;
      this.moveItem(l, id, b.dataset.mv);
      this.changed();
      const again = this.dlg.querySelector(`[data-id="${id}"] [data-mv="${b.dataset.mv}"]`) || this.dlg.querySelector(`[data-id="${id}"] input`);
      if (again) again.focus();
    }));
    d.querySelector("[data-ld-reset]").onclick = () => {
      delete (this.data.tabs[tab] || {})[dev];
      this.changed();
    };
    d.querySelector("[data-ld-done]").onclick = () => d.close();
    this.bindDrag(l);
  }

  /** Widgets, die die Rolle gar nicht sehen darf, nicht im Dialog zeigen */
  allowed(id) {
    const w = this.widgetsOf(this.tabEl).find((x) => x.dataset.widget === id);
    return !w || !w.dataset.need || App.can(w.dataset.need);
  }

  moveItem(l, id, dir) {
    const ci = l.cols.findIndex((c) => c.includes(id));
    const c = l.cols[ci], ri = c.indexOf(id);
    if (dir === "up" && ri > 0) [c[ri - 1], c[ri]] = [c[ri], c[ri - 1]];
    if (dir === "down" && ri < c.length - 1) [c[ri + 1], c[ri]] = [c[ri], c[ri + 1]];
    if (dir === "left" || dir === "right") {
      const tj = ci + (dir === "left" ? -1 : 1);
      if (!l.cols[tj]) return;
      c.splice(ri, 1);
      l.cols[tj].splice(Math.min(ri, l.cols[tj].length), 0, id);
    }
  }

  bindDrag(l) {
    let dragId = null;
    this.dlg.querySelectorAll(".ld-item").forEach((li) => {
      li.addEventListener("dragstart", (e) => {
        dragId = li.dataset.id; li.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", dragId); } catch (err) { /* egal */ }
      });
      li.addEventListener("dragend", () => { li.classList.remove("dragging"); dragId = null; });
    });
    this.dlg.querySelectorAll(".ld-col").forEach((col) => {
      col.addEventListener("dragover", (e) => {
        if (!dragId) return;
        e.preventDefault();
        const dragged = this.dlg.querySelector(`.ld-item[data-id="${dragId}"]`);
        const after = [...col.querySelectorAll(".ld-item:not(.dragging)")].find((x) => e.clientY < x.getBoundingClientRect().top + x.offsetHeight / 2);
        col.insertBefore(dragged, after || null);
      });
      col.addEventListener("drop", (e) => {
        e.preventDefault();
        l.cols = [...this.dlg.querySelectorAll(".ld-col")].map((c) => [...c.querySelectorAll(".ld-item")].map((x) => x.dataset.id));
        this.changed();
      });
    });
  }

  changed() {
    this.save();
    if (this.editDevice === this.device) this.apply(this.tabEl);
    this.renderDialog();
  }
}

window.LayoutManager = LayoutManager;
