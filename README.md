# monolithOS

Software für den 3D-Drucker! Ein angepasster Klipper, der auf einem Raspberry Pi läuft, und eine eigene Bedien-App für Browser und Smartphone.

## Architektur

```
 Smartphone-App / Browser  (eine Codebasis: web/)
            │  WebSocket + HTTP (JSON-RPC)
            ▼
 ┌──────────────── Raspberry Pi ────────────────┐
 │ nginx :80    ── liefert die App aus          │
 │   │  /websocket, /printer, /server …         │
 │   ▼                                          │
 │ Moonraker :7125   (API-Server, unverändert)  │
 │   │  Unix-Socket                             │
 │   ▼                                          │
 │ Klipper (unser Fork)                         │
 │   └─ klippy/extras/monolith.py               │
 └───────────────┬──────────────────────────────┘
                 │  USB/UART
                 ▼
     Mainboard-MCU (Klipper-MCU-Firmware)
```

**Warum Fork statt Neuentwicklung?** Klipper hat jahrelang erprobte Bewegungsplanung, Input Shaping, Pressure Advance und Unterstützung für praktisch jedes Mainboard. Eine Neuentwicklung würde viele Monate kosten und wäre am Ende weniger ausgereift. Wir ändern im Fork nur das, was den MonolithONE ausmacht, und holen regelmäßig Updates von Upstream.

**Warum Moonraker unverändert?** Moonraker ist die Standard-API. Unsere App, Slicer-Upload (PrusaSlicer, OrcaSlicer, Cura) und Fremd-Tools funktionieren damit direkt.

## Lizenz

Klipper und Moonraker stehen unter **GPLv3**. Für uns bedeutet das:

- Der Klipper-Fork inklusive `monolith.py` muss mit dem Drucker als Quellcode verfügbar sein (z. B. öffentliches GitHub-Repo, Link in der Anleitung).
- Die Web-/Smartphone-App spricht nur über die Netzwerk-API mit Moonraker und ist ein **eigenständiges Programm**. Wir dürfen sie unter einer eigenen Lizenz veröffentlichen, wenn wir wollen.
- Den Namen „Klipper“ nicht als Produktnamen verwenden. Beschreibung wie „basiert auf Klipper“ ist in Ordnung.

Das ist keine Rechtsberatung. Vor dem Verkaufsstart sollte das kurz juristisch geprüft werden.

## Verzeichnisse

| Pfad | Inhalt |
|---|---|
| `klippy_extras/monolith.py` | Klipper-Erweiterung: Gerätedaten, `MONOLITH_INFO`, `MONOLITH_SELFTEST`, Status-Objekt `monolith` für die App |
| `config/printer.cfg` | Druckerkonfiguration Bettschubser (Pins noch `TODO`) |
| `config/monolith_macros.cfg` | `PRINT_START`, `PRINT_END`, `CANCEL_PRINT`, Filament laden/entladen |
| `config/moonraker.conf` | Moonraker inkl. Update-Manager für Fork und App |
| `web/` | Die App (HTML/CSS/JS ohne Build-Schritt, installierbar als PWA) |
| `moonraker_components/monolith.py` | Moonraker-Erweiterung: Rollen (Admin/Bediener/Zuschauer) serverseitig, Benachrichtigungs-Einstellungen |
| `scripts/install.sh` | Komplettinstallation auf dem Raspberry Pi |
| `scripts/nginx-monolith.conf` | Webserver-Konfiguration |
| `moonraker_components/monolith.py` | Moonraker-Erweiterung: Rollen, Benachrichtigungen, Sicherungen, Diagnose |
| `tests/` | Unit-Tests, Klipper-Simulation (`klipper_check.py`), UI-Test gegen simulierten Moonraker |
| `.github/workflows/tests.yml` | Automatische Tests bei jeder Änderung |

## Installation auf dem Raspberry Pi (oder unter WSL)

1. **Raspberry Pi OS Lite (64-bit)** mit dem Raspberry Pi Imager flashen; dabei Hostname `monolith`, Benutzer, WLAN und SSH setzen.
2. Projekt **per git** holen – nur so funktionieren Updates über die App – und installieren:
   ```bash
   git clone https://github.com/paulgmck/monolith-os.git ~/monolith-os
   cd ~/monolith-os
   ./scripts/install.sh
   ```
3. App öffnen: `http://monolith.local/` (unter WSL: `http://localhost/`)

`install.sh` **verknüpft** Klipper-Erweiterung, Moonraker-Komponente, Makros und App mit `~/monolith-os`, statt sie zu kopieren. `printer.cfg` und die Sensor-Dateien in `input_shaper/` bleiben gerätespezifisch und werden nie überschrieben.

