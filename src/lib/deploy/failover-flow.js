/**
 * The one failover flow, for both HA tiers: `vibecarbon failover <env>` on
 * compose-ha (compose/ha.js failoverComposeHA) and on k8s-ha (failover.js
 * failoverHA). This module owns the order, the refusals, the journal, the
 * fences and the terminal errors; each tier's backend does the I/O and owns
 * what really differs (pilot-light provisioning, the wal-g role transport,
 * how the app tier starts and serves, TLS, ACME, the size report).
 *
 * The order, which failover-step-order-census.test.ts pins on both tiers:
 *   1. describe, dry run, confirm;
 *   2. prepare (k8s: preflight, the db role-mount and reseed guards), whether
 *      the primary answers (planned), the standby fit check (compose: the db
 *      role bind; k8s: the live standby image), all before any write;
 *   3. lift a stranded write fence, then the replica proof (R1, R8) and
 *      -force-unproven's confirmation;
 *   4. provision (k8s pilot-light; nothing on compose);
 *   5. PLANNED: stop the primary's writers, record the fence, fence its
 *      database; the write outage opens here;
 *   6. catch-up gate, reseed, arm the standby's wal-g role (D2), journal,
 *      promote (skipped on resume). Until the journal nothing is promoted, so
 *      any throw lifts the fence (on a run that started with no journal);
 *   7. the backup-prefix fence, the wal-g role check, start the promoted app
 *      tier, wait for it to serve, stop the old primary's writers when the
 *      fence did not, the primary-only add-ons, retire the old primary;
 *   8. DNS flip, then the ACME issuer on the promoted side;
 *   9. the role swap (clears the journal), the retired side's fence, the
 *      checks that no longer hold the outage open, the first base backup on
 *      the new timeline;
 *  10. the epilogue, then the terminal errors: DNS first, then backups.
 *
 * The tier backends are composeFailoverBackend (compose/ha.js) and
 * k8sFailoverBackend (failover.js). Every hook is required (a no-op where a
 * tier has nothing to do), so one-flow-phases.test.ts can run this flow with
 * each and compare the calls.
 */

import * as p from '@clack/prompts';
import { errorFirstLine } from '../cli/error-line.js';
import { confirmOrExit } from '../cli/exit-guard.js';
import { c } from '../colors.js';
import { loadProjectConfig } from '../config.js';
import { pollUntil } from '../retry.js';
import { sshRun } from '../ssh.js';
import { backupFenceWarning, recordBackupFence } from './backup-fence.js';
import {
  assertFailoverClassified,
  assertFailoverPreconditions,
  classifyFailover,
  clearFailoverJournal,
  confirmUnprovenFailover,
  dnsDidNotMessage,
  FailoverDnsError,
  failoverInFlightNextStep,
  promotionNotIssuedMessage,
  promotionUnknownMessage,
  swapHaRoles,
  UNPROVEN_RISK_LINE,
  writeFailoverJournal,
} from './failover-guard.js';
import {
  assertStandbyNotWriteFenced,
  fenceDatabaseWrites,
  unfenceDatabaseWrites,
} from './replication.js';
import { reconcileRetiredFence } from './retired-fence.js';
import {
  clearWriteFenceMarker,
  liftStrandedWriteFence,
  writeWriteFenceMarker,
} from './write-fence.js';

/**
 * @typedef {{ ip: string, name?: string, region?: string, address: string }} FailoverSide
 *   `address` is what the operator reads and DNS points at (k8s: the floating
 *   IP when there is one); `name` the server name the fence marker records.
 */

