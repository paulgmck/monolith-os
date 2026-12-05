/* monolithOS – Verlauf: letzte Drucke; Statistik: Summen und Auswertung */
"use strict";
// =================================================================== Verlauf
async function loadHistory() {
  if (!App.api) return;
  try {
    const [hist] = await Promise.all([
      App.api.call("server.history.list", { limit: 50, order: "desc" }),
      stats.loadCosts(),                       // für "≈ x €" in der Liste
    ]);
    renderJobs(hist.jobs);
  } catch (e) {
    $("#jobs").innerHTML = '<li class="muted">Verlauf nicht verfügbar</li>';
  }
}

// =================================================================== Statistik
async function loadStats() {
  if (!App.api) return;
  try {
    const tot = await App.api.call("server.history.totals");
    const t = tot.job_totals || {};
    $("#tot-jobs").textContent = t.total_jobs ?? 0;
    $("#tot-time").textContent = fmtHours(t.total_print_time);
    $("#tot-fil").textContent = fmtMeters(t.total_filament_used);
    $("#tot-long").textContent = t.longest_print ? fmtTime(t.longest_print) : "–";
  } catch (e) { /* Summen bleiben "–" */ }
  await stats.load();
  const finished = (stats.jobs || []).filter((j) => j.status !== "in_progress");
  const ok = finished.filter((j) => j.status === "completed").length;
  $("#tot-rate").textContent = finished.length ? Math.round((ok / finished.length) * 100) + " %" : "–";
  $("#tot-rate-note").textContent = finished.length ? `${ok} von ${finished.length} Drucken` : "";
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
