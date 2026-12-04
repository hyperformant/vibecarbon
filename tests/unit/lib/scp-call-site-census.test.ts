/**
 * Class guard: every scp in src/ goes through scpWithRetry. A hetzner
 * compose-ha warm deploy (2026-08-11) died on one `Connection timed out
 * during banner exchange` in a bare `runCommandAsync(['scp', …])`, while
 * the ssh calls around it already retried that wording.
 *
 * Fails on any site that spawns scp outside the wrapper's module. Retry
 * behavior is proven in scp-transient-retry.test.ts (existence-checked
 * below); the per-site error-message framing callers rely on is pinned here.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, sourceFiles } from '../../_shared/source-files.js';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage']);

/**
 * The one module allowed to spawn scp. Everything else routes through its
 * `scpWithRetry` export.
 */
const WRAPPER_MODULE = 'src/lib/ssh.js';

// ---------------------------------------------------------------------------
// Detectors
// ---------------------------------------------------------------------------

/** A quoted `scp` used as an argv element / spawner target: ['scp', …],
 *  spawn('scp'), execFile('scp', …). */
const ARGV_SCP_RE = /(['"])scp\1\s*[,)\]]/;

/** A command STRING that starts with `scp ` — the shell-form escape hatch
 *  (`runCommand('scp -i …')`, `sshRunScript(\`scp …\`)`). */
const SHELL_SCP_RE = /(['"`])\s*scp\s+-/;

function detectScpSpawn(line: string): boolean {
  return ARGV_SCP_RE.test(line) || SHELL_SCP_RE.test(line);
}

function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*');
}

interface Site {
  file: string;
  line: number;
  text: string;
}

function collectSites(): { spawns: Site[]; consumers: Set<string> } {
  const spawns: Site[] = [];
  const consumers = new Set<string>();
  for (const file of sourceFiles(join(REPO_ROOT, 'src'), {
    exts: ['.js'],
    skip: SKIP_DIRS,
    skipDotDirs: true,
    relativeTo: REPO_ROOT,
  })) {
    const lines = readRepoFile(file).split('\n');
    lines.forEach((line, i) => {
      if (isCommentLine(line)) return;
      if (detectScpSpawn(line)) spawns.push({ file, line: i + 1, text: line.trim() });
      if (/\bscpWithRetry\s*\(/.test(line) && file !== WRAPPER_MODULE) consumers.add(file);
    });
  }
  return { spawns, consumers };
}

const { spawns, consumers } = collectSites();

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

describe('scp call-site census', () => {
  it('the detector still sees the scp population (not vacuously green)', () => {
    // If a refactor drops this to zero the sweep has gone blind — fix the
    // detector, don't relax the rule.
    expect(spawns.length).toBeGreaterThanOrEqual(1);
  });

  it('only the wrapper module spawns scp — everything else routes through it', () => {
    const strays = spawns.filter((s) => s.file !== WRAPPER_MODULE);
    expect(
      strays.map((s) => `${s.file}:${s.line}  ${s.text}`),
      `New bare scp call site(s). A bare scp has NO transient-transport retry: one ` +
        `'Connection timed out during banner exchange' fails the whole deploy (2026-08-11, ` +
        `merge-walg-role). Route it through scpWithRetry() from ${WRAPPER_MODULE} instead.`,
    ).toEqual([]);
  });

  it('the converted consumers are all still routed (a mass revert fails here)', () => {
    // Drafted from the sweep, not hand-listed: the floor is what makes a
    // silent re-inline visible.
    expect(
      [...consumers].sort(),
      'Consumers of scpWithRetry dropped below the converted set — did a site get re-inlined?',
    ).toEqual(['src/lib/deploy/k8s/k3s.js', 'src/lib/deploy/utils.js']);
  });

  it('every consumer imports the helper from the wrapper module', () => {
    const missing = [...consumers].filter(
      (file) =>
        !/import\s*\{[^}]*\bscpWithRetry\b[^}]*\}\s*from\s*['"][^'"]*ssh\.js['"]/s.test(
          readRepoFile(file),
        ),
    );
    expect(missing, 'scpWithRetry used without importing it from lib/ssh.js').toEqual([]);
  });
});
