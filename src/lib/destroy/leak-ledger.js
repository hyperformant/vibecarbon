/**
 * The destroy leak ledger: every teardown class reports into it, and the exit
 * code comes from it. Teardown stays best-effort per resource, but the process
 * exits on the accumulated verdict, never on "we reached the end".
 *   leak: survived and known ours (billing, and it collides with the next deploy).
 *   unverified: survival unknown; an unreadable listing is never a clean verdict.
 *   foreign: survived and proven not ours (a `pvc-*` volume absent from a full
 *     PV capture). Reported, never fails the exit code.
 *   risk: a config mismatch that predicts a leak (S3 recorded, keys absent).
 * Entries de-duplicate on (severity, class, resource, reason). `withdraw` takes
 * a line back only on a provider read that answers "not there".
 * Why: docs/history.md "Destroy reports what it left behind", and
 * docs/decisions/2026-11-30-a-sweep-line-a-second-pass-made-false-is-withdrawn-on-the.md
 */

/** @typedef {'leak'|'unverified'|'foreign'|'risk'} LeakSeverity */

/**
 * @typedef {object} LeakEntry
 * @property {LeakSeverity} severity
 * @property {string} resourceClass - server / firewall / ssh-key / network /
 *   floating-ip / dns-record / health-check / load-balancer / volume / bucket /
 *   pulumi-stack / destroy-step ... Free-form so a new teardown class can
 *   report without a registry edit; rendered in a fixed-width column.
 * @property {string} resource - name and/or id, from describeResource().
 * @property {string} reason - why it survived, in the operator's words.
 * @property {string} [hint] - what to do about it.
 */

import { displayLine } from '../cli/error-line.js';

/** Clean teardown: nothing leaked, every listing read in full. */
export const DESTROY_EXIT_CLEAN = 0;

/**
 * The destroy itself could not run: bad flags, no API token, no such
 * environment, cancelled, or an unhandled throw out of main(). Pre-existing
 * behaviour (`process.exit(1)` at those guards, plus cli.js's catch-all) —
 * named here so callers can tell it apart from a completed-but-leaky teardown.
 */
export const DESTROY_EXIT_FAILED = 1;

/**
 * The teardown RAN TO COMPLETION but leaked, or could not verify a class.
 *
 * Deliberately distinct from 1. Scripted callers need the difference: the e2e
 * lifecycle's mid-run destroy is a DR precondition where a crashed destroy
 * (exit 1) invalidates the restore that follows, while a leaked-but-complete
 * teardown (exit 2) is a real defect to report without pretending the DR chain
 * never ran. A single non-zero code forces every caller to either treat those
 * the same or scrape stdout.
 */
export const DESTROY_EXIT_LEAKED = 2;

