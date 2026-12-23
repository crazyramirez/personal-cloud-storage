<script setup lang="ts">
import type { BatchResponse, FsEntry, FsListResponse, FsSizeResponse, FsSizesResponse } from '@pcloud/contracts';

// La misma instancia para todas las carpetas: cambiar de carpeta NO vuelve a montar la página
// (si no, la lista se vacía y aparece el esqueleto en cada clic). watch(clientPath) reinicia lo
// que depende de la carpeta.
definePageMeta({ key: 'archivos' });

const route = useRoute();
const router = useRouter();
const storage = useStorage();
const { transfers, enqueue, completedTick, lastCompletedDest, pause, resume, confirmCancel, openPanel } = useTransfers();
const { clipboard } = useFileClipboard();
const session = useSession();
const isOwner = computed(() => session.user.value?.role === 'owner');
const favorites = useFavorites();
favorites.ensure();

const segments = computed<string[]>(() => {
  const raw = route.params.ruta;
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return list.filter((segment) => segment !== '');
});
const clientPath = computed(() => `/${segments.value.join('/')}`);
const folderName = computed(() => segments.value.at(-1) ?? t('common.files'));
const crumbs = computed(() => segments.value.map((name, index) => ({ name, to: explorerLink(segments.value.slice(0, index + 1)), path: `/${segments.value.slice(0, index + 1).join('/')}` })));
useHead({ title: () => `${folderName.value} · Personal Cloud` });

const PAGE_SIZE = 500;
/** Tope del servidor por petición. */
const MAX_PAGE = 1000;
/** Páginas que se piden como mucho buscando un elemento concreto («Abrir carpeta», lo recién subido). */
const MAX_SEEK_PAGES = 20;
const PREFS_KEY = 'pcloud.explorer.prefs';
const entries = ref<FsEntry[]>([]);
const total = ref(0);
const nextCursor = ref<string | null>(null);
const loading = ref(true);
/**
 * Cambiando de carpeta: la lista anterior sigue a la vista (sin responder a clics) hasta que llega
 * la nueva. Si tarda más de SKELETON_DELAY_MS, entonces sí se muestra el esqueleto. Así abrir una
 * carpeta que responde rápido no da un «flash» de esqueleto.
 */
const pending = ref(false);
const SKELETON_DELAY_MS = 250;
let skeletonTimer: ReturnType<typeof setTimeout> | null = null;
/** Últimas listas vistas (por ruta): al volver a una carpeta se muestra al instante y se actualiza. */
const listCache = new Map<string, FsListResponse>();
function remember(path: string, page: FsListResponse): void {
  listCache.delete(path);
  listCache.set(path, page);
  if (listCache.size > 40) listCache.delete(listCache.keys().next().value as string);
}
function settle(): void {
  if (skeletonTimer !== null) clearTimeout(skeletonTimer);
  skeletonTimer = null;
  pending.value = false;
}
const loadingMore = ref(false);
const failure = ref<ApiError | null>(null);
const selection = ref<Set<string>>(new Set());
const anchor = ref<string | null>(null);
const focused = ref<string | null>(null);
/** Archivo abierto en el visor (por nombre: la posición cambia si la carpeta se recarga). */
const viewerName = ref<string | null>(null);
const view = ref<'list' | 'grid'>('list');
/** Tamaño de los elementos en la cuadrícula: pequeño, mediano o grande. */
const gridSize = ref<'sm' | 'md' | 'lg'>('md');
const THUMB_PX = { sm: 160, md: 320, lg: 640 } as const;
/**
 * En el móvil hay solo dos vistas: lista e iconos (medianos). El tamaño guardado para el ordenador
 * (pequeños o grandes) no se pierde: en el móvil simplemente se ven medianos.
 */
const mobileQuery = typeof window === 'undefined' ? null : window.matchMedia('(max-width: 720px)');
const mobile = ref(mobileQuery?.matches ?? false);
const onMobileChange = (): void => {
  mobile.value = mobileQuery?.matches ?? false;
};
onMounted(() => mobileQuery?.addEventListener('change', onMobileChange));
onBeforeUnmount(() => mobileQuery?.removeEventListener('change', onMobileChange));
const shownSize = computed<'sm' | 'md' | 'lg'>(() => (mobile.value ? 'md' : gridSize.value));
const sortKey = ref<'name' | 'date' | 'size' | 'type'>('name');
const sortDesc = ref(false);
const dragging = ref(false);
const dropTarget = ref<string | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const folderInput = ref<HTMLInputElement | null>(null);
const listing = ref<HTMLElement | null>(null);
/** Ruta y barra de herramientas fijas bajo la cabecera: su alto sitúa el panel de detalles justo debajo. */
const toolbarEl = ref<HTMLElement | null>(null);
const toolbarHeight = ref(0);
let toolbarObserver: ResizeObserver | null = null;
onMounted(() => {
  if (toolbarEl.value === null) return;
  toolbarObserver = new ResizeObserver(() => {
    toolbarHeight.value = toolbarEl.value?.offsetHeight ?? 0;
  });
  toolbarObserver.observe(toolbarEl.value);
});
onBeforeUnmount(() => toolbarObserver?.disconnect());
const brokenThumbs = ref<Set<string>>(new Set());
/** Miniaturas que se sirven con la propia imagen (el servidor no pudo generarlas). */
const directThumbs = ref<Set<string>>(new Set());
/**
 * Cuadro de búsqueda: busca en esta carpeta y en todas sus subcarpetas (sin distinguir mayúsculas
 * ni acentos), como en Windows o macOS. Mientras hay texto, la lista muestra los resultados
 * (SearchResults). Se limpia al cambiar de carpeta.
 */
const filter = ref('');
const filterInput = ref<HTMLInputElement | null>(null);
const searchActive = computed(() => filter.value.trim() !== '');
const searchRef = ref<{ focusFirst: () => void } | null>(null);
/** Solo los favoritos de esta carpeta (ADR-0027). Se quita al cambiar de carpeta, como el filtro. */
const onlyFavorites = ref(false);
/** A dónde vuelve el visor al cerrarse (abierto desde Favoritos o Recientes). */
const returnTo = ref<string | null>(null);
/** Elemento destacado con una animación breve (llegado con ?sel=nombre, «Abrir carpeta»). */
const flashName = ref<string | null>(null);
watch(searchActive, (active) => {
  if (active) selection.value = new Set();
});
watch([filter, onlyFavorites], () => {
  const visible = new Set(sorted.value.map((entry) => entry.name));
  if ([...selection.value].some((name) => !visible.has(name))) {
    selection.value = new Set([...selection.value].filter((name) => visible.has(name)));
  }
});
let requestId = 0;
let dragDepth = 0;
let lastPointer: string = 'mouse';
let typeahead = '';
let typeaheadTimer: ReturnType<typeof setTimeout> | null = null;

// Preferencias del explorador (vista, orden, dirección, panel de detalles): se recuerdan en este
// dispositivo. Se leen antes del primer pintado para que no haya saltos.
const detailsOpen = ref(true);
try {
  const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<{ view: string; gridSize: string; sortKey: string; sortDesc: boolean; details: boolean }>;
  if (saved.view === 'grid' || saved.view === 'list') view.value = saved.view;
  if (saved.gridSize === 'sm' || saved.gridSize === 'md' || saved.gridSize === 'lg') gridSize.value = saved.gridSize;
  if (saved.sortKey === 'name' || saved.sortKey === 'date' || saved.sortKey === 'size' || saved.sortKey === 'type') sortKey.value = saved.sortKey;
  if (typeof saved.sortDesc === 'boolean') sortDesc.value = saved.sortDesc;
  if (typeof saved.details === 'boolean') detailsOpen.value = saved.details;
} catch {
  // Sin almacenamiento o datos dañados: valores por defecto.
}
watch([view, gridSize, sortKey, sortDesc, detailsOpen], () => {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ view: view.value, gridSize: gridSize.value, sortKey: sortKey.value, sortDesc: sortDesc.value, details: detailsOpen.value }));
  } catch {
    // ignorar
  }
});

function asApiError(error: unknown): ApiError {
  return error instanceof ApiError ? error : new ApiError('INTERNAL', () => t('explorer.unexpectedError'), 0, false);
}

/** La carpeta de las copias de DEV Backup Studio (en la raíz de la nube) lleva su propio icono. */
function isBackupStudioFolder(entry: FsEntry): boolean {
  return entry.type === 'dir' && clientPath.value === '/' && entry.name.toLowerCase() === BACKUP_STUDIO_FOLDER.toLowerCase();
}

function pathOf(name: string, dir = clientPath.value): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

// ── Favoritos (ADR-0027) ──────────────────────────────────────────────────────────────────────

function isFav(entry: FsEntry): boolean {
  return favorites.isFavorite(pathOf(entry.name));
}
const allFav = (list: readonly FsEntry[]): boolean => list.length > 0 && list.every(isFav);
function toggleFav(list: readonly FsEntry[]): void {
  void favorites.toggle(list.map((entry) => ({ path: pathOf(entry.name), type: entry.type })));
}
/** La carpeta abierta (no la raíz: «Archivos» ya está siempre a mano). */
const folderIsFav = computed(() => segments.value.length > 0 && favorites.isFavorite(clientPath.value));
function toggleFolderFav(): void {
  if (segments.value.length === 0) return;
  void favorites.toggle([{ path: clientPath.value, type: 'dir' }]);
}
function favMenuItem(list: readonly FsEntry[], separator = false): MenuItem {
  const on = allFav(list);
  return {
    label: list.length > 1 ? t(on ? 'favorites.removeMany' : 'favorites.addMany', { n: list.length }) : t(on ? 'favorites.remove' : 'favorites.add'),
    icon: on ? 'star-off' : 'star',
    separator,
    run: () => toggleFav(list),
  };
}
/** Cuántos favoritos hay en esta carpeta (contador del botón «Solo favoritos»). */
const favoritesHere = computed(() => entries.value.filter(isFav).length);

/** El orden lo aplica el servidor a TODA la carpeta: con más de una página, ordenar solo lo cargado engaña. */
function listPage(limit: number, cursor: string | null): Promise<FsListResponse> {
  return api<FsListResponse>('/fs/list', { query: { path: clientPath.value, limit, cursor, sort: sortKey.value, dir: sortDesc.value ? 'desc' : 'asc' } });
}

/** Une páginas sin repetir: entre una y otra puede haberse creado o borrado algo. */
function joinPages(list: readonly FsEntry[], more: readonly FsEntry[]): FsEntry[] {
  const names = new Set(list.map((entry) => entry.name));
  return [...list, ...more.filter((entry) => !names.has(entry.name))];
}

/** Carpeta a la que corresponde la lista cargada (al cambiar de carpeta sigue la anterior un instante). */
let listedPath: string | null = null;

interface LoadOptions {
  keepSelection?: boolean;
  select?: string[];
  /** Los tamaños de carpeta ya medidos siguen valiendo (reordenar, archivos recién subidos aquí). */
  keepSizes?: boolean;
  /** Toda la carpeta, no solo lo que ya se veía. */
  all?: boolean;
}

async function load(options: LoadOptions = {}): Promise<void> {
  const current = ++requestId;
  if (entries.value.length === 0 && !pending.value && !listCache.has(clientPath.value)) loading.value = true;
  failure.value = null;
  try {
    // Al recargar se conserva todo lo que ya se había cargado bajando: si no, la lista se encogería
    // y la vista saltaría. Y si se busca un elemento concreto, se sigue hasta encontrarlo.
    const want = options.all === true ? Infinity : Math.max(PAGE_SIZE, listedPath === clientPath.value ? entries.value.length : 0);
    const seek = options.select?.[0] ?? requestedName();
    const page = await listPage(Math.min(MAX_PAGE, want), null);
    let seekPages = MAX_SEEK_PAGES;
    while (page.nextCursor !== null && current === requestId) {
      const looking = seek !== null && seekPages > 0 && !page.entries.some((entry) => entry.name === seek);
      if (page.entries.length >= want && !looking) break;
      seekPages -= 1;
      const next = await listPage(MAX_PAGE, page.nextCursor);
      page.entries = joinPages(page.entries, next.entries);
      page.total = next.total;
      page.nextCursor = next.nextCursor;
    }
    if (current !== requestId) return;
    settle();
    listedPath = clientPath.value;
    remember(clientPath.value, page);
    // Recarga tras una operación (subida, copia, papelera…): los tamaños de aquí pueden haber cambiado.
    if (options.keepSizes !== true && (options.keepSelection === true || options.select !== undefined)) forgetDirSizes(clientPath.value);
    entries.value = page.entries;
    total.value = page.total;
    nextCursor.value = page.nextCursor;
    const names = new Set(page.entries.map((entry) => entry.name));
    if (options.select !== undefined) {
      selection.value = new Set(options.select.filter((name) => names.has(name)));
      focused.value = options.select[0] ?? null;
      anchor.value = focused.value;
    } else if (options.keepSelection === true) {
      selection.value = new Set([...selection.value].filter((name) => names.has(name)));
    } else {
      selection.value = new Set();
    }
    loading.value = false;
    // Solo con la carpeta delante: si la carga falló, lo pedido en la dirección se intenta al recargar.
    openRequestedFile();
  } catch (error) {
    if (current !== requestId) return;
    settle();
    listedPath = null;
    listCache.delete(clientPath.value);
    failure.value = asApiError(error);
    entries.value = [];
    total.value = 0;
    nextCursor.value = null;
    if (failure.value.code === 'STORAGE_UNAVAILABLE') void storage.refresh();
  } finally {
    if (current === requestId) loading.value = false;
  }
}

/** Siguiente página. false: no había más o falló (no se insiste solo). */
async function loadMore(): Promise<boolean> {
  if (nextCursor.value === null || loadingMore.value) return false;
  const current = requestId;
  loadingMore.value = true;
  try {
    const page = await listPage(PAGE_SIZE, nextCursor.value);
    if (current !== requestId) return true;
    entries.value = joinPages(entries.value, page.entries);
    total.value = page.total;
    nextCursor.value = page.nextCursor;
    return true;
  } catch (error) {
    if (current === requestId) toast(asApiError(error).message, { tone: 'danger' });
    return false;
  } finally {
    loadingMore.value = false;
  }
}

// Al acercarse al final de la lista se carga la página siguiente sin tener que pulsar nada (el
// botón sigue ahí para el teclado y por si falla).
const moreEl = ref<HTMLElement | null>(null);
let moreObserver: IntersectionObserver | null = null;
function watchMore(): void {
  moreObserver?.disconnect();
  if (moreEl.value === null || typeof IntersectionObserver === 'undefined') return;
  moreObserver ??= new IntersectionObserver((seen) => {
    if (!seen.some((item) => item.isIntersecting)) return;
    // Observar de nuevo: si tras añadir la página el final sigue a la vista, avisa otra vez.
    void loadMore().then((ok) => {
      if (ok) void nextTick(watchMore);
    });
  }, { rootMargin: '900px 0px' });
  moreObserver.observe(moreEl.value);
}
watch(moreEl, watchMore, { flush: 'post' });
onBeforeUnmount(() => moreObserver?.disconnect());

watch([sortKey, sortDesc], () => {
  if (nextCursor.value !== null) void load({ keepSelection: true, keepSizes: true });
});

watch(clientPath, (path) => {
  returnTo.value = null;
  filter.value = '';
  onlyFavorites.value = false;
  settle();
  const cached = listCache.get(path);
  if (cached !== undefined) {
    // Ya visitada: se ve al instante y load() la actualiza por detrás.
    entries.value = cached.entries;
    total.value = cached.total;
    nextCursor.value = cached.nextCursor;
    failure.value = null;
    loading.value = false;
  } else if (entries.value.length > 0 && failure.value === null) {
    pending.value = true;
    skeletonTimer = setTimeout(() => {
      skeletonTimer = null;
      if (!pending.value) return;
      pending.value = false;
      entries.value = [];
      loading.value = true;
    }, SKELETON_DELAY_MS);
  } else {
    entries.value = [];
    loading.value = true;
  }
  selection.value = new Set();
  focused.value = null;
  viewerName.value = null;
  // 8) Las miniaturas fallidas son de ESTA carpeta: no afectan a archivos homónimos de otras.
  brokenThumbs.value = new Set();
  directThumbs.value = new Set();
  void load();
}, { immediate: true });

// Subidas que terminan: el listado se refresca una vez por tanda, no una por archivo (con cientos de
// fotos sería releer la carpeta entera cientos de veces mientras el disco está escribiendo).
const REFRESH_MS = 1200;
let uploadedTimer: ReturnType<typeof setTimeout> | null = null;
let uploadedHere = false;
watch(completedTick, () => {
  const dest = lastCompletedDest.value;
  const here = dest === clientPath.value;
  if (!here && !dest.startsWith(clientPath.value === '/' ? '/' : `${clientPath.value}/`)) return;
  // Cambia el tamaño de esa carpeta y de las que la contienen; el de las demás sigue valiendo.
  forgetSizeOf(dest);
  uploadedHere ||= here;
  uploadedTimer ??= setTimeout(() => {
    uploadedTimer = null;
    const reload = uploadedHere;
    uploadedHere = false;
    if (reload) void load({ keepSelection: true, keepSizes: true });
    else void measureListedDirs();
  }, REFRESH_MS);
}, { flush: 'sync' });
watch(clientPath, () => {
  uploadedHere = false;
});
onBeforeUnmount(() => {
  if (uploadedTimer !== null) clearTimeout(uploadedTimer);
});
watch(storage.readable, (now, before) => {
  if (now && !before) void load({ keepSelection: true });
});

