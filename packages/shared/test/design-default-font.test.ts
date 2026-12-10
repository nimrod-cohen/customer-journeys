// An email with no font chosen is sent in the reader's system font (with Arial as
// the last resort) — never MJML's own Ubuntu default. A chosen Google font keeps
// the same stack behind it.
import { describe, it, expect } from 'vitest';
import { DEFAULT_EMAIL_FONT_STACK, designToMjml, emailFontFamily, type EmailDesign } from '../src/email-design/index.js';

const design = (settings: Record<string, unknown>): EmailDesign =>
  ({ version: 1, settings, rows: [{ id: 'r1', elements: [{ id: 'e1', type: 'text', props: { html: '<p>hi</p>' } }] }] }) as unknown as EmailDesign;

describe('default email font', () => {
  it('sends an email with no font in the system font stack', () => {
    const mjml = designToMjml(design({}));
    expect(mjml).toContain(`<mj-all font-family="${DEFAULT_EMAIL_FONT_STACK}" />`);
    expect(DEFAULT_EMAIL_FONT_STACK).toMatch(/^-apple-system, .*Segoe UI.*Arial, sans-serif$/);
    expect(mjml).not.toContain('<mj-font');
  });

  it('puts a chosen font in front of the same stack', () => {
    const mjml = designToMjml(design({ fontFamily: 'Rubik' }));
    expect(mjml).toContain('<mj-font name="Rubik"');
    expect(mjml).toContain(`<mj-all font-family="Rubik, ${DEFAULT_EMAIL_FONT_STACK}" />`);
  });

  it('gives the canvas the same family as the sent email', () => {
    expect(emailFontFamily({})).toBe(DEFAULT_EMAIL_FONT_STACK);
    expect(emailFontFamily({ fontFamily: 'Heebo' })).toBe(`Heebo, ${DEFAULT_EMAIL_FONT_STACK}`);
  });
});
