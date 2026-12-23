import type { Translation } from '~/utils/i18n';
import type source from '../nav';

export default {
  mainNav: 'Hauptnavigation',
  version: 'Version {v}',
  tabNav: 'Navigation',
  remote: 'über Tailscale',
  local: 'lokales Netzwerk',
  dashboard: 'Übersicht',
  files: 'Dateien',
  trash: 'Papierkorb',
  activity: 'Aktivität',
  settings: 'Einstellungen',
  lightTheme: 'Zum hellen Design wechseln',
  darkTheme: 'Zum dunklen Design wechseln',
  signOut: 'Abmelden',
  signOutBusyTitle: 'Abmelden und Uploads verwerfen?',
  signOutBusyMessage: (p) => (Number(p.n) === 1 ? '1 Upload ist noch nicht fertig. Wenn Sie sich jetzt abmelden, wird er verworfen.' : `${p.n} Uploads sind noch nicht fertig. Wenn Sie sich jetzt abmelden, werden sie verworfen.`),
  signOutFailed: 'Abmelden nicht möglich: Der Server antwortet nicht. Sie sind auf diesem Gerät weiterhin angemeldet.',
  tagline: 'Ihre Cloud auf Ihrer Festplatte',
} satisfies Translation<typeof source>;
