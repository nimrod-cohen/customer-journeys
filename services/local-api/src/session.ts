// Dev session endpoints (§12): POST /auth/dev-login and POST /workspace/switch.
// These sit OUTSIDE the capability-enforced route table: dev-login is pre-auth
// (it mints the first token); switch only needs a valid token + membership (or
// platform-admin) and re-issues a token with the new active workspace_id —
// reusing @cdp/tenancy switchActiveWorkspace so the cross-tenant rule is shared.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { switchActiveWorkspace } from '@cdp/tenancy';
import { findDevUser, DEV_USERS, type CompanyMembership, type Membership } from '@cdp/shared';
import { encodeDevToken, decodeDevToken, extractBearer } from './auth.js';
import type { AuthorizerLookups } from './auth.js';
import { hashPassword, verifyPassword } from './creds.js';
import { consumeAuthToken, sendPasswordReset } from './system-auth.js';
import type { TransactionalMailer } from '@cdp/email';

const PASSWORD_MIN = 8;

/** Response for dev-login / switch — a bearer token + the resolved session. */
export interface SessionResult {
  readonly status: number;
  readonly body: unknown;
}

/**
 * The DEV_USERS fixture (admin@journeys.dev / owner@acme.com / …) is a DEVELOPMENT
 * convenience — its emails+passwords are PUBLIC in the source, so it MUST be inert
 * in production (otherwise anyone could sign in as the seeded platform admin).
 * Gated on NODE_ENV: enabled in dev + tests, disabled in the deployed prod image
 * (Dockerfile sets NODE_ENV=production). Real registered users (password_hash in
 * the DB) authenticate on every environment, unaffected by this gate.
 */
export function devAuthEnabled(): boolean {
  return process.env.NODE_ENV !== 'production';
}

/**
 * POST /auth/dev-login — authenticate and mint a dev token whose active
 * workspace_id defaults to the FIRST membership (or a body-provided workspace_id
 * IF the user is a member / platform admin). Two input shapes (a real Supabase
 * login replaces all of this):
 *   - { email, password } — the primary UI path: verified against the DEV_USERS
 *     fixture, resolving to a seeded user id.
 *   - { user_id } / { sub } — direct/e2e path: trust the supplied seeded id.
 * workspace_id in the TOKEN is authoritative thereafter.
 */
export async function devLogin(
  lookups: AuthorizerLookups,
  pool: Pool,
  body: unknown,
): Promise<SessionResult> {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};

  // Resolve the subject. Email+password is the primary path: try the seeded
  // DEV_USERS fixture first, then the registered users in the DB (migration 0031).
  // user_id/sub remains for the direct/e2e path.
  let sub = '';
  if (typeof b.email === 'string') {
    const email = b.email.trim();
    const password = String(b.password ?? '');
    // Only consult the seeded fixture outside production (public creds — inv.7).
    const devUser = devAuthEnabled() ? findDevUser(email, password) : null;
    if (devUser) {
      sub = devUser.userId;
    } else {
      const { rows } = await pool.query<{ id: string; password_hash: string | null }>(
        'SELECT id, password_hash FROM users WHERE email = $1',
        [email],
      );
      if (!rows[0] || !verifyPassword(password, rows[0].password_hash)) {
        return { status: 401, body: { error: 'invalid email or password' } };
      }
      sub = rows[0].id;
    }
  } else {
    sub = String(b.user_id ?? b.sub ?? '');
  }
  if (!sub) return { status: 400, body: { error: 'email + password required' } };

  // A person may belong to several companies; the login works in ONE. A requested
  // workspace picks its company; else a requested company (the browser remembers
  // the last one); else their first company by name. The role and reachable
  // workspaces are that company's only (resolveCompanyMembership).
  const requested = typeof b.workspace_id === 'string' && b.workspace_id ? b.workspace_id : null;
  const requestedCompany = typeof b.company_id === 'string' && b.company_id ? b.company_id : null;
  const hint = { workspaceId: requested, companyId: requestedCompany };
  const [company, memberships, isPlatformAdmin] = await Promise.all([
    lookups.loadCompany(sub, hint),
    lookups.loadMemberships(sub, hint),
    lookups.loadIsPlatformAdmin(sub),
  ]);

  // Choose the active workspace: a requested one (must be valid), else the first
  // membership, else null (platform admins may have none).
  let active: string | null = null;
  if (requested) {
    const allowed =
      isPlatformAdmin || memberships.some((m: Membership) => m.workspaceId === requested);
    if (!allowed) {
      return { status: 403, body: { error: 'not a member of requested workspace' } };
    }
    active = requested;
  } else {
    active = memberships[0]?.workspaceId ?? null;
  }
  const session = await sessionFor(pool, sub, active, company, memberships, isPlatformAdmin, 200);
  // Record the sign-in only once it actually succeeded (a 403 is not a login).
  if (session.status === 200) {
    await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [sub]);
  }
  return session;
}

