# ADR-0033: Descargas ZIP en dos fases, con progreso a la vista

Estado: Aceptado (2026-12-01).

## Contexto

La descarga ZIP (carpeta completa o varios elementos) se servía con una sola petición, `GET /api/v1/fs/zip`. Para enviar `Content-Length` exacto (y que el navegador muestre el progreso real), el servidor recorre antes todas las carpetas. Con carpetas grandes en la Raspberry Pi y un disco USB ese recorrido tarda segundos o minutos, y mientras tanto el navegador no muestra nada: no se sabe si la descarga ha empezado, si está «comprimiendo» o si se ha colgado. En el móvil, además, la lista de descargas del navegador apenas se ve.

## Decisión

1. **Dos fases.** `POST /api/v1/fs/zip/jobs` (`{ dir, names? }`) valida la carpeta, crea una descarga y empieza el inventario en segundo plano. `GET /api/v1/fs/zip/jobs/:id` devuelve su estado: `scanning` (con `files`, `dirs` y `bytes` contados hasta ahora), `ready` (con `length`, el tamaño exacto del ZIP), `sending` (con `sent`, lo ya entregado), `done`, `failed` o `cancelled`. `GET …/:id/file` envía el ZIP con `Content-Length` exacto, como antes. `DELETE …/:id` cancela en cualquier fase (corta el recorrido o la transmisión).
2. **Progreso real de la descarga.** El ZIP se envía con un solo trozo en cola, así que `sent` refleja lo que de verdad va saliendo hacia el navegador. La web lo consulta cada medio segundo y enseña porcentaje, tamaño y velocidad.
3. **La web lo enseña siempre.** Una tarjeta sobre los avisos, en cualquier página, aparece en cuanto se pulsa «Descargar»: «Preparando el ZIP… · 1.234 archivos · 3,2 GB» con una barra en movimiento; después, barra con porcentaje y velocidad; al final «Descargado», «Descarga cancelada» o el error. Tiene botón para cancelar. No usa los avisos normales porque solo se ve uno a la vez y otro aviso la taparía.
4. **Cortes del navegador.** Si el navegador corta la descarga a medias (cancelada en su lista de descargas, sin red…), vuelve a `ready`: se puede pedir otra vez (los reintentos del navegador funcionan) y la web lo interpreta como cancelada. Entregada entera, ya no se puede volver a pedir.
5. **Solo en memoria y con límites.** Como mucho 4 descargas ZIP sin terminar por usuario (429). Una ZIP preparada que nadie descarga se olvida a los 10 minutos; las terminadas, a los 2. Un reinicio del servicio olvida las que estuvieran en curso. Cada descarga solo la ve quien la creó (otra persona recibe 404).
6. En la app instalada del móvil, una ZIP de hasta 512 MB sigue pasando a la hoja de compartir del sistema, con su propio aviso de progreso.

`GET /api/v1/fs/zip` (una sola petición) se mantiene para clientes antiguos durante una actualización. La puerta de invitados no cambia.

## Consecuencias

- La persona ve desde el primer momento que la descarga está en marcha y cuánto falta, también en el móvil.
- El inventario de una ZIP preparada ocupa memoria hasta que se descarga o caduca (como antes durante la descarga, con el máximo de 100 000 elementos).
- La web consulta el estado periódicamente mientras hay una descarga ZIP (peticiones pequeñas, solo mientras dura).
