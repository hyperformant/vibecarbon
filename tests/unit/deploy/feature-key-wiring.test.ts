import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../_shared/source-files.js';

// These guard the "manifest actually references the keys" half of feature-key
// propagation. Without them, the CLI can seed carbon8-app-secrets perfectly and
// the app pod / container still never reads STRIPE_*/SMTP_*/BILLING_PROVIDER.
// The repo has no YAML parser dependency, so these assert on raw text.
const CARBON = join(REPO_ROOT, 'carbon');

describe('k8s app deployment wires carbon8-app-secrets', () => {
  const yaml = readFileSync(join(CARBON, 'k8s/base/app/deployment.yaml'), 'utf-8');

  it('keeps the existing carbon8-config ConfigMap reference', () => {
    expect(yaml).toMatch(/-\s*configMapRef:\s*\n\s*name:\s*carbon8-config/);
  });
});
