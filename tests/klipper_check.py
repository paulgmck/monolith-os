"""Prüft Konfigurationen, Makros und das Pressure-Advance-Testmuster mit echtem
Klipper im Simulationsbetrieb (Batch-Modus, ohne Drucker).

Ausführen:  python3 tests/klipper_check.py
Benötigt:   git, gcc, make, node; Python-Pakete cffi, greenlet, jinja2, markupsafe
Klipper wird nach /tmp/monolith-klipper geklont (oder KLIPPER_DIR setzen)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
KLIPPER = os.environ.get("KLIPPER_DIR", "/tmp/monolith-klipper")
WORK = tempfile.mkdtemp(prefix="monolith-check-")


def sh(cmd, **kw):
    print("+", cmd if isinstance(cmd, str) else " ".join(cmd))
    return subprocess.run(cmd, shell=isinstance(cmd, str), check=True, **kw)


def prepare_klipper():
    if not os.path.isdir(os.path.join(KLIPPER, "klippy")):
        sh(["git", "clone", "--depth", "1", "https://github.com/Klipper3d/klipper.git", KLIPPER])
    dict_path = os.path.join(KLIPPER, "out", "klipper.dict")
    if not os.path.exists(dict_path):
        with open(os.path.join(KLIPPER, ".config"), "w") as f:
            f.write("CONFIG_MACH_LINUX=y\nCONFIG_WANT_LDC1612=y\nCONFIG_WANT_SENSORS=y\n")
        sh("make olddefconfig >/dev/null && make -j4 >/dev/null", cwd=KLIPPER)
    shutil.copy(os.path.join(ROOT, "klippy_extras", "monolith.py"),
                os.path.join(KLIPPER, "klippy", "extras", "monolith.py"))
    return json.load(open(dict_path))


def make_dicts(base):
    def mk(mcu, pins, extra_enums=None):
        d = json.loads(json.dumps(base))
        d["config"]["MCU"] = mcu
        d["enumerations"]["pin"] = pins
        for k, v in (extra_enums or {}).items():
            d["enumerations"][k] = v
        path = os.path.join(WORK, mcu + ".dict")
        json.dump(d, open(path, "w"))
        return path
    stm = mk("stm32f103xe", {f"P{p}0": [i * 16, 16] for i, p in enumerate("ABCDE")}, {"i2c_bus": {"i2c1": 0}})
    rp = mk("rp2040", {"gpio0": [0, 30], "ADC_TEMPERATURE": 30}, {"i2c_bus": {"i2c0f": 0}})
    lin = mk("linux", {"gpio0": [0, 64]}, {"spi_bus": {"spidev0.0": 0}})
    return {"mcu": stm, "adxl": rp, "rpi": lin}


def stub_serial():
    d = os.path.join(WORK, "stubs", "serial")
    os.makedirs(d)
    with open(os.path.join(d, "__init__.py"), "w") as f:
        f.write("class SerialException(Exception): pass\n"
                "class Serial:\n    def __init__(self,*a,**k): raise SerialException('stub')\n")
    return os.path.join(WORK, "stubs")


def run_case(name, printer_cfg_text, gcode, dicts, stubs, extra_files=None):
    cfg_dir = os.path.join(WORK, name)
    shutil.copytree(os.path.join(ROOT, "config"), cfg_dir)
    for fname, text in (extra_files or {}).items():
        with open(os.path.join(cfg_dir, fname), "w") as f:
            f.write(text)
    cfg = os.path.join(cfg_dir, "printer.cfg")
    with open(cfg, "w") as f:
        f.write(printer_cfg_text)
    gfile = os.path.join(WORK, name + ".gcode")
    with open(gfile, "w") as f:
        f.write(gcode)
    log = os.path.join(WORK, name + ".log")
    args = [sys.executable, os.path.join(KLIPPER, "klippy", "klippy.py"), cfg, "-i", gfile,
            "-o", os.path.join(WORK, name + ".out"), "-l", log, "-d", dicts["mcu"],
            "-d", "adxl=" + dicts["adxl"], "-d", "rpi=" + dicts["rpi"]]
    env = dict(os.environ, PYTHONPATH=stubs, HOME=WORK)
    os.makedirs(os.path.join(WORK, "printer_data", "config"), exist_ok=True)
    os.makedirs(os.path.join(WORK, "printer_data", "gcodes"), exist_ok=True)
    varfile = os.path.join(WORK, "printer_data", "config", "monolith_variables.cfg")
    if os.path.exists(varfile):
        os.remove(varfile)                     # jeder Fall startet mit Werkseinstellungen
    out = subprocess.run(args, env=env, capture_output=True, text=True, timeout=600)
    text = open(log).read() if os.path.exists(log) else ""
    problems = [l for l in (out.stdout + out.stderr + text).splitlines()
                if l.startswith("!!") or "Config error" in l or "Error:" in l
                or "Must home" in l or "out of range" in l.lower()]
    ok = out.returncode == 0 and not problems
    print(("OK   " if ok else "FAIL ") + name)
    for p in problems[:10]:
        print("     " + p)
    return ok


def main():
    base = prepare_klipper()
    dicts = make_dicts(base)
    stubs = stub_serial()
    neo = open(os.path.join(ROOT, "config", "printer-ender3-v2-neo.cfg")).read()
    pa = subprocess.run(["node", "-e",
                         "process.stdout.write(require(process.argv[1]).generatePaGcode({material:'PLA',drive:'bowden'}))",
                         os.path.join(ROOT, "web", "pa_pattern.js")], capture_output=True, text=True, check=True).stdout
    first = subprocess.run(["node", "-e",
                            "process.stdout.write(require(process.argv[1]).generateFirstLayerGcode({material:'PETG',min:[30,30],max:[189,189]}))",
                            os.path.join(ROOT, "web", "first_layer.js")], capture_output=True, text=True, check=True).stdout
    macros = ("MONOLITH_INFO\nMONOLITH_SELFTEST\nMONOLITH_SET_PA MATERIAL=PLA VALUE=0.05\n"
              "MONOLITH_SET_ACCEL ACCEL=4000\nCANCEL_PRINT\nPRINT_END\nG28\nG1 Z248 F600\nPRINT_END\n"
              "MONOLITH_SET_INFO MODEL=\"Test 1\" SERIAL=\"SN-1\"\n")
    # Prüf-Makro: bricht ab, wenn das aktive Netz nicht dem erwarteten entspricht
    assert_macro = """
