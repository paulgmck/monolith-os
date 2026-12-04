// node tests/test_stats.js
"use strict";
const assert = require("assert");
const { aggregateJobs, jobGrams, COST_DEFAULTS } = require("../web/stats.js");
const now = new Date(2026, 11, 4, 12).getTime() / 1000;
const day = 86400;
const jobs = [
  { status: "completed", start_time: now - 2 * day, print_duration: 7200, filament_used: 10000, metadata: { filament_type: "PLA;PLA", filament_weight_total: 30, filament_total: 10000 } },
  { status: "cancelled", start_time: now - 3 * day, print_duration: 1800, filament_used: 2000, metadata: { filament_type: "PETG", filament_weight_total: 40, filament_total: 8000 } },
  { status: "error", start_time: now - 40 * day, print_duration: 600, filament_used: 1000 },
  { status: "completed", start_time: now - 400 * day, print_duration: 99999, filament_used: 99999 },   // älter als 12 Monate
  { status: "in_progress", start_time: now - 100, print_duration: 50, filament_used: 10 },
];
assert.strictEqual(jobGrams(jobs[1]), 10);                       // 40 g * 2000/8000
assert.ok(Math.abs(jobGrams(jobs[2]) - 2.98) < 0.05);            // aus der Länge geschätzt
const a = aggregateJobs(jobs, COST_DEFAULTS, now);
assert.strictEqual(a.months.length, 12);
assert.strictEqual(a.months[11].label, "Dez");
assert.ok(Math.abs(a.months[11].hours - 2.5) < 1e-9);
assert.strictEqual(a.months[9].jobs, 1);             // 25. Oktober
assert.deepStrictEqual(a.materials.map((m) => m.name), ["PLA", "PETG", "Unbekannt"]);
assert.deepStrictEqual(a.outcome, { completed: 1, cancelled: 1, error: 1 });
// Kosten: (30+10+2,98) g * 20 €/kg + (2+0,5+0,1667) h * 120 W * 0,35 €/kWh
const expF = (30 + 10 + jobGrams(jobs[2])) / 1000 * 20, expP = (7200 + 1800 + 600) / 3600 * 0.12 * 0.35;
assert.ok(Math.abs(a.cost.filament - expF) < 1e-9 && Math.abs(a.cost.power - expP) < 1e-9);
assert.strictEqual(a.cost.jobs, 3);
console.log("STATISTIK OK");
