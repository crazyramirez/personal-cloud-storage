# ADR-0034 — Cortes de luz: la red se repara sola al arrancar y la tensión baja queda a la vista

**Estado:** Aceptado · 2026-12-09 · Origen: incidente en la Pi (sin red durante horas tras dos cortes de luz)

## Contexto

El 2026-12-08 la Raspberry Pi se quedó sin corriente dos veces seguidas. El kernel había avisado antes: *«Undervoltage detected!»*. Al volver, el equipo arrancó pero **no pidió IP**: ni Wi-Fi, ni SSH, ni Tailscale. Estuvo así horas, hasta que se sacó la tarjeta y se arregló en otro ordenador.

Qué pasó:

- En Raspberry Pi OS (trixie), Raspberry Pi Imager graba la red en `/boot/firmware/network-config`. En el primer arranque, cloud-init la copia a `/etc/netplan/50-cloud-init.yaml`. Cuando NetworkManager modifica un perfil, lo pasa a `/etc/netplan/90-NM-<uuid>.yaml` y el de cloud-init desaparece.
- En el segundo arranque, NetworkManager estaba reescribiendo sus dos `90-NM-*.yaml` y el corte los dejó **con 0 bytes**. Sin ningún otro fichero, netplan no generó perfiles y NetworkManager arrancó sin red.
- Se arregló copiando `network-config` a `50-cloud-init.yaml` y apartando los vacíos.
- El panel no avisaba de nada: `vcgencmd get_throttled` solo sabe lo que ha pasado desde el último arranque, y el corte había reiniciado el equipo.
- El registro del sistema (persistente, `SystemMaxUse=50M`) ya no tenía el arranque del incidente: la racha de reinicios lo había borrado. Cada arranque tras un corte abre ficheros nuevos y el tope cuenta el espacio reservado, no el escrito.
- Duda: la comprobación del disco tras el corte (ADR-0032, ~5-6 min con ~590.000 ficheros), ¿retrasa la red o Tailscale?

## Decisión

### 1. La red se repara sola al arrancar

`pcloud-network-repair.service` (oneshot, en cada arranque) va **antes de NetworkManager**: `Before=network-pre.target NetworkManager.service` y `After=local-fs.target cloud-init-local.service`. Ejecuta `/usr/local/sbin/pcloud-network-repair`.

El script va en `/usr/local/sbin` y no en la release: la red es lo que hace falta para arreglar todo lo demás. Pasos:

1. Aparta los ficheros de `/etc/netplan` vacíos (0 bytes o solo espacios y bytes nulos) a `/var/backups/pcloud-netplan/<fecha>/` (root 0700). No contienen nada y pueden hacer fallar a netplan.
2. Si queda un fichero de netplan que define `wlan0` o `eth0`, la red está configurada y no hace nada más. Tampoco si hay red configurada fuera de netplan: perfiles Wi-Fi/Ethernet de NetworkManager, `.network` de systemd-networkd o `iface` de ifupdown.
3. Si no, copia `/boot/firmware/network-config` a `/etc/netplan/50-cloud-init.yaml`: root:root 0600, sin retornos de carro, vaciado a disco antes de renombrar. Después ejecuta `netplan generate`, porque el generador de netplan ya corrió al principio del arranque con los ficheros rotos. Es lo mismo que hace cloud-init en ese punto del arranque.
4. Lo que hace queda en `/var/log/pcloud-network-repair.log`, fuera del diario, que puede rotar. **Nunca** escribe el contenido de los ficheros, que llevan la contraseña del Wi-Fi: solo nombres, tamaños e interfaces.
5. Termina siempre con éxito, para no frenar el arranque. `--dry-run` dice qué haría.

Lo instala `pcloud-install-network-repair.sh`, que `install.sh` ejecuta justo después de `pcloud-system-tuning.sh`.

### 2. La tensión baja se ve en el panel, también la de antes de un reinicio

`pcloud-power-watch.{service,timer}` se ejecuta a los 2 min de arrancar y después cada 10 min. Corre como `pcloud` con el grupo `systemd-journal`, como `pcloud-smb-recent` (ADR-0024): el servidor web no lee el diario.