// ── Orden y derivados ───────────────────────────────────────────────────────────────────────

const fold = (text: string): string => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const sorted = computed(() => {
  const dir = sortDesc.value ? -1 : 1;
  const needle = fold(filter.value.trim());
  const favs = favorites.paths.value;
  const visible = entries.value.filter((entry) => (needle === '' || fold(entry.name).includes(needle)) && (!onlyFavorites.value || favs.has(pathOf(entry.name))));
  const names = collator();
  return [...visible].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    let result = 0;
    if (sortKey.value === 'date') result = a.mtime.localeCompare(b.mtime);
    else if (sortKey.value === 'size') result = sizeOf(a) - sizeOf(b);
    else if (sortKey.value === 'type') result = names.compare(extensionOf(a.name), extensionOf(b.name));
    return (result || names.compare(a.name, b.name)) * dir;
  });
});
const files = computed(() => sorted.value.filter((entry) => entry.type === 'file'));
const selected = computed(() => sorted.value.filter((entry) => selection.value.has(entry.name)));
const single = computed(() => (selected.value.length === 1 ? (selected.value[0] as FsEntry) : null));
const selectedBytes = computed(() => selected.value.reduce((sum, entry) => sum + (entry.type === 'file' ? entry.size : 0), 0));

// ── Tamaño de carpetas ────────────────────────────────────────────────────────────────────────
// El listado no trae el tamaño de las carpetas (sería recorrer todo el disco): se pide al
// seleccionarlas, con una pausa para no lanzar una petición por cada clic de una selección
// múltiple. Cambiar de selección cancela la anterior, también en el servidor.
const SIZE_DELAY_MS = 300;
const sizeKey = computed(() => (selected.value.some((entry) => entry.type === 'dir') ? JSON.stringify(selected.value.map((entry) => pathOf(entry.name)).sort()) : ''));
const measured = ref<(FsSizeResponse & { key: string }) | null>(null);
const measuring = ref(false);
const measureFailed = ref(false);
let sizeTimer: ReturnType<typeof setTimeout> | null = null;
let sizeAbort: AbortController | null = null;

function measureSelection(): void {
  if (sizeTimer !== null) clearTimeout(sizeTimer);
  sizeTimer = null;
  sizeAbort?.abort();
  sizeAbort = null;
  const key = sizeKey.value;
  if (measured.value?.key !== key) measured.value = null;
  measureFailed.value = false;
  measuring.value = key !== '' && !unavailable.value;
  if (!measuring.value) return;
  // Una sola carpeta ya medida en el listado: no hace falta volver a recorrerla.
  const paths = JSON.parse(key) as string[];
  const known = paths.length === 1 ? freshDirSize(paths[0] as string) : null;
  if (known !== null && known.complete) {
    measured.value = { bytes: known.bytes, files: known.files, folders: known.folders, complete: true, key };
    measuring.value = false;
    return;
  }
  sizeTimer = setTimeout(() => {
    sizeTimer = null;
    const controller = new AbortController();
    sizeAbort = controller;
    api<FsSizeResponse>('/fs/size', { method: 'POST', body: { paths }, signal: controller.signal })
      .then((result) => {
        if (paths.length === 1) storeDirSizes([{ ...result, path: paths[0] as string }]);
        if (sizeKey.value === key) measured.value = { ...result, key };
      })
      .catch(() => {
        if (sizeKey.value === key && !controller.signal.aborted) measureFailed.value = true;
      })
      .finally(() => {
        if (sizeAbort === controller) {
          sizeAbort = null;
          measuring.value = false;
        }
      });
  }, SIZE_DELAY_MS);
}
// Columna «Tamaño» del listado: se mide cada carpeta visible por separado, en lotes y por
// detrás. Lo medido se recuerda unos minutos para no recorrer el disco en cada visita.
const DIR_SIZE_TTL_MS = 2 * 60_000;
const DIR_SIZE_BATCH = 100;
const dirSizes = shallowRef(new Map<string, FsSizeResponse & { at: number }>());
let dirSizesTimer: ReturnType<typeof setTimeout> | null = null;
let dirSizesAbort: AbortController | null = null;

function freshDirSize(clientPathOfDir: string): (FsSizeResponse & { at: number }) | null {
  const cached = dirSizes.value.get(clientPathOfDir);
  return cached !== undefined && Date.now() - cached.at < DIR_SIZE_TTL_MS ? cached : null;
}
function storeDirSizes(list: ReadonlyArray<FsSizeResponse & { path: string }>): void {
  if (list.length === 0) return;
  const next = new Map(dirSizes.value);
  const at = Date.now();
  for (const { path, ...size } of list) next.set(path, { ...size, at });
  dirSizes.value = next;
}
/** Olvida lo medido dentro de `dir` (y la propia carpeta y las que la contienen). */
function forgetDirSizes(dir: string): void {
  const prefix = dir === '/' ? '/' : `${dir}/`;
  const next = new Map([...dirSizes.value].filter(([key]) => !key.startsWith(prefix) && !(dir === key || dir.startsWith(`${key}/`))));
  if (next.size !== dirSizes.value.size) dirSizes.value = next;
}
/** Olvida solo lo medido de `dir` y de las carpetas que la contienen. */
function forgetSizeOf(dir: string): void {
  const next = new Map([...dirSizes.value].filter(([key]) => key !== dir && !dir.startsWith(`${key}/`)));
  if (next.size !== dirSizes.value.size) dirSizes.value = next;
}
function sizeOf(entry: FsEntry): number {
  return entry.type === 'file' ? entry.size : (dirSizes.value.get(pathOf(entry.name))?.bytes ?? -1);
}
function dirSizeLabel(entry: FsEntry): { text: string; partial: boolean } {
  const size = dirSizes.value.get(pathOf(entry.name));
  if (size === undefined) return { text: '—', partial: false };
  return size.complete ? { text: formatBytes(size.bytes), partial: false } : { text: t('explorer.sizeAtLeast', { size: formatBytes(size.bytes) }), partial: true };
}

async function measureListedDirs(): Promise<void> {
  dirSizesAbort?.abort();
  dirSizesAbort = null;
  if (view.value !== 'list' || unavailable.value) return;
  let pendingPaths = entries.value.filter((entry) => entry.type === 'dir').map((entry) => pathOf(entry.name)).filter((p) => freshDirSize(p) === null);
  const controller = new AbortController();
  dirSizesAbort = controller;
  while (pendingPaths.length > 0 && !controller.signal.aborted) {
    const chunk = pendingPaths.slice(0, DIR_SIZE_BATCH);
    let result: FsSizesResponse;
    try {
      result = await api<FsSizesResponse>('/fs/sizes', { method: 'POST', body: { paths: chunk }, signal: controller.signal });
    } catch {
      return; // sin tamaño: la columna sigue con «—»
    }
    if (controller.signal.aborted) return;
    storeDirSizes(result.sizes);
    // El servidor mide en orden y omite las que ya no existen y las que no le dio tiempo a empezar,
    // que son siempre las del final: se sigue desde la última medida.
    const last = result.sizes.at(-1);
    if (last === undefined) return;
    pendingPaths = pendingPaths.slice(chunk.indexOf(last.path) + 1);
  }
}
watch([entries, view], () => {
  if (dirSizesTimer !== null) clearTimeout(dirSizesTimer);
  dirSizesAbort?.abort();
  dirSizesTimer = setTimeout(() => {
    dirSizesTimer = null;
    void measureListedDirs();
  }, SIZE_DELAY_MS);
});
onBeforeUnmount(() => {
  if (dirSizesTimer !== null) clearTimeout(dirSizesTimer);
  dirSizesAbort?.abort();
});

watch(sizeKey, measureSelection);
// Al recargar la carpeta (subidas, copias, papelera…) el contenido puede haber cambiado.
watch(entries, () => {
  if (sizeKey.value !== '') measureSelection();
});
onBeforeUnmount(() => {
  if (sizeTimer !== null) clearTimeout(sizeTimer);
  sizeAbort?.abort();
});
/** Tamaño de la selección para mostrar: con carpetas, el medido; sin carpetas, la suma directa. */
const selectionSize = computed<{ text: string; partial: boolean } | null>(() => {
  if (sizeKey.value === '') return selectedBytes.value > 0 ? { text: formatBytes(selectedBytes.value), partial: false } : null;
  const result = measured.value?.key === sizeKey.value ? measured.value : null;
  if (result !== null) return { text: result.complete ? formatBytes(result.bytes) : t('explorer.sizeAtLeast', { size: formatBytes(result.bytes) }), partial: !result.complete };
  return null;
});
const selectionContents = computed(() => {
  const result = measured.value?.key === sizeKey.value ? measured.value : null;
  return result === null ? '' : [t('explorer.countFiles', { n: result.files }), t('explorer.countFolders', { n: result.folders })].join(' · ');
});
const countLabel = computed(() => {
  const folders = entries.value.filter((entry) => entry.type === 'dir').length;
  const fileCount = entries.value.length - folders;
  if (total.value > entries.value.length) return t('explorer.countLoaded', { n: entries.value.length, total: total.value });
  return [t('explorer.countFolders', { n: folders }), t('explorer.countFiles', { n: fileCount })].join(' · ');
});
const unavailable = computed(() => failure.value?.code === 'STORAGE_UNAVAILABLE' || (storage.known.value && !storage.readable.value) || storage.unreachable.value);
const missing = computed(() => failure.value?.code === 'NOT_FOUND' || failure.value?.code === 'INVALID_PATH');
const canWrite = computed(() => storage.writable.value && !unavailable.value && !missing.value);
const noWrite = (): string => t('explorer.noWrite');

function iconClass(entry: FsEntry): string {
  const icon = fileKind(entry.name, entry.type).icon;
  return icon === 'folder' ? 'ico-folder' : icon === 'image' || icon === 'video' || icon === 'audio' ? 'ico-media' : 'ico-doc';
}

const thumbKey = (entry: FsEntry): string => `${entry.name}\u0000${entry.mtime}`;

function showThumb(entry: FsEntry): boolean {
  return entry.type === 'file' && entry.size > 0 && hasThumbnail(entry.name) && !brokenThumbs.value.has(thumbKey(entry));
}

function isCut(entry: FsEntry): boolean {
  return clipboard.value?.mode === 'cut' && clipboard.value.paths.includes(pathOf(entry.name));
}

const DIRECT_THUMB_MAX = 8 * 1024 * 1024;

/** Miniatura: la del servidor; si no puede generarla, la propia imagen (si es nativa y pequeña). */
function thumbSrc(entry: FsEntry, size: number): string {
  return directThumbs.value.has(thumbKey(entry)) ? inlineUrl(pathOf(entry.name)) : thumbUrl(pathOf(entry.name), size, entry.mtime);
}

function markBroken(name: string): void {
  const entry = entries.value.find((item) => item.name === name);
  if (entry === undefined) return;
  const key = thumbKey(entry);
  if (!directThumbs.value.has(key) && isNativeImage(name) && entry.size <= DIRECT_THUMB_MAX) {
    directThumbs.value = new Set([...directThumbs.value, key]);
    return;
  }
  brokenThumbs.value = new Set([...brokenThumbs.value, key]);
}

// ── Selección ───────────────────────────────────────────────────────────────────────────────

function selectOnly(name: string): void {
  selection.value = new Set([name]);
  anchor.value = name;
  focused.value = name;
}

function toggle(name: string): void {
  const next = new Set(selection.value);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  selection.value = next;
  anchor.value = name;
  focused.value = name;
}

function selectRange(name: string): void {
  const names = sorted.value.map((entry) => entry.name);
  const from = names.indexOf(anchor.value ?? name);
  const to = names.indexOf(name);
  if (from === -1 || to === -1) return selectOnly(name);
  const [a, b] = from < to ? [from, to] : [to, from];
  selection.value = new Set(names.slice(a, b + 1));
  focused.value = name;
}

async function selectAll(): Promise<void> {
  // «Todo» es toda la carpeta, no solo lo cargado hasta ahora.
  if (nextCursor.value !== null) {
    const path = clientPath.value;
    const busy = toast(t('common.loading'), { busy: true });
    await load({ keepSelection: true, keepSizes: true, all: true });
    dismissToast(busy);
    if (path !== clientPath.value) return;
  }
  selection.value = new Set(sorted.value.map((entry) => entry.name));
  if (lastPointer !== 'mouse') selectMode.value = true;
}

function clearSelection(): void {
  selection.value = new Set();
}

/**
 * Modo selección (táctil), como en Archivos de iOS o Documents: fuera de él, un toque abre la
 * carpeta o el archivo; dentro, cada toque marca o desmarca. Se entra con «Seleccionar» (menú ⋯
 * o pulsación larga) y se sale con «Listo», con Escape o al cambiar de carpeta.
 */
const selectMode = ref(false);
const touchSelecting = computed(() => selectMode.value);
const allMarked = computed(() => sorted.value.length > 0 && selection.value.size === sorted.value.length);

function startSelecting(name?: string): void {
  selectMode.value = true;
  selection.value = name === undefined ? new Set() : new Set([name]);
  if (name !== undefined) {
    anchor.value = name;
    focused.value = name;
  }
}

function stopSelecting(): void {
  selectMode.value = false;
  clearSelection();
}

watch(clientPath, () => {
  selectMode.value = false;
});

function onItemClick(event: MouseEvent, entry: FsEntry): void {
  if (longPress.wasLong()) return;
  if (selectMode.value) {
    toggle(entry.name);
    return;
  }
  if (lastPointer !== 'mouse') {
    // Táctil: un toque abre (como cualquier gestor de archivos del móvil).
    openEntry(entry);
    return;
  }
  if (event.shiftKey) selectRange(entry.name);
  else if (event.ctrlKey || event.metaKey) toggle(entry.name);
  else selectOnly(entry.name);
}

function onBackgroundClick(event: MouseEvent): void {
  // En modo selección, tocar un hueco no deshace lo marcado (se sale con «Listo»).
  if (event.target === event.currentTarget && !selectMode.value) clearSelection();
}

/** Carpeta superior (botón «atrás»: sube un nivel, como en las apps de archivos). */
const parentName = computed(() => segments.value.at(-2) ?? t('common.files'));
const parentLink = computed(() => explorerLink(segments.value.slice(0, -1)));

/** Mantener pulsado o clic derecho en «atrás»: saltar a cualquier carpeta superior. */
function ancestorsMenu(): MenuItem[] {
  const levels = segments.value.slice(0, -1);
  return [
    ...levels.map((name, index) => ({ label: name, icon: 'folder' as const, run: () => void navigateTo(explorerLink(levels.slice(0, index + 1))) })).reverse(),
    { label: t('common.files'), icon: 'home' as const, run: () => void navigateTo(explorerLink([])) },
  ];
}

// ── Acciones ────────────────────────────────────────────────────────────────────────────────

function openEntry(entry: FsEntry): void {
  if (entry.type === 'dir') {
    void navigateTo(explorerLink([...segments.value, entry.name]));
    return;
  }
  if (files.value.some((file) => file.name === entry.name)) viewerName.value = entry.name;
}

/**
 * Pantallas desde las que se puede abrir un archivo en el visor (?volver=…): al cerrarlo se
 * vuelve allí y no a la carpeta. Lista cerrada: nunca se navega a una ruta que venga en la URL.
 */
const RETURN_TARGETS = new Set(['/favoritos', '/panel']);
let flashTimer: ReturnType<typeof setTimeout> | null = null;
onBeforeUnmount(() => {
  if (flashTimer !== null) clearTimeout(flashTimer);
});

/** Lo lleva a la vista, le da el foco y lo destaca un instante. */
function reveal(name: string): void {
  void nextTick(() => {
    const el = listing.value?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(name)}"]`);
    if (el === null || el === undefined) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Lejos (carpetas grandes) se salta: un recorrido animado por miles de filas marea y, con las
    // filas sin pintar aún, acaba donde no es. Se recoloca al pintarse lo de alrededor.
    const far = Math.abs(el.getBoundingClientRect().top) > window.innerHeight * 3;
    el.scrollIntoView({ block: 'center', behavior: still || far ? 'auto' : 'smooth' });
    if (far) requestAnimationFrame(() => requestAnimationFrame(() => el.scrollIntoView({ block: 'center' })));
    el.focus({ preventScroll: true });
    flashName.value = null;
    if (flashTimer !== null) clearTimeout(flashTimer);
    // Un fotograma sin la clase para que la animación vuelva a empezar si ya estaba.
    requestAnimationFrame(() => {
      flashName.value = name;
      flashTimer = setTimeout(() => {
        flashName.value = null;
        flashTimer = null;
      }, 1800);
    });
  });
}

/**
 * Al cargar la carpeta:
 *  - ?ver=archivo («Copiar enlace», Favoritos, Recientes): se abre ese archivo en el visor;
 *  - ?sel=nombre (Favoritos o Recientes → «Abrir carpeta»): se selecciona y se destaca.
 */
let revealing: string | null = null;

/** Nombre pedido en la dirección (?ver= o ?sel=): la carga sigue página a página hasta encontrarlo. */
function requestedName(): string | null {
  if (viewerName.value !== null) return null;
  const name = route.query.ver ?? route.query.sel;
  return typeof name === 'string' && name !== '' ? name : null;
}

