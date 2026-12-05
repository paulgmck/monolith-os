/* Live-Schichtansicht: aktuelle Schicht des laufenden Drucks als Draufsicht.
 * Gedrucktes dunkel, noch Offenes hell, darunter die vorige Schicht ganz blass,
 * der Punkt ist die Düse. Mit dem Regler lassen sich andere Schichten ansehen. */
"use strict";

const LV_MAX_BYTES = 120 * 1024 * 1024;

class LayerView {
  constructor() {
    this.file = null;          // Dateiname der geladenen Ansicht
    this.data = null;          // {layers, bounds}
    this.job = 0;
    this.worker = null;
    this.live = true;
    this.viewIdx = 0;
    this.drawKey = "";
    this.status = "";
    this.bind();
  }

  q(sel) { return document.querySelector(sel); }

  bind() {
    this.card = this.q("[data-widget=layers]");
    this.canvas = this.q("#lv-canvas");
    this.slider = this.q("#lv-slider");
    if (!this.card) return;
    this.slider.oninput = () => { this.live = false; this.viewIdx = +this.slider.value - 1; this.draw(true); };
    this.q("#lv-live").onclick = () => { this.live = true; this.draw(true); };
    if (window.ResizeObserver) new ResizeObserver(() => this.draw(true)).observe(this.canvas.parentElement);
  }

  /** aus render() – günstig, zeichnet nur bei Änderungen */
  update() {
    if (!this.card) return;
    const ps = App.state.print_stats || {};
    const file = ps.filename || "";
    this.q("#lv-empty").hidden = !!file;
    this.card.classList.toggle("is-empty", !file);
    if (!file) return;
    // Erst laden, wenn die Karte wirklich zu sehen ist (spart Download und Speicher am Handy)
    const visible = !this.card.classList.contains("widget-hidden") && !this.card.closest(".tab[hidden]");
    if (file !== this.file && visible) this.load(file);
    if (!visible) return;
    // höchstens zweimal pro Sekunde neu zeichnen
    const now = Date.now();
    if (now - (this.lastDraw || 0) < 500) {
      clearTimeout(this.drawTimer);
      this.drawTimer = setTimeout(() => this.update(), 520 - (now - this.lastDraw));
      return;
    }
    this.lastDraw = now;
    this.draw(false);
  }

  setMsg(text) {
    this.status = text;
    const el = this.q("#lv-msg");
    el.textContent = text;
    el.hidden = !text;
  }

