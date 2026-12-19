// "Connect with Facebook" (Meta Embedded Signup) for a workspace's WhatsApp number.
// REAL Postgres + an INJECTED fake Graph client. Proves: the browser's one-time code is
// traded for a token server-side with OUR app secret; the number is checked, the app
// subscribed and the number registered BEFORE any write; the token and the PIN are
// stored encrypted and never returned; a number stays with one workspace; and the
// route is off (and the button hidden) unless the deployment has the Meta app set up.
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { hasDatabaseUrl, adminPool, decryptSecret, isEncryptedSecret } from '@cdp/db';
import type { GraphHttpClient, GraphHttpResponse } from '@cdp/channels';
import { makePgLookups, makeLocalDeps, dispatch, type DispatchEnv } from '../src/index.js';
import { tokenFor } from './seed.js';
import type { Pool } from 'pg';

const CO = '0c0d0e7b-0000-4000-8000-0000000000c1';
const WS_A = '0c0d0e7b-0000-4000-8000-000000000a01';
const WS_B = '0c0d0e7b-0000-4000-8000-000000000a02';
const OWNER = '0c0d0e7b-0000-4000-8000-0000000000b1';

const describeMaybe = hasDatabaseUrl() ? describe : describe.skip;

type Call = { method: string; url: string; headers: Record<string, string>; body: string | null };
interface FakeOpts {
  exchangeStatus?: number;
  phoneStatus?: number;
  registerStatus?: number;
  platformType?: string;
}

function fakeGraph(opts: FakeOpts = {}): { http: GraphHttpClient; calls: Call[] } {
  const calls: Call[] = [];
  const http: GraphHttpClient = {
    async request(method, url, headers, body): Promise<GraphHttpResponse> {
      calls.push({ method, url, headers, body });
      if (url.includes('/oauth/access_token')) {
        const s = opts.exchangeStatus ?? 200;
        return { status: s, body: s === 200 ? '{"access_token":"EAAbiz"}' : '{"error":{"message":"This authorization code has expired."}}' };
      }
      if (url.includes('/subscribed_apps')) return { status: 200, body: '{"success":true}' };
      if (url.endsWith('/register')) {
        const s = opts.registerStatus ?? 200;
        return { status: s, body: s === 200 ? '{"success":true}' : '{"error":{"message":"Two-step verification PIN mismatch"}}' };
      }
      if (url.includes('fields=platform_type')) {
        return { status: 200, body: JSON.stringify({ platform_type: opts.platformType ?? 'NOT_APPLICABLE' }) };
      }
      const s = opts.phoneStatus ?? 200;
      return {
        status: s,
        body: s === 200
          ? JSON.stringify({ display_phone_number: '+972 54-222-2222', verified_name: 'Future', quality_rating: 'GREEN' })
          : '{"error":{"message":"Unsupported get request."}}',
      };
    },
  };
  return { http, calls };
}

const paths = (calls: Call[]): string[] =>
  calls.map((c) => c.method + ' ' + c.url.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, '').replace(/\?.*$/, ''));

