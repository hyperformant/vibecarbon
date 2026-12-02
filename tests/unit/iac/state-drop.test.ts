/**
 * dropResourcesByUrn leaves no reference to a resource it takes out.
 * `pulumi stack import` refuses a snapshot with a dangling one, and the Vultr
 * pre-refresh prune (vultr-gone-resources.js) imports what this returns.
 * `dependencies` and `propertyDependencies` are held through the prune's own
 * wiring test (vultr-gone-prune-wiring.test.ts); these are the other three.
 */
import { describe, expect, it } from 'vitest';
import { dropResourcesByUrn } from '../../../src/lib/iac/state-drop.js';

const P = 'urn:pulumi:app-prod::app::';
const STACK = `${P}pulumi:pulumi:Stack::app-prod`;
const VPC = `${P}vultr:index/vpc:Vpc::network`;
const IP = `${P}vultr:index/reservedIp:ReservedIp::ingress`;
const MASTER = `${P}vultr:index/instance:Instance::master`;
const res = (urn: string, more: Record<string, unknown> = {}) => ({ urn, custom: true, ...more });
const stateOf = (...resources: Record<string, unknown>[]) => ({
  version: 3,
  deployment: { resources: [res(STACK), ...resources] as Record<string, unknown>[] },
});
const byUrn = (state: { deployment: { resources: Record<string, unknown>[] } }, urn: string) =>
  state.deployment.resources.find((r) => r.urn === urn) as Record<string, unknown>;

describe('dropResourcesByUrn', () => {
  it('drops a deletedWith that names a removed resource, and keeps one that does not', () => {
    const state = stateOf(
      res(VPC, { parent: STACK }),
      res(IP, { parent: STACK }),
      res(MASTER, { parent: STACK, deletedWith: IP }),
      res(`${P}vultr:index/instance:Instance::db`, { parent: STACK, deletedWith: VPC }),
    );
    const { deployment, removed } = dropResourcesByUrn(state, [IP]);
    expect(removed).toEqual([IP]);
    expect(byUrn(deployment as never, MASTER)).not.toHaveProperty('deletedWith');
    expect(byUrn(deployment as never, `${P}vultr:index/instance:Instance::db`).deletedWith).toBe(
      VPC,
    );
    expect(JSON.stringify(deployment)).not.toContain(IP);
  });

  it("moves a child to the removed resource's surviving parent, through a chain, or drops the parent", () => {
    const CHILD = `${P}vultr:index/reservedIp:ReservedIp$vultr:index/firewallRule:FirewallRule::rule`;
    const GRANDCHILD = `${CHILD}-note`;
    const ORPHAN = `${P}vultr:index/sSHKey:SSHKey::key`;
    const ROOTLESS = `${P}vultr:index/firewallGroup:FirewallGroup::group`;
    const state = stateOf(
      res(IP, { parent: STACK }),
      res(CHILD, { parent: IP }),
      // Its parent and that parent's parent are both removed.
      res(GRANDCHILD, { parent: CHILD }),
      res(ROOTLESS),
      res(ORPHAN, { parent: ROOTLESS }),
      res(MASTER, { parent: STACK }),
    );
    const { deployment, removed } = dropResourcesByUrn(state, [IP, CHILD, ROOTLESS]);
    expect(removed).toEqual([IP, CHILD, ROOTLESS]);
    expect(byUrn(deployment as never, GRANDCHILD).parent).toBe(STACK);
    expect(byUrn(deployment as never, ORPHAN)).not.toHaveProperty('parent');
    expect(byUrn(deployment as never, MASTER).parent).toBe(STACK);
  });

  it('drops a pending operation on a removed resource, and keeps the others', () => {
    const state = stateOf(res(IP, { parent: STACK }), res(MASTER, { parent: STACK }));
    (state.deployment as Record<string, unknown>).pending_operations = [
      { resource: { urn: IP, type: 'x' }, type: 'creating' },
      { resource: { urn: MASTER, type: 'x' }, type: 'updating' },
    ];
    const left = dropResourcesByUrn(state, [IP]).deployment as {
      deployment: { pending_operations: unknown[] };
    };
    expect(left.deployment.pending_operations).toEqual([
      { resource: { urn: MASTER, type: 'x' }, type: 'updating' },
    ]);
    // The input is not changed.
    expect((state.deployment as Record<string, unknown>).pending_operations).toHaveLength(2);
  });
});
