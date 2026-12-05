# MonolithONE – Moonraker-Komponente
#
# Wird nach ~/moonraker/moonraker/components/monolith.py verlinkt und in
# moonraker.conf mit einer [monolith]-Sektion aktiviert.
#
#   * Rollen: admin / bediener / zuschauer – serverseitig durchgesetzt
#   * Benachrichtigungen: schreibt monolith_notify.conf für Moonrakers [notifier]
#
# Endpunkte:
#   GET  /server/monolith/roles           -> {me: {username, role}, roles: {...}}
#   POST /server/monolith/roles           {username, role}       (nur admin)
#   GET  /server/monolith/notifications   -> {url, events}        (nur admin)
#   POST /server/monolith/notifications   {url, events}           (nur admin)
#   GET  /server/monolith/backups         -> {backups, last_good}     (nur admin)
#   POST /server/monolith/backups         {action: create|restore, …} (nur admin)
#   POST /server/monolith/diagnostics     -> {filename, size, data}   (nur admin)
#   GET  /server/monolith/firmware        -> {presets, state, …}      (nur admin)
#   POST /server/monolith/firmware        {action: build, preset, config?} (nur admin)
#        Baut Klipper-Firmware für das Drucker-Board oder einen USB-Sensor aus
#        ~/klipper; Fortschritt kommt als Websocket-Meldung notify_monolith_firmware,
#        das Ergebnis liegt zum Herunterladen unter /server/files/monolith_firmware/…
#
#   * Sicherungen: Jedes Mal, wenn Klipper erfolgreich startet, wird die
#     Konfiguration als "letzte funktionierende Version" gesichert.
#   * Diagnose-Paket: Logs, Konfiguration (Geheimnisse geschwärzt), Systeminfo
#
# This file may be distributed under the terms of the GNU GPLv3 license.

from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import pathlib
import re
import shlex
import shutil
import tempfile
import time
import zipfile

ROLES = ("admin", "bediener", "zuschauer")
NOTIFY_EVENTS = ("started", "paused", "resumed", "complete", "error", "cancelled")

# Moonrakers interne Pseudo-Benutzer (vertrauenswürdiges Netz, API-Schlüssel)
TRUSTED_USERS = ("_TRUSTED_USER_", "_API_KEY_USER_")

# Was ein Zuschauer zusätzlich zu reinen Lese-Anfragen darf
VIEWER_ALLOWED = {
    "/printer/objects/list", "/printer/objects/query", "/printer/objects/subscribe",
    "/printer/info", "/printer/query_endstops/status",
    "/printer/emergency_stop",          # Not-Aus darf jeder
    "/access/login", "/access/logout", "/access/refresh_jwt", "/access/oneshot_token",
    "/access/info", "/access/user/password",
    "/server/connection/identify", "/server/websocket/id",
}
# Lese-Anfragen unter diesen Pfaden sind trotzdem nicht für Zuschauer
VIEWER_DENIED_PREFIXES = ("/printer/", "/machine/", "/access/api_key", "/access/users")

# Nur Admins
ADMIN_ONLY = {
    "/access/users/list", "/access/api_key",
    "/server/monolith/notifications",
    "/server/history/reset_totals",
    "/server/monolith/backups",
    "/server/monolith/diagnostics",
    "/server/monolith/firmware",
}
# Nur Admins dürfen hier etwas ändern (Lesen dürfen Bediener)
ADMIN_WRITE = {"/server/restart", "/server/webcams/item", "/server/config"}
FILE_WRITE_ENDPOINTS = {
    "/server/files/upload", "/server/files/delete_file", "/server/files/move",
    "/server/files/copy", "/server/files/directory", "/server/files/zip",
}


def _touches_config(args):
    """True, wenn eine Datei-Anfrage den config-Ordner betrifft."""
    if str(args.get("root", "")).strip("/") == "config":
        return True
    for key in ("path", "source", "dest"):
        val = str(args.get(key, "")).lstrip("/")
        if val == "config" or val.startswith("config/"):
            return True
    return False


