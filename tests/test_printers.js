// Tests für web/printers.js (reine Hilfsfunktionen)
"use strict";
const assert = require("assert");
const { pfNormalizeHost, pfSummarize } = require("../web/printers.js");

assert.strictEqual(pfNormalizeHost(" http://keller.local/ "), "keller.local");
assert.strictEqual(pfNormalizeHost("keller.local:7125"), "keller.local:7125");
assert.strictEqual(pfNormalizeHost("keller.local/p2"), "keller.local/p2");
assert.strictEqual(pfNormalizeHost("192.168.1.20"), "192.168.1.20");
assert.strictEqual(pfNormalizeHost("keller local"), null);
assert.strictEqual(pfNormalizeHost("keller.local/p2/x"), null);
assert.strictEqual(pfNormalizeHost(""), null);

let s = pfSummarize({ webhooks: { state: "ready" }, print_stats: { state: "printing", filename: "a.gcode" }, virtual_sdcard: { progress: 0.426 } });
assert.strictEqual(s.text, "Druckt 43 %"); assert.strictEqual(s.cls, "warn"); assert.strictEqual(s.file, "a.gcode");
s = pfSummarize({ webhooks: { state: "shutdown" }, print_stats: { state: "printing" } });
assert.strictEqual(s.cls, "err");
s = pfSummarize({ webhooks: { state: "ready" }, print_stats: { state: "standby", filename: "alt.gcode" } });
assert.strictEqual(s.text, "Bereit"); assert.strictEqual(s.file, "");
s = pfSummarize({ webhooks: { state: "ready" }, print_stats: { state: "complete", filename: "x.gcode" }, extruder: { temperature: 30 } });
assert.strictEqual(s.text, "Fertig"); assert.strictEqual(s.ext, 30);
console.log("PRINTERS OK");
