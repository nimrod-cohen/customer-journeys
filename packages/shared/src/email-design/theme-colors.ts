// Workspace theme colors: the named colors an owner defines in Workspace settings and
// every email designer color picker offers. A pick COPIES the hex into the email, so
// changing the theme later never alters an email that already exists.
import type { NamedColor } from './model.js';

export const MAX_THEME_COLORS = 50;
export const MAX_THEME_COLOR_NAME = 40;

/** `#abc` / `#AABBCC` → `#aabbcc`; anything else → null (it ends up in a style attribute). */
export function normalizeHex(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  return /^#[0-9a-f]{3}$/.test(s) ? `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}` : null;
}

export function parseThemeColors(raw: unknown): { colors: NamedColor[] } | { error: string } {
  if (raw === null) return { colors: [] };
  if (!Array.isArray(raw)) return { error: 'theme_colors must be a list' };
  if (raw.length > MAX_THEME_COLORS) return { error: `At most ${MAX_THEME_COLORS} theme colors.` };
  const colors: NamedColor[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const c = (item && typeof item === 'object' ? item : {}) as { name?: unknown; value?: unknown };
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!name) return { error: 'Every theme color needs a name.' };
    if (name.length > MAX_THEME_COLOR_NAME) return { error: `A color name can have at most ${MAX_THEME_COLOR_NAME} characters.` };
    const value = normalizeHex(c.value);
    if (!value) return { error: `“${name}” needs a color like #1a73e8.` };
    if (seen.has(name.toLowerCase())) return { error: `The name “${name}” is used twice.` };
    seen.add(name.toLowerCase());
    colors.push({ name, value });
  }
  return { colors };
}

/** What a picker offers: the theme, then the email's own colors. */
export function mergePalettes(theme: readonly NamedColor[], own: readonly NamedColor[] | undefined): NamedColor[] {
  const key = (c: NamedColor): string => `${c.name.toLowerCase()}|${c.value.toLowerCase()}`;
  const seen = new Set(theme.map(key));
  return [...theme, ...(own ?? []).filter((c) => !seen.has(key(c)))];
}
