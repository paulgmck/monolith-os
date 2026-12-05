// Tests für die reinen Funktionen in web/shaper_setup.js – node tests/test_shaper_setup.js
"use strict";
const assert = require("assert");
const S = require("../web/shaper_setup.js");

const usb = { conn: "usb", preset: "btt_adxl", serial: "/dev/serial/by-id/usb-Klipper_rp2040_E66138935F154C28-if00", axes: "x,y,z" };
const base = { v: 1, active: true, portable: true, mount: "move", point: [117.5, 117.5, 20], sensors: [usb] };

// Ein USB-Sensor
let cfg = S.buildShaperCfg(base);
assert.ok(cfg.includes("[mcu accel]\nserial: /dev/serial/by-id/usb-Klipper_rp2040_E66138935F154C28-if00"));
assert.ok(cfg.includes("cs_pin: accel:gpio9\nspi_software_sclk_pin: accel:gpio10"));
assert.ok(cfg.includes("spi_software_miso_pin: accel:gpio8"), "BTT ADXL345 V2: MISO an gpio8 (BTT-Wiki)");
assert.ok(cfg.includes("[resonance_tester]\naccel_chip: adxl345\nprobe_points:\n    117.5, 117.5, 20"));
assert.ok(cfg.includes('variable_mount: "move"'));
assert.deepStrictEqual(S.parseShaperMeta(cfg).sensors[0].serial, usb.serial);
assert.strictEqual(S.validateShaper(base), "");

// Deaktiviert: keine Sensor-Abschnitte, Klipper startet ohne Sensor
cfg = S.buildShaperCfg(Object.assign({}, base, { active: false }));
assert.ok(!cfg.includes("[mcu accel]") && !cfg.includes("[resonance_tester]"));
assert.strictEqual(S.parseShaperMeta(cfg).active, false);

// Zwei Sensoren: Pi am Kopf, Fysetc am Bett
const dual = { v: 1, active: true, mount: "dual", point: [100, 100, 20], sensors: [
  { conn: "pi", preset: "pi_adxl", axes: "x,y,z" },
  { conn: "usb", preset: "fysetc_pis", serial: "/dev/serial/by-id/usb-Klipper_rp2040_AAA-if00", axes: "x,-z,y" }] };
cfg = S.buildShaperCfg(dual);
assert.ok(cfg.includes("[mcu rpi]\nserial: /tmp/klipper_host_mcu"));
assert.ok(cfg.includes("[adxl345 kopf]\ncs_pin: rpi:None\naxes_map: x,y,z"));
assert.ok(cfg.includes("[mcu accel_bett]"));
assert.ok(cfg.includes("[adxl345 bett]\ncs_pin: accel_bett:gpio13"));
assert.ok(cfg.includes("accel_chip_x: adxl345 kopf\naccel_chip_y: adxl345 bett"));
assert.strictEqual(S.validateShaper(dual), "");

// Board mit Hardware-SPI, ohne Präfix für das Haupt-MCU; LIS2DW
cfg = S.buildShaperCfg({ v: 1, active: true, mount: "head", point: [175, 175, 20], sensors: [
  { conn: "board", preset: "board_lis", mcu: "EBBCan", cs: "PB12", bus: "spi2", axes: "z,-y,x" }] });
assert.ok(cfg.includes("[lis2dw]\ncs_pin: EBBCan:PB12\nspi_bus: spi2\naxes_map: z,-y,x"));
cfg = S.buildShaperCfg({ v: 1, active: true, mount: "head", point: [1, 2, 3], sensors: [
  { conn: "board", preset: "board_adxl", mcu: "mcu", cs: "PD0", sclk: "PD2", mosi: "PD3", miso: "PD4" }] });
assert.ok(cfg.includes("cs_pin: PD0\nspi_software_sclk_pin: PD2"));
// MPU am Pi über I²C
cfg = S.buildShaperCfg({ v: 1, active: true, mount: "head", point: [1, 2, 3], sensors: [{ conn: "pi", preset: "pi_mpu" }] });
assert.ok(cfg.includes("[mpu9250]\ni2c_mcu: rpi\ni2c_bus: i2c.1"));
// Taster mit Sensor
cfg = S.buildShaperCfg({ v: 1, active: true, mount: "head", point: [1, 2, 3], sensors: [{ conn: "probe", preset: "beacon", name: "beacon" }] });
assert.ok(cfg.includes("accel_chip: beacon") && !cfg.includes("[mcu"));

