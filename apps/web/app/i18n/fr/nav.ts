import type { Translation } from '~/utils/i18n';
import type source from '../nav';

export default {
  mainNav: 'Navigation principale',
  version: 'Version {v}',
  tabNav: 'Navigation',
  remote: 'via Tailscale',
  local: 'réseau local',
  dashboard: 'Tableau de bord',
  files: 'Fichiers',
  trash: 'Corbeille',
  activity: 'Activité',
  settings: 'Réglages',
  lightTheme: 'Passer au thème clair',
  darkTheme: 'Passer au thème sombre',
  signOut: 'Se déconnecter',
  signOutBusyTitle: 'Se déconnecter et abandonner les importations ?',
  signOutBusyMessage: (p) => (Number(p.n) <= 1 ? `${p.n} importation n’est pas terminée. Si vous vous déconnectez maintenant, elle sera abandonnée.` : `${p.n} importations ne sont pas terminées. Si vous vous déconnectez maintenant, elles seront abandonnées.`),
  signOutFailed: 'Déconnexion impossible : le serveur ne répond pas. Votre session reste ouverte sur cet appareil.',
  tagline: 'Votre cloud sur votre propre disque',
} satisfies Translation<typeof source>;