def decide(role, path, method, args):
    """Gibt None zurück, wenn erlaubt, sonst eine Fehlermeldung.

    role:   admin | bediener | zuschauer
    path:   HTTP-Pfad des Endpunkts, z. B. "/printer/gcode/script"
    method: "GET" | "POST" | "DELETE"
    args:   Parameter der Anfrage
    """
    if role == "admin":
        return None
    denied = "Keine Berechtigung (Rolle: %s)" % role

    if role == "zuschauer":
        if path in VIEWER_ALLOWED:
            return None
        if path == "/access/user" and method == "GET":
            return None
        if method == "GET" and not path.startswith(VIEWER_DENIED_PREFIXES) \
                and path not in ADMIN_ONLY:
            return None
        return denied

    if role == "bediener":
        if path in ADMIN_ONLY:
            return denied
        # Datenbank-Sicherungen/-Wiederherstellung, Moonraker-Neustart und
        # Kamera-Einstellungen sind Verwaltung
        if method != "GET" and (path in ADMIN_WRITE or
                                (path.startswith("/server/database/") and path != "/server/database/item")):
            return denied
        if path == "/access/user" and method in ("POST", "DELETE"):
            return denied
        if path == "/server/monolith/roles" and method != "GET":
            return denied
        if path.startswith("/machine/") and method != "GET":
            return denied
        if path in FILE_WRITE_ENDPOINTS and method != "GET" and _touches_config(args):
            return denied
        if path == "/server/database/item" and method != "GET" \
                and args.get("namespace") not in ("monolith_user",):
            return denied
        return None

    return "Unbekannte Rolle: %s" % role


# ---------------------------------------------------------------------- Firmware
# Vorlagen für "make menuconfig" – nur die Abweichungen von den Standardwerten,
# den Rest ergänzt "make olddefconfig". flash: wie die Datei auf das Board kommt.
FIRMWARE_PRESETS = [
    {"id": "creality_422", "label": "Creality 4.2.2 / 4.2.7 (Ender 3 V2, V2 Neo, Ender 3 Pro …)",
     "mcu": "stm32f103", "link": "serial", "output": "klipper.bin", "flash": "sd_unique",
     "config": ["CONFIG_MACH_STM32=y", "CONFIG_MACH_STM32F103=y",
                "CONFIG_STM32_FLASH_START_7000=y", "CONFIG_STM32_SERIAL_USART1=y"]},
    {"id": "creality_f401", "label": "Creality mit STM32F401 (Ender 3 S1, S1 Pro, Ender 3 V3 SE …)",
     "mcu": "stm32f401", "link": "serial", "output": "klipper.bin", "flash": "sd_unique",
     "config": ["CONFIG_MACH_STM32=y", "CONFIG_MACH_STM32F401=y",
                "CONFIG_STM32_FLASH_START_10000=y", "CONFIG_STM32_SERIAL_USART1=y"]},
    {"id": "skr_mini_e3_v2", "label": "BTT SKR Mini E3 V2", "mcu": "stm32f103", "link": "usb",
     "output": "klipper.bin", "flash": "sd_firmware",
     "config": ["CONFIG_MACH_STM32=y", "CONFIG_MACH_STM32F103=y",
                "CONFIG_STM32_FLASH_START_7000=y", "CONFIG_STM32_USB_PA11_PA12=y"]},
    {"id": "skr_mini_e3_v3", "label": "BTT SKR Mini E3 V3", "mcu": "stm32g0b1", "link": "usb",
     "output": "klipper.bin", "flash": "sd_firmware",
     "config": ["CONFIG_MACH_STM32=y", "CONFIG_MACH_STM32G0B1=y",
                "CONFIG_STM32_FLASH_START_2000=y", "CONFIG_STM32_USB_PA11_PA12=y"]},
    {"id": "octopus", "label": "BTT Octopus / Octopus Pro (STM32F446)", "mcu": "stm32f446", "link": "usb",
     "output": "klipper.bin", "flash": "sd_firmware",
     "config": ["CONFIG_LOW_LEVEL_OPTIONS=y", "CONFIG_MACH_STM32=y", "CONFIG_MACH_STM32F446=y",
                "CONFIG_STM32_FLASH_START_8000=y", "CONFIG_STM32_CLOCK_REF_12M=y",
                "CONFIG_STM32_USB_PA11_PA12=y"]},
    {"id": "skr_14", "label": "BTT SKR 1.3 / 1.4 (LPC1768)", "mcu": "lpc1768", "link": "usb",
     "output": "klipper.bin", "flash": "sd_firmware",
     "config": ["CONFIG_MACH_LPC176X=y", "CONFIG_MACH_LPC1768=y",
                "CONFIG_LPC_FLASH_START_4000=y", "CONFIG_LPC176X_USB=y"]},
    {"id": "rp2040_usb", "label": "USB-Beschleunigungssensor / Pico (RP2040)", "mcu": "rp2040", "link": "usb",
     "output": "klipper.uf2", "flash": "uf2",
     "config": ["CONFIG_MACH_RPXXXX=y", "CONFIG_MACH_RP2040=y"]},
]
KCONFIG_LINE = re.compile(r'^CONFIG_[A-Z0-9_]+=(y|n|-?\d+|0x[0-9a-fA-F]+|"[^"\\$`]*")$')


