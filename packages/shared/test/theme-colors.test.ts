import { describe, it, expect } from 'vitest';
import { parseThemeColors, mergePalettes } from '../src/email-design/index.js';

describe('parseThemeColors', () => {
  it('normalizes names and hex values', () => {
    expect(parseThemeColors([{ name: ' Brand ', value: '#ABC' }, { name: 'ירוק', value: '#00FF7f', x: 1 }])).toEqual({
      colors: [{ name: 'Brand', value: '#aabbcc' }, { name: 'ירוק', value: '#00ff7f' }],
    });
    expect(parseThemeColors([])).toEqual({ colors: [] });
    expect(parseThemeColors(null)).toEqual({ colors: [] });
  });
  it('refuses anything else, saying what is wrong', () => {
    const err = (v: unknown): string => (parseThemeColors(v) as { error: string }).error;
    expect(err('x')).toMatch(/list/);
    expect(err([null])).toMatch(/name/);
    expect(err([{ name: ' ', value: '#000000' }])).toMatch(/name/);
    expect(err([{ name: 'x'.repeat(41), value: '#000000' }])).toMatch(/40/);
    for (const value of ['red', '#12', 'url(x)', '#000000;background:url(x)', 5]) expect(err([{ name: 'a', value }])).toMatch(/#/);
    expect(err([{ name: 'Brand', value: '#000000' }, { name: 'brand', value: '#111111' }])).toMatch(/twice/);
    expect(err(Array.from({ length: 51 }, (_, i) => ({ name: `c${i}`, value: '#000000' })))).toMatch(/50/);
  });
});

describe('mergePalettes', () => {
  it('theme first, then the email\'s own; an identical one is listed once', () => {
    const theme = [{ name: 'Brand', value: '#111111' }];
    expect(mergePalettes(theme, [{ name: 'brand', value: '#111111' }, { name: 'Sale', value: '#222222' }])).toEqual([
      { name: 'Brand', value: '#111111' },
      { name: 'Sale', value: '#222222' },
    ]);
    expect(mergePalettes(theme, [{ name: 'Brand', value: '#999999' }])).toHaveLength(2);
    expect(mergePalettes([], undefined)).toEqual([]);
  });
});
