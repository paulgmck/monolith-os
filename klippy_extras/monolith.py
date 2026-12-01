# MonolithONE – Klipper-Erweiterung
#
# Kommt in den Klipper-Fork nach klippy/extras/monolith.py und wird in
# printer.cfg mit einer [monolith]-Sektion aktiviert.
#
# Stellt bereit:
#   * Gerätedaten (Modell, Seriennummer, Software-Version) für die App
#   * MONOLITH_INFO       – Gerätedaten in der Konsole ausgeben
#   * MONOLITH_SELFTEST   – Plausibilitätsprüfung von Heizern und MCU
#   * MONOLITH_SHAPER_EXPORT – Input-Shaper-Messdaten für die App bereitstellen
#   * MONOLITH_SET_INFO   – Modell/Seriennummer in der App ändern (dauerhaft)
#   * get_status()        – alles abrufbar über Moonraker als Objekt "monolith"
#
# This file may be distributed under the terms of the GNU GPLv3 license.

import glob
import json
import logging
import os
import re
import shutil

SOFTWARE_VERSION = "0.9.0"
INFO_VALUE_RE = re.compile(r"^[A-Za-z0-9 ._\-/()+äöüÄÖÜß]{0,48}$")

# Plausible Raumtemperatur-Grenzen für kalte Heizer (°C).
# Außerhalb davon ist meist ein Thermistor abgesteckt oder kurzgeschlossen.
COLD_MIN_TEMP = 5.0
COLD_MAX_TEMP = 45.0