async function clearQuery(): Promise<void> {
  await navigateTo({ path: route.path, query: {} }, { replace: true });
}

function openRequestedFile(): void {
  if (route.query.visor !== undefined && !searchActive.value) {
    // Resto de un visor abierto desde la búsqueda (página recargada): la búsqueda ya no está.
    void clearQuery();
    return;
  }
  const searchFor = route.query.buscar;
  if (typeof searchFor === 'string' && searchFor.trim() !== '') {
    filter.value = searchFor.slice(0, 200);
    clearQuery();
    return;
  }
  const wanted = route.query.ver;
  const sel = route.query.sel;
  const back = route.query.volver;
  if (typeof wanted === 'string' && wanted !== '') {
    // La dirección se queda como está mientras se ve el archivo: recargar o compartirla lo abre.
    // Con el visor ya abierto (o cerrándose), una recarga del listado no manda sobre él.
    if (viewerName.value !== null || wanted === leaving) return;
    if (files.value.some((file) => file.name === wanted)) {
      selectOnly(wanted);
      returnTo.value = typeof back === 'string' && RETURN_TARGETS.has(back) ? back : null;
      viewerName.value = wanted;
      return;
    }
    toast(t('explorer.notInFolder', { name: wanted }), { tone: 'warn' });
  } else if (typeof sel === 'string' && sel !== '') {
    if (entries.value.some((entry) => entry.name === sel)) {
      filter.value = '';
      onlyFavorites.value = false;
      selectOnly(sel);
      revealing = sel;
    } else {
      toast(t('explorer.notInFolder', { name: sel }), { tone: 'warn' });
    }
  } else {
    return;
  }
  // Al llegar desde otra página, el router sube al principio cuando termina la navegación: el
  // desplazamiento hasta el elemento va después, si no se perdería.
  const target = revealing;
  revealing = null;
  void clearQuery().finally(() => {
    if (target !== null) setTimeout(() => reveal(target), 150);
  });
}

const viewerIndex = computed(() => (viewerName.value === null ? -1 : files.value.findIndex((file) => file.name === viewerName.value)));
// Si el archivo abierto desaparece (otro dispositivo lo borró o movió), se cierra el visor.
watch(viewerIndex, (index) => {
  if (viewerName.value !== null && index === -1 && !loading.value) viewerName.value = null;
});

// ── El visor en el historial: «atrás» (botón o gesto del móvil) lo cierra en vez de salir de la
// carpeta. Abrirlo añade ?ver=archivo a la dirección; pasar de archivo la sustituye.

/** Carpeta en la que se abrió el visor: si ya se está en otra, no se toca su dirección. */
let viewerDir: string | null = null;
/** Archivo cuyo ?ver= se está quitando de la dirección (la navegación tarda un instante). */
let leaving: string | null = null;
const previousPage = (): unknown => (window.history.state as { back?: unknown } | null)?.back;

watch(viewerName, (name, before) => {
  const shown = typeof route.query.ver === 'string' ? route.query.ver : null;
  if (name !== null) {
    if (before === null) viewerDir = clientPath.value;
    if (name === shown) return;
    const to = { path: route.path, query: { ...route.query, ver: name } };
    void (shown === null ? router.push(to) : router.replace(to));
    return;
  }
  const same = viewerDir === clientPath.value;
  viewerDir = null;
  if (!same || shown === null) return;
  leaving = shown;
  if (previousPage() === router.resolve({ path: route.path }).fullPath) router.back();
  else void clearQuery();
});

watch(() => [clientPath.value, route.query.ver] as const, ([path, ver], [beforePath]) => {
  leaving = null;
  if (path !== beforePath) return; // otra carpeta: lo abre su propia carga
  if (typeof ver !== 'string' || ver === '') {
    if (viewerName.value !== null) leaveViewer(viewerName.value); // «atrás»
  } else if (ver !== viewerName.value) {
    // «Adelante», o un enlace a otro archivo de esta misma carpeta.
    if (files.value.some((file) => file.name === ver)) viewerName.value = ver;
    else void load({ keepSelection: true, keepSizes: true });
  }
});

/** Botón cerrar o Escape. */
function closeViewer(): void {
  const name = viewerName.value;
  if (name === null) return;
  // Abierto desde Favoritos o Recientes: se vuelve allí (atrás en el historial si es la página anterior).
  const target = returnTo.value;
  if (target !== null) {
    returnTo.value = null;
    viewerDir = null;
    viewerName.value = null;
    if (previousPage() === target) router.back();
    else void navigateTo(target);
    return;
  }
  leaveViewer(name);
}

/** 20) Al cerrar el visor, el foco vuelve al archivo que se estaba viendo. */
function leaveViewer(name: string): void {
  viewerName.value = null;
  returnTo.value = null;
  selectOnly(name);
  void nextTick(() => listing.value?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(name)}"]`)?.focus({ preventScroll: false }));
}

const detailsSheet = ref(false);
const detailsClose = ref<HTMLButtonElement | null>(null);
const wide = ref(typeof window === 'undefined' || window.matchMedia('(min-width: 1101px)').matches);
let wideQuery: MediaQueryList | null = null;
const onWideChange = (): void => {
  wide.value = wideQuery?.matches ?? true;
};
onMounted(() => {
  wideQuery = window.matchMedia('(min-width: 1101px)');
  onWideChange();
  wideQuery.addEventListener('change', onWideChange);
});
onBeforeUnmount(() => wideQuery?.removeEventListener('change', onWideChange));
/** El panel de detalles ya se ve en el lateral: «Detalles» no aporta nada en el menú. */
const detailsVisible = computed(() => wide.value && detailsOpen.value);

function showDetails(entry: FsEntry): void {
  selectOnly(entry.name);
  detailsOpen.value = true;
  detailsSheet.value = window.matchMedia('(max-width: 1100px)').matches;
}

function closeSheet(): void {
  detailsSheet.value = false;
  const name = focused.value;
  if (name !== null) void nextTick(() => listing.value?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(name)}"]`)?.focus({ preventScroll: true }));
}
watch(detailsSheet, (open) => {
  if (open) void nextTick(() => detailsClose.value?.focus({ preventScroll: true }));
});

/**
 * La vista previa grande espera a que la selección se quede quieta: recorrer la lista con las
 * flechas no debe pedir a la Pi una miniatura de 640 px por cada archivo por el que se pasa.
 */
const previewFor = ref<string | null>(null);
let previewTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => single.value?.name ?? null, (name) => {
  if (previewTimer !== null) clearTimeout(previewTimer);
  previewTimer = name === null ? null : setTimeout(() => (previewFor.value = name), 180);
}, { immediate: true });
onBeforeUnmount(() => {
  if (previewTimer !== null) clearTimeout(previewTimer);
});

function openInNewTab(entry: FsEntry): void {
  const url = entry.type === 'dir' ? explorerLink([...segments.value, entry.name]) : inlineUrl(pathOf(entry.name));
  window.open(url, '_blank', 'noopener');
}

function download(list: FsEntry[]): void {
  if (list.length === 0) return;
  const first = list[0] as FsEntry;
  if (list.length === 1 && first.type === 'file') startDownload(downloadUrl(pathOf(first.name)), first.name);
  else startZipDownload(clientPath.value, list.map((entry) => entry.name), zipName(list.length === 1 ? first.name : 'files'));
}

function downloadFolder(): void {
  startZipDownload(clientPath.value, [], zipName(segments.value.length === 0 ? 'files' : folderName.value));
}

async function newFolder(): Promise<void> {
  if (!canWrite.value) return;
  let createdName = '';
  const name = await promptDialog({
    title: t('explorer.newFolder'),
    label: t('explorer.nameLabel'),
    value: t('explorer.newFolder'),
    confirm: t('explorer.createFolder'),
    submit: async (value) => {
      const created = await api<{ name: string }>('/fs/folders', { method: 'POST', body: { path: clientPath.value, name: value } });
      createdName = created.name;
    },
  });
  if (name !== null) await load({ select: [createdName] });
}

async function newTextFile(): Promise<void> {
  if (!canWrite.value) return;
  let createdName = '';
  const initial = t('explorer.newTextDocName');
  const name = await promptDialog({
    title: t('explorer.newTextDoc'),
    label: t('explorer.fileNameLabel'),
    value: initial,
    selectLength: baseNameLength(initial, false),
    confirm: t('explorer.create'),
    submit: async (value) => {
      const created = await api<{ name: string }>('/fs/files', { method: 'POST', body: { path: clientPath.value, name: value } });
      createdName = created.name;
    },
  });
  if (name !== null) await load({ select: [createdName] });
}

async function rename(entry: FsEntry): Promise<void> {
  if (!canWrite.value) return;
  let newName = '';
  const result = await promptDialog({
    title: entry.type === 'dir' ? t('explorer.renameFolder') : t('explorer.renameFile'),
    label: t('explorer.newNameLabel'),
    value: entry.name,
    selectLength: baseNameLength(entry.name, entry.type === 'dir'),
    confirm: t('explorer.rename'),
    submit: async (value) => {
      if (value === entry.name) return;
      const renamed = await api<{ name: string }>('/fs/rename', { method: 'POST', body: { path: pathOf(entry.name), name: value } });
      newName = renamed.name;
    },
  });
  if (result !== null && newName !== '') {
    void favorites.refresh();
    await load({ select: [newName] });
  }
}

function summarize(response: BatchResponse, verb: string): { ok: number; failed: Array<{ from: string; message: string }> } {
  const failed = response.results.filter((item) => !item.ok).map((item) => ({ from: item.from, message: item.ok ? '' : localizeServerError(item.code, item.message) }));
  const ok = response.results.length - failed.length;
  if (failed.length > 0) {
    const first = failed[0] as { from: string; message: string };
    toast(t('explorer.batchFailed', { ok, verb, failed: failed.length, name: first.from.split('/').pop() ?? '', message: first.message }), { tone: 'danger', timeoutMs: 9000 });
  }
  return { ok, failed };
}

/** Operación sobre muchos elementos: el servidor admite 1000 por petición; se parte y se suma. */
const BATCH = 500;
async function inBatches(paths: readonly string[], send: (chunk: string[]) => Promise<BatchResponse>): Promise<BatchResponse> {
  const results: BatchResponse['results'] = [];
  for (let at = 0; at < paths.length; at += BATCH) results.push(...(await send(paths.slice(at, at + BATCH))).results);
  return { results };
}
const sendToTrash = (list: readonly FsEntry[]): Promise<BatchResponse> =>
  inBatches(list.map((entry) => pathOf(entry.name)), (paths) => api<BatchResponse>('/fs/trash', { method: 'POST', body: { paths }, timeoutMs: 0 }));

async function trash(list: FsEntry[]): Promise<void> {
  if (!canWrite.value || list.length === 0) return;
  const busy = toast(t('explorer.trashing', { n: list.length, name: (list[0] as FsEntry).name }), { busy: true });
  try {
    const response = await sendToTrash(list);
    dismissToast(busy);
    const { ok } = summarize(response, t('explorer.verbMoved'));
    const ids = response.results.flatMap((item) => (item.ok && item.path.startsWith('trash:') ? [item.path.slice(6)] : []));
    if (ok > 0) {
      toast(t('explorer.trashed', { n: ok, name: response.results.find((item) => item.ok)?.name ?? '' }), {
        tone: 'ok',
        action: { label: t('explorer.undo'), run: () => void restore(ids) },
      });
    }
    // En el visor, al eliminar se pasa al archivo siguiente (como en una galería).
    if (viewerName.value !== null && list.some((entry) => entry.name === viewerName.value)) {
      const remaining = files.value.filter((file) => !list.some((entry) => entry.name === file.name));
      const at = Math.min(Math.max(0, viewerIndex.value), remaining.length - 1);
      viewerName.value = remaining[at]?.name ?? null;
    }
    if (ok > 0) void favorites.refresh();
    await load();
  } catch (error) {
    dismissToast(busy);
    toast(asApiError(error).message, { tone: 'danger' });
  }
}

/**
 * Eliminar definitivamente sin pasar por la papelera (Mayús+Supr). Solo el propietario y
 * siempre con confirmación: no se puede deshacer.
 */
async function deleteForever(list: FsEntry[]): Promise<void> {
  if (!canWrite.value || list.length === 0) return;
  if (!isOwner.value) {
    toast(t('explorer.ownerOnlyDelete'), { tone: 'info' });
    void trash(list);
    return;
  }
  const ok = await confirmDialog({
    title: t('explorer.deleteForeverTitle', { n: list.length, name: (list[0] as FsEntry).name }),
    message: t('explorer.deleteForeverMessage'),
    confirm: t('explorer.deleteForever'),
    danger: true,
  });
  if (!ok) return;
  const busy = toast(t('explorer.deleting'), { busy: true });
  try {
    const moved = await sendToTrash(list);
    const ids = moved.results.flatMap((item) => (item.ok && item.path.startsWith('trash:') ? [item.path.slice(6)] : []));
    summarize(moved, t('explorer.verbDeleted'));
    for (let at = 0; at < ids.length; at += BATCH) await api('/trash/delete', { method: 'POST', body: { ids: ids.slice(at, at + BATCH) }, timeoutMs: 0 });
    dismissToast(busy);
    if (ids.length > 0) toast(t('explorer.deletedForever', { n: ids.length }), { tone: 'ok' });
    void favorites.refresh();
    await load();
  } catch (error) {
    dismissToast(busy);
    toast(asApiError(error).message, { tone: 'danger' });
  }
}

async function restore(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const response = await inBatches(ids, (chunk) => api<BatchResponse>('/trash/restore', { method: 'POST', body: { ids: chunk }, timeoutMs: 0 }));
    const { ok } = summarize(response, t('explorer.verbRestored'));
    if (ok > 0) void favorites.refresh();
    const restored = response.results.flatMap((item) => (item.ok ? [item.path] : []));
    const here = restored.filter((p) => p.slice(0, p.lastIndexOf('/')) === (clientPath.value === '/' ? '' : clientPath.value));
    const elsewhere = restored.filter((p) => !here.includes(p));
    // Lo restaurado queda siempre a la vista: seleccionado aquí, o con acceso a su carpeta.
    if (here.length > 0) {
      filter.value = '';
      await load({ select: here.map((p) => p.slice(p.lastIndexOf('/') + 1)) });
      const first = here[0]?.slice(here[0].lastIndexOf('/') + 1);
      if (first !== undefined) void nextTick(() => listing.value?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(first)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    } else {
      await load({ keepSelection: true });
    }
    if (ok > 0 && elsewhere.length === 0) toast(t('explorer.restored', { n: ok }), { tone: 'ok' });
    if (elsewhere.length > 0) {
      const dir = (elsewhere[0] as string).slice(0, (elsewhere[0] as string).lastIndexOf('/'));
      toast(t('explorer.restoredElsewhere', { n: elsewhere.length, dir: dir === '' ? t('common.files') : (dir.split('/').pop() ?? '') }), {
        tone: 'ok',
        action: { label: t('explorer.openFolder'), run: () => void navigateTo(explorerLink(dir.split('/').filter(Boolean))) },
      });
    }
  } catch (error) {
    toast(asApiError(error).message, { tone: 'danger' });
  }
}

function setClipboard(mode: 'cut' | 'copy', list: FsEntry[]): void {
  if (list.length === 0) return;
  if (mode === 'copy' && list.some((entry) => !entry.portable)) {
    toast(t('explorer.notPortableCopy'), { tone: 'warn' });
    return;
  }
  clipboard.value = { mode, paths: list.map((entry) => pathOf(entry.name)), from: clientPath.value };
  toast(t('explorer.clipboardSet', { n: list.length, name: (list[0] as FsEntry).name, mode }));
}

async function transfer(mode: 'move' | 'copy', paths: string[], destination: string): Promise<boolean> {
  const busy = toast(mode === 'copy' ? t('explorer.copying', { n: paths.length }) : t('explorer.moving'), { busy: true });
  try {
    const response = await inBatches(paths, (chunk) => api<BatchResponse>(mode === 'copy' ? '/fs/copy' : '/fs/move', { method: 'POST', body: { paths: chunk, destination }, timeoutMs: 0 }));
    dismissToast(busy);
    const { ok } = summarize(response, mode === 'copy' ? t('explorer.verbCopied') : t('explorer.verbMoved'));
    if (ok > 0) {
      const names = response.results.flatMap((item) => (item.ok ? [item.name] : []));
      toast(t('explorer.transferDone', { n: ok, name: names[0] ?? '', mode, dest: destination === '/' ? t('common.files') : (destination.split('/').pop() ?? '') }), { tone: 'ok' });
    }
    if (mode === 'move' && ok > 0) void favorites.refresh();
    await load({ select: destination === clientPath.value ? response.results.flatMap((item) => (item.ok ? [item.name] : [])) : undefined });
    return ok > 0;
  } catch (error) {
    dismissToast(busy);
    toast(asApiError(error).message, { tone: 'danger' });
    return false;
  }
}

async function paste(destination = clientPath.value): Promise<void> {
  const clip = clipboard.value;
  if (clip === null || !canWrite.value) return;
  if (clip.mode === 'cut' && clip.from === destination) {
    toast(t('explorer.alreadyHereMove'), { tone: 'info' });
    return;
  }
  const done = await transfer(clip.mode === 'cut' ? 'move' : 'copy', clip.paths, destination);
  if (done && clip.mode === 'cut') clipboard.value = null;
}

