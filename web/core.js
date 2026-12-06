/* monolithOS – Grundlagen: Hilfsfunktionen, Moonraker-Client, App-Zustand */
"use strict";

// =================================================================== Hilfen
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
function storageGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function storageSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { /* egal */ } }

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return "–";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
function fmtHours(sec) {
  if (!sec) return "0 h";
  const h = sec / 3600;
  return h >= 10 ? `${Math.round(h)} h` : `${h.toFixed(1).replace(".", ",")} h`;
}
function fmtMeters(mm) {
  const m = (mm || 0) / 1000;
  return m >= 100 ? `${Math.round(m)} m` : `${m.toFixed(1).replace(".", ",")} m`;
}
function fmtDate(ts) {
  return new Date(ts * 1000).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" });
}

// =================================================================== Mehrere Drucker
// Liste in localStorage: [{id, name, host}]. host "keller.local" / "keller.local:7125" für
// einen anderen Pi, "/p2" für einen weiteren Drucker an diesem Pi (über nginx), leer bzw.
// kein aktiver Eintrag = der Drucker, von dem die Seite kommt.
function printerList() {
  try {
    const l = JSON.parse(storageGet("monolith.printers") || "[]");
    return Array.isArray(l) ? l.filter((p) => p && p.id && typeof p.host === "string") : [];
  } catch (e) { return []; }
}
function savePrinterList(list) { storageSet("monolith.printers", JSON.stringify(list)); }
function printerHost(p) {
  if (!p || !p.host) return location.host;
  return p.host.startsWith("/") ? location.host + p.host : p.host;
}
function activePrinter() {
  const id = new URLSearchParams(location.search).get("printer") || storageGet("monolith.activePrinter");
  return printerList().find((p) => p.id === id && p.host) || null;
}
/** Schlüssel für Anmeldedaten: je Drucker getrennt (der Drucker der Seite behält die alten Schlüssel) */
function printerKey(key, p = activePrinter()) { return p && p.host ? `${key}@${p.host}` : key; }

function resolveHost() {
  const param = new URLSearchParams(location.search).get("host");
  if (param) { storageSet("monolith.host", param); return param; }
  const ap = activePrinter();
  if (ap) return printerHost(ap);
  const isNativeApp = !!(window.Capacitor && window.Capacitor.isNativePlatform &&
    window.Capacitor.isNativePlatform()) || location.protocol === "capacitor:";
  if (!isNativeApp && /^https?:$/.test(location.protocol) && location.host) return location.host;
  return storageGet("monolith.host");
}

function toast(msg, isError) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " toast-err" : "");
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => (t.hidden = true), isError ? 6000 : 3500);
}

// =================================================================== Moonraker-Client
class Moonraker {
  constructor(host, handlers) {
    this.host = host;
    this.handlers = handlers;
    this.nextId = 1;
    this.pending = new Map();
    this.retryMs = 1000;
    this.connect();
  }
  get secure() { return location.protocol === "https:"; }
  get httpBase() { return (this.secure ? "https://" : "http://") + this.host; }
  /** ohne Pfad (z. B. für Kamera und Spoolman, die nginx am Pi direkt ausliefert) */
  get origin() { return (this.secure ? "https://" : "http://") + this.host.replace(/\/.*$/, ""); }
  get hostname() { return this.host.replace(/\/.*$/, "").replace(/:\d+$/, ""); }

  connect() {
    this.ws = new WebSocket((this.secure ? "wss://" : "ws://") + this.host + "/websocket");
    this.ws.onopen = () => { this.retryMs = 1000; this.handlers.onOpen(); };
    this.ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error("Verbindung getrennt"));
      this.pending.clear();
      this.handlers.onClose();
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 10000);
    };
    this.ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message);
          err.code = msg.error.code;
          p.reject(err);
        } else p.resolve(msg.result);
      } else if (msg.method) {
        this.handlers.onNotify(msg.method, msg.params || []);
      }
    };
  }
  reconnect() { this.retryMs = 200; if (this.ws) this.ws.close(); }

  call(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) { reject(new Error("Nicht verbunden")); return; }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", method, params: params || {}, id }));
    });
  }
  gcode(script) { return this.call("printer.gcode.script", { script }); }

  async http(method, path, body, token) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetch(this.httpBase + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch (e) { /* leer */ }
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || "HTTP " + res.status);
      err.code = res.status;
      throw err;
    }
    return data ? data.result : null;
  }

  async upload(file, _token, root = "gcodes", path = "") {
    const res = await App.authFetch("/server/files/upload", {
      method: "POST",
      body: () => {
        const form = new FormData();
        form.append("root", root);
        if (path) form.append("path", path);
        form.append("file", file, file.name);
        return form;
      },
    });
    if (!res.ok) {
      let msg = "Upload fehlgeschlagen (" + res.status + ")";
      try { msg = (await res.json()).error.message || msg; } catch (e) { /* egal */ }
      throw new Error(msg);
    }
    return res.json();
  }
}

