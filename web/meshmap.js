/* Bettnetz als Farbkarte (Heatmap).
 * Divergierende Skala: blau = tiefer, grau = auf Nullniveau, rot = höher.
 * Hinten = oben, vorne = unten (Blick von vorne auf den Drucker). */
"use strict";

const SCREW_PITCH_MM = 0.7;   // M4-Schrauben unter dem Bett (Ender 3 / MonolithONE)

function hexToRgb(h) {
  h = h.trim().replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}
function mix(a, b, t) { return a.map((v, i) => Math.round(v + (b[i] - v) * t)); }
function luminance([r, g, b]) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const fmtMm = (v, digits = 3) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(digits).replace(".", ",");

class BedMeshMap {
  constructor(el) {
    this.el = el;
    this.el.innerHTML = '<svg class="mesh-svg" role="img"></svg><div class="chart-tip" hidden></div>';
    this.svg = el.querySelector("svg");
    this.tip = el.querySelector(".chart-tip");
    this.mesh = null;
    if (window.ResizeObserver) new ResizeObserver(() => this.render()).observe(el);
  }

  colors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      low: hexToRgb(cs.getPropertyValue("--div-low") || "#257de0"),
      mid: hexToRgb(cs.getPropertyValue("--div-mid") || "#efefef"),
      high: hexToRgb(cs.getPropertyValue("--div-high") || "#ec4647"),
    };
  }

  /** mesh: {matrix: [[…]] (Zeile 0 = vorne), min:[x,y], max:[x,y]} */
  set(mesh) { this.mesh = mesh; this.render(); }

  colorFor(v, limit) {
    const c = this.colors();
    const t = limit ? Math.max(-1, Math.min(1, v / limit)) : 0;
    return t < 0 ? mix(c.mid, c.low, -t) : mix(c.mid, c.high, t);
  }

  render() {
    const m = this.mesh, w = this.el.clientWidth;
    if (!m || !m.matrix || !m.matrix.length || !w) { this.svg.innerHTML = ""; return; }
    const rows = m.matrix.length, cols = m.matrix[0].length;
    const vals = m.matrix.flat();
    const limit = Math.max(0.05, ...vals.map(Math.abs));
    const padL = 34, padB = 22, gap = 2;
    const size = Math.min((w - padL) / cols, 64);
    const gw = size * cols, gh = size * rows;
    const h = gh + padB + 4;
    this.svg.setAttribute("viewBox", `0 0 ${padL + gw} ${h}`);
    this.svg.style.height = h + "px";
    this.svg.style.maxWidth = padL + gw + "px";
    this.svg.setAttribute("aria-label", `Bettnetz ${cols} × ${rows} Punkte, Abweichung ${fmtMm(Math.min(...vals))} bis ${fmtMm(Math.max(...vals))} mm`);
    const parts = [];
    const xs = (i) => m.min[0] + (cols > 1 ? (i * (m.max[0] - m.min[0])) / (cols - 1) : 0);
    const ys = (j) => m.min[1] + (rows > 1 ? (j * (m.max[1] - m.min[1])) / (rows - 1) : 0);
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const v = m.matrix[j][i];
        const rgb = this.colorFor(v, limit);
        const x = padL + i * size, y = (rows - 1 - j) * size;   // vorne unten
        const ink = luminance(rgb) > 0.4 ? "#15171a" : "#ffffff";
        parts.push(`<g class="mesh-cell" data-i="${i}" data-j="${j}">
          <rect x="${x + gap / 2}" y="${y + gap / 2}" width="${size - gap}" height="${size - gap}" rx="4" fill="rgb(${rgb})"/>
          ${size >= 34 ? `<text x="${x + size / 2}" y="${y + size / 2 + 4}" text-anchor="middle" fill="${ink}" class="mesh-val">${v.toFixed(2).replace(".", ",")}</text>` : ""}
        </g>`);
      }
    }
    // Achsen: X unten, Y links (in mm)
    for (const i of [0, cols - 1]) parts.push(`<text class="axis" x="${padL + i * size + size / 2}" y="${gh + 14}" text-anchor="middle">X ${Math.round(xs(i))}</text>`);
    for (const j of [0, rows - 1]) parts.push(`<text class="axis" x="${padL - 4}" y="${(rows - 1 - j) * size + size / 2 + 4}" text-anchor="end">Y ${Math.round(ys(j))}</text>`);
    this.svg.innerHTML = parts.join("");

    this.svg.querySelectorAll(".mesh-cell").forEach((g) => {
      g.onpointerenter = (e) => {
        const i = +g.dataset.i, j = +g.dataset.j, v = m.matrix[j][i];
        this.tip.innerHTML = `<div class="muted">X ${xs(i).toFixed(1).replace(".", ",")} · Y ${ys(j).toFixed(1).replace(".", ",")}</div><b>${fmtMm(v)} mm</b>`;
        this.tip.hidden = false;
        const r = g.getBoundingClientRect(), box = this.el.getBoundingClientRect();
        this.tip.style.left = Math.min(r.right - box.left + 6, box.width - this.tip.offsetWidth - 4) + "px";
        this.tip.style.top = (r.top - box.top) + "px";
      };
      g.onpointerleave = () => (this.tip.hidden = true);
    });
  }
}

