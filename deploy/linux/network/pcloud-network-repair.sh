#!/usr/bin/env bash
# pcloud-network-repair.sh — Al arrancar, ANTES de NetworkManager, comprueba que la configuración de
# red de netplan sigue ahí y, si un corte de luz la ha dejado vacía, vuelve a poner la del primer
# arranque (ADR-0034). Así el equipo no se queda sin red (ni Wi-Fi ni Tailscale) hasta que alguien
# saque la tarjeta y la arregle a mano.
#
# Qué pasa sin esto: NetworkManager reescribe sus perfiles en /etc/netplan/90-NM-*.yaml. Si se va
# la luz mientras lo hace, los ficheros pueden quedarse con 0 bytes. En el siguiente arranque no
# hay ningún perfil, el equipo no pide IP y no hay forma de entrar por la red.
#
# Lo instala pcloud-install-network-repair.sh en /usr/local/sbin/pcloud-network-repair (no depende
# de la release activa) y lo lanza pcloud-network-repair.service en cada arranque.
#
#   1. Aparta los ficheros de netplan vacíos (0 bytes o sin nada legible): a
#      /var/backups/pcloud-netplan/<fecha>/. No contienen nada y pueden hacer fallar a netplan.
#   2. Si queda algún fichero que define wlan0 o eth0 (o hay perfiles de red de NetworkManager,
#      systemd-networkd o ifupdown), la red está configurada: no hace nada más.
#   3. Si no, copia la configuración del primer arranque (/boot/firmware/network-config, la que
#      graba Raspberry Pi Imager) a /etc/netplan/50-cloud-init.yaml (root:root 0600, sin CR) y
#      ejecuta `netplan generate` para que NetworkManager la encuentre al arrancar.
#
# Nunca muestra ni registra el contenido de los ficheros (llevan la contraseña del Wi-Fi): solo
# nombres, tamaños y qué interfaces definen. Siempre termina con éxito para no frenar el arranque.
# Registro de lo que hace (fuera del diario, que puede rotar): /var/log/pcloud-network-repair.log.
#
# Uso manual (diagnóstico): sudo pcloud-network-repair --dry-run   (solo dice qué haría)

set -uo pipefail
export LC_ALL=C

DRY=0
case "${1:-}" in
  "") ;;
  --dry-run) DRY=1 ;;
  *) echo "Uso: pcloud-network-repair [--dry-run]" >&2; exit 64 ;;
esac

# Raíz alternativa SOLO para las pruebas automáticas (apps/server/test/system/network-repair.test.ts):
# todo se hace dentro de ella, sin root, sin cambiar dueños y sin ejecutar netplan.
ROOT="${PCLOUD_NETWORK_REPAIR_ROOT:-}"
if [ -z "$ROOT" ] && [ "$(id -u)" -ne 0 ]; then echo "requiere root" >&2; exit 64; fi

NETPLAN_DIR="$ROOT/etc/netplan"
SEED="$ROOT/boot/firmware/network-config"
TARGET="$NETPLAN_DIR/50-cloud-init.yaml"
NM_DIR="$ROOT/etc/NetworkManager/system-connections"
NETWORKD_DIR="$ROOT/etc/systemd/network"
IFUPDOWN="$ROOT/etc/network/interfaces"
BACKUP_DIR="$ROOT/var/backups/pcloud-netplan/$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$ROOT/var/log/pcloud-network-repair.log"
# Interfaces de la placa: Wi-Fi y Ethernet integrados de la Raspberry Pi (y nombres clásicos en otros equipos).
IFACE_RE='(^|[^[:alnum:]_.-])(wlan0|eth0)([^[:alnum:]_.-]|$)'

say() { echo "pcloud-network-repair: $*"; }
# Lo que cambia algo va también al registro propio, con fecha.
record() {
  say "$*"
  [ "$DRY" -eq 1 ] && return 0
  mkdir -p "$(dirname "$LOG")" 2>/dev/null
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG" 2>/dev/null || true
}
# Vacío: 0 bytes o solo espacios y bytes nulos (lo que deja a veces un corte de luz en ext4).
blank() { [ -z "$(tr -d '\000[:space:]' <"$1" 2>/dev/null | head -c 1)" ]; }
# Qué interfaces de la placa nombra un fichero (solo los nombres: nunca el contenido).
ifaces_of() { grep -aoE "$IFACE_RE" "$1" 2>/dev/null | grep -oE 'wlan0|eth0' | sort -u | paste -sd, -; }

if [ ! -d "$NETPLAN_DIR" ]; then say "sin $NETPLAN_DIR (este sistema no usa netplan): nada que hacer"; exit 0; fi