/**
 * @typedef {object} FailoverBackend
 * @property {'compose-ha'|'k8s-ha'} tier
 * @property {string} sshKeyPath
 * @property {string|undefined} domain
 * @property {FailoverSide} primary
 * @property {FailoverSide} standby
 * @property {string[]} planLines - what the failover will do, for the plan
 * @property {(o: { journalAtEntry: boolean }) => Promise<void>} prepare
 * @property {() => Promise<boolean>} primaryReachable
 * @property {(o: { planned: boolean }) => Promise<string|undefined>} assertStandbyFit
 *   refuses a standby that cannot take this failover, before any write; run
 *   only without a journal. Returns the live standby image verdict (k8s).
 * @property {(ip: string) => (sql: string) => Promise<string>} psql
 * @property {() => Promise<object>} readStandby
 * @property {() => Promise<object>} readPrimary
 * @property {(o: { mode: string, planned: boolean, journalAtEntry: boolean }) => Promise<void>} provision
 * @property {() => Promise<{ ok: boolean, restart: unknown, reason?: string }>} stopPrimaryWriters
 *   `restart`: what restartPrimaryWriters brings back (null: nothing stopped)
 * @property {(restart: unknown) => Promise<string|null>} restartPrimaryWriters
 *   null once they run again, else the warning with the manual start
 * @property {string} unfenceHint - the manual lift of the database fence
 * @property {() => string} stopWritersHint - the manual stop of the old primary's writers
 * @property {() => Promise<{ caughtUp: boolean, primaryLsn: string|null }>} catchUp
 * @property {(s: object, o: { planned: boolean, caughtUp: boolean|null, standbyState: object }) => Promise<{ systemIdentifier: string }|null>} reseed
 *   null when the standby kept its data
 * @property {() => Promise<unknown>} armStandby - the primary wal-g role, before the promote (D2)
 * @property {() => Promise<string>} disarmStandby - the sentence that says how far it got
 * @property {() => Promise<'promoted'|'not-issued'|'unknown'>} promote
 * @property {() => Promise<{ ok: boolean, reached: boolean }>} stopOldPrimary
 * @property {() => Promise<{ ok: boolean, reason?: string }>} writeBackupFence
 * @property {(s: object) => Promise<{ ok: boolean, degradedMessage: string|null }>} checkWalgRole
 * @property {(s: object) => Promise<void>} startPromotedApp - the app tier and the saved TLS certificate
 * @property {(s: object) => Promise<void>} awaitServing
 * @property {(s: object, o: { oldPrimaryStillWriting: boolean }) => Promise<void>} startAddons
 * @property {(s: object) => Promise<void>} retireOldPrimary
 * @property {(() => Promise<{ ok: boolean, reason?: string }>)|null} flipDns - null for manual DNS
 * @property {(s: object, o: { dnsFlip: { ok: boolean } }) => Promise<void>} armAcme
 * @property {() => object} swapRecord - what the role swap records besides the override
 * @property {(s: object, o: { dnsFlip: { ok: boolean } }) => Promise<void>} afterSwap
 * @property {() => Promise<{ name: string }>} pushBaseBackup
 * @property {() => string[]} recoveryLines
 * @property {(o: { dnsFlip: { ok: boolean } }) => Promise<void>} reportSizes
 */

/**
 * Run a failover through a tier backend.
 *
 * @param {object} args
 * @param {string} args.environment
 * @param {object} args.envConfig - the persisted env config
 * @param {object} args.projectConfig
 * @param {{ dryRun?: boolean, yes?: boolean, forceUnproven?: boolean, allowDegraded?: boolean }} args.parsed
 * @param {{ spinner: () => object }} args.tracker
 * @param {FailoverBackend} args.backend
 * @param {object} [args.deps] test seams; production passes none
 */