/** Kennzahlen und Hinweise für die Bettschrauben. */
function meshAnalysis(mesh, screws) {
  const vals = mesh.matrix.flat();
  const min = Math.min(...vals), max = Math.max(...vals);
  const rows = mesh.matrix.length, cols = mesh.matrix[0].length;
  const pointAt = (x, y) => {
    let best = null;
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const px = mesh.min[0] + (cols > 1 ? (i * (mesh.max[0] - mesh.min[0])) / (cols - 1) : 0);
      const py = mesh.min[1] + (rows > 1 ? (j * (mesh.max[1] - mesh.min[1])) / (rows - 1) : 0);
      const d = (px - x) ** 2 + (py - y) ** 2;
      if (!best || d < best.d) best = { d, v: mesh.matrix[j][i] };
    }
    return best.v;
  };
  let advice = [];
  if (screws && screws.length >= 3) {
    const pts = screws.map((s) => ({ name: s.name, v: pointAt(s.x, s.y) }));
    const ref = pts.reduce((a, p) => a + p.v, 0) / pts.length;
    advice = pts.map((p) => {
      const delta = p.v - ref;                  // > 0: Ecke zu hoch
      const turns = Math.abs(delta) / SCREW_PITCH_MM;
      return { name: p.name, delta, ok: Math.abs(delta) < 0.05, turns };
    });
  }
  return { min, max, range: max - min, advice };
}

function turnsText(t) {
  if (t < 0.1) return "eine Spur";
  const quarters = Math.max(1, Math.round(t * 4));
  return { 1: "¼ Umdrehung", 2: "½ Umdrehung", 3: "¾ Umdrehung", 4: "1 Umdrehung" }[quarters] || `${(quarters / 4).toFixed(2).replace(".", ",")} Umdrehungen`;
}

window.BedMeshMap = BedMeshMap;
window.meshAnalysis = meshAnalysis;
window.turnsText = turnsText;
window.fmtMm = fmtMm;

/* =====================================================================
   Adaptives Netz: Druckbereich, Messbereich und Messpunkte vorab zeigen.
   Rechnet wie Klipper (bed_mesh.set_adaptive_mesh), damit die Vorschau
   genau die Punkte zeigt, die der Drucker messen wird.
   ===================================================================== */