  async load(file) {
    this.file = file;
    this.data = null;
    this.live = true;
    const job = ++this.job;
    this.setMsg("Lade Vorschau …");
    try {
      const meta = await App.api.call("server.files.metadata", { filename: file }).catch(() => ({}));
      if (meta.size && meta.size > LV_MAX_BYTES) { this.setMsg("Datei zu groß für die Schichtansicht."); return; }
      if (!this.worker) {
        this.worker = new Worker("gcode_worker.js");
        this.worker.onmessage = (ev) => this.onWorker(ev.data);
      }
      const res = await App.authFetch("/server/files/gcodes/" + file.split("/").map(encodeURIComponent).join("/"));
      if (!res.ok) throw new Error("Datei nicht lesbar (" + res.status + ")");
      this.total = meta.size || +res.headers.get("Content-Length") || 0;
      this.worker.postMessage({ type: "start", job });
      const reader = res.body.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (job !== this.job) { reader.cancel().catch(() => {}); return; }
        if (done) break;
        got += value.byteLength;
        this.worker.postMessage({ type: "chunk", job, data: value }, [value.buffer]);
        if (this.total) this.setMsg(`Lade Vorschau … ${Math.min(99, Math.round((got / this.total) * 100))} %`);
      }
      this.worker.postMessage({ type: "end", job });
    } catch (e) {
      if (job === this.job) this.setMsg("Schichtansicht nicht verfügbar: " + e.message);
    }
  }

  onWorker(m) {
    if (m.job !== this.job) return;
    if (m.type === "done") {
      this.data = m.result;
      if (!this.data.layers.length) { this.setMsg("Keine Druckbahnen in der Datei gefunden."); return; }
      this.setMsg("");
      this.slider.max = this.data.layers.length;
      this.draw(true);
    }
  }

  /** Schicht, die gerade gedruckt wird (nach Byte-Position in der Datei) */
  liveIndex(pos) {
    const L = this.data.layers;
    let lo = 0, hi = L.length - 1;
    if (pos <= L[0].start) return 0;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (L[mid].start <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  draw(force) {
    if (!this.data || !this.card || this.card.hidden || this.card.classList.contains("widget-hidden")) return;
    if (!force && window.App && App.scrolling) return;
    const vs = App.state.virtual_sdcard || {};
    const ps = App.state.print_stats || {};
    const printing = ps.state === "printing" || ps.state === "paused";
    const pos = printing ? (vs.file_position || 0) : (ps.state === "complete" ? Infinity : vs.file_position || 0);
    const L = this.data.layers;
    const idx = this.live ? this.liveIndex(pos === Infinity ? L[L.length - 1].start : pos) : Math.min(this.viewIdx, L.length - 1);
    const th = App.state.toolhead || {};
    const tp = th.position || [];
    const key = [idx, this.live ? pos : -1, printing ? Math.round(tp[0] * 2) + "," + Math.round(tp[1] * 2) : "", this.canvas.parentElement.clientWidth, this.canvas.parentElement.clientHeight].join("|");
    if (!force && key === this.drawKey) return;
    this.drawKey = key;
    this.slider.value = idx + 1;
    this.q("#lv-live").hidden = this.live;
    const layer = L[idx];
    this.q("#lv-layer").textContent = `Schicht ${idx + 1} von ${L.length} · Z ${layer.z.toFixed(2).replace(".", ",")} mm`;

    // Größe und Maßstab: Teile mit etwas Rand, Seitenverhältnis bleibt
    const cv = this.canvas, box = cv.parentElement;
    const fit = !!this.card.closest(".fit");          // Übersicht auf einer Bildschirmhöhe
    const [bx0, by0, bx1, by1] = this.data.bounds;
    const pad = Math.max(bx1 - bx0, by1 - by0) * 0.06 + 2;
    const mw = bx1 - bx0 + 2 * pad, mh = by1 - by0 + 2 * pad;
    let w = box.clientWidth || 300, h;
    if (fit) {
      const bh = Math.max(60, box.clientHeight);
      w = Math.min(w, Math.round(bh * (mw / mh)));
      h = Math.min(bh, Math.round(w * (mh / mw)));
    } else h = Math.min(Math.round(w * (mh / mw)), Math.round(w * 1.1), 520);
    const scale = Math.min(w / mw, h / mh);
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      cv.style.width = w + "px"; cv.style.height = h + "px";
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const ox = (w - mw * scale) / 2, oy = (h - mh * scale) / 2;
    const X = (x) => ox + (x - bx0 + pad) * scale;
    const Y = (y) => h - (oy + (y - by0 + pad) * scale);      // Y nach oben, wie von oben auf das Bett geschaut
    const css = getComputedStyle(document.documentElement);
    const col = (n, fb) => (css.getPropertyValue(n).trim() || fb);
    const lw = Math.max(1, Math.min(2.4, 0.42 * scale));
    ctx.lineCap = "round";
    const stroke = (lay, color, width, from, to) => {
      const s = lay.segs;
      ctx.strokeStyle = color; ctx.lineWidth = width;
      ctx.beginPath();
      for (let k = from; k < to; k++) {
        const b = k * 4;
        ctx.moveTo(X(s[b]), Y(s[b + 1]));
        ctx.lineTo(X(s[b + 2]), Y(s[b + 3]));
      }
      ctx.stroke();
    };
    if (idx > 0) stroke(L[idx - 1], col("--line", "#dde1e6"), lw, 0, L[idx - 1].offs.length);
    const n = layer.offs.length;
    let done = n;
    if (this.live && pos !== Infinity) {
      let lo = 0, hi = n;                // erste Bahn, die noch nicht gelesen wurde
      while (lo < hi) { const mid = (lo + hi) >> 1; if (layer.offs[mid] < pos) lo = mid + 1; else hi = mid; }
      done = lo;
    }
    if (done < n) stroke(layer, col("--line-strong", "#c9cfd6"), lw, done, n);
    if (done > 0) stroke(layer, col("--text", "#15202b"), lw, 0, done);
    // Düse
    if (this.live && printing && tp.length >= 2) {
      ctx.fillStyle = col("--s1", "#2f6fd6");
      ctx.strokeStyle = col("--surface", "#fff");
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(X(tp[0]), Y(tp[1]), 5, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    }
    cv.setAttribute("aria-label", `Schicht ${idx + 1} von ${L.length}` + (this.live && done < n ? `, ${Math.round((done / n) * 100)} % gedruckt` : ""));
  }
}
