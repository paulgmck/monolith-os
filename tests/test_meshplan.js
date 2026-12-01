// Prüft die Netz-Vorschau gegen Klippers Formel (bed_mesh.set_adaptive_mesh).
global.window = {};
const assert = require("assert");
const { adaptivePlan, parseObjects, gridPoints } = require("../web/meshmap.js");

const g = { meshMin: [30, 30], meshMax: [189, 189], count: [5, 5] };
// Ein kleines Objekt in der Mitte -> Mindestanzahl 3x3
let p = adaptivePlan({ ...g, objects: [{ polygon: [[100, 100], [120, 100], [120, 120], [100, 120]] }], margin: 5 });
assert.deepStrictEqual(p.region, { min: [95, 95], max: [125, 125] });
assert.deepStrictEqual(p.counts, [3, 3]);
// Rand wird auf den Netzbereich begrenzt
p = adaptivePlan({ ...g, objects: [{ polygon: [[10, 10], [200, 10], [200, 200], [10, 200]] }], margin: 5 });
assert.deepStrictEqual(p.region, { min: [30, 30], max: [189, 189] });
assert.deepStrictEqual(p.counts, [5, 5]);
// Langes, schmales Objekt bei 9x3-Netz: Sonderfall min 4
p = adaptivePlan({ meshMin: [0, 0], meshMax: [200, 200], count: [9, 9], objects: [{ polygon: [[0, 90], [200, 90], [200, 100], [0, 100]] }], margin: 0 });
assert.deepStrictEqual(p.counts, [9, 4]);
// Ohne Objekte: ganzes Netz
p = adaptivePlan({ ...g, objects: [], margin: 5 });
assert.strictEqual(p.adaptive, false);
assert.deepStrictEqual(p.counts, [5, 5]);
assert.strictEqual(gridPoints([0, 0], [10, 20], [3, 3]).length, 9);
assert.deepStrictEqual(gridPoints([0, 0], [10, 20], [3, 3])[8], [10, 20]);

const objs = parseObjects([
  "; Kommentar",
  'EXCLUDE_OBJECT_DEFINE NAME=cube_id_0_copy_0 CENTER=110,110 POLYGON=[[100,100],[120,100],[120,120],[100,120]]',
  'EXCLUDE_OBJECT_DEFINE NAME="Teil mit Leerzeichen" CENTER=50,50 POLYGON=[[40.5,40],[60,40],[60,60]]',
  "EXCLUDE_OBJECT_DEFINE NAME=ohne_polygon CENTER=1,1",
  "G1 X0",
].join("\n"));
assert.strictEqual(objs.length, 3);
assert.strictEqual(objs[1].name, "Teil mit Leerzeichen");
assert.deepStrictEqual(objs[1].polygon[0], [40.5, 40]);
assert.deepStrictEqual(objs[2].polygon, []);
console.log("MESHPLAN OK");
