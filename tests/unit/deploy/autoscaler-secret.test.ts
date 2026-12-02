import { describe, expect, it } from 'vitest';
import { carbonAutoscalerSecretYaml } from '../../../src/lib/deploy/k8s/autoscaler-secret.js';
import { secretManifest } from '../../../src/lib/deploy/k8s/secret-apply.js';
import { secretValues } from '../../_shared/secret-manifest.js';
import { readRepoFile } from '../../_shared/source-files.js';

describe('carbonAutoscalerSecretYaml', () => {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

  it('is the kube-system Secret, each value base64 under data on its own line', () => {
    const configJson = JSON.stringify({ nodeGroups: [{ name: 'worker-pool' }] }, null, 2);
    expect(carbonAutoscalerSecretYaml({ token: 't"k', configJson })).toBe(
      [
        'apiVersion: v1',
        'kind: Secret',
        'metadata:',
        '  name: carbon-autoscaler-config',
        '  namespace: kube-system',
        'type: Opaque',
        'data:',
        `  token: "${b64('t"k')}"`,
        `  config.json: "${b64(configJson)}"`,
      ].join('\n'),
    );
  });

  it("writes each of the provider's autoscaler env entries as its own key, after config.json", () => {
    const configJson = '{"nodeGroups":{}}';
    const env = {
      SCALEWAY_DEFAULT_PROJECT_ID: '11111111-2222-3333-4444-555555555555',
      OTHER_ID: 'a"b',
    };
    const yaml = carbonAutoscalerSecretYaml({ token: 'tok', configJson, env });
    expect(secretValues(yaml)).toEqual({ token: 'tok', 'config.json': configJson, ...env });
    expect(Object.keys(secretValues(yaml))).toEqual([
      'token',
      'config.json',
      'SCALEWAY_DEFAULT_PROJECT_ID',
      'OTHER_ID',
    ]);
  });

  it('with no env, or an empty one, is byte-identical to the two-key Secret', () => {
    const args = { token: 'tok', configJson: '{"a":1}' };
    const twoKeys = carbonAutoscalerSecretYaml(args);
    expect(Object.keys(secretValues(twoKeys))).toEqual(['token', 'config.json']);
    expect(carbonAutoscalerSecretYaml({ ...args, env: {} })).toBe(twoKeys);
  });

  it('is the one renderer every Secret the CLI applies has', () => {
    const args = { token: 'tok', configJson: '{"a":1}', env: { X: 'y' } };
    expect(carbonAutoscalerSecretYaml(args)).toBe(
      secretManifest(
        'carbon-autoscaler-config',
        { token: 'tok', 'config.json': '{"a":1}', X: 'y' },
        'kube-system',
      ),
    );
  });

  it('both writers build it here: deploy and the scale re-patch', async () => {
    for (const f of ['src/lib/deploy/k8s/k3s.js', 'src/scale.js']) {
      const src = readRepoFile(`${f}`);
      expect(src, f).toContain('carbonAutoscalerSecretYaml({');
      expect(src, f).not.toContain("'  name: carbon-autoscaler-config',");
    }
  });
});
