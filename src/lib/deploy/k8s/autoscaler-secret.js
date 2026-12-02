import { secretManifest } from './secret-apply.js';

/**
 * The kube-system/carbon-autoscaler-config Secret the cluster autoscaler reads
 * its provider token and node-group config from, as the manifest every Secret
 * the CLI renders has (secretManifest), so the token and the config stay off
 * argv. Deploy (applyK3sManifests, through applySecrets) and scale's bounds
 * re-patch both write it server-side (SECRET_APPLY_ARGV, secret-apply.js), so
 * no value lands in a last-applied annotation, and each writes every key,
 * with the provider's `k8sAutoscalerEnv()`: a key one of them left out would
 * leave the Secret, and the provider reads them all.
 *
 * @param {{ token: string, configJson: string, env?: Record<string, string> }} secret
 *   env: the operator variables the in-cluster provider reads besides the
 *   token, each written under its own name after config.json
 *   (BaseProvider.k8sAutoscalerEnv)
 * @returns {string}
 */
export function carbonAutoscalerSecretYaml({ token, configJson, env = {} }) {
  return secretManifest(
    'carbon-autoscaler-config',
    { token, 'config.json': configJson, ...env },
    'kube-system',
  );
}
