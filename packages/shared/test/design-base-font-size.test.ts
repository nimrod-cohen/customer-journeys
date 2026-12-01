// The template's base font size — every text block without a size of its own is SENT
// at it, not only shown at it on the canvas.
import { describe, it, expect } from 'vitest';
import { designToMjml, type EmailDesign } from '../src/email-design/index.js';

const design = (settings: Record<string, unknown>, fontSize?: string): EmailDesign =>
  ({
    version: 1,
    settings,
    rows: [{ id: 'r1', elements: [{ id: 'e1', type: 'text', props: { html: '<p>hi</p>', ...(fontSize ? { fontSize } : {}) } }] }],
  }) as unknown as EmailDesign;

describe('template base font size', () => {
  it('is the default for text blocks', () => {
    expect(designToMjml(design({ baseFontSize: 18 }))).toContain('<mj-text font-size="18px" />');
  });
  it('a block with its own size still wins', () => {
    expect(designToMjml(design({ baseFontSize: 20 }, 'sm'))).toMatch(/<mj-text[^>]*font-size="18px"[^>]*><p[^>]*>hi/);
  });
  it('unset → no default emitted', () => {
    expect(designToMjml(design({}))).not.toContain('font-size');
  });
});
