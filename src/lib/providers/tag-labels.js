/**
 * Tag encoding and decoding for the providers that tag resources with plain
 * strings rather than key/value labels: DigitalOcean, Linode, Vultr and
 * Scaleway. A label `key: value` travels as the tag `key:value` (plainTag;
 * Linode's encodeLabel also caps the length with a hash suffix), and
 * decodeLabels turns such tags back into labels. Each provider module
 * re-exports these as encodeLabel, encodeLabels and decodeLabels, so
 * importers keep reading them from the provider.
 *
 * A tag is how destroy, the sweeps, the autoscaler and the name-claim guard
 * recognise a resource: tests/unit/providers/tag-encoding-corpus.test.ts
 * holds every provider's tags byte for byte.
 */

/**
 * A label as a tag string, `key:value`, with every character outside
 * letters, digits, `:`, `_` and `-` replaced by `-`. That is DigitalOcean's
 * tag charset, the narrowest of the four, so one encoding is valid on all
 * of them and the matchers behave alike. Scaleway's `AUTHORIZED_KEY=...`
 * instance-tag convention can never collide with it: `=` is not in the
 * charset.
 * @param {string} key
 * @param {string} value
 * @returns {string}
 */
export function plainTag(key, value) {
  return `${key}:${value}`.replace(/[^A-Za-z0-9:_-]/g, '-');
}

/**
 * A label map as a list of tags, one per entry, in the map's order.
 * @param {Object<string,string>} [labels]
 * @param {(key: string, value: string) => string} [encode] - the provider's
 *   encodeLabel when it is not plainTag (Linode's capped one)
 * @returns {string[]}
 */
export function encodeTags(labels = {}, encode = plainTag) {
  return Object.entries(labels).map(([k, v]) => encode(k, v));
}

/**
 * The one key this codebase tags resources with whose canonical (pre-encode)
 * form contains a character `encodeLabel` mangles — `/` becomes `-`, so
 * `cluster-autoscaler/node` round-trips through the wire as
 * `cluster-autoscaler-node`. `encodeLabel`'s mangling is lossy IN GENERAL
 * (any `-` on the wire is ambiguous between "was always a dash" and "was
 * some other disallowed character"), but within this codebase's known,
 * fixed tag-key set (see serverLabels/volumeLabels' consumers — destroy.js's
 * cleanup* policy functions and carbon-autoscaler's node-group selector) no
 * OTHER key is spelled `cluster-autoscaler-node` before encoding, so
 * un-mangling this one prefix back to its slash form is unambiguous here. A
 * future key that introduces its own `/` (or any other mangled character)
 * needs its own entry, or decodeLabels silently returns the wire-mangled key
 * instead of the original.
 * @type {Object<string,string>}
 */
const KNOWN_MANGLED_LABEL_KEYS = { 'cluster-autoscaler-node': 'cluster-autoscaler/node' };

/**
 * Decode a tag array back into a flat label map — the inverse of a
 * provider's encodeLabels for this codebase's known key set (see
 * KNOWN_MANGLED_LABEL_KEYS's doc for the one collision this does NOT attempt
 * to resolve generically). Splits each tag on its FIRST `:` — safe because
 * every value this codebase encodes (cluster/environment/project names,
 * `vibecarbon`, `static`, `worker-pool`, ...) is itself colon-free. Tags
 * that don't contain `:` (e.g. a plain tag added in a provider's console)
 * are skipped rather than guessed at.
 * @param {string[]|null} [tags]
 * @returns {Object<string,string>}
 */
export function decodeLabels(tags = []) {
  const out = {};
  for (const tag of tags || []) {
    const sep = tag.indexOf(':');
    if (sep === -1) continue;
    const wireKey = tag.slice(0, sep);
    out[KNOWN_MANGLED_LABEL_KEYS[wireKey] ?? wireKey] = tag.slice(sep + 1);
  }
  return out;
}

/**
 * The rows tagged with every label in `labels`, each label encoded as a tag
 * by the provider's own `encodeLabel`; all rows when `labels` is empty.
 * The listServersDetailed filter of all four: DigitalOcean passes the labels
 * its `tag_name` query did not already filter by.
 * @template {{tags?: string[]}} T
 * @param {T[]} rows
 * @param {Record<string, string>} labels
 * @param {(key: string, value: string) => string} encodeLabel
 * @returns {T[]}
 */
export function withAllTags(rows, labels, encodeLabel) {
  const wanted = Object.entries(labels).map(([k, v]) => encodeLabel(k, v));
  if (wanted.length === 0) return rows;
  return rows.filter((row) => wanted.every((tag) => (row.tags || []).includes(tag)));
}
