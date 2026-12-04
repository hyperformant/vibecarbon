# 2026-12-02: The five provider classes say each shared thing once (#680)

A refactor: no provider sends or answers anything it did not before. The tag
encoding is written once in `tag-labels.js` (`plainTag`, `encodeTags`), and
Linode passes its capped encoder to the same walk. The cloud-init budget
(600 s) and the firewall port sets are declared once in `base.js`.
`conventionalStandbyRegion` is one base method over each provider's
`STANDBY_PAIRS` and `STANDBY_LAST_RESORT`. `listNetworks` and
`listLoadBalancers` are base methods on Hetzner, DigitalOcean and Linode.
Hetzner's page walks go through one private wrapper, the object storage
modules no longer re-export the bucket name helpers, `getProvider` is built
on `getProviderClass`, and `providers/index.js` uses `isK8sTier` from the
tier registry.

**Why:** a similarity survey found the same lines in four or five provider
files: the tag expression four times, the 600 s budget five times beside a
stale 180 s default, the port sets five times, the standby walk five times.
A value written five times gets changed in four. `src` is 210 lines shorter.

**Do not undo:**

- A tag is how destroy, the sweeps and the autoscaler recognise a resource
  as ours. A tag that differs from the recording by one byte is a tag no
  live resource carries, and those resources keep billing. Never edit
  `tests/unit/fixtures/tag-encoding-corpus.json` to make a change pass.
- `WG_PORT` in `base.js` is declared there and held equal to
  `deploy/wireguard.js` by a test. Importing it would put `ssh.js`,
  `command.js` and the `which` package on the path the autoscaler loads at
  start. Its image installs five packages, `which` is not one, and the
  autoscaler would stop at `ERR_MODULE_NOT_FOUND`.
- Scaleway's port sets are built with `Number` from the shared ones. Its API
  lists and takes ports as numbers, and a set of strings would stop
  recognising the operator's rules on 22 and 6443.
- Vultr's and Scaleway's `listNetworks` and `listLoadBalancers` stay their
  own. They answer `[]` once any read came back with an HTTP error, where
  the base answers the pages already read. Making the five agree changes
  what destroy and the autoscaler see after a failed read, and is its own
  decision.

**Guard:** in `tests/unit/providers/`: `tag-encoding-corpus.test.ts` (408
key and value pairs per provider, recorded from the code before the move),
`provider-constants.test.ts`, `conventional-standby-region.test.ts` (every
region of every provider), `list-networks-load-balancers.test.ts` and
`hetzner-page-walks.test.ts`. `tests/unit/autoscaler/image-ref.test.ts`
checks that every package the autoscaler loads at start is installed in its
image.
