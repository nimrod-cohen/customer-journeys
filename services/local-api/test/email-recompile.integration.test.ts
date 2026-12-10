// Integration (real Postgres): on boot, every designed email whose stored MJML is
// out of date with the renderer is re-rendered (e.g. the new default font reaches
// broadcast and automation copies); a current email is left untouched.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { compileMjml } from '@cdp/email';
import { designToMjml, DEFAULT_EMAIL_FONT_STACK } from '@cdp/shared/email-design';
import { makeWorld, type TestWorld } from './seed.js';
import { recompileStaleEmailDesigns } from '../src/email-recompile.js';

const WS = 'e7c0f0a1-0000-4000-8000-000000000f01';
const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;
const design = { version: 1, settings: {}, rows: [{ id: 'r', elements: [{ id: 't', type: 'text', props: { html: '<p>Hello</p>' } }] }] };

describeMaybe('re-rendering saved emails on boot (real Postgres)', () => {
  let world: TestWorld;

  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    await world.pool.query("INSERT INTO workspaces (id, name, status) VALUES ($1,'W','active')", [WS]);
  });
  afterAll(async () => {
    if (world) {
      await cleanup();
      await world.pool.end();
    }
  });
  async function cleanup(): Promise<void> {
    await world.pool.query('DELETE FROM email_templates WHERE workspace_id = $1', [WS]);
    await world.pool.query('DELETE FROM workspaces WHERE id = $1', [WS]);
  }

  it('re-renders a stale email in the new default font and leaves a current one alone', async () => {
    const stale = '<mjml><mj-body><mj-section><mj-column><mj-text>Hello</mj-text></mj-column></mj-section></mj-body></mjml>';
    const current = designToMjml(design as never);
    const ins = async (mjml: string): Promise<string> =>
      (
        await world.pool.query<{ id: string }>(
          `INSERT INTO email_templates (workspace_id, name, mjml, compiled_html, design, updated_at)
           VALUES ($1, 'E', $2, 'OLD', $3::jsonb, '2020-01-01') RETURNING id`,
          [WS, mjml, JSON.stringify(design)],
        )
      ).rows[0]!.id;
    const staleId = await ins(stale);
    const currentId = await ins(current);

    expect(await recompileStaleEmailDesigns(world.pool, compileMjml)).toBeGreaterThanOrEqual(1);

    const row = async (id: string) =>
      (await world.pool.query<{ mjml: string; compiled_html: string; updated_at: Date }>('SELECT mjml, compiled_html, updated_at FROM email_templates WHERE id = $1', [id])).rows[0]!;
    const s = await row(staleId);
    expect(s.mjml).toBe(current);
    expect(s.compiled_html).toContain('Segoe UI');
    expect(s.compiled_html).not.toContain('Ubuntu');
    expect(s.updated_at.toISOString()).toBe('2020-01-01T00:00:00.000Z');
    expect((await row(currentId)).compiled_html).toBe('OLD');

    // A second run has nothing left to do for these emails.
    await recompileStaleEmailDesigns(world.pool, compileMjml);
    expect((await row(staleId)).compiled_html).toContain('Segoe UI');
  });
});
