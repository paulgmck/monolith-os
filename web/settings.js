/* monolithOS – Einstellungen: Gerätedaten, Benutzer, Benachrichtigungen */
"use strict";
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
  if (window.printers && App.settings.name) printers.onConnected(App.settings.name);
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
