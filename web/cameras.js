/* monolithOS – Kameras (crowsnest) */
"use strict";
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
