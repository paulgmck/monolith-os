/* MonolithONE App – spricht über die Moonraker-JSON-RPC-API mit Klipper.
 * Läuft im Browser (vom Raspberry ausgeliefert) und als Smartphone-App
 * (PWA oder per Capacitor verpackt). */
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

function resolveHost() {
  const param = new URLSearchParams(location.search).get("host");
  if (param) { storageSet("monolith.host", param); return param; }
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
  get hostname() { return this.host.replace(/:\d+$/, ""); }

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
  token: storageGet("monolith.remember") === "1" ? storageGet("monolith.token") : null,
  refreshToken: storageGet("monolith.remember") === "1" ? storageGet("monolith.refresh") : null,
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

// =================================================================== Anmeldung
function saveTokens(token, refresh) {
  App.token = token; App.refreshToken = refresh;
  storageSet("monolith.token", App.remember ? token : null);
  storageSet("monolith.refresh", App.remember ? refresh : null);
}
if (!App.remember) { storageSet("monolith.token", null); storageSet("monolith.refresh", null); }

async function tryRefresh() {
  if (!App.refreshToken) return false;
  try {
    const r = await App.api.http("POST", "/access/refresh_jwt", { refresh_token: App.refreshToken });
    saveTokens(r.token, App.refreshToken);
    return true;
  } catch (e) {
    saveTokens(null, null);
    return false;
  }
}

function showLogin(msg) {
  const dlg = $("#login-dialog");
  $("#login-msg").textContent = msg || "Dieser Drucker ist durch eine Anmeldung geschützt.";
  if (dlg.open) return;              // nicht den Fokus wegnehmen, während jemand tippt
  dlg.showModal();
  // Nur fokussieren, wenn noch niemand in ein Feld tippt (sonst landet das Passwort im Benutzerfeld)
  setTimeout(() => { if (!dlg.contains(document.activeElement)) $("#login-user").focus(); }, 50);
}

App.createFirstAdmin = async (username, password) => {
  const r = await App.api.call("access.post_user", { username, password });
  await App.api.call("server.monolith.post_roles", { username, role: "admin" }).catch(() => {});
  saveTokens(r.token, r.refresh_token);
  App.api.reconnect();
  toast("Admin-Konto angelegt – Anmeldung ist jetzt aktiv");
};

/** fetch mit Anmeldung; bei abgelaufenem Token (401) einmal erneuern und wiederholen.
 *  body darf eine Funktion sein, die bei jedem Versuch neu erzeugt wird (FormData). */
App.authFetch = async (path, opts = {}) => {
  const attempt = () => {
    const headers = Object.assign({}, opts.headers || {});
    if (App.token) headers.Authorization = "Bearer " + App.token;
    const body = typeof opts.body === "function" ? opts.body() : opts.body;
    return fetch(App.api.httpBase + path, Object.assign({}, opts, { headers, body }));
  };
  let res = await attempt();
  if (res.status === 401 && App.refreshToken && (await tryRefresh())) res = await attempt();
  if (res.status === 401) { showLogin("Deine Anmeldung ist abgelaufen – bitte erneut anmelden."); }
  return res;
};
// Token vorsorglich erneuern (Moonraker-Tokens laufen nach 1 Stunde ab)
setInterval(() => { if (App.refreshToken && App.api) tryRefresh(); }, 45 * 60 * 1000);

async function logout() {
  try { await App.api.http("POST", "/access/logout", null, App.token); } catch (e) { /* egal */ }
  App.remember = false;
  storageSet("monolith.remember", null);
  saveTokens(null, null);
  closeUserPop();
  if ($("#account-dialog").open) $("#account-dialog").close();
  App.api.reconnect();
}

// =================================================================== Verbindungsablauf
async function onOpen() {
  setConn("Verbinde …", "pill-warn");
  const ident = { client_name: "MonolithONE App", version: "0.9.0", type: "web", url: "https://monolith.example" };
  const usedToken = App.token;
  if (usedToken) ident.access_token = usedToken;
  try {
    await App.api.call("server.connection.identify", ident);
  } catch (e) {
    // Inzwischen neu angemeldet? Dann gilt diese (alte) Verbindung nicht mehr –
    // auf keinen Fall die frischen Tokens löschen.
    if (App.token && App.token !== usedToken) { App.api.reconnect(); return; }
    if (usedToken && (await tryRefresh())) { App.api.reconnect(); return; }
    if (App.token !== usedToken) { App.api.reconnect(); return; }
    saveTokens(null, null);
    if (isAuthError(e)) {
      // Moonraker verlangt eine Anmeldung: Dialog zeigen statt endlos neu zu verbinden
      setConn("Anmeldung nötig", "pill-warn");
      showLogin();
      return;
    }
    setTimeout(() => App.api.reconnect(), 2000);
    return;
  }
  try {
    const info = await App.api.call("access.info");
    App.loginRequired = !!info.login_required;
  } catch (e) { App.loginRequired = false; }

  try {
    await App.api.call("server.info");
  } catch (e) {
    if (isAuthError(e)) { setConn("Anmeldung nötig", "pill-warn"); showLogin(); return; }
  }
  if ($("#login-dialog").open) $("#login-dialog").close();
  await loadRole();
  initKlippy();
  loadSettings();
  loadWebcams();
  loadHistory();
  loadSpools();
}

async function loadRole() {
  try {
    const r = await App.api.call("server.monolith.get_roles");
    App.role = r.me.role;
    App.username = r.me.username;
    App.roles = r.roles;
  } catch (e) {
    // Komponente fehlt (ältere Installation) -> Moonraker entscheidet allein
    App.role = "admin";
    App.username = null;
  }
  try { const u = await App.api.call("access.get_user"); App.username = u.username; } catch (e) { /* egal */ }
  applyRole();
  if (App.can("admin")) { loadUsers(); loadNotifications(); }
  layout.load(App.username);
}

function applyRole() {
  $$("[data-need]").forEach((el) => { el.hidden = !App.can(el.dataset.need); });
  const trusted = !App.username || App.username.startsWith("_");
  const name = trusted ? "Ohne Anmeldung" : App.username;
  $("#user-chip").textContent = trusted ? "–" : App.username.slice(0, 2).toUpperCase();
  $("#user-pop-name").textContent = name;
  $("#user-pop-role").textContent = ROLE_LABEL[App.role] + (trusted ? " – jeder im Netzwerk hat Zugriff" : "");
  $("#user-pop-logout").hidden = trusted;
  $("#account-info").textContent = trusted
    ? "Keine Anmeldung aktiv – jeder im Netzwerk hat vollen Zugriff. Unter Einstellungen → Benutzer & Zugang ein Konto anlegen, um das zu ändern."
    : `Angemeldet als ${App.username} (${ROLE_LABEL[App.role]}).`;
  $("#password-form").hidden = trusted;
  $("#logout").hidden = trusted;
  const active = document.querySelector(".tabs button.active");
  if (active && active.hidden) showTab("overview");
  render();
}

function closeUserPop() { $("#user-pop").hidden = true; $("#user-chip").setAttribute("aria-expanded", "false"); }

// =================================================================== Darstellung (hell/dunkel)
function applyTheme(mode) {
  if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
  $$("[data-theme-set]").forEach((b) => b.classList.toggle("active", b.dataset.themeSet === (mode || "auto")));
  const dark = mode === "dark" || (mode !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? "#0b1015" : "#15202b";
  if (chart) chart.render();
  if (admin) { admin._meshKey = null; admin.renderMesh(); }
}

async function initKlippy() {
  try {
    const info = await App.api.call("server.info");
    if (info.klippy_state !== "ready") {
      App.klippyReady = false;
      setConn("Klipper: " + info.klippy_state, "pill-warn");
      showKlippyProblem(info.klippy_state);
      setTimeout(initKlippy, 2000);
      return;
    }
    $("#klippy-banner").hidden = true;
    App._lastKlippyMsg = null;
    const res = await App.api.call("printer.objects.subscribe", { objects: SUBSCRIBE });
    merge(App.state, res.status);
    App.klippyReady = true;
    setConn("Verbunden", "pill-ok");
    render();
    loadFiles();
    loadTempHistory();
    printCtl.refresh();
    topMenus.refresh();
    firmware.refreshMcus();
    printQueue.load();
    maintenance.load();
    if (!$("#tab-calib").hidden) meshPlan.refresh();
  } catch (e) {
    if (!isAuthError(e)) setTimeout(initKlippy, 2000);
  }
}

// Zeigt den Grund, warum Klipper nicht bereit ist (z. B. Konfigurationsfehler)
async function showKlippyProblem(state) {
  if (state === "startup" || state === "disconnected") return;
  let msg = "";
  try { msg = (await App.api.call("printer.info")).state_message || ""; } catch (e) { return; }
  const banner = $("#klippy-banner");
  banner.hidden = !msg;
  if (msg && admin && App.can("admin")) admin.loadBackups();
  $("#klippy-msg").textContent = msg;
  if (msg && msg !== App._lastKlippyMsg) { log("Klipper: " + msg, "err"); App._lastKlippyMsg = msg; }
}

function onNotify(method, params) {
  switch (method) {
    case "notify_status_update":
      merge(App.state, params[0]); render();
      if (wizard && wizard.updateZ) wizard.updateZ();
      break;
    case "notify_gcode_response":
      log(params[0], /^!!/.test(params[0]) ? "err" : "");
      if (wizard) wizard.onGcode(params[0]);
      if (calib) calib.onGcode(params[0]);
      break;
    case "notify_klippy_ready": initKlippy(); if (calib) setTimeout(() => calib.refresh(), 500); break;
    case "notify_klippy_shutdown": App.klippyReady = false; setConn("Klipper gestoppt", "pill-off"); break;
    case "notify_klippy_disconnected": App.klippyReady = false; setConn("Klipper getrennt", "pill-off"); setTimeout(initKlippy, 2000); break;
    case "notify_filelist_changed": loadFiles(); break;
    case "notify_history_changed": clearTimeout(onNotify._h); onNotify._h = setTimeout(() => { loadHistory(); printQueue.load(); maintenance.load(); }, 800); break;
    case "notify_active_spool_set": App.activeSpoolId = params[0] && params[0].spool_id; renderSpools(); break;
    case "notify_spoolman_status_changed": loadSpools(); break;
    case "notify_webcams_changed": loadWebcams(); break;
    case "notify_service_state_changed": if (admin) admin.onServiceState(params[0]); break;
    case "notify_cpu_throttled": topMenus.onThrottle(params[0]); break;
    case "notify_monolith_firmware": firmware.onEvent(params[0]); break;
    case "notify_update_response": if (admin) admin.onUpdateResponse(params[0]); break;
    case "notify_update_refreshed": if (admin && params[0]) admin.renderUpdates(params[0]); break;
    case "notify_user_logged_out": if (params[0] && params[0].username === App.username) { saveTokens(null, null); App.api.reconnect(); } break;
  }
}

// =================================================================== Übersicht
const LAYER_BARS = 46;
function renderLayers(progress, active) {
  const box = $("#print-layers");
  if (box.childElementCount !== LAYER_BARS) box.innerHTML = "<i></i>".repeat(LAYER_BARS);
  const filled = active || progress >= 1 ? Math.round(progress * LAYER_BARS) : 0;
  [...box.children].forEach((el, i) => el.classList.toggle("on", i < filled));
  box.setAttribute("aria-label", `Fortschritt: ${Math.round(progress * 100)} %`);
}

function render() {
  const s = App.state;
  const ps = s.print_stats || {};
  const [label, cls] = STATE_LABEL[ps.state] || ["–", ""];
  const pill = $("#print-state");
  pill.textContent = label; pill.className = "pill " + cls;
  $("#print-file").textContent = ps.filename ? ps.filename.replace(/\.gcode$/i, "") : "Kein Druck aktiv";
  $("#print-file").title = ps.filename || "";

  const progress = (s.display_status && s.display_status.progress) || (s.virtual_sdcard && s.virtual_sdcard.progress) || 0;
  $("#progress-bar").style.width = (progress * 100).toFixed(1) + "%";
  $("#progress-text").textContent = Math.round(progress * 100);
  const dur = ps.print_duration || 0;
  const active0 = ps.state === "printing" || ps.state === "paused";
  const remain = progress > 0.01 ? dur / progress - dur : null;
  $("#print-duration").textContent = fmtTime(dur);
  $("#print-eta").textContent = remain != null && active0 ? fmtTime(remain) : "–";
  $("#print-done-at").textContent = remain != null && active0
    ? new Date(Date.now() + remain * 1000).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }) : "–";
  const info = ps.info || {};
  $("#print-layer-wrap").hidden = !(active0 && info.total_layer);
  if (info.total_layer) $("#print-layer").textContent = `${info.current_layer || 0} / ${info.total_layer}`;
  $("#print-since").textContent = active0 && ps.total_duration ? `seit ${fmtTime(ps.total_duration)}` : "";
  renderLayers(progress, active0);
  $("#print-filament").textContent = fmtMeters(ps.filament_used);

  for (const h of ["extruder", "heater_bed"]) {
    const d = s[h];
    if (!d) continue;
    $("#t-" + h).textContent = (d.temperature ?? 0).toFixed(1).replace(".", ",") + " °C";
    $("#t-" + h + "-target").textContent = "/ " + Math.round(d.target || 0);
  }
  const th = s.toolhead;
  if (th && th.position) {
    const [x, y, z] = th.position;
    $("#position").textContent = `X ${x.toFixed(1)} Y ${y.toFixed(1)} Z ${z.toFixed(2)}`;
    $("#not-homed").hidden = !!th.homed_axes;
  }
  const m = s.monolith;
  if (m) {
    renderDeviceHeader();
    const st = { not_run: "noch nicht ausgeführt", passed: "bestanden ✓", failed: "FEHLGESCHLAGEN ✗" };
    $("#selftest").textContent = "Selbsttest: " + (st[m.selftest_state] || m.selftest_state);
  }
  const active = ps.state === "printing" || ps.state === "paused";
  updatePrintThumb(active ? ps.filename : null);

  const busy = ps.state === "printing" || ps.state === "paused";
  // Druck-Tasten nur, wenn sie gerade Sinn ergeben
  $("[data-action=pause]").disabled = ps.state !== "printing";
  $("[data-action=resume]").disabled = ps.state !== "paused";
  $("[data-action=cancel]").disabled = !busy;
  $$("[data-jog], [data-gcode='G28']").forEach((b) => (b.disabled = busy));
  $$("#files [data-print], .jobs [data-print]").forEach((b) => (b.disabled = busy));

  if (calib) calib.renderStatus();
  if (meshPlan) meshPlan.renderStatus();
  if (printCtl) printCtl.renderStatus();
  if (window.topMenus) topMenus.render();
  if (window.printQueue) printQueue.render();
  if (window.layerView) layerView.update();
  const curMain = Object.keys(SIDENAV).find((m) => !$("#tab-" + m).hidden);
  if (curMain && !App.scrolling) {
    const key = curMain + lastSub[curMain] + JSON.stringify(sidenavStatus(curMain));
    if (key !== sidenavKey) renderSidenav(curMain, lastSub[curMain]);
  }
  if (admin) admin.renderMesh();
  if (ps.state && lastPrintState && ps.state !== lastPrintState) onPrintStateChange(lastPrintState, ps.state, ps.filename);
  if (ps.state) lastPrintState = ps.state;
}

