// Workspace settings → Theme colors: the named colors every email designer color picker
// offers. An email keeps the color it was given; changing one here affects new picks only.
import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { MAX_THEME_COLORS, normalizeHex, parseThemeColors, type NamedColor } from '@cdp/shared/email-design';
import { api } from '../store/session.js';
import { Button, Card, Input } from '../ui/kit.js';
import { showToast } from '../ui/toast.js';

interface Row extends NamedColor {
  readonly key: number;
}
let nextKey = 0;
const toRows = (colors: readonly NamedColor[]): Row[] => colors.map((c) => ({ ...c, key: (nextKey += 1) }));

export function ThemeColors(): JSX.Element {
  // null until loaded (or if loading failed): saving then would erase the stored list.
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [dirty, setDirty] = useState(false);

  const load = (): Promise<void> =>
    api
      .get<{ colors: NamedColor[] }>('/workspace/theme-colors')
      .then((r) => {
        setRows(toRows(r.colors ?? []));
        setFailed(false);
      })
      .catch(() => setFailed(true));
  useEffect(() => {
    void load();
  }, []);

  if (failed) {
    return (
      <Card class="p-5">
        <p class="mb-3 text-sm text-stone-600">Could not load the theme colors.</p>
        <Button onClick={load}>Try again</Button>
      </Card>
    );
  }
  if (!rows) return <p class="text-sm text-stone-500">Loading…</p>;

  const change = (next: Row[]): void => {
    setRows(next);
    setDirty(true);
  };
  const patch = (key: number, p: Partial<NamedColor>): void => change(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));

  const save = async (): Promise<void> => {
    const parsed = parseThemeColors(rows.map(({ name, value }) => ({ name, value })));
    if ('error' in parsed) {
      showToast(parsed.error, { tone: 'error' });
      return;
    }
    try {
      await api.put('/workspace/settings', { body: { theme_colors: parsed.colors } });
      setRows(toRows(parsed.colors));
      setDirty(false);
      showToast('Theme colors saved.', { tone: 'success' });
    } catch (e) {
      showToast((e as { error?: string })?.error ?? 'Could not save the theme colors.', { tone: 'error' });
    }
  };

  return (
    <Card class="p-5" data-testid="theme-colors">
      <h2 class="text-base font-bold text-ink-900">Theme colors</h2>
      <p class="mt-1 text-sm text-stone-500">
        Name your brand colors to have them offered wherever you pick a color in the email designer. Changing or removing one
        here doesn&rsquo;t change emails that already use it.
      </p>
      {rows.length ? (
        <ul class="mt-4 space-y-2">
          {rows.map((r) => (
            <li key={r.key} data-testid="theme-color-row" class="flex flex-wrap items-center gap-2">
              <input
                type="color"
                aria-label={`Pick a color for ${r.name || 'this entry'}`}
                data-testid="theme-color-picker"
                class="h-9 w-11 shrink-0 cursor-pointer rounded-lg border border-stone-300 bg-surface p-1"
                value={normalizeHex(r.value) ?? '#000000'}
                onInput={(e) => patch(r.key, { value: (e.target as HTMLInputElement).value })}
              />
              <Input
                data-testid="theme-color-name"
                class="min-w-[10rem] max-w-xs flex-1"
                placeholder="Name, e.g. Brand blue"
                aria-label="Color name"
                value={r.name}
                onInput={(e: Event) => patch(r.key, { name: (e.target as HTMLInputElement).value })}
              />
              <Input
                data-testid="theme-color-hex"
                class="w-28 font-mono"
                dir="ltr"
                aria-label="Color code"
                value={r.value}
                onInput={(e: Event) => patch(r.key, { value: (e.target as HTMLInputElement).value })}
              />
              <Button
                data-testid="theme-color-remove"
                variant="secondary"
                size="sm"
                aria-label={`Remove ${r.name || 'this color'}`}
                onClick={() => change(rows.filter((x) => x.key !== r.key))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p class="mt-4 text-sm text-stone-500">No theme colors yet.</p>
      )}
      <div class="mt-4 flex flex-wrap items-center gap-2">
        <Button
          data-testid="theme-color-add"
          variant="secondary"
          disabled={rows.length >= MAX_THEME_COLORS}
          onClick={() => change([...rows, ...toRows([{ name: '', value: '#1a73e8' }])])}
        >
          Add color
        </Button>
        <Button data-testid="theme-colors-save" disabled={!dirty} onClick={save}>
          Save
        </Button>
        {dirty ? <span class="text-sm text-stone-500">Unsaved changes</span> : null}
      </div>
    </Card>
  );
}
