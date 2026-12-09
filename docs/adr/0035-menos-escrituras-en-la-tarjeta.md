# ADR-0035 — Menos escrituras en la tarjeta del sistema: swap en zram, registro cada minuto y disco que se para menos

**Estado:** Aceptado · 2026-12-09 · Origen: incidente en la Pi (ADR-0034): un corte de luz dejó vacíos ficheros de la tarjeta

## Contexto

En la Raspberry Pi el sistema vive en una tarjeta microSD. Un corte de luz mientras la tarjeta escribe puede dejar ficheros vacíos o a medias: es lo que vació los perfiles de red el 2026-12-08 (ADR-0034). Cuanto menos se escribe, menos ocasiones hay de que un corte pille una escritura a medias, y más dura la tarjeta (R5 de SPEC_AUDIT).

Qué escribía en la tarjeta, aparte de la base de datos:

- **El swap.** Raspberry Pi OS trixie trae `rpi-swap`. Por defecto (`Mechanism=auto`, que equivale a `zram+file`) usa zram y además un fichero `/var/swap` en la tarjeta, donde escribe las páginas que llevan tiempo sin usarse. La Pi de referencia tiene 8 GB de RAM: casi nunca hace falta swap, pero el fichero existe y se escribe.
- **El registro del sistema**, persistente desde ADR-0034 (500 MB, 1 mes), vaciado a la tarjeta cada 5 min. Tiene que seguir en la tarjeta: es lo que permitió entender el incidente.
- La base de datos SQLite (`/var/lib/pcloud/database`, WAL), la configuración, la CA de Caddy, el estado de Tailscale y el historial de tensión baja (ADR-0034). Todo esto tiene que persistir.

Y la causa de fondo del incidente fue la **tensión baja**. El disco de datos es un 2,5" alimentado por el USB de la Pi, que solo da 1,2 A entre todos sus puertos (ADR-0008). Cada vez que el motor arranca pide un pico de corriente, y muchos discos USB se paran solos a los pocos minutos sin uso: el temporizador lo pone el propio disco o su puente USB. El proyecto no gestionaba el reposo del disco: solo su caché de escritura (ADR-0009). Además, cada parada son 5-10 s de espera para la siguiente petición (R12 de SPEC_AUDIT).

## Decisión

### 1. Swap solo en memoria (zram), sin fichero en la tarjeta

`pcloud-system-tuning.sh` escribe `/etc/rpi/swap.conf.d/80-pcloud-zram.conf`:

```ini
[Main]
Mechanism=zram

[Zram]
RamMultiplier=1
MaxSizeMiB=2048
```

- zram de **hasta 2 GB**: como la RAM, con 2 GB de tope. Son los valores por defecto de `rpi-swap`; se escriben para que no cambien solos. En una Pi 4 de 1 o 2 GB es la RAM; en una de 4 u 8 GB, 2 GB. zram solo ocupa memoria al usarse, y comprimida (zstd).
- No hay fichero de respaldo: ninguna página de swap acaba en la tarjeta.
- No se toca el swap en marcha (la documentación de `rpi-swap` lo desaconseja). Rige desde el **próximo arranque**; en ese arranque `rpi-swap` desactiva y borra `/var/swap` (`rpi-remove-swap-file@var-swap.service`).
- Solo se aplica si existe `rpi-swap` (su generador de systemd). En otros sistemas no se toca el swap.

Coste: si la memoria se llena del todo, sin fichero el sistema no tiene dónde dejar páginas frías y el OOM killer actúa antes. Con 8 GB de RAM y el consumo medido (Node ~111 MB, Caddy ~42 MB, OPERATIONS §8) no es un riesgo real. En una Pi de 1-2 GB con los visores (LibreOffice) puede notarse; ahí se puede quitar el ajuste (borrar el fichero y reiniciar).

### 2. Registro persistente, vaciado cada minuto

Se mantiene `Storage=persistent`, `SystemMaxUse=500M`, `SystemKeepFree=1G` y `MaxRetentionSec=1month` (ADR-0034). Cambia `SyncIntervalSec` de **5 min a 1 min**.

El equilibrio:

- journald guarda cada entrada en cuanto llega, pero en memoria (caché de páginas). El kernel la suele escribir a la tarjeta a los ~30 s, y ext4 confirma su diario cada 5 s. Pero eso no asegura que el fichero del registro quede coherente: lo asegura el **vaciado** de journald (`fsync` y cabecera al día), cada `SyncIntervalSec`.
- Con 5 min, un corte podía llevarse hasta los últimos 5 minutos, justo los que explican el corte. Con 1 min, como mucho el último minuto.
- Los mensajes CRIT, ALERT y EMERG (entre ellos el de tensión baja del kernel) se vacían siempre al instante, con cualquier valor.
- El coste es pequeño: un vaciado por minuto en vez de cada 5, y los datos ya estaban casi todos escritos por el kernel. Bajar a segundos multiplicaría las escrituras pequeñas, que son las que más desgastan una tarjeta (escribe por bloques grandes), por muy poca ganancia.
- `SystemMaxUse` no cambia lo que se escribe: solo cuándo se borra lo viejo.