function onPrintStateChange(from, to, file) {
  if (from !== "printing" && from !== "paused") return;
  const texts = { complete: "Druck fertig", error: "Druck fehlgeschlagen", cancelled: "Druck abgebrochen" };
  if (!texts[to]) return;
  toast(`${texts[to]}: ${file || ""}`, to === "error");
  if (storageGet("monolith.browserNotify") === "1" && "Notification" in window &&
      Notification.permission === "granted" && document.hidden) {
    try { new Notification(`${App.settings.name || "MonolithONE"} – ${texts[to]}`, { body: file || "", icon: "icons/icon.svg" }); } catch (e) { /* egal */ }
  }
}

// =================================================================== Temperaturverlauf
async function loadTempHistory() {
  try {
    const store = await App.api.call("server.temperature_store", { include_monitors: false });
    chart.load(store, Date.now() / 1000);
  } catch (e) { /* Verlauf optional */ }
}
setInterval(() => {
  if (!App.klippyReady || !chart) return;
  const s = App.state, e = s.extruder || {}, b = s.heater_bed || {};
  chart.push({ t: Date.now() / 1000, extruder: e.temperature, extruder_t: e.target, heater_bed: b.temperature, heater_bed_t: b.target });
}, 1000);

// =================================================================== Dateien
const thumbCache = new Map();
let filesPath = "";
let filesCache = [];

