#!/bin/bash
# monolithOS – weiteren Drucker an diesem Pi als Dienst einrichten oder entfernen.
#
#   sudo bash monolith-instance.sh add    <n> <benutzer>
#   sudo bash monolith-instance.sh remove <n> <benutzer>
#
# Die Dateien des Druckers (~/printer_<n>_data) legt die monolithOS-Komponente in
# Moonraker vorher selbst an. Dieses Skript erledigt nur, wofür root nötig ist:
# systemd-Dienste klipper-<n>/moonraker-<n> und die nginx-Weiterleitung /p<n>/.
set -euo pipefail

ACTION="${1:-}"
N="${2:-}"
USER_NAME="${3:-}"

die() { echo "FEHLER: $*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "muss mit sudo laufen"
case "$ACTION" in add|remove) ;; *) die "Aktion add oder remove" ;; esac
[[ "$N" =~ ^[2-9]$ ]] || die "Nummer 2–9 erwartet"
[[ "$USER_NAME" =~ ^[a-z_][a-z0-9_-]*$ ]] || die "ungültiger Benutzer"
HOME_DIR="$(getent passwd "$USER_NAME" | cut -d: -f6)"
[ -n "$HOME_DIR" ] && [ -d "$HOME_DIR" ] || die "Benutzer $USER_NAME unbekannt"

DATA="$HOME_DIR/printer_${N}_data"
PORT=$((7124 + N))
KUNIT="/etc/systemd/system/klipper-${N}.service"
MUNIT="/etc/systemd/system/moonraker-${N}.service"
SNIP_DIR="/etc/nginx/monolith-instances"
SNIP="$SNIP_DIR/p${N}.conf"
SITE="/etc/nginx/sites-available/monolith"

if [ "$ACTION" = "remove" ]; then
  systemctl disable --now "klipper-${N}.service" "moonraker-${N}.service" 2>/dev/null || true
  rm -f "$KUNIT" "$MUNIT" "$SNIP"
  systemctl daemon-reload
  nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
  echo "Drucker ${N} entfernt (Daten bleiben in ${DATA}*)"
  exit 0
fi

[ -f "$DATA/systemd/klipper.env" ] && [ -f "$DATA/systemd/moonraker.env" ] || die "Datenordner $DATA unvollständig"
[ -f /etc/systemd/system/moonraker.service ] || die "moonraker.service nicht gefunden"

# --- Klipper: wie der erste Drucker, nur mit eigenem Datenordner
cat > "$KUNIT" <<EOF
[Unit]
Description=Klipper 3D-Drucker-Firmware (monolithOS, Drucker ${N})
After=network-online.target
Wants=udev.target

[Service]
Type=simple
User=${USER_NAME}
SupplementaryGroups=dialout tty
RemainAfterExit=yes
WorkingDirectory=${HOME_DIR}/klipper
EnvironmentFile=${DATA}/systemd/klipper.env
ExecStart=${HOME_DIR}/klippy-env/bin/python \$KLIPPER_ARGS
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

# --- Moonraker: Kopie des vorhandenen Dienstes mit eigener Umgebungsdatei
sed -e "s|^EnvironmentFile=.*|EnvironmentFile=${DATA}/systemd/moonraker.env|" \
    -e "s|^Description=.*|Description=Moonraker (monolithOS, Drucker ${N})|" \
    /etc/systemd/system/moonraker.service > "$MUNIT"
grep -q "^EnvironmentFile=${DATA}/systemd/moonraker.env" "$MUNIT" || die "moonraker.service hat kein EnvironmentFile"

# --- nginx: /p<n>/ -> Moonraker dieses Druckers (gleicher Ursprung wie die App, kein CORS)
mkdir -p "$SNIP_DIR"
cat > "$SNIP" <<EOF
# monolithOS: Drucker ${N}
location /p${N}/ {
    proxy_pass http://127.0.0.1:${PORT}/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$connection_upgrade;
    proxy_set_header Host \$http_host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Scheme \$scheme;
    proxy_read_timeout 86400;
    client_max_body_size 1024M;
}
EOF
if [ -f "$SITE" ] && ! grep -q "monolith-instances" "$SITE"; then
  cp "$SITE" "$SITE.bak-monolith"
  # vor der ersten location-Zeile einhängen
  sed -i "0,/^\s*location /s||    include ${SNIP_DIR}/*.conf;\n\n&|" "$SITE"
fi
if ! nginx -t >/dev/null 2>&1; then
  rm -f "$SNIP"
  [ -f "$SITE.bak-monolith" ] && cp "$SITE.bak-monolith" "$SITE"
  die "nginx-Konfiguration ungültig – zurückgenommen"
fi

chown -R "$USER_NAME":"$USER_NAME" "$DATA"
systemctl daemon-reload
systemctl enable "klipper-${N}.service" "moonraker-${N}.service" >/dev/null 2>&1
systemctl restart "klipper-${N}.service" "moonraker-${N}.service"
systemctl reload nginx
echo "Drucker ${N} läuft (Moonraker-Port ${PORT}, App-Pfad /p${N}/)"
