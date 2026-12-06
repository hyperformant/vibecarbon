/**
 * Standard interactive-command opener: brand banner + update notice (when
 * one is cached) + clack intro line (`carbon8 <command> v<VERSION>`).
 * Every command opens this way — one helper instead of the
 * printBanner()/p.intro() pair copy-pasted per file.
 */

import * as p from '@clack/prompts';
import { c, printBanner } from '../colors.js';
import { printUpdateNotice } from '../telemetry/update-check.js';
import { VERSION } from '../version.js';

/**
 * @param {string} command - label after "carbon8 " (e.g. 'backup',
 *   'configure cicd')
 */
export function introCommand(command) {
  printBanner();
  printUpdateNotice();
  p.intro(`${c.bold(`carbon8 ${command}`)} ${c.dim(`v${VERSION}`)}`);
}
