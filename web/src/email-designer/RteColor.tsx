// A text/highlight color control on the floating text toolbar. With no named colors it
// is just the native picker; with some, it opens a menu of them plus a custom color.
import { useState } from 'preact/hooks';
import type { ComponentChildren, JSX } from 'preact';
import { palette } from './ColorChips.tsx';

interface Props {
  readonly title: string;
  readonly testId: string;
  readonly value: string;
  /** Remember the text selection: the native picker takes the focus. */
  readonly capture: () => void;
  readonly onPick: (v: string) => void;
  readonly children: ComponentChildren;
}

export function RteColor({ title, testId, value, capture, onPick, children }: Props): JSX.Element {
  const [open, setOpen] = useState(false);
  const list = palette();
  const input = (
    <input
      type="color"
      class="nm-rte-color-input"
      data-testid={testId}
      value={value}
      onMouseDown={(e) => {
        e.stopPropagation(); // let the native picker open (toolbar preventDefault would block it)
        capture();
      }}
      onInput={(e) => onPick((e.target as HTMLInputElement).value)}
    />
  );
  const face = (
    <>
      {children}
      <span class="nm-rte-color-bar" style={{ background: value }} />
    </>
  );
  if (!list.length) {
    return (
      <label class="nm-rte-color-btn" title={title}>
        {face}
        {input}
      </label>
    );
  }
  return (
    <span class="nm-rte-color-wrap">
      <button type="button" class="nm-rte-color-btn" title={title} data-testid={`${testId}-menu`} aria-expanded={open} onClick={() => setOpen(!open)}>
        {face}
      </button>
      {open ? (
        <div class="nm-rte-color-menu" data-testid={`${testId}-options`}>
          {list.map((c) => (
            <button
              key={`${c.name}|${c.value}`}
              type="button"
              class="nm-rte-color-item"
              onClick={() => {
                capture();
                onPick(c.value);
                setOpen(false);
              }}
            >
              <span class="nm-palette-chip" style={{ backgroundColor: c.value }} />
              <span class="nm-rte-color-name">{c.name}</span>
            </button>
          ))}
          <label class="nm-rte-color-item nm-rte-color-custom">
            <span class="nm-palette-chip" style={{ backgroundColor: value }} />
            <span class="nm-rte-color-name">Custom…</span>
            {input}
          </label>
        </div>
      ) : null}
    </span>
  );
}
