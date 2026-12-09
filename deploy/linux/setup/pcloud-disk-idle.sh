#!/usr/bin/env bash
# pcloud-disk-idle.sh — OPCIONAL (ADR-0035): que el HDD USB de datos se pare menos.
#
# Cada vez que el motor de un 2,5" alimentado por USB vuelve a arrancar pide un pico de corriente,
# y la Raspberry Pi 4 solo da 1,2 A entre todos sus puertos USB. Con una fuente justa, ese pico es
# tensión baja: el disco se desconecta o el equipo se reinicia (ADR-0034). Si el disco se para a
# los pocos minutos sin uso, arranca muchas veces al día.
#
# Ajusta en el disco, por ATA a través del puente USB (hdparm; no escribe datos):
#   - APM 254 (máximo rendimiento: el disco no se para ni aparca por ahorro de energía), si lo admite.
#   - El temporizador de reposo: se para tras --standby-minutes sin uso (por defecto 60; 0 = nunca).
# Más minutos = menos picos, a cambio de ~1 W y algo de calor mientras gira sin uso.
# Se aplica ya y en cada conexión con una regla udev ligada al número de serie del disco (el ajuste
# se pierde cuando el disco se queda sin corriente). No lo ejecuta install.sh: es una decisión de
# la persona. Algunos discos y puentes lo ignoran o lo rechazan: el script lo dice y no instala nada.
# La solución de fondo es alimentar el disco aparte (OPERATIONS §6 quater).
#
# DRY-RUN por defecto. Idempotente.
#
# Uso:
#   sudo bash pcloud-disk-idle.sh --serial WD-WX00000000000                         # plan y estado
#   sudo bash pcloud-disk-idle.sh --serial WD-WX00000000000 --execute               # 60 min
#   sudo bash pcloud-disk-idle.sh --serial WD-WX00000000000 --standby-minutes 0 --execute   # nunca
#   sudo bash pcloud-disk-idle.sh --remove --execute     # quita la regla (el disco vuelve a lo suyo al apagarse)
#
# Minutos admitidos (los del estándar ATA): 0, de 1 a 20, o múltiplos de 30 hasta 330.

set -euo pipefail

SERIAL="" EXECUTE=0 REMOVE=0 MINUTES=60
RULE=/etc/udev/rules.d/71-pcloud-disk-idle.rules
while [ $# -gt 0 ]; do
  case "$1" in
    --serial) SERIAL="${2:-}"; shift 2 ;;
    --standby-minutes) MINUTES="${2:-}"; shift 2 ;;
    --execute) EXECUTE=1; shift ;;
    --remove) REMOVE=1; shift ;;
    *) echo "Argumento desconocido: $1" >&2; exit 64 ;;
  esac
done
die() { echo "ERROR: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "requiere root"

if [ "$REMOVE" -eq 1 ]; then
  [ -e "$RULE" ] || { echo "Nada que hacer: no hay regla $RULE."; exit 0; }
  echo "Plan: borrar $RULE"
  [ "$EXECUTE" -eq 1 ] || { echo "DRY-RUN: repite con --execute."; exit 0; }
  rm -f "$RULE"
  udevadm control --reload-rules 2>/dev/null || true
  echo "Regla borrada. El disco conserva el ajuste hasta que se quede sin corriente (desconectar o apagar)."
  exit 0
fi

[[ "$SERIAL" =~ ^[A-Za-z0-9_-]{4,40}$ ]] || die "número de serie inválido (pcloud-volume-check.sh lo muestra)"
[[ "$MINUTES" =~ ^[0-9]{1,3}$ ]] || die "--standby-minutes: un número de minutos"
MINUTES=$((10#$MINUTES))
# Valor de hdparm -S: 0 = nunca; 1-240 = múltiplos de 5 s; 241-251 = múltiplos de 30 min.
if [ "$MINUTES" -eq 0 ]; then
  STANDBY=0
elif [ "$MINUTES" -le 20 ]; then
  STANDBY=$((MINUTES * 12))
elif [ $((MINUTES % 30)) -eq 0 ] && [ "$MINUTES" -le 330 ]; then
  STANDBY=$((240 + MINUTES / 30))
else
  die "--standby-minutes: 0, de 1 a 20, o múltiplos de 30 hasta 330"
fi
HDPARM="$(command -v hdparm)" || die "falta hdparm: ejecuta antes pcloud-install-packages.sh --execute"

DISK=""
for dev in /sys/block/sd*; do
  [ -e "$dev" ] || continue
  name="$(basename "$dev")"
  if [ "$(udevadm info --query=property --name="/dev/$name" | sed -n 's/^ID_SERIAL_SHORT=//p')" = "$SERIAL" ]; then DISK="$name"; fi
done
[ -n "$DISK" ] || die "no hay ningún disco conectado con número de serie $SERIAL"

APM="$("$HDPARM" -B "/dev/$DISK" 2>/dev/null | sed -n 's/.*APM_level[[:space:]]*=[[:space:]]*//p' | head -n1)"
STATE="$("$HDPARM" -C "/dev/$DISK" 2>/dev/null | sed -n 's/.*drive state is:[[:space:]]*//p' | head -n1)"
echo "Disco: /dev/$DISK (serie $SERIAL)"
echo "  APM: ${APM:-no se puede consultar}"
echo "  estado: ${STATE:-no se puede consultar}"

ARGS=()
case "$APM" in
  [0-9]*) ARGS+=(-B 254) ;;
  off) ;; # APM desactivado: el disco ya no se para por ahorro de energía
  *) echo "  el disco no admite APM por el puente: solo se ajusta el temporizador de reposo" ;;
esac
ARGS+=(-S "$STANDBY")
if [ "$MINUTES" -eq 0 ]; then WHAT="nunca se para por inactividad"; else WHAT="se para tras $MINUTES min sin uso"; fi

RULE_CONTENT="# Gestionado por pcloud-disk-idle.sh (Personal Cloud Storage). No editar a mano. ADR-0035.
# El disco de datos se para menos ($WHAT): cada arranque del motor es un pico de corriente en el USB.
ACTION==\"add\", SUBSYSTEM==\"block\", KERNEL==\"sd?\", ENV{ID_SERIAL_SHORT}==\"$SERIAL\", RUN+=\"$HDPARM ${ARGS[*]} /dev/%k\""

if [ "$(cat "$RULE" 2>/dev/null)" = "$RULE_CONTENT" ]; then
  echo "Nada que hacer: el disco ya está ajustado ($WHAT)."
  exit 0
fi
echo "Plan:"
echo "  $HDPARM ${ARGS[*]} /dev/$DISK ($WHAT)"
echo "  escribir $RULE (se reaplica cada vez que se conecta el disco)"
[ "$EXECUTE" -eq 1 ] || { echo "DRY-RUN: no se ha cambiado nada. Repite con --execute."; exit 0; }

if ! OUT="$("$HDPARM" "${ARGS[@]}" "/dev/$DISK" 2>&1)" || grep -qiE 'bad/missing sense|not supported|input/output error' <<<"$OUT"; then
  echo "$OUT" >&2
  die "el disco o su puente USB no admite el ajuste: no se instala la regla. Alimenta el disco aparte (OPERATIONS §6 quater)."
fi
printf '%s\n' "$RULE_CONTENT" >"$RULE.nueva"
chmod 0644 "$RULE.nueva"
mv -f "$RULE.nueva" "$RULE"
udevadm control --reload-rules 2>/dev/null || true
echo "Listo: el disco $WHAT. Para comprobarlo: sudo hdparm -C /dev/$DISK"
