<script setup lang="ts">
definePageMeta({ layout: 'plain' });
useHead({ title: () => t('auth.pageTitle') });

const session = useSession();
const route = useRoute();
const username = ref('');
const password = ref('');
const error = liveText();
const busy = ref(false);
const passkeyReady = ref(false);
let conditional: AbortController | null = null;
/** Petición de autocompletado en curso: hay que esperar a que se cancele antes de lanzar otra. */
let conditionalRun: Promise<unknown> | null = null;

/** Solo se vuelve a rutas internas (evita redirecciones a otros sitios). */
function target(): string {
  const back = route.query.volver;
  return typeof back === 'string' && back.startsWith('/') && !back.startsWith('//') && !back.includes('\\') ? back : '/archivos';
}

async function finish(): Promise<void> {
  conditional?.abort();
  await navigateTo(target(), { replace: true });
}

async function submit(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await session.login(username.value.trim(), password.value);
    await finish();
  } catch (failure) {
    error.value = errorText(failure instanceof ApiError ? failure : null, 'auth.loginFailed');
    password.value = '';
  } finally {
    busy.value = false;
  }
}

async function withPasskey(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  // Una sola petición de WebAuthn a la vez: Safari rechaza (o deja colgada) una nueva mientras
  // la del autocompletado no haya terminado de cancelarse.
  conditional?.abort();
  await conditionalRun?.catch(() => undefined);
  try {
    session.adopt(await loginWithPasskey());
    await finish();
  } catch (failure) {
    error.value = () => passkeyErrorMessage(failure);
  } finally {
    busy.value = false;
  }
}

// ── Servidor inalcanzable (Pi apagada, fuera de casa sin Tailscale) ─────────────────────────
// Sin saber si hay sesión, un formulario que siempre falla solo confunde: se dice qué pasa y se
// reintenta solo hasta que contesta.
const RETRY_MS = 4000;
const connecting = ref(!session.checked.value);
const retrying = ref(false);
let retryTimer: ReturnType<typeof setTimeout> | null = null;

async function connect(): Promise<void> {
  if (retrying.value) return;
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  retrying.value = true;
  try {
    await session.refresh();
    if (session.needsOwner.value) return void (await navigateTo('/configuracion', { replace: true }));
    if (session.user.value !== null) return await finish();
    connecting.value = false;
    void offerPasskeys();
  } catch {
    retryTimer = setTimeout(() => void connect(), RETRY_MS);
  } finally {
    retrying.value = false;
  }
}
const reconnect = (): void => {
  if (connecting.value) void connect();
};
onMounted(() => {
  window.addEventListener('online', reconnect);
  if (connecting.value) void connect();
  else void offerPasskeys();
});
onBeforeUnmount(() => {
  window.removeEventListener('online', reconnect);
  if (retryTimer !== null) clearTimeout(retryTimer);
});

async function offerPasskeys(): Promise<void> {
  passkeyReady.value = passkeysSupported();
  // Autocompletado: el navegador ofrece las llaves guardadas al tocar el campo de usuario.
  if (await conditionalMediationAvailable()) {
    conditional = new AbortController();
    try {
      const run = loginWithPasskey({ conditional: true, signal: conditional.signal });
      conditionalRun = run;
      const user = await run;
      session.adopt(user);
      await finish();
    } catch (failure) {
      if (!(failure instanceof DOMException && failure.name === 'AbortError')) {
        if (failure instanceof ApiError) error.value = () => failure.message;
      }
    }
  }
}
onBeforeUnmount(() => conditional?.abort());

// Enlace discreto a la guía de Tailscale (se oculta si ya se entra por Tailscale).
const remote = viaTailscale();
const guideOpen = ref(false);
</script>

<template>
  <div>
    <section v-if="connecting" class="card form connecting" role="status">
      <span class="wait" aria-hidden="true" />
      <h1>{{ t('auth.connectingTitle') }}</h1>
      <p class="muted">{{ remote ? t('auth.connectingRemote') : t('auth.connectingLocal') }}</p>
      <button type="button" class="btn" :disabled="retrying" @click="connect"><AppIcon name="refresh" />{{ t('common.retry') }}</button>
    </section>
    <form v-else class="card form" @submit.prevent="submit">
      <div>
        <h1>{{ t('auth.title') }}</h1>
        <p class="muted">{{ t('auth.subtitle') }}</p>
      </div>
      <button v-if="passkeyReady" type="button" class="btn btn-primary big" :disabled="busy" @click="withPasskey">
        <AppIcon name="fingerprint" :size="20" />{{ t('auth.withPasskey') }}
      </button>
      <p v-if="passkeyReady" class="muted small">{{ t('auth.passkeyHint') }}</p>
      <div v-if="passkeyReady" class="or" aria-hidden="true"><span>{{ t('auth.orPassword') }}</span></div>
      <div class="field">
        <label for="usuario">{{ t('auth.username') }}</label>
        <input id="usuario" v-model="username" class="input" type="text" autocomplete="username webauthn" autocapitalize="none" spellcheck="false" required>
      </div>
      <div class="field">
        <label for="clave">{{ t('auth.password') }}</label>
        <input id="clave" v-model="password" class="input" type="password" autocomplete="current-password" required>
      </div>
      <p v-if="error" role="alert" class="notice notice-danger">{{ error }}</p>
      <button type="submit" class="btn" :class="passkeyReady ? '' : 'btn-primary'" :disabled="busy">{{ busy ? t('auth.checking') : t('auth.submit') }}</button>
      <p v-if="!passkeyReady" class="muted small">{{ t('auth.passkeyUnsupportedBefore') }}<strong>https://{{ session.localName.value || t('common.serverLocalName') }}</strong>{{ t('auth.passkeyUnsupportedAfter') }}</p>
    </form>
    <p v-if="!remote" class="aside muted">{{ t('tailscale.linkLead') }} <button type="button" class="aside-link" @click="guideOpen = true">{{ t('tailscale.link') }}</button></p>
    <TailscaleGuide v-if="guideOpen" @close="guideOpen = false" />
  </div>
</template>

<style scoped>
.form {
  padding: 28px;
  border-radius: 18px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

h1 {
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.connecting {
  align-items: center;
  text-align: center;
}

.connecting h1 {
  font-size: 20px;
}

.wait {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  border: 3px solid var(--track);
  border-top-color: var(--accent);
  animation: wait 0.9s linear infinite;
}

@keyframes wait {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .wait {
    animation-duration: 4s;
  }
}

.big {
  min-height: 48px;
  font-size: 15px;
}

.small {
  font-size: 12px;
  margin-top: -8px;
}

.or {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--muted);
  font-size: 12px;
}

.or::before,
.or::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--border);
}
.aside {
  margin-top: 14px;
  text-align: center;
  font-size: 12px;
}

.aside-link {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  color: var(--muted);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

.aside-link:hover {
  color: var(--accent);
}
</style>