export async function runFailover({
  environment,
  envConfig,
  projectConfig,
  parsed,
  tracker,
  backend,
  deps = {},
}) {
  const {
    liftStranded = liftStrandedWriteFence,
    fenceWrites = (exec) => fenceDatabaseWrites({ exec }),
    unfenceWrites = (exec) => unfenceDatabaseWrites({ exec }),
    assertUnfenced = (exec) => assertStandbyNotWriteFenced({ exec }),
    writeMarker = writeWriteFenceMarker,
    clearMarker = clearWriteFenceMarker,
    writeJournal = writeFailoverJournal,
    clearJournal = clearFailoverJournal,
    confirmUnproven = confirmUnprovenFailover,
    swapRoles = swapHaRoles,
    recordFence = recordBackupFence,
    reconcileRetired = () =>
      reconcileRetiredFence({
        environment,
        envConfig: loadProjectConfig()?.environments?.[environment],
        projectConfig,
        tier: backend.tier,
        deps: { sshKeyPath: backend.sshKeyPath },
      }),
  } = deps ?? {};
  const { primary, standby } = backend;

  p.log.info(c.bold('Current HA state:'));
  for (const [role, side] of [
    ['Primary', primary],
    ['Standby', standby],
  ]) {
    p.log.message(`  ${c.dim(`${role} (${side.region})`.padEnd(22))} ${side.address}`);
  }
  p.log.info(c.bold('This will:'));
  backend.planLines.forEach((line, i) => {
    p.log.message(`  ${i + 1}. ${line}`);
  });
  if (parsed.dryRun) {
    p.log.info(c.dim('Dry run: no changes made'));
    return;
  }
  if (!parsed.yes) {
    await confirmOrExit({ message: `Execute failover for ${c.bold(environment)}?` });
  }

  const s = tracker.spinner();
  // Whether an earlier run left a journal: only without one can a promote this
  // run never sent prove that nothing will promote the standby.
  const journalAtEntry = !!envConfig?.ha?.failoverInFlight;
  await backend.prepare({ journalAtEntry });
  // The primary answering makes this a planned failover (a switchover).
  const planned = await backend.primaryReachable();
  // A resumed failover already promoted, so it is let finish: its own checks
  // report what the fit check would have refused.
  const standbyImageLive = journalAtEntry ? undefined : await backend.assertStandbyFit({ planned });

  const primaryPsql = backend.psql(primary.ip);
  // A planned run that died between its database fence and its journal left
  // the primary read-only with nothing promoted: lift it first (a journal
  // means the promote may have started, and the journal flow owns it).
  if (planned) {
    await liftStranded({
      environment,
      envConfig,
      rolePrimary: { name: primary.name, ip: primary.ip },
      exec: primaryPsql,
      log: (line) => p.log.info(line),
    });
  } else if (envConfig?.ha?.writeFence && !journalAtEntry) {
    p.log.warn(
      'an interrupted failover left a write fence on the primary, which does not answer; ' +
        'the next deploy or failover that reaches it lifts it',
    );
  }

  // Positive replica proof (R1), before any write. A refusal throws
  // FailoverRefusedError naming the reason and the deploy that fixes it;
  // `resume` means a previous run of THIS failover (its journal) already
  // promoted the standby.
  const standbyState = await backend.readStandby();
  // R8: "unreachable from here" is not "dead". A standby still streaming fresh
  // WAL from the primary proves it alive behind a partition; refuse unless the
  // operator passed -force-unplanned.
  assertFailoverClassified(classifyFailover({ primaryReachable: planned, standbyState }), parsed);
  const primaryState = planned ? await backend.readPrimary() : null;
  const { mode, unproven } = assertFailoverPreconditions({
    envConfig,
    environment,
    standbyState,
    tier: backend.tier,
    planned,
    primaryState,
    forceUnproven: !!parsed.forceUnproven,
    allowDegraded: !!parsed.allowDegraded,
    standbyImageLive,
  });
  if (unproven) {
    // The operator asked to skip the identifier proof on a dead primary. Say the
    // risk once, and make them type the env name (or pass -y) before anything moves.
    p.log.warn(UNPROVEN_RISK_LINE);
    await confirmUnproven(environment, parsed);
  }
  if (mode === 'resume') {
    p.log.info(
      'Standby already promoted by an unfinished run of this failover (journal set), ' +
        'resuming after the promote',
    );
  }

  // Pilot-light capacity (k8s), the one step that adds cloud capacity: it runs
  // before the primary is touched, and a failure exits with the primary as it
  // was.
  await backend.provision({ mode, planned, journalAtEntry });

  // PLANNED only: fence the old primary BEFORE the promote, so no write can
  // land on it once the standby takes over; the write outage opens here. Stop
  // its writers (the outward signal), then fence the database itself
  // (read-only default, client sessions terminated): that is the guarantee,
  // and only after it is the primary's WAL position final. A fence that
  // cannot be proven aborts a promote-mode run. On resume this re-applies the
  // fence an earlier run may have left.
  let restart = null;
  let dbFenceAttempted = false;
  let fenced = false;

  /**
   * Lift the fence after an abort that promoted nothing: only when this run
   * started with no journal (R3). With an earlier run's journal its promote
   * may still land, so the old primary stays fenced. Never throws, so it
   * cannot mask the abort it runs for.
   */
  const unfence = async () => {
    if (restart == null && !dbFenceAttempted) return;
    if (journalAtEntry) {
      p.log.warn(
        'The old primary stays fenced: an earlier run of this failover journaled a promote ' +
          'that may still land.',
      );
      return;
    }
    p.log.warn('Failover aborted after the fence, lifting it on the old primary.');
    try {
      if (dbFenceAttempted) {
        if (await unfenceWrites(primaryPsql)) clearMarker({ environment });
        else
          p.log.warn(
            `Could not lift the database write fence on the old primary (${primary.ip}). ` +
              `Lift it by hand: ${backend.unfenceHint}`,
          );
      }
      const failed = restart == null ? null : await backend.restartPrimaryWriters(restart);
      if (failed) p.log.warn(failed);
      else p.log.info('Fence lifted; the original primary is serving again.');
    } catch (err) {
      p.log.warn(`Could not lift the fence on the old primary: ${errorFirstLine(err)}`);
    }
  };

  if (planned) {
    s.start('Fencing writes on the old primary (write outage begins)');
    try {
      const stop = await backend.stopPrimaryWriters();
      restart = stop.restart;
      if (!stop.ok) throw new Error(stop.reason);
      // Recorded BEFORE it is applied: an interrupted run then leaves a marker
      // the next failover or deploy lifts (write-fence.js).
      writeMarker({ environment }, { node: primary.name ?? primary.ip, ip: primary.ip });
      dbFenceAttempted = true;
      await fenceWrites(primaryPsql);
      fenced = true;
      s.stop('Old primary fenced: writers stopped, database read-only');
    } catch (err) {
      s.stop('Old primary NOT fenced');
      if (mode === 'promote') {
        await unfence();
        throw new Error(
          `Failover aborted: ${errorFirstLine(err)}. Nothing was promoted; fix it and rerun ` +
            `vibecarbon failover ${environment}`,
        );
      }
      p.log.warn(
        `Could not fence the old primary (${primary.ip}): ${errorFirstLine(err)}. Stop its ` +
          `writers by hand: ${backend.stopWritersHint()}`,
      );
    }
  }

  if (mode === 'promote') {
    /**
     * With a journal from an earlier run, that run's promote may still be
     * landing on the standby: it is never disarmed then. `primary` is inert
     * while it is in recovery (archive_command never runs), and `standby` on a
     * node that is promoting would drop its .history and .partial files.
     */
    const keptArmedLine = () =>
      'An earlier run of this failover journaled a promote that may still land, so the ' +
      `standby keeps the primary wal-g role; ${failoverInFlightNextStep(environment)}.`;

    let systemIdentifier = standbyState.systemIdentifier;
    let primaryLsn = null;
    try {
      // PLANNED only: the zero-data-loss gate (R1d). Capture the fenced
      // primary's WAL position and wait for the streaming standby to replay
      // it; the deadline throws. A standby that is not streaming cannot catch
      // up, so the reseed below copies it in full from the fenced primary.
      // Unplanned: the primary is gone, the standby promotes with what it has.
      let caughtUp = null;
      if (planned) {
        s.start("Waiting for the standby to replay the old primary's final WAL");
        try {
          const caught = await backend.catchUp();
          primaryLsn = caught.primaryLsn;
          caughtUp = caught.caughtUp;
          s.stop(
            caught.caughtUp
              ? 'Standby caught up to the old primary: safe to promote'
              : 'Standby not streaming, re-seeding it from the fenced primary',
          );
        } catch (err) {
          s.stop('Standby did not catch up, aborting failover');
          throw new Error(`Failover aborted: ${err.message}`);
        }
      }
      // A reseed rewrites the standby's identity: the journal names what was
      // just seeded, not the pre-reseed reading.
      const seeded = await backend.reseed(s, { planned, caughtUp, standbyState });
      if (seeded) systemIdentifier = seeded.systemIdentifier;
      // The basebackup copied the fenced primary's postgresql.auto.conf; the
      // staged script strips the fence from it. Prove that before the
      // promote, or the promoted primary would come up read-only.
      if (seeded && planned) {
        try {
          await assertUnfenced(backend.psql(standby.ip));
        } catch (err) {
          throw new Error(
            `Failover aborted before promotion: ${err.message}. Nothing was promoted`,
          );
        }
      }
      // D2: arm the promoted side's wal-g role while the standby is still in
      // recovery (archive_command never runs there), so the promotion's own
      // .history and .partial files are archived. A failed arm aborts here,
      // before promotion, and disarms the standby (never a half-armed node),
      // unless an earlier run's journal says its promote may still land.
      try {
        await backend.armStandby();
      } catch (err) {
        const cause = `the wal-g role could not be armed on the standby (${errorFirstLine(err)})`;
        if (journalAtEntry) {
          throw new Error(
            `Failover aborted before this run's promote: ${cause}. ${keptArmedLine()}`,
          );
        }
        throw new Error(
          `Failover aborted before promotion: ${cause}. ${await backend.disarmStandby()} ` +
            `Nothing was promoted; fix it and rerun vibecarbon failover ${environment}`,
        );
      }
      // R2: the journal goes down immediately before the promote; from here on
      // only a never-sent promote on a run that started without a journal
      // leaves the old primary untouched.
      try {
        await writeJournal(
          { environment },
          {
            target: 'standby',
            primaryLsn,
            systemIdentifier,
            ...(unproven && { override: 'force-unproven' }),
          },
        );
      } catch (err) {
        // The arm landed and nothing will promote: disarm it, unless an
        // earlier run's journaled promote may still land.
        throw new Error(
          `${errorFirstLine(err)}. ${journalAtEntry ? keptArmedLine() : await backend.disarmStandby()}`,
        );
      }
    } catch (err) {
      // Nothing is promoted before the journal: un-fence (on a first run) and
      // rethrow; the error names the cause and that nothing was promoted.
      await unfence();
      throw err;
    }

    // The deadline bounds RTO only; the tri-state verdict decides (R3).
    s.start('Promoting standby database');
    let verdict;
    try {
      verdict = await backend.promote();
    } catch {
      verdict = 'unknown';
    }
    if (verdict === 'not-issued' && !journalAtEntry) {
      // Nothing was sent and no earlier run journaled a promote: the standby is
      // not promoting, so the old primary serves again (un-fenced if planned).
      s.stop('Promote never sent, aborting failover');
      // Un-fence first, and independently: a failed journal clear must not
      // leave the serving primary read-only (unfence never throws).
      await unfence();
      await clearJournal({ environment }).catch((err) =>
        p.log.warn(`Could not clear the failover journal: ${errorFirstLine(err)}`),
      );
      throw new Error(promotionNotIssuedMessage(environment, standby.ip));
    }
    if (verdict !== 'promoted') {
      // 'unknown', or 'not-issued' with an earlier run's journal (its promote
      // may still be landing). The standby may yet promote: the old primary's
      // writers stay stopped (a planned run fenced them already) so the two
      // sides never both serve. DNS is not flipped and the journal stays set.
      s.stop('Promotion could not be confirmed, fencing the old primary');
      if (!fenced && !(await backend.stopOldPrimary()).ok) {
        p.log.warn(
          `Could not stop the writers on the old primary (${primary.ip}). If any is up, stop ` +
            `it before anything else: ${backend.stopWritersHint()}`,
        );
      }
      throw new Error(promotionUnknownMessage(environment));
    }
    s.stop('Standby database promoted to primary');
  }

  // The backup-prefix fence (backup-fence.js), before the DNS flip and the
  // swap save: an old primary that reboots unreached refuses its own pushes
  // once it reads this. On resume it is written again (idempotent).
  const fenceWrite = await backend.writeBackupFence();
  if (!fenceWrite.ok) {
    p.log.warn(backupFenceWarning(standby.name ?? standby.ip, fenceWrite.reason));
  }
  recordFence({ environment }, fenceWrite);

  // PROVE the wal-g WRITE-GUARD on the promoted side (armed before the
  // promote, D2): a node still reading standby would skip every WAL segment
  // and base backup on the node that now holds the only live copy of the
  // data. Nothing restarts. Never throws: the verdict is carried to the end
  // of the failover.
  const walg = await backend.checkWalgRole(s);
  if (!walg.ok) p.log.error(walg.degradedMessage);

  // The promoted app tier, on the read-write database, with the saved TLS
  // certificate restored, then gated on it actually serving before the old
  // primary is stopped and DNS flips. The gate is best-effort: the promotion
  // already happened.
  await backend.startPromotedApp(s);
  await backend.awaitServing(s);

  // Split-brain prevention, best-effort: the old primary being unreachable is
  // often the very reason for the failover, and aborting here would leave it
  // half-done with DNS not flipped. A planned run fenced it before the
  // promote. One that answered but whose writers would not stop may still run
  // its primary-only add-ons, so startAddons must not start ours.
  let oldPrimaryStillWriting = false;
  if (!fenced) {
    s.start("Stopping the old primary's writers (split-brain prevention)");
    const stop = await backend.stopOldPrimary();
    oldPrimaryStillWriting = !stop.ok && stop.reached;
    if (!stop.ok) {
      p.log.warn(
        `Could not stop services on the old primary (${primary.ip}). SPLIT-BRAIN RISK: it may ` +
          'still be serving writes. Stop it by hand before pointing clients at the new ' +
          `primary:\n  ${backend.stopWritersHint()}`,
      );
    }
    s.stop(
      stop.ok
        ? "Old primary's writers stopped"
        : 'Old primary NOT stopped, split-brain risk (see warning)',
    );
  }
  await backend.startAddons(s, { oldPrimaryStillWriting });
  await backend.retireOldPrimary(s);

  // DNS flip: apex + wildcard at the promoted side. A flip counts only after
  // the provider's own API reads the record back there (R5); a missing token is
  // the same "not flipped". Manual DNS: the epilogue says what to change.
  let dnsFlip = { ok: true };
  if (backend.flipDns) {
    s.start('Updating DNS A record');
    dnsFlip = await backend.flipDns();
    if (dnsFlip.ok) {
      s.stop(`DNS updated and verified: ${backend.domain} → ${standby.address}`);
    } else {
      s.stop('DNS update not confirmed');
      p.log.error(dnsFlip.reason);
    }
  }
  // ACME on the promoted side only now that the failover has reached its DNS
  // step (HTTP-01 validates where DNS points), confirmed or not, and before the
  // swap save, so a run that dies here keeps its journal and the rerun arms.
  await backend.armAcme(s, { dnsFlip });

  // TERMINAL WRITE: persist the role swap, after the DNS verdict. A rerun
  // before this point keeps the original direction, so a mid-flow crash
  // re-runs the SAME failover, and the journal written before the promote lets
  // that rerun resume instead of promoting again. The same save clears the
  // journal (R2). On resume the override was recorded by the run that skipped
  // the proof.
  const override = unproven
    ? 'force-unproven'
    : mode === 'resume'
      ? envConfig?.ha?.failoverInFlight?.override
      : undefined;
  const swapOptions = { ...(override && { override }), ...backend.swapRecord() };
  swapRoles(environment, Object.keys(swapOptions).length > 0 ? swapOptions : undefined);
  // The old primary is now the retired side: fence it if it answers. One that
  // does not is fenced by the next status, failover or deploy that reaches it,
  // before it can push a backup. Never fails the failover: it has completed,
  // and the terminal checks below must still report.
  try {
    await reconcileRetired();
  } catch (err) {
    p.log.warn(
      `could not fence the retired node (${errorFirstLine(err)}); the next status, failover ` +
        'or deploy that reaches it fences it',
    );
  }
  await backend.afterSwap(s, { dnsFlip });

  // The first base backup on the new timeline (post-promote-backup.js): after
  // the DNS flip, the add-ons, the wal-g role check and the swap save, so it
  // never holds the outage open. Not attempted while the promoted side still
  // reads standby (it would skip), nor after a DNS flip that was not confirmed
  // (the site is down, and minutes of upload would only delay the error that
  // says so): the degraded and DNS errors below name the missing base.
  let basePush = { ok: true };
  if (walg.ok && dnsFlip.ok) {
    s.start('Pushing the first base backup on the new timeline');
    try {
      const { name } = await backend.pushBaseBackup();
      s.stop(`Base backup ${name} pushed on the new timeline`);
    } catch (err) {
      s.stop('First base backup on the new timeline NOT pushed');
      p.log.error(err.message);
      basePush = { ok: false, error: err };
    }
  }

  if (!dnsFlip.ok) {
    p.log.warn(
      'The standby is promoted and the roles are saved, but DNS still points at the old primary.',
    );
  } else if (backend.flipDns) {
    p.log.success('Failover complete');
  } else {
    const shown = backend.domain || '<your-domain>';
    p.log.success('Standby region activated');
    p.log.info(c.bold('Update DNS to complete failover:'));
    p.log.message(`  ${c.dim('Domain'.padEnd(14))} ${c.bold(shown)}`);
    p.log.message(`  ${c.dim('New IP'.padEnd(14))} ${c.bold(standby.address)} (promoted standby)`);
    p.log.info(c.bold('Steps:'));
    p.log.message('  1. Log into your DNS provider');
    p.log.message(`  2. Update the A record for ${shown} to ${c.bold(standby.address)}`);
    p.log.message(`  3. Wait for DNS propagation (check: ${c.dim(`dig ${shown}`)})`);
  }
  // The roles saved above are inverted relative to the stacks: `vibecarbon
  // deploy` reconverges by role, keeping the promoted side serving and
  // rebuilding the retired one as the standby.
  p.log.info(c.bold('Recovery instructions:'));
  for (const line of backend.recoveryLines()) p.log.message(`  ${line}`);
  await backend.reportSizes({ dnsFlip });

  // TERMINAL: an unproven DNS flip is the more urgent failure (the site is
  // unreachable), so it throws first; the roles are already saved.
  if (!dnsFlip.ok) {
    throw new FailoverDnsError(
      dnsDidNotMessage({
        domain: backend.domain,
        ip: standby.address,
        reason: dnsFlip.reason,
        noBaseFor: environment,
      }),
    );
  }
  // TERMINAL: the failover itself succeeded but its backups did not. Thrown
  // LAST so the command exits non-zero: a failover that leaves the new primary
  // archiving nothing must never be reported as a clean success.
  if (!walg.ok) throw new Error(walg.degradedMessage);
  if (!basePush.ok) throw basePush.error;
}

