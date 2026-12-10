// Microsoft SNDS + JMRP complaint counts on REAL Postgres. Microsoft itself is faked.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl, adminPool } from '@cdp/db';
import type { Pool } from 'pg';
import { HETZNER_IP } from '../src/mail-health.js';
import { connectSnds, disconnectSnds, loadMicrosoftHealth, refreshSnds, type SndsHttp } from '../src/snds.js';

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;
const KEY = '1a2b3c4d-1111-2222-3333-444455556666';
const WS = '0c0d0f33-0000-4000-8000-000000000b01';
const PROFILE = '0c0d0f33-0000-4000-8000-0000000000d1';
const EMAIL = 'snds-person@outlook.com';

const csv = (filter: string) =>
  `${HETZNER_IP},12/8/2026 6:00 PM,12/9/2026 6:00 PM,10,10,10,${filter},< 0.1%,,,0,mail.journeys.on-grow.com,,`;
const microsoft = (filter: string): SndsHttp => async (url) => ({
  status: 200,
  text: url.includes('ipStatus') ? '' : csv(filter),
});

describeMaybe('Microsoft SNDS + complaints (real Postgres)', () => {
  let pool: Pool;

  async function cleanup(): Promise<void> {
    await disconnectSnds(pool);
    await pool.query('DELETE FROM email_events WHERE workspace_id=$1', [WS]);
    await pool.query('DELETE FROM messages_log WHERE workspace_id=$1', [WS]);
    await pool.query('DELETE FROM profiles WHERE workspace_id=$1', [WS]);
    await pool.query('DELETE FROM workspaces WHERE id=$1', [WS]);
  }

  beforeAll(async () => {
    pool = adminPool();
    await cleanup();
    await pool.query(`INSERT INTO workspaces (id, name, status) VALUES ($1, 'SNDS WS', 'active')`, [WS]);
    await pool.query(`INSERT INTO profiles (id, workspace_id, email) VALUES ($1, $2, $3)`, [PROFILE, WS, EMAIL]);
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  it('a key Microsoft refuses writes nothing', async () => {
    const r = await connectSnds(pool, KEY, async () => ({ status: 200, text: '<html>sign in</html>' }));
    expect(r.ok).toBe(false);
    const { rows } = await pool.query('SELECT 1 FROM snds_config');
    expect(rows).toHaveLength(0);
    expect((await loadMicrosoftHealth(pool, new Date())).snds.connected).toBe(false);
  });

  it('connects, stores the key encrypted, and shows the day', async () => {
    expect(await connectSnds(pool, KEY, microsoft('GREEN'))).toEqual({ ok: true });
    const { rows } = await pool.query<{ access_key: string }>('SELECT access_key FROM snds_config');
    expect(rows[0]!.access_key).not.toContain(KEY);
    const h = await loadMicrosoftHealth(pool, new Date());
    expect(h.snds).toMatchObject({ connected: true, last_error: null });
    expect(h.snds.ips[0]).toMatchObject({ ip: HETZNER_IP, filter_result: 'GREEN' });
  });

  it('a refresh updates the same day, and a failed one is recorded', async () => {
    expect(await refreshSnds(pool, microsoft('RED'))).toBe(true);
    let h = await loadMicrosoftHealth(pool, new Date());
    expect(h.snds.ips).toHaveLength(1);
    expect(h.issues[0]).toMatchObject({ severity: 'critical' });

    await refreshSnds(pool, async () => ({ status: 503, text: '' }));
    h = await loadMicrosoftHealth(pool, new Date());
    expect(h.snds.last_error).toMatch(/503/);
  });

  it('counts Microsoft complaints against Microsoft sends', async () => {
    await pool.query(
      `INSERT INTO messages_log (workspace_id, profile_id, status, medium, ses_message_id) VALUES ($1,$2,'sent','email','snds-m1')`,
      [WS, PROFILE],
    );
    await pool.query(
      `INSERT INTO email_events (workspace_id, ses_message_id, profile_id, type, sub_type, raw, occurred_at)
       VALUES ($1, 'snds-m1', $2, 'complaint', 'abuse', $3::jsonb, now())`,
      [WS, PROFILE, JSON.stringify({ recipient: EMAIL })],
    );
    const h = await loadMicrosoftHealth(pool, new Date());
    const ms = h.complaints.find((c) => c.provider === 'microsoft')!;
    expect(ms.count).toBeGreaterThanOrEqual(1);
    expect(ms.sent).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(h)).not.toContain(EMAIL);
  });

  it('disconnecting forgets the key and the data', async () => {
    await disconnectSnds(pool);
    expect((await pool.query('SELECT 1 FROM snds_daily')).rows).toHaveLength(0);
    expect((await loadMicrosoftHealth(pool, new Date())).snds.connected).toBe(false);
  });
});