/** Vorschaubild über die Anmeldung laden (img-Tags können keinen Header senden). */
async function thumbUrl(relPath) {
  if (thumbCache.has(relPath)) return thumbCache.get(relPath);
  const p = (async () => {
    const res = await App.authFetch("/server/files/gcodes/" + relPath.split("/").map(encodeURIComponent).join("/"));
    if (!res.ok) throw new Error("thumb " + res.status);
    return URL.createObjectURL(await res.blob());
  })();
  thumbCache.set(relPath, p);
  p.catch(() => thumbCache.delete(relPath));
  return p;
}

function bestThumb(meta) {
  const list = (meta && meta.thumbnails) || [];
  if (!list.length) return null;
  return list.slice().sort((a, b) => Math.abs(a.width - 300) - Math.abs(b.width - 300))[0];
}

function thumbPathFor(dir, t) {
  return (dir ? dir + "/" : "") + t.relative_path;
}

const FILE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M9.5 13h5M9.5 16h5"/></svg>';
const DIR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h7l2 2h9v11H3z"/></svg>';

async function loadFiles() {
  const box = $("#files");
  try {
    const r = await App.api.call("server.files.get_directory", { path: "gcodes" + (filesPath ? "/" + filesPath : ""), extended: true });
    filesCache = r.files || [];
    renderFiles(r.dirs || []);
  } catch (e) {
    box.innerHTML = '<p class="muted">Dateiliste nicht verfügbar.</p>';
  }
}

function renderFiles(dirs) {
  const box = $("#files");
  // Brotkrumen
  const parts = filesPath ? filesPath.split("/") : [];
  const crumbs = $("#files-crumbs");
  crumbs.innerHTML = "";
  const mk = (label, path) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label;
    b.onclick = () => { filesPath = path; loadFiles(); };
    crumbs.appendChild(b);
  };
  mk("Alle Dateien", "");
  parts.forEach((p, i) => { crumbs.append(" / "); mk(p, parts.slice(0, i + 1).join("/")); });
  crumbs.hidden = !parts.length && !(dirs || []).length;

  const sort = $("#files-sort").value;
  const files = filesCache.slice().sort((a, b) =>
    sort === "name" ? a.filename.localeCompare(b.filename) :
    sort === "time" ? (a.estimated_time || 0) - (b.estimated_time || 0) : b.modified - a.modified);
  box.innerHTML = "";
  for (const d of (dirs || []).filter((d) => !d.dirname.startsWith("."))) {
    const el = document.createElement("div");
    el.className = "file-card file-dir";
    el.innerHTML = DIR_ICON + "<span class='file-name'></span>";
    el.querySelector(".file-name").textContent = d.dirname;
    el.onclick = () => { filesPath = (filesPath ? filesPath + "/" : "") + d.dirname; loadFiles(); };
    box.appendChild(el);
  }
  if (!files.length && !box.children.length) {
    box.innerHTML = '<p class="muted">Noch keine Dateien. G-Code im Slicer exportieren und hier hochladen.</p>';
    return;
  }
  thumbHint(files);
  for (const f of files) {
    const rel = (filesPath ? filesPath + "/" : "") + f.filename;
    const card = document.createElement("article");
    card.className = "file-card";
    const meta = [];
    if (f.estimated_time) meta.push(fmtTime(f.estimated_time));
    if (f.filament_total) meta.push(fmtMeters(f.filament_total));
    if (f.filament_weight_total) meta.push(Math.round(f.filament_weight_total) + " g");
    if (f.filament_type) meta.push(f.filament_type.split(";")[0]);
    if (f.layer_height) meta.push(String(f.layer_height).replace(".", ",") + " mm");
    card.innerHTML = `<div class="file-thumb">${FILE_ICON}</div>
      <div class="file-body"><span class="file-name"></span>
        <span class="file-meta">${meta.map((m) => `<span>${escapeHtml(m)}</span>`).join("")}</span>
        <span class="file-meta"><span>${fmtDate(f.modified)}</span>${f.slicer ? `<span>${escapeHtml(f.slicer)}</span>` : ""}</span>
        <div class="file-actions"></div></div>`;
    const nm = card.querySelector(".file-name"); nm.textContent = f.filename; nm.title = rel;
    const t = bestThumb(f);
    if (t) {
      thumbUrl(thumbPathFor(filesPath, t)).then((url) => {
        card.querySelector(".file-thumb").innerHTML = `<img alt="Vorschau ${escapeHtml(f.filename)}" src="${url}">`;
      }).catch(() => {});
    }
    const actions = card.querySelector(".file-actions");
    if (App.can("bediener")) {
      const pr = document.createElement("button");
      pr.className = "btn btn-small btn-primary"; pr.textContent = "Drucken"; pr.dataset.print = rel;
      pr.onclick = () => run(async () => { if (await printCtl.confirmPrint(rel)) await App.api.call("printer.print.start", { filename: rel }); });
      const del = document.createElement("button");
      del.className = "btn btn-small"; del.textContent = "Löschen";
      del.onclick = () => {
        if (!confirm(`„${f.filename}“ löschen?`)) return;
        run(async () => { await App.api.call("server.files.delete_file", { path: "gcodes/" + rel }); loadFiles(); });
      };
      const qb = document.createElement("button");
      qb.className = "btn btn-small"; qb.textContent = "Einreihen"; qb.title = "In die Warteschlange";
      qb.onclick = () => run(() => printQueue.add(rel));
      actions.append(pr, qb, del);
    }
    box.appendChild(card);
  }
  render();
}

