/* MonolithONE App – spricht über die Moonraker-JSON-RPC-API mit Klipper.
 * Läuft im Browser (vom Raspberry ausgeliefert) und als Smartphone-App
 * (PWA oder per Capacitor verpackt). */
"use strict";
// Teile der App: core.js, connection.js, overview.js, files.js, history.js, spools.js,
// cameras.js, settings.js, nav.js – hier nur Bedienelemente verbinden und starten.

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

  $("#files-mkdir").onclick = () => makeFolder();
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
  $("#klippy-accel-off").onclick = () => calib.setup.setActive(false)
    .then(() => { App.toast("Sensor abgemeldet – Klipper startet neu"); $("#klippy-accel-off").hidden = true; })
    .catch((e) => App.toast(e.message, true));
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
window.printers = new Printers();
admin = new AdminTools();
layout = new LayoutManager();
// Auch über window erreichbar machen: "let"-Variablen stehen nicht auf window,
// Prüfungen wie window.printCtl wären sonst immer leer.
Object.assign(window, { chart, wizard, calib, meshPlan, printCtl, admin, layout });
layout.applyAll();
applyTheme(storageGet("monolith.theme") || "auto");
bindUi();
applyRole();
const initialTab = (location.hash || "").slice(1);
if (/^(printers|files|history|stats|spools|calib|settings)(-|$)/.test(initialTab)) showTab(initialTab);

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