/**
 * The session response for (user, active workspace, company). Shared by login and
 * switching, so a switch lands exactly where a fresh login into that company would.
 */
async function sessionFor(
  pool: Pool,
  sub: string,
  active: string | null,
  company: CompanyMembership | null,
  memberships: readonly Membership[],
  isPlatformAdmin: boolean,
  status: number,
): Promise<SessionResult> {
  // A non-platform-admin with no active workspace is one of two cases:
  //  - a COMPANY OWNER whose company has no workspace yet → the "create your first
  //    workspace" state (needs_workspace),
  //  - an ACCOUNTING user or a MARKETER not yet granted any workspace → a
  //    workspace-less session carrying their company role, so the SPA can route
  //    them (accounting → Billing; marketer → "no workspaces assigned yet").
  if (active === null && !isPlatformAdmin) {
    if (!company) {
      return {
        status: 403,
        body: { error: 'This account has no workspace access. Ask an owner to invite you, or register a new company.' },
      };
    }
    const co = await pool.query<{ name: string; owner_user_id: string | null }>(
      'SELECT name, owner_user_id FROM companies WHERE id = $1',
      [company.companyId],
    );
    const token = encodeDevToken({ sub, workspace_id: null, company_id: company.companyId });
    const companyRef = { id: company.companyId, name: co.rows[0]?.name ?? '' };
    if (company.role === 'owner' && co.rows[0]?.owner_user_id === sub) {
      const u = await pool.query<{ email: string | null; name: string | null }>(
        'SELECT email, name FROM users WHERE id = $1',
        [sub],
      );
      return {
        status,
        body: {
          token,
          sub,
          workspace_id: null,
          is_platform_admin: false,
          memberships: [],
          needs_workspace: true,
          company: companyRef,
          email: u.rows[0]?.email ?? null,
          name: u.rows[0]?.name ?? null,
        },
      };
    }
    return {
      status,
      body: {
        token,
        sub,
        workspace_id: null,
        is_platform_admin: false,
        memberships: [],
        role: company.role,
        company: companyRef,
      },
    };
  }

  // The token names the company it works in: the active workspace's (a platform
  // admin may be viewing a company they don't belong to).
  let companyId = company?.companyId ?? null;
  if (active) {
    const w = await pool.query<{ company_id: string }>('SELECT company_id FROM workspaces WHERE id = $1', [active]);
    companyId = w.rows[0]?.company_id ?? companyId;
  }
  const token = encodeDevToken({ sub, workspace_id: active, company_id: companyId });
  return {
    status,
    body: {
      token,
      sub,
      workspace_id: active,
      company_id: companyId,
      is_platform_admin: isPlatformAdmin,
      role: memberships.find((m) => m.workspaceId === active)?.role ?? company?.role ?? null,
      memberships,
    },
  };
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * POST /auth/register — self-service company-owner signup. Creates a COMPANY and
 * the owner user (with a hashed local credential) and records them as the
 * company's owner — but deliberately does NOT create a workspace. A company and a
 * workspace are distinct concepts (a company may own several workspaces), so the
 * owner creates their first workspace manually afterwards (POST /workspace/bootstrap,
 * surfaced as the "create your first workspace" screen). The minted token is
 * logged in but workspace-less (`needs_workspace`). Pre-auth, like dev-login.
 */
export async function registerOwner(pool: Pool, body: unknown): Promise<SessionResult> {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const name = String(b.name ?? '').trim();
  const email = String(b.email ?? '').trim();
  const password = String(b.password ?? '');
  const companyName = String(b.company_name ?? '').trim();

  if (!EMAIL_RE.test(email)) return { status: 400, body: { error: 'a valid email is required' } };
  if (password.length < 8) return { status: 400, body: { error: 'password must be at least 8 characters' } };
  if (!companyName) return { status: 400, body: { error: 'company name is required' } };

  // Email must be free — across the registered users, and (dev/test only) the
  // seeded fixture. In production the fixture is inert, so its emails are normal.
  if (devAuthEnabled() && DEV_USERS.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
    return { status: 409, body: { error: 'that email is already registered' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The owner user first (the company references it), then the company tagged
    // with that owner. No workspace, no workspace_users — that comes later.
    const userId = randomUUID();
    await client.query(
      'INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)',
      [userId, name || null, email, hashPassword(password)],
    );
    const company = await client.query<{ id: string }>(
      'INSERT INTO companies (name, owner_user_id) VALUES ($1, $2) RETURNING id',
      [companyName, userId],
    );
    const companyId = company.rows[0]!.id;
    // Company-centric RBAC: the registrant is the company OWNER from the start
    // (so they resolve as `owner` even before creating a workspace).
    await client.query(
      "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (company_id, user_id) DO UPDATE SET role = 'owner'",
      [companyId, userId],
    );
    await client.query('COMMIT');
    const token = encodeDevToken({ sub: userId, workspace_id: null, company_id: companyId });
    return {
      status: 201,
      body: {
        token,
        sub: userId,
        workspace_id: null,
        is_platform_admin: false,
        memberships: [],
        needs_workspace: true,
        company: { id: companyId, name: companyName },
        email,
        name: name || null,
      },
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if ((e as { code?: string }).code === '23505') {
      return { status: 409, body: { error: 'that email is already registered' } };
    }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * POST /workspace/bootstrap — a company OWNER creates a workspace in the company
 * they own and is logged into it. This is the only way to create the FIRST
 * workspace: a workspace-less non-admin token is rejected by the strict authorizer
 * (so it can't reach the capability-gated POST /workspaces), hence — like
 * dev-login/switch — this is a session route that authenticates the token directly
 * and re-mints it with the new active workspace.
 *
 * The target company is NEVER client-supplied (inv.2): it is resolved server-side
 * from `companies.owner_user_id = <token sub>`. The creator becomes its owner.
 */
export async function createFirstWorkspace(
  pool: Pool,
  authorization: string | null,
  body: unknown,
): Promise<SessionResult> {
  const bearer = extractBearer(authorization);
  const jwt = bearer ? decodeDevToken(bearer) : null;
  if (!jwt) return { status: 401, body: { error: 'invalid token' } };

  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const name = String(b.name ?? '').trim();
  if (!name) return { status: 400, body: { error: 'workspace name is required' } };

  const owned = await pool.query<{ id: string }>(
    // A person may own several companies: the one the session is in comes first.
    'SELECT id FROM companies WHERE owner_user_id = $1 ORDER BY (id = $2) DESC, name LIMIT 1',
    [jwt.sub, jwt.company_id ?? null],
  );
  const companyId = owned.rows[0]?.id;
  if (!companyId) {
    return { status: 403, body: { error: 'no company to add a workspace to' } };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ws = await client.query<{ id: string; name: string }>(
      "INSERT INTO workspaces (name, status, company_id) VALUES ($1, 'active', $2) RETURNING id, name",
      [name, companyId],
    );
    const wsId = ws.rows[0]!.id;
    // Company-centric RBAC: the creator is the company OWNER (owners access every
    // workspace implicitly, so no workspace_users grant row is needed).
    await client.query(
      "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT (company_id, user_id) DO UPDATE SET role = 'owner'",
      [companyId, jwt.sub],
    );
    await client.query('COMMIT');
    const token = encodeDevToken({ sub: jwt.sub, workspace_id: wsId, company_id: companyId });
    return {
      status: 201,
      body: {
        token,
        sub: jwt.sub,
        workspace_id: wsId,
        is_platform_admin: false,
        memberships: [{ workspaceId: wsId, role: 'owner', name: ws.rows[0]!.name }],
      },
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * POST /workspace/switch — re-issue a token with a new active workspace_id.
 * Reuses tenancy.switchActiveWorkspace so the membership/platform-admin rule is
 * the single source of truth: a normal user can only switch to a workspace they
 * belong to; a platform admin may switch to ANY (the audited cross-tenant break).
 */
export async function switchWorkspace(
  lookups: AuthorizerLookups,
  pool: Pool,
  authorization: string | null,
  body: unknown,
): Promise<SessionResult> {
  const bearer = extractBearer(authorization);
  const jwt = bearer ? decodeDevToken(bearer) : null;
  if (!jwt) return { status: 401, body: { error: 'invalid token' } };

  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const target = typeof b.workspace_id === 'string' ? b.workspace_id : '';
  const targetCompany = typeof b.company_id === 'string' ? b.company_id : '';
  if (!target && !targetCompany) return { status: 400, body: { error: 'workspace_id or company_id required' } };

  const isPlatformAdmin = await lookups.loadIsPlatformAdmin(jwt.sub);

  if (target) {
    // Into a workspace: its company becomes the active one, with THAT company's role.
    const hint = { workspaceId: target };
    const [company, memberships] = await Promise.all([
      lookups.loadCompany(jwt.sub, hint),
      lookups.loadMemberships(jwt.sub, hint),
    ]);
    try {
      switchActiveWorkspace(memberships, target, isPlatformAdmin);
    } catch {
      return { status: 403, body: { error: 'cannot switch to that workspace' } };
    }
    return sessionFor(pool, jwt.sub, target, company, memberships, isPlatformAdmin, 200);
  }

  // Into a company: the user must belong to it (a platform admin may enter any),
  // landing in its first workspace they can reach — or a company-level session.
  const company = await lookups.loadCompany(jwt.sub, { companyId: targetCompany });
  if (company?.companyId === targetCompany) {
    const memberships = await lookups.loadMemberships(jwt.sub, { companyId: targetCompany });
    return sessionFor(pool, jwt.sub, memberships[0]?.workspaceId ?? null, company, memberships, isPlatformAdmin, 200);
  }
  if (isPlatformAdmin) {
    const ws = await pool.query<{ id: string }>(
      'SELECT id FROM workspaces WHERE company_id = $1 ORDER BY name LIMIT 1',
      [targetCompany],
    );
    if (!ws.rows[0]) return { status: 404, body: { error: 'that company has no workspace yet' } };
    const memberships = await lookups.loadMemberships(jwt.sub, { workspaceId: ws.rows[0].id });
    return sessionFor(pool, jwt.sub, ws.rows[0].id, null, memberships, true, 200);
  }
  return { status: 403, body: { error: 'cannot switch to that company' } };
}

/**
 * POST /auth/accept-invite — an invited user sets their password via a one-time
 * token, activating their account, then is logged straight in. Pre-auth.
 */
export async function acceptInvite(
  lookups: AuthorizerLookups,
  pool: Pool,
  body: unknown,
): Promise<SessionResult> {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const token = String(b.token ?? '');
  const password = String(b.password ?? '');
  if (password.length < PASSWORD_MIN) {
    return { status: 400, body: { error: `password must be at least ${PASSWORD_MIN} characters` } };
  }
  const userId = await consumeAuthToken(pool, token, 'invite');
  if (!userId) return { status: 400, body: { error: 'This invite link is invalid or has expired.' } };
  await pool.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
    userId,
    hashPassword(password),
  ]);
  const em = await pool.query<{ email: string | null }>('SELECT email FROM users WHERE id = $1', [userId]);
  const email = em.rows[0]?.email;
  if (!email) return { status: 400, body: { error: 'invite user not found' } };
  // Log them in with the freshly-set credential (reuses devLogin's full resolution).
  return devLogin(lookups, pool, { email, password });
}

/**
 * POST /auth/forgot-password — email a reset link if the address has an account.
 * ALWAYS returns 200 (never leaks whether an email is registered). Pre-auth.
 */
export async function forgotPassword(
  deps: { mailer: TransactionalMailer; appBaseUrl: string; pool: Pool },
  body: unknown,
): Promise<SessionResult> {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const email = String(b.email ?? '').trim();
  if (email && EMAIL_RE.test(email)) {
    const u = await deps.pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
    const userId = u.rows[0]?.id;
    if (userId) {
      try {
        await sendPasswordReset(deps, { userId, email });
      } catch {
        /* swallow — don't reveal send state to the caller */
      }
    }
  }
  return { status: 200, body: { ok: true } };
}

/**
 * POST /auth/reset-password — set a new password via a one-time reset token, then
 * log the user in. Pre-auth.
 */
export async function resetPassword(
  lookups: AuthorizerLookups,
  pool: Pool,
  body: unknown,
): Promise<SessionResult> {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const token = String(b.token ?? '');
  const password = String(b.password ?? '');
  if (password.length < PASSWORD_MIN) {
    return { status: 400, body: { error: `password must be at least ${PASSWORD_MIN} characters` } };
  }
  const userId = await consumeAuthToken(pool, token, 'reset');
  if (!userId) return { status: 400, body: { error: 'This reset link is invalid or has expired.' } };
  await pool.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
    userId,
    hashPassword(password),
  ]);
  const em = await pool.query<{ email: string | null }>('SELECT email FROM users WHERE id = $1', [userId]);
  const email = em.rows[0]?.email;
  if (!email) return { status: 400, body: { error: 'user not found' } };
  return devLogin(lookups, pool, { email, password });
}