async function moveOrCopyTo(mode: 'move' | 'copy', list: FsEntry[]): Promise<void> {
  if (list.length === 0) return;
  const destination = await pickFolder({
    title: t(mode === 'move' ? 'explorer.moveTitle' : 'explorer.copyTitle', { n: list.length, name: (list[0] as FsEntry).name }),
    confirm: mode === 'move' ? t('explorer.moveHere') : t('explorer.copyHere'),
    start: clientPath.value,
    forbidden: list.filter((entry) => entry.type === 'dir').map((entry) => pathOf(entry.name)),
  });
  if (destination === null) return;
  if (mode === 'move' && destination === clientPath.value) {
    toast(t('explorer.alreadyHere'), { tone: 'info' });
    return;
  }
  await transfer(mode, list.map((entry) => pathOf(entry.name)), destination);
}

async function duplicate(entry: FsEntry): Promise<void> {
  await transfer('copy', [pathOf(entry.name)], clientPath.value);
}

function setGrid(size: 'sm' | 'md' | 'lg'): void {
  view.value = 'grid';
  gridSize.value = size;
}

/**
 * Enlace que abre la carpeta (o la carpeta con el archivo en el visor) en cualquier dispositivo
 * de tu red con la aplicación: se puede pegar en otro navegador, un mensaje o un acceso directo.
 */
async function copyLink(entry: FsEntry | null): Promise<void> {
  let url = `${window.location.origin}${explorerLink(entry?.type === 'dir' ? [...segments.value, entry.name] : segments.value)}`;
  if (entry !== null && entry.type === 'file') url += `?ver=${encodeURIComponent(entry.name)}`;
  try {
    await navigator.clipboard.writeText(url);
    toast(t('explorer.linkCopied'), { tone: 'ok' });
  } catch {
    toast(t('explorer.linkCopyFailed'), { tone: 'danger' });
  }
}

// ── Subidas (archivos y carpetas) ───────────────────────────────────────────────────────────

/** Ejecuta `fn` sobre `items` con como mucho `limit` a la vez. */
async function eachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Sube archivos con su ruta relativa («Viaje/día 1/foto.jpg»), creando antes las carpetas
 * (también las vacías de `emptyDirs`). Las carpetas se crean por niveles y en paralelo, con el
 * progreso a la vista: con miles de carpetas no parece que «no hace nada».
 */
async function uploadTree(items: Array<{ file: File; rel: string }>, base: string, emptyDirs: readonly string[] = [], notice?: number): Promise<void> {
  if ((items.length === 0 && emptyDirs.length === 0) || !canWrite.value) {
    if (notice !== undefined) dismissToast(notice);
    return;
  }
  const dirs = new Set<string>();
  const addDir = (rel: string): void => {
    const parts = rel.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  };
  for (const item of items) addDir(item.rel.split('/').slice(0, -1).join('/'));
  for (const dir of emptyDirs) addDir(dir);
  const byDepth = new Map<number, string[]>();
  for (const dir of dirs) {
    const depth = dir.split('/').length;
    byDepth.set(depth, [...(byDepth.get(depth) ?? []), dir]);
  }
  // Aviso de progreso solo si hay carpetas que crear (el de la lectura, si viene, se reutiliza).
  let progress: number | null = notice ?? null;
  if (dirs.size > 0) {
    const message = t('explorer.preparingFolders', { done: 0, total: dirs.size });
    if (progress === null) progress = toast(message, { busy: true });
    else updateToast(progress, { message });
  }
  let created = 0;
  let failedDir: { dir: string; message: string } | null = null;
  for (const depth of [...byDepth.keys()].sort((x, y) => x - y)) {
    await eachLimit(byDepth.get(depth) ?? [], 6, async (dir) => {
      if (failedDir !== null) return;
      const parts = dir.split('/');
      const parent = parts.length === 1 ? base : pathOf(parts.slice(0, -1).join('/'), base);
      try {
        await api('/fs/folders', { method: 'POST', body: { path: parent, name: parts.at(-1) } });
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'CONFLICT')) failedDir = { dir, message: asApiError(error).message };
      }
      created += 1;
      if (progress !== null && (created % 10 === 0 || created === dirs.size)) updateToast(progress, { message: t('explorer.preparingFolders', { done: created, total: dirs.size }) });
    });
    if (failedDir !== null) break;
  }
  if (progress !== null) dismissToast(progress);
  if (failedDir !== null) {
    const { dir, message } = failedDir as { dir: string; message: string };
    toast(t('explorer.folderCreateFailed', { dir, message }), { tone: 'danger' });
    return;
  }
  const groups = new Map<string, File[]>();
  for (const item of items) {
    const parts = item.rel.split('/');
    const dest = parts.length === 1 ? base : pathOf(parts.slice(0, -1).join('/'), base);
    groups.set(dest, [...(groups.get(dest) ?? []), item.file]);
  }
  for (const [dest, group] of groups) enqueue(group, dest);
  if (dirs.size > 0 && base === clientPath.value) void load({ keepSelection: true });
  if (items.length > 0) {
    toast(t('explorer.uploading', { n: items.length, name: (items[0] as { file: File }).file.name }), {
      action: { label: t('explorer.viewProgress'), run: openPanel },
    });
  } else {
    toast(t('explorer.foldersCreated', { n: dirs.size }), { tone: 'ok' });
  }
}

function onPicked(event: Event): void {
  const input = event.target as HTMLInputElement;
  const picked = Array.from(input.files ?? []).map((file) => ({ file, rel: file.webkitRelativePath !== '' ? file.webkitRelativePath : file.name }));
  input.value = '';
  void uploadTree(picked, clientPath.value);
}

/**
 * Recorre lo soltado (archivos y carpetas, a cualquier profundidad) con varias lecturas a la vez.
 * Devuelve los archivos con su ruta relativa y las carpetas vacías. `onProgress` recibe cuántos
 * archivos lleva: el aviso se actualiza mientras se lee.
 */
async function scanDropped(
  roots: FileSystemEntry[],
  onProgress: (files: number) => void,
): Promise<{ files: Array<{ file: File; rel: string }>; emptyDirs: string[]; failed: number }> {
  const files: Array<{ file: File; rel: string }> = [];
  const emptyDirs: string[] = [];
  let failed = 0;
  const fileOf = (entry: FileSystemFileEntry): Promise<File> => new Promise((resolve, reject) => entry.file(resolve, reject));
  const childrenOf = async (entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> => {
    const reader = entry.createReader();
    const all: FileSystemEntry[] = [];
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) return all;
      all.push(...batch);
    }
  };
  const queue: Array<{ entry: FileSystemEntry; prefix: string }> = roots.map((entry) => ({ entry, prefix: '' }));
  let active = 0;
  await new Promise<void>((resolve) => {
    const pump = (): void => {
      if (queue.length === 0 && active === 0) return resolve();
      while (active < 8 && queue.length > 0) {
        const { entry, prefix } = queue.shift() as { entry: FileSystemEntry; prefix: string };
        active += 1;
        const work = async (): Promise<void> => {
          if (entry.isFile) {
            files.push({ file: await fileOf(entry as FileSystemFileEntry), rel: `${prefix}${entry.name}` });
            if (files.length % 25 === 0) onProgress(files.length);
          } else if (entry.isDirectory) {
            const children = await childrenOf(entry as FileSystemDirectoryEntry);
            if (children.length === 0) emptyDirs.push(`${prefix}${entry.name}`);
            for (const child of children) queue.push({ entry: child, prefix: `${prefix}${entry.name}/` });
          }
        };
        work()
          .catch(() => {
            failed += 1; // ilegible (permisos, enlace roto): se omite y se avisa al final
          })
          .finally(() => {
            active -= 1;
            pump();
          });
      }
    };
    pump();
  });
  onProgress(files.length);
  return { files, emptyDirs, failed };
}

// Arrastrar y soltar: archivos del ordenador (subir) o elementos de la nube (mover; Ctrl = copiar).
const INTERNAL = 'application/x-pcloud-paths';

function onDragEnter(event: DragEvent): void {
  if (!canWrite.value || !event.dataTransfer?.types.includes('Files')) return;
  dragDepth += 1;
  dragging.value = true;
}

function onDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragging.value = false;
}

const fromComputer = (event: DragEvent): boolean => event.dataTransfer !== null && event.dataTransfer.types.includes('Files') && !event.dataTransfer.types.includes(INTERNAL);

function onDrop(event: DragEvent): void {
  dragDepth = 0;
  dragging.value = false;
  if (fromComputer(event)) void uploadDropped(event.dataTransfer as DataTransfer, clientPath.value); // lo de la nube soltado fuera de una carpeta: nada
}

/** `base`: la carpeta donde se soltó, aunque se cambie de carpeta mientras se lee lo soltado. */
async function uploadDropped(dropped: DataTransfer, base: string): Promise<void> {
  if (!canWrite.value) {
    toast(noWrite(), { tone: 'warn' });
    return;
  }
  // Hay que sacar las entradas YA: tras el primer await el navegador vacía dataTransfer.
  const roots = Array.from(dropped.items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry?.() ?? null);
  const plain = Array.from(dropped.files);
  if (roots.length === 0 && plain.length === 0) return;
  if (roots.length === 0 || roots.some((entry) => entry === null)) {
    await uploadTree(plain.map((file) => ({ file, rel: file.name })), base);
    return;
  }
  // Aviso inmediato: leer carpetas grandes (p. ej. node_modules) lleva su tiempo.
  const notice = toast(t('explorer.readingDropped', { n: 0 }), { busy: true });
  const scanned = await scanDropped(roots as FileSystemEntry[], (n) => updateToast(notice, { message: t('explorer.readingDropped', { n }) }));
  if (scanned.failed > 0) toast(t('explorer.unreadableSkipped', { n: scanned.failed }), { tone: 'warn', timeoutMs: 8000 });
  await uploadTree(scanned.files, base, scanned.emptyDirs, notice);
}

function onItemDragStart(event: DragEvent, entry: FsEntry): void {
  longPress.cancel();
  if (!canWrite.value || event.dataTransfer === null) return;
  if (!selection.value.has(entry.name)) selectOnly(entry.name);
  const paths = selected.value.map((item) => pathOf(item.name));
  event.dataTransfer.setData(INTERNAL, JSON.stringify(paths));
  event.dataTransfer.effectAllowed = 'copyMove';
}

function canDropInto(event: DragEvent, targetPath: string): boolean {
  if (!canWrite.value || event.dataTransfer === null || !event.dataTransfer.types.includes(INTERNAL)) return false;
  const moving = selected.value.map((item) => pathOf(item.name));
  return !moving.some((path) => targetPath === path || targetPath.startsWith(`${path}/`));
}

function onFolderDragOver(event: DragEvent, targetPath: string): void {
  if (fromComputer(event) && canWrite.value) {
    // Archivos del ordenador sobre una carpeta: se suben dentro de ella.
    event.preventDefault();
    event.stopPropagation();
    (event.dataTransfer as DataTransfer).dropEffect = 'copy';
    dropTarget.value = targetPath;
    return;
  }
  if (!canDropInto(event, targetPath)) return;
  event.preventDefault();
  event.stopPropagation();
  (event.dataTransfer as DataTransfer).dropEffect = event.ctrlKey || event.altKey ? 'copy' : 'move';
  dropTarget.value = targetPath;
}

async function onFolderDrop(event: DragEvent, targetPath: string): Promise<void> {
  dropTarget.value = null;
  if (fromComputer(event)) {
    event.preventDefault();
    event.stopPropagation();
    dragDepth = 0;
    dragging.value = false;
    await uploadDropped(event.dataTransfer as DataTransfer, targetPath);
    return;
  }
  if (!canDropInto(event, targetPath)) return;
  event.preventDefault();
  event.stopPropagation();
  const paths = JSON.parse((event.dataTransfer as DataTransfer).getData(INTERNAL) || '[]') as string[];
  if (paths.length > 0) await transfer(event.ctrlKey || event.altKey ? 'copy' : 'move', paths, targetPath);
}

// ── Menús contextuales ──────────────────────────────────────────────────────────────────────

/** `alone`: menú solo de ese elemento, aunque haya otros seleccionados (pulsación larga en uno sin seleccionar). */
function itemMenu(entry: FsEntry, alone = false): MenuItem[] {
  const w = !canWrite.value;
  const list = alone ? [entry] : selected.value;
  const clip = clipboard.value;
  if (list.length > 1) {
    return [
      { label: t('explorer.downloadItemsZip', { n: list.length }), icon: 'archive', run: () => download(list) },
      favMenuItem(list),
      { label: t('explorer.cut'), icon: 'cut', shortcut: 'Ctrl+X', disabled: w, hint: noWrite(), separator: true, run: () => setClipboard('cut', list) },
      { label: t('explorer.copy'), icon: 'copy', shortcut: 'Ctrl+C', run: () => setClipboard('copy', list) },
      { label: t('explorer.moveTo'), icon: 'move', disabled: w, hint: noWrite(), run: () => void moveOrCopyTo('move', list) },
      { label: t('explorer.copyTo'), icon: 'copy', disabled: w, hint: noWrite(), run: () => void moveOrCopyTo('copy', list) },
      { label: t('explorer.selectAll'), icon: 'check-all', shortcut: 'Ctrl+A', separator: true, run: selectAll },
      { label: t('explorer.trashItems', { n: list.length }), icon: 'trash', shortcut: t('explorer.keyDelete'), danger: true, disabled: w, hint: noWrite(), separator: true, run: () => void trash(list) },
      ...(isOwner.value ? [{ label: t('explorer.deleteForever'), icon: 'trash-x' as const, shortcut: t('explorer.keyShiftDelete'), danger: true, disabled: w, hint: noWrite(), run: () => void deleteForever(list) }] : []),
    ];
  }
  const isDir = entry.type === 'dir';
  const kind = viewerKind(entry.name);
  return [
    ...(lastPointer !== 'mouse' && !selectMode.value ? [{ label: t('explorer.select'), icon: 'check' as const, run: () => startSelecting(entry.name) }] : []),
    { label: isDir ? t('explorer.open') : VIEWER_LABEL[kind], icon: isDir ? 'folder' : 'eye', shortcut: t('explorer.keyEnter'), run: () => openEntry(entry) },
    { label: t('explorer.openInNewTab'), icon: 'external', run: () => openInNewTab(entry) },
    { label: isDir ? t('explorer.downloadAsZip') : t('explorer.download'), icon: isDir ? 'archive' : 'download', run: () => download([entry]) },
    { label: t('explorer.cut'), icon: 'cut', shortcut: 'Ctrl+X', disabled: w, hint: noWrite(), separator: true, run: () => setClipboard('cut', [entry]) },
    { label: t('explorer.copy'), icon: 'copy', shortcut: 'Ctrl+C', disabled: !entry.portable, hint: t('explorer.renameFirst'), run: () => setClipboard('copy', [entry]) },
    ...(isDir && clip !== null
      ? [{ label: t('explorer.pasteInto', { n: clip.paths.length }), icon: 'paste' as const, disabled: w, hint: noWrite(), run: () => void paste(pathOf(entry.name)) }]
      : []),
    { label: t('explorer.moveTo'), icon: 'move', disabled: w, hint: noWrite(), run: () => void moveOrCopyTo('move', [entry]) },
    { label: t('explorer.copyTo'), icon: 'copy', disabled: w || !entry.portable, hint: w ? noWrite() : t('explorer.notPortable'), run: () => void moveOrCopyTo('copy', [entry]) },
    { label: t('explorer.duplicate'), icon: 'copy', disabled: w || !entry.portable, hint: w ? noWrite() : t('explorer.notPortable'), run: () => void duplicate(entry) },
    { label: t('explorer.rename'), icon: 'edit', shortcut: 'F2', disabled: w, hint: noWrite(), separator: true, run: () => void rename(entry) },
    { label: t('explorer.copyLink'), icon: 'link', run: () => void copyLink(entry) },
    favMenuItem([entry]),
    // Enlace para invitados sin cuenta (ADR-0018): solo el propietario.
    ...(isOwner.value ? [{ label: t('shares.menu'), icon: 'globe' as const, run: () => void shareDialog({ path: pathOf(entry.name), name: entry.name, kind: entry.type }) }] : []),
    // «Detalles» solo cuando el panel lateral no se ve (pantalla estrecha o panel cerrado).
    ...(!detailsVisible.value ? [{ label: t('explorer.details'), icon: 'info' as const, run: () => showDetails(entry) }] : []),
    { label: t('explorer.moveToTrash'), icon: 'trash', shortcut: t('explorer.keyDelete'), danger: true, disabled: w, hint: noWrite(), separator: true, run: () => void trash([entry]) },
    ...(isOwner.value ? [{ label: t('explorer.deleteForever'), icon: 'trash-x' as const, shortcut: t('explorer.keyShiftDelete'), danger: true, disabled: w, hint: noWrite(), run: () => void deleteForever([entry]) }] : []),
  ];
}

