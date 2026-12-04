// node tests/test_maintenance.js
"use strict";
const assert = require("assert");
const { maintStatus, maintLeftText } = require("../web/maintenance.js");
const now = 1_800_000_000;
let it = { every: 100, unit: "h", last_h: 50 };
let st = maintStatus(it, 120, now);
assert.strictEqual(st.state, "ok"); assert.strictEqual(maintLeftText(it, st), "in 30 Druckstunden");
st = maintStatus(it, 145, now); assert.strictEqual(st.state, "soon");
st = maintStatus(it, 163, now); assert.strictEqual(st.state, "due"); assert.strictEqual(maintLeftText(it, st), "seit 13 Druckstunden fällig");
// Verlauf zurückgesetzt: Stunden kleiner als beim letzten Mal -> ab 0 zählen
st = maintStatus(it, 10, now); assert.strictEqual(st.state, "ok"); assert.strictEqual(Math.round(st.used), 10);
it = { every: 14, unit: "d", last_t: now - 15 * 86400 };
st = maintStatus(it, 0, now); assert.strictEqual(st.state, "due"); assert.strictEqual(maintLeftText(it, st), "seit 1 Tag fällig");
it = { every: 14, unit: "d", last_t: now - 4 * 86400 };
assert.strictEqual(maintLeftText(it, maintStatus(it, 0, now)), "in 10 Tagen");
console.log("WARTUNG OK");
