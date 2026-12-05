/* Temperaturverlauf als SVG – ohne Bibliotheken.
 * Zwei Reihen (Düse = Slot 1, Bett = Slot 2), Zielwerte gestrichelt,
 * Fadenkreuz mit Tooltip beim Überfahren. */
"use strict";

class TempChart {
  constructor(el, series) {
    this.el = el;
    this.series = series;           // [{key, targetKey, label, cls}]
    this.samples = [];              // [{t, extruder, extruder_t, heater_bed, heater_bed_t}]
    this.max = 1200;                // 20 min bei 1 Wert/s
    this.windowMin = 10;
    this.hoverX = null;
    this.el.innerHTML = '<svg class="chart-svg" preserveAspectRatio="none"></svg><div class="chart-tip" hidden></div>';
    this.svg = this.el.querySelector("svg");
    this.tip = this.el.querySelector(".chart-tip");
    this.el.addEventListener("pointermove", (e) => { this.hoverX = e.offsetX; this.render(true); });
    this.el.addEventListener("pointerleave", () => { this.hoverX = null; this.render(true); });
    if (window.ResizeObserver) new ResizeObserver(() => this.render()).observe(this.el);
  }

  /** Verlauf aus Moonraker server.temperature_store übernehmen (1 Wert/s, ältester zuerst). */
  load(store, now) {
    const len = Math.max(0, ...this.series.map((s) => (store[s.key] && store[s.key].temperatures || []).length));
    this.samples = [];
    for (let i = 0; i < len; i++) {
      const smp = { t: now - (len - 1 - i) };
      for (const s of this.series) {
        const d = store[s.key] || {};
        smp[s.key] = d.temperatures ? d.temperatures[i] : null;
        smp[s.targetKey] = d.targets ? d.targets[i] : null;
      }
      this.samples.push(smp);
    }
    this.render();
  }

  push(sample) {
    this.samples.push(sample);
    if (this.samples.length > this.max) this.samples.splice(0, this.samples.length - this.max);
    this.render();
  }

  setWindow(min) { this.windowMin = min; this.render(); }

  render(force) {
    if (!force && window.App && App.scrolling) return;   // nach dem Scrollen wird nachgezeichnet
    const w = this.el.clientWidth, h = this.el.clientHeight || 170;
    if (!w) return;
    const pad = { l: 34, r: 56, t: 8, b: 20 };
    const now = this.samples.length ? this.samples[this.samples.length - 1].t : Date.now() / 1000;
    const t0 = now - this.windowMin * 60;
    const data = this.samples.filter((s) => s.t >= t0);

    let vmax = 50;
    for (const s of data) for (const se of this.series) {
      vmax = Math.max(vmax, s[se.key] || 0, s[se.targetKey] || 0);
    }
    let step = vmax > 150 ? 50 : 25;
    // niedriges Diagramm (Übersicht auf einer Bildschirmhöhe): weniger Linien, damit nichts überlappt
    while ((h - pad.t - pad.b) / Math.ceil((vmax + 5) / step) < 20 && step < 400) step *= 2;
    vmax = Math.ceil((vmax + 5) / step) * step;

    const x = (t) => pad.l + ((t - t0) / (now - t0 || 1)) * (w - pad.l - pad.r);
    const y = (v) => pad.t + (1 - v / vmax) * (h - pad.t - pad.b);
    const parts = [];
    this.svg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    // Raster und Achsen (zurückhaltend)
    for (let v = 0; v <= vmax; v += step) {
      parts.push(`<line class="grid" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/>`);
      parts.push(`<text class="axis" x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`);
    }
    const tickEvery = this.windowMin <= 5 ? 1 : this.windowMin <= 10 ? 2 : 5;
    for (let m = 0; m <= this.windowMin; m += tickEvery) {
      const xx = x(now - m * 60);
      parts.push(`<text class="axis" x="${xx}" y="${h - 4}" text-anchor="middle">${m ? "−" + m + " min" : "jetzt"}</text>`);
    }

    // Linien
    const path = (key) => {
      let d = "", pen = false;
      for (const s of data) {
        const v = s[key];
        if (v == null) { pen = false; continue; }
        d += (pen ? "L" : "M") + x(s.t).toFixed(1) + " " + y(v).toFixed(1);
        pen = true;
      }
      return d;
    };
    for (const se of this.series) {
      parts.push(`<path class="target ${se.cls}" d="${path(se.targetKey)}"/>`);
      parts.push(`<path class="line ${se.cls}" d="${path(se.key)}"/>`);
    }

    // Direkte Beschriftung am Linienende (aktueller Wert), Kollisionen vermeiden
    const last = data[data.length - 1];
    if (last) {
      const labels = this.series
        .filter((se) => last[se.key] != null)
        .map((se) => ({ se, v: last[se.key], yy: y(last[se.key]) }))
        .sort((a, b) => a.yy - b.yy);
      for (let i = 1; i < labels.length; i++) {
        if (labels[i].yy - labels[i - 1].yy < 14) labels[i].yy = labels[i - 1].yy + 14;
      }
      for (const l of labels) {
        parts.push(`<circle class="dot ${l.se.cls}" cx="${x(last.t)}" cy="${y(l.v)}" r="4"/>`);
        parts.push(`<text class="end-label" x="${x(last.t) + 8}" y="${l.yy + 4}">${l.se.label} ${Math.round(l.v)}°</text>`);
      }
    }

    // Fadenkreuz + Tooltip
    this.tip.hidden = true;
    if (this.hoverX != null && data.length) {
      const tHover = t0 + ((this.hoverX - pad.l) / (w - pad.l - pad.r)) * (now - t0);
      let best = data[0];
      for (const s of data) if (Math.abs(s.t - tHover) < Math.abs(best.t - tHover)) best = s;
      const xx = x(best.t);
      parts.push(`<line class="crosshair" x1="${xx}" x2="${xx}" y1="${pad.t}" y2="${h - pad.b}"/>`);
      const ago = Math.round(now - best.t);
      const rows = this.series.map((se) => {
        const v = best[se.key], tg = best[se.targetKey];
        if (v != null) parts.push(`<circle class="dot ${se.cls}" cx="${xx}" cy="${y(v)}" r="4"/>`);
        return `<div><span class="swatch ${se.cls}"></span>${se.label}: <b>${v != null ? v.toFixed(1) : "–"} °C</b>` +
               `${tg ? ` <span class="muted">/ ${Math.round(tg)}</span>` : ""}</div>`;
      }).join("");
      this.tip.innerHTML = `<div class="muted">${ago ? "vor " + fmtAgo(ago) : "jetzt"}</div>${rows}`;
      this.tip.hidden = false;
      const tipW = this.tip.offsetWidth;
      this.tip.style.left = Math.min(Math.max(xx + 10, 0), w - tipW - 4) + "px";
    }
    this.svg.innerHTML = parts.join("");
  }
}

