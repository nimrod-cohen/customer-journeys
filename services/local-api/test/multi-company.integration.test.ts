// A person may belong to SEVERAL companies, with a role PER company. REAL Postgres.
//
// The guarantee that matters: whatever company the session is acting in, the role and
// the reachable workspaces come from THAT company's row only. An owner of company A
// who is a marketer in company B is a marketer while working in B — never an owner.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { makeWorld, call, type TestWorld } from './seed.js';
import { devLogin, switchWorkspace } from '../src/session.js';
import { decodeDevToken } from '../src/auth.js';

const P = 'b17c0a11-0000-4000-8000-';
const CO_A = `${P}0000000000c1`;
const CO_B = `${P}0000000000c2`;
const CO_C = `${P}0000000000c3`;
const CO_X = `${P}0000000000c4`;
const WS_A1 = `${P}000000000a01`;
const WS_B1 = `${P}000000000b01`;
const WS_B2 = `${P}000000000b02`;
const WS_X1 = `${P}000000000d01`;
const USER = `${P}0000000000e1`; // owner in A, marketer in B (granted B1), accounting in C
const B_OWNER = `${P}0000000000e2`;
const NEWBIE = `${P}0000000000e3`; // owner in A only, later added to B
const ALL_USERS = [USER, B_OWNER, NEWBIE];
const ALL_CO = [CO_A, CO_B, CO_C, CO_X];
const ALL_WS = [WS_A1, WS_B1, WS_B2, WS_X1];

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;