[gcode_macro _ERWARTE_NETZ]
gcode:
    {% set want = params.ART %}
    {% set name = printer.bed_mesh.profile_name %}
    {% set ok = (want == "keins" and name == "") or (want == "default" and name == "default")
                or (want == "adaptiv" and name.startswith("adaptive")) %}
    {% if not ok %}{action_raise_error("Netz falsch: erwartet " ~ want ~ ", aktiv '" ~ name ~ "'")}{% endif %}
"""
    assert_macro += """
[gcode_macro _ERWARTE_WERT]
gcode:
    {% set st = printer["gcode_macro _MONOLITH_STATE"] %}
    {% set gp = printer.gcode_move.gcode_position %}
    {% set vals = {"pa": printer.extruder.pressure_advance, "retract": printer.firmware_retraction.retract_length,
                   "fan_max": st.fan_max, "fan": printer.fan.speed, "material": st.material, "reason": st.pause_reason,
                   "paused": printer.pause_resume.is_paused|int, "target": printer.extruder.target,
                   "bed": printer.heater_bed.target, "x": gp.x, "y": gp.y, "z": gp.z,
                   "zoff": printer.gcode_move.homing_origin.z} %}
    {% set got = vals[params.NAME] %}
    {% set want = params.VALUE %}
    {% set ok = (got|string == want) or (got is number and (got - want|float)|abs < 0.001) %}
    {% if not ok %}{action_raise_error(params.NAME ~ ": erwartet " ~ want ~ ", ist " ~ got|string)}{% endif %}