## Updates

- **In der App:** Admin-Einstellungen → Updates → „MonolithONE-Software“ aktualisieren. Moonraker holt die neue Version (`git pull` in `~/monolith-os`) und startet Klipper und Moonraker neu. Weil alles verknüpft ist, sind App, Makros und Erweiterungen danach sofort aktuell.
- **Im Terminal:** `cd ~/monolith-os && git pull && sudo systemctl restart klipper moonraker`
- Nur wenn sich `install.sh` oder `moonraker.conf` geändert haben (steht dann im Änderungsprotokoll), einmal `./scripts/install.sh` ausführen.
- Das Repository muss öffentlich sein oder der Drucker braucht Zugangsdaten für GitHub, sonst kann Moonraker nicht nach Updates suchen.

## Entwicklung

- Jede Änderung auf `main` löst die automatischen Tests aus (`.github/workflows/tests.yml`): Unit-Tests, Klipper-Simulation der Konfigurationen und Makros, UI-Test mit Screenshots.
- `monolith_macros.cfg` nicht auf dem Drucker ändern, sondern im Repository – sonst gilt der Stand als „lokal verändert“ und Updates werden blockiert. Eigene Makros in eine eigene Datei schreiben und in `printer.cfg` einbinden.
- Versionen als Git-Tags (`v0.5.0`, …) und `SOFTWARE_VERSION` in `klippy_extras/monolith.py` gemeinsam erhöhen.

## Mainboard: MCU-Firmware bauen und flashen

```bash
cd ~/klipper
make menuconfig      # Mikrocontroller, Bootloader-Offset und Kommunikation passend zum Board wählen
make
ls /dev/serial/by-id/*   # diese Adresse kommt in printer.cfg unter [mcu] serial:
```

Das Flashen hängt vom Board ab (SD-Karte, DFU oder `make flash FLASH_DEVICE=…`). Danach alle `TODO`-Werte in `printer.cfg` ausfüllen. Die Pinbelegung des Boards steht in `~/klipper/config/generic-<board>.cfg`.

**Erste Inbetriebnahme, immer in dieser Reihenfolge:**
1. `MONOLITH_SELFTEST`: Thermistoren plausibel?
2. `STEPPER_BUZZ STEPPER=stepper_x` (für jede Achse): richtige Richtung?
3. `QUERY_ENDSTOPS`: Endschalter auslösen und prüfen
4. `G28`, dann `PROBE_CALIBRATE` und `SAVE_CONFIG`
5. `PID_CALIBRATE HEATER=extruder TARGET=210` und `PID_CALIBRATE HEATER=heater_bed TARGET=60`
6. Optional: Input Shaper mit ADXL345 (`SHAPER_CALIBRATE`)

## Oberfläche (v0.5)

- **Aufbau:** Seitenleiste (Tablet: nur Symbole, Handy: Leiste unten), oben eine Live-Leiste mit Status, Düse, Bett und Fortschritt auf jeder Seite.
- **Widgets:** Jede Seite besteht aus Widgets. „Anpassen“ oben rechts: verschieben (Griff ziehen oder Pfeile), Breite ⅓/½/⅔/ganz, Höhe Auto/Mittel/Groß, ausblenden und wieder einblenden. Gespeichert pro Benutzer in Moonrakers Datenbank (`monolith_user`), für Zuschauer lokal im Browser.
- **Hell/Dunkel:** im Profil-Menü (Automatisch folgt dem Betriebssystem).
- **Profil-Menü oben rechts:** Mein Konto (Passwort ändern), Darstellung, Admin-Einstellungen (nur Admins), Abmelden.
- **Anmeldung:** Ohne Häkchen „angemeldet bleiben“ muss man sich nach jedem Neuladen neu anmelden.
- **Admin-Einstellungen:** eigener Bereich nur für Admins: Gerätedaten, Benutzer & Rechte, Benachrichtigungen, Kamera, Konfiguration, Sicherungen, Updates, Diagnose, Einrichtung.
- **Gerätedaten:** Name, Hersteller, Modell, Seriennummer, Inbetriebnahme, Standort, Notizen. Modell und Seriennummer speichert Klipper dauerhaft (`MONOLITH_SET_INFO`, `~/printer_data/monolith_device.json`).
- **Dateien:** Vorschaubilder, Druckdauer, Filament, Material, Schichthöhe und Slicer aus den Metadaten; Ordner, Sortierung, Löschen. Die Druck-Karte zeigt das Bild des laufenden Drucks.

