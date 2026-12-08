import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Scalar renders the API reference. On localhost it also shows its own
// toolbar (Share, Generate SDK, Deploy), a popup inviting the developer to
// its hosting beta, and an AI chat, unless the configuration turns them off.
// A project's docs page is not the place for another product's promotion, so
// every file that renders the reference must turn both off.
//
// shortcut: this reads source text, not the rendered page; replace it with a
// render check if a Scalar configuration ever moves into a shared helper.

const SRC = join(import.meta.dirname, '../../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('the API reference', () => {
  const rendering = sourceFiles(SRC).filter((f) =>
    /@scalar\/(hono-)?api-reference/.test(readFileSync(f, 'utf8'))
  );

  it('is rendered by the server route and the client page', () => {
    expect(rendering.map((f) => relative(SRC, f)).sort()).toEqual([
      'client/pages/ApiDocs.tsx',
      'server/index.ts',
    ]);
  });

  it.each(rendering.map((f) => [relative(SRC, f), f]))(
    '%s turns off the vendor toolbar, invitation and AI chat',
    (_name, file) => {
      const source = readFileSync(file, 'utf8');
      expect(source).toMatch(/showDeveloperTools:\s*'never'/);
      expect(source).toMatch(/agent:\s*\{\s*disabled:\s*true\s*\}/);
    }
  );
});
