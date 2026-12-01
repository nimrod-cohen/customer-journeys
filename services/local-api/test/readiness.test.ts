// Pure unit tests for computeReadiness — the configuration-readiness logic that decides
// which channels are enabled and what still needs configuring.
import { describe, it, expect } from 'vitest';
import { computeReadiness, type ReadinessInputs } from '../src/readiness.js';

const BASE: ReadinessInputs = {
  hasResendConnector: false,
  resendFromSet: false,
  hasSesConnector: false,
  verifiedDomainCount: 0,
  senderCount: 0,
  hasSmsConnector: false,
  hasWhatsappConnector: false,
  r2Configured: false,
};

const check = (r: ReturnType<typeof computeReadiness>, id: string) => r.checks.find((c) => c.id === id)!;

describe('computeReadiness — email', () => {
  it('nothing configured → email not_configured, channel disabled', () => {
    const r = computeReadiness(BASE);
    expect(r.channels.email).toBe(false);
    expect(check(r, 'email').status).toBe('not_configured');
    expect(check(r, 'email').summary).toMatch(/Connect an email provider/i);
  });

  it('SES connector but no verified domain → incomplete, disabled', () => {
    const r = computeReadiness({ ...BASE, hasSesConnector: true });
    expect(r.channels.email).toBe(false);
    expect(check(r, 'email').status).toBe('incomplete');
    expect(check(r, 'email').summary).toMatch(/Verify a sending domain/i);
  });

  it('SES + verified domain but NO sender → incomplete, disabled (the user rule)', () => {
    const r = computeReadiness({ ...BASE, hasSesConnector: true, verifiedDomainCount: 1 });
    expect(r.channels.email).toBe(false);
    expect(check(r, 'email').summary).toMatch(/sender address/i);
    // the sender item is the failing one
    const senderItem = check(r, 'email').items.find((i) => /sender/i.test(i.label))!;
    expect(senderItem.ok).toBe(false);
  });

  it('SES + verified domain + sender → email READY, channel enabled', () => {
    const r = computeReadiness({ ...BASE, hasSesConnector: true, verifiedDomainCount: 2, senderCount: 1 });
    expect(r.channels.email).toBe(true);
    expect(check(r, 'email').status).toBe('ready');
    expect(check(r, 'email').items.every((i) => i.ok)).toBe(true);
  });

  it('a verified domain WITHOUT an email provider connector is NOT enough', () => {
    const r = computeReadiness({ ...BASE, verifiedDomainCount: 3, senderCount: 2 });
    expect(r.channels.email).toBe(false);
    expect(check(r, 'email').status).toBe('not_configured');
  });

  it('Resend connector with a From → ready without an in-app domain/sender', () => {
    const r = computeReadiness({ ...BASE, hasResendConnector: true, resendFromSet: true });
    expect(r.channels.email).toBe(true);
    expect(check(r, 'email').status).toBe('ready');
  });

  it('Resend connector WITHOUT a From → incomplete', () => {
    const r = computeReadiness({ ...BASE, hasResendConnector: true, resendFromSet: false });
    expect(r.channels.email).toBe(false);
    expect(check(r, 'email').summary).toMatch(/Resend/i);
  });
});

describe('computeReadiness — sms / whatsapp', () => {
  it('no connector → not_configured + disabled; connector → ready + enabled', () => {
    const off = computeReadiness(BASE);
    expect(off.channels.sms).toBe(false);
    expect(off.channels.whatsapp).toBe(false);
    expect(check(off, 'sms').status).toBe('not_configured');

    const on = computeReadiness({ ...BASE, hasSmsConnector: true, hasWhatsappConnector: true });
    expect(on.channels.sms).toBe(true);
    expect(on.channels.whatsapp).toBe(true);
    expect(check(on, 'sms').status).toBe('ready');
    expect(check(on, 'whatsapp').status).toBe('ready');
  });
});

describe('computeReadiness — storage (warning) + counts', () => {
  it('R2 missing is a WARNING, never disables anything, and not an error', () => {
    const r = computeReadiness({ ...BASE, hasSesConnector: true, verifiedDomainCount: 1, senderCount: 1, hasSmsConnector: true, hasWhatsappConnector: true });
    expect(check(r, 'storage').severity).toBe('warning');
    expect(check(r, 'storage').status).toBe('not_configured');
    expect(r.errorCount).toBe(0); // all channels ready → no errors
    expect(r.warningCount).toBe(1); // just the storage warning
  });

  it('errorCount counts each not-ready channel; R2 present clears the warning', () => {
    const r = computeReadiness({ ...BASE, r2Configured: true }); // no channels configured
    expect(r.errorCount).toBe(3); // email + sms + whatsapp
    expect(r.warningCount).toBe(0);
  });
});

