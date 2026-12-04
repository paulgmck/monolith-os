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

    def run_script_from_command(self, script):
        self.scripts = getattr(self, "scripts", []) + [script]


class SimToolhead:
    """Simuliert Trapezfahrten; der Sensor sieht die Beschleunigung."""
    def __init__(self, homed="xyz"):
        self.pos = [117.5, 117.5, 20.0, 0.0]
        self.t = 5.0
        self.accel, self.vel = 3000.0, 300.0
        self.segments = []            # (t0, Achse, Vorzeichen, Spitzenbeschl., t_acc, t_total)
        self.homed = homed

    def get_status(self, eventtime):
        return {"homed_axes": self.homed, "max_velocity": self.vel, "max_accel": self.accel}

    def get_kinematics(self):
        return types.SimpleNamespace(get_status=lambda e: {"axis_minimum": [0, 0, 0], "axis_maximum": [235, 235, 250]})

    def wait_moves(self):
        pass

    def dwell(self, d):
        self.t += d

    def get_last_move_time(self):
        return self.t

    def get_position(self):
        return list(self.pos)

    def move(self, target, speed):
        i = next(k for k in range(3) if abs(target[k] - self.pos[k]) > 1e-9)
        d = target[i] - self.pos[i]
        a = self.accel
        t_acc = speed / a
        if a * t_acc ** 2 > abs(d):
            t_acc = (abs(d) / a) ** 0.5
            total = 2 * t_acc
        else:
            total = abs(d) / speed + t_acc
        self.segments.append((self.t, i, 1 if d > 0 else -1, a, t_acc, total))
        self.t += total
        self.pos = list(target)

    def accel_at(self, t):
        out = [0.0, 0.0, 0.0]
        for t0, i, sign, a, t_acc, total in self.segments:
            if t0 <= t < t0 + t_acc:
                out[i] += sign * a
            elif t0 + total - t_acc <= t < t0 + total:
                out[i] -= sign * a
        return out


class SimChip:
    """Sensor mit eingestelltem axes_map, gedreht eingebaut: raw = R * Druckerbeschleunigung."""
    def __init__(self, toolhead, mount, axes_map=((0, 1.0), (1, 1.0), (2, 1.0))):
        self.toolhead, self.mount, self.axes_map = toolhead, mount, list(axes_map)

    def start_internal_client(self):
        th, chip = self.toolhead, self
        start = th.t

        class Client:
            def finish_measurements(self):
                self.end = th.t

            def has_valid_samples(self):
                return True

            def get_samples(self):
                out, t = [], start
                while t < self.end:
                    p = th.accel_at(t)
                    p[2] += 9810.0                     # Schwerkraft zeigt beim Messen "nach oben"
                    raw = [0.0, 0.0, 0.0]
                    for printer_axis, (raw_axis, sign) in enumerate(chip.mount):
                        raw[raw_axis] += sign * p[printer_axis]
                    mapped = [raw[pos] * sc for pos, sc in chip.axes_map]
                    out.append((t, mapped[0], mapped[1], mapped[2]))
                    t += 1 / 3200.0
                return out
        return Client()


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
    def __init__(self, params=None):
        self.output = []
        self.params = params or {}

    def get(self, key, default=None):
        return self.params.get(key, default)

    def error(self, msg):
        return RuntimeError(msg)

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