# ── 1. Ficheros de netplan: vacíos, con red y otros ─────────────────────────────────────────────
EMPTY=() DEFINING=()
shopt -s nullglob
for file in "$NETPLAN_DIR"/*.yaml; do
  [ -f "$file" ] || continue
  if blank "$file"; then
    EMPTY+=("$file")
  elif [ -n "$(ifaces_of "$file")" ]; then
    DEFINING+=("$(basename "$file") ($(ifaces_of "$file"))")
  fi
done

CHANGED=0
if [ "${#EMPTY[@]}" -gt 0 ]; then
  if [ "$DRY" -eq 1 ]; then
    for file in "${EMPTY[@]}"; do say "DRY-RUN: se apartaría $(basename "$file") (vacío) a $BACKUP_DIR/"; done
  else
    mkdir -p "$BACKUP_DIR" && chmod 0700 "$(dirname "$BACKUP_DIR")" "$BACKUP_DIR"
    for file in "${EMPTY[@]}"; do
      if mv -f -- "$file" "$BACKUP_DIR/"; then
        record "apartado $(basename "$file") ($(stat -c %s "$BACKUP_DIR/$(basename "$file")") bytes, vacío) a $BACKUP_DIR/"
        CHANGED=1
      else
        record "AVISO: no se pudo apartar $(basename "$file")"
      fi
    done
    sync "$NETPLAN_DIR" "$BACKUP_DIR" 2>/dev/null || sync
  fi
fi

# ── 2. ¿Hay red configurada? ─────────────────────────────────────────────────────────────────────
OTHER=()
for file in "$NM_DIR"/*.nmconnection; do
  [ -f "$file" ] && ! blank "$file" && grep -aqE '^type=(wifi|ethernet|802-11-wireless|802-3-ethernet)[[:space:]]*$' "$file" && OTHER+=("NetworkManager: $(basename "$file")")
done
for file in "$NETWORKD_DIR"/*.network; do
  [ -f "$file" ] && ! blank "$file" && OTHER+=("systemd-networkd: $(basename "$file")")
done
if [ -f "$IFUPDOWN" ] && grep -aqE "^[[:space:]]*iface[[:space:]]+(wlan0|eth0)[[:space:]]" "$IFUPDOWN"; then OTHER+=("ifupdown: $IFUPDOWN"); fi

NEED_RESTORE=0
if [ "${#DEFINING[@]}" -gt 0 ]; then
  say "red configurada en netplan: ${DEFINING[*]}"
elif [ "${#OTHER[@]}" -gt 0 ]; then
  say "netplan no define wlan0 ni eth0, pero hay red configurada fuera de netplan (${OTHER[*]}): no se toca"
else
  NEED_RESTORE=1
fi

# ── 3. Restaurar la configuración del primer arranque ────────────────────────────────────────────
if [ "$NEED_RESTORE" -eq 1 ]; then
  SEED_IFACES=""
  [ -f "$SEED" ] && ! blank "$SEED" && SEED_IFACES="$(ifaces_of "$SEED")"
  if [ -z "$SEED_IFACES" ]; then
    record "AVISO: ningún fichero de netplan define wlan0 ni eth0 y no hay una configuración de primer arranque utilizable en $SEED: el equipo puede quedarse sin red. Hay que configurarla a mano (docs/OPERATIONS.md §6 ter)"
  elif [ "$DRY" -eq 1 ]; then
    say "DRY-RUN: se restauraría $TARGET desde $SEED (interfaces: $SEED_IFACES) y se ejecutaría netplan generate"
  else
    if [ -e "$TARGET" ]; then
      # Existe pero no define red (si estuviera vacío ya se habría apartado): se guarda por si acaso.
      mkdir -p "$BACKUP_DIR" && chmod 0700 "$(dirname "$BACKUP_DIR")" "$BACKUP_DIR"
      mv -f -- "$TARGET" "$BACKUP_DIR/" && record "apartado $(basename "$TARGET") (no definía wlan0 ni eth0) a $BACKUP_DIR/"
    fi
    TMP="$(mktemp "$NETPLAN_DIR/.pcloud-network-repair.XXXXXX")" || { record "ERROR: no se puede escribir en $NETPLAN_DIR"; exit 0; }
    # Imager puede grabar la tarjeta desde Windows: sin retornos de carro. Al disco antes de
    # renombrar, para que otro corte de luz no deje también este fichero vacío (si el vaciado de
    # un fichero falla, el de todo el sistema; y si tampoco, mejor con red que sin ella).
    if tr -d '\r' <"$SEED" >"$TMP" && chmod 0600 "$TMP" && { [ -n "$ROOT" ] || chown root:root "$TMP"; } \
      && { sync "$TMP" 2>/dev/null || sync; } && mv -f -- "$TMP" "$TARGET"; then
      sync "$NETPLAN_DIR" 2>/dev/null || sync
      record "restaurado $TARGET desde $SEED (interfaces: $SEED_IFACES)"
      CHANGED=1
    else
      rm -f -- "$TMP"
      record "ERROR: no se pudo restaurar $TARGET desde $SEED"
    fi
  fi
fi

# ── 4. Regenerar los perfiles de NetworkManager ──────────────────────────────────────────────────
# El generador de netplan ya se ejecutó al principio del arranque con los ficheros rotos: se repite
# para que NetworkManager (que arranca después de este servicio) encuentre la red en /run.
if [ "$CHANGED" -eq 1 ]; then
  if [ -n "$ROOT" ]; then
    say "(pruebas: no se ejecuta netplan generate)"
  elif ! command -v netplan >/dev/null; then
    record "AVISO: falta el comando netplan: la red restaurada se usará en el próximo arranque"
  elif OUT="$(netplan generate 2>&1)"; then
    record "netplan generate: correcto"
  else
    # Solo la última línea: netplan solo cita nombres de fichero y posiciones, nunca valores.
    record "ERROR: netplan generate falló: $(tail -n 1 <<<"$OUT")"
  fi
fi
exit 0
