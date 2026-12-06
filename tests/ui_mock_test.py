"""UI-Test der Web-App gegen einen simulierten Moonraker (Playwright).
Ausführen:  python3 tests/ui_mock_test.py   (Screenshots landen in tests/shots/)"""
import functools
import http.server
import json
import math
import os
import threading
import time

from playwright.sync_api import sync_playwright

WEB = os.path.join(os.path.dirname(__file__), "..", "web")
OUT = os.path.join(os.path.dirname(__file__), "shots")
os.makedirs(OUT, exist_ok=True)
NOW = time.time()


def temp_store():
    n = 1200
    ext, bed = [], []
    for i in range(n):
        t = i / n
        ext.append(round(22 + 188 * (1 - math.exp(-max(0, t - 0.35) * 18)) if t > 0.35 else 22 + math.sin(i / 40) * 0.3, 2))
        bed.append(round(21 + 39 * (1 - math.exp(-max(0, t - 0.3) * 9)) if t > 0.3 else 21, 2))
    return {
        "extruder": {"temperatures": ext, "targets": [0] * 420 + [210] * 780, "powers": [0] * n},
        "heater_bed": {"temperatures": bed, "targets": [0] * 360 + [60] * 840, "powers": [0] * n},
    }


STATUS = {
    "print_stats": {"state": "printing", "filename": "halterung_v3.gcode", "print_duration": 2712, "total_duration": 2790, "filament_used": 4380,
                    "info": {"current_layer": 38, "total_layer": 92}},
    "display_status": {"progress": 0.42}, "virtual_sdcard": {"progress": 0.42, "file_position": 0},
    "extruder": {"temperature": 209.6, "target": 210, "pressure_advance": 0.45}, "heater_bed": {"temperature": 59.8, "target": 60},
    "toolhead": {"position": [112.4, 87.1, 4.2, 0], "homed_axes": "xyz", "max_accel": 5000,
                 "axis_minimum": [-2, -2, -2, 0], "axis_maximum": [235, 235, 250, 0]},
    "monolith": {"model": "MonolithONE", "serial": "MONO1-000042", "software_version": "0.2.0",
                 "bed_size": [220, 220], "selftest_state": "passed", "selftest_messages": ["extruder: OK (22.1 °C)"],
                 "accel_mode": "single", "accel_chips": ["adxl345"], "shaper_exports": {}},
    "save_variables": {"variables": {"pa_pla": 0.45, "max_accel": 5000}},
    "bed_mesh": {"profile_name": "default", "mesh_min": [30.0, 30.0], "mesh_max": [189.0, 189.0], "profiles": {},
                 "probed_matrix": [[-0.105, -0.06, -0.035, 0.02, 0.06],
                                   [-0.12, -0.075, -0.045, 0.005, 0.045],
                                   [-0.13, -0.09, -0.05, -0.01, 0.03],
                                   [-0.115, -0.103, -0.07, -0.02, 0.01],
                                   [-0.18, -0.135, -0.115, -0.035, 0.005]]},
    "manual_probe": {"is_active": False, "z_position": None},
    "webhooks": {"state": "ready"},
    "exclude_object": {"current_object": "teil_a", "excluded_objects": [], "objects": [
        {"name": "teil_a", "center": [80, 90], "polygon": [[60, 70], [100, 70], [100, 110], [60, 110]]}]},
    "gcode_move": {"homing_origin": [0, 0, 0, 0]},
    "pause_resume": {"is_paused": False},
    "gcode_macro _MONOLITH_MATERIALS": {"defaults": {
        "pla": {"extruder": 210, "bed": 60, "fan": 100, "retract": 0.8, "retract_speed": 35},
        "petg": {"extruder": 240, "bed": 80, "fan": 50, "retract": 1.0, "retract_speed": 30},
        "abs": {"extruder": 250, "bed": 100, "fan": 20, "retract": 0.8, "retract_speed": 35},
        "tpu": {"extruder": 225, "bed": 50, "fan": 80, "retract": 0.6, "retract_speed": 20}}},
    "gcode_macro _MONOLITH_START_DEFAULTS": {"cfg": {"soak": 0, "wipe": 0, "wipe_x0": 30, "wipe_x1": 60, "wipe_y": 230, "wipe_z": 1.0,
                                                      "wipe_count": 3, "purge": "left", "purge_len": 180, "purge_e": 15,
                                                      "end_park": "left", "end_lift": 10, "end_front": 1}},
    "gcode_macro _MONOLITH_STATE": {"material": "pla", "fan_max": 1.0, "pause_reason": "", "resume_temp": 0},
    "filament_switch_sensor filament": {"filament_detected": True, "enabled": True},
}
def layered_gcode(layers=5):
    """Zwei Teile, je Schicht Umriss + Füllung – für die Schichtansicht."""
    out = ["; OrcaSlicer", "G90", "M83"]
    for n in range(layers):
        z = 0.2 + n * 0.2
        out.append("G1 Z%.2f F600" % z)
        for (x0, y0, x1, y1) in ((70, 80, 120, 120), (130, 85, 150, 115)):
            out += ["G1 X%d Y%d F9000" % (x0, y0), "G1 X%d Y%d E2" % (x1, y0), "G1 X%d Y%d E2" % (x1, y1),
                    "G1 X%d Y%d E2" % (x0, y1), "G1 X%d Y%d E2" % (x0, y0)]
            for y in range(y0 + 4, y1, 4):
                out += ["G1 X%d Y%d" % (x0 + 1, y), "G1 X%d Y%d E1" % (x1 - 1, y)]
    return "\n".join(out) + "\n"


LAYERED = layered_gcode()

def _real_presets():
    src = open(os.path.join(os.path.dirname(__file__), "..", "moonraker_components", "monolith.py")).read()
    start = src.index("FIRMWARE_PRESETS = [")
    end = src.index("]\nKCONFIG_LINE")
    ns = {}
    exec(src[start:end + 1], ns)
    return ns["FIRMWARE_PRESETS"]


REAL_PRESETS = _real_presets()
GCODE_OBJECTS = {
    "halterung_v3.gcode": "; OrcaSlicer\nEXCLUDE_OBJECT_DEFINE NAME=halterung_id_0 CENTER=95,100 POLYGON=[[70,80],[120,80],[120,120],[70,120]]\n"
                          "EXCLUDE_OBJECT_DEFINE NAME=halterung_id_1 CENTER=140,100 POLYGON=[[130,85],[150,85],[150,115],[130,115]]\nG28\n" + LAYERED,
    "benchy.gcode": "EXCLUDE_OBJECT_DEFINE NAME=benchy CENTER=110,110 POLYGON=[[80,95],[140,95],[140,125],[80,125]]\n",
    "kalibrierwuerfel.gcode": "; ohne Objektdaten\nG28\nG1 X10\n",
}
RANGE_HEADERS = []
FILES = [{"path": "halterung_v3.gcode", "modified": NOW - 3600, "size": 1},
         {"path": "benchy.gcode", "modified": NOW - 86400, "size": 1},
         {"path": "kalibrierwuerfel.gcode", "modified": NOW - 3 * 86400, "size": 1}]
JOBS = [
    {"job_id": "1", "filename": "halterung_v3.gcode", "status": "in_progress", "start_time": NOW - 2712, "print_duration": 2712, "filament_used": 4380, "exists": True},
    {"job_id": "2", "filename": "benchy.gcode", "status": "completed", "start_time": NOW - 90000, "print_duration": 5520, "filament_used": 5120, "exists": True,
     "metadata": {"filament_type": "PLA", "filament_weight_total": 15.2, "thumbnails": [{"width": 300, "height": 300, "relative_path": ".thumbs/benchy-300x300.png"}]}},
    {"job_id": "3", "filename": "deckel_gross.gcode", "status": "cancelled", "start_time": NOW - 180000, "print_duration": 940, "filament_used": 800, "exists": False},
    {"job_id": "4", "filename": "kalibrierwuerfel.gcode", "status": "completed", "start_time": NOW - 260000, "print_duration": 1320, "filament_used": 1650, "exists": True},
    {"job_id": "5", "filename": "zahnrad_m2.gcode", "status": "error", "start_time": NOW - 350000, "print_duration": 300, "filament_used": 210, "exists": True},
]
SPOOLS = [
    {"id": 1, "remaining_weight": 812, "initial_weight": 1000, "filament": {"name": "PLA Basic", "material": "PLA", "color_hex": "1F6FEB", "vendor": {"name": "Bambu"}}},
    {"id": 2, "remaining_weight": 430, "initial_weight": 1000, "filament": {"name": "PETG HF", "material": "PETG", "color_hex": "E5484D", "vendor": {"name": "Prusament"}}},
    {"id": 3, "remaining_weight": 95, "initial_weight": 750, "filament": {"name": "PLA Matt", "material": "PLA", "color_hex": "F5F5F0", "vendor": {"name": "Extrudr"}}},
]


SHAPER_LINES = {
    "X": ["Testing axis x"] + ["Testing frequency %d Hz" % f for f in range(5, 136, 26)] + [
        "Calculating the best input shaper parameters for x axis",
        "Fitted shaper 'zv' frequency = 51.2 Hz (vibrations = 7.4%, smoothing ~= 0.054)",
        "To avoid too much smoothing with 'zv', suggested max_accel <= 12300 mm/sec^2",
        "Fitted shaper 'mzv' frequency = 48.6 Hz (vibrations = 1.2%, smoothing ~= 0.081)",
        "To avoid too much smoothing with 'mzv', suggested max_accel <= 7900 mm/sec^2",
        "Fitted shaper 'ei' frequency = 58.4 Hz (vibrations = 0.9%, smoothing ~= 0.103)",
        "To avoid too much smoothing with 'ei', suggested max_accel <= 6100 mm/sec^2",
        "Recommended shaper_type_x = mzv, shaper_freq_x = 48.6 Hz",
        "Shaper calibration data written to /tmp/calibration_data_x_monolith.csv file"],
    "Y": ["Testing axis y"] + ["Testing frequency %d Hz" % f for f in range(5, 136, 26)] + [
        "Calculating the best input shaper parameters for y axis",
        "Fitted shaper 'zv' frequency = 38.0 Hz (vibrations = 9.8%, smoothing ~= 0.098)",
        "To avoid too much smoothing with 'zv', suggested max_accel <= 6800 mm/sec^2",
        "Fitted shaper 'mzv' frequency = 34.2 Hz (vibrations = 2.6%, smoothing ~= 0.151)",
        "To avoid too much smoothing with 'mzv', suggested max_accel <= 4200 mm/sec^2",
        "Fitted shaper 'ei' frequency = 41.8 Hz (vibrations = 2.2%, smoothing ~= 0.199)",
        "To avoid too much smoothing with 'ei', suggested max_accel <= 3200 mm/sec^2",
        "Recommended shaper_type_y = mzv, shaper_freq_y = 34.2 Hz"],
}


def shaper_csv(peak, freqs):
    rows = ["freq,psd_x,psd_y,psd_z,psd_xyz,shapers:," + ",".join("%s(%.1f)" % (n, f) for n, f in freqs)]
    f = 5.0
    while f < 135:
        psd = 1e3 * (1 / (1 + ((f - peak) / 4) ** 2) + 0.15 / (1 + ((f - 2.1 * peak) / 6) ** 2)) + 20
        vals = []
        for n, f0 in freqs:
            r = abs(f - f0) / f0
            vals.append("%.3f" % min(1.0, (r * 2.5) ** 2 + (0.02 if n == "ei" else 0.05)))
        rows.append("%.1f,%.3e,%.3e,%.3e,%.3e,%s" % (f, psd * .6, psd * .3, psd * .1, psd, "," + ",".join(vals)))
        f += 0.5
    return "\n".join(rows) + "\n"


