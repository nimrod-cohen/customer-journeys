// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { insertPasted, hasEdgeParagraph } from './paste-insert.js';

/** `|` marks the caret; two of them mark a selection. */
function paste(before: string, html: string): string {
  const box = document.createElement('div');
  document.body.appendChild(box);
  box.innerHTML = before;
  const points: { node: Text; at: number }[] = [];
  const walk = (n: Node): void => {
    if (n.nodeType === 3) {
      const t = n as Text;
      let i: number;
      while ((i = t.data.indexOf('|')) >= 0) {
        t.data = t.data.slice(0, i) + t.data.slice(i + 1);
        points.push({ node: t, at: i });
      }
    } else Array.from(n.childNodes).forEach(walk);
  };
  walk(box);
  const r = document.createRange();
  r.setStart(points[0]!.node, points[0]!.at);
  const end = points[1] ?? points[0]!;
  r.setEnd(end.node, end.at);
  insertPasted(box, r, html);
  const out = box.innerHTML;
  box.remove();
  // Whatever we produce must survive a save + reload unchanged.
  const again = document.createElement('div');
  again.innerHTML = out;
  expect(again.innerHTML).toBe(out);
  expect(/<p[^>]*>(?:(?!<\/p>)[\s\S])*<p/.test(out)).toBe(false); // no nested <p>
  return out;
}

describe('insertPasted', () => {
  it('a single paragraph goes in as inline text', () => {
    expect(paste('<p>one |two</p>', '<p>X</p>')).toBe('<p>one Xtwo</p>');
    expect(paste('one |two', '<p>X <b>y</b></p>')).toBe('one X <b>y</b>two');
  });
  it('replacing everything with one paragraph leaves no paragraph', () => {
    expect(paste('|all|', '<p>X</p>')).toBe('X');
    expect(paste('<p>|all|</p>', '<p>X</p>')).toBe('X');
  });
  it('keeps the paragraph when it carries a direction', () => {
    expect(paste('|all|', '<p dir="rtl">X</p>')).toBe('<p dir="rtl">X</p>');
  });
  it('several paragraphs split the one they land in', () => {
    expect(paste('<p>one |two</p>', '<p>X</p><p>Y</p>')).toBe('<p>one </p><p>X</p><p>Y</p><p>two</p>');
  });
  it('leaves no empty paragraph at the start or end', () => {
    expect(paste('<p>one|</p>', '<p>X</p><p>Y</p>')).toBe('<p>one</p><p>X</p><p>Y</p>');
    expect(paste('<p>|one</p>', '<p>X</p><p>Y</p>')).toBe('<p>X</p><p>Y</p><p>one</p>');
  });
  it('splits through inline formatting', () => {
    expect(paste('<p><b>one |two</b></p>', '<ul><li>X</li></ul>')).toBe('<p><b>one </b></p><ul><li>X</li></ul><p><b>two</b></p>');
  });
  it('text beside pasted blocks gets its own paragraph', () => {
    expect(paste('<p>a|b</p>', 'x <i>y</i><p>Z</p>')).toBe('<p>a</p><p>x <i>y</i></p><p>Z</p><p>b</p>');
  });
  it('a selection across paragraphs joins them', () => {
    expect(paste('<p>one |two</p><p>mid</p><p>three| four</p>', '<p>X</p>')).toBe('<p>one X four</p>');
  });
  it('keeps the rest of the block', () => {
    expect(paste('<p>a</p><p>b|</p><p>c</p>', 'X')).toBe('<p>a</p><p>bX</p><p>c</p>');
  });
});

describe('hasEdgeParagraph', () => {
  const edges = (html: string): [boolean, boolean] => {
    const d = document.createElement('div');
    d.innerHTML = html;
    return [hasEdgeParagraph(d, 'first'), hasEdgeParagraph(d, 'last')];
  };
  it('only when the paragraph really is at the edge', () => {
    expect(edges('<p>a</p>')).toEqual([true, true]);
    expect(edges('x<p>a</p>')).toEqual([false, true]);
    expect(edges('<p>a</p>\n<p></p>')).toEqual([true, true]);
    expect(edges('x')).toEqual([false, false]);
  });
});
