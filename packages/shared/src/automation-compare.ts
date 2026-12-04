// Does an automation's draft differ from its published version? One answer for the
// builder's "Changes not published yet" badge and the server's `hasDraft`, so the two
// never disagree. Only a MEANINGFUL difference counts: key order, an empty exit-rule
// list, an unpaused `paused: false`, and keys set to null/undefined are all the same
// journey as leaving them out — otherwise opening an untouched automation could read
// as having unpublished changes.

function canonical(value: unknown, topLevel: boolean): unknown {
  if (Array.isArray(value)) return value.map((v) => canonical(v, false));
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) {
      const v = src[k];
      if (v === null || v === undefined) continue;
      if (k === 'paused' && v === false) continue;
      // The step editor trims a text body on save; outer whitespace sends the same SMS.
      if (k === 'text_body' && typeof v === 'string') {
        out[k] = v.trim();
        continue;
      }
      if (topLevel && k === 'exitRules' && Array.isArray(v) && v.length === 0) continue;
      out[k] = canonical(v, false);
    }
    return out;
  }
  return value;
}

/** A stable string for an automation definition: equal strings mean the same journey. */
export function canonicalDefinitionJson(def: unknown): string {
  return JSON.stringify(canonical(def, true)) ?? 'null';
}

/** Whether two automation definitions describe the same journey. */
export function sameAutomationDefinition(a: unknown, b: unknown): boolean {
  return canonicalDefinitionJson(a) === canonicalDefinitionJson(b);
}