/** First line only, whitespace-collapsed — provider errors arrive with stacks. */
function oneLine(text) {
  // A raw command envelope's first line is the useless `…: code: -2`; take
  // its informative line instead (excitingai destroy, 2026-10-16).
  return String(displayLine(String(text ?? '')))
    .split('\n')[0]
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Render a resource identity for the report. Providers hand us names, numeric
 * ids, UUID handles, or nothing at all (a DO reserved IP has no name; an
 * unresolved volume may be known only by the id captured from a PV).
 *
 * @param {{ name?: string|null, id?: string|number|null, region?: string|null }} parts
 * @returns {string}
 */
export function describeResource({ name, id, region } = {}) {
  const hasId = id !== undefined && id !== null && id !== '';
  const qualifiers = [];
  if (hasId && name) qualifiers.push(`id ${id}`);
  if (region) qualifiers.push(region);
  const head = name || (hasId ? `id ${id}` : '');
  if (!head) return '(unidentified)';
  return qualifiers.length > 0 ? `${head} (${qualifiers.join(', ')})` : head;
}

/**
 * Create the per-destroy ledger. One instance rides on the destroy `results`
 * object so every effect, tier helper and sweep reports into the same place.
 *
 * Each recorder returns the line as the ledger holds it (the one already
 * there, for a duplicate), which is what `withdraw` takes.
 *
 * @returns {{
 *   entries: LeakEntry[],
 *   leak: (e: object) => LeakEntry,
 *   unverified: (e: object) => LeakEntry,
 *   foreign: (e: object) => LeakEntry,
 *   risk: (e: object) => LeakEntry,
 *   withdraw: (entry: LeakEntry) => boolean,
 *   counts: () => { leak: number, unverified: number, foreign: number, risk: number, total: number },
 *   isClean: () => boolean,
 *   exitCode: () => number,
 * }}
 */
export function createLeakLedger() {
  /** @type {LeakEntry[]} */
  const entries = [];
  /** key -> the line recorded under it */
  const seen = new Map();
  const keyOf = (e) => `${e.severity}\u0000${e.resourceClass}\u0000${e.resource}\u0000${e.reason}`;

  const record = (severity) => (entry) => {
    const normalized = /** @type {LeakEntry} */ ({
      severity,
      resourceClass: oneLine(entry?.resourceClass) || 'resource',
      resource: oneLine(entry?.resource) || '(unidentified)',
      reason: oneLine(entry?.reason) || 'no reason recorded',
    });
    const hint = entry?.hint ? oneLine(entry.hint) : undefined;
    if (hint) normalized.hint = hint;
    const key = keyOf(normalized);
    const recorded = seen.get(key);
    if (recorded) return recorded;
    seen.set(key, normalized);
    entries.push(normalized);
    return normalized;
  };

  /**
   * Take back a line a later step of this destroy proved false (see the
   * header). Takes the line a recorder returned; true when it was held.
   * @param {LeakEntry} entry
   * @returns {boolean}
   */
  const withdraw = (entry) => {
    const at = entries.indexOf(entry);
    if (at === -1) return false;
    entries.splice(at, 1);
    seen.delete(keyOf(entry));
    return true;
  };

  const counts = () => {
    const tally = { leak: 0, unverified: 0, foreign: 0, risk: 0, total: entries.length };
    for (const entry of entries) tally[entry.severity] += 1;
    return tally;
  };

  return {
    entries,
    leak: record('leak'),
    unverified: record('unverified'),
    foreign: record('foreign'),
    risk: record('risk'),
    withdraw,
    counts,
    /** Clean == nothing at all to report, including foreign/at-risk lines. */
    isClean: () => entries.length === 0,
    exitCode: () => destroyExitCode(counts()),
  };
}

/**
 * The exit-code policy: `leak` and `unverified` fail; `foreign` and `risk` do not.
 *   foreign: proven somebody else's, a volume we are forbidden to delete;
 *     failing would turn builds beside a parallel rig red with nothing to act on.
 *   risk: the S3-config/keys mismatch predicts a leak. The effects already
 *     report the real outcome (a skipped bucket is a `leak`, an unopenable
 *     state is `unverified`), so failing here would double-count. Its line
 *     shows before teardown so the operator can supply the keys.
 *
 * @param {{ leak: number, unverified: number }} counts
 * @returns {number}
 */
function destroyExitCode(counts) {
  return (counts.leak ?? 0) + (counts.unverified ?? 0) > 0
    ? DESTROY_EXIT_LEAKED
    : DESTROY_EXIT_CLEAN;
}

const SEVERITY_LABEL = {
  leak: 'LEAK',
  unverified: 'UNVERIFIED',
  foreign: 'FOREIGN',
  risk: 'AT-RISK',
};

const LABEL_WIDTH = 10; // widest label, 'UNVERIFIED'
const CLASS_WIDTH = 14;

/**
 * Build the end-of-destroy leak report: one line per surviving resource, then
 * a summary count. Pure — the caller owns colour and the print channel.
 *
 * @param {ReturnType<typeof createLeakLedger>} ledger
 * @param {{ environment?: string }} [options]
 * @returns {{ clean: boolean, header: string, summary: string, exitCode: number,
 *   lines: Array<{ severity: LeakSeverity, resourceClass: string, text: string, hint?: string }> }}
 */
export function formatLeakReport(ledger, { environment = '' } = {}) {
  const counts = ledger.counts();
  const exitCode = ledger.exitCode();
  const clean = ledger.isClean();
  const envLabel = environment ? ` (environment "${environment}")` : '';

  if (clean) {
    return {
      clean: true,
      header: `Destroy leak report${envLabel}`,
      summary:
        'No leaked resources: every targeted resource was confirmed deleted (or already absent) ' +
        'and every provider listing was read in full.',
      exitCode,
      lines: [],
    };
  }

  const lines = ledger.entries.map((entry) => ({
    severity: entry.severity,
    resourceClass: entry.resourceClass,
    text:
      `${SEVERITY_LABEL[entry.severity].padEnd(LABEL_WIDTH)} ` +
      `${entry.resourceClass.padEnd(CLASS_WIDTH)} ` +
      `${entry.resource}: ${entry.reason}`,
    ...(entry.hint ? { hint: entry.hint } : {}),
  }));

  const parts = [];
  if (counts.leak > 0) parts.push(`${counts.leak} leaked`);
  if (counts.unverified > 0) parts.push(`${counts.unverified} unverifiable`);
  if (counts.foreign > 0) parts.push(`${counts.foreign} foreign`);
  if (counts.risk > 0) parts.push(`${counts.risk} at risk`);

  return {
    clean: false,
    header: `Destroy leak report${envLabel}`,
    summary: `${parts.join(', ')} (exit ${exitCode}).`,
    exitCode,
    lines,
  };
}

/**
 * Does this log line carry a leak-report verdict? The severity token leads
 * every rendered line so the e2e runner can scrape which resources survived
 * from stdout, where an exit code alone cannot name them. Shared so renderer
 * and scraper cannot drift. clack's `p.log.message` prefixes a `│` (or `|`)
 * gutter, so either is allowed as indentation: matching bare indentation once
 * scraped zero lines from a two-line report (k8s-ha final-destroy, 2026-10-31).
 *
 * @param {string} line - one line, ANSI already stripped.
 * @returns {boolean}
 */
export function isLeakReportLine(line) {
  return /^[\s│|]*(LEAK|UNVERIFIED|FOREIGN|AT-RISK)\s/.test(line);
}

/**
 * Plain (uncoloured) rendering of a report, for logs, tests, and any caller
 * that just wants greppable text. The severity token leads every line so
 * `grep '^\s*LEAK'` over a destroy log is a complete leak list.
 *
 * @param {ReturnType<typeof formatLeakReport>} report
 * @returns {string[]}
 */
export function renderLeakReportLines(report) {
  const out = [report.header];
  for (const line of report.lines) {
    out.push(`  ${line.text}`);
    if (line.hint) out.push(`    ↳ ${line.hint}`);
  }
  out.push(report.summary);
  return out;
}
