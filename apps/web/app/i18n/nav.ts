import type { Message, MessageTable } from '~/utils/i18n';

const es = {
  mainNav: 'Navegación principal',
  version: 'Versión {v}',
  tabNav: 'Navegación',
  remote: 'vía Tailscale',
  local: 'red local',
  dashboard: 'Panel',
  files: 'Archivos',
  trash: 'Papelera',
  activity: 'Actividad',
  settings: 'Ajustes',
  lightTheme: 'Cambiar a tema claro',
  darkTheme: 'Cambiar a tema oscuro',
  signOut: 'Salir',
  signOutBusyTitle: '¿Salir y descartar las subidas?',
  signOutBusyMessage: (p) => (Number(p.n) === 1 ? 'Hay 1 subida sin terminar. Si sales ahora, se descarta.' : `Hay ${p.n} subidas sin terminar. Si sales ahora, se descartan.`),
  signOutFailed: 'No se pudo cerrar la sesión: el servidor no responde. Sigue abierta en este dispositivo.',
  tagline: 'Tu nube en tu disco',
} satisfies MessageTable;

export default {
  es,
  en: {
    mainNav: 'Main navigation',
    version: 'Version {v}',
    tabNav: 'Navigation',
    remote: 'via Tailscale',
    local: 'local network',
    dashboard: 'Dashboard',
    files: 'Files',
    trash: 'Trash',
    activity: 'Activity',
    settings: 'Settings',
    lightTheme: 'Switch to light theme',
    darkTheme: 'Switch to dark theme',
    signOut: 'Sign out',
    signOutBusyTitle: 'Sign out and discard uploads?',
    signOutBusyMessage: (p) => (Number(p.n) === 1 ? '1 upload hasn’t finished. If you sign out now, it will be discarded.' : `${p.n} uploads haven’t finished. If you sign out now, they will be discarded.`),
    signOutFailed: 'Couldn’t sign out: the server isn’t responding. You’re still signed in on this device.',
    tagline: 'Your cloud on your own disk',
  } satisfies Record<keyof typeof es, Message>,
};