function backgroundMenu(): MenuItem[] {
  const w = !canWrite.value;
  const clip = clipboard.value;
  return [
    ...(lastPointer !== 'mouse' && !selectMode.value
      ? [{ label: t('explorer.select'), icon: 'check' as const, disabled: entries.value.length === 0, run: () => startSelecting() }]
      : []),
    { label: t('explorer.newFolder'), icon: 'folder-plus', disabled: w, hint: noWrite(), separator: lastPointer !== 'mouse' && !selectMode.value, run: () => void newFolder() },
    { label: t('explorer.newTextDoc'), icon: 'file-plus', disabled: w, hint: noWrite(), run: () => void newTextFile() },
    { label: t('explorer.uploadFilesMenu'), icon: 'upload', disabled: w, hint: noWrite(), separator: true, run: () => fileInput.value?.click() },
    { label: t('explorer.uploadFolderMenu'), icon: 'folder-upload', disabled: w, hint: noWrite(), run: () => folderInput.value?.click() },
    ...(clip !== null
      ? [{ label: t('explorer.pasteItems', { n: clip.paths.length }), icon: 'paste' as const, shortcut: 'Ctrl+V', disabled: w, hint: noWrite(), separator: true, run: () => void paste() }]
      : []),
    { label: t('explorer.selectAll'), icon: 'check-all', shortcut: 'Ctrl+A', separator: true, disabled: entries.value.length === 0, run: selectAll },
    { label: t('explorer.refresh'), icon: 'refresh', run: () => void load({ keepSelection: true }) },
    ...(segments.value.length > 0
      ? [{ label: folderIsFav.value ? t('favorites.removeFolder') : t('favorites.addFolder'), icon: (folderIsFav.value ? 'star-off' : 'star') as IconName, run: toggleFolderFav }]
      : []),
    { label: t('favorites.onlyFavorites'), icon: 'star' as const, checked: onlyFavorites.value, run: () => (onlyFavorites.value = !onlyFavorites.value) },
    { label: t('explorer.sortByName'), checked: sortKey.value === 'name', separator: true, run: () => setSort('name') },
    { label: t('explorer.sortByDate'), checked: sortKey.value === 'date', run: () => setSort('date') },
    { label: t('explorer.sortBySize'), checked: sortKey.value === 'size', run: () => setSort('size') },
    { label: t('explorer.sortByType'), checked: sortKey.value === 'type', run: () => setSort('type') },
    { label: t('explorer.viewList'), icon: 'list', checked: view.value === 'list', separator: true, run: () => (view.value = 'list') },
    ...(mobile.value
      ? [{ label: t('explorer.viewIcons'), icon: 'grid' as const, checked: view.value === 'grid', run: () => (view.value = 'grid') }]
      : [
          { label: t('explorer.iconsSmall'), icon: 'grid-sm' as const, checked: view.value === 'grid' && gridSize.value === 'sm', run: () => setGrid('sm') },
          { label: t('explorer.iconsMedium'), icon: 'grid' as const, checked: view.value === 'grid' && gridSize.value === 'md', run: () => setGrid('md') },
          { label: t('explorer.iconsLarge'), icon: 'grid-lg' as const, checked: view.value === 'grid' && gridSize.value === 'lg', run: () => setGrid('lg') },
        ]),
    { label: t('explorer.downloadThisFolder'), icon: 'archive', separator: true, disabled: entries.value.length === 0, run: downloadFolder },
    { label: t('explorer.copyFolderLink'), icon: 'link', run: () => void copyLink(null) },
  ];
}

function crumbMenu(path: string, link: string): MenuItem[] {
  const clip = clipboard.value;
  const fav = path !== '/' && favorites.isFavorite(path);
  return [
    { label: t('explorer.open'), icon: 'folder', run: () => void navigateTo(link) },
    { label: t('explorer.openInNewTab'), icon: 'external', run: () => window.open(link, '_blank', 'noopener') },
    ...(clip !== null ? [{ label: t('explorer.pasteHere', { n: clip.paths.length }), icon: 'paste' as const, disabled: !canWrite.value, hint: noWrite(), run: () => void paste(path) }] : []),
    { label: t('explorer.downloadAsZip'), icon: 'archive', run: () => startZipDownload(path, [], zipName(path.split('/').filter(Boolean).at(-1) ?? 'files')) },
    ...(path !== '/' ? [{ label: fav ? t('favorites.remove') : t('favorites.add'), icon: (fav ? 'star-off' : 'star') as IconName, run: () => void favorites.toggle([{ path, type: 'dir' }]) }] : []),
  ];
}

function onItemContext(event: MouseEvent | KeyboardEvent, entry: FsEntry): void {
  if (lastPointer !== 'mouse' && !selectMode.value) {
    focused.value = entry.name;
    openMenuFor(event, itemMenu(entry, true), entry.name);
    return;
  }
  if (!selection.value.has(entry.name)) selectOnly(entry.name);
  focused.value = entry.name;
  openMenuFor(event, itemMenu(entry), selection.value.size > 1 ? t('explorer.itemsSelected', { n: selection.value.size }) : entry.name);
}

function onBackgroundContext(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  // Campos de texto: menú nativo (copiar/pegar). Elementos, ruta y menús propios: lo gestionan ellos.
  if (target.closest('input, textarea, [contenteditable], [data-entry], [data-result], .crumbs, .ctx, .viewer, .details') !== null) return;
  if (!selectMode.value) clearSelection();
  openMenuFor(event, backgroundMenu(), folderName.value);
}

const longPress = useLongPress((point) => {
  const target = document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>('[data-entry]');
  const name = target?.dataset['entry'];
  const entry = name === undefined ? undefined : entries.value.find((item) => item.name === name);
  if (entry === undefined) {
    openMenuFor(point, backgroundMenu(), folderName.value);
    return;
  }
  // Mantener pulsado solo abre el menú: no selecciona el elemento (si ya había una selección
  // que lo incluye, el menú es el de toda la selección).
  const inSelection = selection.value.has(entry.name) && selection.value.size > 1;
  openMenuFor(point, inSelection ? itemMenu(entry) : itemMenu(entry, true), inSelection ? t('explorer.itemsSelected', { n: selection.value.size }) : entry.name);
});

function setSort(key: typeof sortKey.value): void {
  if (sortKey.value === key) sortDesc.value = !sortDesc.value;
  else {
    sortKey.value = key;
    sortDesc.value = key === 'date' || key === 'size';
  }
}

// ── Teclado ─────────────────────────────────────────────────────────────────────────────────

function columns(): number {
  if (view.value === 'list') return 1;
  const grid = listing.value?.querySelector('.grid');
  const tile = grid?.querySelector('li');
  if (grid === null || grid === undefined || tile === null || tile === undefined) return 1;
  return Math.max(1, Math.round(grid.clientWidth / (tile as HTMLElement).offsetWidth));
}

/** `free` (Ctrl): mueve el foco sin tocar la selección; Ctrl+Espacio marca o desmarca, como en Windows. */
function moveFocus(step: number, extend: boolean, free = false): void {
  const names = sorted.value.map((entry) => entry.name);
  if (names.length === 0) return;
  const at = focused.value === null ? -1 : names.indexOf(focused.value);
  const next = Math.min(names.length - 1, Math.max(0, at === -1 ? 0 : at + step));
  const name = names[next] as string;
  if (extend) selectRange(name);
  else if (free) focused.value = name;
  else selectOnly(name);
  void nextTick(() => listing.value?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(name)}"]`)?.focus({ preventScroll: false }));
}