- Busca *«Undervoltage detected»* en los mensajes del kernel de los últimos 30 días, de todos los arranques.
- Lo guarda en `/var/lib/pcloud/power-watch/events.json`. Solo escribe si hay avisos nuevos, para no gastar la tarjeta, y así el historial sobrevive aunque el diario rote.
- `GET /system/resources` lo publica como `powerLog`: avisos de los últimos 7 días y el último.
- En el panel (Equipo → Alimentación), si no hay tensión baja ahora ni desde el arranque pero sí en esos días: «Hubo tensión baja hace poco», con la fecha y qué hacer.
- `install.sh --check` añade `system.undervoltage_7d`.

Lo instala `pcloud-install-power-watch.sh`, desde la release.

La alimentación necesaria pasa a estar documentada en OPERATIONS §6 quater: fuente oficial de 5,1 V y 3 A; disco USB con alimentación propia o en un hub alimentado.

### 3. Registro del sistema que sobrevive a los incidentes

`SystemMaxUse` pasa de 50 MB a **500 MB** (`pcloud-system-tuning.sh`); el resto de la configuración no cambia.

- Un tope mayor no escribe más en la tarjeta: solo borra más tarde.
- `SystemKeepFree=1G` protege las tarjetas pequeñas.
- `MaxRetentionSec=1month` mantiene el tamaño bajo en uso normal.
- Los mensajes críticos (como el de tensión baja) ya se vuelcan al instante aunque `SyncIntervalSec=5m`.

### 4. La comprobación del disco no retrasa la red

No se cambia el orden de arranque. Revisado:

- `/srv/pcloud` se monta con `nofail`. Así, `local-fs.target` lo quiere (`Wants=`) pero no espera por él (systemd.mount): el arranque sigue sin esperar al disco.
- `pcloud-volume-repair.service` solo va después de `systemd-remount-fs`, `local-fs-pre.target` y `systemd-udevd`, y lo pide el montaje.
- Ninguna unidad ordena NetworkManager, `tailscaled`, Caddy, Samba ni `pcloud.service` después del montaje o de la comprobación (ADR-0005).
- `fsck.exfat` lee el HDD por USB y usa un núcleo. La Ethernet y el Wi-Fi de la Pi 4 no van por USB.

Mientras se comprueba el disco, la red y Tailscale ya funcionan y la web dice «Reparando el disco…». Solo tarda más el aviso «Startup finished» de systemd. No se ha medido en la Pi: OPERATIONS §6 dice cómo comprobarlo.

## Alternativas descartadas

- **Ficheros de red inmutables** (`chattr +i`) o `/etc` de solo lectura: NetworkManager no podría guardar un cambio de Wi-Fi hecho por la persona.
- **Desactivar la integración de NetworkManager con netplan** (volver a los perfiles keyfile): se aparta del sistema de la distribución, y esos ficheros también se reescriben.
- **Guardar nosotros una copia de los perfiles buenos en cada cambio:** restauraría también un Wi-Fi cambiado después de instalar. Pero escribe en la tarjeta en cada cambio y la copia podría ser justo la que no funciona. `network-config` es la configuración que la persona dio al grabar la tarjeta y la que funcionó la primera vez. Se puede añadir más adelante si hace falta.
- **Reparar desde un dispatcher de NetworkManager o desde udev:** sin perfiles, NetworkManager ya ha arrancado sin red. Hay que hacerlo antes.
- **Que `pcloud.service` lea el diario:** el servidor web no debe poder leer todos los registros del sistema (ADR-0024).

## Consecuencias

- Tras un corte que vacíe los perfiles de red, el equipo vuelve con la red del **primer arranque**. Si después se cambió de Wi-Fi a mano, vuelve el Wi-Fi original: el registro lo dice y hay que volver a configurarlo (OPERATIONS §6 ter).
- Sin `/boot/firmware/network-config` (otra distribución o tarjeta grabada sin Imager), solo aparta los vacíos y avisa en el registro.
- Los ficheros vacíos apartados se quedan en `/var/backups/pcloud-netplan/`. Son 0 bytes y no se borran solos.
- El panel avisa de la tensión baja durante 7 días aunque el equipo se haya reiniciado. Desaparece sola si no se repite.
- El diario puede ocupar hasta 500 MB de la tarjeta. Una primera copia enorme por la carpeta de red (miles de líneas `smbd_audit`, ADR-0024) puede seguir rotándolo. Por eso el registro de la red y el historial de tensión baja van aparte.