class Monolith:
    def __init__(self, config):
        self.printer = config.get_printer()
        self.model = config.get("model", "MonolithONE")
        self.serial = self._read_serial(config)
        # In der App eingetragene Gerätedaten haben Vorrang vor der Config
        self.device_file = os.path.expanduser(
            config.get("device_file", "~/printer_data/monolith_device.json"))
        self._load_device_file()
        self.bed_size = (
            config.getfloat("bed_size_x", 220.0, above=0.0),
            config.getfloat("bed_size_y", 220.0, above=0.0),
        )
        self.selftest_state = "not_run"   # not_run | passed | failed
        self.selftest_messages = []
        # Input Shaper: Messdaten landen in /tmp, die App liest sie über
        # Moonrakers "logs"-Ordner
        self.export_dir = os.path.expanduser(
            config.get("export_dir", "~/printer_data/logs"))
        self.accel_mode = "none"          # none | single | dual
        self.accel_chips = []
        self.shaper_exports = {}

        gcode = self.printer.lookup_object("gcode")
        gcode.register_command(
            "MONOLITH_INFO", self.cmd_MONOLITH_INFO,
            desc="Gerätedaten des MonolithONE anzeigen")
        gcode.register_command(
            "MONOLITH_SELFTEST", self.cmd_MONOLITH_SELFTEST,
            desc="Heizer und Mikrocontroller auf Plausibilität prüfen")
        gcode.register_command(
            "MONOLITH_SHAPER_EXPORT", self.cmd_MONOLITH_SHAPER_EXPORT,
            desc="Input-Shaper-Messdaten für die App kopieren")
        gcode.register_command(
            "MONOLITH_SET_INFO", self.cmd_MONOLITH_SET_INFO,
            desc='Gerätedaten setzen: MONOLITH_SET_INFO MODEL="…" SERIAL="…"')
        self._detect_accel(config)

        self.printer.register_event_handler("klippy:ready", self._on_ready)

    # ------------------------------------------------------------------ #
    def _read_serial(self, config):
        """Seriennummer aus der Config oder aus einer Datei lesen.

        In der Fertigung wird die Datei einmal pro Gerät geschrieben, so
        bleibt printer.cfg für alle Geräte identisch."""
        serial = config.get("serial", None)
        if serial:
            return serial
        path = os.path.expanduser(
            config.get("serial_file", "~/printer_data/monolith_serial"))
        try:
            with open(path, "r") as f:
                return f.read().strip() or "unbekannt"
        except (IOError, OSError):
            return "unbekannt"

    def _load_device_file(self):
        try:
            with open(self.device_file) as f:
                data = json.load(f)
        except (IOError, OSError, ValueError):
            return
        if data.get("model"):
            self.model = str(data["model"])
        if data.get("serial"):
            self.serial = str(data["serial"])

    def set_info(self, model=None, serial=None):
        for val in (model, serial):
            if val is not None and not INFO_VALUE_RE.match(val):
                raise ValueError("Nur Buchstaben, Ziffern, Leerzeichen und . _ - / ( ) + erlaubt (max. 48 Zeichen)")
        if model is not None:
            self.model = model.strip() or "MonolithONE"
        if serial is not None:
            self.serial = serial.strip() or "unbekannt"
        tmp = self.device_file + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"model": self.model, "serial": self.serial}, f)
        os.replace(tmp, self.device_file)

    def cmd_MONOLITH_SET_INFO(self, gcmd):
        try:
            self.set_info(gcmd.get("MODEL", None), gcmd.get("SERIAL", None))
        except (ValueError, OSError) as e:
            raise gcmd.error(str(e))
        gcmd.respond_info("Gerätedaten gespeichert: %s, SN %s" % (self.model, self.serial))

    def _detect_accel(self, config):
        """Erkennt, ob 0, 1 oder 2 Beschleunigungssensoren eingerichtet sind."""
        if not config.has_section("resonance_tester"):
            return
        rt = config.getsection("resonance_tester")
        chip_x = rt.get("accel_chip_x", None, note_valid=False)
        chip_y = rt.get("accel_chip_y", None, note_valid=False)
        if chip_x and chip_y and chip_x.strip() != chip_y.strip():
            self.accel_mode = "dual"
            self.accel_chips = [chip_x.strip(), chip_y.strip()]
        else:
            chip = rt.get("accel_chip", None, note_valid=False) or chip_x or chip_y
            if chip:
                self.accel_mode = "single"
                self.accel_chips = [chip.strip()]

    def export_shaper_data(self, name):
        found = {}
        try:
            os.makedirs(self.export_dir, exist_ok=True)
        except OSError:
            pass
        for axis in ("x", "y"):
            pattern = "/tmp/calibration_data_%s*_%s.csv" % (axis, name)
            files = sorted(glob.glob(pattern), key=os.path.getmtime)
            if not files:
                continue
            target = os.path.join(self.export_dir, "monolith_shaper_%s.csv" % axis)
            shutil.copyfile(files[-1], target)
            found[axis] = os.path.basename(target)
        self.shaper_exports.update(found)
        return found

    def cmd_MONOLITH_SHAPER_EXPORT(self, gcmd):
        name = gcmd.get("NAME", "monolith")
        if not name.replace("_", "").isalnum():
            raise gcmd.error("Ungültiger NAME")
        found = self.export_shaper_data(name)
        if not found:
            raise gcmd.error("Keine Messdaten gefunden (erst SHAPER_CALIBRATE NAME=%s)" % name)
        gcmd.respond_info("Messdaten bereit: %s" % ", ".join(
            "%s=%s" % kv for kv in sorted(found.items())))

    def _on_ready(self):
        logging.info("MonolithONE %s ready (Software %s, SN %s)",
                     self.model, SOFTWARE_VERSION, self.serial)

    # ------------------------------------------------------------------ #
    def run_selftest(self, eventtime):
        messages = []
        ok = True

        heaters = self.printer.lookup_object("heaters", None)
        if heaters is None:
            messages.append("Keine Heizer konfiguriert")
            ok = False
        else:
            for name in heaters.get_all_heaters():
                heater = heaters.lookup_heater(name)
                temp, target = heater.get_temp(eventtime)
                if target > 0.0:
                    messages.append("%s: heizt (%.1f / %.1f °C), übersprungen"
                                    % (name, temp, target))
                    continue
                if COLD_MIN_TEMP <= temp <= COLD_MAX_TEMP:
                    messages.append("%s: OK (%.1f °C)" % (name, temp))
                else:
                    ok = False
                    messages.append(
                        "%s: FEHLER – %.1f °C unplausibel, Thermistor prüfen"
                        % (name, temp))

        # Sonde: Z-Offset muss kalibriert sein, sonst scheitert jede Bettvermessung
        probe = self.printer.lookup_object("probe", None)
        if probe is not None and hasattr(probe, "get_offsets"):
            try:
                z_off = probe.get_offsets()[2]
            except Exception:
                z_off = None
            if z_off is not None:
                if z_off <= 0.0:
                    ok = False
                    messages.append("Sonde: FEHLER – Z-Offset %.3f mm nicht kalibriert "
                                    "(PROBE_CALIBRATE, dann SAVE_CONFIG)" % z_off)
                elif z_off > 8.0:
                    ok = False
                    messages.append("Sonde: FEHLER – Z-Offset %.3f mm unplausibel groß" % z_off)
                else:
                    messages.append("Sonde: OK (Z-Offset %.3f mm)" % z_off)

        # Alle Mikrocontroller prüfen: Mainboard ("mcu") und z. B. "mcu eddy"
        mcus = self.printer.lookup_objects("mcu")
        if not mcus:
            ok = False
            messages.append("MCU: nicht gefunden")
        for name, mcu in mcus:
            version = mcu.get_status(eventtime).get("mcu_version", "?")
            messages.append("%s: verbunden (Firmware %s)" % (name.upper(), version))

        self.selftest_state = "passed" if ok else "failed"
        self.selftest_messages = messages
        return ok, messages

    # ------------------------------------------------------------------ #
    def cmd_MONOLITH_INFO(self, gcmd):
        gcmd.respond_info(
            "Modell: %s\nSeriennummer: %s\nSoftware: %s\nDruckbett: %.0f x %.0f mm"
            % (self.model, self.serial, SOFTWARE_VERSION,
               self.bed_size[0], self.bed_size[1]))

    def cmd_MONOLITH_SELFTEST(self, gcmd):
        eventtime = self.printer.get_reactor().monotonic()
        ok, messages = self.run_selftest(eventtime)
        header = "Selbsttest BESTANDEN" if ok else "Selbsttest FEHLGESCHLAGEN"
        gcmd.respond_info(header + "\n" + "\n".join(messages))

    def get_status(self, eventtime):
        return {
            "model": self.model,
            "serial": self.serial,
            "software_version": SOFTWARE_VERSION,
            "bed_size": list(self.bed_size),
            "selftest_state": self.selftest_state,
            "selftest_messages": list(self.selftest_messages),
            "accel_mode": self.accel_mode,
            "accel_chips": list(self.accel_chips),
            "shaper_exports": dict(self.shaper_exports),
        }


def load_config(config):
    return Monolith(config)