## Verwaltung in der App (v0.4)

| Funktion | Wo | Technik |
|---|---|---|
| Konfiguration bearbeiten | Einstellungen | Datei laden/speichern über Moonrakers Datei-API, Prüfung (Sektionen, Syntax, SAVE_CONFIG-Block) vor dem Speichern, automatische Sicherung, danach `FIRMWARE_RESTART` mit Ergebnis. `moonraker.conf` ist nur lesbar. |
| Sicherungen | Einstellungen, roter Fehlerhinweis | Bei jedem erfolgreichen Klipper-Start sichert `moonraker_components/monolith.py` die Konfiguration („letzte funktionierende Version“). Wiederherstellen mit einem Klick, der aktuelle Stand wird vorher gesichert. Je Art 15 Sicherungen in `~/printer_data/monolith/backups/`. |
| Diagnose-Paket | Einstellungen | Zip mit Logs (je letzte 3 MB), Konfiguration (Zugangsdaten geschwärzt), System- und Versionsinfos; wird direkt heruntergeladen, bleibt nicht auf dem Drucker liegen. |
| Updates | Einstellungen | Moonrakers Update-Manager: Status, Suche, einzelne Komponente oder alles aktualisieren, Fortschritt live. Während eines Drucks gesperrt. |
| Bettnetz-Karte | Kalibrierung | Farbkarte (blau = tiefer, rot = höher), Kennzahlen, Hinweise je Bettschraube (anheben/absenken, ca. Umdrehungen bei M4), Tabellenansicht. |

Alle Verwaltungsfunktionen sind nur für Admins; die Moonraker-Komponente setzt das serverseitig durch.

## Kalibrierung: Input Shaper und Pressure Advance (v0.3)

**Input Shaper (automatisch, Tab „Kalibrierung“).** Sensor-Konfiguration in `config/input_shaper/` wählen und in `printer.cfg` einbinden:

| Datei | Aufbau | Ablauf in der App |
|---|---|---|
| `shaper_usb.cfg` | ein USB-Sensor (z. B. BTT ADXL345 V2 USB) | X messen → Sensor ans Bett → Y messen |
| `shaper_pi.cfg` | ein ADXL345 an den GPIO-Pins des Pi | wie oben |
| `shaper_dual.cfg` | Pi-Sensor am Druckkopf + USB-Sensor am Bett | ein Klick, beide Achsen |

Die App startet `SHAPER_CALIBRATE`, liest die Ergebnisse mit, zeigt Spektrum und Shaper-Vergleich und speichert per `SAVE_CONFIG`. Die empfohlene maximale Beschleunigung wird über `[save_variables]` (`monolith_variables.cfg`) bei jedem Start gesetzt. Voraussetzung: `numpy` in `~/klippy-env` (macht `install.sh`).

**Pressure Advance (Assistent).** Die App erzeugt ein Linien-Testmuster (21 Linien, langsam → schnell → langsam, je ein PA-Wert), lädt es hoch und druckt es. Danach wählt man die gleichmäßigste Linie; der Wert wird je Material gespeichert (`MONOLITH_SET_PA`) und von `PRINT_START … MATERIAL=[filament_type]` automatisch gesetzt. Voreinstellung: PLA, Bowden 0–1,0 in Schritten von 0,05.

## Doppelsonde: BLTouch für Z, BTT Eddy für Bed Mesh

*Optional, derzeit nicht Teil der Standardinstallation.* Dateien: `config/optional/`.

Klipper kennt nur eine Sonde. Deshalb ist der BTT Eddy die Klipper-Sonde (schneller `rapid_scan`), und der BLTouch arbeitet als Z-Endschalter, dessen Stift per `[servo]` gesteuert wird. `G28` fährt den Stift automatisch aus und ein. Z wird nur einmal angetastet, Klippers BLTouch-Selbstprüfungen entfallen.

Kalibrierung in dieser Reihenfolge:
1. `BLTOUCH_PIN_DOWN` / `BLTOUCH_PIN_UP` – Stift fährt aus/ein
2. `G28` (Hand am Netzschalter), beim ersten Mal den Stift beim Abwärtsfahren mit dem Finger antippen: Z muss stoppen
3. `Z_ENDSTOP_CALIBRATE` (Papiertest) → `ACCEPT` → `SAVE_CONFIG`
4. `G28`, `G1 X110 Y110 Z20`, dann `LDC_CALIBRATE_DRIVE_CURRENT CHIP=btt_eddy` → `SAVE_CONFIG`
5. `G28`, `G1 X110 Y110`, dann `PROBE_EDDY_CURRENT_CALIBRATE CHIP=btt_eddy` (Papiertest) → `SAVE_CONFIG`
6. App-Taste „Bett vermessen“ (`MONOLITH_MESH`)