def firmware_preset(pid):
    return next((p for p in FIRMWARE_PRESETS if p["id"] == pid), None)


def kconfig_text(lines):
    """Prüft eigene Kconfig-Zeilen und gibt den Dateitext zurück."""
    out = []
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if not KCONFIG_LINE.match(line):
            raise ValueError("Ungültige Zeile: %s" % line[:80])
        out.append(line)
    if not any(l.startswith("CONFIG_MACH_") for l in out):
        raise ValueError("Es fehlt die Prozessor-Familie (CONFIG_MACH_…)")
    return "\n".join(out) + "\n"


def firmware_filename(preset, now=None):
    """Creality-Bootloader flasht nur Dateien mit neuem Namen; BTT will firmware.bin.
    Kurzer Name im 8.3-Format (fwTTHHMM.bin) – manche Bootloader lesen keine langen Namen."""
    flash = preset.get("flash") if preset else "sd_firmware"
    ext = os.path.splitext(preset.get("output", "klipper.bin"))[1] if preset else ".bin"
    if flash == "sd_unique":
        return time.strftime("fw%d%H%M", time.localtime(now)) + ext
    if flash == "uf2":
        return "klipper.uf2"
    return "firmware" + ext


def firmware_result(preset, custom, existing):
    """Welche Datei ist das Ergebnis, und wie kommt sie aufs Board?
    existing: Dateinamen im out-Ordner. Bei eigenen Einstellungen kann der
    Prozessor ein anderer sein als in der Vorlage (z. B. RP2040 -> .uf2)."""
    output = "klipper.uf2" if "klipper.uf2" in existing else "klipper.bin"
    if preset and not custom:
        output = preset["output"]
        flash = preset["flash"]
    elif output.endswith(".uf2"):
        flash = "uf2"
    elif preset and preset["output"].endswith(".bin"):
        flash = preset["flash"]
    else:
        flash = "sd_firmware"
    return output, flash


def firmware_error_hint(log_lines, error):
    """Verständliche Meldung für häufige Ursachen."""
    text = "\n".join(log_lines[-80:])
    for tool, pkg in (("arm-none-eabi-gcc", "gcc-arm-none-eabi binutils-arm-none-eabi libnewlib-arm-none-eabi"),
                      ("avr-gcc", "gcc-avr avr-libc binutils-avr")):
        if tool in text and re.search(r"not found|No such file|nicht gefunden", text):
            return ("Der Compiler für dieses Board fehlt (%s). Im monolithOS-Image ist er dabei; "
                    "sonst per SSH installieren: sudo apt install %s" % (tool, pkg))
    if "No space left" in text:
        return "Die SD-Karte des Pi ist voll."
    return error


