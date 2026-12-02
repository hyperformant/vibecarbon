/**
 * A Secret manifest the CLI rendered (secretManifest,
 * src/lib/deploy/k8s/secret-apply.js), read back the way a pod reads it: each
 * `data` value decoded from base64. One document; split a multi-document
 * stdin first.
 *
 * As strict as the apiserver, which decodes standard base64 only: the `+/`
 * alphabet, padded. Node's decoder also takes url-safe and unpadded text, so
 * a renderer that drifted to either would otherwise read back fine here and
 * be refused by every cluster.
 */
import { load } from 'js-yaml';

const STANDARD_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function secretValues(manifest: string): Record<string, string> {
  const doc = load(manifest) as { data?: Record<string, string> | null };
  return Object.fromEntries(
    Object.entries(doc.data ?? {}).map(([key, value]) => {
      if (typeof value !== 'string' || !STANDARD_BASE64.test(value)) {
        throw new Error(`${key} is not standard padded base64, which is all the apiserver decodes`);
      }
      return [key, Buffer.from(value, 'base64').toString('utf8')];
    }),
  );
}
