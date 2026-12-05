/* monolithOS – Dateien: Liste, Ordner, Vorschaubilder */
"use strict";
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
      // als kleines Symbol – drei Textknöpfe passen nicht in eine schmale Karte
      del.className = "btn btn-small btn-icon"; del.title = "Löschen"; del.setAttribute("aria-label", `„${f.filename}“ löschen`);
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';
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
