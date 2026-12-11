// PUT /admin/companies/:id/users/:userId/password — a platform admin sets a
// company user's password directly. The only way in for an account whose mailbox
// can't receive the invite/reset email (e.g. a demo login for Meta's App Review).
// REAL Postgres. Proves: it sets a working credential, it is audited WITHOUT the
// password, it is scoped to the named company, it never touches another platform
// admin, and it voids any outstanding invite/reset link.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { makeWorld, tokenFor, call, type TestWorld } from './seed.js';
import { verifyPassword } from '../src/creds.js';

const WS = 'a5e7a5e7-0000-4000-8000-000000000a01';
const ADMIN = 'a5e7a5e7-0000-4000-8000-0000000000b1';
const OTHER_ADMIN = 'a5e7a5e7-0000-4000-8000-0000000000b2';
const REVIEWER = 'a5e7a5e7-0000-4000-8000-0000000000b3';
const OUTSIDER = 'a5e7a5e7-0000-4000-8000-0000000000b4';
const CO = 'a5e7a5e7-0000-4000-8000-0000000000c1';
const OTHER_CO = 'a5e7a5e7-0000-4000-8000-0000000000c2';

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;

describeMaybe('admin sets a user password (real Postgres)', () => {
  let world: TestWorld;
  const url = (co: string, user: string) => `/admin/companies/${co}/users/${user}/password`;

  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    await world.pool.query("INSERT INTO companies (id, name) VALUES ($1,'PwCo'), ($2,'PwOtherCo')", [CO, OTHER_CO]);
    await world.pool.query("INSERT INTO workspaces (id, name, status, company_id) VALUES ($1,'W','active',$2)", [WS, CO]);
    await world.pool.query('INSERT INTO platform_admins (user_id) VALUES ($1), ($2)', [ADMIN, OTHER_ADMIN]);
    for (const [id, email] of [
      [REVIEWER, 'reviewer@pw.demo'],
      [OUTSIDER, 'outsider@pw.demo'],
      [OTHER_ADMIN, 'admin2@pw.demo'],
    ] as const) {
      await world.pool.query('INSERT INTO users (id, email) VALUES ($1,$2)', [id, email]);
    }
    await world.pool.query(
      "INSERT INTO company_users (company_id, user_id, role) VALUES ($1,$2,'owner'), ($1,$3,'marketer'), ($4,$5,'owner')",
      [CO, REVIEWER, OTHER_ADMIN, OTHER_CO, OUTSIDER],
    );
  });

  afterAll(async () => {
    if (world) {
      await cleanup();
      await world.pool.end();
    }
  });

  async function cleanup(): Promise<void> {
    const users = [ADMIN, OTHER_ADMIN, REVIEWER, OUTSIDER];
    await world.pool.query('DELETE FROM admin_audit_log WHERE user_id = ANY($1)', [users]);
    await world.pool.query('DELETE FROM user_auth_tokens WHERE user_id = ANY($1)', [users]);
    await world.pool.query('DELETE FROM platform_admins WHERE user_id = ANY($1)', [users]);
    await world.pool.query('DELETE FROM workspace_users WHERE workspace_id = $1', [WS]);
    await world.pool.query('DELETE FROM workspaces WHERE id = $1', [WS]);
    await world.pool.query('DELETE FROM companies WHERE id = ANY($1)', [[CO, OTHER_CO]]);
    await world.pool.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  }

  async function hashOf(id: string): Promise<string | null> {
    const r = await world.pool.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = $1', [id]);
    return r.rows[0]?.password_hash ?? null;
  }

  it('sets a working password, audited without the password itself', async () => {
    const r = await call(world.env, 'PUT', url(CO, REVIEWER), {
      token: tokenFor(ADMIN, WS),
      body: { password: 'Sup3r-secret-pw' },
    });
    expect(r.status).toBe(200);
    expect(verifyPassword('Sup3r-secret-pw', await hashOf(REVIEWER))).toBe(true);

    const { rows } = await world.pool.query<{ action: string; detail: Record<string, unknown> }>(
      'SELECT action, detail FROM admin_audit_log WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
      [ADMIN],
    );
    expect(rows[0]?.action).toBe('admin.set_user_password');
    expect(rows[0]?.detail).toMatchObject({ company_id: CO, target_user_id: REVIEWER });
    expect(JSON.stringify(rows[0]?.detail)).not.toContain('Sup3r-secret-pw');
  });

  it('voids any outstanding invite or reset link for that user', async () => {
    await world.pool.query(
      "INSERT INTO user_auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ('pw-test-hash', $1, 'invite', now() + interval '1 day')",
      [REVIEWER],
    );
    const r = await call(world.env, 'PUT', url(CO, REVIEWER), {
      token: tokenFor(ADMIN, WS),
      body: { password: 'another-password' },
    });
    expect(r.status).toBe(200);
    const t = await world.pool.query("SELECT used_at FROM user_auth_tokens WHERE token_hash = 'pw-test-hash'");
    expect(t.rows[0]?.used_at).not.toBeNull();
  });

  it('refuses a password shorter than 8 characters and changes nothing', async () => {
    const before = await hashOf(REVIEWER);
    const r = await call(world.env, 'PUT', url(CO, REVIEWER), { token: tokenFor(ADMIN, WS), body: { password: 'short' } });
    expect(r.status).toBe(400);
    expect(await hashOf(REVIEWER)).toBe(before);
  });

  it('404s a user who is not in the named company', async () => {
    const r = await call(world.env, 'PUT', url(CO, OUTSIDER), {
      token: tokenFor(ADMIN, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(404);
    expect(await hashOf(OUTSIDER)).toBeNull();
  });

  it("never sets another platform admin's password", async () => {
    const r = await call(world.env, 'PUT', url(CO, OTHER_ADMIN), {
      token: tokenFor(ADMIN, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(403);
    expect(await hashOf(OTHER_ADMIN)).toBeNull();
  });

  it('is 403 for a non-admin', async () => {
    const r = await call(world.env, 'PUT', url(CO, REVIEWER), {
      token: tokenFor(REVIEWER, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(403);
  });
});