## Funktionen der App (v0.2)

| Funktion | Technik |
|---|---|
| Temperaturverlauf | `server.temperature_store` (20 min) + Live-Werte, eigenes SVG-Diagramm |
| Verlauf | `server.history.list`, „Erneut drucken“ |
| Statistik | `server.history.totals` / `server.history.list`, Druckstunden, Material, Kosten |
| Kamera | crowsnest/ustreamer auf dem Pi, nginx `/webcam/`, Kameras in Moonrakers Datenbank (`server.webcams.*`) |
| Einrichtungsassistent | Startet beim ersten Öffnen für Admins: Name, Admin-Konto, Selbsttest, PID, Düsenabstand, Bett, Kamera. Status in Moonraker-DB `monolith/settings` |
| Spulenverwaltung | Spoolman (Port 7912) über Moonrakers `[spoolman]`, aktive Spule wählen |
| Benachrichtigungen | Moonraker `[notifier]` (Apprise): ntfy, Telegram oder beliebige Apprise-Adresse; App schreibt `monolith_notify.conf` |
| Benutzer & Rechte | Moonraker-Logins (`force_logins`), Rollen per `moonraker_components/monolith.py` serverseitig erzwungen |

**Rollen:** *Admin* darf alles. *Bediener* druckt, lädt hoch, steuert Temperaturen/Bewegung/Spulen, aber keine Konfiguration, Benutzer, Updates oder Neustarts des Systems. *Zuschauer* sieht nur zu; Not-Aus darf jeder.

**Bekannte Grenzen:**
- Der Kamera-Stream (`/webcam/`) ist nicht durch die Anmeldung geschützt – jeder im Netzwerk kann ihn öffnen.
- G-Code `SAVE_CONFIG` ist für Bediener erlaubt (nötig für Kalibrierung) und schreibt in `printer.cfg`.
- Unter WSL gibt es keine USB-Kameras (der WSL-Kernel hat keinen Webcam-Treiber). Zum Testen eine Handy-App wie „IP Webcam“ als Stream-Adresse eintragen.
- Browser-Benachrichtigungen funktionieren nur über https oder localhost; fürs Handy ntfy/Telegram nutzen.

## Smartphone-App

Die App in `web/` funktioniert auf zwei Wegen:

1. **Sofort, als PWA:** Auf dem Handy `http://monolith.local/` öffnen und „Zum Startbildschirm hinzufügen“ wählen.
2. **Später im App Store / Play Store:** Den gleichen Code mit [Capacitor](https://capacitorjs.com/) als native App verpacken. Die App fragt dann beim ersten Start nach der Druckeradresse und speichert sie. Die nötigen CORS-Einträge (`capacitor://localhost`) stehen bereits in `moonraker.conf`.

Für den Zugriff von unterwegs (außerhalb des Heimnetzes) braucht es einen Tunnel oder Cloud-Dienst. Das steht in der Roadmap.

## Tests

```bash
python3 tests/test_monolith.py      # Erweiterung, ohne Drucker
python3 tests/test_moonraker_component.py   # Rollen-Regeln, Benachrichtigungen, Sicherungen, Diagnose
python3 tests/klipper_check.py      # Konfigurationen, Makros, PA-Muster mit echtem Klipper (Simulation)
python3 tests/ui_mock_test.py       # App gegen simulierten Moonraker (benötigt Playwright + Chrome), Screenshots in tests/shots/
```

## Roadmap

| Phase | Inhalt |
|---|---|
| **0 – jetzt** | Grundgerüst: Erweiterung, Konfiguration, App, Installation |
| **1 – Inbetriebnahme** | Mainboard festlegen, Pins eintragen, Fork auf GitHub anlegen (`monolith`-Branch), erster Druck |
| **2 – Produkt** | Fertiges SD-Karten-Image (pi-gen/CustomPiOS), Seriennummer pro Gerät in der Fertigung, Einrichtungsassistent beim ersten Start (WLAN, Kalibrierung) |
| **3 – App** | Temperaturverlauf als Diagramm, Webcam-Stream (crowsnest), Druckvorschau, Push-Benachrichtigung bei Druckende, Login für Netzwerke mit mehreren Personen |
| **4 – Updates & Cloud** | OTA-Updates über Moonraker-Update-Manager mit eigenem Kanal, Fernzugriff, Store-Veröffentlichung |
