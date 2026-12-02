import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DotenvValueError,
  dotenvLineKey,
  dotenvValueProblem,
  encodeDotenvValue,
  formatDotenvLine,
  parseDotenv,
  readEnvFiles,
} from '../../../src/lib/dotenv.js';
import { readRepoFile } from '../../_shared/source-files.js';
import { createTempDir } from '../../_shared/temp-dir.js';

describe('encodeDotenvValue grammar', () => {
  it('emits bare values for the safe alphabet', () => {
    expect(encodeDotenvValue('K', '')).toBe('');
    expect(encodeDotenvValue('K', 'abc+/=')).toBe('abc+/=');
    expect(encodeDotenvValue('K', 'https://x.y:8443/z@v,1%')).toBe('https://x.y:8443/z@v,1%');
    expect(encodeDotenvValue('K', 'eyJ.abc.def-_')).toBe('eyJ.abc.def-_');
  });
  it('double-quotes spaces, #, single quotes, unicode and newlines', () => {
    expect(encodeDotenvValue('K', 'with space')).toBe('"with space"');
    expect(encodeDotenvValue('K', 'has#hash')).toBe('"has#hash"');
    expect(encodeDotenvValue('K', "it's")).toBe('"it\'s"');
    expect(encodeDotenvValue('K', 'émoji ✓')).toBe('"émoji ✓"');
    expect(encodeDotenvValue('K', 'line1\nline2')).toBe('"line1\\nline2"');
    expect(encodeDotenvValue('K', ' lead and trail ')).toBe('" lead and trail "');
    expect(encodeDotenvValue('K', 'semi;colon*star!bang?q&amp')).toBe(
      '"semi;colon*star!bang?q&amp"',
    );
  });
  it('single-quotes values holding ", backslash or $', () => {
    expect(encodeDotenvValue('K', 'say "hi"')).toBe('\'say "hi"\'');
    expect(encodeDotenvValue('K', 'back\\slash')).toBe("'back\\slash'");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal .env value/output asserted verbatim, not a JS template
    expect(encodeDotenvValue('K', 'cost $5 and ${X}')).toBe("'cost $5 and ${X}'");
  });
  it('refuses the unrepresentable, naming key and reason but never the value', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['PW', `both ' and "`, /single quote/],
      ['PW', "quote ' and $X", /single quote/],
      ['PW', 'nl\nand "q"', /newline/],
      ['PW', 'tab\there', /control character/],
      ['PW', 'cr\r', /control character/],
      ['VITE_PUBLIC_URL', 'https://x/$y', /Vite/],
    ];
    for (const [key, value, reason] of cases) {
      expect(dotenvValueProblem(key, value)).toMatch(reason);
      let err: unknown;
      try {
        encodeDotenvValue(key, value);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(DotenvValueError);
      expect((err as DotenvValueError).key).toBe(key);
      expect((err as Error).message).toContain(key);
      expect((err as Error).message).not.toContain(value);
    }
  });
  it('accepts every representable value with a null problem', () => {
    expect(dotenvValueProblem('K', "it's")).toBeNull();
    expect(dotenvValueProblem('K', 'a $b')).toBeNull();
    expect(dotenvValueProblem('K', 42)).toBeNull();
  });
  it('formatDotenvLine joins key and encoded value', () => {
    expect(formatDotenvLine('A', 'x y')).toBe('A="x y"');
  });
});

describe('parseDotenv / readEnvFiles', () => {
  it('parses through util.parseEnv semantics', () => {
    const text = 'export A=1\n# c\nB="two words"\nC=\'lit $X\'\nD=bare # comment\n\nE=\n';
    expect(parseDotenv(text)).toEqual({ A: '1', B: 'two words', C: 'lit $X', D: 'bare', E: '' });
    expect(parseDotenv('')).toEqual({});
    expect(parseDotenv(undefined)).toEqual({});
  });
  it('reads a CRLF file exactly like the LF one (no \\r left on any value)', () => {
    // A Windows-edited .env.local once parsed as EMPTY under the old reader
    // (dotenv-parsers-parity.test.ts, retired 2026-09-20). util.parseEnv
    // strips the \r for bare, "double" and 'single' values alike.
    const lf = 'A=1\nB="two"\nC=\'lit $X\'\nD=x y\n';
    expect(parseDotenv('A=1\r\nB="two"\r\n')).toEqual({ A: '1', B: 'two' });
    expect(parseDotenv(lf.replace(/\n/g, '\r\n'))).toEqual(parseDotenv(lf));
    expect(parseDotenv(lf)).toEqual({ A: '1', B: 'two', C: 'lit $X', D: 'x y' });
  });
  it('round-trips everything the encoder accepts', () => {
    const values = [
      '',
      'plain',
      'with space',
      'has#hash',
      "it's",
      'say "hi"',
      'back\\slash',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal .env value asserted verbatim, not a JS template
      'a $b ${c}',
      'l1\nl2',
      'é ✓',
      ' pad ',
    ];
    const text = values.map((v, i) => formatDotenvLine(`K${i}`, v)).join('\n');
    const parsed = parseDotenv(text);
    values.forEach((v, i) => {
      expect(parsed[`K${i}`]).toBe(v);
    });
  });
  it('layers .env.local over .env and skips missing files', () => {
    const dir = createTempDir('dotenv-');
    expect(readEnvFiles(dir)).toEqual({});
    writeFileSync(join(dir, '.env'), 'A=1\nB=from-env\n');
    writeFileSync(join(dir, '.env.local'), 'B=from-local\nC=3\n');
    expect(readEnvFiles(dir)).toEqual({ A: '1', B: 'from-local', C: '3' });
  });
});

describe('dotenvLineKey', () => {
  // Every form of one assignment Node's parser reads. A line filter that knows
  // fewer of them leaves a key in a file it meant to take it out of.
  const ASSIGNS = ['A=1', 'export A=1', '  A=1', '\tA=1', 'A =1', 'A = 1', 'export  A = 1'];
  it.each(ASSIGNS)('names the key the parser reads from %j', (line) => {
    expect(Object.keys(parseDotenv(line))).toEqual(['A']);
    expect(dotenvLineKey(line)).toBe('A');
  });
  it.each(['', '# A=1', '  # A=1', 'A:1', 'export A', 'no assignment here'])(
    'names no key in %j, as the parser reads none',
    (line) => {
      expect(parseDotenv(line)).toEqual({});
      expect(dotenvLineKey(line)).toBeUndefined();
    },
  );
});

describe('template copy is byte-identical', () => {
  it('carbon/scripts/lib/dotenv.js === src/lib/dotenv.js', async () => {
    expect(readRepoFile('carbon/scripts/lib/dotenv.js')).toBe(readRepoFile('src/lib/dotenv.js'));
  });
});