function onKeydown(event: KeyboardEvent): void {
  if (viewerName.value !== null) return;
  if (searchActive.value) {
    const target = event.target instanceof Element ? event.target : document.body;
    if (event.key === '/' && target.closest('input, textarea, [contenteditable]') === null && document.querySelector('dialog[open], .ctx') === null) {
      event.preventDefault();
      filterInput.value?.focus();
    }
    return;
  }
  // 15) Nada de atajos con un diálogo o un menú abiertos, aunque el foco haya quedado en <body>.
  if (document.querySelector('dialog[open], .ctx') !== null) return;
  const target = event.target instanceof Element ? event.target : document.body;
  if (target.closest('input, textarea, select, dialog, [role="menu"]') !== null) return;
  // 2) Intro y Espacio pertenecen al botón o enlace con el foco (Descargar, Deshacer, ruta…).
  if ((event.key === 'Enter' || event.key === ' ') && target.closest('button, a, [role="button"]') !== null && target.closest('[data-entry]') === null) return;
  const ctrl = event.ctrlKey || event.metaKey;
  const list = selected.value;
  const key = event.key;
  if (key === '/' && !ctrl) {
    filterInput.value?.focus();
  } else if (ctrl && key.toLowerCase() === 'a') void selectAll();
  else if (ctrl && (key.toLowerCase() === 'c' || key.toLowerCase() === 'x') && (window.getSelection()?.toString() ?? '') !== '') return; // copiar texto seleccionado
  else if (ctrl && key.toLowerCase() === 'c') setClipboard('copy', list);
  else if (ctrl && key.toLowerCase() === 'x' && canWrite.value) setClipboard('cut', list);
  else if (ctrl && key.toLowerCase() === 'v') void paste();
  else if (key === 'Delete' && event.shiftKey && list.length > 0) void deleteForever(list);
  else if (key === 'Delete' && list.length > 0) void trash(list);
  else if (key === 'F2' && single.value !== null) void rename(single.value);
  else if (key === 'Enter' && single.value !== null) openEntry(single.value);
  else if (key === ' ' && typeahead === '' && focused.value !== null) {
    if (ctrl || selectMode.value || selection.value.has(focused.value)) toggle(focused.value);
    else selectOnly(focused.value);
  } else if (key === 'Escape' && detailsSheet.value) closeSheet();
  else if (key === 'Escape') stopSelecting();
  else if ((key === 'Backspace' || (event.altKey && key === 'ArrowUp')) && segments.value.length > 0) void navigateTo(explorerLink(segments.value.slice(0, -1)));
  else if (key === 'ArrowDown') moveFocus(columns(), event.shiftKey, ctrl);
  else if (key === 'ArrowUp') moveFocus(-columns(), event.shiftKey, ctrl);
  else if (key === 'ArrowRight' && view.value === 'grid') moveFocus(1, event.shiftKey, ctrl);
  else if (key === 'ArrowLeft' && view.value === 'grid') moveFocus(-1, event.shiftKey, ctrl);
  else if (key === 'Home') moveFocus(-1e6, event.shiftKey, ctrl);
  else if (key === 'End') moveFocus(1e6, event.shiftKey, ctrl);
  else if ((key === 'ContextMenu' || (event.shiftKey && key === 'F10')) && single.value !== null) onItemContext(event, single.value);
  else if (key.length === 1 && !ctrl && !event.altKey) {
    // Escribir para saltar a un nombre, como en el Explorador de Windows.
    typeahead += fold(key);
    if (typeaheadTimer !== null) clearTimeout(typeaheadTimer);
    typeaheadTimer = setTimeout(() => (typeahead = ''), 800);
    const match = sorted.value.find((entry) => fold(entry.name).startsWith(typeahead));
    if (match !== undefined) {
      selectOnly(match.name);
      void nextTick(() => listing.value?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(match.name)}"]`)?.focus());
    }
    return;
  } else return;
  event.preventDefault();
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

function onPointerDown(event: PointerEvent): void {
  lastPointer = event.pointerType;
}

// ── Subidas en curso dentro de la carpeta ───────────────────────────────────────────────────

/**
 * Subidas con destino en esta carpeta. Las terminadas siguen visibles hasta que el listado ya
 * muestra el archivo real (sin huecos ni saltos al pasar de «subiendo» a «guardado»).
 */
const MAX_GHOSTS = 50;
const allGhosts = computed(() => {
  const listed = new Set(entries.value.map((entry) => entry.name));
  return transfers.value.filter((item) => {
    if (item.dest !== clientPath.value || item.state === 'cancelled') return false;
    if (item.state === 'done') return !item.settled && !listed.has(item.finalName ?? item.name);
    return true;
  });
});
/** Al subir miles de archivos solo se pintan los primeros; el resto se cuenta (y está en «Subidas»). */
const ghosts = computed(() => allGhosts.value.slice(0, MAX_GHOSTS));
const hiddenGhosts = computed(() => allGhosts.value.length - ghosts.value.length);

/**
 * De qué depende lo que se ve de cada fila o tarjeta. Mover la selección en una carpeta con mil
 * elementos repinta solo los que cambian, no los mil. Lo que se añada a la plantilla y dependa de
 * algo más tiene que añadirse también aquí.
 */
function itemMemo(entry: FsEntry, extra: readonly unknown[]): unknown[] {
  return [
    entry,
    clientPath.value,
    locale.value,
    canWrite.value,
    touchSelecting.value,
    selection.value.has(entry.name),
    focused.value === entry.name || (focused.value === null && entry === sorted.value[0]),
    isCut(entry),
    isFav(entry),
    dropTarget.value === pathOf(entry.name),
    flashName.value === entry.name,
    ...extra,
  ];
}
const rowMemo = (entry: FsEntry): unknown[] => itemMemo(entry, entry.type === 'dir' ? [dirSizeLabel(entry).text] : [null]);
const tileMemo = (entry: FsEntry): unknown[] => itemMemo(entry, [showThumb(entry), directThumbs.value.has(thumbKey(entry)), shownSize.value]);

// En cuanto el archivo real aparece en la carpeta, su subida queda asentada para siempre: si
// luego se elimina o se mueve, no vuelve a mostrarse «Guardado en el disco».
watch(entries, (list) => {
  const listed = new Set(list.map((entry) => entry.name));
  for (const item of transfers.value) {
    if (item.state === 'done' && !item.settled && item.dest === clientPath.value && listed.has(item.finalName ?? item.name)) {
      item.settled = true;
    }
  }
});

const previews = new Map<number, string>();
function localPreview(item: Transfer): string | null {
  if (!item.file.type.startsWith('image/') || item.size > 15 * 1024 * 1024) return null;
  if (!previews.has(item.id) && previews.size >= 24) return null;
  let url = previews.get(item.id);
  if (url === undefined) {
    url = URL.createObjectURL(item.file);
    previews.set(item.id, url);
  }
  return url;
}
onBeforeUnmount(() => {
  for (const url of previews.values()) URL.revokeObjectURL(url);
});

function ghostPercent(item: Transfer): number {
  return item.size === 0 ? 1 : item.uploaded / item.size;
}

function ghostStatus(item: Transfer): { text: string; tone: 'accent' | 'warn' | 'danger' | 'muted' | 'ok' } {
  const pct = t('explorer.percent', { n: Math.floor(ghostPercent(item) * 100) });
  switch (item.state) {
    case 'uploading':
      return { text: [t('explorer.ghostUploading', { pct }), formatSpeed(item.speed), item.speed > 0 ? formatRemaining((item.size - item.uploaded) / item.speed) : ''].filter(Boolean).join(' · '), tone: 'accent' };
    case 'queued':
      return { text: item.uploaded > 0 ? t('explorer.ghostQueuedPct', { pct }) : t('explorer.ghostQueued'), tone: 'muted' };
    case 'waiting':
      return { text: t('explorer.ghostWaiting', { pct, reason: item.message || t('explorer.ghostAutoResume') }), tone: 'warn' };
    case 'paused':
      return { text: t('explorer.ghostPaused', { pct }), tone: 'muted' };
    case 'error':
      return { text: t('explorer.ghostError', { message: item.message }), tone: 'danger' };
    default:
      return { text: t('explorer.ghostSaved'), tone: 'ok' };
  }
}

function ghostMenu(item: Transfer): MenuItem[] {
  const active = item.state === 'uploading' || item.state === 'queued' || item.state === 'waiting';
  return [
    { label: t('explorer.pause'), icon: 'pause', disabled: !active, run: () => pause(item.id) },
    { label: item.state === 'error' ? t('common.retry') : t('explorer.resume'), icon: 'play', disabled: item.state !== 'paused' && item.state !== 'error' && item.state !== 'waiting', run: () => resume(item.id) },
    { label: t('explorer.viewAllTransfers'), icon: 'upload', separator: true, run: openPanel },
    { label: t('explorer.cancelUpload'), icon: 'close', danger: true, separator: true, disabled: item.state === 'done', run: () => void confirmCancel(item) },
  ];
}

</script>

<template>
  <div
    class="explorer"
    :style="{ '--toolbar-h': `${toolbarHeight}px` }"
    @dragenter.prevent="onDragEnter"
    @dragover.prevent
    @dragleave.prevent="onDragLeave"
    @drop.prevent="onDrop"
    @pointerdown.capture="onPointerDown"
    @contextmenu="onBackgroundContext"
  >
    <!-- Ruta y barra de herramientas: fijas bajo la cabecera del layout al hacer scroll. -->
    <div ref="toolbarEl" class="explorer-head">
      <nav :aria-label="t('explorer.breadcrumb')" class="crumbs muted">
        <NuxtLink
          v-if="segments.length > 0"
          :to="parentLink"
          class="up"
          :aria-label="t('explorer.backTo', { name: parentName })"
          :title="t('explorer.backTo', { name: parentName })"
          @contextmenu.prevent="openMenuFor($event, ancestorsMenu(), t('explorer.goTo'))"
        ><AppIcon name="chevron-left" :size="18" :stroke="2.2" /></NuxtLink>
        <ol>
          <li>
            <NuxtLink
              to="/archivos"
              class="crumb"
              :class="{ here: segments.length === 0, drop: dropTarget === '/' }"
              :aria-current="segments.length === 0 ? 'page' : undefined"
              @contextmenu.prevent="openMenuFor($event, crumbMenu('/', '/archivos'), t('common.files'))"
              @dragover="onFolderDragOver($event, '/')"
              @dragleave="dropTarget = null"
              @drop="onFolderDrop($event, '/')"
            ><AppIcon name="home" :size="15" />{{ t('common.files') }}</NuxtLink>
          </li>
          <template v-for="(crumb, index) in crumbs" :key="crumb.to">
            <li aria-hidden="true" class="sep"><AppIcon name="chevron" :size="14" :stroke="2" /></li>
            <li>
              <NuxtLink
                :to="crumb.to"
                class="crumb"
                :class="{ here: index === crumbs.length - 1, drop: dropTarget === crumb.path }"
                :aria-current="index === crumbs.length - 1 ? 'page' : undefined"
                @contextmenu.prevent="openMenuFor($event, crumbMenu(crumb.path, crumb.to), crumb.name)"
                @dragover="onFolderDragOver($event, crumb.path)"
                @dragleave="dropTarget = null"
                @drop="onFolderDrop($event, crumb.path)"
              >{{ crumb.name }}</NuxtLink>
            </li>
          </template>
        </ol>
      </nav>

      <div class="toolbar" :class="{ 'has-back': segments.length > 0 || selectMode }">
        <!-- Móvil, en modo selección: «Seleccionar todo» arriba a la izquierda y «Listo» a la derecha (como en iOS). -->
        <button v-if="selectMode" type="button" class="select-all-top" :disabled="sorted.length === 0" @click="allMarked ? clearSelection() : selectAll()">{{ allMarked ? t('explorer.deselectAll') : t('explorer.selectAll') }}</button>
        <!-- Móvil: «‹ Carpeta superior» en lugar de la ruta completa (como en las apps de archivos). -->
        <NuxtLink
          v-if="segments.length > 0 && !selectMode"
          :to="parentLink"
          class="back"
          :aria-label="t('explorer.backTo', { name: parentName })"
          @contextmenu.prevent="openMenuFor($event, ancestorsMenu(), t('explorer.goTo'))"
        ><AppIcon name="chevron-left" :size="18" :stroke="2.2" /><span>{{ parentName }}</span></NuxtLink>
        <div class="heading">
          <div class="title-line">
            <h1>{{ folderName }}</h1>
            <button
            v-if="segments.length > 0 && !missing"
            type="button"
            class="fav-folder"
            :class="{ on: folderIsFav }"
            :aria-pressed="folderIsFav"
            :aria-label="folderIsFav ? t('favorites.removeFolder') : t('favorites.addFolder')"
            :title="folderIsFav ? t('favorites.removeFolder') : t('favorites.addFolder')"
            @click="toggleFolderFav"
            ><AppIcon :name="folderIsFav ? 'star-filled' : 'star'" :size="19" /></button>
          </div>
          <span v-if="!loading && !failure && !unavailable && !searchActive" class="muted count">{{ countLabel }}</span>
        </div>
        <!-- Salto de fila: buscar, filtrar, ordenar y vistas van siempre en su propia fila. -->
        <span class="row-break" aria-hidden="true" />
        <label class="search" :class="{ active: filter !== '' }">
          <AppIcon name="search" :size="17" class="muted" />
          <span class="sr-only">{{ t('search.placeholder', { name: folderName }) }}</span>
          <input
            ref="filterInput"
            v-model="filter"
            type="search"
            :placeholder="t('search.placeholder', { name: folderName })"
            maxlength="200"
            @keydown.down.prevent="searchRef?.focusFirst()"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            enterkeyhint="search"
            @keydown.escape.stop="filter = ''; ($event.target as HTMLInputElement).blur()"
          >
          <button v-if="filter !== ''" type="button" class="clear" :aria-label="t('explorer.clearFilter')" @click="filter = ''"><AppIcon name="close" :size="14" /></button>
        </label>
        <button
          type="button"
          class="btn btn-icon fav-filter hide-sm"
          :class="{ on: onlyFavorites }"
          :aria-pressed="onlyFavorites"
          :aria-label="t('favorites.onlyFavorites')"
          :title="onlyFavorites ? t('favorites.showAllItems') : t('favorites.onlyFavoritesHint')"
          @click="onlyFavorites = !onlyFavorites"
        ><AppIcon :name="onlyFavorites ? 'star-filled' : 'star'" /><span v-if="favoritesHere > 0" class="fav-count">{{ favoritesHere }}</span></button>
        <button type="button" class="btn hide-sm" :disabled="!canWrite" :title="canWrite ? t('explorer.newFolder') : noWrite()" @click="newFolder">
          <AppIcon name="folder-plus" />{{ t('explorer.newFolder') }}
        </button>
        <button v-if="clipboard" type="button" class="btn" :disabled="!canWrite" :title="canWrite ? t('explorer.pasteShortcut') : noWrite()" @click="paste()">
          <AppIcon name="paste" />{{ t('explorer.pasteCount', { n: clipboard.paths.length }) }}
        </button>
        <div class="sorter hide-sm">
          <label for="orden" class="sr-only">{{ t('explorer.sortBy') }}</label>
          <select id="orden" v-model="sortKey" class="sort-key">
            <option value="name">{{ t('explorer.colName') }}</option>
            <option value="date">{{ t('explorer.colDate') }}</option>
            <option value="size">{{ t('explorer.colSize') }}</option>
            <option value="type">{{ t('explorer.colType') }}</option>
          </select>
          <button type="button" class="sort-dir" :aria-label="sortDesc ? t('explorer.sortDescending') : t('explorer.sortAscending')" :title="sortDesc ? t('explorer.descending') : t('explorer.ascending')" @click="sortDesc = !sortDesc">
            <AppIcon :name="sortDesc ? 'sort-desc' : 'sort-asc'" :size="18" />
          </button>
        </div>
        <div class="views">
          <button type="button" :aria-pressed="view === 'list'" :aria-label="t('explorer.viewList')" :title="t('explorer.viewList')" :class="{ on: view === 'list' }" @click="view = 'list'"><AppIcon name="list" /></button>
          <button v-if="mobile" type="button" :aria-pressed="view === 'grid'" :aria-label="t('explorer.viewIcons')" :title="t('explorer.viewIcons')" :class="{ on: view === 'grid' }" @click="view = 'grid'"><AppIcon name="grid" /></button>
          <template v-else>
            <button type="button" :aria-pressed="view === 'grid' && gridSize === 'sm'" :aria-label="t('explorer.iconsSmall')" :title="t('explorer.iconsSmall')" :class="{ on: view === 'grid' && gridSize === 'sm' }" @click="setGrid('sm')"><AppIcon name="grid-sm" /></button>
            <button type="button" :aria-pressed="view === 'grid' && gridSize === 'md'" :aria-label="t('explorer.iconsMedium')" :title="t('explorer.iconsMedium')" :class="{ on: view === 'grid' && gridSize === 'md' }" @click="setGrid('md')"><AppIcon name="grid" /></button>
            <button type="button" :aria-pressed="view === 'grid' && gridSize === 'lg'" :aria-label="t('explorer.iconsLarge')" :title="t('explorer.iconsLarge')" :class="{ on: view === 'grid' && gridSize === 'lg' }" @click="setGrid('lg')"><AppIcon name="grid-lg" /></button>
          </template>
        </div>
        <button v-if="!detailsOpen" type="button" class="btn btn-icon details-toggle" :aria-label="t('explorer.showDetails')" :title="t('explorer.showDetailsPanel')" @click="detailsOpen = true"><AppIcon name="info" /></button>
        <button v-if="selectMode" type="button" class="btn btn-primary done" @click="stopSelecting">{{ t('explorer.done') }}</button>
        <button v-else type="button" class="btn btn-icon more-btn" :aria-label="t('explorer.moreActions')" :title="t('explorer.moreActions')" @click="openMenuFor($event, backgroundMenu(), folderName)"><AppIcon name="more" /></button>
        <button type="button" class="btn btn-primary upload-btn" :class="{ 'fab-hidden': selection.size > 0 || selectMode }" :disabled="!canWrite" :title="canWrite ? t('explorer.uploadFiles') : noWrite()" :aria-label="t('explorer.uploadFiles')" @click="fileInput?.click()">
          <AppIcon name="upload" :size="26" :stroke="2" /><span>{{ t('explorer.upload') }}</span>
        </button>
        <input ref="fileInput" type="file" multiple class="sr-only" tabindex="-1" aria-hidden="true" @change="onPicked">
        <input ref="folderInput" type="file" webkitdirectory multiple class="sr-only" tabindex="-1" aria-hidden="true" @change="onPicked">
      </div>
    </div>

    <div v-if="(selection.size > 0 || selectMode) && !unavailable" class="selbar" :class="{ 'select-mode': selectMode }" role="toolbar" :aria-label="t('explorer.selectionActions')">
      <button type="button" class="btn btn-icon" :class="{ 'hide-sm': selectMode }" :aria-label="selectMode ? t('explorer.done') : t('explorer.clearSelection')" @click="stopSelecting"><AppIcon name="close" /></button>
      <strong>{{ selection.size > 0 ? t('explorer.selectedCount', { n: selection.size }) : t('explorer.selectItems') }}</strong>
      <span v-if="selectionSize !== null" class="muted hide-xs" :title="selectionSize.partial ? t('explorer.sizePartialHint') : undefined">{{ selectionSize.text }}</span>
      <span class="grow" />
      <button
        v-if="selectMode"
        type="button"
        class="btn btn-icon hide-sm"
        :class="{ 'fav-on': allMarked }"
        :aria-label="allMarked ? t('explorer.deselectAll') : t('explorer.selectAll')"
        :title="allMarked ? t('explorer.deselectAll') : t('explorer.selectAll')"
        :aria-pressed="allMarked"
        :disabled="sorted.length === 0"
        @click="allMarked ? clearSelection() : selectAll()"
      ><AppIcon name="check-all" /></button>
      <button type="button" class="btn btn-icon" :aria-label="t('explorer.download')" :title="t('explorer.download')" :disabled="selection.size === 0" @click="download(selected)"><AppIcon name="download" /></button>
      <button type="button" class="btn btn-icon" :class="{ 'fav-on': selection.size > 0 && allFav(selected) }" :aria-pressed="selection.size > 0 && allFav(selected)" :aria-label="favMenuItem(selected).label" :title="favMenuItem(selected).label" :disabled="selection.size === 0" @click="toggleFav(selected)"><AppIcon :name="selection.size > 0 && allFav(selected) ? 'star-filled' : 'star'" /></button>
      <button type="button" class="btn btn-icon" :aria-label="t('explorer.moveTo')" :title="t('explorer.moveTo')" :disabled="!canWrite || selection.size === 0" @click="moveOrCopyTo('move', selected)"><AppIcon name="move" /></button>
      <button v-if="single" type="button" class="btn btn-icon hide-xs" :aria-label="t('explorer.rename')" :title="t('explorer.renameF2')" :disabled="!canWrite" @click="rename(single)"><AppIcon name="edit" /></button>
      <button type="button" class="btn btn-icon danger" :aria-label="t('explorer.moveToTrash')" :title="t('explorer.moveToTrashKey')" :disabled="!canWrite || selection.size === 0" @click="trash(selected)"><AppIcon name="trash" /></button>
      <button type="button" class="btn btn-icon" :aria-label="t('explorer.moreActions')" :disabled="selection.size === 0" @click="openMenuFor($event, itemMenu(selected[0] as FsEntry), t('explorer.selectedTitle', { n: selection.size }))"><AppIcon name="more" /></button>
    </div>

    <p v-if="storage.state.value === 'READ_ONLY'" class="notice notice-warn">
      <AppIcon name="alert" /><span>{{ storage.status.value?.repair?.phase === 'failed' ? t('explorer.readOnlyFailed') : t('explorer.readOnly') }}</span>
    </p>

    <DiskUnavailable v-if="unavailable && storage.state.value !== 'READ_ONLY'" />

    <section v-else-if="missing" class="card empty">
      <AppIcon name="folder" :size="40" :stroke="1.5" class="muted" />
      <h2>{{ t('explorer.missingTitle') }}</h2>
      <p class="muted">{{ t('explorer.missingHint') }}</p>
      <NuxtLink to="/archivos" class="btn">{{ t('explorer.backToFiles') }}</NuxtLink>
    </section>

    <section v-else-if="failure" class="card empty">
      <AppIcon name="alert" :size="40" :stroke="1.5" class="muted" />
      <h2>{{ t('explorer.loadFailed') }}</h2>
      <p class="muted">{{ failure.message }}</p>
      <button type="button" class="btn" @click="load()"><AppIcon name="refresh" />{{ t('common.retry') }}</button>
    </section>

    <div v-else class="columns">
      <SearchResults
        v-if="searchActive"
        ref="searchRef"
        :dir="clientPath"
        :dir-name="folderName"
        :query="filter"
        :only-favorites="onlyFavorites"
        :sort-key="sortKey"
        :sort-desc="sortDesc"
      />
      <section
        v-else
        ref="listing"
        :aria-label="t('explorer.listing')"
        class="listing"
        :class="{ dragging, stale: pending }"
        :aria-busy="loading || pending"
        @click="onBackgroundClick"
        @touchstart.passive="longPress.onTouchstart"
        @touchmove.passive="longPress.onTouchmove"
        @touchend="longPress.onTouchend"
        @touchcancel="longPress.onTouchcancel"
      >
        <ul v-if="loading" class="skeleton" aria-hidden="true">
          <li v-for="n in 6" :key="n" />
        </ul>

        <div v-else-if="entries.length === 0 && ghosts.length === 0" class="card empty">
          <AppIcon name="folder" :size="44" :stroke="1.4" class="ico-folder" />
          <h2>{{ t('explorer.emptyTitle') }}</h2>
          <p class="muted">{{ t('explorer.emptyHint') }}</p>
          <div v-if="canWrite" class="empty-actions">
            <button type="button" class="btn" @click="newFolder"><AppIcon name="folder-plus" />{{ t('explorer.newFolder') }}</button>
            <button type="button" class="btn" @click="folderInput?.click()"><AppIcon name="folder-upload" />{{ t('explorer.uploadFolder') }}</button>
            <button v-if="clipboard" type="button" class="btn" @click="paste()"><AppIcon name="paste" />{{ t('explorer.paste') }}</button>
          </div>
        </div>

        <div v-else-if="sorted.length === 0 && onlyFavorites && filter === '' && ghosts.length === 0" class="card empty">
          <AppIcon name="star" :size="40" :stroke="1.4" class="muted" />
          <h2>{{ t('favorites.noneHere') }}</h2>
          <p class="muted">{{ t('favorites.noneHereHint') }}</p>
          <div class="empty-actions">
            <button type="button" class="btn" @click="onlyFavorites = false">{{ t('favorites.showAllItems') }}</button>
            <NuxtLink to="/favoritos" class="btn"><AppIcon name="star" />{{ t('favorites.seeAll') }}</NuxtLink>
          </div>
        </div>

        <div v-else-if="sorted.length === 0 && (filter !== '' || onlyFavorites) && ghosts.length === 0" class="card empty">
          <AppIcon name="search" :size="40" :stroke="1.4" class="muted" />
          <h2>{{ t('explorer.noMatch', { filter }) }}</h2>
          <p class="muted">{{ t('explorer.noMatchHint') }}</p>
          <button type="button" class="btn" @click="filter = ''; onlyFavorites = false">{{ t('explorer.clearFilter') }}</button>
        </div>

        <template v-else>
          <div v-if="view === 'list'" class="table" role="grid" aria-multiselectable="true" :aria-rowcount="total + 1">
            <div class="row head muted" role="row">
              <button type="button" class="hcell" role="columnheader" :aria-sort="sortKey === 'name' ? (sortDesc ? 'descending' : 'ascending') : 'none'" @click="setSort('name')">{{ t('explorer.colName') }}<AppIcon v-if="sortKey === 'name'" :name="sortDesc ? 'chevron-down' : 'chevron-up'" :size="13" /></button>
              <button type="button" class="hcell" role="columnheader" :aria-sort="sortKey === 'size' ? (sortDesc ? 'descending' : 'ascending') : 'none'" @click="setSort('size')">{{ t('explorer.colSize') }}<AppIcon v-if="sortKey === 'size'" :name="sortDesc ? 'chevron-down' : 'chevron-up'" :size="13" /></button>
              <button type="button" class="hcell col-date" role="columnheader" :aria-sort="sortKey === 'date' ? (sortDesc ? 'descending' : 'ascending') : 'none'" @click="setSort('date')">{{ t('explorer.colModified') }}<AppIcon v-if="sortKey === 'date'" :name="sortDesc ? 'chevron-down' : 'chevron-up'" :size="13" /></button>
            </div>
            <ul role="rowgroup">
              <li
                v-for="item in ghosts"
                :key="`up-${item.id}`"
                class="row ghost"
                :class="`g-${item.state}`"
                style="order: 1"
                role="row"
                :aria-label="`${item.name}: ${ghostStatus(item).text}`"
                @contextmenu.prevent.stop="openMenuFor($event, ghostMenu(item), item.name)"
                @click.stop="openMenuFor($event, ghostMenu(item), item.name)"
              >
                <span class="name" role="gridcell">
                  <span class="ghost-ico">
                    <AppIcon :name="fileKind(item.name, 'file').icon" :size="18" class="ico-doc" />
                    <ProgressRing class="ghost-ring" :value="item.state === 'queued' && item.uploaded === 0 ? null : ghostPercent(item)" :size="34" :stroke="3" :tone="ghostStatus(item).tone" />
                  </span>
                  <span class="label">
                    <span class="text">{{ item.finalName ?? item.name }}</span>
                    <span class="gstatus" :class="`t-${ghostStatus(item).tone}`">{{ ghostStatus(item).text }}</span>
                  </span>
                </span>
                <span class="muted cell" role="gridcell">{{ formatBytes(item.size) }}</span>
                <span class="col-date cell" role="gridcell"><span class="gbar"><span :style="{ width: `${Math.floor(ghostPercent(item) * 100)}%` }" /></span></span>
                <button type="button" class="dots" :aria-label="t('explorer.ghostActions', { name: item.name })" @click.stop="openMenuFor($event, ghostMenu(item), item.name)"><AppIcon name="more" /></button>
              </li>
              <li v-if="hiddenGhosts > 0" class="row more-ghosts muted" style="order: 1" role="row">
                <span role="gridcell">{{ t('transfers.moreItems', { n: hiddenGhosts }) }}</span>
              </li>
              <li
                v-for="entry in sorted"
                :key="entry.name"
                v-memo="rowMemo(entry)"
                class="row item"
                role="row"
                :style="{ order: entry.type === 'dir' ? 0 : 2 }"
                :tabindex="focused === entry.name || (focused === null && entry === sorted[0]) ? 0 : -1"
                :data-entry="entry.name"
                :aria-selected="selection.has(entry.name)"
                :class="{ selected: selection.has(entry.name), cut: isCut(entry), drop: dropTarget === pathOf(entry.name), flash: flashName === entry.name }"
                :draggable="canWrite"
                @click.stop="onItemClick($event, entry)"
                @dblclick="lastPointer !== 'touch' && openEntry(entry)"
                @contextmenu.stop="onItemContext($event, entry)"
                @dragstart="onItemDragStart($event, entry)"
                @dragover="entry.type === 'dir' && onFolderDragOver($event, pathOf(entry.name))"
                @dragleave="dropTarget = null"
                @drop="entry.type === 'dir' && onFolderDrop($event, pathOf(entry.name))"
              >
                <span class="name" role="gridcell">
                  <span v-if="touchSelecting" class="check" :class="{ on: selection.has(entry.name) }" aria-hidden="true"><AppIcon v-if="selection.has(entry.name)" name="check" :size="16" /></span>
                  <DbsFolderIcon v-if="isBackupStudioFolder(entry)" :size="22" />
                  <AppIcon v-else :name="fileKind(entry.name, entry.type).icon" :size="22" :class="iconClass(entry)" />
                  <span class="label">
                    <span class="text">{{ entry.name }}<AppIcon v-if="isFav(entry)" name="star-filled" :size="13" class="fav-badge" /></span>
                    <span v-if="isFav(entry)" class="sr-only">{{ t('favorites.badge') }}</span>
                    <span v-if="!entry.portable" class="issue"><AppIcon name="alert" :size="13" :stroke="2" />{{ serverText(entry.issue ?? '') }}</span>
                  </span>
                </span>
                <span v-if="entry.type === 'dir'" class="muted cell" role="gridcell" :title="dirSizeLabel(entry).partial ? t('explorer.sizePartialHint') : undefined">{{ dirSizeLabel(entry).text }}</span>
                <span v-else class="muted cell" role="gridcell">{{ formatBytes(entry.size) }}</span>
                <span class="muted cell col-date" role="gridcell">{{ formatDate(entry.mtime) }}</span>
                <button type="button" class="dots" :aria-label="t('explorer.itemActions', { name: entry.name })" tabindex="-1" @click.stop="onItemContext($event, entry)"><AppIcon name="more" /></button>
              </li>
            </ul>
          </div>

          <ul v-else class="grid" :class="`size-${shownSize}`" role="listbox" aria-multiselectable="true" :aria-label="t('explorer.gridItems')">
            <li
              v-for="item in ghosts"
              :key="`up-${item.id}`"
              class="tile ghost"
              :class="`g-${item.state}`"
              style="order: 1"
              role="option"
              aria-selected="false"
              aria-disabled="true"
              :aria-label="`${item.name}: ${ghostStatus(item).text}`"
              @contextmenu.prevent.stop="openMenuFor($event, ghostMenu(item), item.name)"
              @click.stop="openMenuFor($event, ghostMenu(item), item.name)"
            >
              <span class="thumb">
                <img v-if="localPreview(item)" :src="localPreview(item) ?? ''" alt="" loading="lazy" decoding="async" draggable="false">
                <AppIcon v-else :name="fileKind(item.name, 'file').icon" :size="44" :stroke="1.4" class="ico-doc" />
                <span class="ghost-veil">
                  <ProgressRing :value="item.state === 'queued' && item.uploaded === 0 ? null : ghostPercent(item)" :size="54" :stroke="4" :tone="ghostStatus(item).tone" />
                  <span class="ghost-pct">{{ item.state === 'done' ? '✓' : `${Math.floor(ghostPercent(item) * 100)}%` }}</span>
                </span>
              </span>
              <span class="tile-name">{{ item.finalName ?? item.name }}</span>
              <span class="tile-meta gstatus" :class="`t-${ghostStatus(item).tone}`">{{ ghostStatus(item).text }}</span>
            </li>
            <li v-if="hiddenGhosts > 0" class="tile more-ghosts muted" style="order: 1" role="presentation">{{ t('transfers.moreItems', { n: hiddenGhosts }) }}</li>
            <li
              v-for="entry in sorted"
              :key="entry.name"
              v-memo="tileMemo(entry)"
              class="tile"
              role="option"
              :style="{ order: entry.type === 'dir' ? 0 : 2 }"
              :tabindex="focused === entry.name || (focused === null && entry === sorted[0]) ? 0 : -1"
              :data-entry="entry.name"
              :aria-selected="selection.has(entry.name)"
              :class="{ selected: selection.has(entry.name), cut: isCut(entry), drop: dropTarget === pathOf(entry.name), flash: flashName === entry.name }"
              :draggable="canWrite"
              :title="entry.name"
              @click.stop="onItemClick($event, entry)"
              @dblclick="lastPointer !== 'touch' && openEntry(entry)"
              @contextmenu.stop="onItemContext($event, entry)"
              @dragstart="onItemDragStart($event, entry)"
              @dragover="entry.type === 'dir' && onFolderDragOver($event, pathOf(entry.name))"
              @dragleave="dropTarget = null"
              @drop="entry.type === 'dir' && onFolderDrop($event, pathOf(entry.name))"
            >
              <span class="thumb">
                <img
                  v-if="showThumb(entry)"
                  :src="thumbSrc(entry, THUMB_PX[shownSize])"
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable="false"
                  @error="markBroken(entry.name)"
                >
                <DbsFolderIcon v-else-if="isBackupStudioFolder(entry)" :size="48" />
                <AppIcon v-else :name="fileKind(entry.name, entry.type).icon" :size="44" :stroke="1.4" :class="iconClass(entry)" />
                <span v-if="viewerKind(entry.name) === 'video' && showThumb(entry)" class="badge-play" aria-hidden="true"><AppIcon name="play" :size="14" /></span>
                <span v-if="touchSelecting" class="check corner" :class="{ on: selection.has(entry.name) }" aria-hidden="true"><AppIcon v-if="selection.has(entry.name)" name="check" :size="16" /></span>
                <span v-if="isFav(entry) && !touchSelecting" class="fav-corner"><AppIcon name="star-filled" :size="13" /><span class="sr-only">{{ t('favorites.badge') }}</span></span>
              </span>
              <span class="tile-name">{{ entry.name }}</span>
              <span class="muted tile-meta">{{ entry.type === 'dir' ? t('common.folder') : formatBytes(entry.size) }}</span>
            </li>
          </ul>

          <div v-if="nextCursor !== null" ref="moreEl" class="more">
            <span class="muted">{{ t('explorer.showing', { n: entries.length, total }) }}</span>
            <button type="button" class="btn" :disabled="loadingMore" @click.stop="loadMore">{{ loadingMore ? t('common.loading') : t('explorer.loadMore') }}</button>
          </div>

          <div v-if="canWrite" class="dropzone muted" :class="{ dragging }">
            <AppIcon name="upload" :size="20" />
            <span>{{ t('explorer.dropzone') }} <strong>{{ folderName }}</strong></span>
          </div>
        </template>
      </section>

      <div v-if="detailsSheet" class="sheet-backdrop" aria-hidden="true" @click="closeSheet" />
      <aside
        v-if="!loading && entries.length > 0 && !searchActive && (detailsVisible || detailsSheet)"
        :aria-label="t('explorer.itemDetails')"
        :role="detailsSheet ? 'dialog' : undefined"
        :aria-modal="detailsSheet ? 'true' : undefined"
        class="card details"
        :class="{ sheet: detailsSheet }"
      >
        <button ref="detailsClose" type="button" class="d-close" :aria-label="t('explorer.closeDetails')" :title="t('explorer.closeDetails')" @click="detailsSheet ? closeSheet() : (detailsOpen = false)"><AppIcon name="close" :size="16" /></button>
        <template v-if="single">
          <div class="preview">
            <img v-if="showThumb(single) && previewFor === single.name" :src="thumbSrc(single, 640)" alt="" @error="markBroken(single.name)">
            <DbsFolderIcon v-else-if="isBackupStudioFolder(single)" :size="56" />
            <AppIcon v-else :name="fileKind(single.name, single.type).icon" :size="48" :stroke="1.4" :class="iconClass(single)" />
          </div>
          <div>
            <h2 class="d-name selectable">{{ single.name }}<AppIcon v-if="isFav(single)" name="star-filled" :size="15" class="fav-badge" /></h2>
            <p class="muted">{{ fileKind(single.name, single.type).label }}</p>
          </div>
          <p v-if="!single.portable" class="notice notice-warn">{{ t('explorer.notPortableNotice', { issue: serverText(single.issue ?? '') }) }}</p>
          <dl class="kv">
            <dt>{{ t('explorer.colSize') }}</dt>
            <dd v-if="single.type === 'file'">{{ formatBytes(single.size) }}</dd>
            <dd v-else-if="selectionSize !== null" :title="selectionSize.partial ? t('explorer.sizePartialHint') : undefined">
              {{ selectionSize.text }}<span class="muted d-sub">{{ selectionContents }}</span>
            </dd>
            <dd v-else class="muted">{{ measureFailed ? t('explorer.sizeUnknown') : measuring ? t('explorer.sizeCalculating') : '—' }}</dd>
            <dt>{{ t('explorer.colModified') }}</dt>
            <dd>{{ formatDate(single.mtime) }}</dd>
            <dt>{{ t('explorer.location') }}</dt>
            <dd class="mono selectable">{{ pathOf(single.name) }}</dd>
          </dl>
          <div class="d-actions">
            <button type="button" class="btn btn-primary" @click="openEntry(single)"><AppIcon :name="single.type === 'dir' ? 'folder' : 'eye'" :size="16" />{{ t('explorer.open') }}</button>
            <button type="button" class="btn" @click="download([single])"><AppIcon :name="single.type === 'dir' ? 'archive' : 'download'" :size="16" />{{ single.type === 'dir' ? 'ZIP' : t('explorer.download') }}</button>
            <button type="button" class="btn btn-icon" :class="{ 'fav-on': isFav(single) }" :aria-pressed="isFav(single)" :aria-label="favMenuItem([single]).label" :title="favMenuItem([single]).label" @click="toggleFav([single])"><AppIcon :name="isFav(single) ? 'star-filled' : 'star'" /></button>
            <button type="button" class="btn btn-icon" :aria-label="t('explorer.moreActions')" @click="onItemContext($event, single)"><AppIcon name="more" /></button>
          </div>
        </template>
        <template v-else-if="selected.length > 1">
          <div class="preview"><AppIcon name="copy" :size="44" :stroke="1.4" class="muted" /></div>
          <h2 class="d-name">{{ t('explorer.items', { n: selected.length }) }}</h2>
          <p v-if="sizeKey === ''" class="muted">{{ t('explorer.selectionBytes', { size: formatBytes(selectedBytes), dirs: 0 }) }}</p>
          <p v-else-if="selectionSize !== null" class="muted" :title="selectionSize.partial ? t('explorer.sizePartialHint') : undefined">{{ t('explorer.selectionTotal', { size: selectionSize.text }) }} · {{ selectionContents }}</p>
          <p v-else class="muted">{{ measureFailed ? t('explorer.sizeUnknown') : t('explorer.sizeCalculating') }}</p>
          <div class="d-actions stack">
            <button type="button" class="btn" @click="download(selected)"><AppIcon name="archive" />{{ t('explorer.downloadZip') }}</button>
            <button type="button" class="btn" :class="{ 'fav-on': allFav(selected) }" @click="toggleFav(selected)"><AppIcon :name="allFav(selected) ? 'star-filled' : 'star'" />{{ allFav(selected) ? t('favorites.remove') : t('favorites.add') }}</button>
            <button type="button" class="btn btn-danger" :disabled="!canWrite" @click="trash(selected)"><AppIcon name="trash" />{{ t('explorer.trash') }}</button>
          </div>
        </template>
        <p v-else class="muted">{{ t('explorer.detailsEmpty') }}</p>
      </aside>
    </div>

    <FileViewer
      v-if="viewerName !== null && viewerIndex >= 0"
      :items="files"
      :index="viewerIndex"
      :dir="clientPath"
      @close="closeViewer"
      @navigate="(index) => { viewerName = (files[index] as FsEntry).name; selectOnly(viewerName); }"
      @trash="(entry) => trash([entry])"
    />
  </div>
</template>

<style scoped>
/* Elemento al que se llega desde Favoritos o Recientes: un destello que se apaga solo. */
.row.flash,
.tile.flash {
  animation: reveal-flash 1.6s ease-out;
}

.tile.flash .thumb {
  animation: reveal-pop 0.5s cubic-bezier(0.3, 1.6, 0.5, 1);
}

@keyframes reveal-flash {
  0%,
  35% {
    box-shadow: 0 0 0 3px var(--accent), 0 0 0 8px var(--accent-soft);
  }
  100% {
    box-shadow: 0 0 0 3px transparent, 0 0 0 8px transparent;
  }
}

@keyframes reveal-pop {
  0% {
    transform: scale(0.92);
  }
  100% {
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .row.flash,
  .tile.flash {
    animation: none;
    box-shadow: 0 0 0 3px var(--accent);
  }

  .tile.flash .thumb {
    animation: none;
  }
}

/* Favoritos (ADR-0027): estrella ámbar, igual en tema claro y oscuro. */
.fav-badge {
  margin-left: 6px;
  vertical-align: -1px;
  color: var(--fav);
}

.fav-folder {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--muted);
  cursor: pointer;
}

.fav-folder:hover {
  background: var(--surface-2);
  color: var(--fav);
}

.fav-folder.on {
  color: var(--fav);
}

.fav-folder:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.fav-filter {
  position: relative;
}

.fav-filter.on,
.btn.fav-on {
  color: var(--fav);
  border-color: var(--fav-border);
  background: var(--fav-soft);
}

.fav-count {
  position: absolute;
  top: -5px;
  right: -5px;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  border-radius: 9px;
  background: var(--fav);
  color: #1f1300;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 17px;
  text-align: center;
}

.fav-corner {
  position: absolute;
  top: 6px;
  right: 6px;
  display: inline-flex;
  padding: 4px;
  border-radius: 50%;
  background: rgb(0 0 0 / 55%);
  /* Sobre la miniatura (fondo oscuro fijo): el mismo ámbar claro en los dos temas. */
  color: #ffc23d;
}

.explorer {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1;
}

/* Ruta + barra de herramientas, fijas bajo la cabecera del layout. El relleno vertical (compensado
 * con margen) deja un borde de fondo para que la lista no asome pegada a los botones al pasar por
 * debajo. */
.explorer-head {
  position: sticky;
  top: var(--top-h, 0px);
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin: -8px 0;
  padding: 8px 0;
  background: var(--bg);
}

.crumbs {
  font-size: 13px;
}

.crumbs ol {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}

.crumb {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 6px;
  border-radius: 6px;
  color: var(--accent);
  font-weight: 500;
  text-decoration: none;
}

.crumb.here {
  color: var(--text);
}

/* Subir un nivel (escritorio): junto a la ruta. En el móvil lo sustituye «‹ Carpeta». */
.crumbs {
  display: flex;
  align-items: center;
  gap: 8px;
}

.up {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
}

.up:hover {
  background: var(--surface-2);
}

.up:focus-visible,
.back:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.back,
.select-all-top {
  display: none;
}

.title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.done {
  min-height: 38px;
  padding: 0 16px;
}

.crumb.drop {
  background: var(--accent-soft);
  outline: 2px dashed var(--accent);
}

.sep {
  display: inline-flex;
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.heading {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 10px;
  margin-right: auto;
  min-width: 0;
}

h1 {
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
}

h2 {
  font-size: 16px;
  font-weight: 600;
}

.count {
  font-size: 13px;
}

/* Orden: un solo control (como .views) con el criterio y el sentido separados por una línea. */
.sorter {
  display: flex;
  align-items: stretch;
  height: 40px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
  transition: border-color 0.15s ease;
}

.sorter:hover {
  border-color: var(--border-strong);
}

.sorter:focus-within {
  border-color: var(--accent);
}

.sort-key {
  appearance: none;
  min-width: 0;
  padding: 0 32px 0 12px;
  border: 0;
  border-radius: 0;
  outline: none;
  background: transparent url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%238b93a1' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat right 11px center / 13px;
  color: var(--text);
  font: inherit;
  font-size: 14px;
  cursor: pointer;
}

.sort-key:hover,
.sort-dir:hover {
  background-color: var(--surface-2);
}

.sort-dir {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  border: 0;
  border-left: 1px solid var(--border);
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}

.sort-dir:hover {
  color: var(--text);
}

.sort-key:focus-visible,
.sort-dir:focus-visible {
  box-shadow: inset 0 0 0 2px var(--accent-soft);
}

/*
 * Barra en dos filas fijas (ordenador):
 *   Título  12 carpetas · 30 archivos             [pegar] [Nueva carpeta] [i] [⋯]
 *   [ Buscar en «…»        ] [☆]                   [Nombre ▾] [↑] [≡ ▦ ▦ ▢]
 */
.heading {
  order: 0;
  flex: 1 1 auto;
}

.toolbar > .btn {
  order: 1;
}

.row-break {
  order: 2;
  flex-basis: 100%;
  height: 0;
}

.search {
  order: 3;
}

.toolbar > .fav-filter {
  order: 4;
}

.sorter {
  order: 5;
  margin-left: auto;
}

.toolbar > .views {
  order: 6;
}

.search {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 40px;
  flex: 1 1 180px;
  width: auto;
  min-width: 160px;
  max-width: 380px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  transition: width 0.18s ease, border-color 0.18s ease;
}

.search:focus-within,
.search.active {
  border-color: var(--accent);
}

.search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: none;
  font-size: 14px;
}

.search input::-webkit-search-cancel-button {
  display: none;
}

.search .clear {
  display: inline-flex;
  border: 0;
  background: none;
  color: var(--muted);
  align-items: center;
  justify-content: center;
  min-width: 28px;
  min-height: 28px;
  padding: 4px;
}

.views {
  display: flex;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
}

.views button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 38px;
  border: 0;
  background: var(--surface);
  color: var(--muted);
}

