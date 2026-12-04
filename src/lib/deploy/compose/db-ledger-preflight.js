/**
 * Server-side preflight for compose and compose-ha: refuse to swap the stack
 * on a database this stack did not create. A database made by the retired
 * stack has every table but no drizzle ledger (`drizzle.__drizzle_migrations`),
 * so the app's baseline migration fails AFTER `up --remove-orphans` dropped the
 * old services. It runs as its own plan step (check-db-ledger) before anything
 * on the server changes, once (setup-server proved SSH), and carries the
 * stable flow label (../stable-flowlabel.js) ahead of every pull.
 *
 * On `<project>-db`: running, no ledger and tables in `public` refuses; stopped,
 * the image decides (`<project>-db:latest` was built by the retired stack:
 * refuse); absent with a `com.docker.compose.volume=db_data` volume left is
 * unreadable, and the operator starts the db so the ledger can be read.
 */
import { withStableFlowLabel } from '../stable-flowlabel.js';
import { sshRunAsync } from './index.js';
import { judgeServerVersions, withServerVersions } from './server-floors.js';

/** The query: true when tables exist in `public` but drizzle's ledger does not. */
export const PRE_LEDGER_SQL =
  "select to_regclass('drizzle.__drizzle_migrations') is null and exists(select 1 from pg_tables where schemaname='public')";

/**
 * The remote script. Prints `STATE=`, then `VOLUME=` (container absent) or `IMAGE=`
 * and (when running) `PRE_LEDGER=` lines; psql's own stderr is folded in so a failed read can be quoted.
 * This is the first thing a deploy asks of a server's Docker, so the Docker
 * version read rides along (server-floors.js).
 *
 * @param {string} projectName
 * @returns {string}
 */
export function dbLedgerProbeCommand(projectName) {
  const container = `${projectName}-db`;
  const sqlB64 = Buffer.from(PRE_LEDGER_SQL).toString('base64');
  const probe = [
    `c=${container}`,
    // `|| running=absent`, not `$(... || echo absent)`: a failed inspect still
    // prints an empty line, and the substitution would capture both.
    `running=$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null) || running=absent`,
    `echo "STATE=$running"`,
    `[ "$running" = absent ] && { echo "VOLUME=$(docker volume ls -q --filter label=com.docker.compose.volume=db_data | head -n 1)"; exit 0; }`,
    `echo "IMAGE=$(docker inspect -f '{{.Config.Image}}' "$c")"`,
    `[ "$running" = true ] || exit 0`,
    `out=$(docker exec "$c" psql -U postgres -d postgres -tAc "$(echo ${sqlB64} | base64 -d)" 2>&1); echo "PRE_LEDGER=$(echo "$out" | tr -d '[:space:]')"`,
  ].join('; ');
  return withServerVersions(probe);
}

/**
 * Parse the probe output into a verdict.
 *
 * @param {string} output
 * @param {string} projectName
 * @returns {{verdict: 'absent'|'ok'|'pre-ledger'|'unreadable', detail: string}}
 */
export function parseDbLedgerProbe(output, projectName) {
  const field = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(String(output ?? ''))?.[1]?.trim();
  const state = field('STATE');
  const image = field('IMAGE') ?? '';
  if (state === 'absent') {
    const volume = field('VOLUME');
    return volume
      ? {
          verdict: 'unreadable',
          detail: `a db volume exists but no db container is running, so its origin cannot be checked (volume ${volume.slice(0, 100)})`,
        }
      : { verdict: 'absent', detail: 'no db container' };
  }
  if (state === 'false') {
    const retired = image === `${projectName}-db:latest` || image === `${projectName}-db`;
    return retired
      ? { verdict: 'pre-ledger', detail: `stopped db container runs the retired image ${image}` }
      : { verdict: 'ok', detail: `stopped db container (${image || 'unknown image'})` };
  }
  if (state === 'true') {
    const answer = field('PRE_LEDGER');
    if (answer === 't') {
      return { verdict: 'pre-ledger', detail: 'public tables but no drizzle migration ledger' };
    }
    if (answer === 'f') return { verdict: 'ok', detail: 'drizzle ledger present or schema empty' };
    return { verdict: 'unreadable', detail: `psql answered "${(answer ?? '').slice(0, 200)}"` };
  }
  return {
    verdict: 'unreadable',
    detail: `unexpected probe output "${String(output ?? '').slice(0, 200)}"`,
  };
}

