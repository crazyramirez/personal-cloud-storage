# Architecture Decision Records

Formato: Contexto → Decisión → Consecuencias → Alternativas. Un ADR aceptado no se edita: se sustituye por otro nuevo.

| # | Título | Estado |
|---|---|---|
| [0001](0001-monorepo-pnpm-typescript-nativo.md) | Monorepo pnpm y TypeScript ejecutado con type stripping de Node | Aceptado |
| [0002](0002-node-26-modulos-nativos.md) | Node 26 LTS y módulos integrados: sin dependencias con binarios nativos | Aceptado |
| [0003](0003-modelo-estados-volumen.md) | Modelo de estados del volumen y StorageGuardian que falla en cerrado | Aceptado |
| [0004](0004-identidad-volumen-y-leases.md) | Identidad del volumen: UUID + marcador + generación; leases | Aceptado |
| [0005](0005-montaje-y-mountpoint-protegido.md) | Montaje por UUID con nofail, mountpoint inmutable, servicio independiente del montaje | Aceptado |
| [0006](0006-layout-fisico-volumen.md) | `.pcloud/` en la raíz del FS; raíz administrada elegida en onboarding | Aceptado |
| [0007](0007-configuracion-estricta.md) | Configuración YAML estricta sin opciones inseguras | Aceptado |
| [0008](0008-plataforma-raspberry-pi-4b.md) | Plataforma: Raspberry Pi 4B 8 GB (sustituye a la Orange Pi Zero 2W) | Aceptado |
| [0009](0009-durabilidad-cache-y-directorios.md) | Durabilidad: vaciado de la caché del disco y fsync de directorios | Aceptado |
| [0010](0010-protocolo-subida-reanudable.md) | Protocolo de subida reanudable por offset confirmado | Aceptado |
| [0011](0011-https-lan-caddy.md) | HTTPS en la red local con Caddy y CA interna | Aceptado |
| [0012](0012-contratos-typebox.md) | Contratos de la API con TypeBox | Aceptado |
| [0013](0013-disco-que-no-responde.md) | Detección de un disco que deja de responder | Aceptado |
| [0016](0016-acceso-remoto-tailscale.md) | Acceso desde Internet por Tailscale (VPN privada, sin abrir puertos) | Aceptado |
| [0017](0017-copia-de-seguridad-disco-externo.md) | Copia de seguridad en un disco USB externo (espejo con archivo, agente root mínimo) | Aceptado |
| [0018](0018-enlaces-para-invitados.md) | Enlaces para compartir con invitados (puerta de invitados por Tailscale Funnel, solo mientras hay enlaces) | Aceptado |
| [0019](0019-nodo-tailscale-dedicado-enlaces.md) | Nodo Tailscale dedicado (`<host>-compartir`) para la puerta de invitados | Aceptado |
| [0020](0020-reiniciar-apagar-desde-la-web.md) | Reiniciar y apagar el equipo desde Ajustes (agente root mínimo) | Aceptado |
| [0021](0021-carpeta-de-red-smb.md) | Carpeta de red (SMB) opcional para copias desde los ordenadores de casa | Aceptado |
| [0022](0022-emparejar-ordenadores-con-codigo.md) | Conectar un ordenador a la carpeta de red con un código de un solo uso | Aceptado |
| [0023](0023-carpeta-dev-backup-studio.md) | La carpeta de red se llama DEV_Backup_Studio (renombrado con alias) y lleva su icono | Aceptado |
| [0024](0024-recientes-de-la-carpeta-de-red.md) | Recientes incluye lo copiado por la carpeta de red (Samba full_audit + pcloud-smb-recent) | Aceptado |
| [0025](0025-recientes-agrupa-la-carpeta-de-red.md) | Recientes agrupa lo copiado por la carpeta de red en la carpeta copiada y omite lo oculto | Aceptado |
| [0026](0026-recientes-versiones-dev-backup-studio.md) | Las versiones apartadas por DEV Backup Studio cuentan como cambio de su carpeta en Recientes | Aceptado |
| [0027](0027-favoritos.md) | Favoritos por usuario, en la base de datos y que siguen al elemento al renombrar o mover | Aceptado |
| [0028](0028-orden-personalizado-favoritos.md) | Orden personalizado de los favoritos (arrastrar; también el del acceso rápido) | Aceptado |
| [0029](0029-indice-de-busqueda.md) | Índice de nombres (en la caché del disco, proceso de prioridad baja) para buscar en carpetas y subcarpetas | Aceptado |
| [0030](0030-indice-al-dia-con-diarios.md) | El índice de búsqueda se mantiene al día con los cambios de la web y el diario de la carpeta de red | Aceptado |
| [0031](0031-ver-enlaces-compartidos-en-el-navegador.md) | Ver en el navegador lo que se comparte con un enlace (imágenes, vídeo, audio, PDF y Office, sin JavaScript) | Aceptado |
| [0032](0032-reparacion-automatica-del-disco.md) | Reparación automática del disco tras un corte de luz (antes de montar y al pasar a solo lectura) | Aceptado |
| [0033](0033-descargas-zip-con-progreso.md) | Descargas ZIP en dos fases (preparar y descargar), con el progreso siempre a la vista | Aceptado |
| [0034](0034-cortes-de-luz-red-y-alimentacion.md) | Cortes de luz: la red se repara sola al arrancar y la tensión baja queda a la vista (también tras reiniciar) | Aceptado |
| [0035](0035-menos-escrituras-en-la-tarjeta.md) | Menos escrituras en la tarjeta del sistema: swap solo en zram, registro vaciado cada minuto, disco que se para menos (opcional) y sin overlay de solo lectura | Aceptado |
| [0036](0036-revision-de-seguridad-y-robustez.md) | Revisión de seguridad y robustez: descargas de invitados, contraseña para dar acceso, lo ilegible no es ausente, índice con los renombrados de la carpeta de red | Aceptado |
| [0037](0037-despliegue-con-menos-confianza-y-vuelta-atras.md) | Despliegue: los agentes no se fían del servicio, vuelta atrás con la base de datos, Samba siempre cifrado | Aceptado |

## Pendientes

| # | Tema | Sprint |
|---|---|---|
| 0014 | Política de reloj sin RTC | S1.1 (decisión D6) |
| 0015 | Remontaje tras reconexión (systemd no remonta solo) | S1.7 |
