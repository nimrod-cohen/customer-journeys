// A text block's own padding is the space around it: the gap above the first
// paragraph and below the last is not sent, only the gaps BETWEEN paragraphs.
import { describe, it, expect } from 'vitest';
import { designToMjml, type EmailDesign } from '../src/email-design/index.js';

const body = (html: string, settings: Record<string, unknown> = {}): string => {
  const mjml = designToMjml({
    version: 1,
    settings,
    rows: [{ id: 'r', elements: [{ id: 'e', type: 'text', props: { html } }] }],
  } as unknown as EmailDesign);
  return /<mj-body[\s\S]*?<mj-text[^>]*>([\s\S]*?)<\/mj-text>/.exec(mjml)![1]!;
};

describe('paragraph edge gaps', () => {
  it('one paragraph has no gap at all', () => {
    expect(body('<p>a</p>')).toBe('<p style="margin:0">a</p>');
  });
  it('keeps the gap between paragraphs', () => {
    expect(body('<p>a</p><p>b</p><p dir="rtl">c</p>')).toBe('<p style="margin:0 0 1em">a</p><p>b</p><p dir="rtl" style="margin:1em 0 0">c</p>');
  });
  it('with template paragraph spacing, only the last needs changing', () => {
    expect(body('<p>a</p><p>b</p>', { paragraphSpacing: 8 })).toBe('<p>a</p><p style="margin:0">b</p>');
  });
  it('keeps the other styles of the paragraph', () => {
    expect(body('<p style="color:red;">a</p>')).toBe('<p style="color:red;margin:0">a</p>');
  });
  it('a paragraph that is not at the edge keeps its gap', () => {
    expect(body('x<p>a</p>y')).toBe('x<p>a</p>y');
    expect(body('<ul><li><p>a</p></li></ul>')).toBe('<ul><li><p>a</p></li></ul>');
    expect(body('<pre>a</pre>')).toBe('<pre>a</pre>');
  });
  it('drops truly empty paragraphs, never a deliberate blank line', () => {
    expect(body('<p>a</p><p></p>')).toBe('<p style="margin:0">a</p>');
    expect(body('<p>a</p><p><br></p><p>b</p>')).toContain('<p><br></p>');
  });
  it('leaves plain text alone', () => {
    expect(body('hi {{customer.name}}')).toBe('hi {{customer.name}}');
  });
});