/** Hinweis, wenn neue Dateien ohne Vorschaubild kommen: Einstellung im Slicer fehlt */
const THUMB_HELP = {
  prusaslicer: "PrusaSlicer: Druckereinstellungen → Allgemein → Firmware → G-Code-Vorschaubilder: 32x32/PNG, 300x300/PNG (Expertenmodus).",
  orcaslicer: "OrcaSlicer: Drucker-Einstellungen → Allgemein → G-Code-Vorschaubilder: 32x32/PNG, 300x300/PNG.",
  superslicer: "SuperSlicer: Druckereinstellungen → Allgemein → Vorschaubilder: 32x32 und 300x300, Format PNG.",
  cura: "Cura: Erweiterung „Moonraker Connection“ oder das Nachbearbeitungs-Skript „Create Thumbnail“ (300x300) verwenden.",
};
function thumbHint(files) {
  const box = $("#files-thumb-hint");
  const recent = files.slice().sort((a, b) => b.modified - a.modified).slice(0, 5);
  const without = recent.filter((f) => !bestThumb(f));
  if (!recent.length || without.length < Math.ceil(recent.length / 2)) { box.hidden = true; return; }
  const sl = String(without[0].slicer || "").toLowerCase().replace(/[^a-z]/g, "");
  const key = Object.keys(THUMB_HELP).find((k) => sl.startsWith(k));
  box.innerHTML = `<b>Keine Vorschaubilder in deinen Dateien.</b> Der Slicer muss sie mit in den G-Code schreiben. ${escapeHtml(key ? THUMB_HELP[key] : THUMB_HELP.prusaslicer + " " + THUMB_HELP.orcaslicer)}`;
  box.hidden = false;
}

/** Vorschaubild des laufenden Drucks in der Druck-Karte */
let printThumbFor = undefined;
async function updatePrintThumb(filename) {
  if (filename === printThumbFor) return;
  printThumbFor = filename;
  const box = $("#print-thumb");
  if (!filename) { box.hidden = true; return; }
  try {
    const meta = await App.api.call("server.files.metadata", { filename });
    const t = bestThumb(meta);
    if (!t || printThumbFor !== filename) { box.hidden = true; return; }
    const dir = filename.includes("/") ? filename.slice(0, filename.lastIndexOf("/")) : "";
    box.querySelector("img").src = await thumbUrl(thumbPathFor(dir, t));
    box.hidden = false;
  } catch (e) { box.hidden = true; }
}

// =================================================================== Verlauf & Statistik
async function loadHistory() {
  if (!App.api) return;
  try {
    const [tot, hist] = await Promise.all([
      App.api.call("server.history.totals"),
      App.api.call("server.history.list", { limit: 50, order: "desc" }),
    ]);
    const t = tot.job_totals || {};
    $("#tot-jobs").textContent = t.total_jobs ?? 0;
    $("#tot-time").textContent = fmtHours(t.total_print_time);
    $("#tot-fil").textContent = fmtMeters(t.total_filament_used);
    $("#tot-long").textContent = t.longest_print ? fmtTime(t.longest_print) : "–";
    const finished = hist.jobs.filter((j) => j.status !== "in_progress");
    const ok = finished.filter((j) => j.status === "completed").length;
    $("#tot-rate").textContent = finished.length ? Math.round((ok / finished.length) * 100) + " %" : "–";
    $("#tot-rate-note").textContent = finished.length ? `${ok} von ${finished.length} der letzten Drucke` : "";
    renderJobs(hist.jobs);
    stats.load();
  } catch (e) {
    $("#jobs").innerHTML = '<li class="muted">Verlauf nicht verfügbar</li>';
  }
}

