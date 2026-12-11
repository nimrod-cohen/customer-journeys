// Company settings → Users, REAL Postgres:
//  1. The users routes act on the company of the ACTIVE workspace. A platform admin
//     who belongs to company A and is viewing a workspace of company B must see and
//     change B's users — never A's (the old claim-first resolution added people to
//     the admin's OWN company while the screen was titled with B's name).
//  2. PUT /company/users/:userId/password — an owner sets a member's password
//     directly, for an account whose mailbox can't receive the invite/reset email
//     (e.g. a demo login for Meta's App Review).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { makeWorld, tokenFor, call, type TestWorld } from './seed.js';
import { verifyPassword } from '../src/creds.js';

const WS = 'a5e7a5e7-0000-4000-8000-000000000a01';
const ADMIN_HOME_WS = 'a5e7a5e7-0000-4000-8000-000000000a02';
const ADMIN = 'a5e7a5e7-0000-4000-8000-0000000000b1';
const OTHER_ADMIN = 'a5e7a5e7-0000-4000-8000-0000000000b2';
const REVIEWER = 'a5e7a5e7-0000-4000-8000-0000000000b3';
const OUTSIDER = 'a5e7a5e7-0000-4000-8000-0000000000b4';
const OWNER = 'a5e7a5e7-0000-4000-8000-0000000000b5';
const MARKETER = 'a5e7a5e7-0000-4000-8000-0000000000b6';
const CO = 'a5e7a5e7-0000-4000-8000-0000000000c1';
const OTHER_CO = 'a5e7a5e7-0000-4000-8000-0000000000c2';
const ALL_USERS = [ADMIN, OTHER_ADMIN, REVIEWER, OUTSIDER, OWNER, MARKETER];

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;

