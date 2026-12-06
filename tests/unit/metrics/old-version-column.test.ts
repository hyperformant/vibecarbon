/**
 * A results db written before the product's rename (2026-12-06) names the
 * run's version column after the old product. E2EDb renames it on open. Run
 * 47698244512 lost its perf table update to this: the leg ran on a commit
 * from before the rename and the publish job read its db with main's code.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestRun } from '../../_shared/e2e-db-seed.js';
import { E2EDb } from '../../e2e/metrics/db.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'old-version-column-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('a results db from before the rename', () => {
  it('opens, keeps its run and its version, and takes a new run', () => {
    const path = join(dir, 'e2e.db');
    const old = new Database(path);
    old.exec(`CREATE TABLE runs (
      id TEXT PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT, git_sha TEXT,
      git_branch TEXT, vibecarbon_version TEXT, overall_status TEXT DEFAULT 'running',
      machine_info TEXT)`);
    old
      .prepare('INSERT INTO runs (id, started_at, vibecarbon_version) VALUES (?, ?, ?)')
      .run('before', '2026-12-06T20:32:15Z', '0.56.0');
    old.close();

    // Twice: the second open finds the column already renamed.
    for (const _ of [1, 2]) {
      const db = new E2EDb(path);
      expect(db.getRunDetails('before')?.run.carbon8_version).toBe('0.56.0');
      expect(db.getRunDetails(createTestRun(db))?.run.carbon8_version).toBe('0.0.0');
      db.close();
    }
  });
});