### 3. El disco de datos se para menos (opcional)

Nuevo `pcloud-disk-idle.sh --serial <SERIE_ATA>`. Por el puente USB (`hdparm`, sin escribir datos):

- **APM 254** (el disco no se para ni aparca por ahorro de energía) si lo admite y no está ya desactivado.
- **Temporizador de reposo** a `--standby-minutes` (por defecto **60**; `0` = nunca). Valores del estándar ATA: 1-20 min o múltiplos de 30 hasta 330.
- Una regla udev ligada al número de serie (`/etc/udev/rules.d/71-pcloud-disk-idle.rules`) lo reaplica cada vez que se conecta el disco: el ajuste se pierde cuando el disco se queda sin corriente. Es el mismo patrón que `pcloud-disk-write-cache.sh`.
- Si el disco o el puente rechazan los comandos, lo dice y **no instala la regla**. `--remove` la quita.

Por qué 60 min: el uso de una nube doméstica va a ráfagas (copia de fotos del móvil, una copia por la red, el índice). Con 60 min el disco sigue girando entre ráfagas cercanas y se para por la noche. Con `0` no se para nunca: menos picos todavía, a cambio de ~1 W continuo y algo de calor.

No lo ejecuta `install.sh`: depende del disco y del puente, cambia el consumo y es una decisión de la persona. La solución de fondo sigue siendo alimentar el disco aparte (OPERATIONS §6 quater).

### 4. Sin sistema de archivos de solo lectura (overlay)

No se activa el *overlay* de solo lectura de Raspberry Pi OS (`raspi-config`), aunque es la forma más radical de proteger la tarjeta. Con él, todo lo escrito vive en RAM y **se pierde al reiniciar**:

- la base de datos (`/var/lib/pcloud/database`): cuentas, sesiones, llaves de acceso, enlaces compartidos, registro de auditoría;
- la configuración (`/etc/pcloud`), la CA de Caddy (`/var/lib/caddy`) y el estado de Tailscale;
- el registro del sistema y el historial de tensión baja, que son los que diagnostican un corte;
- un cambio de Wi-Fi hecho por la persona.

Llevar ese estado al HDD rompe la regla «estado interno nunca en el HDD» (OPERATIONS §1, STORAGE_CONTRACT): el disco puede faltar o desconectarse, y el servidor tiene que arrancar y decir qué pasa sin él. Además, cada actualización exigiría desactivar el overlay y reiniciar.

En su lugar: menos escrituras (este ADR), SQLite en WAL con `synchronous=NORMAL` (la base queda coherente tras un corte; como mucho pierde las últimas transacciones), la red que se repara sola (ADR-0034) e **imágenes completas de la tarjeta** cada cierto tiempo (OPERATIONS §6 quinquies).

### 5. La tarjeta y el arranque

Recomendaciones en OPERATIONS §6 quinquies:

- Tarjeta **High Endurance o Max Endurance** (pensadas para escritura continua, como las de cámaras de vigilancia).
- **Imagen completa de la tarjeta** después de instalar o actualizar y cada cierto tiempo, con el equipo apagado y en otro ordenador. Con ella, una tarjeta rota se recupera en minutos.
- **Arrancar desde un SSD USB solo cuando el presupuesto de corriente del USB esté resuelto** (hub alimentado o SSD con fuente propia). Un SSD en los puertos de la Pi suma consumo al del disco de datos, y si el disco del sistema se queda sin corriente se cae todo el equipo, no solo la nube.

## Alternativas descartadas

- **`zram-tools` o una unidad propia de zram:** en Raspberry Pi OS trixie, `rpi-swap` (con `systemd-zram-generator`) ya gestiona el swap y crearía el suyo. Dos gestores de swap a la vez se pisan. Se configura el de la distribución.
- **Quitar el swap del todo (`Mechanism=none`):** zram no escribe en la tarjeta y da margen si algo se dispara.
- **Registro en memoria (volátil):** era lo que traía Raspberry Pi OS. Tras un corte no queda nada que mirar (ADR-0034).
- **`SyncIntervalSec` de pocos segundos:** muchas escrituras pequeñas por poca ganancia (§2).
- **Que el disco no se pare nunca por defecto o `hd-idle`:** el valor depende del disco y del uso de cada persona. `hd-idle` para el disco con su propio temporizador y no evita los picos: los provoca. `hdparm` ya viene con `pcloud-install-packages.sh`.
- **Overlay de solo lectura:** §4.

## Consecuencias

- Tras reinstalar, el swap cambia **en el siguiente reinicio**: `swapon --show` muestra solo `/dev/zram0` y `/var/swap` desaparece.
- Un corte pierde como mucho el último minuto del registro.
- `pcloud-disk-idle.sh` es opcional y por disco: con otro disco hay que repetirlo con su número de serie.
- Algunos discos USB ignoran el temporizador aunque el puente acepte el comando. Se ve con `sudo hdparm -C /dev/sdX` tras el tiempo configurado.
- La tarjeta sigue siendo el punto débil: este ADR reduce el riesgo, no lo elimina. Lo que protege de verdad es la imagen de la tarjeta y la alimentación.