class AxesTest(unittest.TestCase):
    """Einbaulage: welche Sensorachse sieht welche Druckerachse?"""
    IDENT = [(0, 1.0), (1, 1.0), (2, 1.0)]

    def test_correct_mount(self):
        r = monolith.analyze_axes({"x": [3000, 40, -20], "y": [60, 2900, 10]}, [50, -80, 9800], self.IDENT)
        self.assertTrue(r["ok"])
        self.assertEqual(r["proposed"], "x,y,z")

    def test_rotated_sensor(self):
        # Sensor um 90° gedreht und auf dem Kopf: X kommt auf -Y an, Y auf X, Schwerkraft auf -Z
        r = monolith.analyze_axes({"x": [30, -3000, 20], "y": [2900, 50, 10]}, [50, -80, -9800], self.IDENT)
        self.assertFalse(r["ok"])
        self.assertEqual(r["axes"]["x"]["sensor_axis"], "y")
        self.assertEqual(r["proposed"], "-y,x,-z")

    def test_respects_current_map(self):
        cur = [(1, -1.0), (0, 1.0), (2, -1.0)]          # axes_map: -y,x,-z
        # nach der Umrechnung schon richtig: Bewegung X erscheint auf X
        r = monolith.analyze_axes({"x": [3000, 10, 5], "y": [20, 2800, 0]}, [0, 0, 9800], cur)
        self.assertTrue(r["ok"])
        self.assertEqual(r["proposed"], "-y,x,-z")

    def test_unclear_signal(self):
        r = monolith.analyze_axes({"x": [900, 800, 10]}, None, self.IDENT)
        self.assertFalse(r["ok"])
        self.assertIsNone(r["proposed"])

    def test_windows_and_mean(self):
        a0, a1, d0, d1 = monolith.move_windows(10.0, 40.0, 150.0, 1500.0)
        self.assertAlmostEqual(a0, 10.01)
        self.assertAlmostEqual(a1, 10.09)
        self.assertAlmostEqual(d1, 10.0 + 40 / 150 + 0.1 - 0.01)
        samples = [(10 + i / 1000.0, 1500.0 if i < 100 else 0.0, 0.0, 9800.0) for i in range(300)]
        m = monolith.window_mean(samples, a0, a1)
        self.assertAlmostEqual(m[0], 1500.0)
        self.assertIsNone(monolith.window_mean(samples, 20, 21))

    def run_check(self, mount, axes_map=None, homed="xyz"):
        th = SimToolhead(homed)
        chip = SimChip(th, mount, axes_map or self.IDENT)
        mod, gcode = build({})
        mod.printer.objects.update({"toolhead": th, "adxl345": chip})
        gcmd = FakeGcmd({"CHIP": "adxl345", "AXES": "XY"})
        gcode.commands["MONOLITH_ACCEL_AXES"](gcmd)
        return mod.get_status(0)["axes_check"], gcode

    def test_command_simulated_correct(self):
        res, gcode = self.run_check([(0, 1), (1, 1), (2, 1)])
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["proposed"], "x,y,z")
        self.assertEqual(gcode.scripts[-1], "SET_VELOCITY_LIMIT ACCEL=3000")   # wieder zurückgesetzt

    def test_command_simulated_rotated(self):
        # Druckerachse X -> Sensor -Y, Y -> Sensor X, Z -> Sensor -Z
        res, _ = self.run_check([(1, -1), (0, 1), (2, -1)])
        self.assertFalse(res["ok"])
        self.assertEqual(res["proposed"], "-y,x,-z")
        # mit dem Vorschlag eingestellt ist alles richtig
        res, _ = self.run_check([(1, -1), (0, 1), (2, -1)], axes_map=[(1, -1.0), (0, 1.0), (2, -1.0)])
        self.assertTrue(res["ok"], res)

    def test_command_needs_homing(self):
        with self.assertRaises(Exception):
            self.run_check([(0, 1), (1, 1), (2, 1)], homed="")

    def test_detect_mount(self):
        cfg = FakeConfig(None, {}, {"printer": {"kinematics": "corexy"}})
        self.assertEqual(monolith.detect_mount(cfg, "single"), "head")
        cfg = FakeConfig(None, {}, {"printer": {"kinematics": "cartesian"}})
        self.assertEqual(monolith.detect_mount(cfg, "single"), "move")
        cfg = FakeConfig(None, {}, {"printer": {"kinematics": "cartesian"}, "gcode_macro _MONOLITH_SHAPER": {"variable_mount": "\"head\""}})
        self.assertEqual(monolith.detect_mount(cfg, "single"), "head")
        self.assertEqual(monolith.detect_mount(cfg, "dual"), "dual")


if __name__ == "__main__":
    unittest.main()
