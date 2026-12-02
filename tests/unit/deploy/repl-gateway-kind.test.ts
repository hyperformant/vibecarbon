/**
 * The k8s repl-gateway is a Deployment (HA-correctness Task 7, H5).
 *
 * It used to be a bare Pod. Nothing recreates a bare Pod: a node drain or an
 * eviction removed it for good and replication stopped until the next deploy,
 * and its immutable spec forced a delete-and-recreate on every role-swapped
 * redeploy. A one-replica Deployment is recreated by its controller and takes
 * a changed relay direction through a plain `kubectl apply`.
 *
 * What must not change with it: `hostNetwork: true` and the primary's relay to
 * 127.0.0.1:5433. Security #234 bound the db hostPort to loopback
 * (buildDbHostPortPatch), and this hostNetwork gateway is its only consumer.
 * `strategy: Recreate`, because two hostNetwork socat relays on one node cannot
 * both bind the gateway port, so a surge pod would crash-loop.
 */
import { loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  REPL_GATEWAY_APPLY_SHELL,
  renderReplGatewayManifest,
} from '../../../src/lib/deploy/k8s/ha/index.js';
import { readRepoFile } from '../../_shared/source-files.js';

const MANIFEST = readRepoFile('carbon/k8s/base/repl-gateway/repl-gateway.yaml');
const SRC = readRepoFile('src/lib/deploy/k8s/ha/index.js');

// biome-ignore lint/suspicious/noExplicitAny: parsed YAML
type Doc = any;
const docs = (text: string) => (loadAll(text) as Doc[]).filter(Boolean);
const gateway = (text: string) => docs(text).find((d) => d.metadata?.name === 'repl-gateway');

describe('repl-gateway manifest: a one-replica Deployment', () => {
  it('is a Deployment with one replica, never a bare Pod', () => {
    const gw = gateway(MANIFEST);
    expect(gw.kind).toBe('Deployment');
    expect(gw.spec.replicas).toBe(1);
    expect(docs(MANIFEST).some((d) => d.kind === 'Pod')).toBe(false);
  });

  it('recreates rather than surges: two relays on one node cannot share the port', () => {
    expect(gateway(MANIFEST).spec.strategy).toEqual({ type: 'Recreate' });
  });

  it('its selector matches its pod template', () => {
    const gw = gateway(MANIFEST);
    expect(gw.spec.selector.matchLabels).toEqual({ app: 'repl-gateway' });
    expect(gw.spec.template.metadata.labels).toMatchObject(gw.spec.selector.matchLabels);
  });

  it('keeps the pod spec: hostNetwork, pinned to the db node, socat relay', () => {
    const pod = gateway(MANIFEST).spec.template.spec;
    expect(pod.hostNetwork).toBe(true);
    expect(pod.nodeSelector).toEqual({ dedicated: 'db' });
    expect(pod.tolerations).toContainEqual(
      expect.objectContaining({ key: 'dedicated', value: 'db', effect: 'NoSchedule' }),
    );
    expect(pod.containers[0].args).toEqual(['__RELAY_LISTEN__', '__RELAY_TARGET__']);
  });

  it('the rendered primary relays to the loopback-bound db hostPort', () => {
    const out = gateway(
      renderReplGatewayManifest({ template: MANIFEST, role: 'primary', nodePrivateIp: '10.0.1.2' }),
    );
    expect(out.kind).toBe('Deployment');
    expect(out.spec.template.spec.containers[0].args[1]).toBe('TCP:127.0.0.1:5433');
  });
});

describe('repl-gateway apply: the controller replaces pods; the CLI deletes none', () => {
  it('no immutability fallback is left in the apply path', () => {
    expect(SRC).not.toMatch(/Forbidden: pod updates may not change fields/);
  });

  it('every apply is a plain apply of the manifest on stdin, with no pod delete', () => {
    expect(REPL_GATEWAY_APPLY_SHELL).toBe('kubectl apply -f -');
    // Both apply paths (deploy bring-up, post-resize re-establish) use it, and
    // no other gateway apply or delete is spelled anywhere.
    expect(SRC.match(/REPL_GATEWAY_APPLY_SHELL\]/g)).toHaveLength(2);
    expect(SRC).not.toMatch(/delete pod repl-gateway/);
    expect(SRC.match(/'kubectl apply -f -'/g)).toHaveLength(1);
  });

  it('the post-resize bounce restarts the Deployment', () => {
    expect(SRC).toContain('rollout restart deployment/repl-gateway -n vibecarbon');
  });
});
