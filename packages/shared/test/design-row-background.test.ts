// The canvas draws the email itself on white, with the page background only around it.
// What is sent must match: a row without a color of its own is white on a colored page.
import { describe, it, expect } from 'vitest';
import { designToMjml, type EmailDesign } from '../src/email-design/index.js';

const design = (settings: object, props?: object): EmailDesign =>
  ({ version: 1, settings, rows: [{ id: 'r1', ...(props ? { props } : {}), elements: [{ id: 'e1', type: 'text', props: { html: 'hi' } }] }] }) as unknown as EmailDesign;

describe('row background', () => {
  it('is white on a colored page when the row has none', () => {
    const mjml = designToMjml(design({ bgColor: '#ededed' }));
    expect(mjml).toMatch(/<mj-body[^>]*background-color="#ededed"/);
    expect(mjml).toMatch(/<mj-wrapper[^>]*background-color="#ffffff"/);
  });
  it('keeps the row color when it has one', () => {
    expect(designToMjml(design({ bgColor: '#ededed' }, { bgColor: '#cce9ff' }))).toMatch(/<mj-wrapper[^>]*background-color="#cce9ff"/);
  });
  it('adds nothing when the page has no background', () => {
    expect(designToMjml(design({}))).not.toContain('background-color');
  });
});
