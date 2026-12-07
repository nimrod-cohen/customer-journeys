// "Who can enter again" — the automation's re-entry policy (automations.reentry).
// Saved straight to the automation row (like the name), not drafted: it applies to
// the next person who triggers the automation.
import type { JSX } from 'preact';

export type ReentryPolicy = 'once' | 'after_exit' | 'concurrent';

export const REENTRY_OPTIONS: readonly { value: ReentryPolicy; label: string; hint: string }[] = [
  {
    value: 'once',
    label: 'Only once, ever',
    hint: 'Someone who has been through this automation never enters it again.',
  },
  {
    value: 'after_exit',
    label: 'Again, once they have left it',
    hint: 'They can enter again later, but not while they are still in it.',
  },
  {
    value: 'concurrent',
    label: 'Every time, even while already in it',
    hint: 'Each trigger starts a new, separate run — e.g. one per booked meeting.',
  },
];

export function ReentryPicker({
  value,
  onChange,
}: {
  value: ReentryPolicy;
  onChange: (v: ReentryPolicy) => Promise<void> | void;
}): JSX.Element {
  return (
    <fieldset class="space-y-2" data-testid="automation-reentry">
      {REENTRY_OPTIONS.map((o) => (
        <label
          key={o.value}
          class={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2 ${
            value === o.value ? 'border-brand-500 bg-brand-50' : 'border-stone-200 bg-surface'
          }`}
        >
          <input
            type="radio"
            name="automation-reentry"
            class="mt-1"
            data-testid={`automation-reentry-${o.value}`}
            checked={value === o.value}
            onChange={() => void onChange(o.value)}
          />
          <span>
            <span class="block text-sm font-semibold text-ink-900">{o.label}</span>
            <span class="block text-xs text-stone-500">{o.hint}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
