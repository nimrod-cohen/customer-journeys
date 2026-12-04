// A text field that turns each comma-separated entry into a compact "bubble" (chip),
// like a mail client's To field. Typing a comma, pressing Enter or leaving the field
// commits the text; Backspace in an empty field removes the last chip; × removes one.
// The unfinished text (`draft`) is controlled by the parent too, so a caller can
// count it before it becomes a chip. `invalid` marks a chip red without refusing it.
import type { JSX } from 'preact';
import { useRef } from 'preact/hooks';
import { commitChips } from './chips.js';

export function ChipInput(props: {
  chips: string[];
  draft: string;
  onChange: (chips: string[], draft: string) => void;
  invalid?: (value: string) => boolean;
  placeholder?: string;
  inputMode?: 'email' | 'tel' | 'text';
  'data-testid'?: string;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const { chips, draft, onChange } = props;

  const commit = (text: string, all: boolean) => {
    const next = commitChips(chips, text, all);
    onChange(next.chips, next.draft);
  };

  return (
    <div
      class="input flex h-auto min-h-10 cursor-text flex-wrap items-center gap-1 py-1.5 focus-within:border-brand-500 focus-within:ring-2 focus-within:ring-brand-500/30"
      onClick={() => inputRef.current?.focus()}
    >
      {chips.map((c, i) => {
        const bad = props.invalid?.(c) ?? false;
        return (
          <span
            key={c}
            data-testid="chip"
            class={`inline-flex max-w-full items-center gap-0.5 rounded-full border py-0.5 pl-2 pr-1 text-xs ${
              bad ? 'border-red-300 bg-red-50 text-red-700' : 'border-stone-300 bg-stone-100 text-ink-900'
            }`}
          >
            <span class="truncate">{c}</span>
            <button
              type="button"
              data-testid="chip-remove"
              aria-label={`Remove ${c}`}
              class="grid h-4 w-4 shrink-0 place-items-center rounded-full text-stone-500 hover:bg-stone-200 hover:text-ink-900"
              onClick={(e) => {
                e.stopPropagation();
                onChange(
                  chips.filter((_, j) => j !== i),
                  draft,
                );
              }}
            >
              ×
            </button>
          </span>
        );
      })}
      <input
        ref={inputRef}
        data-testid={props['data-testid']}
        type="text"
        inputMode={props.inputMode}
        class="min-w-[8rem] flex-1 border-0 bg-transparent p-0 text-sm text-ink-900 outline-none placeholder:text-stone-400 focus:ring-0"
        placeholder={chips.length ? '' : props.placeholder}
        value={draft}
        onInput={(e) => commit((e.target as HTMLInputElement).value, false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && draft.trim()) {
            e.preventDefault();
            commit(draft, true);
          } else if (e.key === 'Backspace' && !draft && chips.length) {
            e.preventDefault();
            onChange(chips.slice(0, -1), '');
          }
        }}
        onBlur={() => {
          if (draft.trim()) commit(draft, true);
        }}
      />
    </div>
  );
}
