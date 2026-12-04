// Integration (real Postgres): the Journeys tab + the list's publishable flag.
//
// Covers:
//   - GET /automations/:id/enrollments returns THIS automation's enrollments joined to
//     profiles for the email, newest-enrolled first, with status + current_node +
//     timestamps; everything workspace-scoped (a cross-workspace automation id → 404,
//     a foreign tenant's enrollments never surface — inv.1/inv.2).
//   - GET /automations LIST returns `hasDraft` per automation (a draft differing from
//     live → true; no draft → false) — the list's "Publish…" gate.
//   - POST /automations/:id/revert refuses (409) a revert to the ALREADY-LIVE version
//     (defense-in-depth; the UI hides the button).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { makeWorld, tokenFor, call, type TestWorld } from './seed.js';

const WS = '0c0d0eab-0000-4000-8000-000000000a01';
const WS_B = '0c0d0eab-0000-4000-8000-000000000a02';
const USER = '0c0d0eab-0000-4000-8000-0000000000b1';
const USER_B = '0c0d0eab-0000-4000-8000-0000000000b2';

const DEF = {
  startNode: 'start',
  nodes: { start: { type: 'trigger', kind: 'manual', next: 'x' }, x: { type: 'exit' } },
};
const DRAFT_DEF = {
  startNode: 'start',
  nodes: { start: { type: 'trigger', kind: 'manual', next: 'w' }, w: { type: 'wait', delay: { seconds: 60 }, next: 'x' }, x: { type: 'exit' } },
};

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;

