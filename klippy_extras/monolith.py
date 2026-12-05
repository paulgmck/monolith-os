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
#   * MONOLITH_ACCEL_AXES – Einbaulage des Beschleunigungssensors prüfen
#                           (welche Sensorachse sieht welche Druckerachse?)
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
        # Wo sitzt der Sensor beim Messen?  move: erst Kopf (X), dann Bett (Y)
        # head: bleibt am Kopf (CoreXY, festes Bett)   dual: zwei Sensoren
        self.shaper_mount = "move"
        self.axes_check = None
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
        gcode.register_command(
            "MONOLITH_ACCEL_AXES", self.cmd_MONOLITH_ACCEL_AXES,
            desc="Einbaulage des Beschleunigungssensors prüfen: MONOLITH_ACCEL_AXES CHIP=adxl345 AXES=XY")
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
        self.shaper_mount = detect_mount(config, self.accel_mode)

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

    # ------------------------------------------------------------------ #
    def cmd_MONOLITH_ACCEL_AXES(self, gcmd):
        """Fährt jede Achse kurz hin und her und schaut, auf welcher
        Sensorachse die Beschleunigung ankommt. Die Schwerkraft verrät Z."""
        chip_name = gcmd.get("CHIP", (self.accel_chips or ["adxl345"])[0])
        axes = [a for a in gcmd.get("AXES", "XY").lower() if a in "xy"]
        if not axes:
            raise gcmd.error("AXES muss X und/oder Y enthalten")
        chip = self.printer.lookup_object(chip_name, None)
        if chip is None:
            # Kurzname wie bei ACCELEROMETER_QUERY: "bett" für [adxl345 bett]
            for name, obj in self.printer.lookup_objects():
                if name.split()[-1] == chip_name and hasattr(obj, "start_internal_client"):
                    chip = obj
                    break
        if chip is None:
            raise gcmd.error("Sensor '%s' nicht gefunden" % chip_name)
        if not hasattr(chip, "start_internal_client"):
            raise gcmd.error("Sensor '%s' kann keine Messwerte liefern" % chip_name)
        toolhead = self.printer.lookup_object("toolhead")
        eventtime = self.printer.get_reactor().monotonic()
        homed = toolhead.get_status(eventtime).get("homed_axes", "")
        if any(a not in homed for a in axes):
            raise gcmd.error("Erst referenzieren (G28)")
        kin = toolhead.get_kinematics().get_status(eventtime)
        amin, amax = kin.get("axis_minimum"), kin.get("axis_maximum")
        st = toolhead.get_status(eventtime)
        speed = min(150.0, st["max_velocity"])
        accel = min(1500.0, st["max_accel"])
        old_accel = st["max_accel"]
        gcode = self.printer.lookup_object("gcode")
        gcode.run_script_from_command("SET_VELOCITY_LIMIT ACCEL=%.0f" % accel)
        windows = {}
        aclient = None
        try:
            toolhead.wait_moves()
            aclient = chip.start_internal_client()
            toolhead.dwell(0.5)
            for axis in axes:
                i = "xy".index(axis)
                pos = toolhead.get_position()
                dist = 40.0
                if amax is not None and pos[i] + dist > amax[i] - 2.0:
                    dist = -dist
                if amin is not None and pos[i] + dist < amin[i] + 2.0:
                    raise gcmd.error("Zu wenig Platz auf %s – Kopf erst in die Mitte fahren" % axis.upper())
                t0 = toolhead.get_last_move_time()
                target = list(pos)
                target[i] += dist
                toolhead.move(target, speed)
                toolhead.move(pos, speed)
                toolhead.dwell(0.4)
                windows[axis] = move_windows(t0, abs(dist), speed, accel) + (1.0 if dist > 0 else -1.0,)
        finally:
            # Messung immer beenden – sonst sammelt der Sensor im Hintergrund weiter
            if aclient is not None:
                aclient.finish_measurements()
            gcode.run_script_from_command("SET_VELOCITY_LIMIT ACCEL=%.0f" % old_accel)
        if not aclient.has_valid_samples():
            raise gcmd.error("Keine Messwerte vom Sensor – Verbindung prüfen")
        samples = aclient.get_samples()
        first = min(w[0] for w in windows.values())
        base = window_mean(samples, first - 0.45, first - 0.05)
        responses = {}
        for axis, (a0, a1, d0, d1, sign) in windows.items():
            ma, md = window_mean(samples, a0, a1), window_mean(samples, d0, d1)
            if ma is None or md is None:
                raise gcmd.error("Zu wenige Messwerte während der Bewegung")
            responses[axis] = [(x - y) * sign for x, y in zip(ma, md)]
        cur = [(pos, 1.0 if sc > 0 else -1.0) for pos, sc in getattr(chip, "axes_map", [])] \
            or [(0, 1.0), (1, 1.0), (2, 1.0)]
        result = analyze_axes(responses, base, cur)
        result["chip"] = chip_name
        self.axes_check = result
        gcmd.respond_info("monolith_axes " + json.dumps(result, sort_keys=True))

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
            "shaper_mount": self.shaper_mount,
            "axes_check": self.axes_check,
        }


