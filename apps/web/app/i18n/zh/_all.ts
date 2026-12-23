/** Todo el idioma en un solo fragmento: se descarga únicamente si se usa (ver utils/i18n.ts). */
import type { MessageTable } from '~/utils/i18n';

const files = import.meta.glob<{ default: MessageTable }>(['./*.ts', '!./_*.ts'], { eager: true });

/** Espacio («panel») → textos. */
export const messages = Object.fromEntries(Object.entries(files).map(([file, module]) => [file.slice(2, -3), module.default]));
export { default as server } from './_server';
