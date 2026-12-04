import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

/**
 * The scale's reconcile starts the add-on job on the new server; it carries
 * the scale's attempt id so the job's files name the run that started it.
 */
describe('the scale reconcile on the new server', () => {
  const src = readRepoFile('src/scale.js');

  it("the new server's reconcile runs with the scale's attempt id", () => {
    expect(src).toMatch(
      /startComposeStack\(newIp, sshKeyPath, projectName, \{\s*\.\.\.services,\s*attemptId: ctx\.attemptId/,
    );
  });
});