# ---------------------------------------------------------------------- #
#  Einbaulage – reine Rechenfunktionen (ohne Klipper testbar)
AXIS_NAMES = "xyz"


def detect_mount(config, accel_mode):
    """Aus [gcode_macro _MONOLITH_SHAPER] (von der App geschrieben) oder
    aus der Kinematik: kartesisch = meist Bettschubser."""
    if accel_mode == "dual":
        return "dual"
    sec = "gcode_macro _MONOLITH_SHAPER"
    if config.has_section(sec):
        val = config.getsection(sec).get("variable_mount", "", note_valid=False)
        val = val.strip().strip("'\"").lower()
        if val in ("move", "head", "dual"):
            return val
    kin = ""
    if config.has_section("printer"):
        kin = config.getsection("printer").get("kinematics", "", note_valid=False).strip().lower()
    return "move" if kin in ("cartesian", "") else "head"


def move_windows(t0, dist, speed, accel):
    """Zeitfenster (Beschleunigen, Bremsen) einer Trapezfahrt, jeweils die
    mittleren 80 %, damit Ruckeln an den Übergängen nicht stört."""
    t_acc = speed / accel
    if accel * t_acc * t_acc > dist:          # Dreieck: Spitze nicht erreicht
        t_acc = (dist / accel) ** 0.5
        total = 2.0 * t_acc
    else:
        total = dist / speed + t_acc
    m = 0.1 * t_acc
    return (t0 + m, t0 + t_acc - m, t0 + total - t_acc + m, t0 + total - m)


def window_mean(samples, t0, t1):
    n, acc = 0, [0.0, 0.0, 0.0]
    for s in samples:
        t = s[0]
        if t < t0:
            continue
        if t > t1:
            break
        acc[0] += s[1]
        acc[1] += s[2]
        acc[2] += s[3]
        n += 1
    if n < 5:
        return None
    return [v / n for v in acc]


def _to_raw(vec, cur):
    """Gemessene (schon umgerechnete) Werte zurück auf die Sensorachsen."""
    raw = [0.0, 0.0, 0.0]
    for i, (pos, sign) in enumerate(cur):
        raw[pos] = vec[i] * sign
    return raw


def _dominant(raw):
    mags = sorted(((abs(v), i) for i, v in enumerate(raw)), reverse=True)
    idx = mags[0][1]
    clear = mags[0][0] > 0 and mags[0][0] >= 2.0 * mags[1][0]
    return idx, (1.0 if raw[idx] >= 0 else -1.0), clear


def map_string(entries):
    return ",".join(("-" if sign < 0 else "") + AXIS_NAMES[idx] for idx, sign in entries)


def analyze_axes(responses, base, cur):
    """responses: {"x": [ax,ay,az], ...} (Beschleunigen minus Bremsen, im
    aktuellen axes_map-Rahmen); base: Ruhewerte (Schwerkraft); cur: aktuelles
    axes_map als [(Sensorachse, Vorzeichen)] je Druckerachse."""
    out = {"current": map_string(cur), "axes": {}, "proposed": None, "ok": True}
    found = {}
    for axis, vec in responses.items():
        idx, sign, clear = _dominant(_to_raw(vec, cur))
        i = AXIS_NAMES.index(axis)
        same_axis = cur[i][0] == idx
        out["axes"][axis] = {
            "sensor_axis": AXIS_NAMES[idx], "sign": sign, "clear": clear,
            "ok": same_axis and clear, "reversed": same_axis and cur[i][1] != sign,
            "strength": round(max(abs(v) for v in vec), 1),
        }
        out["ok"] = out["ok"] and same_axis and clear
        found[axis] = (idx, sign, clear)
    if base is not None:
        idx, sign, clear = _dominant(_to_raw(base, cur))
        found["z"] = (idx, sign, clear)
        out["gravity_axis"] = ("-" if sign < 0 else "") + AXIS_NAMES[idx]
    # Vollständiger Vorschlag nur, wenn X, Y und Z eindeutig verschieden sind
    if all(a in found for a in "xyz"):
        idxs = [found[a][0] for a in "xyz"]
        if len(set(idxs)) == 3 and all(found[a][2] for a in "xyz"):
            out["proposed"] = map_string([found[a][:2] for a in "xyz"])
    return out


def load_config(config):
    return Monolith(config)