class RoleStore:
    """Rollen als JSON-Datei im Moonraker-Datenordner."""

    def __init__(self, path):
        self.path = pathlib.Path(path)
        self.roles = {}
        try:
            self.roles = json.loads(self.path.read_text())
        except (OSError, ValueError):
            self.roles = {}

    def role_for(self, username):
        if username is None or username in TRUSTED_USERS:
            return "admin"
        if username in self.roles:
            return self.roles[username]
        # Erster angelegter Benutzer ist Admin, solange niemand eine Rolle hat
        if not self.roles:
            return "admin"
        return "zuschauer"

    def set_role(self, username, role):
        if role not in ROLES:
            raise ValueError("Ungültige Rolle: %s" % role)
        if role != "admin" and self.roles.get(username) == "admin" and \
                list(self.roles.values()).count("admin") <= 1:
            raise ValueError("Der letzte Admin kann nicht herabgestuft werden")
        self.roles[username] = role
        self._save()

    def remove(self, username):
        if self.roles.pop(username, None) is not None:
            self._save()

    def _save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent))
        with os.fdopen(fd, "w") as f:
            json.dump(self.roles, f, indent=2)
        os.replace(tmp, self.path)


SECRET_SECTION = "monolith_notify"


def build_notify_conf(url, events, use_secret=False):
    """use_secret: die Adresse (enthält Tokens) steht in moonraker.secrets
    außerhalb des config-Ordners – den config-Ordner kann jeder angemeldete
    Benutzer herunterladen."""
    events = [e for e in events if e in NOTIFY_EVENTS]
    if not url or not events:
        return "# Keine Benachrichtigungen eingerichtet (MonolithONE-App)\n"
    if "\n" in url or "\r" in url:
        raise ValueError("Ungültige Adresse")
    if not re.match(r"\w+?://", url):
        raise ValueError("Ungültige Adresse (erwartet z. B. ntfy://…)")
    return (
        "# Automatisch erzeugt von der MonolithONE-App – nicht von Hand ändern\n"
        "[notifier monolith]\n"
        "url: %s\n"
        "events: %s\n"
        "title: MonolithONE – {event_name}\n"
        "body: {event_message}\n" % ("{secrets.%s.url}" % SECRET_SECTION if use_secret else url, ", ".join(events))
    )


def store_secret(path, url):
    """Adresse in moonraker.secrets (JSON) ablegen. Gibt False zurück, wenn die
    Datei schon im INI-Format existiert – die wird nicht angefasst."""
    path = pathlib.Path(path)
    data = {}
    if path.exists():
        text = path.read_text()
        if text.strip():
            try:
                data = json.loads(text)
            except ValueError:
                return False
            if not isinstance(data, dict):
                return False
    if url:
        data[SECRET_SECTION] = {"url": url}
    else:
        data.pop(SECRET_SECTION, None)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return True


# ===================================================================== Sicherungen
CONFIG_PATTERNS = ("*.cfg", "*.conf", "input_shaper/*.cfg")
# Kopien, die Klipper bei SAVE_CONFIG selbst anlegt
KLIPPER_BACKUP_RE = re.compile(r"-\d{8}_\d{6}\.cfg$")
KEEP_PER_KIND = 15
BACKUP_ID_RE = re.compile(r"^[0-9]{8}-[0-9]{6}[a-z0-9_\-]*$")


def config_files(config_dir):
    """Alle Konfigurationsdateien (relativ), ohne .bak-Kopien."""
    config_dir = pathlib.Path(config_dir)
    files = set()
    for pat in CONFIG_PATTERNS:
        for f in config_dir.glob(pat):
            if f.is_file() and ".bak" not in f.name and not KLIPPER_BACKUP_RE.search(f.name):
                files.add(f.relative_to(config_dir).as_posix())
    return sorted(files)


def config_hash(config_dir, files):
    h = hashlib.sha256()
    for rel in files:
        h.update(rel.encode())
        h.update((pathlib.Path(config_dir) / rel).read_bytes())
    return h.hexdigest()