/**
 * The argv of a probe of the promoted side's public ingress. `--resolve
 * <domain>:443:127.0.0.1` makes the probe traverse the REAL public path
 * (Traefik on the promoted node, then the app) without waiting on DNS: the
 * flip comes later, and the operator's resolver may still be cached. `-k`
 * skips the staging certificate.
 */
export function promotedProbeArgv(domain, path) {
  return [
    'curl',
    '-sk',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '--max-time',
    '5',
    '--resolve',
    `${domain}:443:127.0.0.1`,
    `https://${domain}${path}`,
  ];
}

/**
 * Poll the promoted side's public API until it actually SERVES: the app's
 * liveness (/api/health) AND its readiness (/api/health/ready: the app answers
 * against the promoted database) both return 200 within a budget. Auth runs
 * inside the app on that database, so readiness is also "sign-in works". Both
 * tiers wait on this, before the old primary is stopped and DNS flips.
 *
 * The promoted app tier spends a window starting and reconnecting (a k8s
 * scale-up, a compose `docker restart`, which returns when the container
 * STARTS, not when it is ready). failover used to report "complete" straight
 * into that window, and verify-failover (which does not retry) caught it
 * (compose RCAs 2026-05-30 and 2026-08-19).
 *
 * Best-effort: returns false with a loud warning on timeout rather than
 * throwing; a not-yet-confirmed promoted API is still better than failing a
 * promotion that already happened.
 *
 * @param {string} domain
 * @param {string} ip - the promoted side's master or node
 * @param {string} sshKeyPath
 * @param {{ budgetMs?: number, runner?: Function, poll?: Function }} [opts]
 *   `runner`: ssh.js sshRun's shape, `(ip, key, argv, opts)` to stdout
 * @returns {Promise<boolean>}
 */
