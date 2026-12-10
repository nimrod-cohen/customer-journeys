// Re-render every designed email whose stored MJML no longer matches what the
// current serializer makes of its design. Runs once on boot, so a change to how
// designs are rendered (a new default font, say) reaches every saved email —
// library templates, broadcast and automation copies, transactional messages —
// without anyone having to open and re-save them. Idempotent: an email that is
// already current is left alone, so later boots write nothing.
import type { Pool } from 'pg';
import { designToMjml, isEmailDesign } from '@cdp/shared/email-design';

/** Returns how many emails were re-rendered. One failing email never stops the rest. */
export async function recompileStaleEmailDesigns(pool: Pool, compile: (mjml: string) => string): Promise<number> {
  const { rows } = await pool.query<{ id: string; workspace_id: string; design: unknown; mjml: string | null }>(
    'SELECT id, workspace_id, design, mjml FROM email_templates WHERE design IS NOT NULL',
  );
  let updated = 0;
  for (const t of rows) {
    if (!isEmailDesign(t.design)) continue;
    try {
      const mjml = designToMjml(t.design);
      if (mjml === t.mjml) continue;
      // updated_at is deliberately untouched: nobody edited the email.
      await pool.query('UPDATE email_templates SET mjml = $3, compiled_html = $4 WHERE workspace_id = $1 AND id = $2', [
        t.workspace_id,
        t.id,
        mjml,
        compile(mjml),
      ]);
      updated++;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`[local-api] could not re-render email ${t.id}`, e);
    }
  }
  return updated;
}
