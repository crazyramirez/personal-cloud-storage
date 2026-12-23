/**
 * Cableado global: sesión caducada → inicio de sesión; las subidas en espera continúan en cuanto
 * el disco vuelve; aviso antes de cerrar la pestaña con subidas en curso.
 */
export default defineNuxtPlugin(async () => {
  const session = useSession();
  const storage = useStorage();
  const transfers = useTransfers();
  const router = useRouter();

  onUnauthorized(() => {
    if (session.user.value === null) return;
    session.expire();
    cancelDialogs(true);
    void router.push({ path: '/entrar', query: { volver: router.currentRoute.value.fullPath } });
  });

  // Tras caducar la sesión, las subidas a medias siguen al volver a entrar. Si entra otra persona,
  // se descartan: no son suyas ni irían a parar donde se eligió.
  let lastUser: string | null = null;
  watch(session.user, (now) => {
    if (now === null) return;
    if (lastUser !== null && lastUser !== now.username) {
      transfers.cancelAll();
      useFileClipboard().clipboard.value = null;
    } else {
      transfers.resumeWaiting();
    }
    lastUser = now.username;
  }, { immediate: true });

  watch(storage.writable, (now, before) => {
    if (now && !before) transfers.resumeWaiting();
  });

  window.addEventListener('beforeunload', (event) => {
    if (transfers.pending.value.length > 0) event.preventDefault();
  });

  // Un archivo soltado fuera de la zona de subida haría que el navegador lo abriera en lugar de la app.
  for (const type of ['dragover', 'drop'] as const) {
    window.addEventListener(type, (event) => {
      if (event.defaultPrevented || event.dataTransfer?.types.includes('Files') !== true) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'none';
    });
  }

  // Recursos de una versión anterior que ya no existen (tras desplegar): recarga única.
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    try {
      const last = Number(sessionStorage.getItem('pcloud.reloadedAt') ?? 0);
      if (Date.now() - last < 30_000) return; // evita bucles si el servidor sigue sin el recurso
      sessionStorage.setItem('pcloud.reloadedAt', String(Date.now()));
    } catch {
      // Sin almacenamiento: se recarga igualmente.
    }
    window.location.reload();
  });

  // Errores de JavaScript → registro de la propia Pi (diagnóstico de fallos en móviles).
  let sent = 0;
  const report = (message: string, stack?: string): void => {
    if (sent >= 5 || message === '') return;
    sent += 1;
    const standalone = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
    void api('/client-errors', {
      method: 'POST',
      handle401: false,
      body: { message: message.slice(0, 1000), stack: stack?.slice(0, 4000), route: router.currentRoute.value.fullPath.slice(0, 300), standalone },
    }).catch(() => undefined);
  };
  window.addEventListener('error', (event) => report(event.message, event.error instanceof Error ? event.error.stack : undefined));
  window.addEventListener('unhandledrejection', (event) => {
    const reason: unknown = event.reason;
    if (reason instanceof ApiError) return; // errores de la API: ya se muestran al usuario
    report(reason instanceof Error ? reason.message : String(reason), reason instanceof Error ? reason.stack : undefined);
  });

  // Instalada como app, sin zoom de página (como cualquier app); en el navegador, el pellizco sigue
  // sirviendo para ampliar: hay quien lo necesita para leer. El visor de imágenes tiene su propio
  // zoom y gestiona sus gestos en los dos casos.
  const installed = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  const insideViewer = (target: EventTarget | null): boolean => target instanceof Element && target.closest('.viewer') !== null;
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, (event) => {
      if (installed || insideViewer(event.target)) event.preventDefault();
    }, { passive: false });
  }
  document.addEventListener('touchmove', (event) => {
    if (installed && event.touches.length > 1 && !insideViewer(event.target)) event.preventDefault();
  }, { passive: false });

  // Instalación como app y service worker (solo en contexto seguro: HTTPS de confianza).
  usePwa();
  useTheme();
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }

  // Al final (las funciones de Nuxt van antes del primer await): los textos en el idioma elegido
  // antes de pintar nada. Si tarda (red muy lenta), se empieza en inglés y cambia al llegar.
  await Promise.race([startLocale(), new Promise((resolve) => setTimeout(resolve, 3000))]);
});
