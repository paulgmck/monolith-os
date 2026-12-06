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
    renderDisk(r.disk_usage);
    renderFiles(r.dirs || []);
  } catch (e) {
    box.innerHTML = '<p class="muted">Dateiliste nicht verfügbar.</p>';
  }
}

function fmtBytes(n) {
  if (!(n >= 0)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return (i >= 3 ? n.toFixed(1) : Math.round(n)).toString().replace(".", ",") + " " + units[i];
}

/** Freier Speicherplatz der SD-Karte (Moonraker liefert ihn bei jeder Ordnerabfrage mit) */
function renderDisk(du) {
  const box = $("#files-disk");
  if (!du || !du.total) { box.hidden = true; return; }
  const usedPct = Math.min(100, Math.round((du.used / du.total) * 100));
  box.hidden = false;
  $("#files-disk-text").textContent = `Frei: ${fmtBytes(du.free)} von ${fmtBytes(du.total)}`;
  const fill = $("#files-disk-fill");
  fill.style.width = usedPct + "%";
  box.classList.toggle("low", du.free < 1e9 || usedPct >= 90);
  box.title = `${usedPct} % belegt`;
}

async function makeFolder() {
  const name = (prompt("Name des neuen Ordners:") || "").trim();
  if (!name) return;
  if (/[\/\\]/.test(name) || name.startsWith(".") || name.length > 100) {
    toast("Ungültiger Name – ohne / und \\, nicht mit einem Punkt beginnen.", true);
    return;
  }
  await run(async () => {
    await App.api.call("server.files.post_directory", { path: "gcodes/" + (filesPath ? filesPath + "/" : "") + name });
    toast(`Ordner „${name}“ angelegt`);
    loadFiles();
  });
}

async function downloadFile(rel) {
  try {
    const res = await App.authFetch("/server/files/gcodes/" + rel.split("/").map(encodeURIComponent).join("/"));
    if (!res.ok) throw new Error("Download fehlgeschlagen (" + res.status + ")");
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url; a.download = rel.split("/").pop();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) { toast(e.message, true); }
}

const DL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';
const DEL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';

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
    if (App.can("bediener")) {
      const del = document.createElement("button");
      del.type = "button"; del.className = "btn btn-small btn-icon btn-icon-del dir-del";
      del.title = "Ordner löschen"; del.setAttribute("aria-label", `Ordner „${d.dirname}“ löschen`);
      del.innerHTML = DEL_ICON;
      del.onclick = (ev) => {
        ev.stopPropagation();
        const path = "gcodes/" + (filesPath ? filesPath + "/" : "") + d.dirname;
        if (!confirm(`Ordner „${d.dirname}“ löschen? Das geht nur, wenn er leer ist.`)) return;
        run(async () => {
          try { await App.api.call("server.files.delete_directory", { path, force: false }); }
          catch (e) { throw new Error(/not empty|nicht leer/i.test(e.message) ? "Der Ordner ist nicht leer – erst die Dateien darin löschen." : e.message); }
          loadFiles();
        });
      };
      el.appendChild(del);
    }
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
    const dl = document.createElement("button");
    dl.className = "btn btn-small btn-icon"; dl.title = "Herunterladen"; dl.setAttribute("aria-label", `„${f.filename}“ herunterladen`);
    dl.innerHTML = DL_ICON;
    dl.onclick = () => downloadFile(rel);
    let del = null;
    if (App.can("bediener")) {
      const pr = document.createElement("button");
      pr.className = "btn btn-small btn-primary"; pr.textContent = "Drucken"; pr.dataset.print = rel;
      pr.onclick = () => run(async () => { if (await printCtl.confirmPrint(rel)) await App.api.call("printer.print.start", { filename: rel }); });
      del = document.createElement("button");
      del.className = "btn btn-small btn-icon btn-icon-del"; del.title = "Löschen"; del.setAttribute("aria-label", `„${f.filename}“ löschen`);
      del.innerHTML = DEL_ICON;
      del.onclick = () => {
        if (!confirm(`„${f.filename}“ löschen?`)) return;
        run(async () => { await App.api.call("server.files.delete_file", { path: "gcodes/" + rel }); loadFiles(); });
      };
      const qb = document.createElement("button");
      qb.className = "btn btn-small"; qb.textContent = "Einreihen"; qb.title = "In die Warteschlange";
      qb.onclick = () => run(() => printQueue.add(rel));
      actions.append(pr, qb);
    }
    // Herunterladen/Löschen als kleine Symbole oben rechts auf dem Vorschaubild –
    // in der Knopfzeile ist in schmalen Karten kein Platz dafür
    const tools = document.createElement("div");
    tools.className = "file-tools";
    tools.append(dl);
    if (del) tools.append(del);
    card.appendChild(tools);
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