.views button.on {
  background: var(--accent-soft);
  color: var(--accent);
}

/* Barra de selección flotante: no desplaza el contenido (sin saltos al seleccionar). */
.selbar {
  position: fixed;
  z-index: 40;
  left: 50%;
  bottom: calc(24px + env(safe-area-inset-bottom));
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  width: max-content;
  max-width: calc(100vw - 24px);
  padding: 6px 8px;
  border-radius: 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
  animation: selbar-in 0.16s ease-out;
}

@keyframes selbar-in {
  from {
    opacity: 0;
    transform: translate(-50%, 10px);
  }
}

.selbar strong {
  padding: 0 6px;
  white-space: nowrap;
}

@keyframes selbar-in-mobile {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
}

.selbar .grow {
  width: 8px;
}

.selbar .danger {
  color: var(--danger);
}

.columns {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  flex: 1;
}

.listing {
  flex: 1;
  align-self: stretch;
  min-width: 0;
  min-height: calc(100vh - 240px);
  display: flex;
  flex-direction: column;
  gap: 12px;
  border-radius: 14px;
}

.listing.dragging {
  outline: 2px dashed var(--accent);
  outline-offset: 4px;
}

.skeleton {
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* Entra con un fundido y un pequeño retraso: si la carga es rápida, ni se llega a ver. */
  animation: skeleton-in 0.25s ease-out 0.15s both;
}