describeMaybe('WhatsApp Embedded Signup (real Postgres, injected Graph)', () => {
  let pool: Pool;
  const env = (http: GraphHttpClient): DispatchEnv => ({ pool, lookups: makePgLookups(pool), deps: makeLocalDeps(pool, undefined, http) });
  const req = (method: string, path: string, ws: string, http: GraphHttpClient, body: unknown = {}) =>
    dispatch({ method, path, authorization: tokenFor(OWNER, ws), query: {}, body }, env(http));
  const SIGNUP = { code: 'CODE9', phone_number_id: 'PN-ES', waba_id: 'WABA-ES' };
  const ENV_KEYS = ['META_APP_ID', 'META_APP_SECRET', 'META_EMBEDDED_SIGNUP_CONFIG_ID'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    pool = adminPool();
    await cleanup();
    await pool.query("INSERT INTO companies (id, name) VALUES ($1, 'Co')", [CO]);
    for (const ws of [WS_A, WS_B]) {
      await pool.query("INSERT INTO workspaces (id, name, status, company_id) VALUES ($1,'W','active',$2)", [ws, CO]);
      await pool.query("INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1,$2,'owner')", [ws, OWNER]);
    }
  });

  beforeEach(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.META_APP_ID = 'APP1';
    process.env.META_APP_SECRET = 'shh';
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = 'CFG7';
    await pool.query('DELETE FROM workspace_whatsapp_config WHERE workspace_id = ANY($1)', [[WS_A, WS_B]]);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  afterAll(async () => {
    if (pool) {
      await cleanup();
      await pool.end();
    }
  });

  async function cleanup(): Promise<void> {
    await pool.query('DELETE FROM workspace_whatsapp_config WHERE workspace_id = ANY($1)', [[WS_A, WS_B]]);
    await pool.query('DELETE FROM workspace_users WHERE workspace_id = ANY($1)', [[WS_A, WS_B]]);
    await pool.query('DELETE FROM workspaces WHERE id = ANY($1)', [[WS_A, WS_B]]);
    await pool.query('DELETE FROM companies WHERE id = $1', [CO]);
  }

  it('GET tells the screen how to open the Facebook window, never the secret', async () => {
    const got = (await req('GET', '/workspace/whatsapp', WS_A, fakeGraph().http)).body as Record<string, unknown>;
    expect(got.embedded_signup).toMatchObject({ app_id: 'APP1', config_id: 'CFG7' });
    expect(JSON.stringify(got)).not.toContain('shh');
  });

  it('connects: code → token, check, subscribe, register, then an encrypted row', async () => {
    const { http, calls } = fakeGraph();
    const r = await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, http, SIGNUP);
    expect(r.status).toBe(200);
    expect(paths(calls)).toEqual([
      'GET /oauth/access_token',
      'GET /PN-ES',
      'POST /WABA-ES/subscribed_apps',
      'GET /PN-ES',
      'POST /PN-ES/register',
    ]);
    expect(calls[0]!.url).toContain('client_id=APP1&client_secret=shh&code=CODE9');
    expect(calls[1]!.headers.Authorization).toBe('Bearer EAAbiz');
    const pin = (JSON.parse(calls[4]!.body!) as { pin: string }).pin;
    expect(pin).toMatch(/^\d{6}$/);

    expect(r.body).toMatchObject({ configured: true, phone_number_id: 'PN-ES', waba_id: 'WABA-ES', verified_name: 'Future' });
    expect(JSON.stringify(r.body)).not.toContain('EAAbiz');
    expect(JSON.stringify(r.body)).not.toContain(pin);

    const { rows } = await pool.query<{ access_token: string; two_step_pin: string }>(
      'SELECT access_token, two_step_pin FROM workspace_whatsapp_config WHERE workspace_id = $1',
      [WS_A],
    );
    expect(isEncryptedSecret(rows[0]!.access_token)).toBe(true);
    expect(decryptSecret(rows[0]!.access_token)).toBe('EAAbiz');
    expect(isEncryptedSecret(rows[0]!.two_step_pin)).toBe(true);
    expect(decryptSecret(rows[0]!.two_step_pin)).toBe(pin);
  });

  it('a number already on the Cloud API is not registered again', async () => {
    const { http, calls } = fakeGraph({ platformType: 'CLOUD_API' });
    expect((await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, http, SIGNUP)).status).toBe(200);
    expect(paths(calls)).not.toContain('POST /PN-ES/register');
    const { rows } = await pool.query<{ two_step_pin: string | null }>(
      'SELECT two_step_pin FROM workspace_whatsapp_config WHERE workspace_id = $1',
      [WS_A],
    );
    expect(rows[0]!.two_step_pin).toBeNull();
  });

  it("any Meta refusal is a 400 with Meta's reason and writes NOTHING", async () => {
    for (const opts of [{ exchangeStatus: 400 }, { phoneStatus: 400 }, { registerStatus: 400 }] as FakeOpts[]) {
      const r = await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, fakeGraph(opts).http, SIGNUP);
      expect(r.status).toBe(400);
      expect((r.body as { error: string }).error).toMatch(/expired|Unsupported|PIN mismatch/);
      expect((r.body as { error: string }).error).not.toContain('shh');
    }
    const { rowCount } = await pool.query('SELECT 1 FROM workspace_whatsapp_config WHERE workspace_id = $1', [WS_A]);
    expect(rowCount).toBe(0);
  });

  it('requires the code and both ids before anything reaches Meta', async () => {
    const { http, calls } = fakeGraph();
    for (const k of ['code', 'phone_number_id', 'waba_id'] as const) {
      expect((await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, http, { ...SIGNUP, [k]: '' })).status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it('a number another workspace holds is a 409, before the code is spent', async () => {
    const first = fakeGraph();
    expect((await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, first.http, SIGNUP)).status).toBe(200);
    const second = fakeGraph();
    expect((await req('POST', '/workspace/whatsapp/embedded-signup', WS_B, second.http, SIGNUP)).status).toBe(409);
    expect(second.calls).toHaveLength(0);
  });

  it('is off when the deployment has no Meta app configured', async () => {
    delete process.env.META_EMBEDDED_SIGNUP_CONFIG_ID;
    const { http, calls } = fakeGraph();
    expect((await req('GET', '/workspace/whatsapp', WS_A, http)).body).toEqual({ configured: false });
    expect((await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, http, SIGNUP)).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('a later manual save keeps the stored PIN', async () => {
    const { http } = fakeGraph();
    await req('POST', '/workspace/whatsapp/embedded-signup', WS_A, http, SIGNUP);
    const upd = await req('PUT', '/workspace/whatsapp', WS_A, http, { phone_number_id: 'PN-ES', waba_id: 'WABA-ES', access_token: '', api_version: 'v22.0' });
    expect(upd.status).toBe(200);
    const { rows } = await pool.query<{ two_step_pin: string | null }>(
      'SELECT two_step_pin FROM workspace_whatsapp_config WHERE workspace_id = $1',
      [WS_A],
    );
    expect(rows[0]!.two_step_pin).toBeTruthy();
  });
});
