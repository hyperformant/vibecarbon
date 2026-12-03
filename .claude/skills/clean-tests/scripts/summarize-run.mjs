#!/usr/bin/env node
/**
 * Turns one vitest run into numbers a later run can be compared with.
 *
 *   node summarize-run.mjs --results run.json [--coverage coverage-summary.json] [--tests tests.jsonl] [--label before]
 *   node summarize-run.mjs --compare before.summary.json after.summary.json
 *   node summarize-run.mjs --self-test
 *
 * --results is vitest's JSON reporter output (--reporter=json --outputFile=...).
 * --coverage is the json-summary coverage report (--coverage.reporter=json-summary).
 * --tests writes one line per test case: { id, file, name, status, ms }, the
 * list the classification works from. The summary prints as JSON on stdout.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Counts, runtime and per-test rows from a vitest JSON report. */
export function summarize(report, coverage = null, cwd = process.cwd()) {
  const tests = [];
  // The run's own start covers collection and setup, which per-file times miss.
  let first = report.startTime ?? Infinity;
  let last = 0;
  for (const file of report.testResults ?? []) {
    first = Math.min(first, file.startTime ?? Infinity);
    last = Math.max(last, file.endTime ?? 0);
    const rel = relative(cwd, file.name);
    for (const a of file.assertionResults ?? []) {
      const name = [...(a.ancestorTitles ?? []), a.title].join(' > ');
      tests.push({ id: `${rel} > ${name}`, file: rel, name, status: a.status, ms: a.duration ?? 0 });
    }
  }
  const count = (s) => tests.filter((t) => t.status === s).length;
  const pct = (k) => coverage?.total?.[k]?.pct ?? null;
  return {
    summary: {
      files: (report.testResults ?? []).length,
      tests: tests.length,
      passed: count('passed'),
      failed: count('failed'),
      skipped: count('skipped') + count('pending'),
      todo: count('todo'),
      wallSeconds: last > 0 && first < Infinity ? Math.round((last - first) / 100) / 10 : null,
      coverage: coverage
        ? { lines: pct('lines'), statements: pct('statements'), functions: pct('functions'), branches: pct('branches') }
        : null,
    },
    tests,
  };
}

/** Before/after rows for the report, with the change in each. */
export function compare(before, after) {
  const rows = [];
  const add = (label, b, a) => rows.push({ label, before: b, after: a, change: typeof b === 'number' && typeof a === 'number' ? Math.round((a - b) * 10) / 10 : null });
  for (const k of ['tests', 'passed', 'failed', 'skipped', 'wallSeconds']) add(k, before[k], after[k]);
  for (const k of ['lines', 'branches', 'functions', 'statements']) add(`coverage ${k} %`, before.coverage?.[k] ?? null, after.coverage?.[k] ?? null);
  return rows;
}

function selfTest() {
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`self-test: ${msg}`);
  };
  const report = {
    testResults: [
      {
        name: '/r/tests/a.test.ts',
        startTime: 1000,
        endTime: 3500,
        assertionResults: [
          { ancestorTitles: ['suite'], title: 'works', status: 'passed', duration: 5 },
          { ancestorTitles: [], title: 'skipped one', status: 'skipped' },
          { ancestorTitles: ['suite'], title: 'breaks', status: 'failed', duration: 7 },
        ],
      },
    ],
  };
  const cov = { total: { lines: { pct: 80 }, statements: { pct: 79 }, functions: { pct: 70 }, branches: { pct: 60 } } };
  const { summary, tests } = summarize(report, cov, '/r');
  assert(summary.tests === 3 && summary.passed === 1 && summary.failed === 1 && summary.skipped === 1, 'counts');
  assert(summary.wallSeconds === 2.5, 'wall time');
  assert(tests[0].id === 'tests/a.test.ts > suite > works', 'test id');
  assert(summary.coverage.lines === 80, 'coverage');
  const rows = compare(summary, { ...summary, passed: 3, coverage: { ...summary.coverage, lines: 78.5 } });
  assert(rows.find((r) => r.label === 'passed').change === 2, 'compare counts');
  assert(rows.find((r) => r.label === 'coverage lines %').change === -1.5, 'compare coverage');
  console.log('self-test: ok');
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
}

function main(argv) {
  if (argv.includes('--self-test')) return selfTest();
  if (argv.includes('--compare')) {
    const [b, a] = argv.slice(argv.indexOf('--compare') + 1);
    const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
    console.log(JSON.stringify(compare(read(b), read(a)), null, 2));
    return;
  }
  const results = arg(argv, '--results');
  if (!results) throw new Error('summarize-run: --results <vitest json> is required; see --self-test and the header');
  const coveragePath = arg(argv, '--coverage');
  const { summary, tests } = summarize(
    JSON.parse(readFileSync(results, 'utf8')),
    coveragePath ? JSON.parse(readFileSync(coveragePath, 'utf8')) : null,
  );
  const testsOut = arg(argv, '--tests');
  if (testsOut) writeFileSync(testsOut, `${tests.map((t) => JSON.stringify(t)).join('\n')}\n`);
  console.log(JSON.stringify({ label: arg(argv, '--label'), ...summary }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
