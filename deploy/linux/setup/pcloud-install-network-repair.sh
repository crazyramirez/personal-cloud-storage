#!/usr/bin/env bash
# pcloud-install-network-repair.sh — Instala la reparación de la red al arrancar (ADR-0034): si un
# corte de luz deja vacíos los ficheros de red de netplan, el equipo vuelve a poner la configuración
# del primer arranque antes de que arranque NetworkManager, en vez de quedarse sin red.
#
# DRY-RUN por defecto; --execute para aplicar. Idempotente. No toca la red ahora: solo deja las
# piezas para el próximo arranque y muestra qué haría hoy (pcloud-network-repair --dry-run).
#
#   1. /usr/local/sbin/pcloud-network-repair (root 0755), copia de deploy/linux/network/: no
#      depende de la release activa.
#   2. /etc/systemd/system/pcloud-network-repair.service; lo habilita (no lo arranca).
#
# Uso:
#   sudo bash pcloud-install-network-repair.sh             # muestra el plan y el diagnóstico
#   sudo bash pcloud-install-network-repair.sh --execute
#   sudo bash pcloud-install-network-repair.sh --remove --execute   # lo quita (no toca la red)

set -euo pipefail

EXECUTE=0 REMOVE=0
for arg in "$@"; do
  case "$arg" in
    --execute) EXECUTE=1 ;;
    --remove) REMOVE=1 ;;
    *) echo "Opción desconocida: $arg" >&2; exit 64 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "Requiere root" >&2; exit 64; }
die() { echo "ERROR: $*" >&2; exit 1; }

# Desde el paquete o desde la release: los ficheros van junto a este script.
DEPLOY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_SCRIPT="$DEPLOY/network/pcloud-network-repair.sh"
SRC_UNIT="$DEPLOY/systemd/pcloud-network-repair.service"
BIN=/usr/local/sbin/pcloud-network-repair
UNIT=pcloud-network-repair.service
UNIT_FILE="/etc/systemd/system/$UNIT"

if [ "$REMOVE" -eq 1 ]; then
  echo "Plan: desactivar y borrar $UNIT y $BIN"
  [ "$EXECUTE" -eq 1 ] || { echo "DRY-RUN: repite con --execute."; exit 0; }
  systemctl disable "$UNIT" 2>/dev/null || true
  rm -f "$UNIT_FILE" "$BIN"
  systemctl daemon-reload
  echo "Reparación de la red al arrancar desactivada."
  exit 0
fi

for file in "$SRC_SCRIPT" "$SRC_UNIT"; do [ -f "$file" ] || die "falta $file"; done
[ -d /run/systemd/system ] || die "hace falta systemd"
if [ ! -d /etc/netplan ]; then
  echo "Nada que hacer: este sistema no usa netplan (la red no se configura en /etc/netplan)."
  exit 0
fi

PLAN=()
CHANGED=0
if ! cmp -s "$SRC_SCRIPT" "$BIN"; then CHANGED=1; PLAN+=("instalar $BIN"); fi
if ! cmp -s "$SRC_UNIT" "$UNIT_FILE"; then CHANGED=1; PLAN+=("instalar $UNIT_FILE"); fi
systemctl is-enabled --quiet "$UNIT" 2>/dev/null || PLAN+=("habilitar $UNIT (se ejecuta en cada arranque, antes de NetworkManager)")
[ -s /boot/firmware/network-config ] || echo "Aviso: no hay /boot/firmware/network-config (configuración de red del primer arranque): si los ficheros de netplan se quedan vacíos, solo se podrá avisar, no restaurar."

if [ "${#PLAN[@]}" -eq 0 ]; then
  echo "Nada que hacer: reparación de la red al arrancar preparada."
else
  echo "Plan:"
  printf '  %s\n' "${PLAN[@]}"
  if [ "$EXECUTE" -eq 1 ]; then
    if [ "$CHANGED" -eq 1 ]; then
      install -o root -g root -m 0755 "$SRC_SCRIPT" "$BIN.nueva"
      mv -f "$BIN.nueva" "$BIN"
      install -o root -g root -m 0644 "$SRC_UNIT" "$UNIT_FILE.nueva"
      mv -f "$UNIT_FILE.nueva" "$UNIT_FILE"
      systemctl daemon-reload
    fi
    systemctl enable --quiet "$UNIT"
    echo "Reparación de la red al arrancar preparada."
  else
    echo "DRY-RUN: no se ha cambiado nada. Repite con --execute."
  fi
fi

# Diagnóstico de hoy (no cambia nada): qué haría en el próximo arranque.
echo "Estado actual:"
bash "$SRC_SCRIPT" --dry-run | sed 's/^/  /'