function adaptivePlan({ meshMin, meshMax, count, objects, margin }) {
  const full = { min: meshMin, max: meshMax, count: count.slice() };
  if (!objects || !objects.length) return { full, region: null, counts: count.slice(), adaptive: false };
  const xs = [], ys = [];
  for (const o of objects) for (const [x, y] of o.polygon || []) { xs.push(x); ys.push(y); }
  if (!xs.length) return { full, region: null, counts: count.slice(), adaptive: false };
  let min = [Math.min(...xs) - margin, Math.min(...ys) - margin];
  let max = [Math.max(...xs) + margin, Math.max(...ys) + margin];
  min = [Math.max(min[0], meshMin[0]), Math.max(min[1], meshMin[1])];
  max = [Math.min(max[0], meshMax[0]), Math.min(max[1], meshMax[1])];
  const ratio = [(max[0] - min[0]) / (meshMax[0] - meshMin[0]), (max[1] - min[1]) / (meshMax[1] - meshMin[1])];
  let cx = Math.ceil(count[0] * ratio[0]), cy = Math.ceil(count[1] * ratio[1]);
  let minProbes = 3;
  if (Math.max(cx, cy) > 6 && Math.min(cx, cy) < 4) minProbes = 4;
  cx = Math.max(minProbes, cx); cy = Math.max(minProbes, cy);
  return { full, region: { min, max }, counts: [cx, cy], adaptive: true };
}

function gridPoints(min, max, counts) {
  const pts = [];
  for (let j = 0; j < counts[1]; j++) for (let i = 0; i < counts[0]; i++) {
    pts.push([min[0] + (counts[0] > 1 ? (i * (max[0] - min[0])) / (counts[0] - 1) : 0),
              min[1] + (counts[1] > 1 ? (j * (max[1] - min[1])) / (counts[1] - 1) : 0)]);
  }
  return pts;
}

/** EXCLUDE_OBJECT_DEFINE-Zeilen aus dem G-Code lesen. */
function parseObjects(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("EXCLUDE_OBJECT_DEFINE")) continue;
    const name = (/NAME=("[^"]*"|\S+)/.exec(line) || [])[1] || "Objekt";
    const poly = /POLYGON=(\[\[.*?\]\])/.exec(line);
    let polygon = [];
    try { polygon = poly ? JSON.parse(poly[1]) : []; } catch (e) { polygon = []; }
    out.push({ name: name.replace(/"/g, ""), polygon });
  }
  return out;
}

function renderBedPlan(el, { bed, plan, objects }) {
  const avail = el.clientWidth || 360;
  const pad = 8, scale = Math.min((avail - 2 * pad) / bed[0], 320 / bed[1]);
  const W = bed[0] * scale + 2 * pad;
  const H = bed[1] * scale + 2 * pad + 12;
  const X = (x) => pad + x * scale, Y = (y) => pad + (bed[1] - y) * scale;   // vorne unten
  const rect = (a, b, cls) => `<rect class="${cls}" x="${X(a[0])}" y="${Y(b[1])}" width="${(b[0] - a[0]) * scale}" height="${(b[1] - a[1]) * scale}" rx="3"/>`;
  const parts = [`<rect class="plan-bed" x="${pad}" y="${pad}" width="${bed[0] * scale}" height="${bed[1] * scale}" rx="6"/>`];
  parts.push(rect(plan.full.min, plan.full.max, "plan-full"));
  if (plan.region) parts.push(rect(plan.region.min, plan.region.max, "plan-region"));
  for (const o of objects || []) {
    if (!o.polygon || !o.polygon.length) continue;
    parts.push(`<polygon class="plan-object" points="${o.polygon.map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}"><title>${escapeHtml(o.name)}</title></polygon>`);
  }
  const area = plan.region || plan.full;
  for (const [x, y] of gridPoints(area.min, area.max, plan.counts)) parts.push(`<circle class="plan-point" cx="${X(x)}" cy="${Y(y)}" r="3.2"/>`);
  parts.push(`<text class="axis" x="${X(bed[0] / 2)}" y="${H - 2}" text-anchor="middle">vorne</text>`);
  el.innerHTML = `<svg class="plan-svg" viewBox="0 0 ${W} ${H}" style="width:${W}px;height:${H}px" role="img"
    aria-label="Druckbett mit ${(objects || []).length} Objekten und ${plan.counts[0] * plan.counts[1]} Messpunkten">${parts.join("")}</svg>`;
}

window.adaptivePlan = adaptivePlan;
window.parseObjects = parseObjects;
window.renderBedPlan = renderBedPlan;
if (typeof module !== "undefined" && module.exports) module.exports = { adaptivePlan, parseObjects, gridPoints };
