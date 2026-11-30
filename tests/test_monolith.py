"""Unit-Tests für klippy_extras/monolith.py mit nachgebauten Klipper-Objekten.
Ausführen:  python3 tests/test_monolith.py"""
import os
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "klippy_extras"))
import monolith  # noqa: E402


class FakeHeater:
    def __init__(self, temp, target=0.0):
        self.temp, self.target = temp, target

    def get_temp(self, eventtime):
        return self.temp, self.target


class FakeHeaters:
    def __init__(self, heaters):
        self.heaters = heaters

    def get_all_heaters(self):
        return list(self.heaters)

    def lookup_heater(self, name):
        return self.heaters[name]


class FakeMcu:
    def get_status(self, eventtime):
        return {"mcu_version": "v0.13.0-test"}


class FakeProbe:
    def __init__(self, z):
        self.z = z

    def get_offsets(self):
        return (-45.0, -10.0, self.z)


class FakeGcode:
    def __init__(self):
        self.commands = {}

    def register_command(self, name, func, desc=None):
        self.commands[name] = func


class FakeReactor:
    def monotonic(self):
        return 1.0


class FakePrinter:
    def __init__(self, objects):
        self.objects = objects
        self.events = {}

    def lookup_object(self, name, default=None):
        return self.objects.get(name, default)

    def lookup_objects(self, module=None):
        return [(n, o) for n, o in self.objects.items()
                if n == module or n.startswith(module + " ")]

    def register_event_handler(self, event, cb):
        self.events[event] = cb

    def get_reactor(self):
        return FakeReactor()


class FakeConfig:
    def __init__(self, printer, values, sections=None):
        self.printer, self.values = printer, values
        self.sections = sections or {}

    def has_section(self, name):
        return name in self.sections

    def getsection(self, name):
        return FakeConfig(self.printer, self.sections[name])

    def get_printer(self):
        return self.printer

    def get(self, key, default=None, note_valid=True):
        return self.values.get(key, default)

    def getfloat(self, key, default=None, above=None):
        return float(self.values.get(key, default))


class FakeGcmd:
    def __init__(self):
        self.output = []

    def respond_info(self, msg):
        self.output.append(msg)


def build(heaters, values=None, with_mcu=True, sections=None):
    gcode = FakeGcode()
    objs = {"gcode": gcode, "heaters": FakeHeaters(heaters)}
    if with_mcu:
        objs["mcu"] = FakeMcu()
    printer = FakePrinter(objs)
    mod = monolith.load_config(FakeConfig(printer, values or {"serial": "SN-1"}, sections))
    return mod, gcode


class MonolithTest(unittest.TestCase):
    def test_commands_registered(self):
        _, gcode = build({})
        self.assertIn("MONOLITH_INFO", gcode.commands)
        self.assertIn("MONOLITH_SELFTEST", gcode.commands)

    def test_selftest_pass(self):
        mod, gcode = build({"extruder": FakeHeater(22), "heater_bed": FakeHeater(21)})
        gcmd = FakeGcmd()
        gcode.commands["MONOLITH_SELFTEST"](gcmd)
        self.assertEqual(mod.get_status(0)["selftest_state"], "passed")
        self.assertIn("BESTANDEN", gcmd.output[0])

    def test_selftest_detects_unplugged_thermistor(self):
        mod, _ = build({"extruder": FakeHeater(-14.0), "heater_bed": FakeHeater(21)})
        ok, msgs = mod.run_selftest(0)
        self.assertFalse(ok)
        self.assertTrue(any("extruder" in m and "FEHLER" in m for m in msgs))

    def test_heating_heater_skipped(self):
        mod, _ = build({"extruder": FakeHeater(180, 210)})
        ok, _ = mod.run_selftest(0)
        self.assertTrue(ok)

    def test_missing_mcu_fails(self):
        mod, _ = build({"extruder": FakeHeater(22)}, with_mcu=False)
        self.assertFalse(mod.run_selftest(0)[0])

    def test_serial_from_file(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("MONO1-000042\n")
        try:
            mod, _ = build({}, {"serial_file": f.name})
            self.assertEqual(mod.get_status(0)["serial"], "MONO1-000042")
        finally:
            os.unlink(f.name)

    def test_all_mcus_checked(self):
        mod, _ = build({"extruder": FakeHeater(22)})
        mod.printer.objects["mcu eddy"] = FakeMcu()
        ok, msgs = mod.run_selftest(0)
        self.assertTrue(ok)
        self.assertTrue(any(m.startswith("MCU EDDY") for m in msgs))

    def test_accel_detection(self):
        mod, _ = build({})
        self.assertEqual(mod.get_status(0)["accel_mode"], "none")
        mod, _ = build({}, sections={"resonance_tester": {"accel_chip": "adxl345"}})
        self.assertEqual(mod.get_status(0)["accel_mode"], "single")
        mod, _ = build({}, sections={"resonance_tester": {
            "accel_chip_x": "adxl345 hotend", "accel_chip_y": "adxl345 bed"}})
        st = mod.get_status(0)
        self.assertEqual(st["accel_mode"], "dual")
        self.assertEqual(st["accel_chips"], ["adxl345 hotend", "adxl345 bed"])

    def test_shaper_export(self):
        out = tempfile.mkdtemp()
        mod, gcode = build({}, {"serial": "SN-1", "export_dir": out})
        src = "/tmp/calibration_data_x_unittest.csv"
        with open(src, "w") as f:
            f.write("freq,psd_x,psd_y,psd_z,psd_xyz\n5.0,1e-3,1e-3,1e-3,3e-3\n")
        try:
            gcmd = FakeGcmd()
            gcode.commands["MONOLITH_SHAPER_EXPORT"](types.SimpleNamespace(
                get=lambda k, d=None: "unittest", respond_info=gcmd.respond_info,
                error=Exception))
            self.assertTrue(os.path.exists(os.path.join(out, "monolith_shaper_x.csv")))
            self.assertEqual(mod.get_status(0)["shaper_exports"], {"x": "monolith_shaper_x.csv"})
        finally:
            os.unlink(src)

    def test_probe_offset_check(self):
        mod, _ = build({"extruder": FakeHeater(22)})
        mod.printer.objects["probe"] = FakeProbe(0.0)
        ok, msgs = mod.run_selftest(0)
        self.assertFalse(ok)
        self.assertTrue(any("nicht kalibriert" in m for m in msgs))
        mod.printer.objects["probe"] = FakeProbe(2.1)
        ok, msgs = mod.run_selftest(0)
        self.assertTrue(ok)

    def test_set_info_persists(self):
        d = tempfile.mkdtemp()
        dev = os.path.join(d, "dev.json")
        mod, _ = build({}, {"serial": "SN-1", "device_file": dev})
        mod.set_info("Ender 3 V2 Neo (Test)", "MONO1-000099")
        self.assertEqual(mod.get_status(0)["serial"], "MONO1-000099")
        again, _ = build({}, {"serial": "SN-1", "device_file": dev})
        self.assertEqual(again.get_status(0)["model"], "Ender 3 V2 Neo (Test)")
        with self.assertRaises(ValueError):
            mod.set_info('böse"; G28', None)

    def test_info_output(self):
        _, gcode = build({})
        gcmd = FakeGcmd()
        gcode.commands["MONOLITH_INFO"](gcmd)
        self.assertIn("SN-1", gcmd.output[0])
        self.assertIn("220 x 220", gcmd.output[0])


if __name__ == "__main__":
    unittest.main()