describeMaybe('GET /automations/:id/enrollments + list hasDraft (real Postgres)', () => {
  let world: TestWorld;
  const tok = () => tokenFor(USER, WS);

  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    for (const [ws, user] of [[WS, USER], [WS_B, USER_B]] as const) {
      await world.pool.query("INSERT INTO workspaces (id, name, status) VALUES ($1,'W','active')", [ws]);
      await world.pool.query("INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'owner')", [ws, user]);
    }
  });

  afterAll(async () => {
    if (world) {
      await cleanup();
      await world.pool.end();
    }
  });

  async function cleanup(): Promise<void> {
    for (const ws of [WS, WS_B]) {
      await world.pool.query('DELETE FROM activity_log WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM outbox WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM automation_enrollments WHERE workspace_id = $1', [ws]);
      await world.pool.query("UPDATE automations SET active_version_id = NULL WHERE workspace_id = $1", [ws]);
      await world.pool.query('DELETE FROM automation_versions WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM automations WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM profiles WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM workspace_users WHERE workspace_id = $1', [ws]);
      await world.pool.query('DELETE FROM workspaces WHERE id = $1', [ws]);
    }
  }

  async function makeAutomation(ws: string, opts: { draft?: boolean } = {}): Promise<string> {
    const r = await world.pool.query<{ id: string }>(
      "INSERT INTO automations (workspace_id, name, definition, draft_definition, status) VALUES ($1,'C',$2::jsonb,$3::jsonb,'draft') RETURNING id",
      [ws, JSON.stringify(DEF), opts.draft ? JSON.stringify(DRAFT_DEF) : null],
    );
    return r.rows[0]!.id;
  }

  async function enroll(ws: string, automationId: string, email: string, status: string, node: string): Promise<string> {
    const p = await world.pool.query<{ id: string }>(
      'INSERT INTO profiles (workspace_id, email) VALUES ($1,$2) RETURNING id',
      [ws, email],
    );
    await world.pool.query(
      'INSERT INTO automation_enrollments (workspace_id, automation_id, profile_id, current_node, status) VALUES ($1,$2,$3,$4,$5)',
      [ws, automationId, p.rows[0]!.id, node, status],
    );
    return p.rows[0]!.id;
  }

  it('lists the automation enrollments joined to profiles, newest-enrolled first', async () => {
    const camp = await makeAutomation(WS);
    await enroll(WS, camp, 'first@a.test', 'completed', 'x');
    // Force a later enrolled_at on the second so ordering is deterministic.
    const p2 = await enroll(WS, camp, 'second@a.test', 'active', 'start');
    await world.pool.query("UPDATE automation_enrollments SET enrolled_at = now() + interval '1 minute' WHERE profile_id = $1", [p2]);

    const res = await call(world.env, 'GET', `/automations/${camp}/enrollments`, { token: tok() });
    expect(res.status).toBe(200);
    const list = (res.body as { enrollments: Array<Record<string, unknown>> }).enrollments;
    expect(list).toHaveLength(2);
    // Newest enrolled first.
    expect(list[0]!.email).toBe('second@a.test');
    expect(list[0]!.status).toBe('active');
    expect(list[0]!.current_node).toBe('start');
    expect(list[0]!.enrolled_at).toBeTruthy();
    expect(list[0]!.updated_at).toBeTruthy();
    expect(list[1]!.email).toBe('first@a.test');
    expect(list[1]!.status).toBe('completed');
  });

  it('a cross-workspace automation id → 404 (no foreign enrollments leak, inv.2)', async () => {
    const campB = await makeAutomation(WS_B);
    await enroll(WS_B, campB, 'beta@b.test', 'active', 'start');
    // WS token asking for WS_B's automation → 404.
    const res = await call(world.env, 'GET', `/automations/${campB}/enrollments`, { token: tok() });
    expect(res.status).toBe(404);
  });

  it('GET /automations LIST returns hasDraft (true when a draft differs from live, else false)', async () => {
    const withDraft = await makeAutomation(WS, { draft: true });
    const noDraft = await makeAutomation(WS);
    const res = await call(world.env, 'GET', '/automations', { token: tok() });
    expect(res.status).toBe(200);
    const byId = new Map(
      (res.body as { automations: Array<{ id: string; hasDraft: boolean }> }).automations.map((c) => [c.id, c.hasDraft]),
    );
    expect(byId.get(withDraft)).toBe(true);
    expect(byId.get(noDraft)).toBe(false);
  });

  it('revert to the ALREADY-LIVE version → 409 (defense-in-depth)', async () => {
    const camp = await makeAutomation(WS);
    // Publish v1 → it becomes active_version_id.
    const pub = await world.pool.query<{ id: string }>(
      `INSERT INTO automation_versions (workspace_id, automation_id, version, name, definition)
       VALUES ($1,$2,1,'v1',$3::jsonb) RETURNING id`,
      [WS, camp, JSON.stringify(DEF)],
    );
    await world.pool.query('UPDATE automations SET active_version_id = $1 WHERE id = $2', [pub.rows[0]!.id, camp]);
    const res = await call(world.env, 'POST', `/automations/${camp}/revert`, {
      token: tok(),
      body: { version_id: pub.rows[0]!.id },
    });
    expect(res.status).toBe(409);
  });

  it('returns the active count and how many are on each step (over everyone, not the page)', async () => {
    const camp = await makeAutomation(WS);
    await enroll(WS, camp, 'c1@a.test', 'active', 'w');
    await enroll(WS, camp, 'c2@a.test', 'active', 'w');
    await enroll(WS, camp, 'c3@a.test', 'active', 'start');
    await enroll(WS, camp, 'c4@a.test', 'completed', 'x');
    const res = await call(world.env, 'GET', `/automations/${camp}/enrollments`, { token: tok() });
    const body = res.body as { active: number; activeByNode: Record<string, number> };
    expect(body.active).toBe(3);
    expect(body.activeByNode).toEqual({ w: 2, start: 1 });
  });

  it('removes an active person: exited, pending sends cancelled, logged; a finished one → 409', async () => {
    const camp = await makeAutomation(WS);
    const p = await enroll(WS, camp, 'rm@a.test', 'active', 'w');
    await world.pool.query(
      `INSERT INTO outbox (workspace_id, automation_id, profile_id, template_id, status, dedupe_key, payload)
       VALUES ($1,$2,$3,NULL,'pending',$4,'{}'::jsonb)`,
      [WS, camp, p, `rm-test:${p}`],
    );

    const res = await call(world.env, 'POST', `/automations/${camp}/enrollments/${p}/remove`, { token: tok(), body: {} });
    expect(res.status).toBe(200);
    const e = await world.pool.query('SELECT status, exit_reason FROM automation_enrollments WHERE profile_id = $1', [p]);
    expect(e.rows[0]).toMatchObject({ status: 'exited', exit_reason: 'Removed manually' });
    const o = await world.pool.query("SELECT count(*)::int AS n FROM outbox WHERE profile_id = $1 AND status = 'pending'", [p]);
    expect(o.rows[0].n).toBe(0);
    const log = await world.pool.query(
      "SELECT count(*)::int AS n FROM activity_log WHERE profile_id = $1 AND type = 'automation_exited'",
      [p],
    );
    expect(log.rows[0].n).toBe(1);

    const again = await call(world.env, 'POST', `/automations/${camp}/enrollments/${p}/remove`, { token: tok(), body: {} });
    expect(again.status).toBe(409);
  });

  it('remove: a foreign automation → 404 (inv.2)', async () => {
    const campB = await makeAutomation(WS_B);
    const p = await enroll(WS_B, campB, 'rmb@b.test', 'active', 'start');
    const res = await call(world.env, 'POST', `/automations/${campB}/enrollments/${p}/remove`, { token: tok(), body: {} });
    expect(res.status).toBe(404);
    const e = await world.pool.query('SELECT status FROM automation_enrollments WHERE profile_id = $1', [p]);
    expect(e.rows[0].status).toBe('active');
  });

  it('DELETE /automations/:id/draft discards a published automation draft (foreign → 404)', async () => {
    const camp = await makeAutomation(WS, { draft: true });
    const v = await world.pool.query<{ id: string }>(
      `INSERT INTO automation_versions (workspace_id, automation_id, version, name, definition)
       VALUES ($1,$2,1,'v1',$3::jsonb) RETURNING id`,
      [WS, camp, JSON.stringify(DEF)],
    );
    await world.pool.query('UPDATE automations SET active_version_id = $1 WHERE id = $2', [v.rows[0]!.id, camp]);
    const res = await call(world.env, 'DELETE', `/automations/${camp}/draft`, { token: tok() });
    expect(res.status).toBe(200);
    const r = await world.pool.query('SELECT draft_definition FROM automations WHERE id = $1', [camp]);
    expect(r.rows[0].draft_definition).toBeNull();

    const campB = await makeAutomation(WS_B, { draft: true });
    const foreign = await call(world.env, 'DELETE', `/automations/${campB}/draft`, { token: tok() });
    expect(foreign.status).toBe(404);
  });

  it('?node= lists only the people still on that step', async () => {
    const camp = await makeAutomation(WS);
    await enroll(WS, camp, 'n1@a.test', 'active', 'w');
    await enroll(WS, camp, 'n2@a.test', 'active', 'start');
    await enroll(WS, camp, 'n3@a.test', 'exited', 'w');
    const res = await call(world.env, 'GET', `/automations/${camp}/enrollments`, { token: tok(), query: { node: 'w' } });
    const list = (res.body as { enrollments: Array<{ email: string }> }).enrollments;
    expect(list.map((e) => e.email)).toEqual(['n1@a.test']);
  });

  it('PATCH a version renames it; blank → 400, foreign → 404', async () => {
    const camp = await makeAutomation(WS);
    const v = await world.pool.query<{ id: string }>(
      `INSERT INTO automation_versions (workspace_id, automation_id, version, name, definition)
       VALUES ($1,$2,1,'wrong name',$3::jsonb) RETURNING id`,
      [WS, camp, JSON.stringify(DEF)],
    );
    const vid = v.rows[0]!.id;
    const res = await call(world.env, 'PATCH', `/automations/${camp}/versions/${vid}`, { token: tok(), body: { name: '  Right name ' } });
    expect(res.status).toBe(200);
    const r = await world.pool.query('SELECT name FROM automation_versions WHERE id = $1', [vid]);
    expect(r.rows[0].name).toBe('Right name');
    const blank = await call(world.env, 'PATCH', `/automations/${camp}/versions/${vid}`, { token: tok(), body: { name: ' ' } });
    expect(blank.status).toBe(400);
    const foreign = await call(world.env, 'PATCH', `/automations/${camp}/versions/${vid}`, {
      token: tokenFor(USER_B, WS_B),
      body: { name: 'hijack' },
    });
    expect(foreign.status).toBe(404);
  });
});
