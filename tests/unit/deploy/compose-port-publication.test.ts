import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

// Regression guard: `ports: []` DOES NOT clear an inherited port publication.
//
// Compose concatenates `ports` across `-f` files, so an overlay's empty list
// keeps every base entry; `!reset null` removes it. Seven overlays once
// relied on `ports: []`, and one published an unauthenticated service on the
// host past Traefik and TLS.
//
// A sweep over every compose file in the repo, so a new overlay with
// `ports: []` fails here.

/** Every docker-compose file we ship, from both template roots. */
function composeFiles(): string[] {
  // A root that is absent (a partial checkout) is left out; the other still sweeps.
  const roots = [join(REPO_ROOT, 'carbon'), join(REPO_ROOT, 'services')].filter((root) =>
    existsSync(root),
  );
  return sourceFiles(roots, { skip: ['node_modules', 'dist'] })
    .filter((full) => /^docker-compose[\w.-]*\.ya?ml$/.test(basename(full)))
    .sort();
}

/** Overlay sites that deliberately drop an inherited publication. */
const RESET_SITES = [
  { file: 'services/observability/compose/docker-compose.prod.yml', service: 'grafana' },
  { file: 'services/observability/compose/docker-compose.prod.yml', service: 'prometheus' },
  { file: 'services/observability/compose/docker-compose.prod.yml', service: 'loki' },
  { file: 'services/n8n/compose/docker-compose.prod.yml', service: 'n8n' },
  { file: 'services/redis/compose/docker-compose.prod.yml', service: 'redis' },
  { file: 'services/metabase/compose/docker-compose.prod.yml', service: 'metabase' },
];

/**
 * Base publications each reset above is there to remove. If a base ever stops
 * publishing, the paired reset is dead weight and this table should shrink with
 * it — that keeps the guard from asserting something vacuous.
 *
 * grafana is deliberately absent: the observability base publishes prometheus
 * and loki but never grafana, so grafana's reset is defensive only.
 */
const LOAD_BEARING_BASE_PUBLICATIONS = [
  {
    file: 'services/observability/compose/docker-compose.yml',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal compose ${VAR:-default} placeholders
    published: ['${DEV_PROMETHEUS_PORT:-9190}:9090', '${DEV_LOKI_PORT:-3100}:3100'],
  },
  { file: 'services/n8n/compose/docker-compose.yml', published: ['5678:5678'] },
  { file: 'services/redis/compose/docker-compose.yml', published: ['6379:6379'] },
  { file: 'services/metabase/compose/docker-compose.yml', published: ['3001:3000'] },
];

describe('compose overlays clear inherited port publications with !reset, never []', () => {
  it('no compose file uses `ports: []` (it concatenates, it does not clear)', () => {
    const offenders: string[] = [];
    for (const file of composeFiles()) {
      const content = readFileSync(file, 'utf-8');
      content.split('\n').forEach((line, i) => {
        // Matches `ports: []` and `ports:  [ ]`, with or without a trailing comment.
        if (/^\s*ports:\s*\[\s*\]\s*(#.*)?$/.test(line)) {
          offenders.push(`${relative(REPO_ROOT, file)}:${i + 1}`);
        }
      });
    }
    expect(
      offenders,
      `\`ports: []\` does not remove an inherited publication — Compose concatenates the ` +
        `sequence across -f files, so the base file's ports survive into production. ` +
        `Use \`ports: !reset null\` instead. Offending sites:\n  ${offenders.join('\n  ')}`,
    ).toEqual([]);
  });

  it('every deliberate un-publish site uses `!reset null`', () => {
    for (const { file, service } of RESET_SITES) {
      const content = readRepoFile(file);
      // The service block runs to the next same-or-shallower-indent service key.
      const block = content.split(new RegExp(`^  ${service}:\\s*$`, 'm'))[1];
      expect(block, `${file} no longer defines a \`${service}\` service`).toBeDefined();
      const untilNextService = block.split(/\n {2}\w[\w-]*:\s*$/m)[0];
      expect(
        untilNextService,
        `${file} service \`${service}\` must clear its inherited ports with \`!reset null\``,
      ).toMatch(/ports:\s*!reset\s+null/);
    }
  });

  it('each reset still has a base publication to remove (guard is not vacuous)', () => {
    for (const { file, published } of LOAD_BEARING_BASE_PUBLICATIONS) {
      const content = readRepoFile(file);
      for (const mapping of published) {
        expect(
          content,
          `${file} no longer publishes ${mapping}; drop it from ` +
            'LOAD_BEARING_BASE_PUBLICATIONS (and re-check whether the paired reset is still needed)',
        ).toContain(mapping);
      }
    }
  });
});
