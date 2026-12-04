/**
 * The k8s-ha standby's server types: what is on record for the standby side,
 * else what the standby location stocks for each role. A redeploy never
 * resizes or refuses an existing env, so a recorded type always wins unless
 * the operator asked for new sizes (`deploy -server-type`, which a running
 * pair never gets: the deploy wizard refuses it there).
 *
 * The deploy wizard (refusal and the skeleton save) and the k8s-ha fan-out
 * both resolve through `k8sStandbyTypes`, so the two always agree.
 */

import { resolvePair } from '../cli/resolve-primary.js';
import { haStandbyType } from '../sizing.js';

/**
 * The per-side record a k8s-ha deploy follows, from the env as it stood
 * before this deploy: each side's stack identity and region (only when both
 * sides carry a stack, the role mapping failover persists), and its recorded
 * master and db types (whether or not a stack exists yet: a first deploy that
 * failed after the skeleton save has types but no stack). The primary's
 * worker type is `ha.primary.workerServerType`; the standby's is
 * `ha.standbyWorkerSpec.serverType`, the one record failover brings the
 * standby's workers up from and `scale -type` updates. A failover swaps
 * `ha.primary` and `ha.standby` wholesale and moves the worker records with
 * them (failover-guard.js swapHaRoles), so the record follows the role.
 *
 * @param {object|undefined} envConfig
 * @returns {{primary: object, standby: object}|null} null when the env has no ha record
 */
export function haStacksFrom(envConfig) {
  const pair = resolvePair(envConfig);
  if (!pair) return null;
  const stacked = Boolean(pair.primary?.stack && pair.standby?.stack);
  const side = (record, workerServerType) => ({
    ...(stacked ? { stack: record.stack, region: record.region } : {}),
    ...(record?.masterServerType ? { masterServerType: record.masterServerType } : {}),
    ...(record?.dbServerType ? { dbServerType: record.dbServerType } : {}),
    ...(workerServerType ? { workerServerType } : {}),
  });
  return {
    primary: side(pair.primary, pair.primary?.workerServerType),
    standby: side(pair.standby, envConfig.ha.standbyWorkerSpec?.serverType),
  };
}

/**
 * The standby's master, db and worker types at `standbyRegion`.
 *
 * Each role: the recorded type (unless `requested`), else haStandbyType
 * (src/lib/sizing.js picks the stand-in). A null master or db means the
 * standby cannot be placed (the caller refuses); a null worker is reported as
 * `workerUnstocked` and left out; a role with no primary type stays
 * undefined. `newlySized` is true when master or db was resolved here, the
 * only time the deploy names the CPU class both sides run.
 *
 * @param {object} args
 * @param {object} args.Provider - a provider class
 * @param {string} args.standbyRegion
 * @param {{master?: string, db?: string, worker?: string}} args.primary
 * @param {{masterServerType?: string, dbServerType?: string, workerServerType?: string}} [args.recorded]
 * @param {boolean} [args.requested] - `deploy -server-type` given: ignore the record
 * @returns {{masterServerType: string|null|undefined, dbServerType: string|null|undefined,
 *   workerServerType: string|undefined, workerUnstocked: boolean, newlySized: boolean}}
 */
export function k8sStandbyTypes({ Provider, standbyRegion, primary, recorded = {}, requested }) {
  const record = requested ? {} : (recorded ?? {});
  const pick = (role, primaryType, recordedType) =>
    recordedType || haStandbyType(Provider, primaryType, standbyRegion, role);
  const worker = pick('worker', primary.worker, record.workerServerType);
  return {
    masterServerType: pick('master', primary.master, record.masterServerType),
    dbServerType: pick('db', primary.db, record.dbServerType),
    workerServerType: worker ?? undefined,
    workerUnstocked: worker === null,
    newlySized: !(record.masterServerType && record.dbServerType),
  };
}