function renderJobs(jobs) {
  window.lastJobs = jobs;
  const ul = $("#jobs");
  ul.innerHTML = "";
  if (!jobs.length) { ul.innerHTML = '<li class="muted">Noch keine Drucke</li>'; return; }
  for (const j of jobs) {
    const [label, cls] = JOB_LABEL[j.status] || [j.status, ""];
    const li = document.createElement("li");
    li.innerHTML = `
      <span class="job-thumb">${FILE_ICON}</span>
      <div class="job-main"><span class="name"></span>
        <span class="muted small">${fmtDate(j.start_time)} · ${fmtTime(j.print_duration)} · ${fmtMeters(j.filament_used)}${j.status !== "in_progress" && stats.loadedCosts ? " · ≈ " + euro(stats.costOf(j)) : ""}</span></div>
      <span class="pill ${cls}">${label}</span>`;
    li.querySelector(".name").textContent = j.filename;
    const t = bestThumb(j.metadata);
    if (t) {
      const dir = j.filename.includes("/") ? j.filename.slice(0, j.filename.lastIndexOf("/")) : "";
      thumbUrl(thumbPathFor(dir, t)).then((url) => { li.querySelector(".job-thumb").innerHTML = `<img alt="" src="${url}">`; }).catch(() => {});
    }
    if (j.exists && j.status !== "in_progress" && App.can("bediener")) {
      const b = document.createElement("button");
      b.className = "btn btn-small"; b.textContent = "Erneut drucken"; b.dataset.print = j.filename;
      b.onclick = () => run(async () => { if (await printCtl.confirmPrint(j.filename)) await App.api.call("printer.print.start", { filename: j.filename }); });
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
  render();
}

// =================================================================== Spulen
async function loadSpools() {
  const box = $("#active-spool");
  $("#spoolman-link").href = `http://${App.api.hostname}:7912`;
  try {
    const st = await App.api.call("server.spoolman.status");
    App.activeSpoolId = st.spool_id;
    if (!st.spoolman_connected) {
      box.innerHTML = "Spoolman ist nicht erreichbar. Läuft der Dienst? (<code>sudo systemctl status Spoolman</code>)";
      $("#spools").innerHTML = "";
      return;
    }
    const r = await App.api.call("server.spoolman.proxy", {
      request_method: "GET", path: "/v1/spool", query: "allow_archived=false", use_v2_response: true });
    if (r.error) throw new Error(r.error.message);
    App.spools = r.response || [];
    renderSpools();
  } catch (e) {
    box.textContent = isMissing(e) ? "Spulenverwaltung ist nicht installiert ([spoolman] fehlt in moonraker.conf)." : "Spulen nicht verfügbar: " + e.message;
    $("#spools").innerHTML = "";
  }
}

function spoolInfo(sp) {
  const f = sp.filament || {};
  const total = sp.initial_weight || f.weight || 0;
  const rest = sp.remaining_weight;
  return {
    name: [f.vendor && f.vendor.name, f.name].filter(Boolean).join(" ") || `Spule #${sp.id}`,
    material: f.material || "",
    color: f.color_hex ? "#" + f.color_hex.replace(/^#/, "").slice(0, 6) : "#888",
    rest, pct: total && rest != null ? Math.max(0, Math.min(100, (rest / total) * 100)) : null,
  };
}

function renderSpools() {
  const box = $("#active-spool");
  const active = App.spools.find((s) => s.id === App.activeSpoolId);
  if (active) {
    const i = spoolInfo(active);
    box.className = "spool-active";
    box.innerHTML = `<span class="spool-color" style="background:${i.color}"></span>
      <div class="spool-text"><b></b><span class="muted small">${escapeHtml(i.material)}${i.rest != null ? " · noch " + Math.round(i.rest) + " g" : ""}</span>
      ${i.pct != null ? `<div class="progress small-bar"><div style="width:${i.pct}%"></div></div>` : ""}</div>`;
    box.querySelector("b").textContent = i.name;
  } else {
    box.className = "spool-active muted";
    box.textContent = App.spools.length ? "Keine Spule aktiv – unten eine auswählen." : "Noch keine Spulen angelegt. Über „Spulen verwalten“ anlegen.";
  }
  const ul = $("#spools");
  ul.innerHTML = "";
  for (const sp of App.spools) {
    const i = spoolInfo(sp);
    const li = document.createElement("li");
    li.innerHTML = `<span class="spool-color" style="background:${i.color}"></span>
      <div class="job-main"><span class="name"></span><span class="muted small">${escapeHtml(i.material)}${i.rest != null ? " · " + Math.round(i.rest) + " g" : ""}</span></div>`;
    li.querySelector(".name").textContent = i.name;
    if (sp.id === App.activeSpoolId) {
      li.insertAdjacentHTML("beforeend", '<span class="pill pill-ok">Aktiv</span>');
      if (App.can("bediener")) {
        const b = document.createElement("button"); b.className = "btn btn-small"; b.textContent = "Entfernen";
        b.onclick = () => run(() => App.api.call("server.spoolman.post_spool_id", {}));
        li.appendChild(b);
      }
    } else if (App.can("bediener")) {
      const b = document.createElement("button"); b.className = "btn btn-small"; b.textContent = "Einlegen";
      b.onclick = () => run(() => App.api.call("server.spoolman.post_spool_id", { spool_id: sp.id }));
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
}

// =================================================================== Kamera
async function loadWebcams() {
  try {
    const r = await App.api.call("server.webcams.list");
    App.webcams = (r.webcams || []).filter((c) => c.enabled !== false);
  } catch (e) { App.webcams = []; }
  renderCameras();
}

function camUrl(url) {
  if (/^https?:\/\//.test(url)) return url;
  return App.api.httpBase + (url.startsWith("/") ? url : "/" + url);
}

function renderCameras() {
  const card = $("#camera-card"), sel = $("#camera-select");
  card.hidden = !App.webcams.length;
  sel.hidden = App.webcams.length < 2;
  const prev = sel.value;
  sel.innerHTML = App.webcams.map((c, i) => `<option value="${i}">${escapeHtml(c.name)}</option>`).join("");
  if (prev && prev < App.webcams.length) sel.value = prev;
  updateCameraStream();

  const ul = $("#cams");
  ul.innerHTML = App.webcams.length ? "" : '<li class="muted">Keine Kamera eingerichtet</li>';
  for (const c of App.webcams) {
    const li = document.createElement("li");
    li.innerHTML = `<div class="job-main"><span class="name"></span><span class="muted small mono"></span></div>`;
    li.querySelector(".name").textContent = c.name;
    li.querySelector(".mono").textContent = c.stream_url;
    const b = document.createElement("button"); b.className = "btn btn-small"; b.textContent = "Entfernen";
    b.onclick = () => run(async () => { await App.api.call("server.webcams.delete_item", { uid: c.uid, name: c.name }); loadWebcams(); });
    li.appendChild(b);
    ul.appendChild(li);
  }
}

function updateCameraStream() {
  const img = $("#camera-img");
  const cam = App.webcams[+($("#camera-select").value || 0)];
  const visible = cam && !$("#tab-overview").hidden && !document.hidden;
  const want = visible ? camUrl(cam.stream_url) : "";
  if (img.dataset.src !== want) {
    img.dataset.src = want;
    $("#camera-msg").hidden = true;
    img.src = want || "data:,";       // MJPEG-Stream stoppen, wenn nicht sichtbar
  }
  if (cam) {
    const t = [];
    if (cam.flip_horizontal) t.push("scaleX(-1)");
    if (cam.flip_vertical) t.push("scaleY(-1)");
    if (cam.rotation) t.push(`rotate(${cam.rotation}deg)`);
    img.style.transform = t.join(" ");
  }
}

App.saveWebcam = (cam) => App.api.call("server.webcams.post_item", Object.assign({ service: "mjpegstreamer" }, cam)).then(loadWebcams);

// =================================================================== Einstellungen in der Moonraker-Datenbank
async function loadSettings() {
  try {
    const r = await App.api.call("server.database.get_item", { namespace: "monolith", key: "settings" });
    App.settings = r.value || {};
  } catch (e) { App.settings = {}; }
  const name = App.settings.name || "MonolithONE";
  $("#printer-name").textContent = name;
  renderDeviceHeader();
  fillDeviceForm();
  document.title = name;
  $("#setup-state").textContent = App.settings.setup_done
    ? `Einrichtung abgeschlossen am ${new Date(App.settings.setup_date).toLocaleDateString("de-DE")}.`
    : "Die Einrichtung wurde noch nicht abgeschlossen.";
  if (!App.settings.setup_done && App.can("admin") && !App._wizardShown) {
    App._wizardShown = true;
    wizard.open();
  }
}
function renderDeviceHeader() {
  const m = App.state.monolith || {};
  // Formular nachfüllen, sobald Klipper die Gerätedaten liefert (nur wenn unberührt)
  const focusInForm = document.activeElement && document.activeElement.closest && document.activeElement.closest("#device-form");
  if (!focusInForm) {
    if (!$("#dev-model").value && m.model) $("#dev-model").value = m.model;
    if (!$("#dev-serial").value && m.serial && m.serial !== "unbekannt") $("#dev-serial").value = m.serial;
  }
  const dev = App.settings.device || {};
  $("#device-model").textContent = [dev.maker, m.model].filter(Boolean).join(" ") || "–";
  $("#device-info").textContent = [m.model, m.serial && m.serial !== "unbekannt" ? m.serial : ""].filter(Boolean).join(" · ") || "–";
  $("#device-info").title = m.software_version ? `Software ${m.software_version}` : "";
}

function fillDeviceForm() {
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest("#device-form")) return;
  const m = App.state.monolith || {};
  const dev = App.settings.device || {};
  $("#dev-name").value = App.settings.name || "";
  $("#dev-maker").value = dev.maker || "";
  $("#dev-model").value = m.model || "";
  $("#dev-serial").value = m.serial && m.serial !== "unbekannt" ? m.serial : "";
  $("#dev-date").value = dev.since || "";
  $("#dev-place").value = dev.place || "";
  $("#dev-notes").value = dev.notes || "";
}

async function saveDevice() {
  const model = $("#dev-model").value.trim(), serial = $("#dev-serial").value.trim();
  const ok = /^[A-Za-z0-9 ._\-/()+äöüÄÖÜß]{0,48}$/;
  if (!ok.test(model) || !ok.test(serial)) throw new Error("Modell und Seriennummer: nur Buchstaben, Ziffern, Leerzeichen und . _ - / ( ) +");
  const q = (v) => '"' + v + '"';
  await App.api.gcode(`MONOLITH_SET_INFO MODEL=${q(model)} SERIAL=${q(serial)}`);
  await App.saveSettings({
    name: $("#dev-name").value.trim() || "MonolithONE",
    device: { maker: $("#dev-maker").value.trim(), since: $("#dev-date").value,
              place: $("#dev-place").value.trim(), notes: $("#dev-notes").value.trim() },
  });
  toast("Gerätedaten gespeichert");
}

App.saveSettings = async (patch) => {
  App.settings = Object.assign({}, App.settings, patch);
  await App.api.call("server.database.post_item", { namespace: "monolith", key: "settings", value: App.settings });
  loadSettings();
};

// =================================================================== Benutzer & Rechte
async function loadUsers() {
  try {
    const [list, roles] = await Promise.all([
      App.api.call("access.users.list"), App.api.call("server.monolith.get_roles")]);
    const users = (list.users || []).filter((u) => !u.username.startsWith("_"));
    const ul = $("#users");
    ul.innerHTML = users.length ? "" : '<li class="muted">Noch keine Benutzer</li>';
    $("#users-hint").textContent = users.length
      ? "Anmeldung ist aktiv. Jeder Benutzer braucht ein Konto."
      : "Noch kein Konto: Jeder im Netzwerk hat vollen Zugriff. Das erste Konto wird Admin.";
    for (const u of users) {
      const role = roles.roles[u.username] || (Object.keys(roles.roles).length ? "zuschauer" : "admin");
      const li = document.createElement("li");
      li.innerHTML = `<div class="job-main"><span class="name"></span><span class="muted small">seit ${new Date(u.created_on * 1000).toLocaleDateString("de-DE")}</span></div>`;
      li.querySelector(".name").textContent = u.username + (u.username === App.username ? " (du)" : "");
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", "Rolle von " + u.username);
      sel.innerHTML = Object.entries(ROLE_LABEL).map(([k, v]) => `<option value="${k}" ${k === role ? "selected" : ""}>${v}</option>`).join("");
      sel.onchange = () => run(async () => {
        try { await App.api.call("server.monolith.post_roles", { username: u.username, role: sel.value }); toast("Rolle geändert"); }
        catch (e) { sel.value = role; throw e; }
      });
      li.appendChild(sel);
      if (u.username !== App.username) {
        const del = document.createElement("button"); del.className = "btn btn-small btn-warn"; del.textContent = "Löschen";
        del.onclick = () => {
          if (!confirm(`Benutzer „${u.username}“ wirklich löschen?`)) return;
          run(async () => { await App.api.call("access.delete_user", { username: u.username }); loadUsers(); });
        };
        li.appendChild(del);
      }
      ul.appendChild(li);
    }
  } catch (e) { $("#users").innerHTML = '<li class="muted">Benutzer nicht verfügbar</li>'; }
}

// =================================================================== Benachrichtigungen
function notifyUrlFromForm() {
  const svc = $("#notify-service").value;
  if (svc === "ntfy") {
    const topic = $("#notify-topic").value.trim().replace(/[^A-Za-z0-9_-]/g, "");
    return topic ? "ntfy://" + topic : "";
  }
  if (svc === "telegram") {
    const tok = $("#notify-tg-token").value.trim(), chat = $("#notify-tg-chat").value.trim();
    return tok && chat ? `tgram://${tok}/${chat}` : "";
  }
  if (svc === "custom") return $("#notify-url").value.trim();
  return "";
}
function showNotifyService() {
  const svc = $("#notify-service").value;
  $$("[data-svc]").forEach((el) => (el.hidden = el.dataset.svc !== svc));
}
async function loadNotifications() {
  try {
    const r = await App.api.call("server.monolith.get_notifications");
    const url = r.url || "";
    let svc = "off";
    if (url.startsWith("ntfy://")) { svc = "ntfy"; $("#notify-topic").value = url.slice(7).split("/").pop(); }
    else if (url.startsWith("tgram://")) {
      svc = "telegram"; const [tok, chat] = url.slice(8).split("/");
      $("#notify-tg-token").value = tok || ""; $("#notify-tg-chat").value = chat || "";
    } else if (url) { svc = "custom"; $("#notify-url").value = url; }
    $("#notify-service").value = svc;
    if (r.events && r.events.length) $$("#notify-events input").forEach((cb) => (cb.checked = r.events.includes(cb.value)));
    showNotifyService();
  } catch (e) { /* Komponente fehlt */ }
}

// =================================================================== Bedienelemente
const TAB_TITLE = { overview: "Übersicht", files: "Dateien", history: "Verlauf", spools: "Spulen",
                    calib: "Kalibrierung", settings: "Einstellungen" };
/* Seiten mit Menü links: je Punkt genau ein Widget */
const SIDENAV = {
  calib: { numbered: true, groups: [{ items: [
    ["zoffset", "Z-Offset"], ["first-layer", "Erste Schicht"], ["mesh", "Bettnetz"],
    ["mesh-plan", "Netz vor dem Druck"], ["pa", "Pressure Advance"], ["shaper", "Input Shaper"]] }] },
  settings: { groups: [
    { title: "Drucker", items: [["startseq", "Startablauf"], ["maint", "Wartung"], ["config", "Konfiguration"], ["device", "Gerätedaten"], ["cams", "Kamera"], ["setup", "Einrichtungsassistent"]] },
    { title: "Benutzer & Zugang", items: [["users", "Benutzer"], ["slicer", "Slicer-Verbindung"], ["notify", "Benachrichtigungen"]] },
    { title: "System", items: [["updates", "Updates"], ["backups", "Sicherungen"], ["services", "Dienste"], ["firmware", "Firmware"], ["diag", "Diagnose"]] },
  ] },
};
const lastSub = { calib: "zoffset", settings: "startseq" };
const subItems = (main) => SIDENAV[main].groups.flatMap((g) => g.items);

function showTab(name) {
  // Unterseiten: calib-mesh, settings-updates, … (Widget-Namen können selbst "-" enthalten)
  const cut = name.indexOf("-");
  let main = cut > 0 ? name.slice(0, cut) : name;
  let sub = cut > 0 ? name.slice(cut + 1) : "";
  if (main === "settings" && ["printer", "access", "system"].includes(sub)) sub = "";   // alte Adressen
  if (SIDENAV[main]) {
    if (!subItems(main).some(([id]) => id === sub)) sub = lastSub[main];
    lastSub[main] = sub;
    name = main + "-" + sub;
  }
  const btn = document.querySelector(`.tabs button[data-tab="${main}"]`);
  if (!btn || btn.hidden) { main = "overview"; name = "overview"; sub = ""; }
  $("#page-title").textContent = TAB_TITLE[main] || "";
  $$(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === main));
  $$(".tab").forEach((t) => (t.hidden = t.id !== "tab-" + main));
  $("#layout-edit").hidden = !!SIDENAV[main];
  renderSidenav(main, sub);
  if (main === "history") loadHistory();
  if (main === "overview") { printQueue.load(); maintenance.load(); }
  if (main === "spools") loadSpools();
  if (main === "calib") {
    if (["mesh", "pa", "shaper"].includes(sub)) calib.refresh().then(() => { admin._meshKey = null; admin.renderMesh(); });
    if (sub === "mesh-plan") meshPlan.refresh();
  }
  if (main === "settings" && App.can("admin")) {
    if (sub === "config") admin.loadFiles();
    if (sub === "startseq") printCtl.loadStart();
    if (sub === "users") loadUsers();
    if (sub === "notify") { loadNotifications(); topMenus.refresh(); topMenus.rulesKey = ""; topMenus.renderRules(); }
    if (sub === "slicer") admin.loadSlicer();
    if (sub === "updates") admin.refreshUpdates(false);
    if (sub === "backups") admin.loadBackups();
    if (sub === "services") admin.loadServices();
    if (sub === "firmware") firmware.load();
    if (sub === "maint") maintenance.load();
  }
  updateCameraStream();
  if (chart) chart.render();
  window.dispatchEvent(new Event("monolith-layout"));
  try { history.replaceState(null, "", "#" + name); } catch (e) { /* egal */ }
}

/** Menü links zeichnen und nur das gewählte Widget zeigen */
function renderSidenav(main, sub) {
  const nav = $("#sidenav");
  const cfg = SIDENAV[main];
  document.querySelector("main").classList.toggle("has-sidenav", !!cfg);
  nav.hidden = !cfg;
  if (!cfg) return;
  const tab = $("#tab-" + main);
  tab.querySelectorAll(":scope > .widget").forEach((w) => w.classList.toggle("sub-hidden", (w.dataset.sub || w.dataset.widget) !== sub));
  const st = sidenavStatus(main);
  let n = 0;
  nav.innerHTML = cfg.groups.map((g) => `
    <div class="sn-group">
      ${g.title ? `<p class="sn-title">${escapeHtml(g.title)}</p>` : ""}
      ${g.items.filter(([id]) => { const w = tab.querySelector(`[data-widget="${id}"]`); return w && (!w.dataset.need || App.can(w.dataset.need)); })
        .map(([id, label]) => {
          n++;
          const s = st[id] || {};
          const mark = cfg.numbered ? `<span class="sn-num ${s.state || ""}">${s.state === "ok" ? "✓" : n}</span>` : "";
          const badge = !cfg.numbered && s.text ? `<span class="sn-badge ${s.state || ""}">${escapeHtml(s.text)}</span>` : "";
          return `<a href="#${main}-${id}" data-sub="${id}" class="${id === sub ? "active" : ""}" ${id === sub ? 'aria-current="page"' : ""}>
            ${mark}<span class="sn-label">${escapeHtml(label)}${cfg.numbered && s.text ? `<small class="${s.state || ""}">${escapeHtml(s.text)}</small>` : ""}</span>${badge}</a>`;
        }).join("")}
    </div>`).join("") + (main === "settings" ? `<p class="sn-foot muted small">monolithOS ${escapeHtml(App.version || "")}</p>` : "");
  nav.querySelectorAll("[data-sub]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); showTab(main + "-" + a.dataset.sub); }));
  // "Weiter mit" unter dem Kalibrier-Schritt
  let next = tab.querySelector(":scope > .sub-next");
  if (main === "calib") {
    const items = subItems("calib"), i = items.findIndex(([id]) => id === sub);
    if (!next) { next = document.createElement("div"); next.className = "sub-next"; tab.appendChild(next); }
    const nx = items[i + 1];
    next.hidden = !nx;
    if (nx) {
      next.innerHTML = `<span>Weiter mit: <b>${escapeHtml(nx[1])}</b></span><a class="btn btn-small" href="#calib-${nx[0]}">Öffnen</a>`;
      next.querySelector("a").onclick = (e) => { e.preventDefault(); showTab("calib-" + nx[0]); };
    }
  }
  sidenavKey = main + sub + JSON.stringify(st);
}
let sidenavKey = "";

/** Kurzer Stand je Punkt (Kalibrierung) bzw. Hinweise (Einstellungen) */
function sidenavStatus(main) {
  const s = App.state, out = {};
  const v = (s.save_variables || {}).variables || {};
  if (main === "calib") {
    const cfgS = (printCtl && printCtl.cfg) || {};
    const probe = cfgS.bltouch || cfgS.probe;
    if (probe && probe.z_offset != null) out.zoffset = { text: `${String(+(+probe.z_offset).toFixed(3)).replace(".", ",")} mm`, state: "ok" };
    out["first-layer"] = { text: "Testdruck & Feinjustage" };
    const bm = s.bed_mesh || {};
    const pts = (bm.probed_matrix || []).flat();
    if (pts.length > 1) {
      const range = Math.max(...pts) - Math.min(...pts);
      out.mesh = { text: `${range < 0.15 ? "Sehr eben" : range < 0.3 ? "Eben" : "Uneben"} · ${range.toFixed(3).replace(".", ",")} mm`, state: range < 0.3 ? "ok" : "warn" };
    } else out.mesh = { text: "noch nicht gemessen" };
    const mode = { adaptive: "Adaptiv", full: "Ganzes Bett", saved: "Gespeichertes Netz", off: "Aus" }[String(v.mesh_mode || "adaptive")] || "Adaptiv";
    out["mesh-plan"] = { text: mode + (String(v.mesh_mode || "adaptive") === "adaptive" ? `, Rand ${v.mesh_margin != null ? v.mesh_margin : 5} mm` : "") };
    const mat = (printCtl && printCtl.currentMaterial()) || "pla";
    out.pa = v["pa_" + mat] != null ? { text: `${mat.toUpperCase()} ${String(v["pa_" + mat]).replace(".", ",")}`, state: "ok" } : { text: `${mat.toUpperCase()} nicht kalibriert` };
    const is = cfgS.input_shaper || {};
    const mode2 = (s.monolith || {}).accel_mode;
    out.shaper = is.shaper_type_x ? { text: `X ${is.shaper_type_x} · Y ${is.shaper_type_y || "–"}`, state: "ok" }
      : mode2 === "none" || !mode2 ? { text: "Sensor fehlt", state: "warn" } : { text: "nicht kalibriert" };
  } else {
    const upd = (admin && admin.updateCount) || 0;
    if (upd) out.updates = { text: `${upd} neu`, state: "warn" };
    const svc = admin && admin.svcState;
    if (svc && Object.keys(svc).length) {
      const bad = Object.values(svc).filter((x) => x.active_state !== "active").length;
      out.services = bad ? { text: `${bad} gestoppt`, state: "warn" } : { text: "alle laufen", state: "ok" };
    }
    const due = window.maintenance && maintenance.loaded ? maintenance.due().length : 0;
    if (due) out.maint = { text: `${due} fällig`, state: "warn" };
  }
  return out;
}

function bindUi() {
  $$(".tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  $("#estop").onclick = () => run(() => App.api.call("printer.emergency_stop"));
  $("#user-chip").onclick = (e) => {
    e.stopPropagation();
    const pop = $("#user-pop");
    pop.hidden = !pop.hidden;
    $("#user-chip").setAttribute("aria-expanded", String(!pop.hidden));
  };
  document.addEventListener("click", (e) => { if (!e.target.closest(".user-menu")) closeUserPop(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeUserPop(); });
  $("#user-pop-account").onclick = () => { closeUserPop(); $("#account-dialog").showModal(); };
  $("#account-close").onclick = () => $("#account-dialog").close();
  $("#user-pop-admin").onclick = () => { closeUserPop(); showTab("settings"); };
  $("#user-pop-logout").onclick = logout;
  $$("[data-theme-set]").forEach((b) => (b.onclick = () => {
    const mode = b.dataset.themeSet;
    storageSet("monolith.theme", mode === "auto" ? null : mode);
    applyTheme(mode);
  }));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme(storageGet("monolith.theme") || "auto"));
  $("#layout-edit").onclick = () => layout.open();
  $("#files-sort").onchange = () => renderFiles([...document.querySelectorAll("#files .file-dir")].map((d) => ({ dirname: d.textContent })));
  $("#device-form").onsubmit = (ev) => { ev.preventDefault(); run(saveDevice); };

  $$("[data-action]").forEach((b) => (b.onclick = () => {
    const a = b.dataset.action;
    if (a === "cancel" && !confirm("Druck wirklich abbrechen?")) return;
    const ps = App.state.print_stats || {};
    if ((a === "cancel" || a === "pause") && (ps.print_duration || 0) < 1) {
      // Während Aufheizen/Bettvermessung arbeitet Klipper den Schritt erst zu Ende
      toast((a === "cancel" ? "Abbruch" : "Pause") + " angefordert – Klipper führt das nach dem laufenden Schritt aus " +
            "(Aufheizen oder Bettvermessung). Sofort stoppen: NOT-AUS.");
    }
    run(() => App.api.call("printer.print." + a));
  }));
  $$("[data-gcode]").forEach((b) => (b.onclick = () => send(b.dataset.gcode)));
  $$("#step-select button").forEach((b) => (b.onclick = () => {
    $$("#step-select button").forEach((x) => x.classList.remove("active"));
    b.classList.add("active"); jogStep = parseFloat(b.dataset.step);
  }));
  $$("[data-jog]").forEach((b) => (b.onclick = () => {
    const axis = b.dataset.jog, dist = jogStep * parseInt(b.dataset.dir, 10);
    send(`G91\nG1 ${axis}${dist} F${axis === "Z" ? 600 : 6000}\nG90`);
  }));
  $$("[data-set-temp]").forEach((b) => (b.onclick = () => {
    const row = b.closest(".temp-row");
    const val = parseFloat(row.querySelector("input").value);
    if (!isNaN(val)) send(`SET_HEATER_TEMPERATURE HEATER=${row.dataset.heater} TARGET=${val}`);
  }));
  const PRESETS = { PLA: [210, 60], PETG: [240, 80], OFF: [0, 0] };
  $$("[data-preset]").forEach((b) => (b.onclick = () => {
    const [e, bed] = PRESETS[b.dataset.preset];
    send(`SET_HEATER_TEMPERATURE HEATER=extruder TARGET=${e}\nSET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=${bed}`);
  }));
  $$("#chart-range button").forEach((b) => (b.onclick = () => {
    $$("#chart-range button").forEach((x) => x.classList.remove("active"));
    b.classList.add("active"); chart.setWindow(+b.dataset.min);
  }));

  $("#upload").onchange = async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    log("Lade hoch: " + file.name);
    await run(async () => {
      await App.api.upload(file);
      toast("Hochgeladen: " + file.name);
    });
    ev.target.value = "";
  };
  $("#console-form").onsubmit = (ev) => {
    ev.preventDefault();
    const input = $("#console-input");
    if (input.value.trim()) send(input.value.trim());
    input.value = "";
  };

  $("#history-reload").onclick = loadHistory;
  $("#spools-reload").onclick = loadSpools;

  // Kamera
  $("#camera-select").onchange = updateCameraStream;
  $("#camera-img").onerror = () => {
    if (!$("#camera-img").dataset.src) return;
    $("#camera-img").style.visibility = "hidden";      // kein kaputtes Bild-Symbol
    $("#camera-msg").hidden = false;
    clearTimeout(updateCameraStream._retry);          // alle 10 s neu versuchen
    updateCameraStream._retry = setTimeout(() => { $("#camera-img").dataset.src = ""; updateCameraStream(); }, 10000);
  };
  $("#camera-img").onload = () => { $("#camera-img").style.visibility = ""; $("#camera-msg").hidden = true; };
  $("#camera-full").onclick = () => { const f = $(".camera-frame"); (f.requestFullscreen || f.webkitRequestFullscreen || (() => {})).call(f); };
  document.addEventListener("visibilitychange", updateCameraStream);
  $("#cam-form").onsubmit = (ev) => {
    ev.preventDefault();
    run(async () => {
      const url = $("#cam-url").value.trim();
      await App.saveWebcam({ name: $("#cam-name").value.trim(), stream_url: url,
        snapshot_url: url.replace("action=stream", "action=snapshot"),
        flip_horizontal: $("#cam-flip-h").checked, flip_vertical: $("#cam-flip-v").checked });
      toast("Kamera gespeichert");
      $("#cam-name").value = "";
    });
  };

  // Anmeldung
  $("#login-form").onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      const r = await App.api.http("POST", "/access/login", {
        username: $("#login-user").value.trim(), password: $("#login-pass").value, source: "moonraker" });
      App.remember = $("#login-remember").checked;
      storageSet("monolith.remember", App.remember ? "1" : null);
      saveTokens(r.token, r.refresh_token);
      $("#login-pass").value = "";
      $("#login-dialog").close();
      App.api.reconnect();
    } catch (e) {
      $("#login-msg").textContent = isAuthError(e) || /password|user/i.test(e.message) ? "Benutzername oder Passwort falsch." : e.message;
    }
  };
  $("#login-dialog").addEventListener("cancel", (e) => e.preventDefault());
  $("#logout").onclick = logout;
  $("#password-form").onsubmit = (ev) => {
    ev.preventDefault();
    run(async () => {
      await App.api.call("access.user.password", { password: $("#pw-old").value, new_password: $("#pw-new").value });
      $("#pw-old").value = $("#pw-new").value = "";
      toast("Passwort geändert");
    });
  };

  // Benutzerverwaltung
  $("#user-form").onsubmit = (ev) => {
    ev.preventDefault();
    run(async () => {
      const username = $("#new-user").value.trim(), password = $("#new-pass").value, role = $("#new-role").value;
      const firstUser = !App.username || App.username.startsWith("_");
      const r = await App.api.call("access.post_user", { username, password });
      await App.api.call("server.monolith.post_roles", { username, role: firstUser ? "admin" : role });
      $("#new-user").value = $("#new-pass").value = "";
      if (firstUser) {
        saveTokens(r.token, r.refresh_token);
        toast("Erstes Konto angelegt (Admin) – Anmeldung ist jetzt aktiv");
        App.api.reconnect();
      } else { toast("Benutzer angelegt"); loadUsers(); }
    });
  };

  // Benachrichtigungen
  $("#notify-service").onchange = showNotifyService;
  $("#notify-form").onsubmit = (ev) => {
    ev.preventDefault();
    const url = notifyUrlFromForm();
    if ($("#notify-service").value !== "off" && !url) { toast("Bitte die Felder für den Dienst ausfüllen", true); return; }
    const events = [...$$("#notify-events input:checked")].map((cb) => cb.value);
    run(async () => {
      await App.api.call("server.monolith.post_notifications", { url, events });
      toast("Gespeichert – API-Dienst startet neu …");
    });
  };
  $("#browser-notify").onclick = async () => {
    if (!("Notification" in window) || !window.isSecureContext) {
      toast("Browser-Benachrichtigungen gehen nur über https oder localhost. Fürs Handy ntfy oder Telegram nutzen.", true);
      return;
    }
    const p = await Notification.requestPermission();
    storageSet("monolith.browserNotify", p === "granted" ? "1" : null);
    toast(p === "granted" ? "Browser-Benachrichtigungen aktiv" : "Nicht erlaubt");
  };

  $("#wizard-open").onclick = () => wizard.open();
  $("#klippy-restart").onclick = () => run(() => App.api.call("printer.firmware_restart"));
  $$("[data-restore-good], #cfg-restore-good").forEach((b) => (b.onclick = () => admin.restoreLastGood()));
}

// =================================================================== Start
function start(host) {
  setConn("Verbinde …", "pill-warn");
  App.api = new Moonraker(host, {
    onOpen,
    onClose: () => { App.klippyReady = false; setConn("Getrennt", "pill-off"); },
    onNotify,
  });
}

chart = new TempChart($("#temp-chart"), [
  { key: "extruder", targetKey: "extruder_t", label: "Düse", cls: "s1" },
  { key: "heater_bed", targetKey: "heater_bed_t", label: "Bett", cls: "s2" },
]);
wizard = new SetupWizard();
calib = new Calibration();
meshPlan = new MeshPlan();
printCtl = new PrintControls();
window.firmware = new Firmware();
window.printQueue = new PrintQueue();
window.layerView = new LayerView();
window.maintenance = new Maintenance();
window.stats = new Stats();
window.topMenus = new TopMenus();
admin = new AdminTools();
layout = new LayoutManager();
layout.applyAll();
applyTheme(storageGet("monolith.theme") || "auto");
bindUi();
applyRole();
const initialTab = (location.hash || "").slice(1);
if (/^(files|history|spools|calib|settings)(-|$)/.test(initialTab)) showTab(initialTab);

const host = resolveHost();
if (host) start(host);
else {
  const dlg = $("#host-dialog");
  dlg.addEventListener("close", () => {
    const h = $("#host-input").value.trim();
    if (!h) { dlg.showModal(); return; }
    storageSet("monolith.host", h);
    start(h);
  });
  dlg.showModal();
}

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
