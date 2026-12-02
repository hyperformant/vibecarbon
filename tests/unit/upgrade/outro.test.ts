import { describe, expect, it } from 'vitest';
import { templateChange, upgradeNextSteps } from '../../../src/upgrade.js';

describe('upgrade: what the screen says about the template and what to do next', () => {
  it('a version change reads as an arrow', () => {
    expect(templateChange('0.40.0', '0.41.0')).toBe('0.40.0 → 0.41.0');
  });

  it('the same version on both sides does not point at itself', () => {
    const line = templateChange('0.41.0', '0.41.0');
    expect(line).toBe('0.41.0 (same version)');
    expect(line).not.toContain('→');
  });

  it('files written: says to look at the diff, commit and push', () => {
    const lines = upgradeNextSteps({ updated: 63, savedNew: [] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/git diff/);
    expect(lines[0]).toMatch(/commit and push/);
  });

  it('files parked as .upgrade-new: names each one and what to do with it', () => {
    const lines = upgradeNextSteps({ updated: 60, savedNew: ['a/b.yaml', 'c.json', 'd.sh'] });
    expect(lines[0]).toMatch(/^3 new versions are saved beside your files/);
    expect(lines[0]).toMatch(/delete the \.upgrade-new file:$/);
    expect(lines.slice(1, 4)).toEqual([
      '  a/b.yaml.upgrade-new',
      '  c.json.upgrade-new',
      '  d.sh.upgrade-new',
    ]);
    expect(lines.at(-1)).toMatch(/commit and push/);
  });

  it('a long list is cut at ten with a count of the rest', () => {
    const many = Array.from({ length: 13 }, (_, i) => `f${i}`);
    const lines = upgradeNextSteps({ updated: 0, savedNew: many });
    expect(lines).toContain('  and 3 more');
    expect(lines.filter((l) => l.endsWith('.upgrade-new'))).toHaveLength(10);
  });

  it('one parked file is singular', () => {
    expect(upgradeNextSteps({ updated: 0, savedNew: ['x'] })[0]).toMatch(/^1 new version is saved/);
  });

  it('nothing written: says nothing', () => {
    expect(upgradeNextSteps({ updated: 0, savedNew: [] })).toEqual([]);
  });
});
