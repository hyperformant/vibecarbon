/**
 * A Secret manifest the CLI rendered (secretManifest,
 * src/lib/deploy/k8s/secret-apply.js), read back the way a pod reads it: each
 * `data` value decoded from base64. One document; split a multi-document
 * stdin first.
 */
import { load } from 'js-yaml';

export function secretValues(manifest: string): Record<string, string> {
  const doc = load(manifest) as { data?: Record<string, string> | null };
  return Object.fromEntries(
    Object.entries(doc.data ?? {}).map(([key, value]) => [
      key,
      Buffer.from(value, 'base64').toString('utf8'),
    ]),
  );
}
