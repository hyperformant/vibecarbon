import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, sourceFiles } from '../../_shared/source-files.js';

// Regression guard: a systemd unit installed by cloud-init must be STARTED,
// not merely enabled.
//
// `enable` only arms a unit for the NEXT boot, and k8s nodes are not rebooted:
// a unit that guards a whole-life invariant and is only enabled never runs.
// master-init.sh once installed a watchdog for the Hetzner Floating IP that
// way, so nothing put the address back when networkd flushed it, while every
// node stayed Ready and kubectl looked clean. (That watchdog is gone:
// networkd owns the address now, tests/unit/deploy/hand-added-address-census.test.ts.)
// _private-net-guard.sh is the shape to copy: enable THEN restart.
//
// SCOPE. Only carbon/cloud-init/, where units are installed during boot and
// nothing later starts them. Deliberately NOT the deploy-time units:
// bundle.js's `${projectName}.service` (reconcile.sh runs `docker compose up`
// immediately before, so the stack is already running and the unit is purely
// reboot persistence) and wireguard.js's vibecarbon-wg0.service (the deploy
// brings wg0 up live in the same run). Their invariant is established by the
// deploy itself, not by the unit.
const cloudInitRoot = join(REPO_ROOT, 'carbon/cloud-init');

function cloudInitFiles(): string[] {
  return sourceFiles(cloudInitRoot, { exts: ['.sh', '.yaml', '.yml'] }).sort();
}

describe('cloud-init starts the units it installs', () => {
  it('every `systemctl enable` either uses --now or is followed by an explicit start/restart', () => {
    const offenders: string[] = [];
    for (const file of cloudInitFiles()) {
      const lines = readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, i) => {
        // Skip comments — several blocks discuss `systemctl enable` in prose.
        if (/^\s*#/.test(line)) return;
        const enable = line.match(/systemctl\s+enable\s+(.*)$/);
        if (!enable) return;
        if (/--now/.test(enable[1])) return;
        // Unit name = first token that is not a flag.
        const unit = enable[1]
          .split(/\s+/)
          .find((tok) => tok && !tok.startsWith('-') && tok !== '||' && tok !== 'true');
        if (!unit) return;
        // A start/restart of the same unit within the next few lines counts.
        const followedByStart = lines
          .slice(i + 1, i + 5)
          .some((next) =>
            new RegExp(`systemctl\\s+(start|restart)\\s+(--\\S+\\s+)*${unit}`).test(next),
          );
        if (!followedByStart) {
          offenders.push(`${relative(REPO_ROOT, file)}:${i + 1} — ${unit}`);
        }
      });
    }
    expect(
      offenders,
      '`systemctl enable` only arms a unit for the NEXT boot. These nodes are not ' +
        'rebooted, so a unit that guards a whole-life invariant never runs. Use ' +
        '`enable --now`, or start it explicitly on the next line:\n  ' +
        offenders.join('\n  '),
    ).toEqual([]);
  });
});
