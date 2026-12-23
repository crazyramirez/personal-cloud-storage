#!/usr/bin/env bash
# pcloud-install-power-watch.sh — Avisos de tensión baja en el panel, también los de antes de un
# reinicio (ADR-0034): pcloud-power-watch busca cada 10 min los avisos del kernel en el registro del
# sistema y los guarda para la web.
#
# DRY-RUN por defecto; --execute para aplicar. Idempotente. No toca discos ni la red.
#
#   1. /var/lib/pcloud/power-watch (pcloud 0700): el historial (events.json).
#   2. pcloud-power-watch.{service,timer} desde la release activa; habilita y arranca el .timer.
#
# Uso:
#   sudo bash pcloud-install-power-watch.sh             # muestra el plan
#   sudo bash pcloud-install-power-watch.sh --execute
#   sudo bash pcloud-install-power-watch.sh --remove --execute   # lo quita (conserva el historial)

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

CURRENT=/opt/pcloud/current
UNITS=(pcloud-power-watch.service pcloud-power-watch.timer)
STATE=/var/lib/pcloud/power-watch

if [ "$REMOVE" -eq 1 ]; then
  echo "Plan: desactivar y borrar ${UNITS[*]} (se conserva $STATE)"
  [ "$EXECUTE" -eq 1 ] || { echo "DRY-RUN: repite con --execute."; exit 0; }
  systemctl disable --now pcloud-power-watch.timer 2>/dev/null || true
  for unit in "${UNITS[@]}"; do rm -f "/etc/systemd/system/$unit"; done
  systemctl daemon-reload
  echo "Avisos de tensión baja del registro desactivados."
  exit 0
fi

[ -L "$CURRENT" ] || die "no hay release activa en $CURRENT"
[ -f "$CURRENT/apps/server/src/cli/power-watch.ts" ] || die "la release activa no trae pcloud-power-watch"
getent passwd pcloud >/dev/null || die "falta el usuario pcloud: ejecuta antes pcloud-bootstrap.sh --execute"
getent group systemd-journal >/dev/null || die "falta el grupo systemd-journal"
[ -d /var/lib/pcloud ] || die "falta /var/lib/pcloud: ejecuta antes pcloud-bootstrap.sh --execute"

PLAN=()
[ -d "$STATE" ] || PLAN+=("crear $STATE (pcloud 0700)")
CHANGED=0
for unit in "${UNITS[@]}"; do
  if ! cmp -s "$CURRENT/deploy/linux/systemd/$unit" "/etc/systemd/system/$unit"; then CHANGED=1; PLAN+=("instalar /etc/systemd/system/$unit"); fi
done
systemctl is-enabled --quiet pcloud-power-watch.timer 2>/dev/null || PLAN+=("habilitar pcloud-power-watch.timer")
systemctl is-active --quiet pcloud-power-watch.timer 2>/dev/null || PLAN+=("arrancar pcloud-power-watch.timer")

if [ "${#PLAN[@]}" -eq 0 ]; then echo "Nada que hacer: avisos de tensión baja del registro preparados."; exit 0; fi
echo "Plan:"
printf '  %s\n' "${PLAN[@]}"
[ "$EXECUTE" -eq 1 ] || { echo "DRY-RUN: no se ha cambiado nada. Repite con --execute."; exit 0; }

# Como pcloud, nunca como root: /var/lib/pcloud es suyo, y root seguiría un enlace que pusiera ahí.
runuser -u pcloud -- sh -c 'umask 077; mkdir -p -- "$1"' _ "$STATE"
if [ "$CHANGED" -eq 1 ]; then
  for unit in "${UNITS[@]}"; do
    install -o root -g root -m 0644 "$CURRENT/deploy/linux/systemd/$unit" "/etc/systemd/system/$unit.nueva"
    mv -f "/etc/systemd/system/$unit.nueva" "/etc/systemd/system/$unit"
  done
  systemctl daemon-reload
fi
systemctl enable --now pcloud-power-watch.timer
# Una primera pasada ya, sin esperar al temporizador (no se espera a que termine).
systemctl start --no-block pcloud-power-watch.service
echo "Avisos de tensión baja preparados: el panel los muestra aunque el equipo se haya reiniciado."
