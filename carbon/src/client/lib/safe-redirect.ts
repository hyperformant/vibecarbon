import type { useNavigate } from 'react-router';

/**
 * Validate a redirect URL is safe (not an open redirect): a path on this
 * site, or an absolute URL on this exact origin (the ForwardAuth bounce back
 * to an admin panel, which verify-role sends as `<origin>/admin/<name>/...`).
 */
export function getSafeRedirect(redirectParam: string | null): string {
  const fallback = '/dashboard';
  if (!redirectParam) return fallback;

  // A path, resolved the way the browser will: `/\evil.com` and `/<tab>/evil.com` are other origins.
  if (redirectParam.startsWith('/')) {
    try {
      const url = new URL(redirectParam, window.location.origin);
      if (url.origin === window.location.origin) return url.pathname + url.search + url.hash;
    } catch {
      // Invalid URL
    }
    return fallback;
  }

  // Absolute URLs: this origin only. Every admin panel is a path on it.
  try {
    if (new URL(redirectParam).origin === window.location.origin) return redirectParam;
  } catch {
    // Invalid URL
  }

  return fallback;
}

/**
 * Navigate to redirect target. Uses window.location for absolute URLs (an
 * admin panel, which the SPA does not serve) and react-router navigate for
 * relative paths.
 */
export function performRedirect(redirect: string, navigate: ReturnType<typeof useNavigate>) {
  if (leavesTheApp(redirect)) {
    window.location.href = redirect;
  } else {
    navigate(redirect, { replace: true });
  }
}

/**
 * True when `redirect` (already through getSafeRedirect) is the ForwardAuth
 * bounce back to an admin panel: only verify-role sends an absolute URL.
 * Only a super admin holding the ForwardAuth cookie gets through there;
 * sending anyone else back would bounce them to /login again, in a loop.
 */
export function leavesTheApp(redirect: string): boolean {
  return redirect.startsWith('http://') || redirect.startsWith('https://');
}
