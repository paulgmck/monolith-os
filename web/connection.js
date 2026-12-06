/* monolithOS – Anmeldung, Verbindungsablauf, Rollen, Darstellung, Klipper-Status und Websocket-Meldungen */
"use strict";
// =================================================================== Anmeldung
function saveTokens(token, refresh) {
  App.token = token; App.refreshToken = refresh;
  storageSet(printerKey("monolith.token"), App.remember ? token : null);
  storageSet(printerKey("monolith.refresh"), App.remember ? refresh : null);
}
if (!App.remember) { storageSet(printerKey("monolith.token"), null); storageSet(printerKey("monolith.refresh"), null); }

async function tryRefresh() {
  if (!App.refreshToken) return false;
  try {
    const r = await App.api.http("POST", "/access/refresh_jwt", { refresh_token: App.refreshToken });
    saveTokens(r.token, App.refreshToken);
    return true;
  } catch (e) {
    // Nur abmelden, wenn Moonraker das Token wirklich ablehnt – nicht bei
    // kurzem Netzausfall oder Neustart (sonst müsste man sich ständig neu anmelden)
    if (e.code === 401 || e.code === 403) saveTokens(null, null);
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
  const ident = { client_name: "MonolithONE App", version: App.version, type: "web", url: "https://monolith.example" };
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
    loadInstalledVersion();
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
  // Abgesteckter USB-Sensor: Klipper wartet auf ihn – direkt abmelden anbieten
  const accel = /mcu '(accel(?:_kopf|_bett)?)'/.test(msg) && App.can("admin") && window.calib && calib.setup;
  if (accel && !calib.setup.loaded) await calib.setup.load().catch(() => {});
  const show = !!(accel && calib.setup.meta && calib.setup.meta.active);
  $("#klippy-accel").hidden = !show;
  $("#klippy-accel-off").hidden = !show;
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
