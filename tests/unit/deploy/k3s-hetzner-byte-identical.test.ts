/**
 * M3 Task 2 — Hetzner byte-identical pin.
 *
 * The k8s pipeline's static-IP + image literals (`10.0.1.1`/`10.0.1.2`
 * registry refs, `ubuntu-26.04` node image) became data driven by
 * `infraOutputs.masterPrivateIp`/`dbPrivateIp` and the new
 * `ProviderClass.OS_IMAGE` static — required because DigitalOcean's VPC
 * can't pin private IPs the way Hetzner's Pulumi program does. THE
 * NON-NEGOTIABLE this file proves: Hetzner's rendered artifacts stay
 * byte-identical, because Hetzner's program still exports the SAME static
 * `'10.0.1.1'`/`'10.0.1.2'` outputs and every refactored call site defaults
 * to those exact values when a caller (deployK3s, in production) doesn't
 * pass them explicitly.
 *
 * `tests/fixtures/k3s-hetzner-ca-config.json` was captured by calling the
 * PRE-refactor `renderCarbonAutoscalerConfig` (commit 16b683e, before this
 * task's changes) with the real `HetznerProvider` class and the same
 * Hetzner-shaped args used below — see task-2-report.md for the capture
 * command. This is a fixture DIFF, not a re-assertion of field-by-field
 * shape (that's k3s-render-ca-config.test.ts's job) — a single byte
 * anywhere in the rendered document (including the embedded cloud-init
 * script) fails this test.
 *
 * RE-CAPTURED 2026-08-05 (private-NIC guard): worker-init.sh gained the
 * guard, so the embedded `cloudInit` changed by design. The invariants this
 * file exists for are unaffected — Hetzner still exports the same static
 * 10.0.1.1/10.0.1.2, and the `image`/`tagPrefix` assertions below are
 * independent of the stored bytes. Re-capture deliberately on an intended
 * template change; never to make a red test go green.
 *
 * RE-CAPTURED 2026-08-20 (apt dpkg-lock timeout): worker-init.sh traded its
 * `fuser` lock-poll loop for `apt-get -o DPkg::Lock::Timeout=300` (see
 * src/lib/deploy/apt.js), so the embedded `cloudInit` changed by design
 * again. Same reasoning as above — the static-IP invariants this file
 * exists to prove are untouched; the diff is confined to the removed loop
 * and the two apt-get lines.
 *
 * RE-CAPTURED 2026-10-22 (k3s system images from the ghcr mirror, ruling
 * D3): worker-init.sh's registries.yaml heredoc gained the system-image
 * alias mirror from _k3s-system-image-mirror.yaml and its k3s agent install
 * gained --disable-default-registry-endpoint; the embedded `cloudInit` diff is
 * confined to those lines.
 * RE-CAPTURED 2026-11-04 (boot speed): worker-init.sh dropped its apt
 * update/install and the `_m a` mark, and asks for its private-NIC lease at the
 * first retry instead of the sixth; the embedded `cloudInit` diff is confined
 * to those lines.
 *
 * RE-CAPTURED 2026-11-05 (Kubernetes 1.37): the k3s version in the embedded
 * worker script, nothing else.
 *
 * RE-CAPTURED 2026-11-13 (container signals): the embedded worker script
 * gained the `_container-signals.sh` snippet; `cloudInit` is the only field
 * that changed.
 *
 * RE-CAPTURED 2026-11-15 (stable IPv6 flow label): the embedded worker script
 * gained the `_stable-flowlabel.sh` snippet; `cloudInit` is the only field
 * that changed.
 * RE-CAPTURED 2026-11-15 (host reporter): the embedded worker script gained
 * the `_host-reporter.sh` snippet after the k3s install
 * (tests/unit/deploy/host-reporter-census.test.ts); `cloudInit` is the only
 * field that changed.
 * RE-CAPTURED 2026-11-15 (reporter bounds): the embedded reporter gained
 * --request-timeout=30s on both kubectl calls and TimeoutStartSec=120;
 * `cloudInit` is the only field that changed.
 * RE-CAPTURED 2026-11-17 (db node from the worker script): db-init.sh went,
 * the database node loads worker-init.sh as the db role, and the embedded
 * worker script's comments say so. Comment lines are the whole diff; every
 * line that runs is unchanged.
 * RE-CAPTURED 2026-12-02 (comments are not sent): the embedded worker script
 * lost its comment-only and blank lines outside heredocs (stripShellComments),
 * 25,583 bytes to 16,218; `cloudInit` is the only field that changed, and
 * bash parses it to the same program (tests/unit/iac/cloud-init-strip.test.ts).
 * RE-CAPTURED 2026-12-02 (host firewall off on every provider): the embedded
 * worker script gained the four lines of `_host-firewall-off.sh` before the
 * container-signals snippet; `cloudInit` is the only field that changed.
 * RE-CAPTURED 2026-12-02 (shared boot blocks): registries.yaml is written by
 * `_k3s-registries.sh` from `REGISTRY_IP=10.0.1.1` (an unquoted heredoc, same
 * file content), the install retry loop is `_k3s-install.sh`'s `k3s_install`
 * function (same command, unlabelled log lines), and the address wait is
 * `_hetzner-node-ips.sh`, which adds the master's "may not be attached" line to
 * the FATAL path; `cloudInit` is the only field that changed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

const H = vi.hoisted(() => ({
  lastBuildLocalImageOptions: null as Record<string, unknown> | null,
}));

// buildAppImage delegates to buildLocalImage (src/lib/deploy/image.js) for
// the actual `docker build` shell-out — mocked here so the pin exercises
// ONLY buildAppImage's own contribution (the options it passes), without
// needing a real Dockerfile/docker daemon.
vi.mock('../../../src/lib/deploy/image.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    buildLocalImage: vi.fn(async (_projectDir: string, options: Record<string, unknown>) => {
      H.lastBuildLocalImageOptions = options;
      return {
        tag: `${options.tagPrefix ?? 'vibecarbon-local'}/proj:abc1234-20260101000000`,
        gitSha: 'abc1234',
        isDirty: false,
      };
    }),
  };
});

const { renderCarbonAutoscalerConfig, buildAppImage } = await import(
  '../../../src/lib/deploy/k8s/k3s.js'
);
const { HetznerProvider } = await import('../../../src/lib/providers/hetzner.js');

const fixturePath = join(REPO_ROOT, 'tests/fixtures/k3s-hetzner-ca-config.json');

describe('M3 Task 2 — Hetzner byte-identical pin', () => {
  beforeEach(() => {
    H.lastBuildLocalImageOptions = null;
  });

  it('renderCarbonAutoscalerConfig(HetznerProvider) is byte-identical to the pre-refactor fixture, with or without an explicit masterPrivateIp', async () => {
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf-8'));
    // Re-stringify (not a raw read) so the comparison is immune to the
    // fixture file's own trailing newline / formatting — the DOCUMENT is
    // what's pinned, not incidental file bytes.
    const expected = JSON.stringify(fixture, null, 2);

    const args = {
      k3sVersion: 'v1.37.2+k3s1',
      k3sToken: 'deadbeefcafe1234567890abcdef',
      clusterName: 'acme-prod',
      environment: 'prod',
      providerId: 'hetzner',
      ProviderClass: HetznerProvider,
      region: 'nbg1',
      workerServerType: 'cx23',
      minWorkers: 1,
      maxWorkers: 4,
    };

    // Production shape: deployK3s never passes masterPrivateIp when
    // infraOutputs lacks it (pre-M3 persisted state) — the renderer's own
    // '10.0.1.1' default must still produce this exact document.
    expect(await renderCarbonAutoscalerConfig(args)).toBe(expected);

    // Production shape (post-M3): deployK3s DOES pass masterPrivateIp,
    // sourced from infraOutputs.masterPrivateIp — Hetzner's program exports
    // the same static '10.0.1.1', so passing it explicitly must produce
    // IDENTICAL bytes to the implicit-default path above.
    expect(await renderCarbonAutoscalerConfig({ ...args, masterPrivateIp: '10.0.1.1' })).toBe(
      expected,
    );

    // The image field specifically — the literal this task's refactor
    // touched most directly (was hardcoded 'ubuntu-26.04', now
    // ProviderClass.OS_IMAGE).
    expect(JSON.parse(expected).nodeGroups['worker-pool'].image).toBe('ubuntu-26.04');
  });

  it('buildAppImage names no registry; the Hetzner registry ref is still 10.0.1.1:5000', async () => {
    // The build now starts before the cluster exists, so it tags for no
    // registry (buildLocalImage's vibecarbon-local default) and
    // deliverAppImage retags it with the master's private IP. Hetzner's
    // program exports the static 10.0.1.1, so the ref the pods run is the
    // same bytes as before.
    const built = await buildAppImage('/tmp/proj', 'proj', false, undefined);
    expect(H.lastBuildLocalImageOptions?.tagPrefix).toBeUndefined();
    const { registryImageTag } = await import('../../../src/lib/deploy/k8s/image-delivery.js');
    expect(registryImageTag(built.tag, '10.0.1.1')).toBe(
      '10.0.1.1:5000/proj:abc1234-20260101000000',
    );
  });
});