describe('computeReadiness — company vs workspace error split (settings-nav badges)', () => {
  it('nothing configured → 2 COMPANY gaps (providers) AND 3 WORKSPACE gaps (domain + sender + WhatsApp)', () => {
    const r = computeReadiness(BASE);
    expect(r.companyErrorCount).toBe(2); // email provider + sms
    expect(r.workspaceErrorCount).toBe(3); // no verified sending domain + no sender + no WhatsApp number
  });

  it('WhatsApp is a WORKSPACE item pointing at the WhatsApp settings tab', () => {
    const item = check(computeReadiness(BASE), 'whatsapp').items[0]!;
    expect(item.scope).toBe('workspace');
    expect(item.fix?.route).toBe('/settings/whatsapp');
    expect(computeReadiness({ ...BASE, hasWhatsappConnector: true }).workspaceErrorCount).toBe(2);
  });

  it('SES connected but no domain/sender → company 0 for email, workspace counts the 2 gaps', () => {
    const r = computeReadiness({ ...BASE, hasSesConnector: true, hasSmsConnector: true, hasWhatsappConnector: true });
    expect(r.companyErrorCount).toBe(0); // all providers connected
    expect(r.workspaceErrorCount).toBe(2); // needs a verified domain + a sender
  });

  it('SES + domain + sender → both scopes clear', () => {
    const r = computeReadiness({
      ...BASE,
      hasSesConnector: true,
      verifiedDomainCount: 1,
      senderCount: 1,
      hasSmsConnector: true,
      hasWhatsappConnector: true,
    });
    expect(r.companyErrorCount).toBe(0);
    expect(r.workspaceErrorCount).toBe(0);
  });

  it('Resend (ready) → email needs no sending domain; workspace 0 even without SES', () => {
    const r = computeReadiness({ ...BASE, hasResendConnector: true, resendFromSet: true });
    expect(r.workspaceErrorCount).toBe(1); // whatsapp missing
    expect(r.companyErrorCount).toBe(1); // sms still missing; email ok
  });
});

describe('Gmail reputation monitoring (Postmaster)', () => {
  const base = {
    hasResendConnector: false,
    resendFromSet: false,
    hasSesConnector: true,
    verifiedDomainCount: 1,
    senderCount: 1,
    hasSmsConnector: false,
    hasWhatsappConnector: false,
    r2Configured: true,
  };
  const find = (r: ReturnType<typeof computeReadiness>) => r.checks.find((c) => c.id === 'postmaster');

  // Nagging about reputation for a workspace that cannot send yet is noise.
  it('says nothing when there are no sending domains', () => {
    expect(find(computeReadiness({ ...base, sendingDomainCount: 0, gptVerifiedCount: 0 }))).toBeUndefined();
  });

  it('warns when a domain has no Postmaster verification', () => {
    const c = find(computeReadiness({ ...base, sendingDomainCount: 1, gptVerifiedCount: 0 }))!;
    expect(c.severity).toBe('warning');
    expect(c.status).toBe('not_configured');
    expect(c.summary).toMatch(/without Gmail reputation monitoring/);
  });

  it('reports partial coverage across several domains', () => {
    const c = find(computeReadiness({ ...base, sendingDomainCount: 3, gptVerifiedCount: 2 }))!;
    expect(c.status).toBe('incomplete');
    expect(c.items[0]!.label).toMatch(/2\/3/);
    expect(c.summary).toMatch(/^1 sending domain /);
  });

  it('is ready when every domain is verified', () => {
    const c = find(computeReadiness({ ...base, sendingDomainCount: 2, gptVerifiedCount: 2 }))!;
    expect(c.status).toBe('ready');
    expect(c.items[0]!.ok).toBe(true);
  });

  // The whole point of the non-blocking decision: it must never disable a channel.
  it('never contributes to errorCount and never disables email', () => {
    const r = computeReadiness({ ...base, sendingDomainCount: 2, gptVerifiedCount: 0 });
    expect(r.channels.email).toBe(true);
    expect(find(r)!.severity).toBe('warning');
    expect(r.warningCount).toBeGreaterThan(0);
  });
});

// Google Postmaster is optional monitoring, and only some deployments can register a
// domain at all. Warning about it where we cannot produce a token to publish leaves
// a red cross with nothing behind it — the reader is told to fix something the
// product never offered them.
describe('computeReadiness — Google Postmaster', () => {
  const withDomain: ReadinessInputs = { ...BASE, sendingDomainCount: 1, gptVerifiedCount: 0 };

  it('warns when a domain is unverified and this deployment CAN register it', () => {
    const c = check(computeReadiness({ ...withDomain, postmasterConfigured: true }), 'postmaster');
    expect(c).toBeTruthy();
    expect(c.severity).toBe('warning'); // never an error: it does not gate sending
    expect(c.status).not.toBe('ready');
  });

  it('says nothing at all when the deployment has no Postmaster credentials', () => {
    const off = computeReadiness({ ...withDomain, r2Configured: true, postmasterConfigured: false });
    const on = computeReadiness({ ...withDomain, r2Configured: true, postmasterConfigured: true });
    expect(off.checks.find((c) => c.id === 'postmaster')).toBeUndefined();
    expect(off.warningCount).toBe(0);
    expect(on.warningCount).toBe(1); // the same inputs DO warn where it is offered
  });

  it('is ready once every domain is verified', () => {
    const c = check(
      computeReadiness({ ...withDomain, gptVerifiedCount: 1, postmasterConfigured: true }),
      'postmaster',
    );
    expect(c.status).toBe('ready');
  });

  // No domains yet is not a gap — there is nothing to register.
  it('says nothing before any domain exists', () => {
    const r = computeReadiness({ ...BASE, postmasterConfigured: true });
    expect(r.checks.find((c) => c.id === 'postmaster')).toBeUndefined();
  });
});

describe('company badge with the internal mail server', () => {
  const inputs = {
    hasResendConnector: false, resendFromSet: false, hasSesConnector: false, hasSmtpConnector: true,
    verifiedDomainCount: 1, senderCount: 1, hasSmsConnector: true, hasWhatsappConnector: true, r2Configured: true,
  };
  it('counts it as a connected email provider', () => {
    const r = computeReadiness(inputs);
    expect(r.errorCount).toBe(0);
    expect(r.companyErrorCount).toBe(0);
    expect(r.workspaceErrorCount).toBe(0);
  });
  it('still flags a company with no email provider', () => {
    expect(computeReadiness({ ...inputs, hasSmtpConnector: false }).companyErrorCount).toBe(1);
  });
});
