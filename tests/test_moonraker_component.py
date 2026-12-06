"""Tests für moonraker_components/monolith.py (ohne Moonraker).
Ausführen:  python3 tests/test_moonraker_component.py"""
import asyncio
import os
import sys
import tempfile
import types
import unittest
import json
import pathlib

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "moonraker_components"))
import monolith as comp  # noqa: E402


class DecideTest(unittest.TestCase):
    def test_admin_all(self):
        self.assertIsNone(comp.decide("admin", "/machine/reboot", "POST", {}))

    def test_viewer_read_only(self):
        d = comp.decide
        self.assertIsNone(d("zuschauer", "/printer/objects/subscribe", "GET", {}))
        self.assertIsNone(d("zuschauer", "/server/history/list", "GET", {}))
        self.assertIsNone(d("zuschauer", "/printer/emergency_stop", "GET", {}))
        self.assertIsNotNone(d("zuschauer", "/printer/gcode/script", "GET", {"script": "G28"}))
        self.assertIsNotNone(d("zuschauer", "/printer/print/start", "POST", {}))
        self.assertIsNotNone(d("zuschauer", "/server/files/upload", "POST", {"root": "gcodes"}))
        self.assertIsNotNone(d("zuschauer", "/machine/system_info", "GET", {}))
        self.assertIsNotNone(d("zuschauer", "/access/users/list", "GET", {}))

    def test_operator(self):
        d = comp.decide
        self.assertIsNone(d("bediener", "/printer/gcode/script", "GET", {"script": "G28"}))
        self.assertIsNone(d("bediener", "/printer/print/start", "POST", {}))
        self.assertIsNone(d("bediener", "/server/files/upload", "POST", {"root": "gcodes"}))
        self.assertIsNotNone(d("bediener", "/server/files/upload", "POST", {"root": "config"}))
        self.assertIsNotNone(d("bediener", "/server/files/delete_file", "DELETE", {"path": "config/printer.cfg"}))
        self.assertIsNone(d("bediener", "/server/files/delete_file", "DELETE", {"path": "gcodes/a.gcode"}))
        self.assertIsNotNone(d("bediener", "/machine/reboot", "POST", {}))
        self.assertIsNotNone(d("bediener", "/access/user", "POST", {"username": "x"}))
        self.assertIsNotNone(d("bediener", "/server/monolith/roles", "POST", {}))
        self.assertIsNotNone(d("bediener", "/server/monolith/notifications", "GET", {}))
        self.assertIsNone(d("bediener", "/server/spoolman/spool_id", "POST", {"spool_id": 3}))
        self.assertIsNotNone(d("bediener", "/server/monolith/backups", "GET", {}))
        self.assertIsNotNone(d("bediener", "/server/monolith/diagnostics", "POST", {}))
        self.assertIsNotNone(d("bediener", "/machine/update/upgrade", "POST", {}))
        self.assertIsNotNone(d("zuschauer", "/server/monolith/backups", "GET", {}))


class RoleStoreTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.store = comp.RoleStore(os.path.join(self.dir, "roles.json"))

    def test_bootstrap_admin(self):
        self.assertEqual(self.store.role_for("anna"), "admin")
        self.store.set_role("anna", "admin")
        self.assertEqual(self.store.role_for("ben"), "zuschauer")

    def test_last_admin_protected(self):
        self.store.set_role("anna", "admin")
        with self.assertRaises(ValueError):
            self.store.set_role("anna", "bediener")

    def test_persistence(self):
        self.store.set_role("anna", "admin")
        self.store.set_role("ben", "bediener")
        again = comp.RoleStore(os.path.join(self.dir, "roles.json"))
        self.assertEqual(again.role_for("ben"), "bediener")

    def test_trusted_is_admin(self):
        self.store.set_role("anna", "admin")
        self.assertEqual(self.store.role_for("_TRUSTED_USER_"), "admin")


class NotifyConfTest(unittest.TestCase):
    def test_conf(self):
        c = comp.build_notify_conf("ntfy://ntfy.sh/mono-test", ["complete", "error", "bogus"])
        self.assertIn("[notifier monolith]", c)
        self.assertIn("events: complete, error", c)
        self.assertNotIn("bogus", c)

    def test_empty(self):
        self.assertNotIn("[notifier", comp.build_notify_conf("", ["complete"]))

    def test_injection(self):
        with self.assertRaises(ValueError):
            comp.build_notify_conf("ntfy://x\n[server]", ["complete"])


class BackupTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.cfg = os.path.join(self.root, "config")
        os.makedirs(os.path.join(self.cfg, "input_shaper"))
        self.write("printer.cfg", "[printer]\nkinematics: cartesian\n")
        self.write("input_shaper/shaper_usb.cfg", "[adxl345]\n")
        self.write("printer.cfg.bak-2026", "alt")
        self.write("printer-20261130_201411.cfg", "klipper-kopie")
        self.t = [1_800_000_000]
        self.store = comp.BackupStore(self.cfg, os.path.join(self.root, "bk"), now=lambda: self.t[0])

    def write(self, rel, text):
        with open(os.path.join(self.cfg, rel), "w") as f:
            f.write(text)

    def read(self, rel):
        with open(os.path.join(self.cfg, rel)) as f:
            return f.read()

    def test_good_snapshot_only_on_change(self):
        m = self.store.snapshot("good")
        self.assertIsNotNone(m)
        self.assertEqual(m["files"], ["input_shaper/shaper_usb.cfg", "printer.cfg"])
        self.t[0] += 5
        self.assertIsNone(self.store.snapshot("good"))      # unverändert
        self.write("printer.cfg", "[printer]\nkinematics: corexy\n")
        self.t[0] += 5
        self.assertIsNotNone(self.store.snapshot("good"))

    def test_restore_last_good(self):
        good = self.store.snapshot("good")
        self.write("printer.cfg", "kaputt")
        self.t[0] += 5
        restored = self.store.restore(good["id"])
        self.assertIn("printer.cfg", restored)
        self.assertIn("kinematics: cartesian", self.read("printer.cfg"))
        kinds = [b["kind"] for b in self.store.list()]
        self.assertIn("vor_wiederherstellung", kinds)           # kaputter Stand wurde gesichert

    def test_restore_rejects_bad_id(self):
        for bad in ("../etc", "", "abc", "20260101-000000/../../x"):
            with self.assertRaises(ValueError):
                self.store.restore(bad)

    def test_prune(self):
        for i in range(comp.KEEP_PER_KIND + 4):
            self.t[0] += 2
            self.store.snapshot("manuell", "nr %d" % i)
        self.assertEqual(len([b for b in self.store.list() if b["kind"] == "manuell"]), comp.KEEP_PER_KIND)


class DiagnosticsTest(unittest.TestCase):
    def test_redact(self):
        text = "url: tgram://123:ABC/456\npassword = geheim\n#*# token: x\nkinematics: cartesian\n"
        out = comp.redact(text)
        self.assertNotIn("ABC", out)
        self.assertNotIn("geheim", out)
        self.assertIn("kinematics: cartesian", out)
        self.assertEqual(out.count("***geschwärzt***"), 3)

    def test_build_zip(self):
        import io, zipfile
        root = tempfile.mkdtemp()
        os.makedirs(os.path.join(root, "config"))
        os.makedirs(os.path.join(root, "logs"))
        with open(os.path.join(root, "config", "monolith_notify.conf"), "w") as f:
            f.write("[notifier monolith]\nurl: ntfy://geheimes-thema\n")
        with open(os.path.join(root, "logs", "klippy.log"), "wb") as f:
            f.write(b"x" * 100 + b"\nletzte Zeile\n")
        data = comp.build_diagnostics(root, {"a": 1})
        zf = zipfile.ZipFile(io.BytesIO(data))
        names = zf.namelist()
        self.assertIn("system.json", names)
        self.assertIn("logs/klippy.log", names)
        self.assertNotIn("geheimes-thema", zf.read("config/monolith_notify.conf").decode())

    def test_tail(self):
        f = tempfile.NamedTemporaryFile(delete=False)
        f.write(b"a" * 50 + b"\n" + b"b" * 50 + b"\nende\n"); f.close()
        out = comp.tail_bytes(f.name, limit=60)
        self.assertTrue(out.endswith(b"ende\n"))
        self.assertNotIn(b"a", out)