const isAuthError = (e) => e && (e.code === 401 || /unauthori/i.test(e.message || ""));
const isMissing = (e) => e && (e.code === 404 || e.code === -32601 || /not found|no method/i.test(e.message || ""));

// =================================================================== App-Zustand
const SUBSCRIBE = {
  print_stats: null, display_status: null, virtual_sdcard: ["progress", "file_position"],
  extruder: ["temperature", "target", "pressure_advance", "smooth_time", "can_extrude"], heater_bed: ["temperature", "target"],
  toolhead: ["position", "homed_axes", "max_accel", "axis_minimum", "axis_maximum"], monolith: null, manual_probe: null,
  save_variables: ["variables"],
  bed_mesh: ["profile_name", "mesh_min", "mesh_max", "probed_matrix", "profiles"],
  webhooks: ["state", "state_message"],
  exclude_object: ["objects", "current_object", "excluded_objects"],
  configfile: ["save_config_pending"],
  gcode_move: ["homing_origin", "gcode_position", "speed_factor", "extrude_factor"], pause_resume: ["is_paused"],
  "gcode_macro _MONOLITH_MATERIALS": ["defaults"], "gcode_macro _MONOLITH_START_DEFAULTS": ["cfg"], "gcode_macro _MONOLITH_STATE": null,
  "filament_switch_sensor filament": ["filament_detected", "enabled"],
};
const ROLE_LABEL = { admin: "Admin", bediener: "Bediener", zuschauer: "Zuschauer" };
const ROLE_RANK = { zuschauer: 0, bediener: 1, admin: 2 };
const STATE_LABEL = {
  standby: ["Bereit", ""], printing: ["Druckt", "pill-ok"], paused: ["Pausiert", "pill-warn"],
  complete: ["Fertig", "pill-ok"], cancelled: ["Abgebrochen", "pill-warn"], error: ["Fehler", "pill-off"],
};
const JOB_LABEL = {
  completed: ["Fertig", "pill-ok"], cancelled: ["Abgebrochen", "pill-warn"], error: ["Fehler", "pill-off"],
  in_progress: ["Läuft", ""], klippy_shutdown: ["Klipper gestoppt", "pill-off"],
  klippy_disconnect: ["Verbindung verloren", "pill-off"], server_exit: ["Unterbrochen", "pill-off"],
  interrupted: ["Unterbrochen", "pill-off"],
};

const App = {
  version: "0.9.0",          // bei einem Release mit klippy_extras/monolith.py SOFTWARE_VERSION hochzählen
  api: null,
  state: {},
  role: "zuschauer",
  username: null,
  loginRequired: false,
  klippyReady: false,
  settings: {},
  webcams: [],
  spools: [],
  activeSpoolId: null,
  // Ohne „angemeldet bleiben“ liegt die Anmeldung nur im Speicher: Neu laden = neu anmelden
  remember: storageGet("monolith.remember") === "1",
  token: storageGet("monolith.remember") === "1" ? storageGet(printerKey("monolith.token")) : null,
  refreshToken: storageGet("monolith.remember") === "1" ? storageGet(printerKey("monolith.refresh")) : null,
  toast,
  can(min) { return ROLE_RANK[this.role] >= ROLE_RANK[min]; },
};
window.App = App;

let chart = null;
let wizard = null;
let calib = null;
let meshPlan = null;
let printCtl = null;
let admin = null;
let layout = null;
let jogStep = 10;
let lastPrintState = null;

function merge(target, src) {
  for (const [k, v] of Object.entries(src)) {
    if (v && typeof v === "object" && !Array.isArray(v)) { target[k] = target[k] || {}; merge(target[k], v); }
    else target[k] = v;
  }
}

// Während gescrollt wird (vor allem iPhone/Safari), keine großen Bereiche neu zeichnen:
// Ersetzte Elemente unter dem Finger brechen dort die Scroll-Geste ab, und
// Größenänderungen während des Nachlaufs lassen die Seite springen.
App.scrolling = false;
let scrollIdleTimer = null;
function markScrolling() {
  App.scrolling = true;
  clearTimeout(scrollIdleTimer);
  scrollIdleTimer = setTimeout(() => {
    App.scrolling = false;
    if (chart) chart.render();
    if (window.layerView) layerView.draw(false);
  }, 400);
}
window.addEventListener("scroll", markScrolling, { passive: true });
window.addEventListener("touchmove", markScrolling, { passive: true });
window.addEventListener("touchstart", markScrolling, { passive: true });
window.addEventListener("monolith-layout", () => { if (chart) chart.render(); });

function setConn(text, cls) { const c = $("#conn"); c.textContent = text; c.className = "pill " + cls; }

function log(line, cls) {
  const el = $("#console");
  const div = document.createElement("div");
  if (cls) div.className = cls;
  div.textContent = line;
  el.appendChild(div);
  while (el.childNodes.length > 300) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}

async function run(fn) { try { return await fn(); } catch (e) { toast(e.message, true); log("Fehler: " + e.message, "err"); } }
function send(script) { log("> " + script.replace(/\n/g, " | "), "sent"); return run(() => App.api.gcode(script)); }
