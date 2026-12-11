import { afterEach, describe, expect, it } from 'vitest';
import { getSafeRedirect, leavesTheApp } from '@/lib/safe-redirect';

const jsdomLocation = window.location;

function setLocation(href: string) {
  Object.defineProperty(window, 'location', {
    value: new URL(href),
    writable: true,
    configurable: true,
  });
}

afterEach(() => {
  Object.defineProperty(window, 'location', { value: jsdomLocation, configurable: true });
});

describe('getSafeRedirect', () => {
  it('keeps a path on this site', () => {
    setLocation('https://example.com/login');
    expect(getSafeRedirect('/settings')).toBe('/settings');
    expect(getSafeRedirect('/admin/users?tab=2#top')).toBe('/admin/users?tab=2#top');
  });

  it('keeps the ForwardAuth bounce back to an admin panel on this origin', () => {
    setLocation('https://example.com/login');
    const back = 'https://example.com/admin/grafana/d/x';
    expect(getSafeRedirect(back)).toBe(back);
  });

  it('SECURITY: refuses every other origin, a name below this host included', () => {
    setLocation('https://example.com/login');
    for (const target of [
      'https://grafana.example.com/',
      'https://evil.com/',
      'https://example.com.evil.com/',
      'http://example.com/admin/grafana',
      'https://example.com:8443/',
      '//evil.com/',
      '/\\evil.com',
      '/\\/evil.com',
      '\\\\evil.com',
      '/\t/evil.com',
      '/\n/evil.com',
      '/\t\\evil.com',
      'javascript:alert(1)',
    ]) {
      expect(getSafeRedirect(target)).toBe('/dashboard');
    }
  });
});

describe('leavesTheApp', () => {
  it('is true only for an absolute URL, which the SPA does not serve', () => {
    expect(leavesTheApp('https://example.com/admin/grafana')).toBe(true);
    expect(leavesTheApp('/admin/dashboard')).toBe(false);
  });
});
