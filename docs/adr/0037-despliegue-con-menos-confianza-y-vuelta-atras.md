# ADR-0037 — Despliegue: menos confianza entre piezas y vuelta atrás con la base de datos

**Estado:** Aceptado · 2026-12-23 · Amplía [ADR-0019](0019-nodo-tailscale-dedicado-enlaces.md) y [ADR-0021](0021-carpeta-de-red-smb.md)

## Contexto

`pcloud.service` corre sin privilegios, pero a su lado hay agentes que corren como root y leen peticiones de carpetas que son suyas (`/var/lib/pcloud/*/inbox`). La pregunta de la revisión: si alguien consiguiera ejecutar código como `pcloud`, ¿qué más alcanzaría?

- Los instaladores creaban esas carpetas **como root**, siguiendo enlaces simbólicos que `pcloud` podía poner antes.
- El nodo de los enlaces publica en Internet lo que haya en `guest.sock`. Un enlace simbólico ahí a otro socket del sistema (Tailscale, D-Bus) lo habría publicado.
- El disco del sistema se reconocía mirando un solo nivel: con LVM o LUKS debajo, no se reconocía.
- Samba cifraba solo si el cliente quería.
- Volver a la versión anterior no funcionaba si la nueva había migrado la base de datos: la anterior no abre un esquema más nuevo.
- Una descarga cortada de `curl … | bash` podía ejecutar medio instalador.

## Decisión

### 1. Las piezas con privilegios no se fían de `pcloud`

- Las carpetas dentro de `/var/lib/pcloud` se crean y se ajustan **como `pcloud`**, nunca como root. Si donde debería haber una carpeta hay un enlace, se aborta.
- `pcloud-share-tailscaled.service` ve `/run` y `/var/lib` vacíos salvo su estado, el socket de invitados y la configuración DNS. Un enlace a otro socket no lleva a ningún sitio. El agente, además, rechaza enlaces.
- Los agentes llevan las restricciones de systemd que admite su trabajo (capacidades mínimas, llamadas al sistema filtradas, `/dev` privado). Los que montan discos o los reparan conservan más permisos: los necesitan.
- `/opt/pcloud` es de solo lectura para el servicio.

### 2. Los discos del sistema se reconocen por debajo de LVM, LUKS y RAID

Se suben todas las capas hasta el disco físico, para `/`, `/usr`, `/var`, `/home` y `/boot`. **Si no se puede saber cuál es el disco del sistema, no se ofrece ni se monta ninguno.**

### 3. Vuelta atrás con la base de datos

Cada release guarda una copia de la base antes de migrarla. `pcloud-deploy-release.sh`:

- Si la release nueva no responde tras instalarla, vuelve sola a la anterior **y a esa copia**.
- `rollback` y `activate` a mano no tocan la base sin permiso: si hace falta, no cambian nada y piden `--restore-db`.
- La base nueva se aparta al lado (`….posterior-<fecha>`): nunca se borra.
- La unidad de systemd se cambia junto con la release, también al volver atrás.

Restaurar la copia pierde lo cambiado después en cuentas, sesiones, enlaces y favoritos. Los archivos no: viven en el disco de datos.

### 4. Samba: cifrado y firma obligatorios

`server smb encrypt = required` y `server signing = mandatory`. SMB3 los admite desde Windows 8 y macOS 10.10. `install.sh` actualiza la carpeta de red si ya estaba activada, con el nombre que tenga; no la activa si no lo estaba.

### 5. Lo que se descarga

- Node va con su SHA-256 fijado en el script.
- La suma de la release es obligatoria: sin ella no se instala.
- El cuerpo de `install.sh` va dentro de una llave: bash no ejecuta nada hasta haberlo leído entero.
- Las acciones de GitHub van fijadas por commit.

### 6. HSTS solo en la dirección de Tailscale

Esa dirección tiene un certificado público. En `<host>.local` la CA es propia: con HSTS, un navegador que aún no la tiene se quedaría sin poder entrar.

## Alternativas descartadas

- **Un usuario distinto por agente.** Montar, reparar o reiniciar exige root de todas formas; lo que se gana está ya en las restricciones de cada unidad.
- **Restaurar la base sin preguntar en un `rollback` a mano.** Puede haber días de cambios entre medias.
- **Migraciones reversibles.** Hay que escribirlas y probarlas para cada cambio; la copia previa sirve para todas.

## Consecuencias

- Un cliente SMB antiguo (Windows 7, muchos televisores y escáneres) ya no puede conectarse a la carpeta de red.
- En un equipo sin instrucciones AES (la Raspberry Pi 4), cifrar gasta CPU: una copia grande por la red puede ir más despacio que sin cifrar.
- Tras actualizar, el nodo de los enlaces se reinicia: un invitado que esté descargando en ese momento tiene que reanudar.
