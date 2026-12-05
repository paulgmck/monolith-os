/* Druckwarteschlange: Dateien einreihen, Reihenfolge ändern, nach jedem Druck
 * fragt die App "Bett frei?" und startet den nächsten erst nach Bestätigung.
 * Gespeichert in Moonrakers Datenbank (für alle Benutzer gleich). */
"use strict";

const QUEUE_KEY = "queue";

class PrintQueue {
  constructor() {
    this.items = [];          // [{id, filename, added, est}]
    this.loaded = false;
    this.key = "";
    this.starting = false;
    this.thumbs = new Map();  // Dateiname -> Promise<URL|null>
  }

  q(sel) { return document.querySelector(sel); }

  async load() {
    if (!App.api) return;
    try {
      const r = await App.api.call("server.database.get_item", { namespace: "monolith_user", key: QUEUE_KEY });
      this.items = Array.isArray(r.value) ? r.value.filter((i) => i && i.filename) : [];
    } catch (e) { this.items = []; }
    this.loaded = true;
    this.key = "";
    this.render();
  }

  async save() {
    this.key = "";
    this.render();
    try {
      await App.api.call("server.database.post_item", { namespace: "monolith_user", key: QUEUE_KEY, value: this.items });
    } catch (e) { App.toast("Warteschlange nicht gespeichert: " + e.message, true); }
  }

  /** Frisch laden, ändern, speichern – damit zwei Geräte sich nicht gegenseitig überschreiben */
  async mutate(fn) {
    await this.load();
    if (fn(this.items) === false) return;
    await this.save();
  }

  async add(filename) {
    let est = 0;
    try { est = (await App.api.call("server.files.metadata", { filename })).estimated_time || 0; } catch (e) { /* egal */ }
    await this.mutate((items) => { items.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), filename, added: Date.now() / 1000, est }); });
    App.toast(`„${filename.split("/").pop()}“ eingereiht (Platz ${this.items.length})`);
  }

  move(id, dir) {
    return this.mutate((items) => {
      const i = items.findIndex((x) => x.id === id), j = i + dir;
      if (i < 0 || j < 0 || j >= items.length) return false;
      [items[i], items[j]] = [items[j], items[i]];
    });
  }

  remove(id) { return this.mutate((items) => { const n = items.length; this.items = items.filter((x) => x.id !== id); return this.items.length !== n; }); }

  clear() { if (confirm("Warteschlange leeren?")) this.mutate(() => { this.items = []; }); }

  printState() { return (App.state.print_stats || {}).state || ""; }

  idle() { return ["standby", "complete", "cancelled", "error", ""].includes(this.printState()) && (App.state.webhooks || {}).state === "ready"; }

  async startNext() {
    if (this.starting) return;           // Doppelklick
    this.starting = true;
    try {
      await this.load();
      const next = this.items[0];
      if (!next) return;
      if (!this.idle()) { App.toast("Es läuft noch ein Druck", true); return; }
      if (!(await printCtl.confirmPrint(next.filename))) return;
      try {
        await App.api.call("printer.print.start", { filename: next.filename });
        await this.mutate(() => { this.items = this.items.filter((x) => x.id !== next.id); });
      } catch (e) {
        const gone = /not found|nicht gefunden|does not exist/i.test(e.message);
        App.toast(gone ? `„${next.filename}“ gibt es nicht mehr – aus der Warteschlange genommen` : e.message, true);
        if (gone) await this.mutate(() => { this.items = this.items.filter((x) => x.id !== next.id); });
      }
    } finally { this.starting = false; }
  }

  render() {
    const card = this.q("[data-widget=queue]");
    if (!card || !this.loaded) return;
    const idle = this.idle();
    const st = this.printState();
    const key = JSON.stringify([this.items, idle, st, App.can("bediener")]);
    if (key === this.key) return;
    this.key = key;
    card.classList.toggle("is-empty", !this.items.length);
    if (!this.items.length) {
      card.innerHTML = `<div class="card-head"><h2>Warteschlange</h2></div>
        <p class="muted small">Leer. In <a href="#files" data-go="files">Dateien</a> „Einreihen“ wählen – nach jedem Druck fragt die App, ob das Bett frei ist, und startet den nächsten.</p>`;
      const go = card.querySelector("[data-go]");
      if (go) go.onclick = (e) => { e.preventDefault(); showTab("files"); };
      return;
    }
    const can = App.can("bediener");
    const total = this.items.reduce((s, x) => s + (x.est || 0), 0);
    const next = this.items[0];
    const ask = idle && can
      ? `<div class="queue-next">
          <p><b>${st === "complete" ? "Druck fertig. " : ""}Bett frei?</b> Dann startet „${escapeHtml(next.filename.split("/").pop())}“.</p>
          <button class="btn btn-primary" id="queue-start">Nächsten Druck starten</button></div>`
      : "";
    card.innerHTML = `
      <div class="card-head"><h2>Warteschlange <span class="muted small">– ${this.items.length} Datei${this.items.length > 1 ? "en" : ""}${total ? ", zusammen ca. " + fmtTime(total) : ""}</span></h2>
        ${can ? '<button class="btn btn-small btn-ghost" id="queue-clear">Leeren</button>' : ""}</div>
      ${ask}
      <ol class="queue-list">${this.items.map((x, i) => `<li data-id="${escapeHtml(x.id)}">
          <span class="queue-thumb" data-thumb="${escapeHtml(x.filename)}">${FILE_ICON}</span>
          <span class="queue-name"><b></b><small class="muted">${x.est ? fmtTime(x.est) : ""}</small></span>
          ${can ? `<span class="queue-ctl">
            <button class="icon-btn small" data-q="up" ${i === 0 ? "disabled" : ""} aria-label="Nach vorne" title="Nach vorne">${LICON.up}</button>
            <button class="icon-btn small" data-q="down" ${i === this.items.length - 1 ? "disabled" : ""} aria-label="Nach hinten" title="Nach hinten">${LICON.down}</button>
            <button class="icon-btn small" data-q="del" aria-label="Entfernen" title="Entfernen">${LICON.close}</button></span>` : ""}
        </li>`).join("")}</ol>`;
    card.querySelectorAll(".queue-list li").forEach((li, i) => {
      li.querySelector(".queue-name b").textContent = this.items[i].filename.split("/").pop();
      li.title = this.items[i].filename;
    });
    card.querySelectorAll("[data-q]").forEach((b) => (b.onclick = () => {
      const id = b.closest("li").dataset.id;
      if (b.dataset.q === "up") this.move(id, -1);
      else if (b.dataset.q === "down") this.move(id, 1);
      else this.remove(id);
    }));
    const start = card.querySelector("#queue-start");
    if (start) start.onclick = () => this.startNext();
    const clear = card.querySelector("#queue-clear");
    if (clear) clear.onclick = () => this.clear();
    card.querySelectorAll("[data-thumb]").forEach((el) => this.thumb(el, el.dataset.thumb));
  }

  async thumb(el, filename) {
    if (!this.thumbs.has(filename)) {
      this.thumbs.set(filename, (async () => {
        const meta = await App.api.call("server.files.metadata", { filename });
        const t = bestThumb(meta);
        if (!t) return null;
        const dir = filename.includes("/") ? filename.slice(0, filename.lastIndexOf("/")) : "";
        return thumbUrl(thumbPathFor(dir, t));
      })().catch(() => null));
    }
    const url = await this.thumbs.get(filename);
    if (url && el.isConnected) el.innerHTML = `<img alt="" src="${url}">`;
  }
}
