// The named colors offered beside every color input in the designer: the workspace
// theme first, then this email's own (Template settings).
import type { JSX } from 'preact';
import { settings, themeColors } from './state.js';
import { mergePalettes, type NamedColor } from './model.js';

/** What the pickers offer now. Reads signals, so a component calling it re-renders. */
export function palette(): NamedColor[] {
  return mergePalettes(themeColors.value, settings.value.colors);
}

export function ColorChips({ value, onPick }: { value: string | undefined; onPick: (v: string) => void }): JSX.Element | null {
  const list = palette();
  if (!list.length) return null;
  return (
    <div class="nm-palette-chips" data-testid="color-chips">
      {list.map((c) => (
        <button
          key={`${c.name}|${c.value}`}
          type="button"
          class={`nm-palette-chip ${value?.toLowerCase() === c.value.toLowerCase() ? 'nm-active' : ''}`}
          title={`${c.name} (${c.value})`}
          aria-label={c.name}
          style={{ backgroundColor: c.value }}
          onClick={(e) => {
            e.preventDefault(); // inside a <label>: don't also open its native picker
            onPick(c.value);
          }}
        />
      ))}
    </div>
  );
}
