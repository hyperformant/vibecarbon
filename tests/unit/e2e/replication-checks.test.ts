/**
 * Unit tests for the pure parts of the independent replication verification
 * checks — the query/command builders, marker-id generation, and psql-output
 * classification. These are the pieces a broken replication run leans on to
 * produce a correct verdict + actionable diagnostics, so they're worth pinning
 * down without a live cluster. We deliberately do NOT fake SSH round-trips.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { DB_CONTAINER, DB_POD } from '../../../src/lib/deploy/db-workload.js';
import { createTempDir } from '../../_shared/temp-dir.js';
import {
  buildCreateMarkerSql,
  buildDropProbeTableSql,
  buildLogDiagCommand,
  buildMarkerId,
  buildPsqlCommand,
  extractPgHbaRejectIps,
  hasStreamingState,
  parseIsInRecovery,
  parseReplicationStates,
  REPL_PROBE_TABLE,
  resolveHaDbIps,
  sshExecFailureKind,
} from '../../e2e/checks/replication.js';

describe('buildMarkerId', () => {
  it('produces an id containing only [A-Za-z0-9-] from arbitrary input', () => {
    const id = buildMarkerId('run/12:34.abc', 'verify-deploy', 1_700_000_000_000);
    expect(id).toMatch(/^[A-Za-z0-9-]+$/);
  });

  it('strips SQL-hostile characters so a single-quoted literal cannot break out', () => {
    const id = buildMarkerId("x'; DROP TABLE users;--", 'verify-scale', 1);
    expect(id).not.toContain("'");
    expect(id).not.toContain(';');
    expect(id).not.toContain(' ');
    expect(id).toMatch(/^[A-Za-z0-9-]+$/);
  });

  it('is deterministic for the same inputs and encodes the timestamp', () => {
    expect(buildMarkerId('abc', 'failover-continuity', 42)).toBe(
      buildMarkerId('abc', 'failover-continuity', 42),
    );
    expect(buildMarkerId('abc', 'failover-continuity', 42)).toContain('-42');
  });

  it('truncates the timestamp to an integer', () => {
    expect(buildMarkerId('r', 's', 12.9)).toContain('-12');
  });
});

describe('buildPsqlCommand', () => {
  it('uses docker compose exec for compose-ha and cds into the project dir', () => {
    const cmd = buildPsqlCommand('compose-ha', 'acme', 'SELECT 1');
    expect(cmd).toContain('cd /opt/acme');
    expect(cmd).toContain('docker compose exec -T db psql -U postgres -d postgres -tAc');
    expect(cmd).toContain('"SELECT 1"');
  });

  it('uses kubectl exec into the db pod for k8s-ha', () => {
    const cmd = buildPsqlCommand('k8s-ha', 'acme', 'SELECT 1');
    expect(cmd).toContain('KUBECONFIG=/etc/rancher/k3s/k3s.yaml');
    expect(cmd).toContain(`kubectl exec -n vibecarbon ${DB_POD} -c ${DB_CONTAINER}`);
    expect(cmd).toContain('psql -U postgres -d postgres -tAc');
    expect(cmd).not.toContain('docker compose');
  });

  it('wraps the SQL in double quotes (single-quoted marker literals stay intact)', () => {
    const sql = `SELECT id FROM ${REPL_PROBE_TABLE} WHERE id = 'e2e-run-step-1'`;
    const cmd = buildPsqlCommand('compose-ha', 'p', sql);
    expect(cmd).toContain(`"${sql}"`);
  });
});

describe('buildLogDiagCommand', () => {
  it('greps compose db logs for replication/pg_hba and tails 20 lines', () => {
    const cmd = buildLogDiagCommand('compose-ha', 'acme');
    expect(cmd).toContain('docker compose logs');
    expect(cmd).toContain('tail -20');
    expect(cmd).toMatch(/grep -iE '[^']*pg_hba[^']*'/);
  });

  it('greps k8s pod logs for replication/pg_hba', () => {
    const cmd = buildLogDiagCommand('k8s-ha', 'acme');
    expect(cmd).toContain(`kubectl logs -n vibecarbon ${DB_POD} -c ${DB_CONTAINER}`);
    expect(cmd).toContain('tail -20');
  });
});

describe('buildCreateMarkerSql', () => {
  it('creates the probe table, enables RLS, and inserts the marker — one batch, RLS before the write', () => {
    const sql = buildCreateMarkerSql('e2e-run-step-1');
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${REPL_PROBE_TABLE}`);
    expect(sql).toContain(`ALTER TABLE public.${REPL_PROBE_TABLE} ENABLE ROW LEVEL SECURITY`);
    expect(sql).toContain(`INSERT INTO public.${REPL_PROBE_TABLE}`);
    expect(sql).toContain("VALUES ('e2e-run-step-1')");
    // RLS must land before the INSERT in the batch so the table is never
    // observably unprotected at any point after creation — this is what
    // makes the probe comply with the deploy-time RLS audit
    // (src/lib/deploy/rls-audit.js) like any customer table would.
    expect(sql.indexOf('ENABLE ROW LEVEL SECURITY')).toBeLessThan(sql.indexOf('INSERT INTO'));
  });
});

describe('buildDropProbeTableSql', () => {
  it('drops the probe table outright, not just a row', () => {
    expect(buildDropProbeTableSql()).toBe(`DROP TABLE IF EXISTS public.${REPL_PROBE_TABLE};`);
  });
});

describe('parseIsInRecovery', () => {
  it('maps t/true to true and f/false to false', () => {
    expect(parseIsInRecovery('t')).toBe(true);
    expect(parseIsInRecovery(' t \n')).toBe(true);
    expect(parseIsInRecovery('true')).toBe(true);
    expect(parseIsInRecovery('f')).toBe(false);
    expect(parseIsInRecovery('false')).toBe(false);
  });

  it('returns null for empty/unparseable/absent output', () => {
    expect(parseIsInRecovery('')).toBeNull();
    expect(parseIsInRecovery('   ')).toBeNull();
    expect(parseIsInRecovery('psql: could not connect')).toBeNull();
    expect(parseIsInRecovery(null)).toBeNull();
    expect(parseIsInRecovery(undefined)).toBeNull();
  });
});

describe('parseReplicationStates / hasStreamingState', () => {
  it('parses one state per non-empty line, lowercased', () => {
    expect(parseReplicationStates('streaming')).toEqual(['streaming']);
    expect(parseReplicationStates('STREAMING\ncatchup\n')).toEqual(['streaming', 'catchup']);
    expect(parseReplicationStates('')).toEqual([]);
    expect(parseReplicationStates(null)).toEqual([]);
  });

  it('detects a streaming row', () => {
    expect(hasStreamingState(['catchup', 'streaming'])).toBe(true);
    expect(hasStreamingState(['catchup'])).toBe(false);
    expect(hasStreamingState([])).toBe(false);
  });
});

describe('sshExecFailureKind', () => {
  it('exit 255 is ssh itself, whatever it said', () => {
    expect(sshExecFailureKind(255)).toBe('ssh-transport');
  });

  it('no exit status (killed at the time limit) is transport-shaped too', () => {
    expect(sshExecFailureKind(null)).toBe('ssh-transport');
    expect(sshExecFailureKind(undefined)).toBe('ssh-transport');
  });

  it('any other exit is the remote command (psql, docker, kubectl)', () => {
    // psql exits 1 or 2 on SQL errors; ssh relays the remote status verbatim,
    // even when its text reads like a connection problem.
    expect(sshExecFailureKind(1)).toBe('remote');
    expect(sshExecFailureKind(2)).toBe('remote');
  });
});

describe('extractPgHbaRejectIps', () => {
  it('pulls the quoted host IP out of a pg_hba reject line', () => {
    const log =
      'FATAL:  no pg_hba.conf entry for host "10.0.1.7", user "replicator", database "postgres", no encryption';
    expect(extractPgHbaRejectIps(log)).toEqual(['10.0.1.7']);
  });

  it('dedupes and captures multiple / IPv6 source IPs', () => {
    const log = [
      'no pg_hba.conf entry for host "10.0.1.7", user "r"',
      'no pg_hba.conf entry for host "10.0.1.7", user "r"',
      'no pg_hba.conf entry for host "fd00::1", user "r"',
    ].join('\n');
    expect(extractPgHbaRejectIps(log).sort()).toEqual(['10.0.1.7', 'fd00::1']);
  });

  it('returns [] when there is no pg_hba reject', () => {
    expect(extractPgHbaRejectIps('LOG: replication connection authorized')).toEqual([]);
    expect(extractPgHbaRejectIps('')).toEqual([]);
    expect(extractPgHbaRejectIps(null)).toEqual([]);
  });
});

describe('resolveHaDbIps', () => {
  let dir: string;

  beforeEach(() => {
    dir = createTempDir('repl-resolve-');
  });

  const write = (obj: unknown) =>
    writeFileSync(join(dir, '.vibecarbon.json'), JSON.stringify(obj), 'utf-8');

  it('prefers the nested ha.primary/ha.standby masterIp block', () => {
    write({
      environments: {
        prod: {
          ha: {
            primary: { masterIp: '1.1.1.1' },
            standby: { masterIp: '2.2.2.2' },
          },
        },
      },
    });
    expect(resolveHaDbIps(dir, 'prod')).toEqual({ primaryIp: '1.1.1.1', standbyIp: '2.2.2.2' });
  });

  it('reads compose-ha by the stacks ha.primary / ha.standby name, not by name or order', () => {
    const servers = [
      { ip: '9.9.9.9', name: 'standby', stack: 'prod-standby' },
      { ip: '8.8.8.8', name: 'primary', stack: 'prod-primary' },
    ];
    write({
      environments: {
        prod: {
          deployMode: 'compose-ha',
          region: 'nbg1',
          secondaryRegion: 'hel1',
          ha: {
            enabled: true,
            primary: { stack: 'prod-standby' },
            standby: { stack: 'prod-primary' },
          },
          servers,
        },
      },
    });
    expect(resolveHaDbIps(dir, 'prod')).toEqual({ primaryIp: '9.9.9.9', standbyIp: '8.8.8.8' });
  });

  it('servers[] names alone are no pair: nulls, never a guess', () => {
    write({
      environments: {
        prod: {
          region: 'nbg1',
          secondaryRegion: 'hel1',
          servers: [
            { ip: '9.9.9.9', name: 'standby' },
            { ip: '8.8.8.8', name: 'primary' },
          ],
        },
      },
    });
    expect(resolveHaDbIps(dir, 'prod')).toEqual({ primaryIp: null, standbyIp: null });
  });

  it('returns nulls when config is missing or the env is absent', () => {
    expect(resolveHaDbIps(dir, 'prod')).toEqual({ primaryIp: null, standbyIp: null });
    write({ environments: { other: { ha: { primary: { masterIp: 'x' } } } } });
    expect(resolveHaDbIps(dir, 'prod')).toEqual({ primaryIp: null, standbyIp: null });
  });
});
