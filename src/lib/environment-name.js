/** The suffix an HA tier gives each side's stack: `<env>-primary`, `<env>-standby`. */
const HA_SIDE_SUFFIX = /-(primary|standby)$/;

/**
 * The operator's environment name for a stack name: HA tiers run
 * `<env>-primary` and `<env>-standby`, and every command takes the environment.
 * @param {string | null | undefined} stackName
 * @returns {string}
 */
export function environmentForStack(stackName) {
  return String(stackName ?? '').replace(HA_SIDE_SUFFIX, '');
}

/**
 * Why `name` cannot name an environment, or undefined when it can. An HA
 * environment `e2` gives its sides' stacks, servers and labels `e2-primary`
 * and `e2-standby`, so an environment called `e2-primary` would share them:
 * destroying either could take the other's servers, and every command would
 * read it as `e2` (environmentForStack).
 * @param {string} name
 * @returns {string | undefined}
 */
export function environmentNameProblem(name) {
  const side = HA_SIDE_SUFFIX.exec(name)?.[1];
  if (!side) return undefined;
  const base = name.slice(0, -side.length - 1);
  return (
    `"${name}" can't name an environment: an HA environment called "${base}" names its ` +
    `${side} side "${name}", so the two would share servers and labels, and destroying one ` +
    'could delete the other. Pick a name that does not end in -primary or -standby.'
  );
}
