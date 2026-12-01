/* monolithOS – Testdruck für die erste Schicht.
 * Fünf Quadrate (vier Ecken + Mitte) in einer Schicht. Während des Drucks den
 * Z-Offset mit den Feinstell-Tasten anpassen, bis die Fläche geschlossen und glatt ist.
 */
"use strict";

/** Lage der Quadrate: innerhalb des Netzbereichs bzw. mit Abstand zum Bettrand. */
function firstLayerLayout({ min = [30, 30], max = [190, 190], size = 30 } = {}) {
  const s = size, cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2;
  const at = (name, label, x, y) => ({ name, label, x0: x - s / 2, y0: y - s / 2, x1: x + s / 2, y1: y + s / 2 });
  const lx = min[0] + s / 2, rx = max[0] - s / 2, fy = min[1] + s / 2, by = max[1] - s / 2;
  return [
    at("vorne_links", "vorne links", lx, fy),
    at("vorne_rechts", "vorne rechts", rx, fy),
    at("mitte", "Mitte", cx, cy),
    at("hinten_links", "hinten links", lx, by),
    at("hinten_rechts", "hinten rechts", rx, by),
  ];
}

function generateFirstLayerGcode(params = {}) {
  const p = Object.assign({
    material: "PLA", nozzle: null, bed: null,
    min: [30, 30], max: [190, 190], size: 30,
    layer: 0.2, width: 0.45, filament: 1.75,
    speed: 30, travelSpeed: 150, retract: 1, retractSpeed: 35,
  }, params);
  const squares = firstLayerLayout(p);
  const ePerMm = (p.layer * p.width) / (Math.PI * (p.filament / 2) ** 2);
  const f = (v) => v.toFixed(3);
  const fe = (len) => (len * ePerMm).toFixed(5);
  const g = [];
  g.push("; monolithOS Testdruck erste Schicht");
  g.push(`; Material: ${p.material}  Schicht: ${p.layer} mm  Linienbreite: ${p.width} mm`);
  for (const q of squares) {
    g.push(`EXCLUDE_OBJECT_DEFINE NAME=${q.name} CENTER=${f((q.x0 + q.x1) / 2)},${f((q.y0 + q.y1) / 2)} ` +
           `POLYGON=[[${f(q.x0)},${f(q.y0)}],[${f(q.x1)},${f(q.y0)}],[${f(q.x1)},${f(q.y1)}],[${f(q.x0)},${f(q.y1)}]]`);
  }
  const temps = (p.bed ? ` BED=${p.bed}` : "") + (p.nozzle ? ` EXTRUDER=${p.nozzle}` : "");
  g.push(`PRINT_START${temps} MATERIAL=${p.material}`);
  g.push("M83 ; relative Extrusion");
  g.push("G90");
  g.push("M106 S255");
  const travel = (x, y) => {
    g.push(`G1 E-${p.retract} F${p.retractSpeed * 60}`);
    g.push(`G1 Z${f(p.layer + 0.4)} F600`);
    g.push(`G1 X${f(x)} Y${f(y)} F${p.travelSpeed * 60}`);
    g.push(`G1 Z${f(p.layer)} F600`);
    g.push(`G1 E${p.retract} F${p.retractSpeed * 60}`);
  };
  for (const q of squares) {
    g.push(`EXCLUDE_OBJECT_START NAME=${q.name}`);
    travel(q.x0, q.y0);
    // Umrandung
    let cx = q.x0, cy = q.y0;
    for (const [x, y] of [[q.x1, q.y0], [q.x1, q.y1], [q.x0, q.y1], [q.x0, q.y0]]) {
      g.push(`G1 X${f(x)} Y${f(y)} E${fe(Math.hypot(x - cx, y - cy))} F${p.speed * 60}`);
      cx = x; cy = y;
    }
    // Füllung: Zickzack in Y-Richtung
    const lines = Math.floor((q.x1 - q.x0 - p.width) / p.width);
    let y = q.y0 + p.width / 2, yEnd = q.y1 - p.width / 2;
    let x = q.x0 + p.width;
    g.push(`G1 X${f(x)} Y${f(y)} F${p.travelSpeed * 60}`);
    for (let i = 0; i < lines; i++) {
      g.push(`G1 X${f(x)} Y${f(yEnd)} E${fe(Math.abs(yEnd - y))} F${p.speed * 60}`);
      [y, yEnd] = [yEnd, y];
      if (i < lines - 1) { x += p.width; g.push(`G1 X${f(x)} Y${f(y)} E${fe(p.width)} F${p.speed * 60}`); }
    }
    g.push(`EXCLUDE_OBJECT_END NAME=${q.name}`);
  }
  g.push(`G1 E-${p.retract} F${p.retractSpeed * 60}`);
  g.push("M107");
  g.push("M82");
  g.push("PRINT_END");
  return g.join("\n") + "\n";
}

const FirstLayer = { firstLayerLayout, generateFirstLayerGcode };
if (typeof module !== "undefined" && module.exports) module.exports = FirstLayer;
if (typeof window !== "undefined") window.FirstLayer = FirstLayer;
