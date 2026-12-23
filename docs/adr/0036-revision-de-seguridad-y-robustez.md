# ADR-0036 — Revisión de seguridad y robustez del servidor

**Estado:** Aceptado · 2026-12-23 · Amplía [ADR-0018](0018-enlaces-para-invitados.md), [ADR-0017](0017-copia-de-seguridad-disco-externo.md) y [ADR-0030](0030-indice-al-dia-con-diarios.md)

## Contexto

Revisión completa del código antes de la versión 0.5.0. No hubo ningún incidente detrás: son casos que podían pasar y no estaban cubiertos.

- **Enlaces con límite de descargas.** Cada descarga se contaba solo si la petición empezaba por el byte 0. Pedir `Range: bytes=1-` descargaba sin gastar el límite. Al revés, un enlace de una sola descarga no se podía reanudar si se cortaba, porque ya constaba como agotado, y al agotarse se apagaba la puerta de invitados en mitad de esa misma descarga.
- **Sesión robada.** Con una sesión abierta en un equipo ajeno se podía crear otra cuenta o cambiar la contraseña de otro usuario: acceso permanente a partir de uno pasajero. Añadir una llave de acceso ya pedía la contraseña.
- **Límite de intentos.** Entrar con una cuenta propia ponía a cero los fallos acumulados contra las demás. En IPv6 bastaba cambiar de dirección dentro del mismo /64. Una ráfaga de inicios de sesión lanzaba tantos Argon2id en paralelo (64 MiB cada uno) como peticiones llegaran.
- **Copia de seguridad.** Un solo archivo ilegible en la nube (un sector dañado) paraba la copia entera, y dejaba sin copiar todo lo demás justo cuando el disco empieza a fallar.
- **Subidas.** `write` puede escribir menos bytes de los pedidos sin dar error cuando el disco se llena; el bloque se daba por bueno. Tras un corte, el temporal podía haber quedado más corto de lo confirmado y se rellenaba con ceros.
- **Operaciones largas.** Copiar una carpeta o vaciar la papelera ocupaba la cola de cambios durante minutos: las subidas esperaban.
- **Índice de búsqueda.** Renombrar o mover una carpeta por la carpeta de red obligaba a recorrer el disco entero. Con ~700.000 elementos son unos 6 minutos de disco, casi cada hora.

## Decisión

### 1. Enlaces para invitados: descargas en curso

`share/transfers.ts` recuerda las descargas empezadas (enlace, dirección, archivo y su ETag). Una petición parcial solo sale gratis si **continúa una descarga ya contada**: mismo archivo sin cambios, misma dirección, menos de 12 horas desde la última vez y dentro de un presupuesto de bytes (el archivo dos veces como mucho). Cualquier otra cuenta como descarga nueva.

- Un enlace agotado deja terminar la descarga que ya se contó. Para lo demás responde como si no existiera.
- La puerta sigue publicada mientras haya una descarga en marcha y hasta 10 minutos después de un corte.
- **Retirar un enlace corta en el acto** lo que se esté sirviendo con él.

El registro vive en memoria: tras reiniciar el servicio, reanudar cuenta como una descarga nueva.

### 2. Cuentas y límite de intentos

- Crear una cuenta o cambiar la contraseña de otra persona pide **la contraseña de quien lo hace**, como ya pasaba con las llaves de acceso.
- Los fallos se cuentan por dirección y cuenta, y además hay un tope por dirección para todas las cuentas juntas. Acertar con una cuenta no perdona los fallos contra otras.
- En IPv6 se cuenta la red /64, no la dirección.
- Como mucho dos derivaciones Argon2id a la vez y una cola de 32.
- El registro de actividad conserva las últimas 50.000 líneas. Por número y no por fecha: la Raspberry Pi no tiene reloj propio.

### 3. Nada se da por borrado por no poder leerlo

- **Copia de seguridad:** lo que no se puede leer en la nube se anota como fallo y se sigue con el resto. Lo que hubiera de ello en la copia **se queda donde está**: ilegible no es ausente. Terminado el recorrido, y antes de apartar cada elemento, se comprueba que el disco de la nube **sigue siendo el mismo montaje**: si se desconectó a mitad, aunque ya haya vuelto, la copia se detiene y no aparta nada. Los errores del disco de *copia* sí la detienen.
- **Historial de la copia:** si ni borrando todo el archivo histórico cabría lo nuevo, no se borra nada.
- **Subidas:** cada bloque se escribe entero o falla. Si tras un corte el temporal es más corto de lo confirmado, la subida retrocede hasta donde llega de verdad. Un temporal completo de una subida fallida no se retira nunca: puede ser el único ejemplar.
- **Papelera:** el borrado definitivo saca primero el elemento de la papelera con un renombrado, y a partir de ahí ya no se puede restaurar; después lo borra. Una restauración y un borrado no pueden cruzarse. Un corte a mitad se termina al arrancar.

### 4. La cola de cambios, solo para cambiar

En la cola entra lo que modifica el árbol visible (elegir nombre y colocar en su sitio), que es instantáneo. Copiar, medir y borrar van fuera. Una copia grande ya no deja esperando a las subidas.

### 5. El índice sigue los renombrados de la carpeta de red

`pcloud-smb-recent` anota también origen y destino de cada renombrado (tabla `smb_renames`, migración 8, acotada). El índice traslada la carpeta sin recorrer nada. El recorrido completo queda como red de seguridad: una vez al día y cuando los diarios no bastan, con una separación de 60 veces lo que tardó el último. Así el disco dedica a esto menos del 2 % del tiempo.

### 6. Orden en carpetas grandes

`/fs/list` acepta `sort` y `dir`. Antes se ordenaba en el navegador lo que hubiera cargado: «lo más reciente» de una carpeta de 5.000 archivos era lo más reciente de los 500 primeros por nombre.

## Alternativas descartadas

- **Guardar en la base de datos las descargas de invitados en curso.** Una escritura en la tarjeta por cada petición parcial, para un caso (reiniciar a mitad de una descarga con límite) que solo gasta una descarga más.
- **Pedir la contraseña también para compartir o borrar.** Serían demasiadas preguntas; lo borrado va a la papelera y los enlaces se ven y se retiran en Ajustes.
- **Quitar el recorrido diario del índice.** Un cambio hecho con el disco en otro ordenador no pasa por ningún diario.

## Consecuencias

- En una red doméstica con IPv6, todos los equipos comparten el /64: quien falle muchas veces con el nombre de otra persona puede bloquear sus inicios de sesión con contraseña durante unos minutos. Las llaves de acceso se cuentan aparte.
- La base de datos pasa al esquema 8. Volver a una versión anterior exige restaurar la copia previa: [ADR-0037](0037-despliegue-con-menos-confianza-y-vuelta-atras.md).
- Quien reanude una descarga desde otra red (del Wi-Fi a los datos móviles) gasta otra descarga del límite.
- Una copia de seguridad con archivos ilegibles termina con avisos, y hay que mirarlos: son archivos que solo están, dañados, en la nube.
