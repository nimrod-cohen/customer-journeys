// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { resetTextStyle } from './reset-text-style.js';

const reset = (html: string): string => resetTextStyle(html, document);

describe('resetTextStyle', () => {
  it('drops sizes, fonts, colours, spacing and classes so the block defaults apply', () => {
    expect(
      reset('<p class="x" style="margin:40px;line-height:2"><span style="font-size:20px;font-family:Arial">a <span style="color:red;background-color:#ff0">b</span></span></p>'),
    ).toBe('<p>a b</p>');
  });
  it('drops <font>, <big>, <small> and headings, which carry their own size', () => {
    expect(reset('<font size="5" color="red">a</font> <big>b</big> <small>c</small>')).toBe('a b c');
    expect(reset('<h2 dir="rtl" style="font-size:30px">t</h2>')).toBe('<p dir="rtl">t</p>');
  });
  it('keeps bold, italic, underline, links, lists, direction', () => {
    const html = '<p dir="rtl"><b>x</b> <i>y</i> <u>z</u> <a href="https://a.com" target="_blank">l</a></p><ul><li>1</li></ul>';
    expect(reset(html)).toBe(html);
    expect(reset('<span style="font-weight: 700; font-size: 20px;">x</span>')).toBe('<span style="font-weight:700">x</span>');
    expect(reset('<span style="font-size:20px;font-style:italic;text-decoration:underline">x</span>')).toBe(
      '<span style="font-style:italic;text-decoration:underline">x</span>',
    );
  });
  it('does not bold the Google Docs font-weight:normal wrapper', () => {
    expect(reset('<b style="font-weight:normal;font-size:9px">x</b>')).toBe('<b style="font-weight:normal">x</b>');
  });
  it('leaves images, merge tags and code alone', () => {
    const img = '<img src="/assets/1" style="width:50px">';
    expect(reset(img)).toBe(img);
    expect(reset('{{{data.body}}} {{ return customer.n &gt; 1 ? "a" : "b" }}')).toBe('{{{data.body}}} {{ return customer.n &gt; 1 ? "a" : "b" }}');
  });
  it('is idempotent', () => {
    const once = reset('<h1><font size="7"><b style="color:red">x</b></font></h1>');
    expect(reset(once)).toBe(once);
  });
});
