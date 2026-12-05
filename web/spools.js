/* monolithOS – Spulen (Spoolman) */
"use strict";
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
    // nur echte Hex-Farben – der Wert kommt aus Spoolman und landet in einem style-Attribut
    color: /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(String(f.color_hex || "")) ? "#" + String(f.color_hex).replace(/^#/, "").slice(0, 6) : "#888",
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