"""
    neo_t = neo + assert_macro
    W = lambda n, v: "_ERWARTE_WERT NAME=%s VALUE=%s\n" % (n, v)
    materials = ("MONOLITH_SET_MESH MODE=off\nPRINT_START MATERIAL=PETG\n" + W("material", "petg") + W("retract", "1.0") +
                 W("target", "240") + W("bed", "80") + W("fan_max", "0.5") +
                 "M106 S255\nM106 S100\nM107\n" +
                 "MONOLITH_SET_MATERIAL MATERIAL=petg FAN=30 RETRACT=1.5 EXTRUDER=245\n" + W("retract", "1.5") + W("fan_max", "0.3") +
                 "MONOLITH_SET_PA MATERIAL=PETG VALUE=0.06\nPRINT_START MATERIAL=PETG\n" + W("pa", "0.06") + W("target", "245") +
                 "PRINT_START MATERIAL=PETG EXTRUDER=235\n" + W("target", "235") +
                 "G1 X100 Y100 Z2 F6000\nPAUSE REASON=runout\n" + W("paused", "1") + W("reason", "runout") + W("z", "12") +
                 "PAUSE\nUNLOAD_FILAMENT\nLOAD_FILAMENT MATERIAL=PETG\nRESUME\n" + W("paused", "0") + W("reason", "") +
                 W("x", "100") + W("y", "100") + W("z", "2") +
                 "M600\n" + W("reason", "filament_change") + "RESUME\n" +
                 "SET_GCODE_OFFSET Z_ADJUST=-0.05 MOVE=1\n" + W("zoff", "-0.05") +
                 "MONOLITH_SET_PA MATERIAL=PLA+ VALUE=0.033\n"
                 "PRINT_START MATERIAL=PLA+\n" + W("material", "pla") + W("target", "210") + W("pa", "0.033") + "PRINT_END\n"
                 # anderer Makro-Name und Parameter aus Slicer-Profilen
                 "START_PRINT BED_TEMP=70 EXTRUDER_TEMP=230 FILAMENT_TYPE=PETG\n" + W("target", "230") + W("bed", "70")
                 + W("material", "petg") + "END_PRINT\n" +
                 "LOAD_FILAMENT\nUNLOAD_FILAMENT TEMP=200\n"
                 # Extruder-Karte der App
                 "M109 S210\nSAVE_GCODE_STATE NAME=_ext\nM83\nG1 E10 F300\nG1 E-5 F300\nRESTORE_GCODE_STATE NAME=_ext\n"
                 "SET_PRESSURE_ADVANCE SMOOTH_TIME=0.03\nSET_PRESSURE_ADVANCE ADVANCE=0.05\n" + W("pa", "0.05")
                 # Z-Offset-Kalibrierung der App
                 + "SET_GCODE_OFFSET Z=0\nBED_MESH_CLEAR\nM140 S60\nM104 S150\nG28\nM190 S60\nM109 S150\nPROBE_CALIBRATE\n"
                 "TESTZ Z=-0.1\nTESTZ Z=0.05\nACCEPT\n")
    user_cfg = ("[gcode_macro _MONOLITH_USER_START]\ngcode:\n    SET_GCODE_VARIABLE MACRO=_MONOLITH_STATE VARIABLE=pause_reason VALUE='\"userstart\"'\n"
                "[gcode_macro _MONOLITH_USER_END]\ngcode:\n    SET_GCODE_VARIABLE MACRO=_MONOLITH_STATE VARIABLE=pause_reason VALUE='\"userend\"'\n")
    start_seq = ("MONOLITH_SET_MESH MODE=off\n"
                 "MONOLITH_SET_START SOAK=0.01 WIPE=1 WIPE_X0=30 WIPE_X1=60 WIPE_Y=210 WIPE_Z=1 WIPE_COUNT=2 PURGE=left PURGE_LEN=150 PURGE_E=12\n"
                 "PRINT_START MATERIAL=PLA\n" + W("z", "0.6") + W("reason", "userstart") + "PRINT_END\n"
                 "MONOLITH_SET_START PURGE=off WIPE=0\nPRINT_START\n" + W("reason", "userstart") + "PRINT_END\n" + W("reason", "")
                 + "MONOLITH_SET_START PURGE=adaptive\nPRINT_START\n" + W("z", "0.6") + "PRINT_END\n"
                 # Testlauf der App: gedachtes Teil in der Bettmitte -> adaptives Netz
                 + "MONOLITH_SET_MESH MODE=adaptive\nEXCLUDE_OBJECT_DEFINE RESET=1\n"
                 "EXCLUDE_OBJECT_DEFINE NAME=testlauf CENTER=110,110 POLYGON=[[90,90],[130,90],[130,130],[90,130]]\n"
                 "PRINT_START MATERIAL=PLA\n_ERWARTE_NETZ ART=adaptiv\nPRINT_END\nEXCLUDE_OBJECT_DEFINE RESET=1\n"
                 # Parken nach dem Druck: Standard links + Bett vorne, dann rechts ohne Bett, 25 mm hoch
                 + W("x", "0") + W("y", "235")
                 + "MONOLITH_SET_START END_PARK=right END_FRONT=0 END_LIFT=25\nBED_MESH_CLEAR\nG28\nG1 X100 Y100 Z5 F6000\nPRINT_END\n"
                 + W("x", "230") + W("y", "100") + W("z", "30")
                 + "MONOLITH_SET_START END_PARK=off END_FRONT=1 END_LIFT=0\nG28\nG1 X100 Y100 Z5 F6000\nCANCEL_PRINT\n"
                 + W("x", "100") + W("y", "235") + W("z", "5"))
    sensor_cfg = open(os.path.join(ROOT, "config", "optional", "monolith_filament_sensor.cfg")).read()
    sensor = ("MONOLITH_SET_MESH MODE=off\nSET_FILAMENT_SENSOR SENSOR=filament ENABLE=0\nPRINT_START\nG1 X50 Y50 Z3 F6000\n"
              "PAUSE REASON=runout\nRESUME\n" + W("paused", "0") + "PRINT_END\n")
    mesh_modes = ("PRINT_START BED=60 EXTRUDER=200 MATERIAL=PLA\n_ERWARTE_NETZ ART=default\nPRINT_END\n"   # adaptiv ohne Objekte -> ganzes Bett
                  "MONOLITH_SET_MESH MODE=off\nPRINT_START\n_ERWARTE_NETZ ART=keins\nPRINT_END\n"
                  "MONOLITH_SET_MESH MODE=saved\nPRINT_START\n_ERWARTE_NETZ ART=default\nPRINT_END\n"   # kein Profil -> ganzes Bett
                  "BED_MESH_CLEAR\nBED_MESH_PROFILE SAVE=default\nPRINT_START\n_ERWARTE_NETZ ART=default\nPRINT_END\n"
                  "MONOLITH_SET_MESH MODE=full MARGIN=8\nPRINT_START MATERIAL=PLA;PETG\n_ERWARTE_NETZ ART=default\nPRINT_END\n"
                  "MONOLITH_SET_MESH MODE=adaptive MARGIN=6\nPRINT_START MESH=off\n_ERWARTE_NETZ ART=keins\nPRINT_END\n")
    pa_check = pa.replace("M83 ; relative Extrusion", "_ERWARTE_NETZ ART=adaptiv\nM83 ; relative Extrusion", 1)
    # Parken ganz oben mit Z-Offset (Babystep): darf nicht über die Achsgrenze fahren,
    # und die Heizungen müssen in jedem Fall aus sein
    park_top = ("BED_MESH_CLEAR\nG28\nM104 S200\nM140 S60\nSET_GCODE_OFFSET Z=0.5\nG1 X100 Y100 Z249 F600\nPRINT_END\n"
                + W("target", "0") + W("bed", "0") +
                "G28\nSET_GCODE_OFFSET Z=0.5\nG1 X100 Y100 Z249 F600\nPAUSE\n" + W("paused", "1") + "CANCEL_PRINT\n" + W("target", "0")
                + "G28\nSET_GCODE_OFFSET X=3 Y=2\nG1 X100 Y100 Z5 F6000\nPRINT_END\n")
    cases = [
        ("neo_park_oben", neo_t, park_top),
        ("neo_netz_modi", neo_t, mesh_modes),
        ("neo_netz_adaptiv", neo_t, pa_check),
        ("neo_material_pause", neo_t, materials),
        ("neo_startablauf", neo_t, start_seq, {"monolith_user.cfg": user_cfg}),
        ("neo_start_adaptiv", neo_t, pa.replace("M83 ; relative Extrusion", "_ERWARTE_WERT NAME=reason VALUE=userstart\nM83 ; relative Extrusion", 1)
            .replace("PRINT_START", "MONOLITH_SET_START PURGE=adaptive\nPRINT_START", 1), {"monolith_user.cfg": user_cfg}),
        ("neo_filament_sensor", neo_t + "\n" + sensor_cfg, sensor),
        ("neo_erste_schicht", neo_t, first.replace("M83 ; relative Extrusion", "_ERWARTE_NETZ ART=adaptiv\n_ERWARTE_WERT NAME=target VALUE=240\nM83 ; relative Extrusion", 1)),
        ("neo_basis", neo, macros),
        ("neo_pa_muster", neo, pa),
        ("neo_usb_sensor", neo.replace("#[include input_shaper/shaper_usb.cfg]", "[include input_shaper/shaper_usb.cfg]"), "G28\n"),
        ("neo_zwei_sensoren", neo.replace("#[include input_shaper/shaper_usb.cfg]", "[include input_shaper/shaper_dual.cfg]"), "G28\n"),
    ]
    results = [run_case(c[0], c[1], c[2], dicts, stubs, c[3] if len(c) > 3 else None) for c in cases]
    if not all(results):
        sys.exit(1)
    print("KLIPPER-CHECK OK")


if __name__ == "__main__":
    main()