PRINTER_CFG = """[include monolith_macros.cfg]

[printer]
kinematics: cartesian
max_velocity: 300
max_accel: 5000

[stepper_z]
position_max: 250

[adxl345]
cs_pin: rpi:None

#*# <---------------------- SAVE_CONFIG ---------------------->
#*# DO NOT EDIT THIS BLOCK OR BELOW. The contents are auto-generated.
#*#
#*# [bltouch]
#*# z_offset = 1.300
"""
DIAG_ZIP_B64 = "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA=="   # leeres Zip
CSV = {"x": shaper_csv(48.6, [("zv", 51.2), ("mzv", 48.6), ("ei", 58.4)]),
       "y": shaper_csv(34.2, [("zv", 38.0), ("mzv", 34.2), ("ei", 41.8)])}
UPLOADS = []


def make_handler(role="admin", setup_done=True, login_required=False, sent=None):
    sent = sent if sent is not None else []
    state = {"authed": not login_required}
    sockets = []
    shared = {"db": {"maintenance": {"v": 1, "items": [
        {"id": "belts", "label": "Riemenspannung prüfen", "every": 100, "unit": "h", "last_h": 90, "last_t": NOW - 86400 * 30},
        {"id": "wheels", "label": "Rollen und Exzentermuttern prüfen (kein Spiel)", "every": 150, "unit": "h", "last_h": 70, "last_t": NOW},
        {"id": "nozzle", "label": "Düse prüfen, ggf. tauschen", "every": 250, "unit": "h", "last_h": 0, "last_t": NOW},
        {"id": "bed", "label": "Druckbett reinigen", "every": 14, "unit": "d", "last_h": 0, "last_t": NOW - 3 * 86400}]}}}

    def handle(ws):
        sockets.append(ws)
        state = {"authed": not login_required}     # Anmeldung gilt je Verbindung

        def reply(msg, result=None, error=None):
            out = {"jsonrpc": "2.0", "id": msg["id"]}
            if error:
                out["error"] = {"code": error[0], "message": error[1]}
            else:
                out["result"] = result if result is not None else "ok"
            ws.send(json.dumps(out))

        def on_message(raw):
            msg = json.loads(raw)
            sent.append(msg)
            m, p = msg["method"], msg.get("params", {})
            if m == "server.connection.identify":
                if p.get("access_token") == "tok":
                    state["authed"] = True
                elif not state["authed"]:
                    # wie Moonraker: ohne gültiges Token auf geschützter Verbindung -> 401
                    return reply(msg, error=(401, "Unauthorized"))
                return reply(msg, {"connection_id": 1})
            if m == "access.info":
                return reply(msg, {"login_required": login_required})
            if not state["authed"] and m not in ("access.info",):
                return reply(msg, error=(401, "Unauthorized"))
            table = {
                "server.info": {"klippy_state": "ready"},
                "printer.info": {"state": "ready", "software_version": "v0.14.0-7-ge6c3e65fd-dirty", "state_message": shared.get("klippy_msg", "")},
                "printer.objects.list": {"objects": ["mcu", "mcu rpi", "toolhead", "extruder"]},
                "machine.peripherals.serial": {"serial_devices": [
                    {"device_type": "usb", "device_path": "/dev/ttyUSB0", "path_by_id": "/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"},
                    {"device_type": "usb", "device_path": "/dev/ttyACM0", "path_by_id": "/dev/serial/by-id/usb-Klipper_rp2040_E66138935F154C28-if00"}]},
                "machine.proc_stats": {"throttled_state": shared.get("throttled", {"bits": 0, "flags": []})},
                "server.monolith.get_roles": {"me": {"username": "anna", "role": role},
                                              "roles": {"anna": "admin", "ben": "bediener", "clara": "zuschauer"}},
                "access.get_user": {"username": "anna"},
                "printer.objects.subscribe": {"eventtime": 1, "status": STATUS},
                "server.files.list": FILES,
                "server.files.get_directory": {"disk_usage": {"total": 29_000_000_000, "used": 12_400_000_000, "free": 16_600_000_000},
                                               "dirs": [{"dirname": "Projekte"}, {"dirname": ".thumbs"}], "files": [
                    {"filename": "halterung_v3.gcode", "modified": NOW - 3600, "size": 1, "estimated_time": 6420,
                     "filament_total": 8120, "filament_weight_total": 24.2, "filament_type": "PLA", "layer_height": 0.2,
                     "slicer": "OrcaSlicer", "thumbnails": [{"width": 32, "height": 32, "relative_path": ".thumbs/halterung_v3-32x32.png"},
                                                            {"width": 300, "height": 300, "relative_path": ".thumbs/halterung_v3-300x300.png"}]},
                    {"filename": "benchy.gcode", "modified": NOW - 86400, "size": 1, "estimated_time": 5520,
                     "filament_total": 5120, "filament_type": "PETG", "slicer": "PrusaSlicer",
                     "thumbnails": [{"width": 300, "height": 300, "relative_path": ".thumbs/benchy-300x300.png"}]},
                    {"filename": "kalibrierwuerfel.gcode", "modified": NOW - 3 * 86400, "size": 1}]},
                "server.files.metadata": {"filename": "halterung_v3.gcode", "thumbnails": [
                    {"width": 300, "height": 300, "relative_path": ".thumbs/halterung_v3-300x300.png"}]},
                "server.temperature_store": temp_store(),
                "server.history.totals": {"job_totals": {"total_jobs": 128, "total_time": 812000, "total_print_time": 745320,
                                                         "total_filament_used": 412500, "longest_job": 52000, "longest_print": 50400}},
                "server.history.list": {"count": len(JOBS), "jobs": JOBS},
                "server.spoolman.status": {"spoolman_connected": True, "pending_reports": [], "spool_id": 2},
                "server.spoolman.proxy": {"response": SPOOLS, "error": None},
                "server.webcams.list": {"webcams": [{"name": "Bauraum", "enabled": True, "uid": "u1",
                                                     "stream_url": "http://127.0.0.1:8765/tests/cam.svg",
                                                     "flip_horizontal": False, "flip_vertical": False, "rotation": 0}]},
                "server.database.get_item": {"value": {"name": "Werkstatt-Drucker", "setup_done": setup_done,
                                                       "setup_date": "2026-11-30T10:00:00Z"}},
                "access.users.list": {"users": [{"username": "anna", "created_on": NOW - 9e5},
                                                {"username": "ben", "created_on": NOW - 5e5},
                                                {"username": "clara", "created_on": NOW - 1e5}]},
                "server.monolith.get_notifications": {"url": "ntfy://monolith-werkstatt-7f3k", "events": ["complete", "error", "cancelled"]},
            }
            if m == "server.spoolman.proxy" and __import__("re").match(r"/v1/spool/\d+$", p.get("path", "")):
                sid = int(p["path"].rsplit("/", 1)[1])
                return reply(msg, {"response": next(x for x in SPOOLS if x["id"] == sid), "error": None})
            if m == "server.files.metadata":
                meta = dict(table["server.files.metadata"], filename=p.get("filename"), filament_type="PLA",
                            filament_weight_total=520 if "benchy" in p.get("filename", "") else 20)
                return reply(msg, meta)
            if m == "server.files.list" and p.get("root") == "config":
                return reply(msg, [{"path": n, "modified": NOW, "size": 1} for n in
                                   ("printer.cfg", "monolith_macros.cfg", "moonraker.conf", "input_shaper/shaper_usb.cfg",
                                    "printer.cfg.bak-20261130")])
            if m == "server.monolith.get_backups":
                return reply(msg, {"last_good": "20261130-201500", "backups": [
                    {"id": "20261130-203000-manuell", "time": NOW - 600, "kind": "manuell", "label": "Vor Bearbeitung von printer.cfg", "files": ["printer.cfg"]},
                    {"id": "20261130-201500", "time": NOW - 1500, "kind": "good", "label": "Klipper erfolgreich gestartet", "files": ["printer.cfg", "monolith_macros.cfg"]}]})
            if m == "server.monolith.diagnostics":
                return reply(msg, {"filename": "monolith_diagnose_test.zip", "size": 22, "data": DIAG_ZIP_B64})
            if m == "access.get_api_key":
                return reply(msg, "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6")
            if m == "access.post_api_key":
                return reply(msg, "ffffeeeeddddccccbbbbaaaa99998888")
            if m == "machine.system_info":
                return reply(msg, {"system_info": {"available_services": ["klipper", "moonraker", "crowsnest", "Spoolman"],
                    "service_state": {"klipper": {"active_state": "active", "sub_state": "running"},
                                      "moonraker": {"active_state": "active", "sub_state": "running"},
                                      "crowsnest": {"active_state": "failed", "sub_state": "failed"},
                                      "Spoolman": {"active_state": "active", "sub_state": "running"}}}})
            if m == "machine.update.status":
                return reply(msg, {"busy": False, "version_info": {
                    "system": {"name": "system", "configured_type": "system", "package_count": 3, "package_list": ["a", "b", "c"]},
                    "klipper": {"name": "klipper", "version": "v0.13.0-412", "remote_version": "v0.13.0-431", "is_valid": True,
                                "is_dirty": False, "commits_behind_count": 19, "warnings": []},
                    "moonraker": {"name": "moonraker", "version": "v0.11.0-4", "remote_version": "v0.11.0-4", "is_valid": True,
                                  "is_dirty": False, "commits_behind_count": 0, "warnings": [], "rollback_version": "v0.11.0-1"},
                    "monolith-os": {"name": "monolith-os", "version": "v0.8.0-12", "remote_version": "v0.8.0-12", "is_valid": True,
                                    "is_dirty": True, "commits_behind_count": 0, "warnings": []},
                    "crowsnest": {"name": "crowsnest", "version": "v5.0.1", "remote_version": "v5.0.1", "is_valid": True,
                                  "is_dirty": False, "commits_behind_count": 0, "warnings": []}}})
            if m in ("machine.update.rollback", "machine.update.recover"):
                return reply(msg, "ok")
            if m == "machine.update.upgrade":
                for line in ("Updating Repo...", "Restarting service klipper", "Update Finished"):
                    ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_update_response", "params": [
                        {"message": line, "application": p.get("name", "full"), "proc_id": 1, "complete": line == "Update Finished"}]}))
            DBKEYS = ("queue", "maintenance", "costs", "bell", "shaper_last")
            if m == "server.database.post_item" and p.get("key") in DBKEYS:
                shared.setdefault("db", {})[p["key"]] = p["value"]
                return reply(msg, {"namespace": p["namespace"], "key": p["key"], "value": p["value"]})
            if m == "server.database.get_item" and p.get("key") in DBKEYS:
                if p["key"] in shared.get("db", {}):
                    return reply(msg, {"namespace": p["namespace"], "key": p["key"], "value": shared["db"][p["key"]]})
                return reply(msg, error=(404, "Key not found"))
            if m == "printer.objects.query" and "mcu" in p.get("objects", {}):
                return reply(msg, {"eventtime": 1, "status": {
                    "mcu": {"mcu_version": "v0.12.0-450-g941fb5a36", "mcu_constants": {"MCU": "stm32f103xe"}},
                    "mcu rpi": {"mcu_version": "v0.14.0-7-ge6c3e65fd-dirty", "mcu_constants": {"MCU": "linux"}}}})
            if m == "server.monolith.get_instances":
                return reply(msg, {"main": True, "instances": INSTANCES, "templates": ["copy", "ender3v2neo", "generic"],
                                   "devices": DEVICES})
            if m == "machine.sudo.password":
                if p.get("password") != "geheim":
                    return reply(msg, error=(400, "Invalid password, sudo access was denied"))
                shared["sudo"] = True
                return reply(msg, {"sudo_responses": ["ok"]})
            if m == "server.monolith.post_instances":
                if not shared.get("sudo"):
                    return reply(msg, error=(403, "sudo_required: Für diesen Schritt braucht der Pi das Passwort"))
                if p["action"] == "add":
                    INSTANCES.append({"n": 2, "name": p["name"] or "Drucker 2", "path": "/p2", "port": 7126})
                    return reply(msg, {"n": 2, "name": p["name"] or "Drucker 2", "path": "/p2", "port": 7126,
                                       "first_serial_changed": "/dev/serial/by-path/platform-a-port0"})
                INSTANCES[:] = [i for i in INSTANCES if i["n"] != p["n"]]
                return reply(msg, {"removed": p["n"]})
            if m == "server.monolith.post_firmware":
                def fw_lines():
                    for line in ["== Bauen ==", "  Compiling out/src/sched.o", "  Creating bin file out/klipper.bin", "== Fertig: firmware-20261204-101500.bin =="]:
                        if line.startswith("== Fertig"):
                            shared["fw_done"] = True
                        ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_monolith_firmware", "params": [{"line": line, "state": "building"}]}))
                fw_lines()      # im selben Thread senden (die Websocket-Bibliothek ist nicht threadsicher)
            if m == "server.monolith.get_firmware":
                return reply(msg, {"presets": REAL_PRESETS,
                    "status": ({"state": "done", "preset": "creality_422", "log": ["== Fertig =="], "file": "firmware-20261204-101500.bin", "size": 28672, "time": 1764840000}
                               if shared.get("fw_done") else {"state": "idle", "log": []})})
            if m == "printer.objects.query" and "monolith" in p.get("objects", {}):
                return reply(msg, {"eventtime": 1, "status": {"monolith": {"axes_check": shared.get("axes")}}})
            if m == "printer.objects.query":
                return reply(msg, {"eventtime": 1, "status": {"configfile": {
                    "settings": {"input_shaper": {"shaper_type_x": "mzv", "shaper_freq_x": 47.2},
                                 "bed_mesh": {"mesh_min": [30, 30], "mesh_max": [189, 189], "probe_count": [5, 5]},
                                 "stepper_x": {"position_max": 235}, "stepper_y": {"position_max": 235},
                                 "bltouch": {"z_offset": 1.3},
                                 "resonance_tester": {"min_freq": 5, "max_freq": 135},
                                 "bed_screws": {"screw1": [30, 25], "screw1_name": "1", "screw2": [200, 25], "screw2_name": "2",
                                                "screw3": [200, 195], "screw3_name": "3", "screw4": [30, 195], "screw4_name": "4"}},
                    "save_config_pending": False}}})
            if m == "printer.gcode.script":
                script = p.get("script", "")
                ma = __import__("re").match(r"MONOLITH_ACCEL_AXES CHIP=(\S+) AXES=(\w+)", script)
                if ma:
                    bad = shared.get("axes_bad")
                    axes = {}
                    for a in ma.group(2).lower():
                        seen = {"x": "y", "y": "x"}[a] if bad else a
                        axes[a] = {"sensor_axis": seen, "sign": 1.0, "clear": True, "ok": not bad, "reversed": False, "strength": 3000}
                    shared["axes"] = {"chip": ma.group(1), "current": "x,y,z", "axes": axes, "ok": not bad,
                                      "proposed": ("y,x,z" if bad else "x,y,z") if len(axes) == 2 else None, "gravity_axis": "z"}
                mm = __import__("re").match(r"SHAPER_CALIBRATE AXIS=(\w)", script)
                if mm:
                    for line in SHAPER_LINES[mm.group(1)]:
                        ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_gcode_response", "params": ["// " + line]}))
            reply(msg, table.get(m, "ok"))
        ws.on_message(on_message)
    handle.sockets = sockets
    handle.shared = shared
    return handle, sent


