import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  orgInviteEmail,
  paymentFailedEmail,
  subscriptionConfirmEmail,
} from '../../../carbon/src/server/emails/templates.js';

// PROJECT_DISPLAY_NAME in the templates stays a {{placeholder}} until create.

describe('orgInviteEmail', () => {
  const params = {
    inviterName: 'Bob',
    organizationName: 'Acme Corp',
    role: 'ADMIN',
    loginUrl: 'https://app.example.com/login',
  };

  it('returns correct subject with org name', () => {
    const { subject } = orgInviteEmail(params);
    expect(subject).toContain('Acme Corp');
  });

  it('contains inviter name', () => {
    const { html } = orgInviteEmail(params);
    expect(html).toContain('Bob');
  });

  it('contains organization name', () => {
    const { html } = orgInviteEmail(params);
    expect(html).toContain('Acme Corp');
  });

  it('contains role', () => {
    const { html } = orgInviteEmail(params);
    expect(html).toContain('ADMIN');
  });

  it('contains login URL as link', () => {
    const { html } = orgInviteEmail(params);
    expect(html).toContain('href="https://app.example.com/login"');
  });

  it('escapes HTML in the inviter and organization names', () => {
    const { html } = orgInviteEmail({
      ...params,
      inviterName: '<script>alert(1)</script>',
      organizationName: 'Acme <b>Corp</b> & Co',
    });
    // The raw injection is neutralized...
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<b>Corp</b>');
    // ...and rendered as escaped entities instead.
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Acme &lt;b&gt;Corp&lt;/b&gt; &amp; Co');
  });
});

describe('subscriptionConfirmEmail', () => {
  it('returns correct subject with plan name', () => {
    const { subject } = subscriptionConfirmEmail({
      planName: 'Pro',
      amount: '$79.00',
      interval: 'month',
    });
    expect(subject).toBe('Subscription confirmed: Pro plan');
  });

  it('includes plan name in body', () => {
    const { html } = subscriptionConfirmEmail({
      planName: 'Startup',
      amount: '$19.00',
      interval: 'month',
    });
    expect(html).toContain('Startup');
  });

  it('includes amount and interval', () => {
    const { html } = subscriptionConfirmEmail({
      planName: 'Pro',
      amount: '$79.00',
      interval: 'month',
    });
    expect(html).toContain('$79.00');
    expect(html).toContain('month');
  });

  it('renders no trial notice (trials were deferred from the product)', () => {
    const { html } = subscriptionConfirmEmail({
      planName: 'Pro',
      amount: '$79.00',
      interval: 'month',
    });
    expect(html).not.toContain('free trial');
    expect(html).not.toContain('trial');
  });

  it('uses personalized greeting when userName provided', () => {
    const { html } = subscriptionConfirmEmail({
      userName: 'Dana',
      planName: 'Pro',
      amount: '$79.00',
      interval: 'month',
    });
    expect(html).toContain('Hi Dana,');
  });

  it('escapes HTML in the user name', () => {
    const { html } = subscriptionConfirmEmail({
      userName: '<img src=x onerror=alert(1)>',
      planName: 'Pro',
      amount: '$79.00',
      interval: 'month',
    });
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('paymentFailedEmail', () => {
  const params = {
    planName: 'Pro',
    billingUrl: 'https://app.example.com/settings/billing',
  };

  it('returns correct subject', () => {
    const { subject } = paymentFailedEmail(params);
    expect(subject).toBe('Payment failed for your {{PROJECT_DISPLAY_NAME}} subscription');
  });

  it('contains plan name', () => {
    const { html } = paymentFailedEmail(params);
    expect(html).toContain('Pro');
  });

  it('contains billing URL as link', () => {
    const { html } = paymentFailedEmail(params);
    expect(html).toContain('href="https://app.example.com/settings/billing"');
  });

  it('uses personalized greeting when userName provided', () => {
    const { html } = paymentFailedEmail({ ...params, userName: 'Eve' });
    expect(html).toContain('Hi Eve,');
  });

  it('uses generic greeting without userName', () => {
    const { html } = paymentFailedEmail(params);
    expect(html).toContain('Hi,');
  });

  it('escapes HTML in the plan name', () => {
    const { html } = paymentFailedEmail({
      ...params,
      planName: 'Pro<script>alert(1)</script>',
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('Pro&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

// ============================================================================
// DRIFT GUARDS: pin the real carbon/ source.
// ============================================================================

describe('drift guards (carbon/ source)', () => {
  const src = readFileSync(join(process.cwd(), 'carbon/src/server/emails/templates.ts'), 'utf-8');
  const html = readFileSync(join(process.cwd(), 'carbon/src/server/lib/html.ts'), 'utf-8');

  it('imports the server escapeHtml and applies it to interpolated text values', () => {
    expect(src).toMatch(/import \{ escapeHtml \} from '\.\.\/lib\/html';/);
    expect(src).toMatch(/escapeHtml\(params\.inviterName\)/);
    expect(src).toMatch(/escapeHtml\(params\.organizationName\)/);
    expect(src).toMatch(/escapeHtml\(params\.planName\)/);
    // The escape helper replaces the dangerous characters.
    expect(html).toMatch(/export function escapeHtml\(/);
    expect(html).toMatch(/replace\(\/</);
    expect(html).toMatch(/replace\(\/>/);
  });

  it('subscriptionConfirmEmail has no trial param and no trial notice', () => {
    expect(src).not.toMatch(/trial/i);
  });
});
