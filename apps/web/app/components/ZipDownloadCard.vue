<script setup lang="ts">
/** Una descarga ZIP en curso: fase, cifras y barra de progreso, con botón para cancelarla. */
const props = defineProps<{ item: ZipDownload }>();
const { cancelZip } = useZipDownloads();

const active = computed(() => props.item.phase === 'starting' || props.item.phase === 'scanning' || props.item.phase === 'downloading');
const sending = computed(() => props.item.phase === 'downloading' && props.item.sent > 0 && props.item.length > 0);
const percent = computed(() => (props.item.length > 0 ? Math.min(100, Math.floor((props.item.sent / props.item.length) * 100)) : 0));

const status = computed(() => {
  const item = props.item;
  switch (item.phase) {
    case 'starting':
      return t('ui.zipPreparing');
    case 'scanning':
      return item.files > 0 ? `${t('ui.zipPreparing')} · ${t('explorer.countFiles', { n: formatNumber(item.files, 0) })} · ${formatBytes(item.bytes)}` : t('ui.zipPreparing');
    case 'downloading': {
      if (!sending.value) return t('ui.zipStarting');
      const progress = t('ui.zipProgress', { pct: percent.value, done: formatBytes(item.sent), total: formatBytes(item.length) });
      return item.speed > 0 ? `${progress} · ${formatSpeed(item.speed)}` : progress;
    }
    case 'done':
      return t('ui.zipDone', { size: formatBytes(item.length) });
    case 'cancelled':
      return t('ui.zipCancelled');
    default:
      return item.error;
  }
});
</script>

<template>
  <div class="zip" :class="`z-${item.phase}`" role="status">
    <span class="ic" aria-hidden="true">
      <AppIcon :name="item.phase === 'done' ? 'check' : item.phase === 'failed' ? 'alert' : item.phase === 'cancelled' ? 'close' : 'archive'" :size="18" />
    </span>
    <div class="body">
      <div class="name" :title="item.name">{{ item.name }}</div>
      <div class="meta">{{ status }}</div>
      <div v-if="active || item.phase === 'done'" class="bar" :class="{ indeterminate: active && !sending }" aria-hidden="true">
        <span :style="sending || item.phase === 'done' ? { width: `${item.phase === 'done' ? 100 : percent}%` } : undefined" />
      </div>
    </div>
    <button
      type="button"
      class="x"
      :aria-label="active ? t('ui.zipCancel') : t('ui.dismissToast')"
      :title="active ? t('ui.zipCancel') : t('ui.dismissToast')"
      @click="cancelZip(item.key)"
    >
      <AppIcon name="close" :size="15" />
    </button>
  </div>
</template>

<style scoped>
.zip {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 6px 10px 12px;
  border-radius: 12px;
  background: var(--text);
  color: var(--bg);
  box-shadow: var(--shadow);
  animation: rise 0.16s ease-out;
}

@keyframes rise {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
}

.ic {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--bg) 14%, transparent);
}

.z-starting .ic,
.z-scanning .ic {
  animation: pulse 1.2s ease-in-out infinite;
}

.z-done .ic {
  background: var(--ok);
  color: #ffffff;
}

.z-failed {
  background: var(--danger);
  color: #ffffff;
}

@keyframes pulse {
  50% {
    opacity: 0.45;
  }
}

.body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.name {
  font-weight: 600;
  font-size: 14px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.meta {
  font-size: 12.5px;
  opacity: 0.8;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.bar {
  position: relative;
  height: 4px;
  margin-top: 4px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--bg) 20%, transparent);
  overflow: hidden;
}

.bar > span {
  position: absolute;
  inset: 0 auto 0 0;
  width: 0;
  border-radius: inherit;
  background: var(--accent);
  transition: width 0.45s ease;
}

.z-done .bar > span {
  background: var(--ok);
}

/* Sin cifra todavía: una franja que recorre la barra (está trabajando). */
.bar.indeterminate > span {
  width: 35%;
  animation: slide 1.1s ease-in-out infinite;
}

@keyframes slide {
  from {
    left: -35%;
  }
  to {
    left: 100%;
  }
}

.x {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 40px;
  min-height: 40px;
  border: 0;
  background: none;
  color: inherit;
  opacity: 0.7;
  cursor: pointer;
}

@media (prefers-reduced-motion: reduce) {
  .bar.indeterminate > span {
    animation: none;
    left: 0;
    width: 100%;
    opacity: 0.5;
  }

  .z-starting .ic,
  .z-scanning .ic {
    animation: none;
  }
}
</style>
