import { renameSync, writeFileSync } from 'node:fs';

/**
 * Writes `file` whole. writeFileSync empties a file before it fills it, so
 * another process reading at that moment gets '' (the fake cloud's provider
 * polls its file while a test edits it). A rename has no such moment.
 */
export function replaceFile(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}