// Prüfungen
assert.ok(S.validateShaper(Object.assign({}, base, { sensors: [Object.assign({}, usb, { serial: "/dev/ttyUSB0; rm" })] })).includes("USB"));
assert.ok(S.validateShaper(Object.assign({}, base, { sensors: [Object.assign({}, usb, { axes: "x,x,z" })] })).includes("nur einmal"));
assert.ok(S.validateShaper({ v: 1, mount: "head", point: [1, 2, 3], sensors: [{ conn: "board", preset: "board_adxl", mcu: "mcu", cs: "PA4", bus: "spi1", sclk: "PA5" }] }).includes("nicht beides"));
assert.ok(S.validateShaper({ v: 1, mount: "dual", point: [1, 2, 3], sensors: [{ conn: "pi", preset: "pi_adxl" }, { conn: "pi", preset: "pi_lis" }] }).includes("Zwei Sensoren am Pi"));

// printer.cfg aufräumen
const printer = `[include monolith_macros.cfg]
[include input_shaper/shaper_usb.cfg]

[mcu adxl]
serial: /dev/serial/by-id/usb-Klipper_rp2040_OLD-if00

[mcu rpi]
serial: /tmp/klipper_host_mcu

[adxl345]
cs_pin: adxl:gpio9
spi_software_sclk_pin: adxl:gpio10
axes_map: x,y,z

[resonance_tester]
accel_chip: adxl345
probe_points:
    117.5, 117.5, 20

[temperature_sensor pi]
sensor_type: temperature_host
sensor_mcu: rpi

#*# <---------------------- SAVE_CONFIG ---------------------->
#*# [input_shaper]
#*# shaper_type_x = mzv
`;
const r = S.commentOutConflicts(printer);
assert.deepStrictEqual(r.removed, ["[include input_shaper/shaper_usb.cfg]", "[adxl345]", "[resonance_tester]", "[mcu adxl]"]);
assert.ok(r.text.includes("# [adxl345]\n# cs_pin: adxl:gpio9"));
assert.ok(r.text.includes("#     117.5, 117.5, 20"));
assert.ok(r.text.includes("\n[mcu rpi]\nserial: /tmp/klipper_host_mcu"), "rpi wird woanders noch gebraucht");
assert.ok(r.text.includes("\n[temperature_sensor pi]\nsensor_type: temperature_host"));
assert.ok(r.text.includes("#*# [input_shaper]\n#*# shaper_type_x = mzv"));
assert.strictEqual(S.commentOutConflicts(r.text).removed.length, 0, "zweimal ändert nichts");

// Pi-Sensor: [mcu rpi] bleibt, auch wenn nur der Sensor es mit Präfix nutzt; USB-MCU, das noch
// von einem Temperaturfühler genutzt wird, bleibt ebenfalls
const p2 = `[mcu rpi]
serial: /tmp/klipper_host_mcu

[mcu adxl]
serial: /dev/serial/by-id/usb-Klipper_rp2040_X-if00

[adxl345]
cs_pin: rpi:None

[adxl345 bett]
cs_pin: adxl:gpio9

[temperature_sensor sensorplatine]
sensor_type: temperature_mcu
sensor_mcu: adxl
`;
const r2 = S.commentOutConflicts(p2);
assert.deepStrictEqual(r2.removed, ["[adxl345]", "[adxl345 bett]"]);
assert.ok(r2.text.startsWith("[mcu rpi]\nserial: /tmp/klipper_host_mcu"));
assert.ok(r2.text.includes("\n[mcu adxl]\nserial:"));

// USB-Geräte
const devs = S.usbCandidates([
  { device_path: "/dev/ttyACM0", path_by_id: "/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0" },
  { device_path: "/dev/ttyACM1", path_by_id: "/dev/serial/by-id/usb-Klipper_rp2040_E661-if00" },
  { device_path: "/dev/ttyAMA0", path_by_id: null },
], ["/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"]);
assert.strictEqual(devs.length, 1);
assert.ok(devs[0].klipper && devs[0].rp2040);
assert.strictEqual(S.defaultMount("corexy"), "head");
assert.strictEqual(S.defaultMount("cartesian"), "move");
console.log("SHAPER-SETUP OK");
