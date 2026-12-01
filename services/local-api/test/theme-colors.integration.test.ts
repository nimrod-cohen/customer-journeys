// Workspace theme colors: owners edit them in settings; marketers read them (they design
// the emails). REAL Postgres.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasDatabaseUrl } from '@cdp/db';
import { makeWorld, tokenFor, call, type TestWorld } from './seed.js';

const WS = 'c0107500-0000-4000-8000-000000000a01';
const WS_B = 'c0107500-0000-4000-8000-000000000a02';
const OWNER = 'c0107500-0000-4000-8000-0000000000b1';
const MKT = 'c0107500-0000-4000-8000-0000000000b2';
const OTHER = 'c0107500-0000-4000-8000-0000000000b3';

(hasDatabaseUrl() ? describe : describe.skip)('workspace theme colors (real Postgres)', () => {
  let world: TestWorld;
  const cleanup = async (): Promise<void> => {
    for (const w of [WS, WS_B]) {
      await world.pool.query('DELETE FROM workspace_users WHERE workspace_id = $1', [w]);
      await world.pool.query('DELETE FROM workspaces WHERE id = $1', [w]);
    }
  };
  beforeAll(async () => {
    world = makeWorld();
    await cleanup();
    await world.pool.query("INSERT INTO workspaces (id, name, status, settings) VALUES ($1,'A','active','{\"timezone\":\"Asia/Jerusalem\"}'),($2,'B','active','{}')", [WS, WS_B]);
    await world.pool.query("INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'marketer')", [WS, OWNER, MKT]);
    await world.pool.query("INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'owner')", [WS_B, OTHER]);
  });
  afterAll(async () => {
    await cleanup();
    await world.pool.end();
  });
  const put = (body: unknown, token = tokenFor(OWNER, WS)) => call(world.env, 'PUT', '/workspace/settings', { token, body });
  const colors = async (token: string) => {
    const r = await call(world.env, 'GET', '/workspace/theme-colors', { token });
    expect(r.status).toBe(200);
    return (r.body as { colors: unknown }).colors;
  };

  it('starts empty', async () => {
    expect(await colors(tokenFor(MKT, WS))).toEqual([]);
  });

  it('an owner saves, a marketer reads, other settings survive, other workspaces see nothing', async () => {
    const r = await put({ theme_colors: [{ name: 'Brand', value: '#ABC' }], workspace_id: WS_B });
    expect(r.status).toBe(200);
    const saved = [{ name: 'Brand', value: '#aabbcc' }];
    expect(await colors(tokenFor(MKT, WS))).toEqual(saved);
    expect(await colors(tokenFor(OTHER, WS_B))).toEqual([]);
    const s = (await call(world.env, 'GET', '/workspace/settings', { token: tokenFor(OWNER, WS) })).body as { settings: Record<string, unknown> };
    expect(s.settings.timezone).toBe('Asia/Jerusalem');
    expect(s.settings.theme_colors).toEqual(saved);
  });

  it('a marketer cannot change them', async () => {
    expect((await put({ theme_colors: [] }, tokenFor(MKT, WS))).status).toBe(403);
  });

  it('an invalid list is refused and writes nothing', async () => {
    const r = await put({ theme_colors: [{ name: 'x', value: 'red' }], link_tracking: true });
    expect(r.status).toBe(400);
    expect(await colors(tokenFor(MKT, WS))).toEqual([{ name: 'Brand', value: '#aabbcc' }]);
  });

  it('can be emptied', async () => {
    expect((await put({ theme_colors: [] })).status).toBe(200);
    expect(await colors(tokenFor(MKT, WS))).toEqual([]);
  });
});
