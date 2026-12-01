// The workspace's theme colors, for the email designer's pickers. Read when a designer
// opens; on failure the pickers simply offer no theme.
import { useEffect, useState } from 'preact/hooks';
import { api } from './session.js';
import type { NamedColor } from '@cdp/shared/email-design';

const NONE: readonly NamedColor[] = [];

export function useThemeColors(): readonly NamedColor[] {
  const [colors, setColors] = useState<readonly NamedColor[]>(NONE);
  useEffect(() => {
    void api
      .get<{ colors: NamedColor[] }>('/workspace/theme-colors')
      .then((r) => setColors(r.colors ?? NONE))
      .catch(() => undefined);
  }, []);
  return colors;
}