class BackupStore:
    def __init__(self, config_dir, backup_dir, now=time.time):
        self.config_dir = pathlib.Path(config_dir)
        self.backup_dir = pathlib.Path(backup_dir)
        self.now = now

    def list(self):
        out = []
        if not self.backup_dir.is_dir():
            return out
        for d in sorted(self.backup_dir.iterdir(), reverse=True):
            meta = d / "meta.json"
            if not d.is_dir() or not meta.is_file():
                continue
            try:
                info = json.loads(meta.read_text())
            except ValueError:
                continue
            info["id"] = d.name
            out.append(info)
        return out

    def last_good(self):
        for b in self.list():
            if b.get("kind") == "good":
                return b
        return None

    def snapshot(self, kind, label=""):
        files = config_files(self.config_dir)
        digest = config_hash(self.config_dir, files)
        if kind == "good":
            last = self.last_good()
            if last and last.get("hash") == digest:
                return None                      # unverändert
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(self.now()))
        bid = stamp + ("-" + kind if kind != "good" else "")
        target = self.backup_dir / bid
        n = 1
        while target.exists():
            n += 1
            target = self.backup_dir / ("%s-%d" % (bid, n))
        target.mkdir(parents=True)
        for rel in files:
            dst = target / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(self.config_dir / rel, dst)
        meta = {"time": self.now(), "kind": kind, "label": label[:80],
                "hash": digest, "files": files}
        (target / "meta.json").write_text(json.dumps(meta, indent=2))
        self._prune(kind)
        meta["id"] = target.name
        return meta

    def restore(self, bid):
        if not BACKUP_ID_RE.match(bid or ""):
            raise ValueError("Ungültige Sicherung")
        src = self.backup_dir / bid
        meta_file = src / "meta.json"
        if not meta_file.is_file():
            raise ValueError("Sicherung nicht gefunden")
        meta = json.loads(meta_file.read_text())
        self.snapshot("vor_wiederherstellung", "Automatisch vor Wiederherstellung")
        restored = []
        for rel in meta.get("files", []):
            if rel.startswith("/") or ".." in rel.split("/"):
                continue
            s_file = src / rel
            if s_file.is_file():
                dst = self.config_dir / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(s_file, dst)
                restored.append(rel)
        return restored

    def _prune(self, kind):
        same = [b for b in self.list() if b.get("kind") == kind]
        for old in same[KEEP_PER_KIND:]:
            shutil.rmtree(self.backup_dir / old["id"], ignore_errors=True)


# ===================================================================== Diagnose
SECRET_RE = re.compile(
    r"^(\s*(?:#\*#\s*)?(?:url|token|password|passwd|api_key|apikey|secret|bot_token|webhook)\s*[:=]\s*)(.+)$",
    re.IGNORECASE | re.MULTILINE)
LOG_TAIL_BYTES = 3 * 1024 * 1024


def redact(text):
    """Schwärzt Zugangsdaten (url:, token:, password: …) in Konfigurationen."""
    return SECRET_RE.sub(lambda m: m.group(1) + "***geschwärzt***", text)


def tail_bytes(path, limit=LOG_TAIL_BYTES):
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        if size > limit:
            f.seek(size - limit)
            f.readline()                         # angeschnittene Zeile verwerfen
        return f.read()


def build_diagnostics(data_path, info):
    data_path = pathlib.Path(data_path)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("system.json", json.dumps(info, indent=2, default=str))
        logs = data_path / "logs"
        for name in ("klippy.log", "moonraker.log", "crowsnest.log"):
            f = logs / name
            if f.is_file():
                zf.writestr("logs/" + name, tail_bytes(f))
        cfg = data_path / "config"
        for rel in config_files(cfg):
            try:
                text = (cfg / rel).read_text(errors="replace")
            except OSError:
                continue
            zf.writestr("config/" + rel, redact(text))
        zf.writestr("LIESMICH.txt",
                    "MonolithONE Diagnose-Paket\n"
                    "Zugangsdaten in der Konfiguration wurden geschwärzt.\n"
                    "Logs: jeweils die letzten 3 MB.\n")
    return buf.getvalue()


