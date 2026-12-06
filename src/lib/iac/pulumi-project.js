/**
 * The Pulumi project, which scopes state keys
 * (`.pulumi/stacks/<project>/<stack>.json`), is the carbon8 project's
 * name, so projects sharing a state bucket never adopt each other's stacks.
 * Required, never defaulted: a fallback would read a different key than the
 * deploy wrote and take the create-or-orphan paths. Its own module so
 * k3s-token.js names the project without loading the Pulumi runtime.
 * Why: docs/decisions/2026-08-15-the-pulumi-project-is-the-carbon8-project-name.md
 *
 * @param {{ projectName?: unknown }} [options]
 * @returns {string}
 */
export function requirePulumiProject(options) {
  const name = options?.projectName;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error(
      'iac: options.projectName is required: Pulumi state keys are scoped per project ' +
        '(.pulumi/stacks/<projectName>/<stack>.json). Pass the carbon8 projectName from ' +
        'projectConfig; a defaulted name would read a different key than the deploy wrote.',
    );
  }
  return name.trim();
}
