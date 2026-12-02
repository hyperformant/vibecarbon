import { describe, expect, it } from 'vitest';
import { readRepoFile } from '../../_shared/source-files.js';

// Guards the build args the CI image builder passes. They source from
// repo-level Actions variables seeded by `vibecarbon deploy` and `configure
// cicd` (seedBuildVars). One image runs in every environment, so every arg is
// a project-wide value the Dockerfile declares; what differs per environment
// (the public origin, analytics) the app fills in at request time.
describe('vibecarbon-build.yml build args', () => {
  const wf = readRepoFile('carbon/.github/workflows/vibecarbon-build.yml');
  const block = wf.slice(wf.indexOf('build-args: |'));
  const args = [
    ...block.matchAll(/^ {12}(VITE_[A-Z0-9_]+)=\$\{\{ vars\.(VITE_[A-Z0-9_]+) \}\}$/gm),
  ];

  it('passes the project-wide VITE args from repo vars', () => {
    expect(args.map((m) => m[1])).toEqual(['VITE_PROJECT_NAME', 'VITE_GITHUB_REPO_URL']);
    for (const m of args) expect(m[2], m[1]).toBe(m[1]);
  });

  it('passes only args the Dockerfile declares', () => {
    const dockerfile = readRepoFile('carbon/Dockerfile');
    for (const [, name] of args) expect(dockerfile, name).toMatch(new RegExp(`^ARG ${name}$`, 'm'));
  });
});
