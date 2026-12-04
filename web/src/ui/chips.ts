// Pure helpers for ChipInput: turning typed or pasted text into chips.

/**
 * Move every COMPLETE entry of `text` (anything followed by a comma) into `chips`,
 * leaving the unfinished tail as the new draft. With `all`, the tail is committed
 * too (Enter, blur). Entries are trimmed; blanks and case-insensitive duplicates of
 * an existing chip are dropped.
 */
export function commitChips(chips: readonly string[], text: string, all = false): { chips: string[]; draft: string } {
  const parts = text.split(',');
  const draft = all ? '' : parts.pop() ?? '';
  const out = [...chips];
  const seen = new Set(out.map((c) => c.toLowerCase()));
  for (const p of parts) {
    const v = p.trim();
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return { chips: out, draft: all ? '' : draft.trimStart() };
}

/** Chips plus a non-blank draft: everything the user means to send to. */
export function chipValues(chips: readonly string[], draft: string): string[] {
  return commitChips(chips, draft, true).chips;
}
