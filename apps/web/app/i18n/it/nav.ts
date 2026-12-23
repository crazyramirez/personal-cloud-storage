import type { Translation } from '~/utils/i18n';
import type source from '../nav';

export default {
  mainNav: 'Navigazione principale',
  version: 'Versione {v}',
  tabNav: 'Navigazione',
  remote: 'tramite Tailscale',
  local: 'rete locale',
  dashboard: 'Pannello',
  files: 'File',
  trash: 'Cestino',
  activity: 'Attività',
  settings: 'Impostazioni',
  lightTheme: 'Passa al tema chiaro',
  darkTheme: 'Passa al tema scuro',
  signOut: 'Esci',
  signOutBusyTitle: 'Uscire e scartare i caricamenti?',
  signOutBusyMessage: (p) => (Number(p.n) === 1 ? 'C’è 1 caricamento non terminato. Se esci adesso, verrà scartato.' : `Ci sono ${p.n} caricamenti non terminati. Se esci adesso, verranno scartati.`),
  signOutFailed: 'Impossibile uscire: il server non risponde. La sessione resta aperta su questo dispositivo.',
  tagline: 'Il tuo cloud sul tuo disco',
} satisfies Translation<typeof source>;
