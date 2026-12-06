#!/usr/bin/env bash
# =====================================================================
#  MonolithONE – Installation auf dem Raspberry Pi
#  Getestet für: Raspberry Pi OS Lite (Bookworm, 64-bit), Pi 3B+/4/5
#
#  Aufruf (als normaler Benutzer, NICHT als root):
#     ./scripts/install.sh
#
#  Installiert:
#    1. Klipper (unser Fork) + klippy-env + systemd-Dienst
#    2. Moonraker + systemd-Dienst
#    3. monolith.py-Erweiterung, printer.cfg, Makros, moonraker.conf
#    4. nginx mit der MonolithONE-App
# =====================================================================
set -euo pipefail

KLIPPER_REPO="${KLIPPER_REPO:-https://github.com/Klipper3d/klipper.git}"   # später: unser Fork
KLIPPER_BRANCH="${KLIPPER_BRANCH:-master}"                                  # später: monolith
MOONRAKER_REPO="${MOONRAKER_REPO:-https://github.com/Arksine/moonraker.git}"
INSTALL_CAMERA="${INSTALL_CAMERA:-1}"       # crowsnest (Webcam-Stream)
INSTALL_SPOOLMAN="${INSTALL_SPOOLMAN:-1}"   # Spoolman (Spulenverwaltung)
PRINTER_TEMPLATE="${PRINTER_TEMPLATE:-printer.cfg}"   # Vorlage aus config/ für die erste printer.cfg
# MONOLITH_IMAGE=1: Bau eines SD-Karten-Images (chroot, kein laufendes systemd).
# Dienste werden nur aktiviert, nicht gestartet; Raspberry Pi wird angenommen.
MONOLITH_IMAGE="${MONOLITH_IMAGE:-0}"

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="$HOME/printer_data"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