@keyframes skeleton-in {
  from {
    opacity: 0;
  }
}

/* Lista de la carpeta anterior mientras llega la nueva: no responde a clics y, si tarda, se atenúa. */
.listing.stale {
  pointer-events: none;
}

.listing.stale > * {
  opacity: 0.55;
  transition: opacity 0.15s ease 0.12s;
}

.skeleton li {
  height: 48px;
  border-radius: 10px;
  background: var(--surface-2);
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  50% {
    opacity: 0.55;
  }
}

.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 40px 20px;
  text-align: center;
}

.empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
}

.table ul {
  display: flex;
  flex-direction: column;
}

.table {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
}

.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 110px 180px 40px;
  align-items: center;
  gap: 8px;
  padding: 0 8px 0 14px;
  min-height: 48px;
  border-bottom: 1px solid var(--border);
}

.row.head {
  min-height: 38px;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  background: var(--surface-2);
}

.hcell {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  background: none;
  padding: 0;
  font: inherit;
  color: inherit;
  text-transform: inherit;
  letter-spacing: inherit;
  text-align: left;
}

.row.item {
  outline: none;
  cursor: default;
}

/* Lo que está fuera de la pantalla no se maqueta ni se pinta: carpetas de miles de elementos fluidas. */
.row.item {
  content-visibility: auto;
  /* Sin contenido manda min-height: la fila mide lo mismo antes y después de pintarse. */
  contain-intrinsic-size: auto 1px;
}

.tile:not(.ghost) {
  content-visibility: auto;
  contain-intrinsic-size: auto 190px;
}

.row.more-ghosts,
.tile.more-ghosts {
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: 13px;
}

.row.item:last-child {
  border-bottom: 0;
}

.row.item:hover {
  background: var(--surface-2);
}

.row.item:focus-visible {
  box-shadow: inset 0 0 0 2px var(--accent);
}

.row.item.selected {
  background: var(--accent-soft);
}

.row.item.cut,
.tile.cut {
  opacity: 0.55;
}

.row.item.drop,
.tile.drop {
  background: var(--accent-soft);
  box-shadow: inset 0 0 0 2px var(--accent);
}

.name {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.label {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.text {
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.issue {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--warn);
}

.cell {
  font-size: 13px;
  white-space: nowrap;
}

.dots {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--muted);
  opacity: 0;
}

.row.item:hover .dots,
.row.item.selected .dots {
  opacity: 1;
}

.check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--border-strong);
  background: var(--surface);
  color: #ffffff;
}

.check.on {
  background: var(--accent-btn);
  border-color: var(--accent-btn);
}

.check.corner {
  position: absolute;
  top: 8px;
  left: 8px;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px;
}

.grid.size-sm {
  grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
  gap: 8px;
}

.grid.size-sm .tile {
  padding: 6px 6px 8px;
}

/* Icono de tipo (carpeta, documento…) más pequeño, acorde a la tarjeta. Solo el hijo directo:
 * el distintivo de vídeo y la marca de selección conservan su tamaño. */
.grid.size-sm .thumb > svg {
  width: 32px;
  height: 32px;
}

.grid.size-sm .tile-name {
  font-size: 12px;
}

.grid.size-sm .tile-meta {
  display: none;
}

.grid.size-lg {
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 16px;
}

.tile {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 8px 10px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  outline: none;
  cursor: default;
}

.tile:hover {
  border-color: var(--border-strong);
}

.tile:focus-visible {
  box-shadow: 0 0 0 2px var(--accent);
}

.tile.selected {
  background: var(--accent-soft);
  border-color: var(--accent);
}

.thumb {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 4 / 3;
  border-radius: 10px;
  background: var(--surface-2);
  overflow: hidden;
}

.thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.badge-play {
  position: absolute;
  right: 6px;
  bottom: 6px;
  display: inline-flex;
  padding: 5px;
  border-radius: 50%;
  background: rgb(0 0 0 / 55%);
  color: #ffffff;
}

.tile-name {
  font-weight: 500;
  font-size: 13px;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
}

.tile-meta {
  font-size: 12px;
}

.more {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.dropzone {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 16px;
  border: 1px dashed var(--border-strong);
  border-radius: 14px;
  font-size: 13px;
}

.dropzone.dragging {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.details {
  position: sticky;
  padding-top: 22px !important;
  /* Debajo de la cabecera del layout y de la ruta + barra de herramientas, todas fijas. */
  top: calc(var(--top-h, 0px) + var(--toolbar-h, 0px) + 12px);
  width: 300px;
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px;
}

.preview {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 120px;
  border-radius: 12px;
  background: var(--surface-2);
  overflow: hidden;
}

.preview img {
  width: 100%;
  max-height: 220px;
  object-fit: contain;
}

.d-name {
  overflow-wrap: anywhere;
}

.d-sub {
  display: block;
  font-size: 12px;
}

/*
 * Acciones del panel (300 px): nunca más anchas que él, en cualquier idioma. Un elemento:
 * «Abrir» ocupa la primera fila; debajo, «Descargar» y los botones de icono. Varios: en columna.
 */
.d-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 36px 36px;
  gap: 6px;
}

.d-actions .btn-primary {
  grid-column: 1 / -1;
}

.d-actions.stack {
  grid-template-columns: minmax(0, 1fr);
}

.d-actions .btn {
  min-height: 36px;
  padding: 0 12px;
  font-size: 13px;
  gap: 6px;
  white-space: nowrap;
}

.d-actions .btn:not(.btn-icon) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  justify-content: center;
}

.d-actions .btn-icon {
  width: 36px;
  padding: 0;
}

/* Subidas en curso: translúcidas, con anillo de progreso, hasta que el archivo está guardado. */
.ghost {
  cursor: default;
}

.row.ghost {
  background: linear-gradient(90deg, var(--accent-soft), transparent 70%);
}

.ghost .text,
.ghost .thumb > img,
.ghost .thumb > .icon {
  opacity: 0.55;
}

.ghost.g-done .text,
.ghost.g-done .thumb > img {
  opacity: 0.9;
  transition: opacity 0.4s ease;
}

.ghost-ico {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: none;
}

.ghost-ring {
  position: absolute;
  inset: 0;
}

.gstatus {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.gstatus.t-accent {
  color: var(--accent);
}

.gstatus.t-warn {
  color: var(--warn);
}

.gstatus.t-danger {
  color: var(--danger);
}

.gstatus.t-ok {
  color: var(--ok);
}

.gbar {
  display: block;
  height: 6px;
  border-radius: 3px;
  background: var(--track);
  overflow: hidden;
}

.gbar span {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--accent-btn);
  transition: width 0.35s ease;
}

.g-waiting .gbar span {
  background: var(--warn);
}

.g-error .gbar span {
  background: var(--danger);
}

.tile.ghost {
  border-style: dashed;
}

.ghost-veil {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--surface) 35%, transparent);
  backdrop-filter: blur(1.5px);
}

.ghost-pct {
  position: absolute;
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.g-uploading .ghost-veil {
  animation: breathe 2s ease-in-out infinite;
}

@keyframes breathe {
  50% {
    background: color-mix(in srgb, var(--surface) 20%, transparent);
  }
}

.d-close {
  position: absolute;
  top: 10px;
  right: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 10px;
  background: none;
  color: var(--muted);
}

.d-close:hover {
  background: var(--surface-2);
}

.sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgb(15 18 23 / 45%);
}

@media (max-width: 1100px) {
  .details,
  .details-toggle {
    display: none;
  }

  .details.sheet {
    display: flex;
    position: fixed;
    z-index: 61;
    left: 0;
    right: 0;
    bottom: 0;
    top: auto;
    width: 100%;
    max-height: 80vh;
    overflow-y: auto;
    border-radius: 22px 22px 0 0;
    padding-bottom: calc(18px + env(safe-area-inset-bottom));
    animation: sheet-up 0.22s cubic-bezier(0.2, 0.9, 0.3, 1);
  }
}

@media (max-width: 820px) {
  .selbar {
    bottom: calc(var(--tabbar-h) + 12px + var(--toast-lift, 0px));
    transition: bottom 0.18s ease;
  }
}

/*
 * «Subir»: botón flotante redondo abajo a la derecha, en el ordenador y en el móvil. Con relieve
 * suave (luz arriba, sombra del color de acento) para que destaque sin salirse del estilo.
 */
.upload-btn {
  position: fixed;
  z-index: 35;
  right: calc(28px + env(safe-area-inset-right));
  bottom: calc(28px + env(safe-area-inset-bottom));
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 60px;
  height: 60px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: #fff;
  background: radial-gradient(130% 130% at 30% 15%, color-mix(in srgb, var(--accent-btn) 72%, #fff) 0%, var(--accent-btn) 50%, var(--accent-btn-hover) 100%);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 28%),
    inset 0 -3px 8px rgb(0 0 0 / 14%),
    0 10px 24px color-mix(in srgb, var(--accent-btn) 42%, transparent),
    0 2px 6px rgb(0 0 0 / 16%);
  transition: transform 0.18s ease, box-shadow 0.18s ease, bottom 0.18s ease, filter 0.18s ease;
}

.upload-btn:hover:not(:disabled) {
  background: radial-gradient(130% 130% at 30% 15%, color-mix(in srgb, var(--accent-btn) 62%, #fff) 0%, var(--accent-btn) 48%, var(--accent-btn-hover) 100%);
  transform: translateY(-2px);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 30%),
    inset 0 -3px 8px rgb(0 0 0 / 14%),
    0 14px 30px color-mix(in srgb, var(--accent-btn) 50%, transparent),
    0 3px 8px rgb(0 0 0 / 18%);
}

.upload-btn:active:not(:disabled) {
  transform: scale(0.94);
}

.upload-btn:focus-visible {
  outline: 3px solid color-mix(in srgb, var(--accent) 45%, transparent);
  outline-offset: 3px;
}

.upload-btn:disabled {
  filter: saturate(0.3);
  opacity: 0.55;
  box-shadow: none;
}

.upload-btn span {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .upload-btn,
  .upload-btn:hover:not(:disabled),
  .upload-btn:active:not(:disabled) {
    transition: none;
    transform: none;
  }
}

@media (max-width: 720px) {
  /* Móvil: sobre la barra de pestañas (y por encima de los avisos). */
  .upload-btn {
    right: calc(18px + env(safe-area-inset-right));
    bottom: calc(var(--tabbar-h) + 18px + var(--toast-lift, 0px));
    width: 58px;
    height: 58px;
  }

  /* En el móvil no se arrastran archivos: se sube con el botón flotante. */
  .dropzone:not(.dragging) {
    display: none;
  }

  .upload-btn.fab-hidden {
    transform: scale(0);
  }

  /* Última fila: buscador y, a su derecha, las vistas (lista / iconos) siempre a mano. */
  .search,
  .search:focus-within,
  .search.active {
    order: 10;
    flex: 1 1 0;
    width: auto;
    min-width: 0;
    height: 44px;
  }

  .search input {
    font-size: 16px;
  }

  .row-break {
    order: 9;
  }

  .toolbar > .views {
    order: 11;
    display: flex;
    flex: none;
    margin-top: 6px;
    border-radius: 12px;
  }

  .views button {
    width: 38px;
    height: 42px;
  }

  /*
   * Cabecera del móvil, como en las apps de archivos:
   *   ‹ Carpeta superior                [pegar] [⋯ | Listo]
   *   Título grande ☆
   *   12 carpetas · 30 archivos
   *   [ Buscar en «…»                              ]
   * La ruta completa y el filtro de favoritos pasan al menú ⋯; las vistas, junto al buscador.
   */
  .explorer-head {
    gap: 4px;
  }

  .crumbs {
    display: none;
  }

  .toolbar {
    gap: 4px 6px;
  }

  .back {
    order: 0;
    display: inline-flex;
    flex: 1 1 0;
    align-items: center;
    min-width: 0;
    min-height: 44px;
    margin-left: -6px;
    color: var(--accent);
    font-size: 14px;
    font-weight: 500;
    text-decoration: none;
    -webkit-tap-highlight-color: transparent;
  }

  .select-all-top {
    order: 0;
    display: inline-flex;
    flex: 1 1 0;
    align-items: center;
    min-height: 44px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    font-size: 14px;
    font-weight: 500;
    text-align: left;
    -webkit-tap-highlight-color: transparent;
  }

  .select-all-top:disabled {
    color: var(--muted);
  }

  .back span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .toolbar > .btn {
    order: 1;
  }

  .toolbar.has-back .heading {
    order: 2;
    flex: 1 1 100%;
  }

  .heading {
    flex: 1 1 0;
    flex-direction: column;
    align-items: flex-start;
    gap: 0;
  }

  .heading .count {
    margin-top: -2px;
  }

  .search,
  .search:focus-within,
  .search.active {
    margin-top: 6px;
  }

  /* Barra de selección a lo ancho, sobre la barra de pestañas. */
  .selbar {
    left: 10px;
    right: 10px;
    width: auto;
    max-width: none;
    transform: none;
    gap: 0;
    padding: 6px 4px;
    animation: selbar-in-mobile 0.16s ease-out;
  }

  .selbar strong {
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex: 1 1 auto;
    padding: 0 4px 0 8px;
    font-size: 15px;
  }

  .selbar .btn-icon {
    width: 40px;
  }

  .selbar .grow {
    display: none;
  }

  .heading h1 {
    max-width: 100%;
    font-size: 21px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    overflow-wrap: normal;
  }

  .row {
    grid-template-columns: minmax(0, 1fr) 80px 40px;
  }

  .col-date,
  .hide-sm {
    display: none;
  }

  .dots {
    opacity: 1;
  }

  .grid {
    grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
    gap: 10px;
  }

  .grid.size-lg {
    grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
    gap: 8px;
  }
}

@media (max-width: 420px) {
  .hide-xs {
    display: none;
  }
}

@media (pointer: coarse) {
  /* iOS amplía la página al enfocar un campo con letra menor de 16 px. */
  .search input,
  .sort-key {
    font-size: 16px;
  }

  .dots {
    opacity: 1;
  }

  .row {
    min-height: 56px;
  }
}
</style>
