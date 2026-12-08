// Activity log (§12): a unified feed over events + email_events + messages_log,
// newest-first, with filters (from/to, type, outcome, source). REAL Postgres.
// Proves the feed is workspace-scoped IN CODE (a cross-tenant row never appears),
// the outcome derivation, and each filter.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { makeWorld, tokenFor, call, type TestWorld } from './seed.js';

const WS_A = '0a0b0c04-0000-4000-8000-000000000a01';
const WS_B = '0a0b0c04-0000-4000-8000-000000000a02';
const USER = '0a0b0c04-0000-4000-8000-0000000000b1'; // owner of A only
const P_A = '0a0b0c04-0000-4000-8000-0000000000c1';
const P_B = '0a0b0c04-0000-4000-8000-0000000000c2';

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;

interface Row {
  source: string;
  type: string;
  outcome: string;
  email: string | null;
  detail?: string | null;
}

describeMaybe('activity log (real Postgres)', () => {
  let world: TestWorld;
  const tokA = () => tokenFor(USER, WS_A);

  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    for (const ws of [WS_A, WS_B]) {
      await world.pool.query("INSERT INTO workspaces (id, name, status) VALUES ($1,'W','active')", [ws]);
    }
    await world.pool.query(
      "INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'owner')",
      [WS_A, USER],
    );
    await world.pool.query(
      "INSERT INTO profiles (id, workspace_id, external_id, email) VALUES ($1,$2,'a1','a1@acme.com')",
      [P_A, WS_A],
    );
    await world.pool.query(
      "INSERT INTO profiles (id, workspace_id, external_id, email) VALUES ($1,$2,'b1','b1@beta.com')",
      [P_B, WS_B],
    );
    // A behavioural event (info), an email delivery (success) + bounce (failure),
    // and a send (success) for A — at increasing times so order is deterministic.
    await world.pool.query(
      "INSERT INTO events (event_id, workspace_id, profile_id, type, occurred_at) VALUES (gen_random_uuid(),$1,$2,'page_view','2026-01-01T00:00:00Z')",
      [WS_A, P_A],
    );
    await world.pool.query(
      "INSERT INTO email_events (workspace_id, profile_id, type, occurred_at) VALUES ($1,$2,'delivery','2026-01-02T00:00:00Z')",
      [WS_A, P_A],
    );
    await world.pool.query(
      "INSERT INTO email_events (workspace_id, profile_id, type, sub_type, occurred_at) VALUES ($1,$2,'bounce','Permanent','2026-01-03T00:00:00Z')",
      [WS_A, P_A],
    );
    await world.pool.query(
      "INSERT INTO messages_log (workspace_id, profile_id, status, sent_at) VALUES ($1,$2,'sent','2026-01-04T00:00:00Z')",
      [WS_A, P_A],
    );
    // B activity — must NEVER appear in A's feed.
    await world.pool.query(
      "INSERT INTO email_events (workspace_id, profile_id, type, occurred_at) VALUES ($1,$2,'complaint','2026-01-05T00:00:00Z')",
      [WS_B, P_B],
    );
  });

  afterAll(async () => {
    if (world) {
      await cleanup();
      await world.pool.end();
    }
  });

  async function cleanup(): Promise<void> {
    for (const ws of [WS_A, WS_B]) {
      await world.pool.query('DELETE FROM messages_log WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM outbox WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM email_events WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM events WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM profiles WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM workspace_users WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM workspaces WHERE id = $1', [ws]);
    }
  }

  async function activity(query: Record<string, string> = {}): Promise<Row[]> {
    const r = await call(world.env, 'GET', '/activity', { token: tokA(), query });
    expect(r.status).toBe(200);
    return (r.body as { activity: Row[] }).activity;
  }

  it('merges all sources, newest-first, and never shows another tenant', async () => {
    const rows = await activity();
    // The send row's type is now the MEDIUM (email) — source stays 'send'.
    expect(rows.map((r) => `${r.source}:${r.type}`)).toEqual([
      'send:email',
      'email:bounce',
      'email:delivery',
      'event:page_view',
    ]);
    // No B row (the complaint) leaks in.
    expect(rows.some((r) => r.type === 'complaint')).toBe(false);
    // profile email is resolved.
    expect(rows[0]?.email).toBe('a1@acme.com');
  });

  it('derives outcome (success/failure/info)', async () => {
    const byType = Object.fromEntries((await activity()).map((r) => [r.type, r.outcome]));
    expect(byType['delivery']).toBe('success');
    expect(byType['email']).toBe('success'); // the send row (medium=email, status=sent)
    expect(byType['bounce']).toBe('failure');
    expect(byType['page_view']).toBe('info');
  });

  it('filters by outcome=failure', async () => {
    const rows = await activity({ outcome: 'failure' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe('bounce');
  });

  it('filters by source=email', async () => {
    const rows = await activity({ source: 'email' });
    expect(rows.every((r) => r.source === 'email')).toBe(true);
    expect(rows).toHaveLength(2);
  });

  it('filters by a datetime window', async () => {
    const rows = await activity({ from: '2026-01-02T00:00:00Z', to: '2026-01-03T12:00:00Z' });
    expect(rows.map((r) => r.type).sort()).toEqual(['bounce', 'delivery']);
  });

  it('a different workspace sees an empty feed (isolation)', async () => {
    // A token active on B (USER is not a member of B) is rejected upstream; assert
    // instead that A's feed excludes B and that the type filter is scoped.
    const rows = await activity({ type: 'complaint' });
    expect(rows).toHaveLength(0);
  });
  // The profile's Activity tab: one person's rows only — including a bounce report
  // that names only the message, which reaches the person through that message.
  it('filters by profile_id, following a profile-less bounce to its message', async () => {
    const P_A2 = '0a0b0c04-0000-4000-8000-0000000000c3';
    await world.pool.query(
      "INSERT INTO profiles (id, workspace_id, external_id, email) VALUES ($1,$2,'a2','a2@acme.com')",
      [P_A2, WS_A],
    );
    await world.pool.query(
      "INSERT INTO events (event_id, workspace_id, profile_id, type, occurred_at) VALUES (gen_random_uuid(),$1,$2,'signup','2026-03-01T00:00:00Z')",
      [WS_A, P_A2],
    );
    await world.pool.query(
      "INSERT INTO messages_log (workspace_id, profile_id, status, ses_message_id, sent_at) VALUES ($1,$2,'sent','msg-p2','2026-03-02T00:00:00Z')",
      [WS_A, P_A2],
    );
    await world.pool.query(
      "INSERT INTO email_events (workspace_id, ses_message_id, profile_id, type, sub_type, occurred_at) VALUES ($1,'msg-p2',NULL,'bounce','5.7.1','2026-03-02T00:01:00Z')",
      [WS_A],
    );
    try {
      const rows = await activity({ profile_id: P_A2 });
      expect(rows.map((r) => `${r.source}:${r.type}`)).toEqual(['email:bounce', 'send:email', 'event:signup']);
      expect(rows.every((r) => r.email === 'a2@acme.com')).toBe(true);
      // The other profile's rows are left out.
      expect((await activity({ profile_id: P_A })).some((r) => r.email === 'a2@acme.com')).toBe(false);
      // A malformed id is a 400, not a database error.
      const bad = await call(world.env, 'GET', '/activity', { token: tokA(), query: { profile_id: 'nope' } });
      expect(bad.status).toBe(400);
    } finally {
      await world.pool.query("DELETE FROM email_events WHERE ses_message_id = 'msg-p2'");
      await world.pool.query("DELETE FROM messages_log WHERE ses_message_id = 'msg-p2'");
      await world.pool.query('DELETE FROM events WHERE profile_id = $1', [P_A2]);
      await world.pool.query('DELETE FROM profiles WHERE id = $1', [P_A2]);
    }
  });

  // A self-hosted bounce report knows only the message id. The feed must still
  // name the person (via the message) and say what failed, in plain words, and
  // which broadcast/automation sent it.
  it('links a profile-less bounce to its message, profile and explanation', async () => {
    await world.pool.query(
      "INSERT INTO messages_log (workspace_id, profile_id, status, ses_message_id, subject, sent_at) VALUES ($1,$2,'sent','msg-bounce-1','Your March invoice','2026-02-01T00:00:00Z')",
      [WS_A, P_A],
    );
    await world.pool.query(
      `INSERT INTO email_events (workspace_id, ses_message_id, profile_id, type, sub_type, raw, occurred_at)
       VALUES ($1,'msg-bounce-1',NULL,'bounce','5.7.1',
               '{"recipient":"a1@acme.com","diagnostic":"550 5.7.1 Message rejected"}'::jsonb,'2026-02-01T00:01:00Z')`,
      [WS_A],
    );
    try {
      const rows = (await call(world.env, 'GET', '/activity', {
        token: tokA(),
        query: { from: '2026-02-01T00:00:30Z', to: '2026-02-01T00:02:00Z' },
      })).body as { activity: Array<Row & { profile_id: string | null; context: any }> };
      const b = rows.activity.find((r) => r.type === 'bounce')!;
      expect(b.profile_id).toBe(P_A);
      expect(b.email).toBe('a1@acme.com');
      // 5.7.x refuses the sender, so it is not a permanent failure of this address.
      expect(b.context.failure).toMatchObject({ code: '5.7.1', permanent: false, address: 'a1@acme.com' });
      expect(b.context.failure.server_said).toBe('550 5.7.1 Message rejected');
      // What the send was about — the subject the person actually received.
      expect(b.context.message).toMatchObject({ kind: 'transactional', subject: 'Your March invoice' });
    } finally {
      await world.pool.query("DELETE FROM email_events WHERE ses_message_id = 'msg-bounce-1'");
      await world.pool.query("DELETE FROM messages_log WHERE ses_message_id = 'msg-bounce-1'");
    }
  });

  // A message that is queued but has not gone out writes no messages_log row. It must
  // still be visible, with its reason — otherwise a broadcast reads "sent" with zero
  // sends and nothing anywhere says why.
  describe('messages still waiting in the outbox', () => {
    const insert = (status: string, lastError: string | null, attempts = 0) =>
      world.pool.query(
        `INSERT INTO outbox (workspace_id, profile_id, status, attempts, last_error, payload)
         VALUES ($1,$2,$3,$4,$5,'{"medium":"email"}'::jsonb)`,
        [WS_A, P_A, status, attempts, lastError],
      );
    const clear = () => world.pool.query('DELETE FROM outbox WHERE workspace_id = $1', [WS_A]);

    it('shows a retrying send with its reason', async () => {
      await insert('pending', 'connect ECONNREFUSED 10.0.0.1:587', 3);
      try {
        const row = (await activity({ source: 'send' })).find((r) => r.outcome === 'info');
        expect(row?.type).toBe('email');
        expect(row?.detail).toContain('connect ECONNREFUSED');
        expect(row?.detail).toContain('attempt 3');
        expect(row?.email).toBe('a1@acme.com');
      } finally {
        await clear();
      }
    });

    it('shows a refused send as a failure', async () => {
      await insert('refused', 'workspace not verified');
      try {
        const row = (await activity({ outcome: 'failure', source: 'send' }))[0];
        expect(row?.detail).toContain('workspace not verified');
      } finally {
        await clear();
      }
    });

    // A row that is merely queued and has never failed is not news.
    it('does not list a pending row that has no reason', async () => {
      await insert('pending', null);
      try {
        expect((await activity({ source: 'send' })).filter((r) => r.outcome === 'info')).toHaveLength(0);
      } finally {
        await clear();
      }
    });
  });
});