/**
 * Probe every server and throw before any of them swaps its stack.
 *
 * @param {string[]} ips - primary first on compose-ha
 * @param {string} sshKeyPath
 * @param {string} projectName
 * @param {object} [options]
 * @param {typeof sshRunAsync} [options.sshRun] - test seam
 * @param {(message: string) => void} [options.warn] - test seam
 * @param {string} [options.perfName] - `[perf]` marker for the Docker version read
 */
export async function assertDbMadeByThisStack(ips, sshKeyPath, projectName, options = {}) {
  const { sshRun = sshRunAsync, warn, perfName } = options;
  for (const ip of ips) {
    let out;
    try {
      // The first command every compose deploy sends each server, before any
      // pull, so it also sets the stable flow label: a server created before
      // v0.54.1 never got it from cloud-init (../stable-flowlabel.js).
      out = await sshRun(ip, sshKeyPath, withStableFlowLabel(dbLedgerProbeCommand(projectName)), {
        timeout: 30_000,
      });
    } catch (err) {
      if (err?.code === 'OPERATOR_IP_CHANGED') throw err;
      throw new Error(
        `Could not check the database on ${ip} before replacing the stack ` +
          `(${String(err?.message ?? err).slice(0, 200)}). Refusing to swap the stack without ` +
          'knowing whether it holds data from an older vibecarbon stack.',
      );
    }
    judgeServerVersions(ip, out, { sshKeyPath, warn, perfName });
    const { verdict, detail } = parseDbLedgerProbe(out, projectName);
    if (verdict === 'absent' || verdict === 'ok') continue;
    if (verdict === 'unreadable') {
      const noContainer = /no db container is running/.test(detail);
      const how = noContainer
        ? `Start the db container with \`[ -f vc-compose ] && sh vc-compose up -d db || docker compose up -d db\` in the project directory on the server (\`ssh -i ${sshKeyPath} root@${ip}\`). Servers this CLI deployed have vc-compose, which starts db with the same files as the deploy; an older stack only has its own compose files, so the command falls back to those. Nothing new has been uploaded. Then deploy again so the check can read its migration ledger.`
        : `Check \`docker logs ${projectName}-db\` on the server (\`ssh -i ${sshKeyPath} root@${ip}\`). ` +
          `If the db container is crash-looping, \`docker stop ${projectName}-db\` lets the check fall back to the container's image instead. Then deploy again.`;
      throw new Error(
        `Could not check the database on ${ip} before replacing the stack (${detail}). ` +
          'Refusing to swap the stack without knowing whether it holds data from an older ' +
          `vibecarbon stack. ${how}`,
      );
    }
    throw new Error(
      `The database on ${ip} was created by an older vibecarbon stack (${detail}). This ` +
        'version applies its migrations from a fresh baseline, and it cannot adopt a database ' +
        'that already has the tables without the migration ledger: deploying now would take ' +
        'production down after the old services are gone.\n' +
        'Nothing has been changed on the server. To move to this version:\n' +
        '  1. Keep a copy: `vibecarbon backup <env>`, and dump the rows you want to keep ' +
        `(\`ssh -i ${sshKeyPath} root@${ip}\`, then ` +
        `\`docker exec ${projectName}-db pg_dump -U postgres --data-only -t <table> postgres\`).\n` +
        '  2. Start fresh: `vibecarbon destroy <env>`, then `vibecarbon deploy <env>`.\n' +
        '  3. Load the dumped rows into the new database by hand (the same ssh, then ' +
        `\`docker exec -i ${projectName}-db psql -U postgres postgres\`).`,
    );
  }
}
