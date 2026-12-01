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


def run_case(name, printer_cfg_text, gcode, dicts, stubs):
    cfg_dir = os.path.join(WORK, name)
    shutil.copytree(os.path.join(ROOT, "config"), cfg_dir)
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
    neo_t = neo + assert_macro
    mesh_modes = ("PRINT_START BED=60 EXTRUDER=200 MATERIAL=PLA\n_ERWARTE_NETZ ART=default\nPRINT_END\n"   # adaptiv ohne Objekte -> ganzes Bett
                  "MONOLITH_SET_MESH MODE=off\nPRINT_START\n_ERWARTE_NETZ ART=keins\nPRINT_END\n"
                  "MONOLITH_SET_MESH MODE=saved\nPRINT_START\n_ERWARTE_NETZ ART=default\nPRINT_END\n"   # kein Profil -> ganzes Bett
                  "BED_MESH_CLEAR\nBED_MESH_PROFILE SAVE=default\nPRINT_START\n_ERWARTE_NETZ ART=default\nPRINT_END\n"
                  "MONOLITH_SET_MESH MODE=full MARGIN=8\nPRINT_START MATERIAL=PLA;PETG\n_ERWARTE_NETZ ART=default\nPRINT_END\n"
                  "MONOLITH_SET_MESH MODE=adaptive MARGIN=6\nPRINT_START MESH=off\n_ERWARTE_NETZ ART=keins\nPRINT_END\n")
    pa_check = pa.replace("M83 ; relative Extrusion", "_ERWARTE_NETZ ART=adaptiv\nM83 ; relative Extrusion", 1)
    cases = [
        ("neo_netz_modi", neo_t, mesh_modes),
        ("neo_netz_adaptiv", neo_t, pa_check),
        ("neo_basis", neo, macros),
        ("neo_pa_muster", neo, pa),
        ("neo_usb_sensor", neo.replace("#[include input_shaper/shaper_usb.cfg]", "[include input_shaper/shaper_usb.cfg]"), "G28\n"),
        ("neo_zwei_sensoren", neo.replace("#[include input_shaper/shaper_usb.cfg]", "[include input_shaper/shaper_dual.cfg]"), "G28\n"),
    ]
    results = [run_case(n, c, g, dicts, stubs) for n, c, g in cases]
    if not all(results):
        sys.exit(1)
    print("KLIPPER-CHECK OK")


if __name__ == "__main__":
    main()