class MonolithComponent:
    def __init__(self, config):
        from ..common import APIDefinition, RequestType   # nur in Moonraker verfügbar
        self.server = config.get_server()
        data_path = pathlib.Path(self.server.get_app_args()["data_path"])
        self.store = RoleStore(data_path / "monolith" / "roles.json")
        self.notify_settings_path = data_path / "monolith" / "notifications.json"
        self.notify_conf_path = data_path / "config" / "monolith_notify.conf"

        self.server.register_endpoint(
            "/server/monolith/roles", RequestType.GET | RequestType.POST,
            self._handle_roles)
        self.server.register_endpoint(
            "/server/monolith/notifications", RequestType.GET | RequestType.POST,
            self._handle_notifications)
        self.server.register_event_handler(
            "authorization:user_deleted", self._on_user_deleted)
        self.server.register_event_handler(
            "authorization:user_created", self._on_user_created)

        self.data_path = data_path
        self.backups = BackupStore(data_path / "config", data_path / "monolith" / "backups")
        self.server.register_endpoint(
            "/server/monolith/backups", RequestType.GET | RequestType.POST,
            self._handle_backups)
        self.server.register_endpoint(
            "/server/monolith/diagnostics", RequestType.POST,
            self._handle_diagnostics)
        self.server.register_event_handler("server:klippy_ready", self._on_klippy_ready)

        # Firmware bauen
        self.klipper_path = pathlib.Path(os.path.expanduser(config.get("klipper_path", "~/klipper")))
        self.fw_dir = data_path / "monolith" / "firmware"
        self.fw_download = self.fw_dir / "download"
        self.fw = {"state": "idle", "preset": None, "log": [], "file": None, "size": 0, "time": None}
        try:
            self.fw_download.mkdir(parents=True, exist_ok=True)
            fm = self.server.lookup_component("file_manager")
            fm.register_directory("monolith_firmware", str(self.fw_download), full_access=False)
        except Exception:
            logging.exception("MonolithONE: Firmware-Ordner nicht verfügbar")
        self.server.register_notification("monolith:monolith_firmware")
        self.server.register_endpoint(
            "/server/monolith/firmware", RequestType.GET | RequestType.POST,
            self._handle_firmware)

        self._install_guard(APIDefinition)
        self._install_upload_guard()
        logging.info("MonolithONE: Rollen aktiv (%d Einträge)", len(self.store.roles))

    # ------------------------------------------------------------------ Durchsetzung
    def _install_guard(self, api_cls):
        original = api_cls.request
        comp = self

        def guarded(api_def, args, request_type, transport=None,
                    ip_addr=None, user=None):
            if user is not None:
                role = comp.store.role_for(user.username)
                method = getattr(request_type, "name", None) or "GET"
                err = decide(role, api_def.http_path, method, args or {})
                if err is not None:
                    async def _deny():
                        raise comp.server.error(err, 403)
                    return _deny()
            return original(api_def, args, request_type, transport, ip_addr, user)

        api_cls.request = guarded

    def _install_upload_guard(self):
        fm = self.server.lookup_component("file_manager")
        original = fm.finalize_upload
        comp = self

        async def guarded(form_args):
            user = form_args.get("current_user")
            if user is not None:
                role = comp.store.role_for(user.username)
                err = decide(role, "/server/files/upload", "POST", form_args)
                if err is not None:
                    tmp = form_args.get("tmp_file_path")
                    if tmp:
                        try:
                            os.remove(tmp)
                        except OSError:
                            pass
                    raise comp.server.error(err, 403)
            return await original(form_args)

        fm.finalize_upload = guarded

    # ------------------------------------------------------------------ Endpunkte
    async def _handle_roles(self, web_request):
        user = web_request.get_current_user()
        username = user.username if user is not None else None
        my_role = self.store.role_for(username)
        if web_request.get_request_type().name == "POST":
            if my_role != "admin":
                raise self.server.error("Nur Admins dürfen Rollen ändern", 403)
            target = web_request.get_str("username")
            role = web_request.get_str("role")
            try:
                self.store.set_role(target, role)
            except ValueError as e:
                raise self.server.error(str(e), 400)
        return {
            "me": {"username": username, "role": self.store.role_for(username)},
            "roles": dict(self.store.roles),
        }

    async def _handle_notifications(self, web_request):
        if web_request.get_request_type().name == "POST":
            url = web_request.get_str("url", "").strip()
            events = web_request.get_list("events", [])
            try:
                build_notify_conf(url, events)               # nur prüfen
                secret_ok = store_secret(self.data_path / "moonraker.secrets", url)
                conf = build_notify_conf(url, events, use_secret=secret_ok)
            except ValueError as e:
                raise self.server.error(str(e), 400)
            except OSError as e:
                raise self.server.error("Konnte nicht speichern: %s" % e, 500)
            self.notify_conf_path.write_text(conf)
            self.notify_settings_path.parent.mkdir(parents=True, exist_ok=True)
            self.notify_settings_path.write_text(
                json.dumps({"url": url, "events": list(events)}))
            # Notifier werden nur beim Start geladen -> Moonraker neu starten
            self.server.restart(delay=1.0)
            return {"url": url, "events": list(events), "restarting": True}
        try:
            return json.loads(self.notify_settings_path.read_text())
        except (OSError, ValueError):
            return {"url": "", "events": []}

    # ------------------------------------------------------------------ Sicherungen
    async def _on_klippy_ready(self):
        try:
            meta = self.backups.snapshot("good", "Klipper erfolgreich gestartet")
            if meta:
                logging.info("MonolithONE: Konfiguration gesichert (%s)", meta["id"])
        except Exception:
            logging.exception("MonolithONE: Sicherung fehlgeschlagen")

    async def _handle_backups(self, web_request):
        if web_request.get_request_type().name == "POST":
            action = web_request.get_str("action")
            if action == "create":
                meta = self.backups.snapshot("manuell", web_request.get_str("label", ""))
                return {"created": meta}
            if action == "restore":
                try:
                    restored = self.backups.restore(web_request.get_str("id"))
                except ValueError as e:
                    raise self.server.error(str(e), 400)
                return {"restored": restored}
            raise self.server.error("Unbekannte Aktion", 400)
        items = self.backups.list()
        good = self.backups.last_good()
        return {"backups": [{k: v for k, v in b.items() if k != "hash"} for b in items],
                "last_good": good["id"] if good else None}

    # ------------------------------------------------------------------ Diagnose
    async def _handle_diagnostics(self, web_request):
        info = {"erstellt": time.strftime("%Y-%m-%d %H:%M:%S")}
        try:
            info["moonraker_version"] = self.server.get_app_args().get("software_version")
        except Exception:
            pass
        try:
            info["klippy"] = self.server.get_klippy_info()
        except Exception:
            pass
        machine = self.server.lookup_component("machine", None)
        if machine is not None and hasattr(machine, "get_system_info"):
            info["system"] = machine.get_system_info()
        info["sicherungen"] = [{k: b.get(k) for k in ("id", "kind", "label", "time")}
                               for b in self.backups.list()[:10]]
        info["benutzer_anzahl"] = len(self.store.roles)
        # Letzter Firmware-Bau mit Log und den verwendeten Einstellungen (.config)
        fw = self._fw_status()
        try:
            fw["configs"] = {p.name: p.read_text(errors="replace")[:20000]
                             for p in sorted(self.fw_dir.glob("*.config"))}
        except OSError:
            pass
        info["firmware"] = fw
        loop = self.server.get_event_loop()
        data = await loop.run_in_thread(build_diagnostics, self.data_path, info)
        name = "monolith_diagnose_%s.zip" % time.strftime("%Y%m%d-%H%M%S")
        return {"filename": name, "size": len(data),
                "data": base64.b64encode(data).decode()}

    # ------------------------------------------------------------------ Firmware
    async def _handle_firmware(self, web_request):
        if web_request.get_request_type().name == "POST":
            action = web_request.get_str("action")
            if action != "build":
                raise self.server.error("Unbekannte Aktion", 400)
            if self.fw["state"] == "building":
                raise self.server.error("Es wird schon gebaut", 409)
            preset = firmware_preset(web_request.get_str("preset", ""))
            lines = web_request.get("config", None)
            if isinstance(lines, str):
                lines = lines.split("\n")
            if lines is not None and not isinstance(lines, list):
                raise self.server.error("config muss eine Liste von Zeilen sein", 400)
            if preset is None and not lines:
                raise self.server.error("Unbekannte Vorlage", 400)
            try:
                text = kconfig_text(lines if lines else preset["config"])
            except ValueError as e:
                raise self.server.error(str(e), 400)
            if await self._printing():
                raise self.server.error("Nicht während eines Drucks – das Bauen bremst den Pi aus.", 409)
            if not (self.klipper_path / "Makefile").exists():
                raise self.server.error("Klipper-Quellen nicht gefunden (%s)" % self.klipper_path, 500)
            if self.fw["state"] == "building":          # zweiter Klick während der Prüfung oben
                raise self.server.error("Es wird schon gebaut", 409)
            pid = preset["id"] if preset else "eigene"
            self.fw = {"state": "building", "preset": pid, "log": [], "file": None, "size": 0,
                       "time": time.time(), "custom": bool(lines)}
            self.server.get_event_loop().create_task(self._fw_build(pid, preset, text))
            return {"state": "building"}
        return {"presets": FIRMWARE_PRESETS, "status": self._fw_status()}

    def _fw_status(self):
        st = dict(self.fw)
        st["log"] = st["log"][-300:]
        return st

    async def _printing(self):
        try:
            kapis = self.server.lookup_component("klippy_apis")
            res = await kapis.query_objects({"print_stats": None}, default={})
            return (res.get("print_stats") or {}).get("state") in ("printing", "paused")
        except Exception:
            return False

    def _fw_log(self, line):
        line = line.rstrip()
        if not line:
            return
        self.fw["log"].append(line)
        if len(self.fw["log"]) > 2000:
            del self.fw["log"][:1000]
        self.server.send_event("monolith:monolith_firmware", {"line": line, "state": self.fw["state"]})

    async def _fw_build(self, pid, preset, text):
        shell = self.server.lookup_component("shell_command")
        cfg = self.fw_dir / ("%s.config" % pid)
        out = self.fw_dir / ("out_%s" % pid)
        ok = False
        try:
            self.fw_dir.mkdir(parents=True, exist_ok=True)
            cfg.write_text(text)
            base = "make KCONFIG_CONFIG=%s OUT=%s" % (shlex.quote(str(cfg)), shlex.quote(str(out) + "/"))
            jobs = max(1, min(4, os.cpu_count() or 1))
            steps = [("Aufräumen", base + " clean"),
                     ("Einstellungen", base + " olddefconfig"),
                     ("Bauen", "nice -n 10 " + base + " -j%d" % jobs)]
            for title, cmd in steps:
                self._fw_log("== %s ==" % title)
                scmd = shell.build_shell_command(
                    cmd, callback=lambda b: self._fw_log(b.decode("utf-8", "replace")),
                    std_err_callback=lambda b: self._fw_log(b.decode("utf-8", "replace")),
                    cwd=str(self.klipper_path))
                if not await scmd.run(timeout=1200.0, verbose=True, log_complete=False):
                    raise RuntimeError("Schritt „%s“ fehlgeschlagen" % title)
            existing = {p.name for p in out.iterdir()} if out.is_dir() else set()
            output, flash = firmware_result(preset, self.fw.get("custom"), existing)
            src = out / output
            if not src.exists():
                raise RuntimeError("Ergebnis %s fehlt" % output)
            for old in self.fw_download.glob("*"):
                old.unlink()
            name = firmware_filename({"output": output, "flash": flash})
            shutil.copyfile(src, self.fw_download / name)
            self.fw.update(file=name, size=src.stat().st_size, flash=flash)
            ok = True
        except Exception as e:
            logging.exception("MonolithONE: Firmware-Bau fehlgeschlagen")
            self.fw["error"] = firmware_error_hint(self.fw["log"], str(e))
        self.fw["state"] = "done" if ok else "error"
        self._fw_log("== Fertig: %s ==" % self.fw["file"] if ok else "== Fehler: %s ==" % self.fw.get("error"))

    def _on_user_created(self, user):
        """Der allererste Benutzer wird fest Admin – egal mit welchem Programm er
        angelegt wurde. Sonst wäre jeder weitere Benutzer auch Admin, bis
        jemand Rollen vergibt."""
        name = user.get("username") if isinstance(user, dict) else None
        if name and not self.store.roles:
            try:
                self.store.set_role(name, "admin")
            except ValueError:
                pass

    def _on_user_deleted(self, user):
        name = user.get("username") if isinstance(user, dict) else None
        if name:
            self.store.remove(name)


def load_component(config):
    return MonolithComponent(config)
