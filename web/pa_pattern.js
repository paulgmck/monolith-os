/* Pressure-Advance-Testmuster ("Linien-Methode").
 * Erzeugt G-Code für den MonolithONE: mehrere Linien mit Wechsel
 * langsam -> schnell -> langsam, jede mit einem anderen PA-Wert.
 * Die Linie mit den gleichmäßigsten Übergängen ist der richtige Wert.
 * Läuft im Browser (window.PaPattern) und in Node (module.exports) für Tests. */
"use strict";

const PA_PRESETS = {
  PLA: { label: "PLA", nozzle: 210, bed: 60 },
  PETG: { label: "PETG", nozzle: 240, bed: 80 },
  ABS: { label: "ABS", nozzle: 250, bed: 100 },
  TPU: { label: "TPU", nozzle: 225, bed: 50 },
};
const PA_DRIVES = {
  bowden: { label: "Bowden (z. B. Ender 3 V2 Neo)", start: 0, step: 0.05, count: 21 },
  direct: { label: "Direktantrieb", start: 0, step: 0.005, count: 21 },
};

function paPatternLayout(opts) {
  const o = Object.assign({
    x0: 60, y0: 40, spacing: 4.5,
    slow: 20, fast: 40,                 // Längen in mm
    count: 21,
  }, opts);
  const lines = [];
  for (let i = 0; i < o.count; i++) {
    lines.push({ index: i, y: +(o.y0 + i * o.spacing).toFixed(3) });
  }
  const xEnd = o.x0 + 2 * o.slow + o.fast;
  return { ...o, lines, xEnd, yEnd: lines[lines.length - 1].y,
           box: [o.x0 - 12, o.y0 - 4, xEnd + 4, lines[lines.length - 1].y + 4] };
}

function paValue(drive, i) {
  const d = PA_DRIVES[drive] || PA_DRIVES.bowden;
  return +(d.start + d.step * i).toFixed(4);
}

function generatePaGcode(params) {
  const p = Object.assign({
    material: "PLA", drive: "bowden",
    nozzle: null, bed: null,
    layer: 0.25, width: 0.5, filament: 1.75,
    slowSpeed: 20, fastSpeed: 100,        // mm/s
    retract: 2, retractSpeed: 40, travelSpeed: 150,
  }, params);
  const preset = PA_PRESETS[p.material] || PA_PRESETS.PLA;
  const drive = PA_DRIVES[p.drive] || PA_DRIVES.bowden;
  const nozzle = p.nozzle || preset.nozzle, bed = p.bed || preset.bed;
  const L = paPatternLayout({ count: drive.count });
  const ePerMm = (p.layer * p.width) / (Math.PI * (p.filament / 2) ** 2);
  const f = (v) => v.toFixed(3);
  const fe = (len) => (len * ePerMm).toFixed(5);
  const [bx0, by0, bx1, by1] = L.box;
  const g = [];

  g.push("; MonolithONE Pressure-Advance-Testmuster");
  g.push(`; Material: ${p.material}  Antrieb: ${p.drive}  Düse: ${nozzle}  Bett: ${bed}`);
  g.push(`; Linien: ${drive.count}  PA-Start: ${drive.start}  Schritt: ${drive.step}`);
  g.push("; Linie 0 = vorderste Linie. Jede 5. Linie hat links eine Markierung.");
  g.push(`EXCLUDE_OBJECT_DEFINE NAME=pa_muster CENTER=${f((bx0 + bx1) / 2)},${f((by0 + by1) / 2)} ` +
         `POLYGON=[[${bx0},${by0}],[${bx1},${by0}],[${bx1},${by1}],[${bx0},${by1}]]`);
  g.push(`PRINT_START BED=${bed} EXTRUDER=${nozzle} MATERIAL=${p.material}`);
  g.push("M83 ; relative Extrusion");
  g.push("G90");
  g.push("M106 S255 ; Bauteillüfter");
  g.push("EXCLUDE_OBJECT_START NAME=pa_muster");

  const travel = (x, y) => {
    g.push(`G1 E-${p.retract} F${p.retractSpeed * 60}`);
    g.push(`G1 Z${f(p.layer + 0.4)} F600`);
    g.push(`G1 X${f(x)} Y${f(y)} F${p.travelSpeed * 60}`);
    g.push(`G1 Z${f(p.layer)} F600`);
    g.push(`G1 E${p.retract} F${p.retractSpeed * 60}`);
  };

  // Umrandung zum Vorfördern und als Haftung
  g.push("SET_PRESSURE_ADVANCE ADVANCE=0");
  travel(bx0, by0);
  let cx = bx0, cy = by0;
  for (const [x, y] of [[bx1, by0], [bx1, by1], [bx0, by1], [bx0, by0]]) {
    g.push(`G1 X${f(x)} Y${f(y)} E${fe(Math.hypot(x - cx, y - cy))} F${p.slowSpeed * 60}`);
    cx = x; cy = y;
  }

  for (const line of L.lines) {
    const pa = paValue(p.drive, line.index);
    g.push(`; Linie ${line.index}: PA ${pa}`);
    g.push(`SET_PRESSURE_ADVANCE ADVANCE=${pa}`);
    if (line.index % 5 === 0) {           // Zählmarkierung links
      travel(L.x0 - 9, line.y);
      g.push(`G1 X${f(L.x0 - 4)} Y${f(line.y)} E${fe(5)} F${p.slowSpeed * 60}`);
    }
    travel(L.x0, line.y);
    let x = L.x0;
    for (const [len, speed] of [[L.slow, p.slowSpeed], [L.fast, p.fastSpeed], [L.slow, p.slowSpeed]]) {
      x += len;
      g.push(`G1 X${f(x)} Y${f(line.y)} E${fe(len)} F${speed * 60}`);
    }
  }

  g.push("EXCLUDE_OBJECT_END NAME=pa_muster");
  g.push(`G1 E-${p.retract} F${p.retractSpeed * 60}`);
  g.push("M107");
  g.push("M82");
  g.push("PRINT_END");
  return g.join("\n") + "\n";
}

const PaPattern = { PA_PRESETS, PA_DRIVES, paPatternLayout, paValue, generatePaGcode };
if (typeof module !== "undefined" && module.exports) module.exports = PaPattern;
if (typeof window !== "undefined") window.PaPattern = PaPattern;
