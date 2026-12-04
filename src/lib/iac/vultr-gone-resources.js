/**
 * The Vultr resources a `pulumi refresh` cannot drop when they are gone,
 * found before it so they can be dropped first: terraform-provider-vultr
 * v2.27.1 reads a resource as gone only when the error holds one exact
 * phrase, and for these types Vultr's 404 says something else.
 *
 * Only an HTTP 404 with the type's own wording counts; any other answer leaves
 * the resource for the refresh to read (./gone-resources.js). The census
 * (tests/unit/iac/vultr-gone-resources-census.test.ts) classifies every Vultr
 * type a program declares. Once the provider's Read matches, move the type's
 * fixture to VULTR_READ_PRUNES. VultrProvider.STATE_GONE_PROBES is this list.
 * Why: docs/decisions/2026-11-27-vultr-stacks-drop-what-vultr-has-already-deleted-before.md
 */

/** Pulumi type tokens (`vultr.<Class>.__pulumiType`). */
const INSTANCE = 'vultr:index/instance:Instance';
const VPC = 'vultr:index/vpc:Vpc';
const FIREWALL_RULE = 'vultr:index/firewallRule:FirewallRule';

/** A Vultr API id: a uuid, or a firewall rule's number. Anything else is never put in a path. */
const SAFE_ID = /^[A-Za-z0-9-]+$/;

/** A string state field, from outputs first (what the provider last read), then inputs. */
const field = (r, key) => {
  for (const side of [r?.outputs, r?.inputs]) {
    const value = side?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
};

/** `/<collection>/<id>` for a resource whose state id is its API id, else null. */
const byId = (collection) => (r) =>
  typeof r?.id === 'string' && SAFE_ID.test(r.id) ? `${collection}/${r.id}` : null;

/**
 * A firewall rule's path: its state id is the rule's number
 * (resourceVultrFirewallRuleCreate's `d.SetId(strconv.Itoa(rule.ID))`), and
 * its group is `firewallGroupId`. An imported one may carry
 * `<group>,<rule>` (resourceVultrFirewallRuleImport). A rule under a group
 * that is gone answers the same 404 (measured), so it reads as gone too.
 * @param {{id?: string, inputs?: object, outputs?: object}} r
 * @returns {string|null}
 */
function firewallRulePath(r) {
  if (typeof r?.id !== 'string') return null;
  let group = field(r, 'firewallGroupId');
  let rule = r.id;
  const comma = r.id.indexOf(',');
  if (comma !== -1) {
    group = r.id.slice(0, comma);
    rule = r.id.slice(comma + 1);
  }
  if (!group || !SAFE_ID.test(group) || !/^\d+$/.test(rule)) return null;
  return `/firewalls/${group}/rules/${rule}`;
}

/**
 * The types the refresh cannot drop: how to GET one by id, the provider
 * Read's phrase (which Vultr's 404 does not contain), and Vultr's own
 * not-found wording for it.
 * @type {Readonly<Record<string, import('./gone-resources.js').GoneProbe>>}
 */
export const VULTR_GONE_PROBES = Object.freeze({
  [INSTANCE]: {
    path: byId('/instances'),
    readLooksFor: 'invalid instance ID',
    notFound: /^instance not found\.?$/i,
  },
  [VPC]: {
    path: byId('/vpcs'),
    readLooksFor: 'Invalid VPC ID',
    notFound: /^VPC not found\.?$/i,
  },
  [FIREWALL_RULE]: {
    path: firewallRulePath,
    readLooksFor: 'Firewall rule ID not found',
    notFound: /^firewall rule not found\.?$/i,
  },
});

/**
 * The types whose provider Read already drops a 404 from state, with the
 * phrase it looks for (Vultr's 404 body contains it).
 * @type {Readonly<Record<string, string>>}
 */
export const VULTR_READ_PRUNES = Object.freeze({
  'vultr:index/firewallGroup:FirewallGroup': '"status":404',
  'vultr:index/sSHKey:SSHKey': 'Invalid ssh key',
});
