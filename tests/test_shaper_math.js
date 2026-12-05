// Tests für web/shaper_math.js – Werte mit Klippers shaper_defs.py/_estimate_shaper nachgerechnet
"use strict";
const assert = require("assert");
const M = require("../web/shaper_math.js");

const f = [10, 30, 40, 50, 60, 70];
const ref = {
  zv: [0.94594, 0.67086, 0.4716, 0.25027, 0.06394, 0.20709],
  mzv: [0.92602, 0.58844, 0.37654, 0.1759, 0.0361, 0.09662],
  ei: [0.89042, 0.41987, 0.17889, 0.02535, 0.05583, 0.02812],
  "2hump_ei": [0.82695, 0.20135, 0.0208, 0.05553, 0.01574, 0.05259],
  "3hump_ei": [0.74894, 0.03667, 0.05179, 0.01631, 0.05868, 0.02051],
};
for (const [name, want] of Object.entries(ref)) {
  const got = M.shaperResponse(name, 60.8, f);
  got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-4, `${name} @ ${f[i]} Hz: ${v} statt ${want[i]}`));
}
assert.strictEqual(M.shaperResponse("unbekannt", 50, f), null);
assert.ok(M.shaperResponse("MZV", 40, [40])[0] < 0.05, "Großschreibung egal, an der eigenen Frequenz fast 0");
console.log("SHAPER-MATH OK");
