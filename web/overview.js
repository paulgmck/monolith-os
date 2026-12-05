/* monolithOS – Übersicht: Statusanzeige (render), Druckzustand, Temperaturverlauf */
"use strict";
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