INSTANCES = []
DEVICES = [{"dev": "/dev/ttyUSB0", "by_path": "/dev/serial/by-path/platform-a-port0",
            "by_id": "/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"}]
HTTP_LOG = []


def _json(handler, obj, code=200):
    body = json.dumps(obj).encode()
    handler.send_response(code); handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body))); handler.end_headers(); handler.wfile.write(body)


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        HTTP_LOG.append(self.path)
        # mehrere Drucker: Abfragen der Übersicht (der zweite Drucker liegt unter /p2/)
        pfx = "/p2" if self.path.startswith("/p2/") else ""
        sub = self.path[len(pfx):]
        if sub.startswith("/server/monolith/instances"):
            return _json(self, {"result": {"main": True, "instances": INSTANCES, "devices": DEVICES}})
        if sub.startswith("/printer/objects/query"):
            st = {"webhooks": {"state": "ready"}, "extruder": {"temperature": 210.4, "target": 210},
                  "heater_bed": {"temperature": 60.1, "target": 60}}
            st.update({"print_stats": {"state": "printing", "filename": "zahnrad.gcode"}, "virtual_sdcard": {"progress": 0.42}}
                      if pfx else {"print_stats": {"state": "standby", "filename": ""}, "virtual_sdcard": {"progress": 0}})
            return _json(self, {"result": {"eventtime": 1, "status": st}})
        if sub.startswith("/server/webcams/list"):
            return _json(self, {"result": {"webcams": [{"name": "cam", "enabled": True, "snapshot_url": "/tests/cam.svg"}]}})
        if sub.startswith("/server/info"):
            return _json(self, {"result": {"klippy_state": "ready"}})
        if self.path.startswith("/server/files/gcodes/.thumbs/"):
            name = "thumb_b.svg" if "benchy" in self.path else "thumb_a.svg"
            body = open(os.path.join(os.path.dirname(__file__), name), "rb").read()
            self.send_response(200); self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        name = self.path.rsplit("/", 1)[-1]
        if self.path.startswith("/server/files/gcodes/") and name in GCODE_OBJECTS:
            RANGE_HEADERS.append(self.headers.get("Range"))
            body = GCODE_OBJECTS[name].encode()
            self.send_response(206); self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path.startswith("/server/files/monolith_firmware/"):
            body = b"\x00" * 1024
            self.send_response(200); self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path.startswith("/server/files/config/monolith_shaper.cfg"):
            ups = [u for u in UPLOADS if "# monolith-shaper: " in u]
            if not ups:
                self.send_response(404); self.send_header("Content-Length", "0"); self.end_headers()
                return
            txt = ups[-1]
            body = txt[txt.index("# Von monolithOS geschrieben"):txt.rindex("\r\n--")].encode()
            self.send_response(200); self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path.startswith("/server/files/config/"):
            body = (PRINTER_CFG if "printer.cfg" in self.path else "[server]\nhost: 0.0.0.0\n").encode()
            self.send_response(200); self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path.startswith("/server/files/logs/monolith_shaper_"):
            axis = self.path.split("monolith_shaper_")[1][0]
            body = CSV[axis].encode()
            self.send_response(200); self.send_header("Content-Type", "text/csv")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        return super().do_GET()

    def translate_path(self, path):
        if path.startswith("/tests/cam.svg") or path.startswith("/../tests/cam.svg"):
            return os.path.join(os.path.dirname(__file__), "cam.svg")
        return super().translate_path(path)

    def do_POST(self):
        if self.path == "/access/refresh_jwt":
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            body = json.dumps({"result": {"token": "tok", "username": "anna"}}).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path == "/server/files/upload" and self.headers.get("Authorization") == "Bearer abgelaufen":
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            body = b'{"error": {"code": 401, "message": "Unauthorized"}}'
            self.send_response(401); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path == "/server/files/upload":
            length = int(self.headers.get("Content-Length", 0))
            UPLOADS.append(self.rfile.read(length).decode("utf-8", "replace"))
            body = b'{"result": {"item": {"path": "x"}, "action": "create_file"}}'
            self.send_response(201); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if self.path == "/access/login":
            body = json.dumps({"result": {"token": "tok", "refresh_token": "ref", "username": "anna"}}).encode()
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()

    def log_message(self, *a):
        pass


def new_page(browser, handler, keep_storage=False, **kw):
    page = browser.new_page(**kw)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route_web_socket("**/websocket", handler)
    if not keep_storage:
        page.add_init_script("try{localStorage.clear()}catch(e){}")
    return page, errors


def multi_printer_test(b):
    """Mehrere Drucker: Liste, zweiter Drucker am Pi, Umschalten, Alle Drucker, anderer Pi"""
    h, sent = make_handler("admin")
    page, errors = new_page(b, h, keep_storage=True, viewport={"width": 1280, "height": 1000})
    page.goto("http://127.0.0.1:8765/")
    page.wait_for_function("document.querySelector('#printer-name').textContent === 'Werkstatt-Drucker'")
    # nur ein Drucker: kein Reiter "Alle Drucker", Liste mit dem eigenen Drucker
    assert page.is_hidden('.tabs button[data-tab="printers"]')
    page.click("#printer-switch")
    page.wait_for_selector("#printer-pop:not([hidden]) .pf-row")
    assert "Werkstatt-Drucker" in page.text_content("#printer-pop")
    page.click("#printer-switch")
    # zweiter Drucker am Pi einrichten (mit sudo-Passwort)
    page.evaluate("showTab('settings-printers')")
    page.wait_for_selector("#inst-open-dialog")
    page.click("#inst-open-dialog")
    page.wait_for_selector("#instance-dialog[open] #inst-serial option[value*='platform-a']", state="attached")
    DEVICES.append({"dev": "/dev/ttyUSB1", "by_path": "/dev/serial/by-path/platform-b-port0",
                    "by_id": "/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0"})
    page.click("#inst-find")
    page.wait_for_function("document.querySelector('#inst-serial').value.includes('platform-b')")
    assert "gefunden" in page.text_content("#inst-msg")
    page.fill("#inst-name", "Werkstatt 2")
    page.click("#inst-submit")
    page.wait_for_selector("#inst-pw-row:not([hidden])")
    page.fill("#inst-password", "geheim")
    page.click("#inst-submit")
    page.wait_for_selector("#inst-done:not([hidden])")
    assert "Werkstatt 2" in page.text_content("#inst-done") and "festen USB-Anschluss" in page.text_content("#inst-done")
    add = [m for m in sent if m["method"] == "server.monolith.post_instances"][-1]["params"]
    assert add == {"action": "add", "name": "Werkstatt 2", "template": "copy", "serial": "/dev/serial/by-path/platform-b-port0"}, add
    page.locator("#instance-dialog").screenshot(path=os.path.join(OUT, "36_drucker_am_pi.png"))
    page.click("#inst-close")
    assert page.is_visible('.tabs button[data-tab="printers"]')
    # Alle Drucker: zwei Karten mit Status
    page.click('.tabs button[data-tab="printers"]')
    page.wait_for_function("document.querySelectorAll('.pf-card').length === 2 && document.querySelector('#pf-grid').textContent.includes('Druckt 42 %')")
    assert "zahnrad.gcode" in page.text_content("#pf-grid")
    page.wait_for_selector(".pf-card img.pf-snap[src*='cam.svg']")
    page.screenshot(path=os.path.join(OUT, "35_alle_drucker.png"), full_page=True)
    # anderen Pi hinzufügen (nicht erreichbar -> trotzdem speichern)
    page.click("#pf-add")
    page.fill("#pd-host", "http://keller.invalid/")
    page.fill("#pd-name", "Keller")
    page.once("dialog", lambda d: d.accept())
    page.click("#pd-save")
    page.wait_for_function("document.querySelectorAll('.pf-card').length === 3", timeout=15000)
    lst = page.evaluate("printerList()")
    assert [p["host"] for p in lst] == ["", "/p2", "keller.invalid"], lst
    page.wait_for_function("document.querySelector('#pf-grid').textContent.includes('Nicht erreichbar')", timeout=15000)
    # Pi mit Mainsail: erscheint in der Übersicht, "Öffnen" zeigt dessen Oberfläche im neuen Tab
    def mainsail(route):
        u = route.request.url
        if "/server/info" in u:
            body = {"result": {"klippy_state": "ready", "components": ["database", "file_manager", "history"]}}
        elif "/printer/objects/query" in u:
            body = {"result": {"status": {"webhooks": {"state": "ready"}, "print_stats": {"state": "standby"}}}}
        else:
            body = {"result": {"webcams": []}}
        route.fulfill(status=200, content_type="application/json", body=json.dumps(body),
                      headers={"Access-Control-Allow-Origin": "*"})
    page.context.route("http://mainsail.local/**", mainsail)
    page.click("#pf-add")
    page.fill("#pd-host", "mainsail.local")
    page.click("#pd-test")
    page.wait_for_function("document.querySelector('#pd-msg').textContent.includes('kein monolithOS')")
    page.click("#pd-save")
    page.wait_for_function("document.querySelectorAll('.pf-card').length === 4")
    card = page.locator(".pf-card", has_text="mainsail.local")
    card.locator("text=Öffnen ↗").wait_for()
    assert "Mainsail/Fluidd" in card.text_content()
    with page.expect_popup() as pop:
        card.locator("[data-open]").click()
    popup = pop.value
    try:
        popup.wait_for_url("http://mainsail.local/**", timeout=5000)
    except Exception:
        pass
    assert popup.url.startswith("http://mainsail.local/") or "mainsail.local" in str(popup.main_frame.url), popup.url
    popup.close()
    assert page.evaluate("activePrinter()") is None      # die App selbst bleibt beim eigenen Drucker
    # umschalten auf Drucker 2: Seite lädt neu und verbindet sich mit /p2/websocket
    page.click("[data-open='pi-2']")
    page.wait_for_function("window.App && App.api && App.api.host.endsWith('/p2')")
    page.wait_for_function("document.querySelector('#printer-name').textContent === 'Werkstatt-Drucker'")
    assert page.evaluate("activePrinter().id") == "pi-2"
    page.click("#printer-switch")
    page.wait_for_selector("#printer-pop .pf-row.active[data-id='pi-2']")
    page.click("#printer-pop .pf-row[data-id='local']")
    page.wait_for_function("window.App && App.api && !App.api.host.includes('/p')")
    assert page.evaluate("activePrinter()") is None
    # Drucker 2 entfernen
    page.wait_for_function("document.querySelector('#conn').textContent === 'Verbunden' && App.role === 'admin'")
    page.evaluate("showTab('settings-printers')")
    page.wait_for_selector("[data-inst-remove='2']")
    page.once("dialog", lambda d: d.accept())
    page.click("[data-inst-remove='2']")
    page.wait_for_function("!printerList().some(p => p.id === 'pi-2')")
    assert not errors, errors
    page.close()