describeMaybe('company users: scope + set password (real Postgres)', () => {
  let world: TestWorld;
  const pwUrl = (user: string) => `/company/users/${user}/password`;

  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    await world.pool.query("INSERT INTO companies (id, name) VALUES ($1,'PwCo'), ($2,'PwHomeCo')", [CO, OTHER_CO]);
    await world.pool.query(
      "INSERT INTO workspaces (id, name, status, company_id) VALUES ($1,'W','active',$2), ($3,'Home','active',$4)",
      [WS, CO, ADMIN_HOME_WS, OTHER_CO],
    );
    await world.pool.query('INSERT INTO platform_admins (user_id) VALUES ($1), ($2)', [ADMIN, OTHER_ADMIN]);
    for (const [id, email] of [
      [REVIEWER, 'reviewer@pw.demo'],
      [OUTSIDER, 'outsider@pw.demo'],
      [OTHER_ADMIN, 'admin2@pw.demo'],
      [OWNER, 'owner@pw.demo'],
      [MARKETER, 'marketer@pw.demo'],
    ] as const) {
      await world.pool.query('INSERT INTO users (id, email) VALUES ($1,$2)', [id, email]);
    }
    // ADMIN belongs to OTHER_CO (their "home" company) but views CO's workspace.
    await world.pool.query(
      `INSERT INTO company_users (company_id, user_id, role) VALUES
         ($1,$2,'owner'), ($1,$3,'marketer'), ($1,$4,'owner'), ($1,$5,'marketer'),
         ($6,$7,'owner'), ($6,$8,'owner')`,
      [CO, REVIEWER, OTHER_ADMIN, OWNER, MARKETER, OTHER_CO, OUTSIDER, ADMIN],
    );
    await world.pool.query("INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'marketer')", [
      WS,
      MARKETER,
    ]);
  });

  afterAll(async () => {
    if (world) {
      await cleanup();
      await world.pool.end();
    }
  });

  async function cleanup(): Promise<void> {
    await world.pool.query('DELETE FROM admin_audit_log WHERE user_id = ANY($1)', [ALL_USERS]);
    await world.pool.query('DELETE FROM user_auth_tokens WHERE user_id = ANY($1)', [ALL_USERS]);
    await world.pool.query('DELETE FROM platform_admins WHERE user_id = ANY($1)', [ALL_USERS]);
    await world.pool.query('DELETE FROM workspace_users WHERE workspace_id = ANY($1)', [[WS, ADMIN_HOME_WS]]);
    await world.pool.query('DELETE FROM workspaces WHERE id = ANY($1)', [[WS, ADMIN_HOME_WS]]);
    await world.pool.query('DELETE FROM companies WHERE id = ANY($1)', [[CO, OTHER_CO]]);
    await world.pool.query('DELETE FROM users WHERE id = ANY($1)', [ALL_USERS]);
  }

  async function hashOf(id: string): Promise<string | null> {
    const r = await world.pool.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = $1', [id]);
    return r.rows[0]?.password_hash ?? null;
  }

  it("lists the VIEWED workspace's company to a platform admin from another company", async () => {
    const r = await call(world.env, 'GET', '/company/users', { token: tokenFor(ADMIN, WS) });
    expect(r.status).toBe(200);
    const emails = (r.body as { users: Array<{ email: string }> }).users.map((u) => u.email);
    expect(emails).toContain('reviewer@pw.demo');
    expect(emails).not.toContain('outsider@pw.demo');
  });

  it("an owner sets a member's password; it works and voids any pending invite link", async () => {
    await world.pool.query(
      "INSERT INTO user_auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ('pw-test-hash', $1, 'invite', now() + interval '1 day')",
      [REVIEWER],
    );
    const r = await call(world.env, 'PUT', pwUrl(REVIEWER), {
      token: tokenFor(OWNER, WS),
      body: { password: 'Sup3r-secret-pw' },
    });
    expect(r.status).toBe(200);
    expect(verifyPassword('Sup3r-secret-pw', await hashOf(REVIEWER))).toBe(true);
    const t = await world.pool.query("SELECT used_at FROM user_auth_tokens WHERE token_hash = 'pw-test-hash'");
    expect(t.rows[0]?.used_at).not.toBeNull();
  });

  it('a platform admin can set it in the company being viewed, audited without the password', async () => {
    const r = await call(world.env, 'PUT', pwUrl(REVIEWER), {
      token: tokenFor(ADMIN, WS),
      body: { password: 'another-password' },
    });
    expect(r.status).toBe(200);
    expect(verifyPassword('another-password', await hashOf(REVIEWER))).toBe(true);
    const { rows } = await world.pool.query<{ action: string; detail: Record<string, unknown> }>(
      'SELECT action, detail FROM admin_audit_log WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
      [ADMIN],
    );
    expect(rows[0]?.action).toBe('admin.set_user_password');
    expect(rows[0]?.detail).toMatchObject({ company_id: CO, target_user_id: REVIEWER });
    expect(JSON.stringify(rows[0]?.detail)).not.toContain('another-password');
  });

  it('refuses a password shorter than 8 characters and changes nothing', async () => {
    const before = await hashOf(REVIEWER);
    const r = await call(world.env, 'PUT', pwUrl(REVIEWER), { token: tokenFor(OWNER, WS), body: { password: 'short' } });
    expect(r.status).toBe(400);
    expect(await hashOf(REVIEWER)).toBe(before);
  });

  it('404s a user from another company', async () => {
    const r = await call(world.env, 'PUT', pwUrl(OUTSIDER), {
      token: tokenFor(OWNER, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(404);
    expect(await hashOf(OUTSIDER)).toBeNull();
  });

  it('refuses someone who also belongs to another company — an owner could add them, then take the account over', async () => {
    await world.pool.query("INSERT INTO company_users (company_id, user_id, role) VALUES ($1,$2,'marketer')", [CO, OUTSIDER]);
    try {
      const r = await call(world.env, 'PUT', pwUrl(OUTSIDER), {
        token: tokenFor(OWNER, WS),
        body: { password: 'long-enough-pw' },
      });
      expect(r.status).toBe(403);
      expect(await hashOf(OUTSIDER)).toBeNull();
    } finally {
      await world.pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [CO, OUTSIDER]);
    }
  });

  it("never sets a platform admin's password", async () => {
    const r = await call(world.env, 'PUT', pwUrl(OTHER_ADMIN), {
      token: tokenFor(OWNER, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(403);
    expect(await hashOf(OTHER_ADMIN)).toBeNull();
  });

  it('is 403 for a marketer', async () => {
    const r = await call(world.env, 'PUT', pwUrl(REVIEWER), {
      token: tokenFor(MARKETER, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(403);
  });

  it('the system-admin route is gone', async () => {
    const r = await call(world.env, 'PUT', `/admin/companies/${CO}/users/${REVIEWER}/password`, {
      token: tokenFor(ADMIN, WS),
      body: { password: 'long-enough-pw' },
    });
    expect(r.status).toBe(404);
  });
});