function fmtAgo(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m} min ${s} s` : `${s} s`;
}

window.TempChart = TempChart;

/* Frequenzspektrum für den Input Shaper: Leistung über Frequenz.
 * Zwei Reihen in derselben Einheit ("ohne Shaper" / "mit Shaper") –
 * keine zweite Achse. Markierung bei der empfohlenen Frequenz. */
class SpectrumChart {
  constructor(el) {
    this.el = el;
    this.el.innerHTML = '<svg class="chart-svg" preserveAspectRatio="none"></svg><div class="chart-tip" hidden></div>';
    this.svg = el.querySelector("svg");
    this.tip = el.querySelector(".chart-tip");
    this.data = null;
    this.hoverX = null;
    el.addEventListener("pointermove", (e) => { this.hoverX = e.offsetX; this.render(); });
    el.addEventListener("pointerleave", () => { this.hoverX = null; this.render(); });
    if (window.ResizeObserver) new ResizeObserver(() => this.render()).observe(el);
  }
  /** data: {freq:[], series:[{label, cls, values:[]}], marker:{freq, label}} */
  set(data) { this.data = data; this.render(); }

  render() {
    const d = this.data, w = this.el.clientWidth, h = this.el.clientHeight || 200;
    if (!d || !w || !d.freq.length) { this.svg.innerHTML = ""; return; }
    const pad = { l: 44, r: 12, t: 10, b: 22 };
    const fmax = d.freq[d.freq.length - 1];
    let vmax = 0;
    for (const s of d.series) for (const v of s.values) vmax = Math.max(vmax, v || 0);
    vmax = Math.ceil((vmax || 1) / 25) * 25;
    const x = (f) => pad.l + (f / fmax) * (w - pad.l - pad.r);
    const y = (v) => pad.t + (1 - v / vmax) * (h - pad.t - pad.b);
    const parts = [];
    this.svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    for (let i = 0; i <= 4; i++) {
      const v = (vmax * i) / 4;
      parts.push(`<line class="grid" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/>`);
      parts.push(`<text class="axis" x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v)} %</text>`);
    }
    for (let f = 0; f <= fmax; f += 20) {
      parts.push(`<text class="axis" x="${x(f)}" y="${h - 5}" text-anchor="middle">${f} Hz</text>`);
    }
    if (d.marker) {
      const mx = x(d.marker.freq);
      parts.push(`<line class="marker" x1="${mx}" x2="${mx}" y1="${pad.t}" y2="${h - pad.b}"/>`);
      parts.push(`<text class="end-label" x="${mx + 5}" y="${pad.t + 11}">${d.marker.label}</text>`);
    }
    for (const s of d.series) {
      let p = "";
      s.values.forEach((v, i) => { p += (i ? "L" : "M") + x(d.freq[i]).toFixed(1) + " " + y(v || 0).toFixed(1); });
      parts.push(`<path class="line ${s.cls}" d="${p}"/>`);
    }
    this.tip.hidden = true;
    if (this.hoverX != null) {
      const f = ((this.hoverX - pad.l) / (w - pad.l - pad.r)) * fmax;
      let i = 0;
      for (let k = 0; k < d.freq.length; k++) if (Math.abs(d.freq[k] - f) < Math.abs(d.freq[i] - f)) i = k;
      const xx = x(d.freq[i]);
      parts.push(`<line class="crosshair" x1="${xx}" x2="${xx}" y1="${pad.t}" y2="${h - pad.b}"/>`);
      this.tip.innerHTML = `<div class="muted">${d.freq[i].toFixed(1)} Hz</div>` + d.series.map((s) =>
        `<div><span class="swatch ${s.cls}"></span>${s.label}: <b>${(s.values[i] || 0).toFixed(1).replace(".", ",")} %</b></div>`).join("");
      for (const s of d.series) parts.push(`<circle class="dot ${s.cls}" cx="${xx}" cy="${y(s.values[i] || 0)}" r="4"/>`);
      this.tip.hidden = false;
      this.tip.style.left = Math.min(Math.max(xx + 10, 0), w - this.tip.offsetWidth - 4) + "px";
    }
    this.svg.innerHTML = parts.join("");
  }
}
window.SpectrumChart = SpectrumChart;
