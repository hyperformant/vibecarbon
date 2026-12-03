/**
 * The servers a compose deploy step runs on, and the pieces every such step
 * shares. Single compose has one server (ctx.serverIp); compose-ha has its pair
 * (ctx.primary, ctx.standby) and runs the same compose effects
 * (effects/index.js) over both, so each step is written once. compose-ha's own
 * effects (effects/compose-ha.js) keep only what a pair has: both regions,
 * replication, the standby's own stack and the pair's record.
 */
import { spinner } from '../../cli/progress.js';
import { forgetHostKey, knownHostsPathForKey, seedKnownHosts } from '../../host-keys.js';
import { perfAsync } from '../../perf.js';

/**
 * The ledger steps that set up a server itself. Keyed by its IP, so a new
 * server at an IP an earlier one had (a recycled address, in a ledger that
 * outlived its env record) would skip them: a provision forgets them, and
 * they run on the server it made.
 */
const SERVER_SETUP_STEPS = Object.freeze([
  'compose-setup-server',
  'compose-dockerhub-login',
  'compose-ghcr-login',
  'compose-setup-files',
]);

/** A server of a pair: its stack, role, perf prefix and the label a failure names it by. */
const pairNode = (node, role) => ({
  ...node,
  role,
  perf: `deploy.ha.compose.${role}`,
  label: `${role} ${node.ip}`,
});

/**
 * The servers a compose step acts on, role primary first: compose's one
 * server, or compose-ha's pair. A pair's server carries its stack, which keys
 * its ledger steps apart from its peer's (ledgerStep).
 *
 * @param {Record<string, any>} ctx
 * @returns {Array<{ ip: string, role: 'primary'|'standby', perf: string, label?: string, stack?: string, serverType?: string, fresh?: boolean }>}
 */
export function composeNodes(ctx) {
  if (!ctx.primary) return [{ ip: ctx.serverIp, role: 'primary', perf: 'deploy.compose' }];
  return [pairNode(ctx.primary, 'primary'), pairNode(ctx.standby, 'standby')];
}

/** A ledger step's id on one server: a pair's servers are told apart by stack. */
export const ledgerStep = (step, node) => (node.stack ? `${step}:${node.stack}` : step);

/**
 * A new machine: forget the setup steps the ledger and the host key
 * known_hosts hold for its IP, which an earlier server may have had (Hetzner
 * reissues addresses, and a known_hosts file can outlive the record that named
 * that server). accept-new would refuse the new machine on the old key, so it
 * goes before the first ssh. Called right after the up, before the server is
 * recorded, so a deploy stopped in between still finds the server new.
 *
 * @param {{ state?: { invalidateStep: (step: string) => void }, sshKeyPath: string }} ctx
 * @param {{ ip: string, stack?: string }} node
 */
export function forgetEarlierServer(ctx, node) {
  for (const step of SERVER_SETUP_STEPS) ctx.state?.invalidateStep(ledgerStep(step, node));
  forgetHostKey(knownHostsPathForKey(ctx.sshKeyPath), node.ip);
}

/**
 * Wait for SSH on one server, then pin a new machine's host key (ssh-keyscan
 * into the per-env known_hosts). A server on record keeps the key it was
 * pinned to. Fails at the wait's deadline: nothing after it can reach the
 * server.
 *
 * @param {{ sshKeyPath: string, environment?: string }} ctx
 * @param {{ ip: string, fresh?: boolean }} node
 */
export async function reachServer(ctx, node) {
  const { waitForSSH } = await import('../compose/index.js');
  if (!(await waitForSSH(node.ip, ctx.sshKeyPath, 30))) {
    throw new Error(
      `Timed out waiting for SSH on ${node.ip}: the server exists, but no SSH connection ` +
        'succeeded. check that this machine can reach port 22 there, then rerun ' +
        `vibecarbon deploy ${ctx.environment ?? '<env>'}`,
    );
  }
  if (node.fresh) await seedKnownHosts(knownHostsPathForKey(ctx.sshKeyPath), node.ip);
}

/**
 * Run `step` on every server at once. Every server's run settles before the
 * first failure is thrown, so nothing is still reading the deploy's bundle
 * when the deploy removes it.
 *
 * @template T
 * @param {Record<string, any>} ctx
 * @param {(node: ReturnType<typeof composeNodes>[number]) => Promise<T>} step
 * @returns {Promise<T[]>}
 */
export async function onEveryNode(ctx, step) {
  const settled = await Promise.allSettled(composeNodes(ctx).map((node) => step(node)));
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map((r) => /** @type {PromiseFulfilledResult<T>} */ (r).value);
}

/**
 * The barrier before `docker compose up`: the app image transfer and the stack
 * pulls, started in the background by transfer-image and setup-server-files,
 * must be done on every server, since compose references the app image.
 * LOAD-BEARING: never remove. A failed pull fails here, quoting docker's own
 * output (pullComposeImages), never as `No such image` from `up`.
 *
 * @param {Record<string, any>} ctx
 */
export async function awaitServerImages(ctx) {
  if (ctx.transferImagePromise) {
    // A local layer delta runs silently, and a large one over a slow uplink
    // can take minutes, so the barrier shows a spinner. A direct build drives
    // its own (buildRemote), so none there.
    const s = ctx.isComposeLocal ? spinner() : null;
    const ips = composeNodes(ctx).map((node) => node.ip);
    s?.start(`Transferring app image to ${ips.join(' and ')}...`);
    try {
      await perfAsync('deploy.image.transfer.await', () => ctx.transferImagePromise);
      s?.stop(
        ips.length > 1
          ? 'App image transferred to both servers'
          : 'App image transferred to the server',
      );
    } catch (err) {
      s?.stop('App image transfer failed', 1);
      throw err;
    }
  }
  if (ctx.stackPullPromise) {
    await perfAsync('deploy.compose.stackPull.await', () => ctx.stackPullPromise);
  }
}

/**
 * Reconcile the compose stack on one server (reconcile.sh: `docker compose
 * pull` + `up -d`), with this deploy's attempt id for the add-on job it
 * starts.
 *
 * @param {Record<string, any>} ctx
 * @param {{ ip: string }} node
 */
export async function startNodeStack(ctx, node) {
  const { startComposeStack } = await import('../compose/index.js');
  await perfAsync('deploy.reconcile.run', () =>
    startComposeStack(node.ip, ctx.sshKeyPath, ctx.projectConfig.projectName, {
      attemptId: ctx.attemptId,
    }),
  );
}