# Verknüpfen statt kopieren: Dann bringt ein Update über die App
# (git pull in ~/monolith-os) neue Erweiterungen, Makros und App automatisch mit.
# Liegt das Projekt im Windows-Dateisystem (/mnt/…), wird kopiert.
link_or_copy() {   # Quelle Ziel
  mkdir -p "$(dirname "$2")"
  if [ "$LINK_MODE" = "1" ]; then
    ln -sfn "$1" "$2"
  else
    rm -rf "$2"; cp -r "$1" "$2"
  fi
}
case "$SRC_DIR" in
  /mnt/*) LINK_MODE=0; echo "Hinweis: Projekt liegt unter /mnt – Dateien werden kopiert, App-Updates gehen erst nach einem Klon in ~/monolith-os." ;;
  *)      LINK_MODE=1 ;;
esac
if [ "$SRC_DIR" != "$HOME/monolith-os" ] || [ ! -d "$SRC_DIR/.git" ]; then
  echo "Hinweis: Für Updates über die App das Projekt per 'git clone' nach ~/monolith-os holen (siehe README)."
fi

if [ "$(id -u)" -eq 0 ]; then
  echo "Bitte als normaler Benutzer ausführen (sudo wird bei Bedarf abgefragt)." >&2
  exit 1
fi

log "Systempakete"
sudo apt-get update
sudo apt-get install -y git nginx python3-venv python3-dev curl unzip

# Zugriff auf den seriellen USB-Port des Druckers
sudo usermod -aG dialout,tty "$USER"
# CH340 (Creality-Mainboard) und Klipper-USB-Geräte (z. B. BTT Eddy/RP2040)
sudo tee /etc/udev/rules.d/99-monolith-printer.rules >/dev/null <<'RULES'
SUBSYSTEM=="tty", ATTRS{idVendor}=="1a86", ATTRS{idProduct}=="7523", MODE="0666", GROUP="dialout"
SUBSYSTEM=="tty", ATTRS{idVendor}=="1d50", ATTRS{idProduct}=="614e", MODE="0666", GROUP="dialout"
RULES

log "Verzeichnisse"
mkdir -p "$DATA_DIR"/{config,gcodes,logs,comms,systemd}

# --------------------------------------------------------------------- Klipper
log "Klipper"
if [ ! -d "$HOME/klipper" ]; then
  git clone -b "$KLIPPER_BRANCH" "$KLIPPER_REPO" "$HOME/klipper"
fi
# Abhängigkeiten selbst installieren. Klippers install-debian.sh verlangt
# teils noch "python-dev", das es auf neuen Debian/Ubuntu-Versionen nicht mehr gibt.
sudo apt-get install -y \
  python3-venv python3-dev libffi-dev build-essential pkg-config \
  libncurses-dev libusb-1.0-0 libusb-1.0-0-dev \
  avrdude gcc-avr binutils-avr avr-libc \
  stm32flash dfu-util libnewlib-arm-none-eabi gcc-arm-none-eabi binutils-arm-none-eabi

if [ ! -x "$HOME/klippy-env/bin/python" ]; then
  python3 -m venv "$HOME/klippy-env"
fi
"$HOME/klippy-env/bin/pip" install --upgrade pip
"$HOME/klippy-env/bin/pip" install -r "$HOME/klipper/scripts/klippy-requirements.txt"
# numpy wird für die Input-Shaper-Messung (SHAPER_CALIBRATE) gebraucht
"$HOME/klippy-env/bin/pip" install numpy || echo "WARNUNG: numpy fehlt – Input Shaper geht erst nach: ~/klippy-env/bin/pip install numpy"

# Auf dem Raspberry Pi: SPI + "Linux-MCU" für einen ADXL345 an den GPIO-Pins
if [ "$MONOLITH_IMAGE" = "1" ] || grep -qi raspberry /proc/device-tree/model 2>/dev/null; then
  log "Raspberry Pi erkannt: SPI und Klipper-Host-MCU (für ADXL345 am Pi)"
  sudo raspi-config nonint do_spi 0 || true
  sudo raspi-config nonint do_i2c 0 || true     # für MPU-6050/9250 am Pi
  (
    cd "$HOME/klipper"
    printf 'CONFIG_MACH_LINUX=y\n' > /tmp/monolith-hostmcu.config
    make clean KCONFIG_CONFIG=/tmp/monolith-hostmcu.config
    make olddefconfig KCONFIG_CONFIG=/tmp/monolith-hostmcu.config
    make -j"$(nproc)" KCONFIG_CONFIG=/tmp/monolith-hostmcu.config
    make flash KCONFIG_CONFIG=/tmp/monolith-hostmcu.config
    make clean KCONFIG_CONFIG=/tmp/monolith-hostmcu.config
  ) || echo "WARNUNG: Host-MCU konnte nicht gebaut werden"
  sudo cp "$HOME/klipper/scripts/klipper-mcu.service" /etc/systemd/system/
  sudo systemctl enable klipper-mcu.service
fi

# Unsere Klipper-Erweiterung einhängen
link_or_copy "$SRC_DIR/klippy_extras/monolith.py" "$HOME/klipper/klippy/extras/monolith.py"
# Für den Update-Manager: unsere Datei ist kein "fremder" Inhalt im Klipper-Repo
grep -qx "klippy/extras/monolith.py" "$HOME/klipper/.git/info/exclude" 2>/dev/null || \
  echo "klippy/extras/monolith.py" >> "$HOME/klipper/.git/info/exclude"

# Klipper mit printer_data-Struktur starten
cat > "$DATA_DIR/systemd/klipper.env" <<EOF
KLIPPER_ARGS="$HOME/klipper/klippy/klippy.py $DATA_DIR/config/printer.cfg -l $DATA_DIR/logs/klippy.log -I $DATA_DIR/comms/klippy.serial -a $DATA_DIR/comms/klippy.sock"
EOF
sudo tee /etc/systemd/system/klipper.service >/dev/null <<EOF
[Unit]
Description=Klipper 3D-Drucker-Firmware (MonolithONE)
After=network-online.target
Wants=udev.target

[Service]
Type=simple
User=$USER
SupplementaryGroups=dialout tty
RemainAfterExit=yes
WorkingDirectory=$HOME/klipper
EnvironmentFile=$DATA_DIR/systemd/klipper.env
ExecStart=$HOME/klippy-env/bin/python \$KLIPPER_ARGS
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

# --------------------------------------------------------------------- Konfiguration
log "Konfiguration"
# printer.cfg gehört dem Gerät (Kalibrierwerte aus SAVE_CONFIG) -> nie überschreiben
[ -e "$DATA_DIR/config/printer.cfg" ] || cp "$SRC_DIR/config/$PRINTER_TEMPLATE" "$DATA_DIR/config/printer.cfg"
STAMP="$(date +%Y%m%d-%H%M%S)"
# Makros gehören zur Software: verknüpft, kommen mit jedem Update mit
if [ -f "$DATA_DIR/config/monolith_macros.cfg" ] && [ ! -L "$DATA_DIR/config/monolith_macros.cfg" ]; then
  mv "$DATA_DIR/config/monolith_macros.cfg" "$DATA_DIR/config/monolith_macros.cfg.bak-$STAMP"
fi
link_or_copy "$SRC_DIR/config/monolith_macros.cfg" "$DATA_DIR/config/monolith_macros.cfg"
# moonraker.conf enthält Geräteeinstellungen: ersetzen, alte Version sichern
if [ -e "$DATA_DIR/config/moonraker.conf" ] && ! cmp -s "$SRC_DIR/config/moonraker.conf" "$DATA_DIR/config/moonraker.conf"; then
  cp "$DATA_DIR/config/moonraker.conf" "$DATA_DIR/config/moonraker.conf.bak-$STAMP"
  echo "  moonraker.conf aktualisiert (Sicherung: moonraker.conf.bak-$STAMP)"
fi
cp "$SRC_DIR/config/moonraker.conf" "$DATA_DIR/config/moonraker.conf"
# Sensor-Konfigurationen für den Input Shaper (enthalten gerätespezifische
# Seriennummern -> vorhandene Dateien nicht überschreiben)
mkdir -p "$DATA_DIR/config/input_shaper"
cp -n "$SRC_DIR"/config/input_shaper/*.cfg "$DATA_DIR/config/input_shaper/"
[ -e "$DATA_DIR/monolith_serial" ] || echo "MONO1-DEV-0001" > "$DATA_DIR/monolith_serial"
# Wird von der App (Benachrichtigungen) überschrieben; muss existieren, sonst startet Moonraker nicht
[ -e "$DATA_DIR/config/monolith_notify.conf" ] || \
  echo "# Keine Benachrichtigungen eingerichtet (MonolithONE-App)" > "$DATA_DIR/config/monolith_notify.conf"

# --------------------------------------------------------------------- Moonraker
log "Moonraker"
if [ ! -d "$HOME/moonraker" ]; then
  git clone "$MOONRAKER_REPO" "$HOME/moonraker"
fi
# MonolithONE-Komponente (Rollen, Benachrichtigungen) vor dem ersten Start einhängen
link_or_copy "$SRC_DIR/moonraker_components/monolith.py" "$HOME/moonraker/moonraker/components/monolith.py"
grep -qx "moonraker/components/monolith.py" "$HOME/moonraker/.git/info/exclude" 2>/dev/null || \
  echo "moonraker/components/monolith.py" >> "$HOME/moonraker/.git/info/exclude"
if [ "$MONOLITH_IMAGE" = "1" ]; then
  "$HOME/moonraker/scripts/install-moonraker.sh" -f -z -c "$DATA_DIR/config/moonraker.conf"
else
  "$HOME/moonraker/scripts/install-moonraker.sh" -f -c "$DATA_DIR/config/moonraker.conf"
fi

# Moonraker darf Klipper/Moonraker neu starten
printf '%s\n' klipper moonraker klipper-mcu crowsnest Spoolman > "$DATA_DIR/moonraker.asvc"

# --------------------------------------------------------------------- Kamera (crowsnest)
if [ "$INSTALL_CAMERA" = "1" ]; then
  log "Kamera-Dienst (crowsnest)"
  [ -d "$HOME/crowsnest" ] || git clone -b v5 https://github.com/mainsail-crew/crowsnest.git "$HOME/crowsnest"
  cat > "$HOME/crowsnest/tools/.config" <<CNCONF
BASE_USER="$USER"
CROWSNEST_USTREAMER_REPO_SHIP="https://github.com/pikvm/ustreamer.git"
CROWSNEST_USTREAMER_REPO_BRANCH="master"
CROWSNEST_CONFIG_PATH="$DATA_DIR/config"
CROWSNEST_LOG_PATH="$DATA_DIR/logs"
CROWSNEST_ENV_PATH="$DATA_DIR/systemd"
CROWSNEST_VENV_PATH="$HOME/crowsnest-env"
CROWSNEST_ADD_CROWSNEST_MOONRAKER="0"
CNCONF
  (cd "$HOME/crowsnest" && sudo CROWSNEST_UNATTENDED=1 make install) || \
    echo "WARNUNG: crowsnest fehlgeschlagen – später: cd ~/crowsnest && sudo make install"
  # USB-Kameras melden sich beim Booten oft erst nach crowsnest an, oder werden
  # später eingesteckt. Dann beendet sich crowsnest ("No usable Devices") –
  # deshalb ohne Aufgeben alle 15 s neu versuchen.
  sudo mkdir -p /etc/systemd/system/crowsnest.service.d
  printf '[Unit]\nStartLimitIntervalSec=0\n\n[Service]\nRestart=always\nRestartSec=15\n' | \
    sudo tee /etc/systemd/system/crowsnest.service.d/monolith.conf >/dev/null
fi

# --------------------------------------------------------------------- Spulenverwaltung (Spoolman)
if [ "$INSTALL_SPOOLMAN" = "1" ]; then
  log "Spulenverwaltung (Spoolman)"
  if [ ! -d "$HOME/Spoolman" ]; then
    curl -fsSL -o /tmp/spoolman.zip https://github.com/Donkie/Spoolman/releases/latest/download/spoolman.zip
    unzip -q /tmp/spoolman.zip -d "$HOME/Spoolman"
    cp "$HOME/Spoolman/.env.example" "$HOME/Spoolman/.env"
  fi
  (cd "$HOME/Spoolman" && bash ./scripts/install.sh -systemd=yes) || \
    echo "WARNUNG: Spoolman fehlgeschlagen – später: cd ~/Spoolman && bash scripts/install.sh -systemd=yes"
fi

# --------------------------------------------------------------------- App + nginx
log "MonolithONE App"
# nginx liefert die App direkt aus dem Projekt aus (bzw. aus einer Kopie)
APP_DIR="$SRC_DIR/web"
if [ "$LINK_MODE" != "1" ]; then
  APP_DIR="$HOME/monolith-app"; rm -rf "$APP_DIR"; cp -r "$SRC_DIR/web" "$APP_DIR"
fi
chmod o+x "$HOME"      # nginx (www-data) muss das Home-Verzeichnis durchqueren dürfen
chmod -R o+rX "$APP_DIR"

sed "s|__APP_DIR__|$APP_DIR|" "$SRC_DIR/scripts/nginx-monolith.conf" \
  | sudo tee /etc/nginx/sites-available/monolith >/dev/null
sudo mkdir -p /etc/nginx/monolith-instances    # weitere Drucker an diesem Pi
sudo ln -sf /etc/nginx/sites-available/monolith /etc/nginx/sites-enabled/monolith
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t

# --------------------------------------------------------------------- Dienste
if [ "$MONOLITH_IMAGE" = "1" ]; then
  log "Dienste aktivieren (Image – Start beim ersten Booten)"
  sudo systemctl enable klipper moonraker nginx
  log "Fertig (Image)"
  exit 0
fi
log "Dienste starten"
sudo systemctl daemon-reload
sudo systemctl enable klipper moonraker
# restart, damit bei erneutem Ausführen die neue Konfiguration greift
systemctl list-unit-files klipper-mcu.service >/dev/null 2>&1 && sudo systemctl restart klipper-mcu || true
sudo systemctl restart klipper moonraker nginx

log "Fertig"
echo "App:  http://$(hostname).local/"
echo "Nächster Schritt: MCU-Firmware bauen und flashen (siehe README, Abschnitt 'Mainboard')."
