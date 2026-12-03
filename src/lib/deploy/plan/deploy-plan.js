/**
 * Pure deploy planner. `planDeploy(tier) → Step[]` returns the ordered
 * list of step descriptors for a tier's deploy. It is PURE: no SSH/kubectl/fs,
 * no Date.now, no I/O of any kind — every runtime decision is deferred to the
 * steps' `when(ctx)` predicates (evaluated by runPlan) and to the effects.
 *
 * Each tier's plan is a fixed sequence whose conditionals live in the steps'
 * when-gates.
 */
import {
  auditDatabaseStep,
  checkDbLedgerStep,
  dockerhubLoginStep,
  ghcrLoginStep,
  haConfigureReplicationStep,
  haFinalizeConfigStep,
  haK8sConfigureReplicationStep,
  haK8sCopyStandbyImageStep,
  haK8sFinalizeStep,
  haK8sGenerateSshKeyStep,
  haK8sOpenReplicationFirewallStep,
  haK8sProvisionClustersStep,
  haK8sUpdateDnsStep,
  haK8sUploadSshKeyStep,
  haK8sVerifyStreamingStep,
  haOpenReplicationPortsStep,
  haPersistPendingConfigStep,
  haProvisionServersStep,
  haStartComposeStackStep,
  haStartDnsUpdateStep,
  haUpdateDnsStep,
  haVerifyStreamingStep,
  haWaitForSshStep,
  haWriteAcmeRolesStep,
  haWriteReplicationOverlayStep,
  k8sDeployClusterStep,
  k8sUpdateDnsStep,
  openStateBackendStep,
  persistProvisionedServerStep,
  provisionServerStep,
  restoreTlsStep,
  setupBackupCronStep,
  setupServerFilesStep,
  setupServerStep,
  snapshotTlsStep,
  startComposeStackStep,
  startDnsUpdateStep,
  transferImageStep,
  updateDnsStep,
  verifyHealthStep,
  verifyTlsReadyStep,
  waitAdminReadyStep,
  writeNodeRolesStep,
} from './steps.js';

/**
 * @param {'compose'|'compose-ha'|'k8s'|'k8s-ha'} tier
 * @returns {import('./step.js').Step[]}
 */
export function planDeploy(tier) {
  if (tier === 'compose') {
    return [
      provisionServerStep(),
      // On disk before DNS points at it, so destroy owns the record.
      persistProvisionedServerStep(),
      // The record write overlaps cloud-init; update-dns below is its barrier.
      startDnsUpdateStep(),
      setupServerStep(),
      checkDbLedgerStep(),
      transferImageStep(),
      dockerhubLoginStep(),
      ghcrLoginStep(),
      setupServerFilesStep(),
      updateDnsStep(),
      restoreTlsStep(),
      // The db reads its wal-g role from this file on its first start.
      writeNodeRolesStep(),
      startComposeStackStep(),
      waitAdminReadyStep(),
      auditDatabaseStep(),
      verifyHealthStep(),
      verifyTlsReadyStep(),
      snapshotTlsStep(),
      setupBackupCronStep(),
    ];
  }
  if (tier === 'compose-ha') {
    // The compose plan over the pair: every step whose effect is a compose one
    // runs it on both servers (effects/compose-nodes.js). The ha* steps are
    // what only a pair has: both regions, the pair's record, its DNS records,
    // replication, each server's ACME issuer and the standby's own stack.
    return [
      openStateBackendStep(),
      haProvisionServersStep(),
      haPersistPendingConfigStep(),
      // The HA record write overlaps boot; update-dns below is its barrier.
      haStartDnsUpdateStep(),
      haWaitForSshStep(),
      setupServerStep(),
      checkDbLedgerStep(),
      transferImageStep(),
      dockerhubLoginStep(),
      ghcrLoginStep(),
      // Starts each server's stack pull; start-compose-stack awaits it.
      setupServerFilesStep(),
      // Starts the WireGuard tunnel; configure-replication awaits it.
      haOpenReplicationPortsStep(),
      // Each db reads its wal-g role from this file on its first start.
      writeNodeRolesStep(),
      haWriteAcmeRolesStep(),
      haUpdateDnsStep(),
      // Restores on the primary only.
      restoreTlsStep(),
      haStartComposeStackStep(),
      waitAdminReadyStep(),
      auditDatabaseStep(),
      haWriteReplicationOverlayStep(),
      haConfigureReplicationStep(),
      haVerifyStreamingStep(),
      // Every tier's gates (same step names, same effects): they must precede
      // finalize-config, which persists status:'deployed'.
      verifyHealthStep(),
      verifyTlsReadyStep(),
      snapshotTlsStep(),
      setupBackupCronStep(),
      haFinalizeConfigStep(),
    ];
  }
  if (tier === 'k8s') {
    // Single-cluster k3s. deployK3s is a cohesive, internally state-gated
    // pipeline reused verbatim by k8s-ha's parallel fan-out, so it is wrapped
    // as ONE black-box step rather than cracked open (which would break the HA
    // per-cluster isolation and risk drift on a hardened path). Then the DNS
    // barrier (the probe below resolves the domain) and every tier's gates.
    return [
      k8sDeployClusterStep(),
      k8sUpdateDnsStep(),
      verifyHealthStep(),
      verifyTlsReadyStep(),
      snapshotTlsStep(),
    ];
  }
  if (tier === 'k8s-ha') {
    // Faithful decomposition of the (now removed) inlined deployK8sHA: every
    // top-level phase it ran, in order. The per-cluster deploy (deployK3s ×2)
    // and the hardened WireGuard replication transport + in-place reseed
    // (setupReplication) are invoked by the effects as BLACK BOXES; the
    // conditionals deployK8sHA ran inline (firewall on apiToken, managed-DNS on
    // domain/provider, the degraded warn/hard-gate) live inside the effects,
    // exactly as the compose-ha plan defers them. Replication step names
    // (configure-replication, verify-streaming) mirror compose-ha's.
    return [
      openStateBackendStep(),
      haK8sGenerateSshKeyStep(),
      haK8sUploadSshKeyStep(),
      haK8sProvisionClustersStep(),
      haK8sOpenReplicationFirewallStep(),
      haK8sConfigureReplicationStep(),
      haK8sVerifyStreamingStep(),
      haK8sCopyStandbyImageStep(),
      haK8sUpdateDnsStep(),
      // Every tier's gates, before the summary that calls the deploy complete.
      verifyHealthStep(),
      verifyTlsReadyStep(),
      snapshotTlsStep(),
      haK8sFinalizeStep(),
    ];
  }
  throw new Error(`planDeploy: unknown/unsupported tier ${tier}`);
}