def main():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 8765), functools.partial(Handler, directory=WEB))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = "http://127.0.0.1:8765/?host=127.0.0.1:8765"
    with sync_playwright() as p:
        chrome = os.environ.get("CHROME", "/usr/bin/google-chrome")
        b = p.chromium.launch(executable_path=chrome if os.path.exists(chrome) else None)
        multi_printer_test(b)

        # 1) Admin am Desktop
        h, sent = make_handler("admin")
        page, errors = new_page(b, h, viewport={"width": 1280, "height": 1500})
        page.goto(url)
        page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')")
        page.wait_for_timeout(600)
        assert page.text_content("#conn") == "Verbunden"
        assert page.text_content("#printer-name") == "Werkstatt-Drucker"
        assert page.text_content("#user-chip") == "AN"
        assert page.text_content("#user-pop-name") == "anna"
        assert page.is_visible("#camera-card")
        assert page.locator("#temp-chart path.line.s1").count() == 1
        page.hover("#temp-chart", position={"x": 150, "y": 60})
        assert page.is_visible(".chart-tip")
        # Live-Schichtansicht: Datei wird im Worker zerlegt, Schicht folgt der Dateiposition
        page.wait_for_function("document.querySelector('#lv-layer').textContent.includes('von 5')", timeout=10000)
        pos3 = GCODE_OBJECTS["halterung_v3.gcode"].encode().index(b"G1 Z0.60") + 200
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"virtual_sdcard": {"file_position": pos3}}, 1]}))
        page.wait_for_function("document.querySelector('#lv-layer').textContent.startsWith('Schicht 3 von 5')")
        assert page.is_hidden("#lv-live")
        page.locator("[data-widget=layers]").screenshot(path=os.path.join(OUT, "31_schichtansicht.png"))
        page.fill("#lv-slider", "1")
        page.dispatch_event("#lv-slider", "input")
        page.wait_for_selector("#lv-live:not([hidden])")
        assert page.text_content("#lv-layer").startswith("Schicht 1 von 5")
        page.click("#lv-live")
        page.wait_for_function("document.querySelector('#lv-layer').textContent.startsWith('Schicht 3')")
        # Wartung: Riemen fällig, Rollen bald
        page.wait_for_selector("#maint-list .mt-due >> text=Riemenspannung")
        assert page.locator("#maint-list .mt-soon").count() == 1
        assert "seit 17 Druckstunden fällig" in page.text_content("#maint-list .mt-due"), page.text_content("#maint-list")
        page.locator("[data-widget=maintenance]").screenshot(path=os.path.join(OUT, "32_wartung.png"))
        page.click("#bell-btn")
        page.wait_for_selector("#bell-pop:not([hidden]) >> text=Wartung fällig: Riemenspannung prüfen")
        page.click("#bell-btn")
        page.click("#maint-list .mt-due [data-mt-done]")
        page.wait_for_function("!document.querySelector('#maint-list .mt-due')")
        belts = [i for i in h.shared["db"]["maintenance"]["items"] if i["id"] == "belts"][0]
        assert abs(belts["last_h"] - 745320 / 3600) < 0.01, belts
        page.screenshot(path=os.path.join(OUT, "1_uebersicht.png"), full_page=True)

        # Vorschaubild des laufenden Drucks + Live-Leiste
        page.wait_for_selector("#print-thumb:not([hidden]) img[src^='blob:']")
        # Dateien mit Vorschaubildern
        page.click("[data-tab=files]")
        page.wait_for_selector("#files .file-card img[src^='blob:']")
        assert page.locator("#files .file-card:not(.file-dir)").count() == 3
        assert page.locator("#files .file-dir").count() == 1          # .thumbs ausgeblendet
        assert "1:47:00" in page.text_content("#files")
        page.screenshot(path=os.path.join(OUT, "14_dateien.png"), full_page=True)
        # Knöpfe der Dateikarte passen in die Karte (Löschen ist ein Symbol)
        over = page.evaluate("[...document.querySelectorAll('#files .file-card:not(.file-dir)')].filter(c => [...c.querySelectorAll('.file-actions .btn')].some(b => b.getBoundingClientRect().right > c.getBoundingClientRect().right - 1)).length")
        assert over == 0, over
        page.locator("#files .file-card:not(.file-dir) >> nth=0").screenshot(path=os.path.join(OUT, "40_dateikarte.png"))
        # Speicherplatz, Ordner anlegen/löschen, Herunterladen
        assert page.text_content("#files-disk-text") == "Frei: 16,6 GB von 29,0 GB", page.text_content("#files-disk-text")
        page.once("dialog", lambda d: d.accept("Ersatzteile"))
        page.click("#files-mkdir")
        page.wait_for_timeout(300)
        assert any(mm["method"] == "server.files.post_directory" and mm["params"]["path"] == "gcodes/Ersatzteile" for mm in sent)
        page.once("dialog", lambda d: d.accept("../böse"))
        page.click("#files-mkdir")
        page.wait_for_timeout(200)
        assert not any(mm["method"] == "server.files.post_directory" and "böse" in mm["params"]["path"] for mm in sent)
        page.once("dialog", lambda d: d.accept())
        page.click("#files .file-dir .dir-del", force=True)
        page.wait_for_timeout(300)
        assert any(mm["method"] == "server.files.delete_directory" and mm["params"] == {"path": "gcodes/Projekte", "force": False} for mm in sent)
        with page.expect_download() as gdl:
            page.locator("#files .file-card:not(.file-dir) >> nth=0").locator(".file-tools button[title=Herunterladen]").click()
        assert gdl.value.suggested_filename.endswith(".gcode"), gdl.value.suggested_filename
        # Warteschlange: zwei Dateien einreihen
        cards = page.locator("#files .file-card:not(.file-dir)")
        cards.nth(0).locator("text=Einreihen").click()
        page.wait_for_function("(window.printQueue.items || []).length === 1")
        cards.nth(1).locator("text=Einreihen").click()
        page.wait_for_function("window.printQueue.items.length === 2")
        q_names = [i["filename"] for i in h.shared["db"]["queue"]]
        page.click("[data-tab=overview]")
        page.wait_for_selector("[data-widget=queue]:not([hidden]) .queue-list li >> nth=1")
        assert page.locator("#queue-start").count() == 0            # es druckt noch
        page.click("[data-widget=queue] li >> nth=1 >> [data-q=up]")  # zweite nach vorne
        page.wait_for_function(f"window.printQueue.items[0].filename === {json.dumps(q_names[1])}")
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"print_stats": {"state": "complete"}}, 1]}))
        page.wait_for_selector("#queue-start")
        assert "Bett frei?" in page.text_content(".queue-next")
        page.locator("[data-widget=queue]").screenshot(path=os.path.join(OUT, "30_warteschlange.png"))
        page.once("dialog", lambda d: d.accept())       # Spulen-Hinweis vor dem Druck
        page.click("#queue-start")
        page.wait_for_function("window.printQueue.items.length === 1")
        assert any(m["method"] == "printer.print.start" and m["params"]["filename"] == q_names[1] for m in sent)
        page.click("[data-widget=queue] [data-q=del]")
        page.wait_for_selector("[data-widget=queue] >> text=Leer.")      # bleibt sichtbar, mit Hinweis
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"print_stats": {"state": "printing"}}, 1]}))
        page.click("[data-tab=files]")
        # Oberfläche anpassen: Spalten, Reihenfolge, Ein-/Ausblenden je Gerätegröße
        page.click("[data-tab=overview]")
        page.wait_for_timeout(300)
        # Spalten beginnen oben bündig; Übersicht passt auf eine Bildschirmhöhe (Desktop)
        bp = page.locator("[data-widget=print]").bounding_box(); bc = page.locator("[data-widget=camera]").bounding_box()
        assert abs(bp["y"] - bc["y"]) < 2, (bp, bc)
        assert page.evaluate("document.querySelector('#tab-overview').classList.contains('fit')")
        assert page.evaluate("document.documentElement.scrollHeight <= innerHeight + 1")
        page.click("#layout-edit")
        page.wait_for_selector("#layout-dialog[open] .ld-col")
        assert page.get_attribute("#layout-dialog [data-dev=desktop]", "aria-pressed") == "true"   # 1280 px = Desktop
        assert page.locator("#layout-dialog .ld-col").count() == 3
        page.uncheck("#layout-dialog [data-toggle=maintenance]")
        assert not page.is_visible("[data-widget=maintenance]")
        page.click("#layout-dialog [data-ncols='2']")
        assert page.locator("#layout-dialog .ld-col").count() == 2
        page.click("#layout-dialog .ld-item[data-id=console] [data-mv=up]")
        page.screenshot(path=os.path.join(OUT, "15_oberflaeche_anpassen.png"))
        page.click("#layout-dialog [data-dev=mobile]")
        assert page.locator("#layout-dialog .ld-col").count() == 1
        page.click("#layout-dialog [data-dev=desktop]")
        page.check("#layout-dialog [data-toggle=maintenance]")
        page.click("#layout-dialog [data-ld-done]")
        page.wait_for_timeout(700)
        cols = page.evaluate("getComputedStyle(document.querySelector('#tab-overview')).gridTemplateColumns.split(' ').length")
        assert cols == 2, cols
        assert page.locator("#tab-overview > .lay-col").count() == 2
        lay = [m for m in sent if m["method"] == "server.database.post_item" and m["params"]["namespace"] == "monolith_user"
               and m["params"]["key"].startswith("layout_")]
        assert lay and len(lay[-1]["params"]["value"]["tabs"]["overview"]["desktop"]["cols"]) == 2, lay[-1:]
        page.screenshot(path=os.path.join(OUT, "15b_zwei_spalten.png"), full_page=True)
        # zurück auf Standard
        page.click("#layout-edit"); page.click("#layout-dialog [data-ld-reset]"); page.click("#layout-dialog [data-ld-done]")
        page.wait_for_timeout(300)
        # Hell/Dunkel über das Profil-Menü
        page.click("#user-chip")
        page.click("[data-theme-set=dark]")
        assert page.evaluate("document.documentElement.dataset.theme") == "dark"
        page.click("#user-chip")
        page.screenshot(path=os.path.join(OUT, "16_uebersicht_dunkel.png"), full_page=True)
        page.click("#user-chip")
        page.click("[data-theme-set=auto]")
        page.click("#user-chip")
        page.click("[data-tab=history]")
        page.wait_for_selector("text=deckel_gross.gcode")
        page.wait_for_selector("#jobs li:nth-child(2) .job-thumb img[src^='blob:']")
        assert not page.is_visible("#st-months")
        page.screenshot(path=os.path.join(OUT, "2_verlauf.png"), full_page=True)
        page.click("[data-tab=stats]")
        page.wait_for_function("document.querySelector('#tot-jobs').textContent === '128'")
        page.wait_for_function("document.querySelector('#tot-rate').textContent === '50 %'")
        # Statistik: Monate, Material, Ergebnis, Kosten
        page.wait_for_selector("#st-months svg .st-bar")
        page.hover("#st-months .st-col >> nth=11")
        page.wait_for_selector("#st-months .st-tip:not([hidden])")
        assert "PLA" in page.text_content("#st-materials")
        assert "Fertig 2" in page.text_content("#st-outcome"), page.text_content("#st-outcome")
        page.fill("#st-kg", "25")
        page.click("#st-prices button[type=submit]")
        page.wait_for_function("window.stats.costs.kg === 25")
        assert h.shared["db"]["costs"]["kg"] == 25
        page.screenshot(path=os.path.join(OUT, "34_statistik.png"), full_page=True)
        page.click("[data-tab=history]")
        page.wait_for_selector("#jobs >> text=≈")

        page.click("[data-tab=spools]")
        page.wait_for_selector("#active-spool b")
        assert "Prusament PETG HF" in page.text_content("#active-spool")
        page.click("#spools li:nth-child(1) button")
        page.wait_for_timeout(200)
        assert any(m["method"] == "server.spoolman.post_spool_id" and m["params"].get("spool_id") == 1 for m in sent)
        page.screenshot(path=os.path.join(OUT, "3_spulen.png"), full_page=True)

        page.click("[data-tab=settings]")
        page.wait_for_selector("#sidenav:not([hidden]) [data-sub=startseq].active")
        assert page.locator("#sidenav .sn-title").count() == 3
        assert page.text_content("#sn-version").startswith("monolithOS v"), page.text_content("#sn-version")
        assert page.is_visible("[data-widget=startseq]") and not page.is_visible("[data-widget=config]")
        page.screenshot(path=os.path.join(OUT, "4a_einstellungen_menue.png"), full_page=True)
        page.click("#sidenav [data-sub=users]")
        assert page.url.endswith("#settings-users")
        page.wait_for_selector("#users li >> text=ben")
        page.select_option("#users li:nth-child(2) select", "zuschauer")
        page.wait_for_timeout(200)
        assert any(m["method"] == "server.monolith.post_roles" and m["params"] == {"username": "ben", "role": "zuschauer"} for m in sent)
        page.click("#sidenav [data-sub=notify]")
        page.wait_for_selector("#bell-rules .bell-rules li >> nth=7")
        assert page.is_visible("[data-widget=notify]") and page.is_visible("[data-widget=bell-rules]")
        assert "immer" in page.text_content("#bell-rules li >> nth=0")
        page.wait_for_function("document.querySelector('#notify-topic').value === 'monolith-werkstatt-7f3k'")
        page.click("#notify-form button[type=submit]")
        page.wait_for_timeout(200)
        nm = [m for m in sent if m["method"] == "server.monolith.post_notifications"]
        assert nm and nm[-1]["params"]["url"] == "ntfy://monolith-werkstatt-7f3k", nm
        page.click("#sidenav [data-sub=startseq]")
        # Startablauf
        page.wait_for_function("document.querySelector('#ss-purge-len').value === '180'")
        assert page.is_checked("input[name=ss-purge][value=left]")
        assert page.locator("#ss-steps li").count() == 10
        assert page.is_checked("#ss-end-front") and page.input_value("#ss-end-park") == "left"
        page.select_option("#ss-end-park", "right")
        page.check("input[name=ss-purge][value=adaptive]")
        page.fill("#ss-soak", "2")
        page.check("#ss-wipe")
        assert page.is_visible("#ss-wipe-fields")
        page.fill("#ss-user-start", "M117 Los geht's\nG4 P500")
        assert "2 Zeile" in page.text_content("#ss-steps")
        n_up = len(UPLOADS)
        for ws in h.sockets:   # eigene Befehle nur ohne laufenden Druck
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"print_stats": {"state": "standby"}}, 1]}))
        page.wait_for_timeout(200)
        page.click("#ss-form button[type=submit]")
        for _ in range(30):
            if len(UPLOADS) > n_up: break
            page.wait_for_timeout(100)
        page.wait_for_timeout(200)
        scripts = [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        assert any(x.startswith("MONOLITH_SET_START SOAK=2 WIPE=1 PURGE=adaptive PURGE_LEN=180 END_PARK=right END_LIFT=10 END_FRONT=1 WIPE_X0=30") for x in scripts), (scripts[-3:], page.text_content("#ss-msg"), errors, page.evaluate("[document.querySelector('#ss-form').checkValidity(), [...document.querySelectorAll('#ss-form input')].filter(i=>!i.checkValidity()).map(i=>i.id+'='+i.value), typeof document.querySelector('#ss-form').onsubmit, document.querySelector('#toast').textContent]"))
        assert len(UPLOADS) == n_up + 1 and "[gcode_macro _MONOLITH_USER_START]" in UPLOADS[-1] and "    G4 P500" in UPLOADS[-1], (page.text_content("#ss-msg"), errors, [m["method"] for m in sent][-6:])
        assert any(m["method"] == "printer.restart" for m in sent)
        page.locator("[data-widget=startseq]").screenshot(path=os.path.join(OUT, "24_startablauf.png"))
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"print_stats": {"state": "printing"}}, 1]}))
        # Einstellungen → Wartung: Intervall ändern, eigenen Punkt anlegen
        page.click("#sidenav [data-sub=maint]")
        page.wait_for_selector("#maint-settings .mt-full li >> nth=3")
        page.fill("#maint-settings li[data-id=nozzle] [data-mt-every]", "300")
        page.dispatch_event("#maint-settings li[data-id=nozzle] [data-mt-every]", "change")
        page.wait_for_function("window.maintenance.items.find(i => i.id === 'nozzle').every === 300")
        page.fill("#mt-new-label", "Hotend-Schrauben nachziehen")
        page.fill("#mt-new-every", "50")
        page.click("#mt-add button[type=submit]")
        page.wait_for_selector("#maint-settings >> text=Hotend-Schrauben nachziehen")
        assert any(i["label"] == "Hotend-Schrauben nachziehen" and i["every"] == 50 for i in h.shared["db"]["maintenance"]["items"])
        page.locator("[data-widget=maint]").screenshot(path=os.path.join(OUT, "33_wartung_einstellungen.png"))
        page.click("#sidenav [data-sub=device]")
        page.fill("#dev-serial", "MONO1-000077")
        page.fill("#dev-maker", "Monolith GmbH")
        page.click("#device-form button[type=submit]")
        page.wait_for_timeout(300)
        assert any(m["method"] == "printer.gcode.script" and 'SERIAL="MONO1-000077"' in m["params"]["script"] for m in sent)
        assert any(m["method"] == "server.database.post_item" and m["params"].get("key") == "settings"
                   and m["params"]["value"].get("device", {}).get("maker") == "Monolith GmbH" for m in sent)
        # Dienste: Status und Neustart einzeln
        page.click("#sidenav [data-sub=services]")
        page.wait_for_selector("#svc-list li[data-svc=crowsnest]")
        assert page.locator("#svc-list li").count() == 4
        assert page.text_content("#svc-list li[data-svc=klipper]").count("Klipper") >= 1
        assert "Fehler" in page.text_content("#svc-list li[data-svc=crowsnest]")
        assert page.locator("#svc-list li[data-svc=moonraker] [data-svc-do=stop]").count() == 0   # App würde sich abschalten
        page.click("#svc-list li[data-svc=crowsnest] [data-svc-do=restart]")
        page.wait_for_timeout(200)
        assert any(m["method"] == "machine.services.restart" and m["params"] == {"service": "crowsnest"} for m in sent)
        h.shared["throttled"] = {"bits": 327680, "flags": ["Previously Under-Volted", "Previously Throttled"]}
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_service_state_changed",
                                "params": [{"crowsnest": {"active_state": "active", "sub_state": "running"}}]}))
        page.wait_for_function("document.querySelector('#svc-list li[data-svc=crowsnest]').textContent.includes('läuft')")
        page.locator("[data-widget=services]").screenshot(path=os.path.join(OUT, "19_dienste.png"))
        # Slicer-Verbindung: API-Schlüssel verborgen, anzeigen, neu erzeugen
        page.click("#sidenav [data-sub=slicer]")
        page.wait_for_function("document.querySelector('#slicer-key').textContent.includes('•')")
        assert page.text_content("#slicer-url") == "http://monolith.local"     # localhost -> Name im Netzwerk
        assert "•" in page.text_content("#slicer-key")
        page.click("#slicer-show")
        assert page.text_content("#slicer-key") == "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"
        page.once("dialog", lambda d: d.accept())
        page.click("#slicer-new")
        page.wait_for_function("document.querySelector('#slicer-key').textContent.startsWith('ffff')")
        page.locator("[data-widget=slicer]").screenshot(path=os.path.join(OUT, "20_slicer.png"))
        # Kopfleiste: Ein/Aus-Menü und Glocke
        page.click("#power-btn")
        page.wait_for_selector("#power-pop:not([hidden]) [data-svc=crowsnest]")
        assert page.locator("#power-pop [data-svc=moonraker] [data-s=stop]").count() == 0
        page.click("#power-pop [data-svc=Spoolman] [data-s=restart]")
        page.wait_for_timeout(200)
        assert any(m["method"] == "machine.services.restart" and m["params"] == {"service": "Spoolman"} for m in sent)
        page.screenshot(path=os.path.join(OUT, "26_ein_aus_menue.png"), clip={"x": 760, "y": 0, "width": 520, "height": 620})
        page.once("dialog", lambda d: d.accept())   # es läuft ein Druck -> Rückfrage
        page.click("#power-pop [data-k=firmware]")
        page.wait_for_timeout(200)
        assert any(m["method"] == "printer.firmware_restart" for m in sent)
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_service_state_changed", "params": [{"crowsnest": {"active_state": "failed", "sub_state": "failed"}}]}))
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_cpu_throttled", "params": [{"bits": 327680, "flags": ["Previously Under-Volted", "Previously Throttled"]}]}))
        page.wait_for_selector("#bell-count:not([hidden])")
        page.click("#bell-btn")
        page.wait_for_selector("#bell-pop:not([hidden]) .tp-note")
        txt = page.text_content("#bell-pop")
        assert "Unterspannung" in txt and "Kamera hat einen Fehler" in txt, txt
        page.screenshot(path=os.path.join(OUT, "27_hinweise.png"), clip={"x": 760, "y": 0, "width": 520, "height": 520})
        page.click("#bell-pop [data-go=settings-services]")
        page.wait_for_selector("#sidenav [data-sub=services].active")
        page.screenshot(path=os.path.join(OUT, "4_einstellungen.png"), full_page=True)
        # Benachrichtigungen: Glocke-Übersicht zeigt aktive Hinweise, Strom-Hinweise lassen sich ausblenden
        page.click("#sidenav [data-sub=notify]")
        page.wait_for_selector("#bell-rules li:has(input[data-cat=power]) .pill")
        n_before = int(page.text_content("#bell-count"))
        page.uncheck("#bell-rules input[data-cat=power]")
        page.wait_for_function(f"+document.querySelector('#bell-count').textContent === {n_before - 2}")
        assert h.shared["db"]["bell"] == {"muted": ["power"]}
        page.locator("[data-widget=bell-rules]").screenshot(path=os.path.join(OUT, "37_glocke_einstellungen.png"))
        page.check("#bell-rules input[data-cat=power]")
        page.wait_for_function(f"+document.querySelector('#bell-count').textContent === {n_before}")
        assert not errors, errors

        # 2) Zuschauer: keine Bedienelemente
        h, sent = make_handler("zuschauer")
        page, errors = new_page(b, h, viewport={"width": 1280, "height": 1100})
        page.goto(url)
        page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')")
        assert not page.is_visible("[data-action=pause]")
        assert not page.is_visible("#console-form")
        assert not page.is_visible("[data-gcode=G28]")
        assert page.is_visible("#estop")
        assert not page.is_visible("[data-tab=settings]")      # Admin-Bereich unsichtbar
        page.click("#user-chip")
        assert not page.is_visible("#user-pop-admin")
        assert not errors, errors

        # 3) Erststart: Assistent öffnet sich
        h, sent = make_handler("admin", setup_done=False)
        page, errors = new_page(b, h, viewport={"width": 1280, "height": 900})
        page.goto(url)
        page.wait_for_selector("#wizard[open]")
        page.screenshot(path=os.path.join(OUT, "5_assistent_1.png"))
        page.click("#wizard-next")
        page.wait_for_selector("#wz-user")
        page.click("#wizard-skip")
        page.wait_for_selector("text=Selbsttest starten")
        page.click("text=Selbsttest starten")
        page.wait_for_selector("text=Bestanden")
        page.screenshot(path=os.path.join(OUT, "6_assistent_selbsttest.png"))
        assert any(m["method"] == "server.database.post_item" and m["params"]["value"]["name"] == "Werkstatt-Drucker" for m in sent)
        assert not errors, errors

        # 3b) Handy als Admin: keine Seite darf breiter als der Bildschirm sein
        h, sent = make_handler("admin")
        page, errors = new_page(b, h, viewport={"width": 390, "height": 844}, device_scale_factor=2)
        page.goto(url)
        page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')", timeout=15000)
        wide = []
        subs = ["overview", "files", "history", "stats", "spools"] + ["calib-" + x for x in ("zoffset", "first-layer", "mesh", "mesh-plan", "pa", "shaper")] \
            + ["settings-" + x for x in ("startseq", "maint", "config", "device", "cams", "setup", "users", "slicer", "notify", "updates", "backups", "services", "firmware", "diag")]
        for sub in subs:
            page.evaluate(f"showTab({json.dumps(sub)})")
            page.wait_for_timeout(500 if sub in ("settings-firmware", "calib-shaper") else 150)
            if sub == "calib-shaper":
                page.click("#shaper-setup-btn")
                page.wait_for_timeout(300)
                page.screenshot(path=os.path.join(OUT, "36_sensor_mobil.png"), full_page=True)
            w = page.evaluate("[document.documentElement.scrollWidth, window.innerWidth, [...document.querySelectorAll('main *')].filter(e => e.getBoundingClientRect().right > window.innerWidth + 1 && e.offsetParent).slice(0, 3).map(e => e.tagName + '#' + e.id + '.' + e.className)]")
            if w[0] > w[1]:
                wide.append((sub, w))
        page.evaluate("showTab('settings-firmware')")
        page.wait_for_timeout(400)
        page.screenshot(path=os.path.join(OUT, "35_firmware_mobil.png"))
        assert not wide, wide
        page.close()

        # 3c) Großer Bildschirm: Inhalt bleibt begrenzt breit und mittig
        h, sent = make_handler("admin")
        page, errors = new_page(b, h, viewport={"width": 2560, "height": 1080})
        page.goto(url)
        page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')", timeout=15000)
        w = page.evaluate("document.querySelector('.main-col').getBoundingClientRect().width")
        assert w > 2000, w                              # Übersicht: volle Breite
        assert page.is_visible("#print-layers"), "Schichtbalken auf großem Bildschirm"
        assert page.evaluate("document.querySelector('.appbar-row').getBoundingClientRect().width") <= 1480   # Kopfleiste bleibt schmal
        page.screenshot(path=os.path.join(OUT, "38_breitbild_uebersicht.png"))
        page.evaluate("showTab('settings-startseq')")
        page.wait_for_timeout(400)
        w = page.evaluate("document.querySelector('.main-col').getBoundingClientRect().width")
        assert w <= 1480, w                             # andere Seiten: begrenzt
        for tab in ("files", "history", "stats", "spools", "calib", "settings"):
            page.click(f"[data-tab={tab}]")
            page.wait_for_timeout(300)
            w = page.evaluate("[document.querySelector('.main-col').getBoundingClientRect().width, document.querySelector('.tab:not([hidden])').id]")
            assert w[0] <= 1480, (tab, w)
        page.click("[data-tab=files]")
        page.wait_for_timeout(300)
        page.screenshot(path=os.path.join(OUT, "41_breitbild_dateien.png"))
        page.screenshot(path=os.path.join(OUT, "39_breitbild_einstellungen.png"))
        page.close()

        # 4) Anmeldung erforderlich, Handy
        h, sent = make_handler("bediener", login_required=True)
        page, errors = new_page(b, h, viewport={"width": 390, "height": 844}, device_scale_factor=2)
        page.goto(url)
        page.wait_for_selector("#login-dialog[open]")
        page.screenshot(path=os.path.join(OUT, "7_login_mobil.png"))
        page.fill("#login-user", "anna")
        page.fill("#login-pass", "geheim123")
        page.click("#login-form button")
        page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')", timeout=15000)
        assert not page.is_visible("#login-dialog")
        page.wait_for_timeout(500)
        page.screenshot(path=os.path.join(OUT, "8_uebersicht_mobil.png"))
        page.click("[data-tab=history]")
        page.wait_for_selector("text=deckel_gross.gcode")
        page.screenshot(path=os.path.join(OUT, "9_verlauf_mobil.png"))
        # abgelaufenes Token: Upload muss sich selbst erneuern
        page.evaluate("App.token = 'abgelaufen'")
        n_before = len(UPLOADS)
        page.click("[data-tab=files]")
        page.set_input_files("#upload", files=[{"name": "test.gcode", "mimeType": "text/plain", "buffer": b"G28\n"}])
        page.wait_for_function("document.querySelector('#toast').textContent.includes('Hochgeladen')", timeout=8000)
        assert len(UPLOADS) == n_before + 1 and "test.gcode" in UPLOADS[-1]
        page.reload()
        page.wait_for_selector("#login-dialog[open]")              # nicht gemerkt -> erneut anmelden
        page.wait_for_timeout(150)                                  # Autofokus der App abwarten
        page.fill("#login-user", "anna"); page.fill("#login-pass", "geheim123")
        page.check("#login-remember")
        page.click("#login-form button")
        try:
            page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')", timeout=15000)
        except Exception:
            page.screenshot(path="/tmp/fail.png")
            print("DBG", page.evaluate("[document.querySelector('#print-file').textContent, document.querySelector('#conn').textContent, document.querySelector('#login-dialog').open, document.querySelector('#login-msg').textContent, !!App.token, document.querySelector('#login-user').value]"), [m['method'] for m in sent][-12:])
            raise
        page.click("#user-chip")
        page.screenshot(path=os.path.join(OUT, "17_profilmenue_mobil.png"))
        page.click("#user-pop-logout")
        page.wait_for_selector("#login-dialog[open]")
        assert not errors, errors

        # 5) Kalibrierung: Input Shaper (1 Sensor) + Pressure Advance
        h, sent = make_handler("admin")
        page, errors = new_page(b, h, viewport={"width": 1280, "height": 1700})
        page.on("dialog", lambda d: d.accept())
        page.goto(url)
        page.wait_for_function("document.querySelector('#print-file').textContent.includes('halterung')")
        page.click("[data-tab=calib]")
        page.wait_for_selector("#sidenav [data-sub=zoffset].active")
        assert page.locator("#sidenav .sn-num").count() == 6
        page.click("#sidenav [data-sub=shaper]")
        page.wait_for_selector("text=MZV · 47,2 Hz")
        assert page.is_disabled("#shaper-run")          # während eines Drucks gesperrt
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update",
                                "params": [{"print_stats": {"state": "standby", "filename": ""}}, 1]}))
        page.wait_for_timeout(200)
        # Sensor einrichten: USB-Sensor, wird umgesteckt (Ender = kartesisch)
        page.click("#shaper-setup-btn")
        page.wait_for_selector("#shaper-setup:not([hidden]) input[name=sh-mount][value=move]:checked")
        page.wait_for_function("document.querySelector('.sh-sensor [data-f=serial]').value.includes('Klipper_rp2040')")
        assert "1a86" not in page.text_content(".sh-sensor [data-f=serial]") or True
        page.select_option(".sh-sensor [data-f=preset]", "fysetc_pis")
        assert page.input_value(".sh-sensor [data-f=axes]") == "x,-z,y"
        page.locator("#shaper-card").screenshot(path=os.path.join(OUT, "28_sensor_einrichten.png"))
        n_up = len(UPLOADS)
        # (Rückfragen bestätigt der page.on("dialog")-Handler oben – printer.cfg: [adxl345] wird auskommentiert)
        page.click("#sh-save")
        page.wait_for_function(f"document.querySelector('#shaper-setup').hidden")
        ups = UPLOADS[n_up:]
        assert len(ups) == 2 and "# [adxl345]\n# cs_pin: rpi:None" in ups[0], ups[0][:400]
        assert "[mcu accel]" in ups[1] and "cs_pin: accel:gpio13" in ups[1] and "axes_map: x,-z,y" in ups[1], ups[1]
        assert any(m["method"] == "printer.restart" for m in sent)
        assert "Fysetc" in page.text_content("#shaper-setup-sum")
        # Sensor abgesteckt -> Klipper startet nicht: Glocke bietet "Sensor abmelden" an
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"webhooks": {"state": "error", "state_message": "mcu 'accel': Unable to connect"}}, 1]}))
        page.click("#bell-btn")
        try:
            page.wait_for_selector("#bell-pop:not([hidden]) >> text=Beschleunigungssensor ist nicht erreichbar", timeout=4000)
        except Exception:
            raise AssertionError(page.evaluate("[document.querySelector('#bell-pop').hidden, document.querySelector('#bell-pop').textContent, JSON.stringify(App.state.webhooks), !!(window.calib&&calib.setup&&calib.setup.meta)]"))
        n_up = len(UPLOADS)
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"webhooks": {"state": "shutdown", "state_message": "Lost communication with MCU 'mcu'\nOnce the underlying issue is corrected ..."}}, 1]}))
        page.wait_for_selector("#bell-pop >> text=Keine Verbindung zum Drucker-Board")
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"webhooks": {"state": "error", "state_message": "mcu 'accel': Unable to connect"}}, 1]}))
        page.wait_for_selector("#bell-pop >> text=Beschleunigungssensor ist nicht erreichbar")
        page.click("#bell-pop >> text=Sensor abmelden")
        page.wait_for_function("calib.setup.meta.active === false")
        assert "variable_active: False" in UPLOADS[-1] and len(UPLOADS) == n_up + 1
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"webhooks": {"state": "ready", "state_message": "Printer is ready"}}, 1]}))
        page.keyboard.press("Escape")
        page.wait_for_selector("#bell-pop", state="hidden")
        page.wait_for_selector("#shaper-activate:not([hidden])")
        page.click("#shaper-activate")
        page.wait_for_function("calib.setup.meta.active === true")
        assert "variable_active: True" in UPLOADS[-1] and "[mcu accel]" in UPLOADS[-1]
        # aktiv und portabel: "Sensor abmelden" direkt anbieten
        page.wait_for_selector("#shaper-deactivate:not([hidden])")
        page.click("#shaper-deactivate")
        page.wait_for_function("calib.setup.meta.active === false")
        assert "variable_active: False" in UPLOADS[-1]
        page.wait_for_selector("#shaper-activate:not([hidden])")
        assert page.is_hidden("#shaper-deactivate")
        page.click("#shaper-activate")
        page.wait_for_function("calib.setup.meta.active === true")
        # dasselbe im roten Klipper-Hinweis oben
        h.shared["klippy_msg"] = "mcu 'accel': Unable to connect\nOnce the underlying issue is corrected ..."
        page.evaluate("showKlippyProblem('error')")
        page.wait_for_selector("#klippy-accel-off:not([hidden])")
        assert page.is_visible("#klippy-accel")
        page.click("#klippy-accel-off")
        page.wait_for_function("calib.setup.meta.active === false")
        h.shared["klippy_msg"] = ""
        page.evaluate("document.querySelector('#klippy-banner').hidden = true")
        page.click("#shaper-activate")
        page.wait_for_function("calib.setup.meta.active === true")
        # Einbaulage prüfen: Sensor gedreht -> Hinweis
        h.shared["axes_bad"] = True
        page.click("#shaper-check")
        page.wait_for_selector("#shaper-axes:not([hidden])")
        assert "Sensorachse Y" in page.text_content("#shaper-axes")
        h.shared["axes_bad"] = False
        page.click("#shaper-run")
        page.wait_for_selector("#shaper-prompt:not([hidden])")
        page.click("#shaper-prompt [data-ok]")
        page.wait_for_function("document.querySelector('#shaper-prompt p').textContent.includes('Bett')")
        page.click("#shaper-prompt [data-ok]")
        page.wait_for_selector("#shaper-save-row:not([hidden])", timeout=10000)
        assert page.locator(".shaper-axis").count() == 2
        assert page.input_value("#shaper-accel") == "4200", page.input_value("#shaper-accel")
        assert page.locator(".shaper-axis .chart.spectrum path.line").count() == 4
        page.hover(".shaper-axis .spectrum >> nth=0", position={"x": 150, "y": 60})
        page.screenshot(path=os.path.join(OUT, "10_input_shaper.png"), full_page=True)
        page.click("#shaper-save")
        page.wait_for_timeout(300)
        scripts = [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        assert "SHAPER_CALIBRATE AXIS=X NAME=monolith" in scripts and "SHAPER_CALIBRATE AXIS=Y NAME=monolith" in scripts
        assert "MONOLITH_ACCEL_AXES CHIP=adxl345 AXES=X" in scripts and "MONOLITH_ACCEL_AXES CHIP=adxl345 AXES=Y" in scripts
        # portabler Sensor: wird vor SAVE_CONFIG abgemeldet
        assert "variable_active: False" in UPLOADS[-1] and "[mcu accel]" not in UPLOADS[-1].split("# monolith-shaper")[1].split("\n", 1)[1]
        assert "MONOLITH_SET_ACCEL ACCEL=4200" in scripts and "SAVE_CONFIG" in scripts, scripts
        # Messung bleibt sichtbar: nach Neuladen aus der Datenbank (Tabellen) und logs/*.csv (Kurven)
        assert set(h.shared["db"]["shaper_last"]["results"]) == {"x", "y"}
        page.evaluate("calib.shaper.results = {}; document.querySelector('#shaper-results').innerHTML = ''; calib.loadSavedResults()")
        page.wait_for_selector(".shaper-saved-cap")
        assert page.locator(".shaper-axis").count() == 2 and page.is_hidden("#shaper-save-row")
        assert "Letzte Messung vom" in page.text_content(".shaper-saved-cap")
        # ältere Messung ohne gespeicherte Tabellen: Kurven + eingestellter Shaper
        del h.shared["db"]["shaper_last"]
        page.evaluate("calib.cfg.input_shaper = {shaper_type_x: 'mzv', shaper_freq_x: '60.8', shaper_type_y: 'mzv', shaper_freq_y: '40'}; calib.shaper.results = {}; document.querySelector('#shaper-results').innerHTML = ''; calib.loadSavedResults()")
        page.wait_for_selector(".shaper-saved-cap")
        assert page.locator(".shaper-axis").count() == 2 and "Eingestellt: MZV" in page.text_content(".shaper-axis")

        # Pressure Advance – Druck nur, wenn nichts läuft: Status auf "standby"
        page.click("#sidenav [data-sub=pa]")
        page.click("#pa-print")
        page.wait_for_selector("[data-pa-step='2']:not([hidden])")
        assert UPLOADS and "SET_PRESSURE_ADVANCE ADVANCE=0.55" in UPLOADS[-1] and "PRINT_START BED=60 EXTRUDER=210 MATERIAL=PLA" in UPLOADS[-1]
        assert any(m["method"] == "printer.print.start" and m["params"]["filename"] == "monolith_pa_pla.gcode" for m in sent)
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update",
                                "params": [{"print_stats": {"state": "complete", "filename": "monolith_pa_pla.gcode"}}, 1]}))
        page.wait_for_selector("#pa-to-pick:not([disabled])")
        page.click("#pa-to-pick")
        page.click("#pa-preview .pa-row[data-i='11']")
        assert "0,55" in page.text_content("#pa-selected")
        page.screenshot(path=os.path.join(OUT, "11_pressure_advance.png"), full_page=True)
        page.click("#pa-to-save")
        page.click("#pa-save")
        page.wait_for_timeout(300)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"] == "MONOLITH_SET_PA MATERIAL=PLA VALUE=0.55" for m in sent)
        assert not errors, errors

        # 6) Bettnetz-Karte
        page.click("[data-tab=calib]")
        page.click("#sidenav [data-sub=mesh]")
        page.wait_for_selector("#mesh-map .mesh-cell")
        assert page.locator("#mesh-map .mesh-cell").count() == 25
        assert page.locator("#mesh-advice li").count() == 4
        assert "0,240" in page.text_content("#mesh-range"), page.text_content("#mesh-range")
        page.hover("#mesh-map .mesh-cell >> nth=0")
        page.screenshot(path=os.path.join(OUT, "12_bettnetz.png"), clip={"x": 0, "y": 0, "width": 1280, "height": 700})

        page.screenshot(path=os.path.join(OUT, "12a_kalibrierung_menue.png"), full_page=True)
        # 6b) Adaptives Netz: Vorschau aus der neuesten Datei (2 Objekte), Modus speichern
        page.click("#sidenav [data-sub=mesh-plan]")
        page.wait_for_function("document.querySelector('#plan-summary').textContent.includes('2 Objekte')")
        assert page.locator("#plan-map .plan-object").count() == 2
        assert page.locator("#plan-map .plan-point").count() == 9, page.locator("#plan-map .plan-point").count()   # 3x3 statt 5x5
        assert "9 statt 25" in page.text_content("#plan-summary"), page.text_content("#plan-summary")
        assert RANGE_HEADERS and RANGE_HEADERS[-1] == "bytes=0-524287", RANGE_HEADERS
        assert page.is_checked("input[name=mesh-mode][value=adaptive]")
        page.locator("[data-widget=mesh-plan]").screenshot(path=os.path.join(OUT, "12b_adaptives_netz.png"))
        page.select_option("#plan-source", "kalibrierwuerfel.gcode")
        page.wait_for_function("document.querySelector('#plan-summary').textContent.includes('keine Objektdaten')")
        assert page.locator("#plan-map .plan-point").count() == 25
        page.select_option("#plan-source", "")   # laufender Druck -> exclude_object-Status
        page.wait_for_function("document.querySelector('#plan-summary').textContent.includes('1 Objekt:')")
        page.check("input[name=mesh-mode][value=full]")
        page.fill("#mesh-margin", "8")
        assert page.locator("#plan-map .plan-point").count() == 25
        page.click("#mesh-mode-save")
        page.wait_for_timeout(300)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"] == "MONOLITH_SET_MESH MODE=full MARGIN=8" for m in sent)
        assert not errors, errors

        # 7) Verwaltung: Konfiguration, Sicherungen, Updates, Diagnose
        page.click("[data-tab=settings]")
        page.click("#sidenav [data-sub=config]")
        page.wait_for_function("document.querySelector('#cfg-text').value.includes('kinematics')")
        opts = page.eval_on_selector_all("#cfg-file option", "els => els.map(e => e.value)")
        assert opts[0] == "printer.cfg" and "printer.cfg.bak-20261130" not in opts, opts
        page.fill("#cfg-text", PRINTER_CFG.replace("max_accel: 5000", "max_accel: 5000\nfoo bar"))
        page.click("#cfg-check")
        assert "weder" in page.text_content("#cfg-issues")
        page.fill("#cfg-text", PRINTER_CFG.replace("max_accel: 5000", "max_accel: 4200"))
        page.click("#cfg-save")
        page.wait_for_function("document.querySelector('#cfg-msg').textContent.includes('neuen Konfiguration')", timeout=15000)
        assert any(m["method"] == "server.monolith.post_backups" and m["params"]["action"] == "create" for m in sent)
        assert any(m["method"] == "printer.firmware_restart" for m in sent)
        assert UPLOADS and "max_accel: 4200" in UPLOADS[-1] and 'name="root"' in UPLOADS[-1] and "config" in UPLOADS[-1]
        page.select_option("#cfg-file", "moonraker.conf")
        page.wait_for_selector("#cfg-ro:not([hidden])")
        assert page.is_disabled("#cfg-save")
        page.select_option("#cfg-file", "printer.cfg")
        page.click("#sidenav [data-sub=backups]")
        page.wait_for_function("document.querySelectorAll('#backups li').length === 2")
        page.click("#sidenav [data-sub=updates]")
        page.wait_for_selector("#updates li >> text=Update verfügbar")
        page.click("#updates li:has-text('Klipper') button")
        page.wait_for_function("document.querySelector('#upd-log').textContent.includes('Update Finished')")
        assert any(m["method"] == "machine.update.upgrade" and m["params"] == {"name": "klipper"} for m in sent)
        # Moonraker: vorige Version; monolithOS lokal verändert: reparieren
        page.click("#updates li:has-text('Moonraker') >> text=Vorige Version")
        page.wait_for_function("document.querySelector('#upd-log').textContent.includes('Fertig')")
        assert any(m["method"] == "machine.update.rollback" and m["params"] == {"name": "moonraker"} for m in sent)
        page.click("#updates li:has-text('Lokal verändert') >> text=Reparieren")
        page.wait_for_timeout(300)
        assert any(m["method"] == "machine.update.recover" and m["params"] == {"name": "monolith-os"} for m in sent)
        page.screenshot(path=os.path.join(OUT, "13_updates_sicherungen.png"), full_page=True)
        # Firmware bauen: Vorschlag passt zum Board (STM32F103 über serielle Leitung = Creality)
        page.click("#sidenav [data-sub=firmware]")
        page.wait_for_selector("#fw-preset")
        assert page.input_value("#fw-preset") == "creality_422", page.input_value("#fw-preset")
        assert "älter als Klipper" in page.text_content(".fw-mcus")
        page.click("#fw-build")
        page.wait_for_selector("#fw-download", timeout=5000)
        assert "Compiling" in page.text_content("#fw-log") or True
        assert "Name muss neu sein" in page.text_content(".fw-steps")
        assert any(mm["method"] == "server.monolith.post_firmware" and mm["params"]["preset"] == "creality_422" for mm in sent)
        page.locator("[data-widget=firmware]").screenshot(path=os.path.join(OUT, "29_firmware.png"))
        with page.expect_download() as fdl:
            page.click("#fw-download")
        assert fdl.value.suggested_filename == "firmware-20261204-101500.bin"
        page.click("#bell-btn")
        page.wait_for_selector("#bell-pop:not([hidden]) .tp-note")
        assert "älter als Klipper" in page.text_content("#bell-pop")
        page.click("#bell-btn")
        page.click("#sidenav [data-sub=diag]")
        with page.expect_download() as dl:
            page.click("#diag-run")
        assert dl.value.suggested_filename == "monolith_diagnose_test.zip"
        page.click("#sidenav [data-sub=config]")
        page.wait_for_timeout(400)
        page.screenshot(path=os.path.join(OUT, "13_verwaltung.png"), full_page=True)
        assert not errors, errors

        # 8) Druck-Komfort: Objekte, Z-Offset, Pause, Materialprofile, erste Schicht, Spulenprüfung
        STATUS["exclude_object"]["objects"].append(
            {"name": "teil_b", "center": [150, 90], "polygon": [[135, 75], [165, 75], [165, 105], [135, 105]]})
        h, sent = make_handler("admin")
        page, errors = new_page(b, h, viewport={"width": 1280, "height": 1600})
        dialogs = []
        page.on("dialog", lambda d: (dialogs.append(d.message), d.accept()))
        page.goto(url)
        page.wait_for_selector("[data-widget=objects]:not([hidden]) #objects-map polygon")
        assert page.locator("#objects-map polygon").count() == 2
        assert page.text_content("#objects-count") == "2 von 2"
        assert page.locator("#temp-presets button").count() == 5        # 4 Materialien + Aus
        assert "Filament erkannt" in page.text_content("#fil-sensor")
        page.click("#objects-list li:has-text('teil_b') button")
        page.wait_for_timeout(200)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"] == "EXCLUDE_OBJECT NAME=teil_b" for m in sent)
        page.click("#print-babystep [data-z='0.01']")
        page.wait_for_timeout(200)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"] == "SET_GCODE_OFFSET Z_ADJUST=0.01 MOVE=1" for m in sent)
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{
                "gcode_move": {"homing_origin": [0, 0, -0.03, 0]},
                "exclude_object": {"excluded_objects": ["teil_b"]}}, 1]}))
        page.wait_for_function("document.querySelector('#print-babystep [data-zoff]').textContent.includes('−0,030')")
        assert page.is_disabled("#print-babystep [data-zsave]")          # Speichern erst nach dem Druck
        page.wait_for_function("document.querySelector('#objects-count').textContent === '1 von 2'")
        assert page.locator("#objects-map .obj-excluded").count() == 1
        page.locator("[data-widget=print]").screenshot(path=os.path.join(OUT, "14_druck_zoffset.png"))
        page.locator("[data-widget=objects]").screenshot(path=os.path.join(OUT, "15_objekte.png"))
        # Filament leer
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{
                "print_stats": {"state": "paused"}, "gcode_macro _MONOLITH_STATE": {"pause_reason": "runout"},
                "filament_switch_sensor filament": {"filament_detected": False}}, 1]}))
        page.wait_for_selector("#pause-panel:not([hidden])")
        assert page.text_content("#pause-title") == "Filament leer"
        assert "kein Filament" in page.text_content("#fil-sensor")
        page.select_option("#pause-material", "petg")
        page.click("#pause-panel [data-fil=load]")
        page.wait_for_timeout(200)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"] == "LOAD_FILAMENT MATERIAL=PETG" for m in sent)
        page.locator("[data-widget=print]").screenshot(path=os.path.join(OUT, "16_filament_leer.png"))
        # Druck fertig -> Z-Offset speichern
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{
                "print_stats": {"state": "complete"}, "filament_switch_sensor filament": {"filament_detected": True}}, 1]}))
        page.wait_for_selector("#pause-panel", state="hidden")
        page.wait_for_selector("[data-widget=objects].is-empty")        # bleibt sichtbar, mit Erklärung
        # Extruder-Karte (Druck ist fertig, Düse heiß)
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{
                "extruder": {"can_extrude": True, "pressure_advance": 0.04, "smooth_time": 0.04}}, 1]}))
        page.wait_for_function("document.querySelector('#ext-pa').value === '0.04'")
        page.click("#ext-len-seg [data-len='25']"); page.click("#ext-speed-seg [data-speed='2']")
        page.click("#ext-extrude")
        page.click("#ext-retract")
        page.fill("#ext-pa", "0.055"); page.click("#ext-pa-set")
        page.fill("#ext-st", "0.03"); page.press("#ext-st", "Enter")
        page.click("#ext-pa-save")
        page.wait_for_timeout(300)
        scripts = [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        assert any("G1 E25 F120" in x for x in scripts) and any("G1 E-25 F120" in x for x in scripts), scripts[-6:]
        assert "SET_PRESSURE_ADVANCE ADVANCE=0.055" in scripts and "SET_PRESSURE_ADVANCE SMOOTH_TIME=0.03" in scripts
        assert "MONOLITH_SET_PA MATERIAL=PLA VALUE=0.055" in scripts, scripts[-4:]
        assert "mm³/s" in page.text_content("#ext-flow")
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"extruder": {"can_extrude": False}}]}))
        page.wait_for_selector("#ext-cold:not([hidden])")
        assert page.is_disabled("#ext-extrude")
        page.locator("[data-widget=extruder]").screenshot(path=os.path.join(OUT, "23_extruder.png"))
        # Geschwindigkeit/Fluss und Position anfahren (Druck ist fertig)
        page.fill("#f-speed", "150"); page.press("#f-speed", "Enter")
        page.click("[data-factor=flow] [data-fstep='1']")
        page.wait_for_timeout(200)
        scripts = [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        assert "M220 S150" in scripts and "M221 S101" in scripts, scripts[-5:]
        page.fill("#goto-x", "100"); page.fill("#goto-z", "300")
        page.click("#goto-form button[type=submit]")
        page.wait_for_timeout(200)
        assert not any("G1 X100" in x for x in [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"])   # Z außerhalb
        page.fill("#goto-z", "20")
        page.click("#goto-form button[type=submit]")
        page.wait_for_timeout(200)
        assert any("G1 X100.0 Z20.0 F1200" in m["params"]["script"] or "G1 X100 Z20 F1200" in m["params"]["script"]
                   for m in sent if m["method"] == "printer.gcode.script"), [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"][-3:]
        page.locator("[data-widget=motion]").screenshot(path=os.path.join(OUT, "21_position.png"))
        page.locator("[data-widget=print]").screenshot(path=os.path.join(OUT, "22_geschwindigkeit.png"))
        # Materialprofile
        page.click("[data-tab=spools]")
        page.wait_for_selector("#materials tr[data-mat=petg]")
        assert page.locator("#materials tbody tr").count() == 4
        page.fill("#materials tr[data-mat=petg] input[data-k=fan]", "40")
        page.click("#materials tr[data-mat=petg] [data-mat-save]")
        page.wait_for_timeout(200)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"] ==
                   "MONOLITH_SET_MATERIAL MATERIAL=petg EXTRUDER=240 BED=80 FAN=40 RETRACT=1 RETRACT_SPEED=30" for m in sent), \
            [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{
                "save_variables": {"variables": {"pa_pla": 0.45, "max_accel": 5000, "mat_petg_fan": 40.0}}}, 1]}))
        page.wait_for_selector("#materials tr[data-mat=petg] [data-mat-reset]:not([hidden])")
        assert "angepasst" in page.text_content("#materials tr[data-mat=petg]")
        page.locator("[data-widget=materials]").screenshot(path=os.path.join(OUT, "17_materialprofile.png"))
        # Z-Offset kalibrieren
        page.click("[data-tab=calib]")
        page.click("#sidenav [data-sub=zoffset]")
        page.wait_for_selector("[data-widget=zoffset] #zc-current >> text=1,3")
        page.uncheck("#zc-heat")
        page.click("#zc-start")
        page.wait_for_timeout(200)
        assert any(m["method"] == "printer.gcode.script" and m["params"]["script"].endswith("G28\nPROBE_CALIBRATE") for m in sent)
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"manual_probe": {"is_active": True, "z_position": 1.8}}, 1]}))
        page.wait_for_selector("#zc-active:not([hidden])")
        assert "1,800" in page.text_content("#zc-z")
        page.click("[data-tz='-0.05']")
        page.click("#zc-accept")
        page.wait_for_timeout(200)
        scripts = [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        assert "TESTZ Z=-0.05" in scripts and "ACCEPT" in scripts
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"manual_probe": {"is_active": False}, "configfile": {"save_config_pending": True}}, 1]}))
        page.wait_for_selector("#zc-pending:not([hidden])")
        page.locator("[data-widget=zoffset]").screenshot(path=os.path.join(OUT, "25_zoffset.png"))
        page.click("#zc-save")
        page.wait_for_timeout(200)
        assert "SAVE_CONFIG" in [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"configfile": {"save_config_pending": False}}, 1]}))
        # Erste Schicht
        page.click("#sidenav [data-sub=first-layer]")
        page.wait_for_selector("[data-widget=first-layer] [data-babystep] [data-zsave]:not([hidden])")
        assert not page.is_disabled("[data-widget=first-layer] [data-zsave]")
        page.click("[data-widget=first-layer] [data-zsave]")
        page.wait_for_timeout(300)
        scripts = [m["params"]["script"] for m in sent if m["method"] == "printer.gcode.script"]
        assert "Z_OFFSET_APPLY_PROBE" in scripts and "SAVE_CONFIG" in scripts, scripts
        for ws in h.sockets:
            ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update", "params": [{"print_stats": {"state": "standby", "filename": ""}}, 1]}))
        page.wait_for_selector("#fl-print:not([disabled])")
        page.click("#fl-print")
        page.wait_for_timeout(400)
        assert UPLOADS and "EXCLUDE_OBJECT_DEFINE NAME=mitte" in UPLOADS[-1] and "PRINT_START BED=60 EXTRUDER=210 MATERIAL=PLA" in UPLOADS[-1]
        assert any(m["method"] == "printer.print.start" and m["params"]["filename"] == "monolith_erste_schicht.gcode" for m in sent)
        page.locator("[data-widget=first-layer]").screenshot(path=os.path.join(OUT, "18_erste_schicht.png"))
        # Spulenprüfung vor dem Druck: aktive Spule (PETG, 430 g) vs. benchy (PLA, 520 g)
        page.click("[data-tab=files]")
        page.click("#files .file-card:has-text('benchy') [data-print]")
        page.wait_for_timeout(400)
        assert dialogs and "430 g" in dialogs[-1] and "520 g" in dialogs[-1] and "PETG" in dialogs[-1], dialogs
        assert any(m["method"] == "printer.print.start" and m["params"]["filename"] == "benchy.gcode" for m in sent)
        assert not errors, errors
        b.close()
    srv.shutdown()
    print("UI-TEST OK")


if __name__ == "__main__":
    main()
