/* G-Code in Schichten zerlegen – läuft als Web Worker, damit das Handy flüssig bleibt.
 * Ergebnis je Schicht: Z, Byte-Bereich in der Datei und die Druckbahnen (x0,y0,x1,y1)
 * mit Byte-Position, damit die App anhand von virtual_sdcard.file_position zeigen
 * kann, was schon gedruckt ist. Unter Node testbar (tests/test_gcode_layers.js). */
"use strict";

const MAX_SEGMENTS = 2000000;          // ~40 MB Speicher; was darüber liegt, wird nicht mehr gezeichnet

class GcodeLayers {
  constructor() {
    this.layers = [];
    this.cur = null;
    this.x = 0; this.y = 0; this.z = 0; this.e = 0;
    this.absXYZ = true; this.absE = true;
    this.offset = 0;                   // Byte-Position des nächsten Zeilenanfangs
    this.rest = "";
    this.restBytes = 0;
    this.bounds = [Infinity, Infinity, -Infinity, -Infinity];
    this.segments = 0;
    this.lastZ = -1;
  }

  /** Text-Stück einlesen (Zeilen dürfen über Stück-Grenzen gehen) */
  feed(text) {
    const parts = (this.rest + text).split("\n");
    this.rest = parts.pop();
    for (const line of parts) {
      this.line(line, this.offset);
      this.offset += byteLen(line) + 1;
    }
  }

  finish() {
    if (this.rest) { this.line(this.rest, this.offset); this.offset += byteLen(this.rest); this.rest = ""; }
    this.closeLayer();
    if (this.layers.length) this.layers[this.layers.length - 1].end = this.offset;
    return { layers: this.layers, bounds: this.bounds, bytes: this.offset, segments: this.segments };
  }

  closeLayer() {
    const c = this.cur;
    if (!c) return;
    c.segs = Float32Array.from(c.s);
    c.offs = Uint32Array.from(c.o);
    delete c.s; delete c.o;
    if (c.segs.length) this.layers.push(c);
    this.cur = null;
  }

  addSegment(x0, y0, x1, y1, z, off) {
    if (!this.cur || z > this.cur.z + 0.039) {   // Spiralvase: nicht jede Bahn eine Schicht
      this.closeLayer();
      if (this.layers.length) this.layers[this.layers.length - 1].end = off;
      this.cur = { z, start: off, end: off, s: [], o: [] };
    }
    const c = this.cur;
    c.s.push(x0, y0, x1, y1);
    c.o.push(off);
    c.end = off;
    this.segments++;
    const b = this.bounds;
    if (x1 < b[0]) b[0] = x1; if (y1 < b[1]) b[1] = y1; if (x1 > b[2]) b[2] = x1; if (y1 > b[3]) b[3] = y1;
    if (x0 < b[0]) b[0] = x0; if (y0 < b[1]) b[1] = y0; if (x0 > b[2]) b[2] = x0; if (y0 > b[3]) b[3] = y0;
  }

  line(raw, off) {
    let s = raw;
    const sc = s.indexOf(";");
    if (sc >= 0) s = s.slice(0, sc);
    s = s.trim();
    if (!s) return;
    const c0 = s.charCodeAt(0) | 32;   // Kleinbuchstabe
    if (c0 !== 103 && c0 !== 109) return;   // nur G/M
    const words = s.toUpperCase().split(/\s+/);
    const cmd = words[0];
    if (cmd === "G90") { this.absXYZ = true; this.absE = true; return; }
    if (cmd === "G91") { this.absXYZ = false; this.absE = false; return; }
    if (cmd === "M82") { this.absE = true; return; }
    if (cmd === "M83") { this.absE = false; return; }
    if (cmd === "G92") {
      for (const w of words.slice(1)) {
        const v = parseFloat(w.slice(1));
        if (Number.isNaN(v)) continue;
        if (w[0] === "E") this.e = v; else if (w[0] === "X") this.x = v; else if (w[0] === "Y") this.y = v; else if (w[0] === "Z") this.z = v;
      }
      return;
    }
    const lin = cmd === "G1" || cmd === "G0" || cmd === "G01" || cmd === "G00";
    const arc = cmd === "G2" || cmd === "G3" || cmd === "G02" || cmd === "G03";
    if (!lin && !arc) return;
    let nx = this.x, ny = this.y, nz = this.z, de = 0, i = 0, j = 0, hasE = false;
    for (const w of words.slice(1)) {
      const v = parseFloat(w.slice(1));
      if (Number.isNaN(v)) continue;
      switch (w[0]) {
        case "X": nx = this.absXYZ ? v : this.x + v; break;
        case "Y": ny = this.absXYZ ? v : this.y + v; break;
        case "Z": nz = this.absXYZ ? v : this.z + v; break;
        case "E": hasE = true; de = this.absE ? v - this.e : v; this.e = this.absE ? v : this.e + v; break;
        case "I": i = v; break;
        case "J": j = v; break;
        default: break;
      }
    }
    const extruding = hasE && de > 0.00001 && (nx !== this.x || ny !== this.y);
    if (extruding && this.segments < MAX_SEGMENTS) {
      if (arc) {
        const pts = arcPoints(this.x, this.y, nx, ny, i, j, cmd === "G3" || cmd === "G03");
        let px = this.x, py = this.y;
        for (let k = 0; k < pts.length; k += 2) { this.addSegment(px, py, pts[k], pts[k + 1], nz, off); px = pts[k]; py = pts[k + 1]; }
      } else this.addSegment(this.x, this.y, nx, ny, nz, off);
    }
    this.x = nx; this.y = ny; this.z = nz;
  }
}

/** Kreisbogen in kurze Stücke zerlegen (I/J relativ zum Start) */
function arcPoints(x0, y0, x1, y1, i, j, ccw) {
  const cx = x0 + i, cy = y0 + j;
  const r = Math.hypot(i, j);
  let a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
  let sweep = a1 - a0;
  if (ccw && sweep <= 0) sweep += 2 * Math.PI;
  if (!ccw && sweep >= 0) sweep -= 2 * Math.PI;
  const n = Math.max(1, Math.min(64, Math.ceil(Math.abs(sweep) * r / 1.0)));
  const out = [];
  for (let k = 1; k <= n; k++) {
    const a = a0 + (sweep * k) / n;
    out.push(k === n ? x1 : cx + r * Math.cos(a), k === n ? y1 : cy + r * Math.sin(a));
  }
  return out;
}

function byteLen(str) {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(str) ? new TextEncoder().encode(str).length : str.length;
}

if (typeof module !== "undefined") module.exports = { GcodeLayers, arcPoints, byteLen };

// --------------------------------------------------------------- Worker
if (typeof self !== "undefined" && typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  let parser = null, decoder = null, job = 0, lastReport = 0;
  self.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "start") { parser = new GcodeLayers(); decoder = new TextDecoder("utf-8"); job = m.job; lastReport = 0; return; }
    if (!parser || m.job !== job) return;
    if (m.type === "chunk") {
      parser.feed(decoder.decode(m.data, { stream: true }));
      if (parser.offset - lastReport > 2e6) { lastReport = parser.offset; self.postMessage({ type: "progress", job, bytes: parser.offset }); }
    } else if (m.type === "end") {
      parser.feed(decoder.decode());
      const res = parser.finish();
      const transfer = [];
      res.layers.forEach((l) => transfer.push(l.segs.buffer, l.offs.buffer));
      self.postMessage({ type: "done", job, result: res }, transfer);
      parser = null;
    }
  };
}