describeMaybe('multi-company users (real Postgres)', () => {
  let world: TestWorld;
  const bearer = (t: string) => `Bearer ${t}`;

  async function login(body: Record<string, unknown>): Promise<{ token: string; workspace_id: string | null }> {
    const r = await devLogin(world.env.lookups, world.pool, body);
    expect(r.status).toBe(200);
    return r.body as { token: string; workspace_id: string | null };
  }
  async function switchTo(token: string, body: Record<string, unknown>) {
    return switchWorkspace(world.env.lookups, world.pool, bearer(token), body);
  }

  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    await world.pool.query(
      "INSERT INTO companies (id, name) VALUES ($1,'MC Alpha'), ($2,'MC Beta'), ($3,'MC Gamma'), ($4,'MC Other')",
      ALL_CO,
    );
    await world.pool.query(
      `INSERT INTO workspaces (id, name, status, company_id) VALUES
         ($1,'A1','active',$5), ($2,'B1','active',$6), ($3,'B2','active',$6), ($4,'X1','active',$7)`,
      [WS_A1, WS_B1, WS_B2, WS_X1, CO_A, CO_B, CO_X],
    );
    for (const [id, email] of [
      [USER, 'multi@mc.demo'],
      [B_OWNER, 'bowner@mc.demo'],
      [NEWBIE, 'newbie@mc.demo'],
    ] as const) {
      await world.pool.query('INSERT INTO users (id, email) VALUES ($1,$2)', [id, email]);
    }
    await world.pool.query(
      `INSERT INTO company_users (company_id, user_id, role) VALUES
         ($1,$4,'owner'), ($2,$4,'marketer'), ($3,$4,'accounting'), ($2,$5,'owner'), ($1,$6,'owner')`,
      [CO_A, CO_B, CO_C, USER, B_OWNER, NEWBIE],
    );
    await world.pool.query("INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'marketer')", [
      WS_B1,
      USER,
    ]);
  });

  afterAll(async () => {
    if (world) {
      await cleanup();
      await world.pool.end();
    }
  });

  async function cleanup(): Promise<void> {
    await world.pool.query('DELETE FROM workspace_users WHERE workspace_id = ANY($1)', [ALL_WS]);
    await world.pool.query('DELETE FROM workspaces WHERE id = ANY($1)', [ALL_WS]);
    await world.pool.query('DELETE FROM companies WHERE id = ANY($1)', [ALL_CO]);
    await world.pool.query('DELETE FROM users WHERE id = ANY($1)', [ALL_USERS]);
  }

  it('an owner can add someone who already belongs to another company', async () => {
    const t = await login({ user_id: B_OWNER });
    const r = await call(world.env, 'POST', '/company/users', {
      token: bearer(t.token),
      body: { email: 'newbie@mc.demo', role: 'marketer', workspace_ids: [WS_B2] },
    });
    expect(r.status).toBe(201);
    const rows = await world.pool.query('SELECT company_id, role FROM company_users WHERE user_id = $1 ORDER BY role', [NEWBIE]);
    expect(rows.rows).toEqual([
      { company_id: CO_B, role: 'marketer' },
      { company_id: CO_A, role: 'owner' },
    ]);
  });

  it('logs in to the first company by name, and /me lists every company of the user', async () => {
    const t = await login({ user_id: USER });
    expect(t.workspace_id).toBe(WS_A1); // "MC Alpha" sorts first
    const me = await call(world.env, 'GET', '/me', { token: bearer(t.token) });
    const body = me.body as {
      company_id: string;
      role: string;
      memberships: Array<{ workspaceId: string }>;
      companies: Array<{ id: string; name: string; role: string }>;
    };
    expect(body.company_id).toBe(CO_A);
    expect(body.role).toBe('owner');
    expect(body.memberships.map((m) => m.workspaceId)).toEqual([WS_A1]); // only the ACTIVE company's
    expect(body.companies.map((c) => [c.name, c.role])).toEqual([
      ['MC Alpha', 'owner'],
      ['MC Beta', 'marketer'],
      ['MC Gamma', 'accounting'],
    ]);
  });

  it('a login can ask for a company and lands in its first reachable workspace', async () => {
    const t = await login({ user_id: USER, company_id: CO_B });
    expect(t.workspace_id).toBe(WS_B1);
  });

  it('switching company carries THAT company role: owner in A is only a marketer in B', async () => {
    const a = await login({ user_id: USER });
    const ownerView = await call(world.env, 'GET', '/company/users', { token: bearer(a.token) });
    expect(ownerView.status).toBe(200);

    const s = await switchTo(a.token, { company_id: CO_B });
    expect(s.status).toBe(200);
    const b = s.body as { token: string; workspace_id: string };
    expect(b.workspace_id).toBe(WS_B1); // B2 is not granted
    expect(decodeDevToken(b.token)?.company_id).toBe(CO_B);

    const marketerView = await call(world.env, 'GET', '/company/users', { token: bearer(b.token) });
    expect(marketerView.status).toBe(403);
    const me = await call(world.env, 'GET', '/me', { token: bearer(b.token) });
    expect((me.body as { role: string; company_id: string }).role).toBe('marketer');
    expect((me.body as { company_id: string }).company_id).toBe(CO_B);
  });

  it("can't reach a workspace that isn't granted in the other company", async () => {
    const a = await login({ user_id: USER });
    const s = await switchTo(a.token, { workspace_id: WS_B2 });
    expect(s.status).toBe(403);
  });

  it("can't switch to a company the user doesn't belong to", async () => {
    const a = await login({ user_id: USER });
    const s = await switchTo(a.token, { company_id: CO_X });
    expect(s.status).toBe(403);
    const w = await switchTo(a.token, { workspace_id: WS_X1 });
    expect(w.status).toBe(403);
  });

  it('switching by workspace picks up that workspace company', async () => {
    const a = await login({ user_id: USER });
    const s = await switchTo(a.token, { workspace_id: WS_B1 });
    expect(s.status).toBe(200);
    expect(decodeDevToken((s.body as { token: string }).token)?.company_id).toBe(CO_B);
  });

  it('switching into a company where the user is accounting gives a workspace-less session there', async () => {
    const a = await login({ user_id: USER });
    const s = await switchTo(a.token, { company_id: CO_C });
    expect(s.status).toBe(200);
    const c = s.body as { token: string; workspace_id: string | null };
    expect(c.workspace_id).toBeNull();
    const me = await call(world.env, 'GET', '/me', { token: bearer(c.token) });
    expect((me.body as { role: string; company_id: string }).role).toBe('accounting');
    expect((me.body as { company_id: string }).company_id).toBe(CO_C);
    // …and nothing of company A is reachable from it.
    const users = await call(world.env, 'GET', '/company/users', { token: bearer(c.token) });
    expect(users.status).toBe(403);
  });
});