class SecretTest(unittest.TestCase):
    def test_secret_json(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "moonraker.secrets"
            self.assertTrue(comp.store_secret(p, "tgram://123:abc/456"))
            self.assertEqual(json.loads(p.read_text())["monolith_notify"]["url"], "tgram://123:abc/456")
            self.assertEqual(oct(p.stat().st_mode & 0o777), "0o600")
            # vorhandene JSON-Einträge bleiben erhalten
            p.write_text(json.dumps({"mqtt": {"password": "x"}}))
            comp.store_secret(p, "ntfy://ntfy.sh/a")
            data = json.loads(p.read_text())
            self.assertEqual(data["mqtt"], {"password": "x"})
            comp.store_secret(p, "")
            self.assertNotIn("monolith_notify", json.loads(p.read_text()))
            # INI-Datei wird nicht angefasst -> Rückfall auf Klartext in der .conf
            p.write_text("[mqtt]\npassword = x\n# Kommentar\n")
            self.assertFalse(comp.store_secret(p, "ntfy://ntfy.sh/a"))
            self.assertIn("# Kommentar", p.read_text())

    def test_conf_uses_secret(self):
        c = comp.build_notify_conf("tgram://123:abc/456", ["complete"], use_secret=True)
        self.assertIn("url: {secrets.monolith_notify.url}", c)
        self.assertNotIn("123:abc", c)
        with self.assertRaises(ValueError):
            comp.build_notify_conf("keine-adresse", ["complete"])


class FirmwareTest(unittest.TestCase):
    def test_presets_valid(self):
        for p in comp.FIRMWARE_PRESETS:
            self.assertTrue(comp.kconfig_text(p["config"]).startswith("CONFIG_"), p["id"])

    def test_kconfig_rejects_injection(self):
        for bad in ['CONFIG_X="$(rm -rf ~)"', "CONFIG_X=y; reboot", "rm -rf /", 'CONFIG_X="a`b`"']:
            with self.assertRaises(ValueError):
                comp.kconfig_text(["CONFIG_MACH_STM32=y", bad])
        with self.assertRaises(ValueError):
            comp.kconfig_text(["CONFIG_STM32_SERIAL_USART1=y"])        # ohne Prozessor-Familie
        txt = comp.kconfig_text(["# Kommentar", "", "CONFIG_MACH_STM32=y", 'CONFIG_USB_SERIAL_NUMBER="abc"', "CONFIG_X=0x8007000"])
        self.assertEqual(txt.count("\n"), 3)

    def test_filenames(self):
        neo = comp.firmware_preset("creality_422")
        self.assertRegex(comp.firmware_filename(neo, now=0), r"^fw\d{6}\.bin$")
        self.assertEqual(comp.firmware_filename(comp.firmware_preset("skr_mini_e3_v3")), "firmware.bin")
        self.assertEqual(comp.firmware_filename(comp.firmware_preset("rp2040_usb")), "klipper.uf2")

    def test_result_and_flash(self):
        neo = comp.firmware_preset("creality_422")
        self.assertEqual(comp.firmware_result(neo, False, {"klipper.bin", "klipper.elf"}), ("klipper.bin", "sd_unique"))
        # eigene Einstellungen unter der Creality-Vorlage, aber RP2040 gebaut
        self.assertEqual(comp.firmware_result(neo, True, {"klipper.uf2", "klipper.elf"}), ("klipper.uf2", "uf2"))
        self.assertEqual(comp.firmware_result(neo, True, {"klipper.bin"}), ("klipper.bin", "sd_unique"))
        self.assertEqual(comp.firmware_result(None, True, {"klipper.bin"}), ("klipper.bin", "sd_firmware"))
        self.assertEqual(comp.firmware_filename({"output": "klipper.uf2", "flash": "uf2"}), "klipper.uf2")

    def test_error_hint(self):
        log = ["== Bauen ==", "  Compiling out/src/sched.o", "make: arm-none-eabi-gcc: No such file or directory"]
        self.assertIn("sudo apt install gcc-arm-none-eabi", comp.firmware_error_hint(log, "Schritt fehlgeschlagen"))
        self.assertEqual(comp.firmware_error_hint(["foo"], "x"), "x")

    def test_admin_only(self):
        self.assertIsNotNone(comp.decide("bediener", "/server/monolith/firmware", "POST", {}))
        self.assertIsNotNone(comp.decide("zuschauer", "/server/monolith/firmware", "GET", {}))


class BedienerLimitsTest(unittest.TestCase):
    def test_admin_only_writes(self):
        for path in ("/server/database/restore", "/server/database/backup", "/server/database/compact",
                     "/server/restart", "/server/webcams/item"):
            self.assertIsNotNone(comp.decide("bediener", path, "POST", {}), path)
            self.assertIsNone(comp.decide("admin", path, "POST", {}), path)
        self.assertIsNone(comp.decide("bediener", "/server/webcams/list", "GET", {}))
        self.assertIsNone(comp.decide("bediener", "/server/database/item", "POST", {"namespace": "monolith_user"}))
        self.assertIsNone(comp.decide("bediener", "/printer/firmware_restart", "POST", {}))

    def test_first_user_becomes_admin(self):
        with tempfile.TemporaryDirectory() as d:
            store = comp.RoleStore(pathlib.Path(d) / "roles.json")
            fake = types.SimpleNamespace(store=store)
            comp.MonolithComponent._on_user_created(fake, {"username": "paul"})
            comp.MonolithComponent._on_user_created(fake, {"username": "gast"})
            self.assertEqual(store.role_for("paul"), "admin")
            self.assertEqual(store.role_for("gast"), "zuschauer")


class GuardTest(unittest.TestCase):
    """Prüft das Einhängen in APIDefinition.request mit einer Attrappe."""
    def test_guard_blocks_and_passes(self):
        class FakeAPI:
            def __init__(self, path): self.http_path = path
            def request(self, args, request_type, transport=None, ip_addr=None, user=None):
                async def ok(): return "ok"
                return ok()

        class Err(Exception):
            def __init__(self, msg, code): super().__init__(msg); self.code = code

        c = comp.MonolithComponent.__new__(comp.MonolithComponent)
        c.server = types.SimpleNamespace(error=Err)
        c.store = comp.RoleStore(os.path.join(tempfile.mkdtemp(), "r.json"))
        c.store.set_role("anna", "admin")
        c.store.set_role("ben", "zuschauer")
        c._install_guard(FakeAPI)
        get = types.SimpleNamespace(name="GET")
        ben = types.SimpleNamespace(username="ben")
        anna = types.SimpleNamespace(username="anna")
        run = asyncio.run
        with self.assertRaises(Err) as ctx:
            run(FakeAPI("/printer/gcode/script").request({}, get, None, None, ben))
        self.assertEqual(ctx.exception.code, 403)
        self.assertEqual(run(FakeAPI("/printer/gcode/script").request({}, get, None, None, anna)), "ok")
        self.assertEqual(run(FakeAPI("/printer/gcode/script").request({}, get)), "ok")  # intern


class InstanceTest(unittest.TestCase):
    """Weitere Drucker an diesem Pi"""
    def test_rights(self):
        self.assertIsNotNone(comp.decide("bediener", "/server/monolith/instances", "POST", {}))
        self.assertIsNone(comp.decide("bediener", "/server/monolith/instances", "GET", {}))
        self.assertIsNotNone(comp.decide("bediener", "/machine/sudo/password", "POST", {}))
        self.assertIsNone(comp.decide("admin", "/server/monolith/instances", "POST", {}))

    BASE_CONF = (
        "[server]\nhost: 0.0.0.0\nport: 7125\nklippy_uds_address: ~/printer_data/comms/klippy.sock\n\n"
        "[monolith]\n\n[update_manager]\nchannel: stable\n\n"
        "[update_manager monolith-os]\ntype: git_repo\nmanaged_services: klipper moonraker\n\n"
        "[update_manager crowsnest]\ntype: git_repo\n\n[spoolman]\nserver: http://localhost:7912\n")

    def test_moonraker_conf(self):
        t = comp.build_instance_moonraker_conf(self.BASE_CONF, 2, "/home/m/printer_2_data")
        self.assertIn("port: 7126", t)
        self.assertIn("klippy_uds_address: /home/m/printer_2_data/comms/klippy.sock", t)
        self.assertNotIn("update_manager", t)
        self.assertIn("[spoolman]", t)
        self.assertIn("[monolith]", t)

    def test_printer_cfg(self):
        src = ("[printer]\nkinematics: cartesian\n\n[mcu]\nserial: /dev/serial/by-id/usb-1a86_USB_Serial-if00-port0\nbaud: 250000\n\n"
               "[fan]\npin: PA0\n\n#*# <---------------------- SAVE_CONFIG ---------------------->\n#*# [probe]\n#*# z_offset = 1.1\n")
        t = comp.build_instance_printer_cfg(src, "/dev/serial/by-path/platform-usb-0:1.2:1.0-port0")
        self.assertIn("serial: /dev/serial/by-path/platform-usb-0:1.2:1.0-port0\nbaud: 250000", t)
        self.assertNotIn("SAVE_CONFIG", t)
        self.assertNotIn("z_offset", t)
        self.assertEqual(comp.get_mcu_serial(t), "/dev/serial/by-path/platform-usb-0:1.2:1.0-port0")
        # [mcu] fehlt -> wird angehängt; [mcu] ohne serial -> eingefügt
        self.assertIn("[mcu]\nserial: /dev/x", comp.set_mcu_serial("[printer]\n", "/dev/x"))
        self.assertIn("[mcu]\nbaud: 1\nserial: /dev/x\n[fan]", comp.set_mcu_serial("[mcu]\nbaud: 1\n[fan]\n", "/dev/x"))
        # [mcu rpi] ist nicht [mcu]
        self.assertEqual(comp.get_mcu_serial("[mcu rpi]\nserial: /tmp/klipper_host_mcu\n"), None)

    def test_asvc_and_head(self):
        self.assertEqual(comp.asvc_update("klipper\nmoonraker\n", add=["klipper-2"]), "klipper\nmoonraker\nklipper-2\n")
        self.assertEqual(comp.asvc_update("klipper\nklipper-2\n", remove=["klipper-2"]), "klipper\n")
        with tempfile.TemporaryDirectory() as repo:
            g = pathlib.Path(repo) / ".git"
            (g / "refs" / "heads").mkdir(parents=True)
            (g / "HEAD").write_text("ref: refs/heads/main\n")
            (g / "packed-refs").write_text("# pack-refs\nabc123 refs/heads/main\n")
            self.assertEqual(comp.repo_head(repo), "abc123")
            (g / "refs" / "heads" / "main").write_text("def456\n")
            self.assertEqual(comp.repo_head(repo), "def456")
        self.assertEqual(comp.repo_head("/gibt/es/nicht"), "")

    def test_fix_shared_serial(self):
        byid = "/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"
        devs = [{"dev": "/dev/ttyUSB0", "by_path": "/dev/serial/by-path/a-port0", "by_id": byid},
                {"dev": "/dev/ttyUSB1", "by_path": "/dev/serial/by-path/b-port0", "by_id": byid}]
        cfg = "[mcu]\nserial: %s\n" % byid
        self.assertEqual(comp.get_mcu_serial(comp.fix_shared_serial(cfg, "/dev/serial/by-path/b-port0", devs)),
                         "/dev/serial/by-path/a-port0")
        # anderes Board (eigene by-id) -> nichts zu tun
        other = [devs[0], {"dev": "/dev/ttyACM0", "by_path": "/dev/serial/by-path/c", "by_id": "/dev/serial/by-id/usb-Klipper_x"}]
        self.assertIsNone(comp.fix_shared_serial(cfg, "/dev/serial/by-path/c", other))
        self.assertIsNone(comp.fix_shared_serial("[mcu]\nserial: /dev/serial/by-path/a-port0\n", "/dev/serial/by-path/b-port0", devs))

    def test_serial_devices(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "tty").mkdir()
            (root / "tty" / "ttyUSB0").write_text("")
            for kind, name in (("by-path", "p0"), ("by-id", "usb-1a86")):
                (root / kind).mkdir()
                (root / kind / name).symlink_to(root / "tty" / "ttyUSB0")
            devs = comp.serial_devices(str(root))
            self.assertEqual(len(devs), 1)
            self.assertTrue(devs[0]["by_path"].endswith("by-path/p0") and devs[0]["by_id"].endswith("by-id/usb-1a86"))

    def test_write_and_list(self):
        with tempfile.TemporaryDirectory() as home:
            repo = pathlib.Path(home) / "monolith-os"
            (repo / "config" / "input_shaper").mkdir(parents=True)
            (repo / "config" / "monolith_macros.cfg").write_text("# makros\n")
            (repo / "config" / "input_shaper" / "a.cfg").write_text("x")
            self.assertEqual(comp.next_instance_number(home), 2)
            env = 'MOONRAKER_DATA_PATH="%s/printer_data"\nMOONRAKER_ARGS="-m moonraker"\n' % home
            d = comp.write_instance_files(home, 2, "Werkstatt", "[mcu]\nserial: /dev/x\n", self.BASE_CONF, repo,
                                          env, pathlib.Path(home) / "printer_data")
            self.assertTrue((d / "config" / "monolith_macros.cfg").is_symlink())
            self.assertTrue((d / "config" / "input_shaper" / "a.cfg").exists())
            self.assertIn("printer_2_data/comms/klippy.sock", (d / "systemd" / "klipper.env").read_text())
            self.assertIn('MOONRAKER_DATA_PATH="%s/printer_2_data"' % home, (d / "systemd" / "moonraker.env").read_text())
            self.assertIn("klipper-2\nmoonraker-2", (d / "moonraker.asvc").read_text())
            self.assertEqual(comp.list_instances(home), [{"n": 2, "name": "Werkstatt", "path": "/p2", "port": 7126,
                                                          "data_dir": str(d)}])
            self.assertEqual(comp.next_instance_number(home), 3)
            # entfernt (umbenannt) -> Nummer bleibt belegt, damit alte Daten nicht überschrieben werden
            d.rename(d.with_name(d.name + ".entfernt-1"))
            self.assertEqual(comp.list_instances(home), [])
            self.assertEqual(comp.next_instance_number(home), 3)


if __name__ == "__main__":
    unittest.main()