export async function waitForPromotedApiServing(domain, ip, sshKeyPath, opts = {}) {
  const {
    budgetMs = 300_000,
    runner = sshRun,
    poll = pollUntil,
    healthPath = '/api/health',
    readyPath = '/api/health/ready',
    initialDelayMs = 3000,
    maxDelayMs = 15_000,
  } = opts;
  let last = '';
  const codeOf = async (path) => {
    const out = await runner(ip, sshKeyPath, promotedProbeArgv(domain, path), {
      silent: true,
      timeout: 12_000,
    });
    return typeof out === 'string' ? out.trim() : '';
  };
  const probe = async () => {
    const health = await codeOf(healthPath);
    if (health !== '200') {
      last = `health=${health || 'none'}`;
      return false;
    }
    const ready = await codeOf(readyPath);
    if (ready !== '200') {
      last = `ready=${ready || 'none'}`;
      return false;
    }
    return true;
  };
  try {
    await poll(probe, {
      budgetMs,
      initialDelayMs,
      maxDelayMs,
      description: `promoted API to serve ${domain} (health + ready)`,
    });
    return true;
  } catch {
    p.log.warn(
      `Promoted API not confirmed serving (last ${last || 'none'}) within ` +
        `${Math.round(budgetMs / 1000)}s, proceeding, but verify-failover may race API readiness`,
    );
    return false;
  }
}
