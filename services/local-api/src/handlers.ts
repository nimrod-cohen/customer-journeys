// Route handlers (§12). Each handler receives the TRUSTED WorkspaceContext (from
// the local authorizer via contextFromAuthorizer) + a pg Pool + the parsed
// request, and:
//   - scopes EVERY DB op to ctx.workspaceId via scopedQuery (workspace_id from
//     the token, NEVER the body — CLAUDE.md inv.2),
//   - delegates to existing cores (segments compiler / manual members / onboarding
//     / broadcast / automation DSL) rather than re-implementing,
//   - audits system-admin cross-tenant reads via handleAdminAccess →
//     writeAuditEntry.
//
// SES/SQS/DNS are mocked at the boundary (deps injected); Postgres is real.
import { deliveryRates } from './delivery-rates.js';
import { listMcpTokens, createMcpToken, revokeMcpToken } from './mcp/tokens.js';
import {
  listEmailComponents,
  getEmailComponent,
  createEmailComponent,
  updateEmailComponent,
  deleteEmailComponent,
  withFreshComponents,
} from './email-components.js';
import { appendTemplateHistory, getTemplateHistory, parseHistoryAppend } from './template-history.js';
import type { Pool, PoolClient } from 'pg';
import { promises as dns } from 'node:dns';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { sendInvite } from './system-auth.js';
import {
  createSesClient,
  createResendEmailClient,
  buildUnsubscribeUrl,
  unsubscribeLinkSecret,
  type SesEmailClient,
} from '@cdp/email';
import {
  dispatchOutbox,
  buildDueOutboxQuery,
  channelConfigForWorkspace,
  buildWhatsAppOutboundRecord,
  renderTemplateBody,
  buildUsageCounterIncrement,
  type DispatchDeps,
} from '@cdp/service-dispatcher';
import { isFrontFacingLanguage } from '@cdp/service-unsubscribe';
import {
  DEV_USERS,
  OPEN_EVENT_TYPES,
  PURCHASE_EVENT_TYPES,
  isValidTimeZone,
  type WorkspaceContext,
} from '@cdp/shared';
import { scopedQuery, encryptSecret, decryptSecret, isEncryptedSecret } from '@cdp/db';
import {
  listWhatsappConversations,
  getWhatsappConversation,
  listWhatsappMessages,
  sendWhatsappConversationMessage,
  markWhatsappConversationRead,
  retryWhatsappMessage,
  getWhatsappUnread,
  getProfileWhatsapp,
  sendProfileWhatsappMessage,
} from './whatsapp-inbox.js';
import {
  listWhatsAppTemplates,
  createWhatsAppTemplate,
  fetchWhatsAppPhoneNumber,
  subscribeAppToWaba,
  exchangeEmbeddedSignupCode,
  whatsAppNumberNeedsRegistration,
  registerWhatsAppNumber,
  DEFAULT_META_API_VERSION,
  deleteWhatsAppTemplate,
  normalizePhone,
  resolveChannelProvider,
  type Medium,
  type ChannelProvider,
  type WhatsAppTemplatesConfig,
} from '@cdp/channels';
import { parsePageParams, pageClause, pageMeta } from './pagination.js';

// Resolve an app user's email from the dev credential fixture (in production this
// is the Supabase user's email). userId → email for display; email → userId for
// add-member. Unknown ids fall back to a short, non-GUID label.
function emailForUser(userId: string | undefined): string {
  const u = DEV_USERS.find((d) => d.userId === userId);
  if (u) return u.email;
  return userId ? `user-${userId.slice(0, 8)}` : 'unknown';
}
function userIdForEmail(email: string): string | null {
  const e = email.trim().toLowerCase();
  return DEV_USERS.find((d) => d.email.toLowerCase() === e)?.userId ?? null;
}
/** Resolve a user's email for display: the registered users.email (migration 0031)
 *  first, then the seeded DEV_USERS fixture, then a short non-GUID label. */
async function resolveEmail(pool: Pool, userId: string | undefined): Promise<string> {
  if (!userId) return 'unknown';
  const { rows } = await pool.query<{ email: string | null }>('SELECT email FROM users WHERE id = $1', [userId]);
  return rows[0]?.email ?? emailForUser(userId);
}
/** Resolve an email → user id: a registered user (users.email) first, else DEV_USERS. */
async function resolveUserIdByEmail(pool: Pool, email: string): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email.trim()]);
  return rows[0]?.id ?? userIdForEmail(email);
}
import { handleAdminAccess, writeAuditEntry } from '@cdp/service-api';
import { recordCrossTenantAccess } from '@cdp/tenancy';
import { hashPassword } from './creds.js';
import {
  compileWhere,
  validateAst,
  addManualMembers,
  removeManualMembers,
  evaluateRealtimeSegmentsForProfile,
  buildSegmentMatch,
  collectAudienceSegmentIds,
  inlineDynamicSegments,
  type AstNode,
  type AudienceSegmentDef,
} from '@cdp/segments';
import {
  validateAutomationDefinition,
  exitRulesOf,
  exitRuleSegmentIds,
  enrollFromEvent,
  enrollFromProfileChange,
  enrollFromSegmentChange,
  enrollProfileManually,
  enrollSegmentSnapshot,
  collectSendNodeEnvelopeGaps,
  nextLifecycle,
  automationCountsShape,
  runEnrollment,
  buildSweepQuery,
  withWorkspaceTx,
  runStatementsInWorkspaceTx as automationRunnerTx,
  buildExitEnrollment,
  buildCancelPendingAutomationOutbox,
  buildExitActivityInsert,
  type AutomationLifecycleAction,
  type AutomationCountRow,
  type EnrollDeps,
  type AutomationDefinition,
  type RunDeps,
  evaluateEventPayloadFilter,
  isReentryPolicy,
} from '@cdp/service-automation-runner';
import { fetchWebhookClient } from '@cdp/runner-webhook';
import { runBroadcast, buildDueScheduledBroadcastsQuery } from '@cdp/service-broadcast';
import {
  computeCostViewForWorkspaces,
  monthBucket,
  DEFAULT_PRICES,
  type MeteringDeps,
} from '@cdp/service-metering';
import type { LocalApiDeps } from './deps.js';
import { assetObjectKey, type ObjectStorage, type R2StorageFactory, explainStorageError } from './storage.js';
import { gatherReadiness } from './readiness.js';
import {
  resolveIdentity,
  defaultPhoneCountry,
  phoneOwner,
  emailOwner,
  stripReservedAttributes,
  type IdentityResult,
} from './identity.js';
import { postmasterFromEnv, syncDomainWithPostmaster } from './postmaster.js';
import { customerMerge, sameAutomationDefinition, skippedSteps, UNTITLED_AUTOMATION_NAME, type TemplateJs } from '@cdp/shared';
import { makeTemplateJs, customerJsObject } from '@cdp/shared/js-sandbox';
import {
  parseTransactionalRequest,
  decideTransactionalSend,
  blocksCopy,
  dataMerge,
  renderTransactional,
  normalizeTransactionalKey,
  validateTransactionalKey,
  linkHosts,
  decideTransactionalText,
  isEmailAddress,
  type TransactionalRequest,
  type ParsedCalendar,
} from './transactional-send.js';
import { createSmtpEmailClient, smtpTransportFromEnv, buildIcs } from '@cdp/email';
import { renderExpression } from '@cdp/shared';
import { parseThemeColors } from '@cdp/shared/email-design';
import { describeDeliveryStatus } from './delivery-status.js';
import { isPolicyBlock } from '@cdp/service-feedback';
import { loadMailHealth } from './mail-health.js';
import { connectSnds, disconnectSnds, extractSndsKey, fetchSndsHttp, loadMicrosoftHealth, refreshSnds, withMicrosoftHealth } from './snds.js';
import { findSendStep, parseTestRecipients, testSendMerge, withTestPrefix } from './test-send.js';
import {
  verifySelfHostedDomain,
  nodeDnsResolver,
  selfHostedDkimPublicKey,
  selfHostedDkimSelector,
  selfHostedDomainRecords,
} from './dkim.js';

/** The OpenDKIM selector our mail server signs with for customer domains. */

/** A handler's request shape (already parsed by the server). */
export interface HandlerRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** A handler's JSON response. */
export interface HandlerResponse {
  readonly status: number;
  readonly body: unknown;
}

/** The signature every handler implements. */
export type Handler = (
  ctx: WorkspaceContext,
  pool: Pool,
  req: HandlerRequest,
  deps: LocalApiDeps,
) => Promise<HandlerResponse>;

function ok(body: unknown, status = 200): HandlerResponse {
  return { status, body };
}

function asObject(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

/**
 * Run `fn` inside a single BEGIN/COMMIT transaction on a dedicated client,
 * rolling back on any throw and always releasing the client. Used by multi-write
 * handlers (a row + its features + activity + enrollment) so a mid-sequence
 * failure never leaves partial state. Compose enrollment into the SAME tx via
 * `enrollDepsOnClient(client)`.
 */
async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Confirm a row with `id` exists in the given table AND belongs to the token's
 * active workspace. Tenant-isolation guard for path-id handlers whose underlying
 * builders/cores don't themselves verify the id belongs to ctx.workspaceId
 * (workspace_id from the TOKEN, never the body — CLAUDE.md inv.2).
 */
async function ownsResource(
  pool: Pool,
  workspaceId: string,
  table: 'segments' | 'broadcasts' | 'automations',
  id: string,
): Promise<boolean> {
  const q = scopedQuery(workspaceId, `SELECT 1 FROM ${table} WHERE id = $1`, [id]);
  const { rowCount } = await pool.query(q.text, q.values);
  return (rowCount ?? 0) > 0;
}

/** Whether a topic id belongs to the active workspace (tenancy guard, inv.2). */
async function topicBelongsToWorkspace(pool: Pool, workspaceId: string, topicId: string): Promise<boolean> {
  const q = scopedQuery(workspaceId, 'SELECT 1 FROM topics WHERE id = $1', [topicId]);
  const { rowCount } = await pool.query(q.text, q.values);
  return (rowCount ?? 0) > 0;
}

/**
 * CLONE a library template into an independently-editable WORKING COPY
 * (kind='copy', source_template_id = the original), copying the design AND the
 * envelope (subject / sender_id / to_address / from_selected). The SELECT is
 * workspace-scoped, so a cross-workspace `sourceId` clones nothing → returns null.
 * The single home for the clone SQL used by cloneTemplate / duplicateBroadcast /
 * attachAutomationSendTemplate. Pass `nameOverride` to rename the copy (else the
 * original name is kept).
 */
async function cloneEmailTemplate(
  pool: Pool,
  workspaceId: string,
  sourceId: string,
  nameOverride?: string | null,
  asLibrary = false,
): Promise<{ id: string; name: string } | null> {
  // asLibrary: a standalone library DUPLICATE (listed, no link back to the source)
  // rather than a hidden working copy. The transactional key is never copied — it
  // is unique per workspace.
  const q = scopedQuery(
    workspaceId,
    `INSERT INTO email_templates (workspace_id, name, mjml, compiled_html, design, kind, source_template_id, subject, sender_id, to_address, from_selected)
     SELECT workspace_id, COALESCE($2, name), mjml, compiled_html, design,
            CASE WHEN $3::boolean THEN 'library' ELSE 'copy' END,
            CASE WHEN $3::boolean THEN NULL ELSE id END,
            subject, sender_id, to_address, from_selected
     FROM email_templates WHERE id = $1`,
    [sourceId, nameOverride ?? null, asLibrary],
  );
  const { rows } = await pool.query<{ id: string; name: string }>(`${q.text} RETURNING id, name`, q.values);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// session / identity
// ---------------------------------------------------------------------------

/** GET /me — the resolved identity + the active workspace + capabilities the UI uses. */
export const getMe: Handler = async (ctx, pool) => {
  const role = ctx.role ?? null;
  const companyIdClaim = ctx.companyId ?? null;
  // Accessible workspaces (company-centric RBAC), each with its NAME so the UI
  // never shows a raw id: owner → every workspace in the company, marketer → only
  // granted, accounting → none. A platform admin (no company role) falls back to
  // their workspace_users rows.
  let memberships: Array<{ workspaceId: string; role: string; name: string }> = [];
  if (role === 'owner' && companyIdClaim) {
    const { rows } = await pool.query<{ id: string; name: string }>(
      'SELECT id, name FROM workspaces WHERE company_id = $1 ORDER BY name',
      [companyIdClaim],
    );
    memberships = rows.map((r) => ({ workspaceId: r.id, role: 'owner', name: r.name }));
  } else if (role === 'accounting') {
    memberships = [];
  } else if (role === 'marketer') {
    // Only the grants in the company this session works in — the same person may be
    // a marketer somewhere else too.
    const { rows } = await pool.query<{ workspace_id: string; name: string }>(
      `SELECT wu.workspace_id, w.name
         FROM workspace_users wu JOIN workspaces w ON w.id = wu.workspace_id
        WHERE wu.user_id = $1 AND w.company_id = $2 ORDER BY w.name`,
      [ctx.userId ?? '', companyIdClaim],
    );
    memberships = rows.map((r) => ({ workspaceId: r.workspace_id, role: 'marketer', name: r.name }));
  } else {
    const { rows } = await pool.query<{ workspace_id: string; role: string; name: string }>(
      `SELECT wu.workspace_id, wu.role, w.name
         FROM workspace_users wu JOIN workspaces w ON w.id = wu.workspace_id
        WHERE wu.user_id = $1 ORDER BY w.name`,
      [ctx.userId ?? ''],
    );
    memberships = rows.map((r) => ({ workspaceId: r.workspace_id, role: r.role, name: r.name }));
  }
  // Resolve the ACTIVE workspace's name + its parent company (even when it isn't
  // accessible — a platform admin viewing into a company). With NO active workspace
  // (an accounting user), resolve the company from the claim so the UI still shows
  // friendly names, never raw ids.
  let workspaceName: string | null = null;
  let companyId: string | null = companyIdClaim;
  let companyName: string | null = null;
  let companyLogoUrl: string | null = null;
  if (ctx.workspaceId) {
    const wn = await pool.query<{
      wname: string | null;
      company_id: string | null;
      cname: string | null;
      logo_asset_id: string | null;
    }>(
      `SELECT w.name AS wname, w.company_id, c.name AS cname, c.logo_asset_id
         FROM workspaces w JOIN companies c ON c.id = w.company_id
        WHERE w.id = $1`,
      [ctx.workspaceId],
    );
    workspaceName = wn.rows[0]?.wname ?? null;
    companyId = wn.rows[0]?.company_id ?? companyIdClaim;
    companyName = wn.rows[0]?.cname ?? null;
    // The logo asset is served public-by-uuid at /assets/<id> (no auth), so the
    // header can render it for EVERY role without a capability-gated fetch.
    const logoId = wn.rows[0]?.logo_asset_id ?? null;
    companyLogoUrl = logoId ? `/assets/${logoId}` : null;
  } else if (companyIdClaim) {
    const cn = await pool.query<{ name: string | null; logo_asset_id: string | null }>(
      'SELECT name, logo_asset_id FROM companies WHERE id = $1',
      [companyIdClaim],
    );
    companyName = cn.rows[0]?.name ?? null;
    companyLogoUrl = cn.rows[0]?.logo_asset_id ? `/assets/${cn.rows[0].logo_asset_id}` : null;
  }
  // App-owned profile (display name); identity/email live in the auth provider.
  const prof = await pool.query<{ name: string | null }>('SELECT name FROM users WHERE id = $1', [ctx.userId ?? '']);
  // Every company this person belongs to, with their role in each — the header's
  // company switcher. A platform admin's list of ALL companies is /admin/companies.
  const cos = await pool.query<{ id: string; name: string; role: string }>(
    `SELECT c.id, c.name, cu.role
       FROM company_users cu JOIN companies c ON c.id = cu.company_id
      WHERE cu.user_id = $1
      ORDER BY c.name, c.id`,
    [ctx.userId ?? ''],
  );
  return ok({
    sub: ctx.userId,
    email: await resolveEmail(pool, ctx.userId),
    name: prof.rows[0]?.name ?? null,
    workspace_id: ctx.workspaceId || null,
    workspace_name: workspaceName,
    company_id: companyId,
    company_name: companyName,
    company_logo_url: companyLogoUrl,
    role,
    is_platform_admin: ctx.isPlatformAdmin,
    memberships,
    companies: cos.rows,
  });
};

/** PATCH /me — the signed-in user edits their OWN profile (display name). Email
 *  and password are managed by the auth provider, not here. Scoped to ctx.userId
 *  (from the token), never a body-supplied id. */
export const updateMe: Handler = async (ctx, pool, req) => {
  if (!ctx.userId) return ok({ error: 'no user' }, 400);
  const name = String(asObject(req.body).name ?? '').trim();
  await pool.query(
    `INSERT INTO users (id, name, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (id) DO UPDATE SET name = $2, updated_at = now()`,
    [ctx.userId, name || null],
  );
  return ok({ name: name || null });
};

// ---------------------------------------------------------------------------
// workspace members + roles (manage_workspace_users)
// ---------------------------------------------------------------------------

/** GET /workspace/members — members of the ACTIVE workspace only (scoped). */
export const listMembers: Handler = async (ctx, pool) => {
  const { rows } = await pool.query<{ user_id: string; role: string }>(
    'SELECT user_id, role, created_at FROM workspace_users WHERE workspace_id = $1 ORDER BY created_at',
    [ctx.workspaceId],
  );
  // Surface each member's EMAIL (registered users.email → DEV_USERS → label),
  // resolved in one batch query rather than per-row.
  const emailById = new Map<string, string>();
  const ids = rows.map((r) => r.user_id);
  if (ids.length) {
    const { rows: urows } = await pool.query<{ id: string; email: string | null }>(
      'SELECT id, email FROM users WHERE id = ANY($1::uuid[])',
      [ids],
    );
    for (const u of urows) if (u.email) emailById.set(u.id, u.email);
  }
  return ok({
    members: rows.map((r) => ({
      user_id: r.user_id,
      role: r.role,
      email: emailById.get(r.user_id) ?? emailForUser(r.user_id),
    })),
  });
};

/** POST /workspace/members — add a member to the active workspace BY EMAIL. */
export const addMember: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const role = String(b.role ?? 'marketer');
  // Resolve the member by email (the user-facing identifier); user_id is internal
  // and still accepted as a fallback (e.g. direct/e2e callers).
  const email = typeof b.email === 'string' ? b.email : '';
  const userId = email ? await resolveUserIdByEmail(pool, email) : String(b.user_id ?? '');
  if (!userId) {
    return ok({ error: email ? `no user with email ${email}` : 'email required' }, 400);
  }
  // Can't change your OWN role (addMember upserts the role on conflict).
  if (userId === ctx.userId) {
    return ok({ error: 'you cannot change your own role — ask another owner' }, 403);
  }
  await pool.query(
    `INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [ctx.workspaceId, userId, role],
  );
  return ok({ workspaceId: ctx.workspaceId, userId, email: await resolveEmail(pool, userId), role }, 201);
};

/**
/**
 * GET /company/workspaces — every workspace owned by the ACTIVE company (derived
 * from the active workspace, never the body — inv.2). Drives the Company settings
 * → Workspaces list. Unlike the session's `memberships` (which is empty for a
 * platform admin viewing a company cross-tenant), this always lists the company's
 * workspaces, so a system-admin (or an owner) sees + manages them.
 */
export const getCompanyWorkspaces: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ workspaces: [] });
  const { rows } = await pool.query<{ id: string; name: string }>(
    'SELECT id, name FROM workspaces WHERE company_id = $1 ORDER BY name',
    [companyId],
  );
  return ok({ workspaces: rows });
};

/**
 * POST /workspaces — an owner (manage_workspace_users) creates a new workspace IN
 * THEIR OWN company. The company is derived from the active workspace (never the
 * body — CLAUDE.md inv.2); the creator becomes an owner of the new workspace
 * (same company, so the one-company-per-user rule holds).
 */
export const createWorkspace: Handler = async (ctx, pool, req) => {
  const name = typeof asObject(req.body).name === 'string' ? String(asObject(req.body).name).trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const c = await pool.query<{ company_id: string }>('SELECT company_id FROM workspaces WHERE id = $1', [
    ctx.workspaceId,
  ]);
  const companyId = c.rows[0]?.company_id;
  if (!companyId) return ok({ error: 'no active company' }, 400);
  const { rows } = await pool.query<{ id: string; name: string; status: string }>(
    "INSERT INTO workspaces (name, status, company_id) VALUES ($1, 'active', $2) RETURNING id, name, status",
    [name, companyId],
  );
  const wsId = rows[0]!.id;
  if (ctx.userId) {
    await pool.query(
      "INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING",
      [wsId, ctx.userId],
    );
  }
  return ok({ workspace: rows[0] }, 201);
};

/** PATCH /workspace/members — change a member's role in the active workspace. */
export const updateMember: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const userId = String(b.user_id ?? '');
  const role = String(b.role ?? '');
  if (!userId || !role) return ok({ error: 'user_id and role required' }, 400);
  // A user cannot change their OWN role (no self-demotion) — only another owner
  // can change someone's role. Prevents an owner accidentally locking themselves
  // out of ownership.
  if (userId === ctx.userId) {
    return ok({ error: 'you cannot change your own role — ask another owner' }, 403);
  }
  const { rowCount } = await pool.query(
    'UPDATE workspace_users SET role = $3 WHERE workspace_id = $1 AND user_id = $2',
    [ctx.workspaceId, userId, role],
  );
  return ok({ updated: rowCount ?? 0 });
};

// ---------------------------------------------------------------------------
// company users + roles (company-centric RBAC, manage_workspace_users)
//
// A user may belong to SEVERAL companies, with a ROLE in each (owner|marketer|accounting).
// Owners access every workspace; a MARKETER's access is the set of workspace_users
// GRANTS; accounting has none. "Pass ownership" = promote another user to owner
// (co-owners). A company must always keep ≥1 owner (last-owner guard).
// ---------------------------------------------------------------------------

const COMPANY_ROLES: ReadonlySet<string> = new Set(['owner', 'marketer', 'accounting']);

/**
 * Resolve the company the caller is ACTING IN: the active workspace's company, else
 * (no active workspace — an accounting user) the claim's.
 *
 * Workspace FIRST, matching `/me`, which names the company on screen. The claim is
 * the caller's OWN company, so for a platform admin viewing another company's
 * workspace, claim-first made Company settings → Users show and change the admin's
 * own company under the viewed company's name — adding people to the wrong company.
 * For everyone else the active workspace is always inside their company, so the two
 * agree.
 */
async function companyIdForCtx(
  ctx: { readonly companyId?: string | null; readonly workspaceId: string },
  pool: Pool,
): Promise<string | null> {
  if (ctx.workspaceId) {
    const r = await pool.query<{ company_id: string }>(
      'SELECT company_id FROM workspaces WHERE id = $1',
      [ctx.workspaceId],
    );
    if (r.rows[0]?.company_id) return r.rows[0].company_id;
  }
  return ctx.companyId ?? null;
}

/** Count owners remaining in a company (the last-owner guard denominator). */
async function companyOwnerCount(pool: Pool, companyId: string): Promise<number> {
  const r = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM company_users WHERE company_id = $1 AND role = 'owner'",
    [companyId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** Replace a user's marketer grants with `workspaceIds`, validated to the company (inv.2). */
async function setMarketerGrants(
  pool: Pool,
  companyId: string,
  userId: string,
  workspaceIds: readonly string[],
): Promise<void> {
  // Only ids that actually belong to the company survive (never trust body ids).
  const valid = await pool.query<{ id: string }>(
    'SELECT id FROM workspaces WHERE company_id = $1 AND id = ANY($2::uuid[])',
    [companyId, workspaceIds.length ? workspaceIds : ['00000000-0000-0000-0000-000000000000']],
  );
  const ids = valid.rows.map((r) => r.id);
  // Clear this user's grants in the company, then insert the validated set.
  await pool.query(
    `DELETE FROM workspace_users wu USING workspaces w
      WHERE wu.workspace_id = w.id AND w.company_id = $1 AND wu.user_id = $2`,
    [companyId, userId],
  );
  for (const id of ids) {
    await pool.query(
      "INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1, $2, 'marketer') ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'marketer'",
      [id, userId],
    );
  }
}

/** GET /company/users — every user in the company, their role + (marketer) grants. */
export const listCompanyUsers: Handler = async (ctx, pool) => {
  const companyId = await companyIdForCtx(ctx, pool);
  if (!companyId) return ok({ error: 'no active company' }, 400);
  return listUsersOfCompany(pool, companyId);
};

/**
 * The company-scoped core behind BOTH `GET /company/users` and its admin twin.
 *
 * The admin route names the company instead of deriving it from the caller's active
 * workspace, which is the only way to reach a company that HAS no workspace — and
 * sharing this core is what stops the two answers drifting apart.
 */
async function listUsersOfCompany(pool: Pool, companyId: string): Promise<HandlerResponse> {
  const { rows } = await pool.query<{
    user_id: string;
    role: string;
    email: string | null;
    name: string | null;
    last_login_at: Date | null;
  }>(
    `SELECT cu.user_id, cu.role, u.email, u.name, u.last_login_at
       FROM company_users cu LEFT JOIN users u ON u.id = cu.user_id
      WHERE cu.company_id = $1
      ORDER BY (cu.role = 'owner') DESC, u.email`,
    [companyId],
  );
  const grants = await pool.query<{ user_id: string; workspace_id: string }>(
    `SELECT wu.user_id, wu.workspace_id
       FROM workspace_users wu JOIN workspaces w ON w.id = wu.workspace_id
      WHERE w.company_id = $1`,
    [companyId],
  );
  const grantsByUser = new Map<string, string[]>();
  for (const g of grants.rows) {
    const arr = grantsByUser.get(g.user_id) ?? [];
    arr.push(g.workspace_id);
    grantsByUser.set(g.user_id, arr);
  }
  const ws = await pool.query<{ id: string; name: string }>(
    'SELECT id, name FROM workspaces WHERE company_id = $1 ORDER BY name',
    [companyId],
  );
  return ok({
    users: rows.map((r) => ({
      user_id: r.user_id,
      email: r.email ?? emailForUser(r.user_id),
      name: r.name ?? null,
      role: r.role,
      last_login_at: r.last_login_at ? r.last_login_at.toISOString() : null,
      workspace_ids: r.role === 'marketer' ? (grantsByUser.get(r.user_id) ?? []) : [],
    })),
    workspaces: ws.rows,
  });
}

const COMPANY_USER_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * POST /company/users — add a user to the company BY EMAIL. If they already have an
 * account, they're linked. If NOT, a PENDING account is created and they're INVITED
 * by email (a one-time link to set a password). Either way they get the chosen role
 * (+ marketer grants).
 */
export const addCompanyUser: Handler = async (ctx, pool, req, deps) => {
  const companyId = await companyIdForCtx(ctx, pool);
  if (!companyId) return ok({ error: 'no active company' }, 400);
  return addUserToCompany({ pool, deps, companyId, actorUserId: ctx.userId ?? '', body: req.body });
};

/**
 * The company-scoped core behind BOTH `POST /company/users` and its admin twin:
 * link or invite by email, enforce one-company-per-user, set the role and grants.
 */
async function addUserToCompany(args: {
  pool: Pool;
  deps?: LocalApiDeps;
  companyId: string;
  actorUserId: string;
  body: unknown;
}): Promise<HandlerResponse> {
  const { pool, deps, companyId, actorUserId } = args;
  const b = asObject(args.body);
  const role = String(b.role ?? 'marketer');
  if (!COMPANY_ROLES.has(role)) return ok({ error: 'invalid role' }, 400);
  const email = typeof b.email === 'string' ? b.email.trim() : '';
  if (!email || !COMPANY_USER_EMAIL_RE.test(email)) return ok({ error: 'a valid email is required' }, 400);

  // Link an existing account, or create a PENDING one (no password) to invite.
  let userId = await resolveUserIdByEmail(pool, email);
  let invited = false;
  if (!userId) {
    userId = randomUUID();
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, email]);
    invited = true;
  }
  // A person may belong to several companies (a role in each), so an account that
  // already exists elsewhere is simply added here too.
  await pool.query(
    'INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role',
    [companyId, userId, role],
  );
  const workspaceIds = Array.isArray(b.workspace_ids) ? b.workspace_ids.map((x) => String(x)) : [];
  // Owners access all / accounting none → clear grants; marketer keeps the chosen set.
  await setMarketerGrants(pool, companyId, userId, role === 'marketer' ? workspaceIds : []);

  // Email the invite (best-effort — a mail failure must not undo the membership).
  if (invited && deps?.mailer) {
    try {
      const co = await pool.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyId]);
      const inviter = await pool.query<{ name: string | null }>('SELECT name FROM users WHERE id = $1', [actorUserId]);
      await sendInvite(
        { mailer: deps.mailer, appBaseUrl: deps.appBaseUrl, pool },
        { userId, email, companyName: co.rows[0]?.name ?? 'the company', inviterName: inviter.rows[0]?.name ?? null },
      );
    } catch {
      /* invite email failed — the user is still added; they can be re-invited / reset */
    }
  }
  return ok(
    { user_id: userId, email, role, workspace_ids: role === 'marketer' ? workspaceIds : [], invited },
    201,
  );
}

/** PATCH /company/users — change a user's role (incl. pass-ownership) and/or grants. */
export const updateCompanyUser: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForCtx(ctx, pool);
  if (!companyId) return ok({ error: 'no active company' }, 400);
  const b = asObject(req.body);
  const userId = String(b.user_id ?? '');
  if (!userId) return ok({ error: 'user_id required' }, 400);
  if (userId === ctx.userId) return ok({ error: 'you cannot change your own role — ask another owner' }, 403);
  const cur = await pool.query<{ role: string }>(
    'SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2',
    [companyId, userId],
  );
  if (!cur.rows[0]) return ok({ error: 'not a member of this company' }, 404);
  const currentRole = cur.rows[0].role;
  const newRole = b.role !== undefined ? String(b.role) : currentRole;
  if (!COMPANY_ROLES.has(newRole)) return ok({ error: 'invalid role' }, 400);
  // Last-owner guard: never demote the final owner.
  if (currentRole === 'owner' && newRole !== 'owner' && (await companyOwnerCount(pool, companyId)) <= 1) {
    return ok({ error: 'a company must always have at least one owner' }, 409);
  }
  if (newRole !== currentRole) {
    await pool.query('UPDATE company_users SET role = $3 WHERE company_id = $1 AND user_id = $2', [
      companyId,
      userId,
      newRole,
    ]);
  }
  if (newRole === 'marketer') {
    if (Array.isArray(b.workspace_ids)) {
      await setMarketerGrants(pool, companyId, userId, b.workspace_ids.map((x) => String(x)));
    }
  } else {
    await setMarketerGrants(pool, companyId, userId, []); // owner/accounting hold no grants
  }
  return ok({ user_id: userId, role: newRole });
};

/** DELETE /company/users/:userId — remove a user from the company (last-owner guard). */
export const removeCompanyUser: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForCtx(ctx, pool);
  if (!companyId) return ok({ error: 'no active company' }, 400);
  const userId = String(req.params.userId ?? '');
  if (!userId) return ok({ error: 'user_id required' }, 400);
  if (userId === ctx.userId) return ok({ error: 'you cannot remove yourself' }, 403);
  const cur = await pool.query<{ role: string }>(
    'SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2',
    [companyId, userId],
  );
  if (!cur.rows[0]) return ok({ deleted: 0 });
  if (cur.rows[0].role === 'owner' && (await companyOwnerCount(pool, companyId)) <= 1) {
    return ok({ error: 'a company must always have at least one owner' }, 409);
  }
  await setMarketerGrants(pool, companyId, userId, []);
  await pool.query('DELETE FROM company_users WHERE company_id = $1 AND user_id = $2', [companyId, userId]);
  return ok({ deleted: 1 });
};

/**
 * PUT /company/users/:userId/password — an owner sets a member's password directly.
 * For an account whose mailbox can't receive the invite or reset email (a demo login
 * handed to Meta's App Review, say), the emailed link is otherwise the only way in.
 *
 * Only members of the caller's company (else 404), never a platform admin (no one
 * takes over the platform's own sign-ins), and any outstanding invite/reset link is
 * voided so the password set here is the one that holds. A platform admin doing this
 * in a company they view is a cross-tenant write, so it is audited — never with the
 * password.
 */
export const setCompanyUserPassword: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForCtx(ctx, pool);
  if (!companyId) return ok({ error: 'no active company' }, 400);
  const userId = String(req.params.userId ?? '');
  const password = String(asObject(req.body).password ?? '');
  if (password.length < PASSWORD_MIN_LENGTH) {
    return ok({ error: `password must be at least ${PASSWORD_MIN_LENGTH} characters` }, 400);
  }
  const member = await pool.query('SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2', [
    companyId,
    userId,
  ]);
  if ((member.rowCount ?? 0) === 0) return ok({ error: 'not a member of this company' }, 404);
  const admin = await pool.query('SELECT 1 FROM platform_admins WHERE user_id = $1', [userId]);
  if ((admin.rowCount ?? 0) > 0) return ok({ error: "a platform admin's password can't be set here" }, 403);
  // One account can belong to several companies, and anyone can be added to a
  // company by email alone. Setting the password of someone who is also in
  // ANOTHER company would let one company's owner take over an account another
  // company relies on — so only an account this company has to itself qualifies.
  const elsewhere = await pool.query('SELECT 1 FROM company_users WHERE user_id = $1 AND company_id <> $2 LIMIT 1', [
    userId,
    companyId,
  ]);
  if ((elsewhere.rowCount ?? 0) > 0) {
    return ok({ error: 'this person also belongs to another company, so only they can change their password' }, 403);
  }
  const updated = await pool.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
    userId,
    hashPassword(password),
  ]);
  if ((updated.rowCount ?? 0) === 0) return ok({ error: 'not a member of this company' }, 404);
  await pool.query('UPDATE user_auth_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId]);
  if (ctx.isPlatformAdmin) {
    await writeAuditEntry(
      recordCrossTenantAccess(ctx.userId ?? '', ctx.workspaceId || null, 'admin.set_user_password', {
        company_id: companyId,
        target_user_id: userId,
      }),
    );
  }
  return ok({ ok: true });
};
const PASSWORD_MIN_LENGTH = 8;

// ---------------------------------------------------------------------------
// workspace settings (manage_workspace_users) — e.g. lowercase_emails
// ---------------------------------------------------------------------------

/** Whether this workspace enforces lowercase emails (default true when unset). */
async function lowercaseEmailsEnabled(pool: Pool, workspaceId: string): Promise<boolean> {
  const { rows } = await pool.query(
    "SELECT settings->>'lowercase_emails' AS v FROM workspaces WHERE id = $1",
    [workspaceId],
  );
  return rows[0]?.v !== 'false'; // default ON
}

/**
 * Parse a From value — a bare `a@b.com` or a display form `Name <a@b.com>` —
 * returning the address, or null when it is neither. Deliberately permissive about
 * the display name (people put commas and apostrophes in company names) and strict
 * only about the address itself.
 */
export function parseFromAddress(raw: string): string | null {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  const angled = /^(.*)<\s*([^<>\s]+)\s*>$/.exec(v);
  const addr = angled ? angled[2]! : v;
  return /^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(addr) ? addr : null;
}

/** The workspace's own default From, or null. Workspace-level by design (see settings). */
async function workspaceDefaultFrom(pool: Pool, workspaceId: string): Promise<string | null> {
  const { rows } = await pool.query<{ v: string | null }>(
    "SELECT settings->>'default_from' AS v FROM workspaces WHERE id = $1",
    [workspaceId],
  );
  const v = rows[0]?.v;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** Apply the workspace email-casing policy to an email (else return as-is). */
function applyEmailPolicy(email: string, lowercase: boolean): string {
  return lowercase ? email.toLowerCase() : email;
}

/** GET /workspace/settings — the active workspace's settings bag. */
export const getWorkspaceSettings: Handler = async (ctx, pool) => {
  const { rows } = await pool.query('SELECT settings FROM workspaces WHERE id = $1', [ctx.workspaceId]);
  const settings = (rows[0]?.settings as Record<string, unknown>) ?? {};
  return ok({
    settings: {
      ...settings,
      lowercase_emails: settings.lowercase_emails !== false, // default ON
      link_tracking: settings.link_tracking === true, // default OFF
      // Topic-based subscription management. Default ON; only explicit false
      // disables it (then the preference center shows the plain unsubscribe page).
      topics_enabled: settings.topics_enabled !== false,
      // The workspace clock for all automation time math (§9B). Default UTC.
      timezone: typeof settings.timezone === 'string' && settings.timezone ? settings.timezone : 'UTC',
      // The PUBLIC unsubscribe/preference-center page language. Default 'auto'
      // (the recipient's browser language); 'en'/'he' force it (Hebrew is RTL).
      front_facing_language: isFrontFacingLanguage(settings.front_facing_language)
        ? settings.front_facing_language
        : 'auto',
      // Default phone country (ISO-2) for normalizing national phone numbers into E.164
      // when identifying/creating profiles. null = none (national numbers can't normalize).
      default_phone_country:
        typeof settings.default_phone_country === 'string' && /^[A-Za-z]{2}$/.test(settings.default_phone_country)
          ? settings.default_phone_country.toUpperCase()
          : null,
      // The workspace's default From ("Name <a@b.com>"). Workspace-level, NOT
      // company-level: sending domains and named senders are per workspace, so a
      // company-wide From would make every workspace send as one address
      // regardless of the domain it actually verified. null = none set.
      default_from: typeof settings.default_from === 'string' && settings.default_from.trim()
        ? settings.default_from.trim()
        : null,
      // Sending guardrails (CLAUDE.md inv.7), read by the dispatcher.
      // frequency_cap: { max, days } | null (null = off) — at most `max` messages
      // per recipient in a rolling `days`-day window. quiet_hours: a per-weekday
      // schedule { "0": {startHour,endHour}, … "6": … } | null, evaluated in the
      // workspace timezone; a message due in a day's window is deferred to its end.
      frequency_cap:
        settings.frequency_cap && typeof settings.frequency_cap === 'object' ? settings.frequency_cap : null,
      quiet_hours:
        settings.quiet_hours && typeof settings.quiet_hours === 'object' ? settings.quiet_hours : null,
    },
  });
};

/** GET /workspace/theme-colors — the named colors the email designer offers. */
export const getThemeColors: Handler = async (ctx, pool) => {
  const { rows } = await pool.query<{ colors: unknown }>(
    "SELECT settings->'theme_colors' AS colors FROM workspaces WHERE id = $1",
    [ctx.workspaceId],
  );
  return ok({ colors: Array.isArray(rows[0]?.colors) ? rows[0].colors : [] });
};

/** PUT /workspace/settings — merge allowed settings (owner). */
export const updateWorkspaceSettings: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const patch: Record<string, unknown> = {};
  if (b.lowercase_emails !== undefined) patch.lowercase_emails = Boolean(b.lowercase_emails);
  if (b.link_tracking !== undefined) patch.link_tracking = Boolean(b.link_tracking);
  if (b.topics_enabled !== undefined) patch.topics_enabled = Boolean(b.topics_enabled);
  if (b.timezone !== undefined) {
    // The workspace timezone (§9B clock). Validate against a real IANA zone before
    // it ever drives automation waits/windows. workspace_id is taken from ctx only —
    // never from the body (inv.2).
    if (typeof b.timezone !== 'string' || !isValidTimeZone(b.timezone)) {
      return ok({ error: 'invalid timezone (must be a valid IANA zone)' }, 400);
    }
    patch.timezone = b.timezone;
  }
  if (b.front_facing_language !== undefined) {
    // The public-page language. Only 'auto'|'en'|'he' allowed (Hebrew is RTL).
    // workspace_id is from ctx only — never the body (inv.2).
    if (!isFrontFacingLanguage(b.front_facing_language)) {
      return ok({ error: "invalid front_facing_language (must be 'auto', 'en', or 'he')" }, 400);
    }
    patch.front_facing_language = b.front_facing_language;
  }
  if (b.default_phone_country !== undefined) {
    // ISO 3166-1 alpha-2, or '' / null to clear. workspace_id is from ctx only (inv.2).
    if (b.default_phone_country === null || b.default_phone_country === '') {
      patch.default_phone_country = null;
    } else if (typeof b.default_phone_country === 'string' && /^[A-Za-z]{2}$/.test(b.default_phone_country)) {
      patch.default_phone_country = b.default_phone_country.toUpperCase();
    } else {
      return ok({ error: 'default_phone_country must be a 2-letter ISO country code (or null)' }, 400);
    }
  }
  if (b.default_from !== undefined) {
    // '' / null clears it. Otherwise a bare address or "Name <addr>" — validated
    // here so a malformed From is rejected at the setting rather than silently
    // producing mail every provider bounces.
    if (b.default_from === null || (typeof b.default_from === 'string' && b.default_from.trim() === '')) {
      patch.default_from = null;
    } else if (typeof b.default_from === 'string' && parseFromAddress(b.default_from)) {
      patch.default_from = b.default_from.trim();
    } else {
      return ok({ error: 'default_from must be an email address, optionally as "Name <you@example.com>"' }, 400);
    }
  }
  if (b.frequency_cap !== undefined) {
    // { max, days } | null (null disables). Both positive integers, bounded.
    // workspace_id is from ctx only (inv.2).
    if (b.frequency_cap === null) {
      patch.frequency_cap = null;
    } else {
      const fc = asObject(b.frequency_cap);
      const max = Number(fc.max);
      const days = Number(fc.days);
      if (![max, days].every((n) => Number.isInteger(n) && n >= 1 && n <= 1000)) {
        return ok({ error: 'frequency_cap must be { max, days } positive integers (or null)' }, 400);
      }
      patch.frequency_cap = { max, days };
    }
  }
  if (b.quiet_hours !== undefined) {
    // An ARRAY of quiet windows { startDay, startMinute, endDay, endMinute } (days
    // 0=Sun..6=Sat; minutes 0..1439, 30-min steps in the UI). null / [] clears it.
    // Evaluated in the workspace timezone; a window may span days or wrap the week.
    if (b.quiet_hours === null) {
      patch.quiet_hours = null;
    } else if (Array.isArray(b.quiet_hours)) {
      const windows: Array<{ startDay: number; startMinute: number; endDay: number; endMinute: number }> = [];
      for (const raw of b.quiet_hours) {
        const w = asObject(raw);
        const startDay = Number(w.startDay);
        const endDay = Number(w.endDay);
        const startMinute = Number(w.startMinute);
        const endMinute = Number(w.endMinute);
        if (
          ![startDay, endDay].every((d) => Number.isInteger(d) && d >= 0 && d <= 6) ||
          ![startMinute, endMinute].every((m) => Number.isInteger(m) && m >= 0 && m <= 1439)
        ) {
          return ok(
            { error: 'quiet_hours windows need integer startDay/endDay (0..6) and startMinute/endMinute (0..1439)' },
            400,
          );
        }
        windows.push({ startDay, startMinute, endDay, endMinute });
      }
      patch.quiet_hours = windows.length ? windows : null;
    } else {
      return ok({ error: 'quiet_hours must be an array of windows (or null)' }, 400);
    }
  }
  if (b.theme_colors !== undefined) {
    const parsed = parseThemeColors(b.theme_colors);
    if ('error' in parsed) return ok({ error: parsed.error }, 400);
    patch.theme_colors = parsed.colors;
  }
  if (Object.keys(patch).length === 0) return ok({ error: 'no recognized settings' }, 400);
  const { rows } = await pool.query(
    `UPDATE workspaces SET settings = settings || $2::jsonb WHERE id = $1 RETURNING settings`,
    [ctx.workspaceId, JSON.stringify(patch)],
  );
  return ok({ settings: rows[0]?.settings ?? {} });
};


// --- per-company Amazon SES credentials (§10) ----------------------------------
// Each company brings its own SES account (key/secret/region). The secret is
// write-only over the API. The sending-domain handlers build an SES client from
// the active workspace's company config; with no config they fall back to the
// local mock (so dev/tests verify deterministically).

/** The company that owns the active workspace (workspaceId is trusted from the token). */
async function companyIdForWorkspace(pool: Pool, workspaceId: string): Promise<string | null> {
  const { rows } = await pool.query<{ company_id: string | null }>(
    'SELECT company_id FROM workspaces WHERE id = $1',
    [workspaceId],
  );
  return rows[0]?.company_id ?? null;
}

export interface ChannelAvailability {
  email: boolean;
  sms: boolean;
  whatsapp: boolean;
}

/**
 * Which messaging channels the workspace can actually SEND on — the single source of
 * truth for broadcast/automation gating and the Connectors UI. Derived from the shared
 * configuration-readiness computation (see readiness.ts): a channel is enabled ONLY when
 * it is fully READY — EMAIL needs a `resend` connector (with a From) OR a `ses` connector
 * WITH a verified sending domain AND a named sender in THIS workspace; SMS needs `019`;
 * WhatsApp needs the workspace's own number. An incomplete channel is hard-disabled everywhere.
 */
export async function channelsForWorkspace(pool: Pool, workspaceId: string): Promise<ChannelAvailability> {
  const { channels } = await gatherReadiness(pool, workspaceId);
  return channels;
}

/** GET /company/readiness — the full per-workspace configuration readiness report. */
export const getWorkspaceReadiness: Handler = async (ctx, pool) => {
  return ok(await gatherReadiness(pool, ctx.workspaceId));
};

/**
 * Resolve the R2 object storage for a workspace's COMPANY (per-company buckets),
 * or null when the company has no config → callers fall back to base64-in-Postgres.
 * The secret is decrypted ONLY here (never on the wire / in the asset row).
 * `makeStorage` is injected (deps.makeR2Storage) so tests use an in-memory fake.
 */
export async function r2StorageForWorkspace(
  pool: Pool,
  workspaceId: string,
  makeStorage: R2StorageFactory,
): Promise<ObjectStorage | null> {
  const { rows } = await pool.query<{
    endpoint: string;
    bucket: string;
    access_key_id: string;
    secret_access_key: string;
    region: string;
  }>(
    `SELECT r.endpoint, r.bucket, r.access_key_id, r.secret_access_key, r.region
       FROM company_r2_config r JOIN workspaces w ON w.company_id = r.company_id
      WHERE w.id = $1`,
    [workspaceId],
  );
  const cfg = rows[0];
  if (!cfg) return null;
  const secretAccessKey = isEncryptedSecret(cfg.secret_access_key)
    ? decryptSecret(cfg.secret_access_key)
    : cfg.secret_access_key;
  return makeStorage({
    endpoint: cfg.endpoint,
    bucket: cfg.bucket,
    accessKeyId: cfg.access_key_id,
    secretAccessKey,
    region: cfg.region,
  });
}

/**
 * Resolve how to talk to SES for a workspace:
 *   - 'real' — the company has Amazon SES credentials → a real SES client.
 *   - 'mock' — ONLY when LOCAL_SES_FORCE_MOCK is set (tests / offline dev): a
 *     deterministic mock so the verify flow can be exercised without AWS.
 *   - 'none' — no credentials and no force-mock → callers must REFUSE to
 *     provision/verify (no simulation), surfacing an error instead.
 */
type SesMode = 'real' | 'mock' | 'none';
async function sesForWorkspace(
  pool: Pool,
  workspaceId: string,
  deps: LocalApiDeps,
): Promise<{ ses: SesEmailClient; mode: SesMode; region: string | null }> {
  // Connectors first (email/ses); fall back to the legacy company_ses_config for
  // rows not yet migrated (transitional — keeps old tests green).
  let cfg: { region: string; access_key_id: string; secret_access_key: string } | undefined;
  const conn = await pool.query<{ config: Record<string, unknown>; secret: string | null }>(
    `SELECT c.config, c.secret FROM company_connectors c JOIN workspaces w ON w.company_id = c.company_id
      WHERE w.id = $1 AND c.channel = 'email' AND c.provider = 'ses' AND c.enabled
      ORDER BY c.updated_at DESC LIMIT 1`,
    [workspaceId],
  );
  const cc = conn.rows[0];
  if (cc && cc.secret) {
    cfg = { region: String(cc.config.region ?? ''), access_key_id: String(cc.config.access_key_id ?? ''), secret_access_key: cc.secret };
  } else {
    const { rows } = await pool.query<{ region: string; access_key_id: string; secret_access_key: string }>(
      `SELECT s.region, s.access_key_id, s.secret_access_key
         FROM company_ses_config s JOIN workspaces w ON w.company_id = s.company_id
        WHERE w.id = $1`,
      [workspaceId],
    );
    cfg = rows[0];
  }
  if (cfg) {
    // Stored secret is an encryption envelope (legacy plaintext tolerated).
    const secretAccessKey = isEncryptedSecret(cfg.secret_access_key)
      ? decryptSecret(cfg.secret_access_key)
      : cfg.secret_access_key;
    return {
      ses: createSesClient({ region: cfg.region, accessKeyId: cfg.access_key_id, secretAccessKey }),
      mode: 'real',
      region: cfg.region,
    };
  }
  // No real credentials. The local mock is allowed ONLY when explicitly forced
  // (tests / offline dev); otherwise the company must configure SES first.
  if (process.env.LOCAL_SES_FORCE_MOCK) {
    return { ses: deps.onboarding.ses, mode: 'mock', region: process.env.LOCAL_SES_REGION ?? 'il-central-1' };
  }
  return { ses: deps.onboarding.ses, mode: 'none', region: null };
}

/**
 * Resolve the EMAIL transport for a workspace's company.
 *
 * A company uses EXACTLY ONE email provider (enforced by a partial unique index and
 * by the connector API), so this reads THE enabled email connector and dispatches on
 * it rather than trying providers in a preference order. Order-based resolution was
 * the old behaviour and it hid a real hazard: with both an SES and a Resend connector
 * present, the one that actually sent depended on resolution order, not on what the
 * company had configured.
 *
 * `trusted` feeds the dispatcher's verified-domain gate:
 *   - Resend is trusted — the company verified the domain in Resend's own dashboard.
 *   - SES and self-hosted are NOT — we are the ones vouching for the domain, so the
 *     in-app verification must have happened.
 */
async function emailSenderForWorkspace(
  pool: Pool,
  workspaceId: string,
  deps: LocalApiDeps,
): Promise<{ ses: SesEmailClient; mode: SesMode; region: string | null; trusted: boolean }> {
  const r = await pool.query<{ provider: string; config: Record<string, unknown>; secret: string | null }>(
    `SELECT c.provider, c.config, c.secret
       FROM company_connectors c JOIN workspaces w ON w.company_id = c.company_id
      WHERE w.id = $1 AND c.channel = 'email' AND c.enabled
      ORDER BY c.updated_at DESC LIMIT 1`,
    [workspaceId],
  );
  const conn = r.rows[0];

  if (conn?.provider === 'resend' && conn.secret) {
    const apiKey = isEncryptedSecret(conn.secret) ? decryptSecret(conn.secret) : conn.secret;
    // The WORKSPACE's From wins; the company connector value stays as a fallback so
    // companies configured before this was workspace-level keep working untouched.
    const from = (await workspaceDefaultFrom(pool, workspaceId)) ?? String(conn.config.from ?? '');
    return { ses: createResendEmailClient({ apiKey, from }, deps.resendHttp), mode: 'real', region: null, trusted: true };
  }

  if (conn?.provider === 'smtp') {
    // The transport is platform-level: one mail server shared by every authorized
    // company. Absent config means the deployment has no mail server of its own, so
    // fall through rather than pretending it can send.
    const transport = smtpTransportFromEnv();
    if (transport) {
      const client = createSmtpEmailClient(
        {
          host: process.env.SELF_HOSTED_SMTP_HOST ?? '',
          port: Number(process.env.SELF_HOSTED_SMTP_PORT ?? 587),
          bounceDomain: process.env.SELF_HOSTED_BOUNCE_DOMAIN ?? '',
          verpSecret: unsubscribeLinkSecret(),
        },
        transport,
      );
      return { ses: client, mode: 'real', region: null, trusted: false };
    }
  }

  const ses = await sesForWorkspace(pool, workspaceId, deps);
  return { ...ses, trusted: false };
}

/**
 * Which email provider this workspace's COMPANY actually sends through.
 *
 * The sending-domain flow differs completely per provider — SES verifies its own
 * identity, Resend verifies in its dashboard, self-hosted publishes our key — so
 * every screen in that flow has to ask this before it says anything about DNS. It
 * used to assume SES, which is why a self-hosted company was told to go and add
 * Amazon credentials it will never have.
 */
async function emailProviderForWorkspace(
  pool: Pool,
  workspaceId: string,
): Promise<'smtp' | 'resend' | 'ses' | null> {
  const { rows } = await pool.query<{ provider: string }>(
    `SELECT c.provider FROM company_connectors c JOIN workspaces w ON w.company_id = c.company_id
      WHERE w.id = $1 AND c.channel = 'email' AND c.enabled
      ORDER BY c.updated_at DESC LIMIT 1`,
    [workspaceId],
  );
  const p = rows[0]?.provider;
  return p === 'smtp' || p === 'resend' || p === 'ses' ? p : null;
}

/**
 * The optional Google Postmaster record for a domain, or none.
 *
 * Gmail reports domain reputation only to an account that has proven ownership, so
 * we register the customer's domain under OURS and they publish one TXT at the apex.
 * The readiness page warns when it is missing — and used to point at a screen that
 * never showed the record, which is a warning with no way to clear it.
 *
 * Never throws and never gates: reputation visibility is a nice-to-have, and a
 * Google outage must not be able to block domain setup.
 */
async function postmasterRecordFor(
  pool: Pool,
  workspaceId: string,
  row: SendingDomainRow,
): Promise<DnsRecordOut[]> {
  let token = row.gpt_verification_token;
  // A token already on file is shown whatever the deployment's credentials say —
  // it was registered once and publishing it is still the right move. Credentials
  // are only needed to MINT one that does not exist yet.
  if (!token && postmasterFromEnv()) {
    const sync = await syncPostmasterForDomain(pool, workspaceId, row.id, row.domain);
    token = sync.token;
  }
  if (!token) return [];
  return [
    {
      role: 'gpt',
      type: 'TXT',
      name: row.domain,
      value: token,
      required: false,
      note: 'Optional — lets Gmail report this domain’s reputation and spam rate back to us. Add it alongside your existing TXT records; it never affects sending.',
    },
  ];
}

/**
 * The self-hosted domain's records + live DNS status, or the reason there are none.
 * Shared by the GET and the check so the two can never describe different records.
 */
async function selfHostedDomainSetup(
  domain: string,
  verified: boolean,
  ownKey?: string | null,
): Promise<{ records: DnsRecordOut[]; error?: string }> {
  // A domain that already has a key of its own keeps it — the shared key is the
  // DEFAULT, not a requirement. Forcing a domain onto it would mean rewriting a
  // record that is already correct and already signing.
  const key = ownKey?.trim() || selfHostedDkimPublicKey();
  if (!key) {
    return {
      records: [],
      error:
        'The internal mail server has no signing key configured on this deployment, so a domain cannot be set up for it yet. This is on us, not on your DNS.',
    };
  }
  const records = selfHostedDomainRecords(domain, selfHostedDkimSelector(), key).map((r) => ({ ...r }));
  // Live DNS only where there is a real mail server behind this — the same rule the
  // SES path uses for real credentials. Without one the whole flow is simulated, and
  // a dev box waiting on public DNS retries for records it will never find just
  // makes the screen (and the test suite) slow.
  const live = smtpTransportFromEnv() !== null;
  return { records: await withDnsStatus(records as DnsRecordOut[], live, verified) };
}

const SES_NOT_CONFIGURED =
  'This company has no Amazon SES credentials. Add them in Company settings before setting up a sending domain.';

/**
 * Send a broadcast's queued outbox rows for REAL, right now — mirroring what the
 * deployed Dispatcher Lambda does (suppression → freq-cap → quiet-hours → SES
 * SendEmail → messages_log). In production the dispatcher drains the SQS queue
 * asynchronously; locally there's no queue/loop, so we run the SAME dispatcher
 * core synchronously after the broadcast is queued. Only fires when the
 * workspace's company has REAL SES credentials — with no creds we leave the rows
 * pending (the long-standing local no-op, so dev/e2e are unaffected).
 */
async function dispatchBroadcastNow(
  workspaceId: string,
  pool: Pool,
  deps: LocalApiDeps,
  broadcastId: string,
): Promise<void> {
  // The medium decides whether a local dispatch can actually deliver. EMAIL needs
  // REAL SES creds (mock/none → the long-standing local no-op, rows stay pending).
  // The TEXT channels (sms/whatsapp) ALWAYS deliver locally via the deterministic
  // MOCK channel provider — no credentials needed — so dev/e2e send for real.
  const bcRow = await pool.query<{ medium: string }>(
    'SELECT medium FROM broadcasts WHERE workspace_id = $1 AND id = $2',
    [workspaceId, broadcastId],
  );
  const medium = bcRow.rows[0]?.medium ?? 'email';
  const isText = medium === 'sms' || medium === 'whatsapp';

  const { ses, mode, trusted } = await emailSenderForWorkspace(pool, workspaceId, deps);
  // For EMAIL: only a real transport (SES creds or a Resend connector) delivers. For
  // TEXT: always deliver (mock channel), using whatever email client (the dispatcher
  // never calls it for a text send).
  if (!isText && mode !== 'real') return;
  const base = process.env.LOCAL_APP_BASE_URL ?? `http://localhost:${process.env.LOCAL_API_PORT ?? '8787'}`;
  const reader = {
    query: async <T = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      const r = await pool.query(text, values ? [...values] : undefined);
      return { rows: r.rows as T[] };
    },
  };
  const dispatchDeps: DispatchDeps = {
    reader,
    ses,
    emailTrusted: trusted,
    // Per-company text-channel config: a real '019' SMS gateway when the workspace's
    // company configured it (bearer decrypted at send time), else the deterministic
    // MOCK (so dev/e2e text sends work offline). The injected channelHttp lets tests
    // assert the exact 019 request without touching the network.
    resolveChannelConfig: (ws, medium) => channelConfigForWorkspace(reader, ws, medium),
    channelHttp: deps.channelHttp,
    runInWorkspaceTx: deps.broadcast.runInWorkspaceTx,
    now: () => new Date(),
    unsubscribeBaseUrl: `${base}/unsubscribe`,
    linkTrackingBaseUrl: base,
  };
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM outbox WHERE workspace_id = $1 AND status = 'pending' AND payload->>'broadcast_id' = $2 ORDER BY created_at`,
    [workspaceId, broadcastId],
  );
  // dispatchOutbox never throws on a send failure (it returns retryable-failure
  // and resets the claim), so one bad recipient can't abort the batch.
  for (const r of rows) {
    await dispatchOutbox(dispatchDeps, r.id);
  }
}

/**
 * Send every SCHEDULED broadcast whose time has arrived — the LOCAL equivalent of
 * the production EventBridge "scheduled sweep" (`@cdp/service-broadcast`
 * scheduledSweepHandler), which the dev server has no scheduler to run. For each
 * due broadcast we run it (enqueue → flip status) then dispatch it for real (when
 * the company has SES creds), exactly as the manual Send does. Failures are
 * isolated so one bad broadcast can't abort the sweep. Returns how many it ran.
 */
export async function sweepDueScheduledBroadcasts(pool: Pool, deps: LocalApiDeps): Promise<number> {
  const q = buildDueScheduledBroadcastsQuery(new Date());
  const { rows } = await pool.query<{ id: string }>(q.text, q.values);
  let processed = 0;
  for (const { id } of rows) {
    const w = await pool.query<{ workspace_id: string }>('SELECT workspace_id FROM broadcasts WHERE id = $1', [id]);
    const workspaceId = w.rows[0]?.workspace_id;
    if (!workspaceId) continue;
    try {
      await runBroadcast(deps.broadcast, id);
      await dispatchBroadcastNow(workspaceId, pool, deps, id);
      processed++;
    } catch {
      /* isolate: one failed broadcast must not abort the sweep; next tick retries */
    }
  }
  return processed;
}

/**
 * Dispatch every PENDING AUTOMATION outbox row for REAL, right now — the automation
 * twin of dispatchBroadcastNow. Automation SEND nodes write outbox rows tagged with
 * `payload.automation_id`; production drains them off SQS via the Dispatcher Lambda,
 * but the dev server has no queue/loop, so we run the SAME dispatcher core
 * synchronously after a sweep tick. Grouped by workspace; only the workspaces
 * whose company has REAL SES credentials actually deliver (mock/none → no-op, the
 * long-standing local behaviour, so a set_attribute/exit-only automation with NO
 * outbox rows is simply a no-op). Failures are isolated and never thrown.
 */
async function dispatchAutomationOutboxNow(pool: Pool, deps: LocalApiDeps): Promise<number> {
  // EVERY outbox row that is due — broadcast and automation alike, whether it has
  // never been tried or is coming back from a transient failure's backoff.
  //
  // It used to select only automation rows. A broadcast drains its outbox exactly
  // ONCE, at send time, so when the mail server was down for that minute every one
  // of its rows was reset to pending and then never looked at again: the recipients
  // simply never got the message, with nothing in the UI to say so.
  const q = buildDueOutboxQuery(new Date());
  const { rows } = await pool.query<{ id: string; workspace_id: string; medium: string | null }>(q.text, q.values);
  if (rows.length === 0) return 0;
  const base = process.env.LOCAL_APP_BASE_URL ?? `http://localhost:${process.env.LOCAL_API_PORT ?? '8787'}`;
  // Build one DispatchDeps per workspace (its company's SES creds + the mock channel
  // resolver), reusing it for every row in that workspace. We also track whether the
  // workspace has REAL SES so an EMAIL row in a mock-SES workspace stays pending.
  const dispatchByWs = new Map<string, { deps: DispatchDeps; realSes: boolean }>();
  let drained = 0;
  for (const r of rows) {
    let entry = dispatchByWs.get(r.workspace_id);
    if (entry === undefined) {
      const { ses, mode, trusted } = await emailSenderForWorkspace(pool, r.workspace_id, deps);
      const reader = {
        query: async <T = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
          const res = await pool.query(text, values ? [...values] : undefined);
          return { rows: res.rows as T[] };
        },
      };
      entry = {
        realSes: mode === 'real',
        deps: {
          reader,
          ses,
          emailTrusted: trusted,
          // Per-company text-channel config (real '019' when configured, else MOCK).
          resolveChannelConfig: (ws, medium) => channelConfigForWorkspace(reader, ws, medium),
          channelHttp: deps.channelHttp,
          runInWorkspaceTx: deps.broadcast.runInWorkspaceTx,
          now: () => new Date(),
          unsubscribeBaseUrl: `${base}/unsubscribe`,
          linkTrackingBaseUrl: base,
        },
      };
      dispatchByWs.set(r.workspace_id, entry);
    }
    const isText = r.medium === 'sms' || r.medium === 'whatsapp';
    if (!isText && !entry.realSes) continue; // email + no real SES → leave row pending
    try {
      // dispatchOutbox never throws on a send failure (it schedules a retry), so one
      // bad recipient can't abort the batch.
      await dispatchOutbox(entry.deps, r.id);
      drained++;
    } catch {
      /* isolate: one failed send must not abort the batch */
    }
  }
  return drained;
}

/**
 * Re-drive every outbox row that is due — the graceful wait for a mail server that
 * was restarting. Runs on a timer beside the other sweeps, in every role, so a
 * transient failure is picked up minutes later without anyone touching anything.
 */
export async function sweepDueOutbox(pool: Pool, deps: LocalApiDeps): Promise<number> {
  return dispatchAutomationOutboxNow(pool, deps);
}

/**
 * Advance every AUTOMATION ENROLLMENT whose time has arrived — the LOCAL equivalent
 * of the production EventBridge automation sweep (`@cdp/service-automation-runner`
 * scheduledSweepHandler → buildSweepQuery → runEnrollment), which the dev server
 * has no scheduler to run. Without this, enrollments are created (the trigger
 * fires) but NEVER advance, so update-profile/wait/send steps never run and
 * journeys never complete. We build a local RunDeps over the pool (the SAME
 * withWorkspaceTx single-tx tick path production uses; a NO-OP SQS sender since
 * local has no queue — we dispatch the outbox synchronously after, like
 * broadcasts) and run each due enrollment, isolating per-row failures. Returns
 * how many enrollments it ticked.
 */
export async function sweepDueAutomationEnrollments(pool: Pool, deps: LocalApiDeps): Promise<number> {
  const runDeps: RunDeps = {
    reader: {
      query: async <T = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
        const r = await pool.query(text, values ? [...values] : undefined);
        return { rows: r.rows as T[] };
      },
    },
    // Local has no SQS — sends are dispatched synchronously below (like broadcasts).
    // A no-op sender keeps the runner happy (it enqueues the outbox id we then drain).
    sqs: { async send() { return { MessageId: `local-automation-${Date.now()}` }; } },
    withTx: (fn) => withWorkspaceTx(pool, fn),
    runInWorkspaceTx: (workspaceId, statements) => automationRunnerTx(pool, workspaceId, statements),
    now: () => new Date(),
    dispatchQueueUrl: process.env.DISPATCH_QUEUE_URL ?? 'local://dispatch',
    webhookClient: fetchWebhookClient(),
    decryptSecret,
    isEncryptedSecret,
  };
  const q = buildSweepQuery(new Date());
  const { rows } = await pool.query<{ id: string }>(q.text, q.values);
  let processed = 0;
  for (const { id } of rows) {
    try {
      await runEnrollment(runDeps, id);
      processed++;
    } catch {
      /* isolate: one bad enrollment must not abort the sweep; next tick retries */
    }
  }
  // Drain any automation send outbox rows this tick produced (no-op without real SES,
  // and for set_attribute/exit-only automations there are none — that's fine).
  try {
    await dispatchAutomationOutboxNow(pool, deps);
  } catch {
    /* isolate: dispatch must not abort the sweep */
  }
  return processed;
}

/** GET /company/ses-config — region + access key id + whether a secret is set (NEVER the secret). */
export const getCompanySesConfig: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ configured: false });
  const { rows } = await pool.query<{ region: string; access_key_id: string }>(
    'SELECT region, access_key_id FROM company_ses_config WHERE company_id = $1',
    [companyId],
  );
  const c = rows[0];
  return ok(c ? { configured: true, region: c.region, access_key_id: c.access_key_id } : { configured: false });
};

/** PUT /company/ses-config — set the company's SES credentials. A blank secret on
 *  update keeps the stored one (so you can change region/key without re-entering it). */
export const putCompanySesConfig: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ error: 'no company for this workspace' }, 400);
  const b = asObject(req.body);
  const region = String(b.region ?? '').trim();
  const accessKeyId = String(b.access_key_id ?? '').trim();
  const secret = typeof b.secret_access_key === 'string' ? b.secret_access_key.trim() : '';
  if (!region || !accessKeyId) return ok({ error: 'region and access key id are required' }, 400);
  const existing = await pool.query<{ secret_access_key: string }>(
    'SELECT secret_access_key FROM company_ses_config WHERE company_id = $1',
    [companyId],
  );
  // A new secret is envelope-encrypted before storage; a blank one keeps the
  // already-encrypted stored value (so you can change region/key alone).
  const effectiveSecret = secret ? encryptSecret(secret) : existing.rows[0]?.secret_access_key;
  if (!effectiveSecret) return ok({ error: 'secret access key is required' }, 400);
  await pool.query(
    `INSERT INTO company_ses_config (company_id, region, access_key_id, secret_access_key, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (company_id)
     DO UPDATE SET region = $2, access_key_id = $3, secret_access_key = $4, updated_at = now()`,
    [companyId, region, accessKeyId, effectiveSecret],
  );
  return ok({ configured: true, region, access_key_id: accessKeyId });
};

/** DELETE /company/ses-config — clear the company's SES credentials. */
export const deleteCompanySesConfig: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ deleted: 0 });
  const { rowCount } = await pool.query('DELETE FROM company_ses_config WHERE company_id = $1', [companyId]);
  return ok({ deleted: rowCount });
};

// --- per-company CONNECTORS (unified provider registry) ------------------------
// A connector powers a messaging channel (email/sms/whatsapp) via a provider. The
// secret is write-only + encrypted. Channel availability (GET /company/channels)
// gates broadcasts + automations. Config is validated per provider.

/** Allowed (channel, provider) pairs + which config keys each carries (non-secret). */
/** Human names for the mutual-exclusion message. */
const EMAIL_PROVIDER_LABELS: Record<string, string> = {
  ses: 'Amazon SES',
  resend: 'Resend',
  smtp: 'the self-hosted mail server',
};

const CONNECTOR_SPECS: Record<string, { channel: string; configKeys: string[]; secretRequired: boolean }> = {
  ses: { channel: 'email', configKeys: ['region', 'access_key_id'], secretRequired: true },
  resend: { channel: 'email', configKeys: ['from'], secretRequired: true },
  // Self-hosted: the SMTP credential is PLATFORM-level (Fly env), not per company —
  // every authorized company shares one mail server — so no per-company secret.
  smtp: { channel: 'email', configKeys: ['from'], secretRequired: false },
  '019': { channel: 'sms', configKeys: ['api_url', 'username', 'source', 'default_country'], secretRequired: true },
  // WhatsApp is NOT a company connector: each workspace connects its own number
  // (`/workspace/whatsapp`), since a number is what inbound messages are routed by.
};

/** GET /company/connectors — every connector for the active company (secrets NEVER returned). */
export const listCompanyConnectors: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ connectors: [], self_hosted_mail_enabled: false });
  const { rows } = await pool.query<{ id: string; channel: string; provider: string; config: Record<string, unknown>; enabled: boolean; has_secret: boolean }>(
    // Dormant WhatsApp connector rows (pre per-workspace config) are not shown.
    "SELECT id, channel, provider, config, enabled, (secret IS NOT NULL AND secret <> '') AS has_secret FROM company_connectors WHERE company_id = $1 AND channel <> 'whatsapp' ORDER BY channel, provider",
    [companyId],
  );
  // The self-hosted mail GRANT rides along so the screen can leave the provider
  // out entirely for a company that may not use it. Offering a tile that answers
  // every click with a 403 is worse than not offering it: it reads as a bug.
  const g = await pool.query<{ ok: boolean }>(
    'SELECT self_hosted_mail_enabled AS ok FROM companies WHERE id = $1',
    [companyId],
  );
  return ok({ connectors: rows, self_hosted_mail_enabled: g.rows[0]?.ok === true });
};

/** PUT /company/connectors — upsert a connector by (channel, provider). Blank secret on
 *  update keeps the stored one. Config is validated + narrowed to the provider's keys. */
export const putCompanyConnector: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ error: 'no company for this workspace' }, 400);
  const b = asObject(req.body);
  const provider = String(b.provider ?? '').trim();
  const spec = CONNECTOR_SPECS[provider];
  if (!spec) return ok({ error: `unknown provider '${provider}'` }, 400);
  const channel = spec.channel;
  const inCfg = asObject(b.config);
  const config: Record<string, unknown> = {};
  for (const k of spec.configKeys) {
    const v = inCfg[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') config[k] = String(v).trim();
  }
  // Minimal required-config check (secret handled below).
  const requiredCfg: Record<string, string[]> = {
    ses: ['region', 'access_key_id'],
    resend: ['from'],
    '019': ['api_url', 'username', 'source'],
  };
  for (const k of requiredCfg[provider] ?? []) {
    if (!config[k]) return ok({ error: `${k} is required for ${provider}` }, 400);
  }
  // Self-hosted sending spends OUR IP reputation, so it is a deliberate
  // platform-admin grant rather than something a company can switch on itself.
  if (provider === 'smtp') {
    const g = await pool.query<{ ok: boolean }>(
      'SELECT self_hosted_mail_enabled AS ok FROM companies WHERE id = $1',
      [companyId],
    );
    if (!g.rows[0]?.ok) {
      return ok(
        {
          error:
            'This company is not authorized to send through the self-hosted mail server. Ask a platform admin to enable it in System admin.',
        },
        403,
      );
    }
  }

  // ONE email provider per company. Connecting a different one SWITCHES: the
  // previous connector is disabled rather than deleted, so its credentials survive
  // and switching back is one click. Two enabled at once would mean the provider
  // that actually sends depends on resolution order rather than on what was
  // chosen — and the domain-verification flow differs per provider, so a company
  // could verify a domain for one while sending through the other.
  const enabledWanted = b.enabled === undefined ? true : Boolean(b.enabled);
  let switchedFrom: string | null = null;
  if (channel === 'email' && enabledWanted) {
    const other = await pool.query<{ provider: string }>(
      `UPDATE company_connectors SET enabled = false, updated_at = now()
        WHERE company_id = $1 AND channel = 'email' AND enabled AND provider <> $2
        RETURNING provider`,
      [companyId, provider],
    );
    switchedFrom = other.rows[0]?.provider ?? null;
  }

  const secret = typeof b.secret === 'string' ? b.secret.trim() : '';
  const existing = await pool.query<{ secret: string | null }>(
    'SELECT secret FROM company_connectors WHERE company_id = $1 AND channel = $2 AND provider = $3',
    [companyId, channel, provider],
  );
  const effectiveSecret = secret ? encryptSecret(secret) : existing.rows[0]?.secret ?? null;
  if (spec.secretRequired && !effectiveSecret) return ok({ error: 'a credential/secret is required' }, 400);
  const enabled = enabledWanted;
  await pool.query(
    `INSERT INTO company_connectors (company_id, channel, provider, config, secret, enabled, updated_at)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6, now())
     ON CONFLICT (company_id, channel, provider)
     DO UPDATE SET config = $4::jsonb, secret = $5, enabled = $6, updated_at = now()`,
    [companyId, channel, provider, JSON.stringify(config), effectiveSecret, enabled],
  );
  return ok({
    configured: true,
    channel,
    provider,
    ...(switchedFrom
      ? { switchedFrom, notice: `Switched from ${EMAIL_PROVIDER_LABELS[switchedFrom] ?? switchedFrom}. Its settings are kept in case you switch back.` }
      : {}),
  });
};

/** DELETE /company/connectors/:id — remove a connector (scoped to the company). */
export const deleteCompanyConnector: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ deleted: 0 });
  const { rowCount } = await pool.query('DELETE FROM company_connectors WHERE id = $1 AND company_id = $2', [req.params.id, companyId]);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ deleted: rowCount });
};

/** GET /company/channels — which messaging channels are enabled (gate for the SPA). */
export const getCompanyChannels: Handler = async (ctx, pool) => {
  return ok({ channels: await channelsForWorkspace(pool, ctx.workspaceId) });
};

// --- per-company IMAGE STORAGE (Cloudflare R2, S3-compatible) -------------------
// Each company brings its own bucket + keys (they pay their own storage). Uploaded
// images go to that bucket; GET /assets/:id streams them back through the app (same
// domain). No config → base64-in-Postgres fallback. Secret write-only + encrypted,
// exactly like company_ses_config.

/** GET /company/r2-config — endpoint + bucket + access key id + whether a secret is
 *  set (NEVER the secret) + `pending_db_assets` = how many images in THIS workspace
 *  are still in the database (what "Migrate existing images" would move; the UI
 *  hides that button when it's 0). */
export const getCompanyR2Config: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  const pending = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM assets WHERE workspace_id = $1 AND storage = 'db' AND data IS NOT NULL",
    [ctx.workspaceId],
  );
  const pending_db_assets = pending.rows[0]?.n ?? 0;
  if (!companyId) return ok({ configured: false, pending_db_assets });
  const { rows } = await pool.query<{ endpoint: string; bucket: string; access_key_id: string; region: string }>(
    'SELECT endpoint, bucket, access_key_id, region FROM company_r2_config WHERE company_id = $1',
    [companyId],
  );
  const c = rows[0];
  return ok(
    c
      ? { configured: true, endpoint: c.endpoint, bucket: c.bucket, access_key_id: c.access_key_id, region: c.region, pending_db_assets }
      : { configured: false, pending_db_assets },
  );
};

/** PUT /company/r2-config — set the company's R2 credentials. A blank secret on
 *  update keeps the stored one (so you can change endpoint/bucket/key alone). */
export const putCompanyR2Config: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ error: 'no company for this workspace' }, 400);
  const b = asObject(req.body);
  const endpoint = String(b.endpoint ?? '').trim();
  const bucket = String(b.bucket ?? '').trim();
  const accessKeyId = String(b.access_key_id ?? '').trim();
  const region = String(b.region ?? 'auto').trim() || 'auto';
  const secret = typeof b.secret_access_key === 'string' ? b.secret_access_key.trim() : '';
  if (!endpoint || !bucket || !accessKeyId) return ok({ error: 'endpoint, bucket and access key id are required' }, 400);
  if (!/^https?:\/\//i.test(endpoint)) return ok({ error: 'endpoint must be an http(s) URL' }, 400);
  const existing = await pool.query<{ secret_access_key: string }>(
    'SELECT secret_access_key FROM company_r2_config WHERE company_id = $1',
    [companyId],
  );
  const effectiveSecret = secret ? encryptSecret(secret) : existing.rows[0]?.secret_access_key;
  if (!effectiveSecret) return ok({ error: 'secret access key is required' }, 400);
  await pool.query(
    `INSERT INTO company_r2_config (company_id, endpoint, bucket, access_key_id, secret_access_key, region, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (company_id)
     DO UPDATE SET endpoint = $2, bucket = $3, access_key_id = $4, secret_access_key = $5, region = $6, updated_at = now()`,
    [companyId, endpoint, bucket, accessKeyId, effectiveSecret, region],
  );
  return ok({ configured: true, endpoint, bucket, access_key_id: accessKeyId, region });
};

/** DELETE /company/r2-config — clear the company's R2 credentials (new uploads fall back to DB). */
export const deleteCompanyR2Config: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ deleted: 0 });
  const { rowCount } = await pool.query('DELETE FROM company_r2_config WHERE company_id = $1', [companyId]);
  return ok({ deleted: rowCount });
};

/**
 * POST /company/r2-config/test — prove the saved credentials actually work.
 *
 * A real ROUND TRIP (write → read back → delete) against the configured bucket,
 * because that is precisely what an image upload does. Nothing short of it is
 * evidence: credentials can be well-formed, the bucket can exist, and the token can
 * still be scoped to a different bucket — which R2 reports the same way it reports
 * a bucket that isn't there. Without this the first proof is a 500 on someone's
 * first upload, since `POST /assets` calls `put` unguarded and a config row that
 * exists disables the base64-in-Postgres fallback.
 *
 * The test object is written under its own prefix with a random name and deleted
 * again, so a run leaves nothing behind and can never collide with a real asset.
 */
export const testCompanyR2Config: Handler = async (ctx, pool, _req, deps) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ ok: false, error: 'no company for this workspace' }, 400);
  const { rows } = await pool.query<{ bucket: string }>(
    'SELECT bucket FROM company_r2_config WHERE company_id = $1',
    [companyId],
  );
  const bucket = rows[0]?.bucket;
  const storage = await r2StorageForWorkspace(pool, ctx.workspaceId, deps.makeR2Storage);
  if (!storage || !bucket) {
    return ok({ ok: false, error: 'No storage is configured for this company yet. Save the credentials first.' }, 400);
  }

  const key = `connection-test/${randomUUID()}`;
  const payload = Buffer.from(`cdp connection test ${new Date().toISOString()}`);
  let step: 'write' | 'read' | 'delete' = 'write';
  try {
    await storage.put(key, payload, 'text/plain');
    step = 'read';
    const back = await storage.get(key);
    if (!back || !back.body.equals(payload)) {
      // The write was accepted and the read came back empty or different. Rare, and
      // worth its own message: it is a bucket problem, not a credentials one.
      await storage.del(key).catch(() => {});
      return ok({
        ok: false,
        step,
        bucket,
        error: `Wrote to “${bucket}” but read back nothing. The bucket may have object versioning or a lifecycle rule interfering.`,
      });
    }
    step = 'delete';
    await storage.del(key);
    return ok({ ok: true, bucket, message: `Connected to “${bucket}” — wrote, read and deleted a test object.` });
  } catch (e) {
    // Never leave the probe object behind when a later step failed.
    if (step !== 'write') await storage.del(key).catch(() => {});
    return ok({ ok: false, step, bucket, error: explainStorageError(e, bucket) });
  }
};

// --- per-company LOGO (CLAUDE.md company-settings) -----------------------------
// A company may set ONE logo (a soft reference to an uploaded asset) that renders
// atop the public unsubscribe + manage-subscription pages. The asset itself is
// uploaded via the existing POST /assets (workspace-scoped, served public-by-uuid)
// — these handlers only point the company at one. The logo is OPTIONAL (NULL → no
// logo, pages render as before). workspace → company from ctx only (inv.2).

/** GET /company/logo — the current logo's public path, or null. */
export const getCompanyLogo: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ logo_url: null });
  const { rows } = await pool.query<{ logo_asset_id: string | null }>(
    'SELECT logo_asset_id FROM companies WHERE id = $1',
    [companyId],
  );
  const id = rows[0]?.logo_asset_id ?? null;
  // Server-relative path; the SPA absolutizes against its API base (like /assets).
  return ok({ logo_url: id ? `/assets/${id}` : null, asset_id: id });
};

/** PUT /company/logo { asset_id } — set the logo. The asset MUST belong to one of
 *  the company's own workspaces (else 400) — a foreign/missing asset is rejected. */
export const putCompanyLogo: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ error: 'no company for this workspace' }, 400);
  const b = asObject(req.body);
  const assetId = String(b.asset_id ?? '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(assetId)) return ok({ error: 'a valid asset_id is required' }, 400);
  // The asset must live in a workspace owned by THIS company (tenant isolation).
  const owns = await pool.query(
    `SELECT 1 FROM assets a JOIN workspaces w ON w.id = a.workspace_id
      WHERE a.id = $1 AND w.company_id = $2 LIMIT 1`,
    [assetId, companyId],
  );
  if (!owns.rowCount) return ok({ error: 'asset not found in this company' }, 400);
  await pool.query('UPDATE companies SET logo_asset_id = $2 WHERE id = $1', [companyId, assetId]);
  return ok({ logo_url: `/assets/${assetId}`, asset_id: assetId });
};

/** DELETE /company/logo — clear the company's logo. */
export const deleteCompanyLogo: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ deleted: 0 });
  const { rowCount } = await pool.query(
    'UPDATE companies SET logo_asset_id = NULL WHERE id = $1 AND logo_asset_id IS NOT NULL',
    [companyId],
  );
  return ok({ deleted: rowCount });
};

// --- per-company text-channel (019 SMS) credentials (§10) ----------------------
// Each company brings its own SMS gateway account. The bearer is write-only over
// the API (never returned) and stored encrypted via @cdp/db secret-crypto — the
// EXACT same posture as company_ses_config. The dispatcher reads this row to build
// a real `Sms019Provider`; with NO row it falls back to the deterministic mock.

/** GET /company/channel-config — provider + api_url + username + source + whether configured (NEVER the bearer). */
export const getCompanyChannelConfig: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ configured: false });
  const { rows } = await pool.query<{
    provider: string;
    api_url: string;
    username: string;
    source: string;
    default_country: string | null;
  }>(
    'SELECT provider, api_url, username, source, default_country FROM company_channel_config WHERE company_id = $1',
    [companyId],
  );
  const c = rows[0];
  return ok(
    c
      ? {
          configured: true,
          provider: c.provider,
          api_url: c.api_url,
          username: c.username,
          source: c.source,
          default_country: c.default_country,
        }
      : { configured: false },
  );
};

/** PUT /company/channel-config — set the company's 019 SMS credentials. A blank
 *  bearer on update keeps the stored one (so you can change url/username/source
 *  without re-entering the secret). The bearer is envelope-encrypted at rest. */
export const putCompanyChannelConfig: Handler = async (ctx, pool, req) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ error: 'no company for this workspace' }, 400);
  const b = asObject(req.body);
  const provider = String(b.provider ?? '019').trim() || '019';
  const apiUrl = String(b.api_url ?? '').trim();
  const username = String(b.username ?? '').trim();
  const source = String(b.source ?? '').trim();
  const bearer = typeof b.secret === 'string' ? b.secret.trim() : '';
  // ISO 3166-1 alpha-2 default country for normalizing national phone numbers
  // (e.g. 'IL'). Empty → cleared (null). Anything not 2 letters is rejected.
  const rawCountry = typeof b.default_country === 'string' ? b.default_country.trim().toUpperCase() : '';
  if (rawCountry && !/^[A-Z]{2}$/.test(rawCountry)) {
    return ok({ error: 'default_country must be a 2-letter ISO country code' }, 400);
  }
  const defaultCountry = rawCountry || null;
  if (!apiUrl || !username || !source) {
    return ok({ error: 'api url, username and source are required' }, 400);
  }
  const existing = await pool.query<{ secret: string }>(
    'SELECT secret FROM company_channel_config WHERE company_id = $1',
    [companyId],
  );
  // A new bearer is envelope-encrypted before storage; a blank one keeps the
  // already-encrypted stored value (so you can change url/username/source alone).
  const effectiveSecret = bearer ? encryptSecret(bearer) : existing.rows[0]?.secret;
  if (!effectiveSecret) return ok({ error: 'a bearer token is required' }, 400);
  await pool.query(
    `INSERT INTO company_channel_config (company_id, provider, api_url, username, source, secret, default_country, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (company_id)
     DO UPDATE SET provider = $2, api_url = $3, username = $4, source = $5, secret = $6, default_country = $7, updated_at = now()`,
    [companyId, provider, apiUrl, username, source, effectiveSecret, defaultCountry],
  );
  return ok({ configured: true, provider, api_url: apiUrl, username, source, default_country: defaultCountry });
};

/** DELETE /company/channel-config — clear the company's text-channel credentials. */
export const deleteCompanyChannelConfig: Handler = async (ctx, pool) => {
  const companyId = await companyIdForWorkspace(pool, ctx.workspaceId);
  if (!companyId) return ok({ deleted: 0 });
  const { rowCount } = await pool.query('DELETE FROM company_channel_config WHERE company_id = $1', [companyId]);
  return ok({ deleted: rowCount });
};

// --- WhatsApp (per WORKSPACE) -------------------------------------------------
// Each workspace connects its own WhatsApp Business number to our platform Meta app.
// The number is the routing key for inbound webhooks, so it belongs to exactly one
// workspace (UNIQUE phone_number_id → 409).

interface WorkspaceWhatsappRow {
  phone_number_id: string;
  waba_id: string | null;
  access_token: string;
  api_version: string | null;
  default_country: string | null;
  display_phone_number: string | null;
  verified_name: string | null;
  enabled: boolean;
  webhook_subscribed_at: Date | null;
}

async function workspaceWhatsappRow(pool: Pool, workspaceId: string): Promise<WorkspaceWhatsappRow | null> {
  const { rows } = await pool.query<WorkspaceWhatsappRow>(
    `SELECT phone_number_id, waba_id, access_token, api_version, default_country,
            display_phone_number, verified_name, enabled, webhook_subscribed_at
       FROM workspace_whatsapp_config WHERE workspace_id = $1`,
    [workspaceId],
  );
  return rows[0] ?? null;
}

const decryptToken = (t: string): string => (isEncryptedSecret(t) ? decryptSecret(t) : t);

/**
 * What "Connect with Facebook" needs from the deployment: our Meta app's id + secret
 * and the id of the Embedded Signup configuration made in the app dashboard. Null
 * unless all three are set, which hides the button and turns the route off.
 */
function embeddedSignupFromEnv(): { appId: string; appSecret: string; configId: string } | null {
  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  const configId = process.env.META_EMBEDDED_SIGNUP_CONFIG_ID?.trim();
  return appId && appSecret && configId ? { appId, appSecret, configId } : null;
}

/** GET /workspace/whatsapp — this workspace's WhatsApp settings (NEVER the token). */
export const getWorkspaceWhatsapp: Handler = async (ctx, pool) => {
  const es = embeddedSignupFromEnv();
  // Public values only (they are in the Facebook window's URL anyway); never the secret.
  const signup = es ? { embedded_signup: { app_id: es.appId, config_id: es.configId, api_version: DEFAULT_META_API_VERSION } } : {};
  const c = await workspaceWhatsappRow(pool, ctx.workspaceId);
  if (!c) return ok({ configured: false, ...signup });
  return ok({
    configured: true,
    phone_number_id: c.phone_number_id,
    waba_id: c.waba_id,
    api_version: c.api_version,
    default_country: c.default_country,
    display_phone_number: c.display_phone_number,
    verified_name: c.verified_name,
    enabled: c.enabled,
    webhook_subscribed_at: c.webhook_subscribed_at,
    has_token: true,
    ...signup,
  });
};

const NUMBER_TAKEN = 'This phone number is already connected to another workspace.';

/** Is this number connected to a DIFFERENT workspace? (It is the inbound routing key.) */
async function whatsappNumberTaken(pool: Pool, workspaceId: string, phoneNumberId: string): Promise<boolean> {
  const { rows } = await pool.query(
    'SELECT 1 FROM workspace_whatsapp_config WHERE phone_number_id = $1 AND workspace_id <> $2',
    [phoneNumberId, workspaceId],
  );
  return rows.length > 0;
}

interface WhatsappConnection {
  readonly phoneNumberId: string;
  readonly wabaId: string;
  /** Plaintext, for the checks against Meta. */
  readonly accessToken: string;
  /** What to store: a fresh envelope, or the existing one when the token is unchanged. */
  readonly storedToken: string;
  readonly apiVersion: string | null;
  readonly defaultCountry: string | null;
  /** Embedded Signup only: also register the number for the Cloud API when Meta says it isn't. */
  readonly register?: boolean;
}

/**
 * The one way a WhatsApp number gets connected, shared by the manual form and
 * "Connect with Facebook": prove the setup against Meta (number lookup, webhook
 * subscription, and registration when asked), THEN write. Any refusal is a 400
 * carrying Meta's reason with nothing written.
 */
async function connectWorkspaceWhatsapp(
  pool: Pool,
  workspaceId: string,
  c: WhatsappConnection,
  graphHttp: LocalApiDeps['graphHttp'],
): Promise<HandlerResponse | null> {
  const account = { phoneNumberId: c.phoneNumberId, wabaId: c.wabaId, accessToken: c.accessToken, apiVersion: c.apiVersion };
  let info;
  let pin: string | null = null;
  try {
    info = await fetchWhatsAppPhoneNumber(account, graphHttp);
    await subscribeAppToWaba(account, graphHttp);
    if (c.register && (await whatsAppNumberNeedsRegistration(account, graphHttp))) {
      pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await registerWhatsAppNumber(account, pin, graphHttp);
    }
  } catch (e) {
    return ok({ error: (e as Error).message }, 400);
  }

  try {
    // The PIN is only ever SET here: a save that registers nothing keeps the stored one.
    await pool.query(
      `INSERT INTO workspace_whatsapp_config
         (workspace_id, phone_number_id, waba_id, access_token, api_version, default_country,
          display_phone_number, verified_name, two_step_pin, enabled, webhook_subscribed_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now(),now())
       ON CONFLICT (workspace_id) DO UPDATE SET
         phone_number_id = $2, waba_id = $3, access_token = $4, api_version = $5, default_country = $6,
         display_phone_number = $7, verified_name = $8,
         two_step_pin = COALESCE($9, workspace_whatsapp_config.two_step_pin),
         enabled = true, webhook_subscribed_at = now(), updated_at = now()`,
      [
        workspaceId,
        c.phoneNumberId,
        c.wabaId,
        c.storedToken,
        c.apiVersion,
        c.defaultCountry,
        info.displayPhoneNumber,
        info.verifiedName,
        pin ? encryptSecret(pin) : null,
      ],
    );
  } catch (e) {
    // Lost a race for the same number with another workspace.
    if ((e as { code?: string }).code === '23505') return ok({ error: NUMBER_TAKEN }, 409);
    throw e;
  }
  return null;
}

/**
 * PUT /workspace/whatsapp — connect (or update) this workspace's WhatsApp number.
 * Before anything is written it proves the setup against Meta: the phone-number
 * lookup checks the token + id, and the WABA subscription routes that account's
 * webhooks to our app (without it no reply or delivery status would ever arrive).
 * Either failing is a 400 carrying Meta's own reason. A blank access_token keeps
 * the stored one.
 */
export const putWorkspaceWhatsapp: Handler = async (ctx, pool, req, deps) => {
  const b = asObject(req.body);
  const trimmed = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const phoneNumberId = trimmed(b.phone_number_id);
  const wabaId = trimmed(b.waba_id);
  const apiVersion = trimmed(b.api_version) || null;
  const token = trimmed(b.access_token);
  const rawCountry = trimmed(b.default_country).toUpperCase();
  if (!phoneNumberId) return ok({ error: 'A phone number ID is required.' }, 400);
  if (!wabaId) return ok({ error: 'A WhatsApp Business Account ID is required.' }, 400);
  if (rawCountry && !/^[A-Z]{2}$/.test(rawCountry)) {
    return ok({ error: 'Default country must be a 2-letter ISO country code.' }, 400);
  }
  const existing = await workspaceWhatsappRow(pool, ctx.workspaceId);
  const plainToken = token || (existing ? decryptToken(existing.access_token) : '');
  if (!plainToken) return ok({ error: 'An access token is required.' }, 400);
  if (await whatsappNumberTaken(pool, ctx.workspaceId, phoneNumberId)) return ok({ error: NUMBER_TAKEN }, 409);

  const failed = await connectWorkspaceWhatsapp(
    pool,
    ctx.workspaceId,
    {
      phoneNumberId,
      wabaId,
      accessToken: plainToken,
      storedToken: token ? encryptSecret(token) : existing!.access_token,
      apiVersion,
      defaultCountry: rawCountry || null,
    },
    deps.graphHttp,
  );
  return failed ?? getWorkspaceWhatsapp(ctx, pool, req, deps);
};

/**
 * POST /workspace/whatsapp/embedded-signup — "Connect with Facebook". The customer
 * chose their business and number in Meta's own window; the browser sends the
 * one-time `code` plus the ids Meta reported. The code is traded for a token HERE
 * (it needs our app secret), and the ids are only trusted as far as that token can
 * reach them: the same number lookup + subscription as a manual save run with it, so
 * naming someone else's number fails at Meta. A number new to the Cloud API is also
 * registered, under a random two-step PIN we keep (encrypted) so it is not lost.
 */
export const postWorkspaceWhatsappEmbeddedSignup: Handler = async (ctx, pool, req, deps) => {
  const es = embeddedSignupFromEnv();
  if (!es) return ok({ error: 'Connect with Facebook is not set up on this deployment.' }, 400);
  const b = asObject(req.body);
  const trimmed = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const code = trimmed(b.code);
  const phoneNumberId = trimmed(b.phone_number_id);
  const wabaId = trimmed(b.waba_id);
  if (!code || !phoneNumberId || !wabaId) {
    return ok({ error: 'Facebook did not return a phone number. Please try connecting again.' }, 400);
  }
  // Checked before the code is spent: a code works once.
  if (await whatsappNumberTaken(pool, ctx.workspaceId, phoneNumberId)) return ok({ error: NUMBER_TAKEN }, 409);

  let token: string;
  try {
    token = await exchangeEmbeddedSignupCode({ appId: es.appId, appSecret: es.appSecret, code }, deps.graphHttp);
  } catch (e) {
    return ok({ error: (e as Error).message }, 400);
  }
  const existing = await workspaceWhatsappRow(pool, ctx.workspaceId);
  const failed = await connectWorkspaceWhatsapp(
    pool,
    ctx.workspaceId,
    {
      phoneNumberId,
      wabaId,
      accessToken: token,
      storedToken: encryptSecret(token),
      apiVersion: existing?.api_version ?? null,
      defaultCountry: existing?.default_country ?? null,
      register: true,
    },
    deps.graphHttp,
  );
  return failed ?? getWorkspaceWhatsapp(ctx, pool, req, deps);
};

/**
 * DELETE /workspace/whatsapp — disconnect this workspace's number. The WABA's app
 * subscription is deliberately LEFT in place: one WABA can hold several numbers,
 * possibly connected to other workspaces, and unsubscribing would cut them off.
 */
export const deleteWorkspaceWhatsapp: Handler = async (ctx, pool) => {
  const { rowCount } = await pool.query('DELETE FROM workspace_whatsapp_config WHERE workspace_id = $1', [ctx.workspaceId]);
  return ok({ deleted: rowCount });
};

/**
 * Resolve the Meta Graph TEMPLATES config for the active workspace: the WABA id + the
 * DECRYPTED access token (decrypted at call time only) + api version. Null when the
 * workspace hasn't connected WhatsApp OR has no WABA id (templates are WABA-level).
 */
async function whatsappTemplatesConfig(pool: Pool, workspaceId: string): Promise<WhatsAppTemplatesConfig | null> {
  const c = await workspaceWhatsappRow(pool, workspaceId);
  if (!c || !c.enabled || !c.waba_id) return null;
  return { wabaId: c.waba_id, accessToken: decryptToken(c.access_token), apiVersion: c.api_version };
}

/**
 * GET /whatsapp/templates — the company's Meta message templates (all approval statuses),
 * fetched LIVE from the Graph API. `configured:false` (empty list) when no WABA id is set,
 * so the Asset-management tab can prompt to add credentials. A Graph error surfaces as 502.
 */
export const listWhatsappTemplates: Handler = async (ctx, pool, _req, deps) => {
  const cfg = await whatsappTemplatesConfig(pool, ctx.workspaceId);
  if (!cfg) return ok({ configured: false, templates: [] });
  try {
    const templates = await listWhatsAppTemplates(cfg, deps.graphHttp);
    return ok({ configured: true, templates });
  } catch (e) {
    return ok({ error: (e as Error).message }, 502);
  }
};

/**
 * POST /whatsapp/templates — CREATE + submit a template to Meta for approval (BODY-only v1).
 * Body: { name, language, category, body, examples[] }. The name must be lowercase letters/
 * digits/underscores (Meta requirement). Returns the new id + status ('PENDING').
 */
export const createWhatsappTemplate: Handler = async (ctx, pool, req, deps) => {
  const cfg = await whatsappTemplatesConfig(pool, ctx.workspaceId);
  if (!cfg) return ok({ error: 'Connect WhatsApp under Workspace settings → WhatsApp first.' }, 400);
  const b = asObject(req.body);
  const name = String(b.name ?? '').trim().toLowerCase();
  const language = String(b.language ?? '').trim();
  const category = String(b.category ?? '').trim().toUpperCase();
  const body = String(b.body ?? '').trim();
  const examples = Array.isArray(b.examples) ? b.examples.filter((x): x is string => typeof x === 'string') : [];
  if (!/^[a-z0-9_]+$/.test(name)) return ok({ error: 'Template name must be lowercase letters, digits, and underscores only.' }, 400);
  if (!language) return ok({ error: 'A language is required.' }, 400);
  if (!['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) return ok({ error: 'Category must be MARKETING, UTILITY or AUTHENTICATION.' }, 400);
  if (!body) return ok({ error: 'A message body is required.' }, 400);
  try {
    const created = await createWhatsAppTemplate(cfg, { name, language, category, body, examples }, deps.graphHttp);
    return ok({ template: created }, 201);
  } catch (e) {
    return ok({ error: (e as Error).message }, 502);
  }
};

/** DELETE /whatsapp/templates/:name — remove a template (all its language versions) from Meta. */
export const deleteWhatsappTemplate: Handler = async (ctx, pool, req, deps) => {
  const cfg = await whatsappTemplatesConfig(pool, ctx.workspaceId);
  if (!cfg) return ok({ error: 'WhatsApp is not configured.' }, 400);
  const name = String(req.params.name ?? '').trim();
  if (!name) return ok({ error: 'not found' }, 404);
  try {
    await deleteWhatsAppTemplate(cfg, name, deps.graphHttp);
    return ok({ deleted: 1 });
  } catch (e) {
    return ok({ error: (e as Error).message }, 502);
  }
};

// --- sending domains (the LIST; a workspace may have several, §10) -------------
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/** GET /sending-domains — the workspace's sending domains + verification state. */
export const listSendingDomains: Handler = async (ctx, pool) => {
  const q = scopedQuery(ctx.workspaceId, 'SELECT id, domain, verified, verified_at FROM sending_domains');
  const { rows } = await pool.query(`${q.text} ORDER BY domain`, q.values);
  return ok({ domains: rows });
};

/** POST /sending-domains — add a domain to the list, UNVERIFIED. */
export const createSendingDomain: Handler = async (ctx, pool, req) => {
  const domain = String(asObject(req.body).domain ?? '').trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) return ok({ error: 'a valid domain is required (e.g. mail.acme.com)' }, 400);
  try {
    const { rows } = await pool.query(
      `INSERT INTO sending_domains (workspace_id, domain) VALUES ($1, $2)
       RETURNING id, domain, verified, verified_at`,
      [ctx.workspaceId, domain],
    );
    return ok({ domain: rows[0] }, 201);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return ok({ error: 'that domain is already in the list' }, 409);
    throw e;
  }
};

interface SendingDomainRow {
  id: string;
  domain: string;
  verified: boolean;
  verified_at: string | null;
  ses_identity: string | null;
  dkim_tokens: string[];
  signing_hosted_zone: string | null;
  /** The Google Postmaster site-verification value to publish at the apex. */
  gpt_verification_token: string | null;
  gpt_verified_at: string | null;
  /** This domain's OWN signing key, when it has one; NULL = the shared key. */
  dkim_public_key: string | null;
}

type DnsRecordStatus = 'found' | 'missing' | 'mismatch';
interface DnsRecordOut {
  role: string;
  type: string;
  name: string;
  value: string;
  required: boolean; // required for SES verification (DKIM) vs recommended (SPF/DMARC)
  note?: string;
  status?: DnsRecordStatus; // whether the checker can currently see this record in DNS
}

const stripDot = (s: string): string => s.replace(/\.$/, '').toLowerCase();

// Resolve against PUBLIC DNS (Cloudflare/Google), not the machine's system
// resolver. The system/ISP resolver can lag or negatively-cache a freshly
// published record that's already globally visible — which is why a tool like
// dnschecker.org (which queries public resolvers) finds a record we'd otherwise
// miss. Override with CDP_DNS_SERVERS (comma-separated) if those are blocked.
const DNS_SERVERS = (process.env.CDP_DNS_SERVERS ?? '1.1.1.1,8.8.8.8,1.0.0.1')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
let _resolver: InstanceType<typeof dns.Resolver> | null = null;
function dnsResolver(): InstanceType<typeof dns.Resolver> {
  if (!_resolver) {
    _resolver = new dns.Resolver({ timeout: 4000, tries: 2 });
    if (DNS_SERVERS.length) _resolver.setServers(DNS_SERVERS);
  }
  return _resolver;
}

/** Resolve ONE record in real (public) DNS and report whether the checker sees it. */
async function lookupRecordStatus(rec: DnsRecordOut): Promise<DnsRecordStatus> {
  const resolver = dnsResolver();
  try {
    if (rec.type === 'CNAME') {
      const cnames = await resolver.resolveCname(rec.name);
      if (cnames.some((c) => stripDot(c) === stripDot(rec.value))) return 'found';
      return cnames.length ? 'mismatch' : 'missing';
    }
    if (rec.type === 'TXT') {
      const txts = (await resolver.resolveTxt(rec.name)).map((parts) => parts.join('').trim());
      if (rec.role === 'spf') {
        const spf = txts.find((t) => t.toLowerCase().startsWith('v=spf1'));
        if (!spf) return 'missing';
        return spf.toLowerCase().includes('amazonses.com') ? 'found' : 'mismatch';
      }
      if (rec.role === 'dmarc') {
        return txts.some((t) => t.toLowerCase().startsWith('v=dmarc1')) ? 'found' : 'missing';
      }
      if (rec.role === 'gpt') {
        // The apex carries several TXT records (SPF, other verifications), so this
        // asks whether ours is AMONG them rather than whether it is the only one.
        return txts.includes(rec.value) ? 'found' : txts.length ? 'missing' : 'missing';
      }
      if (rec.role === 'dkim') {
        // A 2048-bit key is published as several strings a resolver rejoins, and
        // panels reflow the whitespace, so compare on the KEY rather than on the
        // exact string we handed out.
        const want = rec.value.replace(/\s+/g, '');
        return txts.some((t) => t.replace(/\s+/g, '') === want) ? 'found' : txts.length ? 'mismatch' : 'missing';
      }
      return txts.includes(rec.value) ? 'found' : txts.length ? 'mismatch' : 'missing';
    }
  } catch {
    return 'missing'; // NXDOMAIN / no record / lookup error
  }
  return 'missing';
}

/**
 * Annotate each record with its live DNS status. With a real company SES config
 * we do real DNS lookups; in simulated mode (no SES creds) we report 'found' to
 * stay consistent with the simulated verification.
 */
async function withDnsStatus(
  records: DnsRecordOut[],
  configured: boolean,
  verified: boolean,
): Promise<DnsRecordOut[]> {
  if (!configured) return records.map((r) => ({ ...r, status: 'found' as DnsRecordStatus }));
  return Promise.all(
    records.map(async (r) => {
      // SES is the source of truth for the required DKIM records: once it has
      // CONFIRMED the domain, those records ARE correct — don't let our own
      // resolver (which can lag/cache/diverge from what SES sees) contradict the
      // "verified" status with a scary mismatch. SPF/DMARC keep their real lookup.
      if (verified && r.required) return { ...r, status: 'found' as DnsRecordStatus };
      return { ...r, status: await lookupRecordStatus(r) };
    }),
  );
}

/**
 * The DNS records to publish for a sending domain:
 *  - 3 DKIM CNAMEs (Amazon SES Easy-DKIM) — REQUIRED; SES verifies the domain on
 *    these, and DKIM alignment alone makes DMARC pass.
 *  - SPF (TXT) — recommended; authorizes SES and helps deliverability. Must be
 *    MERGED with any existing SPF (only one SPF record is allowed per name).
 *  - DMARC (TXT) — recommended; sets a policy + enables reporting.
 */
/**
 * The DKIM CNAME target host. PREFERS the `SigningHostedZone` reported by SES
 * (region-specific, authoritative — exactly what the SES console shows), so this
 * works in ANY region a company chooses without us hardcoding a rule. Fallbacks
 * (only when SES didn't report it / local mock): a region-qualified host, then
 * the legacy default.
 */
export function dkimCnameHost(signingHostedZone: string | null, region: string | null): string {
  return signingHostedZone ?? (region ? `dkim.${region}.amazonses.com` : 'dkim.amazonses.com');
}

function dnsRecordsFor(
  domain: string,
  tokens: readonly string[],
  signingHostedZone: string | null,
  region: string | null,
): DnsRecordOut[] {
  const dkimHost = dkimCnameHost(signingHostedZone, region);
  return [
    ...tokens.map((t, i) => ({
      role: `dkim${i + 1}`,
      type: 'CNAME',
      name: `${t}._domainkey.${domain}`,
      value: `${t}.${dkimHost}`,
      required: true,
    })),
    {
      role: 'spf',
      type: 'TXT',
      name: domain,
      value: 'v=spf1 include:amazonses.com ~all',
      required: false,
      note: 'If the domain already has an SPF record, merge this into it — keep only one SPF (TXT) record.',
    },
    {
      role: 'dmarc',
      type: 'TXT',
      name: `_dmarc.${domain}`,
      value: 'v=DMARC1; p=none;',
      required: false,
      note: 'Start with p=none (monitor); tighten to quarantine/reject once you’re confident.',
    },
  ];
}

/**
 * Ensure the domain has an SES identity + DKIM tokens, provisioning ONCE and
 * persisting them. Creating the SES identity returns the tokens; if it already
 * exists, read them back. Re-uses the stored tokens on subsequent calls.
 */
async function ensureSesIdentity(
  ses: SesEmailClient,
  pool: Pool,
  workspaceId: string,
  row: SendingDomainRow,
): Promise<{ identity: string; tokens: string[]; signingHostedZone: string | null }> {
  // Already provisioned: reuse the stored tokens. Backfill the signing hosted
  // zone for rows provisioned before we started capturing it from SES.
  if (row.dkim_tokens.length > 0) {
    const identity = row.ses_identity ?? row.domain;
    if (row.signing_hosted_zone) {
      return { identity, tokens: row.dkim_tokens, signingHostedZone: row.signing_hosted_zone };
    }
    let signingHostedZone: string | null = null;
    try {
      signingHostedZone = (await ses.getIdentityVerificationAttributes(identity)).signingHostedZone ?? null;
    } catch {
      /* SES unreachable — leave null; dnsRecordsFor falls back */
    }
    if (signingHostedZone) {
      const u = scopedQuery(workspaceId, 'UPDATE sending_domains SET signing_hosted_zone = $1 WHERE id = $2', [
        signingHostedZone,
        row.id,
      ]);
      await pool.query(u.text, u.values);
    }
    return { identity, tokens: row.dkim_tokens, signingHostedZone };
  }
  let identity = row.domain;
  let tokens: string[] = [];
  // The CNAME target host comes FROM SES (DkimAttributes.SigningHostedZone) — it's
  // region-specific, so we never hardcode it (this system is multi-region).
  let signingHostedZone: string | null = null;
  try {
    const r = await ses.createDomainIdentity(row.domain);
    identity = r.identity;
    tokens = [...r.dkimTokens];
    signingHostedZone = r.signingHostedZone ?? null;
  } catch {
    // Identity already exists (or transient) — read the tokens back.
    const a = await ses.getIdentityVerificationAttributes(row.domain);
    tokens = [...a.dkimTokens];
    signingHostedZone = a.signingHostedZone ?? null;
  }
  // The create response may omit the hosted zone — read it explicitly if so.
  if (tokens.length > 0 && !signingHostedZone) {
    try {
      signingHostedZone = (await ses.getIdentityVerificationAttributes(identity)).signingHostedZone ?? null;
    } catch {
      /* fall back */
    }
  }
  const upd = scopedQuery(
    workspaceId,
    'UPDATE sending_domains SET ses_identity = $1, dkim_tokens = $2, signing_hosted_zone = $3 WHERE id = $4',
    [identity, tokens, signingHostedZone, row.id],
  );
  await pool.query(upd.text, upd.values);
  return { identity, tokens, signingHostedZone };
}

async function loadSendingDomain(
  pool: Pool,
  workspaceId: string,
  id: string,
): Promise<SendingDomainRow | undefined> {
  const q = scopedQuery(
    workspaceId,
    `SELECT id, domain, verified, verified_at, ses_identity, dkim_tokens, signing_hosted_zone,
            gpt_verification_token, gpt_verified_at, dkim_public_key
       FROM sending_domains WHERE id = $1`,
    [id],
  );
  const { rows } = await pool.query<SendingDomainRow>(q.text, q.values);
  return rows[0];
}

/** GET /sending-domains/:id — one domain + the SES DKIM CNAME records to publish. */
export const getSendingDomain: Handler = async (ctx, pool, req, deps) => {
  const row = await loadSendingDomain(pool, ctx.workspaceId, req.params.id!);
  if (!row) return ok({ error: 'not found' }, 404);
  const { ses_identity, dkim_tokens, ...domainOut } = row;
  void ses_identity;
  void dkim_tokens;

  const provider = await emailProviderForWorkspace(pool, ctx.workspaceId);
  if (provider === 'smtp') {
    const { records, error } = await selfHostedDomainSetup(row.domain, row.verified, row.dkim_public_key);
    const gpt = await postmasterRecordFor(pool, ctx.workspaceId, row);
    return ok({
      domain: domainOut,
      records: [...records, ...(await withDnsStatus(gpt, gpt.length > 0, false))],
      provider,
      ...(error ? { setupError: error } : {}),
    });
  }
  if (provider === 'resend') {
    // Resend verifies the domain in its own dashboard and we send with its trusted
    // From, so there is nothing to publish here and nothing for us to check.
    return ok({
      domain: domainOut,
      records: [],
      provider,
      setupError:
        'Your company sends through Resend, which verifies domains in the Resend dashboard. Verify it there, then set your default From under Workspace settings — no records are needed here.',
    });
  }

  const { ses, mode, region } = await sesForWorkspace(pool, ctx.workspaceId, deps);
  // Nothing to send with → don't simulate; surface why and show no records. WHICH
  // reason depends on whether a provider was ever chosen: a company that picked SES
  // is missing credentials, while a company that picked NOTHING was being told to go
  // and add Amazon credentials for a provider it never chose. (`mode === 'mock'`
  // still falls through, which is how dev and the test tier verify deterministically.)
  if (mode === 'none') {
    return ok({
      domain: domainOut,
      records: [],
      provider,
      sesConfigured: false,
      ...(provider === null ? { setupError: 'This company has not connected an email provider yet. Choose one under Company settings → Connectors — that decides what this domain needs, since each provider verifies differently.' } : { sesError: SES_NOT_CONFIGURED }),
    });
  }
  try {
    const { tokens, signingHostedZone } = await ensureSesIdentity(ses, pool, ctx.workspaceId, row);
    const gpt = await postmasterRecordFor(pool, ctx.workspaceId, row);
    const records = await withDnsStatus(
      [...dnsRecordsFor(row.domain, tokens, signingHostedZone, region), ...gpt],
      mode === 'real', // real → live DNS lookups; mock → marked found
      row.verified,
    );
    return ok({ domain: domainOut, records, sesConfigured: mode === 'real' });
  } catch (e) {
    // SES unreachable (e.g. bad company credentials) — return without records.
    return ok({
      domain: domainOut,
      records: [],
      sesConfigured: mode === 'real',
      sesError: e instanceof Error ? e.message : 'SES unavailable',
    });
  }
};

/**
 * POST /sending-domains/:id/check — ask the company's Amazon SES whether the
 * domain's Easy-DKIM is verified. The domain verifies ONLY when SES reports
 * DkimStatus = SUCCESS; there is no manual flip. Once verified it stays verified.
 * With no company SES configured, the local mock is used (dev/tests). Scoped.
 */
export const checkSendingDomain: Handler = async (ctx, pool, req, deps) => {
  const row = await loadSendingDomain(pool, ctx.workspaceId, req.params.id!);
  if (!row) return ok({ error: 'not found' }, 404);

  // Gmail reputation, alongside the SES check. Entirely best-effort and entirely
  // separate: it never affects `verified`, because a domain sends perfectly well
  // without reputation monitoring. Null client = Postmaster not configured, which
  // is a normal state rather than an error.
  const postmaster = await syncPostmasterForDomain(pool, ctx.workspaceId, req.params.id!, row.domain);
  // A self-hosted company has no SES at all, so it verifies against the DKIM key
  // the domain published for OUR mail server instead of asking SES.
  const provider = await emailProviderForWorkspace(pool, ctx.workspaceId);
  if (provider === 'smtp') {
    // The expected key is the mail server's OWN public key, from configuration —
    // NOT the domain's `dkim_tokens`, which only ever hold SES tokens and are empty
    // for a self-hosted company. Comparing against an empty string made any TXT
    // record at all count as a match, so a domain could verify without publishing
    // our key and then send mail nothing could validate.
    const expectedPublicKey = row.dkim_public_key?.trim() || selfHostedDkimPublicKey();
    const { records, error } = await selfHostedDomainSetup(row.domain, row.verified, row.dkim_public_key);
    if (!expectedPublicKey) {
      return ok({ verified: row.verified, selfHosted: true, provider, records, postmaster, error });
    }
    const v = await verifySelfHostedDomain(nodeDnsResolver(), {
      customerDomain: row.domain,
      selector: selfHostedDkimSelector(),
      expectedPublicKey,
    });
    if (v.verified && !row.verified) {
      const upd = scopedQuery(
        ctx.workspaceId,
        'UPDATE sending_domains SET verified = true, verified_at = now() WHERE id = $1',
        [req.params.id!],
      );
      await pool.query(upd.text, upd.values);
    }
    return ok({
      verified: v.verified || row.verified,
      selfHosted: true,
      provider,
      checks: v.checks,
      postmaster,
      records,
    });
  }
  if (provider === 'resend') {
    return ok({ verified: row.verified, provider, records: [], postmaster });
  }


  const { ses, mode, region } = await sesForWorkspace(pool, ctx.workspaceId, deps);
  // As in the GET: don't simulate, and name the reason that actually applies.
  if (mode === 'none') {
    return ok({
      verified: row.verified,
      provider,
      sesConfigured: false,
      postmaster,
      error: provider === null ? 'This company has not connected an email provider yet. Choose one under Company settings → Connectors — that decides what this domain needs, since each provider verifies differently.' : SES_NOT_CONFIGURED,
    });
  }
  try {
    const { identity, tokens, signingHostedZone } = await ensureSesIdentity(ses, pool, ctx.workspaceId, row);
    const attrs = await ses.getIdentityVerificationAttributes(identity);
    const verified = attrs.dkimStatus === 'SUCCESS';
    if (verified && !row.verified) {
      const upd = scopedQuery(
        ctx.workspaceId,
        'UPDATE sending_domains SET verified = true, verified_at = now() WHERE id = $1',
        [req.params.id!],
      );
      await pool.query(upd.text, upd.values);
    }
    return ok({
      verified: verified || row.verified,
      dkimStatus: attrs.dkimStatus,
      postmaster,
      records: await withDnsStatus(
        dnsRecordsFor(row.domain, tokens, attrs.signingHostedZone ?? signingHostedZone, region),
        mode === 'real',
        verified || row.verified,
      ),
      sesConfigured: mode === 'real',
    });
  } catch (e) {
    return ok({
      verified: row.verified,
      sesConfigured: mode === 'real',
      postmaster,
      error: e instanceof Error ? e.message : 'SES check failed',
    });
  }
};

/**
 * Register the domain with Google Postmaster and record whether its verification
 * TXT is published. Returns what the setup screen should show.
 *
 * Never throws: reputation visibility is optional, so a Google outage must not be
 * able to break domain setup. `gpt_verified_at` is the flag the readiness warning
 * reads, and it is only ever set from Google's own answer.
 */
async function syncPostmasterForDomain(
  pool: Pool,
  workspaceId: string,
  domainId: string,
  domain: string,
): Promise<{ configured: boolean; token: string | null; verified: boolean; error: string | null }> {
  const client = postmasterFromEnv();
  if (!client) return { configured: false, token: null, verified: false, error: null };
  try {
    const sync = await syncDomainWithPostmaster(client, domain);
    const upd = scopedQuery(
      workspaceId,
      `UPDATE sending_domains
          SET gpt_verification_token = COALESCE($2, gpt_verification_token),
              gpt_verified_at = CASE WHEN $3::boolean THEN COALESCE(gpt_verified_at, now()) ELSE NULL END
        WHERE id = $1`,
      [domainId, sync.token, sync.verified],
    );
    await pool.query(upd.text, upd.values);
    return { configured: true, token: sync.token, verified: sync.verified, error: sync.error };
  } catch (e) {
    return { configured: true, token: null, verified: false, error: e instanceof Error ? e.message : 'postmaster sync failed' };
  }
}

/** DELETE /sending-domains/:id — remove a domain; blocked if it still has senders. */
export const deleteSendingDomain: Handler = async (ctx, pool, req) => {
  const sel = scopedQuery(ctx.workspaceId, 'SELECT domain FROM sending_domains WHERE id = $1', [req.params.id!]);
  const { rows } = await pool.query<{ domain: string }>(sel.text, sel.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  const cnt = scopedQuery(
    ctx.workspaceId,
    'SELECT count(*)::int AS n FROM domain_senders WHERE domain = $1',
    [rows[0].domain],
  );
  const { rows: cntRows } = await pool.query<{ n: number }>(cnt.text, cnt.values);
  if ((cntRows[0]?.n ?? 0) > 0) {
    return ok({ error: 'remove this domain’s senders before deleting it' }, 409);
  }
  const del = scopedQuery(ctx.workspaceId, 'DELETE FROM sending_domains WHERE id = $1', [req.params.id!]);
  const { rowCount } = await pool.query(del.text, del.values);
  return ok({ deleted: rowCount });
};

// --- domain senders (named "From" identities per sending domain, §10) ----------
// Each row is a display name + a full address; the address's domain is captured
// so the UI can group senders by domain. The address must parse as an email.
const SENDER_EMAIL_RE = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/;

/** GET /domain-senders — the workspace's named senders (grouped client-side by domain). */
export const listDomainSenders: Handler = async (ctx, pool) => {
  const q = scopedQuery(ctx.workspaceId, 'SELECT id, domain, name, email, created_at FROM domain_senders');
  const { rows } = await pool.query(`${q.text} ORDER BY domain, lower(name)`, q.values);
  return ok({ senders: rows });
};

/** POST /domain-senders — add {name, email}; the domain is derived from the address. */
export const createDomainSender: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const name = String(b.name ?? '').trim();
  const email = String(b.email ?? '').trim().toLowerCase();
  if (!name) return ok({ error: 'sender name is required' }, 400);
  const m = SENDER_EMAIL_RE.exec(email);
  if (!m) return ok({ error: 'a valid email address is required' }, 400);
  const domain = m[1]!;
  // Gate: the address's domain must be a VERIFIED sending domain (§10) — you can
  // queue an unverified domain in the list, but not send as it yet.
  const v = scopedQuery(
    ctx.workspaceId,
    'SELECT verified FROM sending_domains WHERE domain = $1',
    [domain],
  );
  const { rows: vRows } = await pool.query<{ verified: boolean }>(v.text, v.values);
  if (vRows.length === 0) {
    return ok({ error: `add the domain ${domain} to your sending domains first` }, 400);
  }
  if (!vRows[0]!.verified) {
    return ok({ error: `the domain ${domain} is not verified yet` }, 400);
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO domain_senders (workspace_id, domain, name, email) VALUES ($1, $2, $3, $4)
       RETURNING id, domain, name, email, created_at`,
      [ctx.workspaceId, domain, name, email],
    );
    return ok({ sender: rows[0] }, 201);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      return ok({ error: 'that email is already a sender' }, 409);
    }
    throw e;
  }
};

/**
 * PATCH /domain-senders/:id — change a sender's name and/or address. Every email that
 * uses it picks up the change (they reference its id). The address must stay on the
 * sender's own domain, which is the one verified for it. Scoped; a foreign id 404s.
 */
export const updateDomainSender: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const sel = scopedQuery(ctx.workspaceId, 'SELECT domain, name, email FROM domain_senders WHERE id = $1', [id]);
  const { rows: cur } = await pool.query<{ domain: string; name: string; email: string }>(sel.text, sel.values);
  if (!cur[0]) return ok({ error: 'not found' }, 404);
  const name = b.name === undefined ? cur[0].name : String(b.name ?? '').trim();
  const email = b.email === undefined ? cur[0].email : String(b.email ?? '').trim().toLowerCase();
  if (!name) return ok({ error: 'sender name is required' }, 400);
  const m = SENDER_EMAIL_RE.exec(email);
  if (!m) return ok({ error: 'a valid email address is required' }, 400);
  if (m[1] !== cur[0].domain) return ok({ error: `the address must stay on ${cur[0].domain}` }, 400);
  try {
    const { rows } = await pool.query(
      `UPDATE domain_senders SET name = $2, email = $3 WHERE workspace_id = $1 AND id = $4
       RETURNING id, domain, name, email, created_at`,
      [ctx.workspaceId, name, email, id],
    );
    if (!rows[0]) return ok({ error: 'not found' }, 404);
    return ok({ sender: rows[0] });
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      return ok({ error: 'that email is already a sender' }, 409);
    }
    throw e;
  }
};

/** DELETE /domain-senders/:id — remove a sender. Scoped. */
export const deleteDomainSender: Handler = async (ctx, pool, req) => {
  const q = scopedQuery(ctx.workspaceId, 'DELETE FROM domain_senders WHERE id = $1', [req.params.id!]);
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ deleted: rowCount });
};

// ---------------------------------------------------------------------------
// segments + audiences (manage_content)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// topics (subscription management) — workspace-scoped CRUD (manage_content)
// ---------------------------------------------------------------------------

/** GET /topics?include_archived= — the workspace's topics (active only by default). */
export const listTopics: Handler = async (ctx, pool, req) => {
  const includeArchived = req.query.include_archived === 'true' || req.query.include_archived === '1';
  const q = scopedQuery(
    ctx.workspaceId,
    includeArchived
      ? 'SELECT id, name, description, archived, created_at FROM topics'
      : 'SELECT id, name, description, archived, created_at FROM topics WHERE archived = false',
  );
  const { rows } = await pool.query(`${q.text} ORDER BY created_at DESC`, q.values);
  return ok({ topics: rows });
};

/** POST /topics — create a topic. name required; scoped to the active workspace. */
export const createTopic: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const name = String(b.name ?? '').trim();
  if (!name) return ok({ error: 'name required' }, 400);
  const description = b.description != null ? String(b.description) : null;
  const { rows } = await pool.query(
    `INSERT INTO topics (workspace_id, name, description)
     VALUES ($1, $2, $3) RETURNING id, name, description, archived, created_at`,
    [ctx.workspaceId, name, description],
  );
  return ok({ topic: rows[0] }, 201);
};

/** PATCH /topics/:id — rename / re-describe / archive. Scoped; a foreign id 404s. */
export const updateTopic: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const name = b.name !== undefined ? String(b.name).trim() : null;
  if (b.name !== undefined && !name) return ok({ error: 'name required' }, 400);
  const archived = b.archived !== undefined ? Boolean(b.archived) : null;
  const description = b.description !== undefined ? (b.description != null ? String(b.description) : null) : undefined;
  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE topics SET
       name = COALESCE($1, name),
       description = CASE WHEN $2::boolean THEN $3 ELSE description END,
       archived = COALESCE($4, archived)
     WHERE id = $5`,
    [name, description !== undefined, description ?? null, archived, id],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  const sel = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, description, archived, created_at FROM topics WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query(sel.text, sel.values);
  return ok({ topic: rows[0] });
};

/**
 * GET /profiles/:id/subscriptions — every subscription dimension for one profile:
 *   - globalUnsubscribed: the `attributes.unsubscribed` boolean (the master kill
 *     switch — when true, every send is suppressed regardless of topic/channel)
 *   - topics: every active workspace topic + this profile's opt-in state
 *     (default-on: an absent `topic_subscriptions` row = subscribed)
 *   - channels: each medium group (email, sms_whatsapp) + opt-in state
 *     (default-on: an absent `channel_optouts` row = subscribed)
 * 404 when the profile isn't in this workspace.
 */
export const listProfileSubscriptions: Handler = async (ctx, pool, req) => {
  const profileId = req.params.id!;
  const profRow = await pool.query<{ attributes: Record<string, unknown> | null }>(
    'SELECT attributes FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, profileId],
  );
  if (profRow.rowCount === 0) return ok({ error: 'profile not found' }, 404);
  const globalUnsubscribed = Boolean(profRow.rows[0]?.attributes?.['unsubscribed']);

  const { rows: topicRows } = await pool.query<{
    id: string; name: string; description: string | null; subscribed: boolean | null;
  }>(
    `SELECT t.id, t.name, t.description, ts.subscribed
       FROM topics t
       LEFT JOIN topic_subscriptions ts
         ON ts.workspace_id = t.workspace_id AND ts.topic_id = t.id AND ts.profile_id = $2
       WHERE t.workspace_id = $1 AND coalesce(t.archived, false) = false
       ORDER BY t.name`,
    [ctx.workspaceId, profileId],
  );
  const topics = topicRows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    subscribed: r.subscribed === null ? true : r.subscribed,
  }));

  // Each medium group is default-subscribed; a `channel_optouts` row = opted out.
  const { rows: channelRows } = await pool.query<{ medium_group: string }>(
    `SELECT medium_group FROM channel_optouts WHERE workspace_id = $1 AND profile_id = $2`,
    [ctx.workspaceId, profileId],
  );
  const optedOut = new Set(channelRows.map((r) => r.medium_group));
  const channels = [
    { group: 'email', label: 'Email', subscribed: !optedOut.has('email') },
    { group: 'sms_whatsapp', label: 'SMS & WhatsApp', subscribed: !optedOut.has('sms_whatsapp') },
  ];

  return ok({ globalUnsubscribed, topics, channels });
};

/**
 * PUT /profiles/:id/topic-subscriptions/:topicId  body: { subscribed: boolean }
 * Admin override of one topic's opt-out state for one profile (mirrors the
 * preference-center's per-recipient upsert). 404 if either id isn't in this
 * workspace.
 */
export const setProfileTopicSubscription: Handler = async (ctx, pool, req) => {
  const profileId = req.params.id!;
  const topicId = req.params.topicId!;
  const b = asObject(req.body);
  if (typeof b.subscribed !== 'boolean') return ok({ error: 'subscribed must be a boolean' }, 400);
  if (!(await topicBelongsToWorkspace(pool, ctx.workspaceId, topicId))) {
    return ok({ error: 'topic not found in this workspace' }, 404);
  }
  const { rowCount } = await pool.query(
    `INSERT INTO topic_subscriptions (workspace_id, profile_id, topic_id, subscribed, updated_at)
       SELECT $1, p.id, $3, $4, now()
       FROM profiles p WHERE p.workspace_id = $1 AND p.id = $2
       ON CONFLICT (workspace_id, profile_id, topic_id)
       DO UPDATE SET subscribed = EXCLUDED.subscribed, updated_at = now()`,
    [ctx.workspaceId, profileId, topicId, b.subscribed],
  );
  if (!rowCount) return ok({ error: 'profile not found' }, 404);
  return ok({ updated: rowCount });
};

/**
 * PUT /profiles/:id/channel-subscriptions/:group  body: { subscribed: boolean }
 * Admin override of one medium-group opt-out for one profile. `subscribed=true`
 * deletes any existing channel_optouts row (back to default-on); `false` inserts
 * the opt-out row (idempotent). Mirrors the public preference-center write path.
 */
export const setProfileChannelSubscription: Handler = async (ctx, pool, req) => {
  const profileId = req.params.id!;
  const group = req.params.group!;
  if (group !== 'email' && group !== 'sms_whatsapp') {
    return ok({ error: 'invalid medium group' }, 400);
  }
  const b = asObject(req.body);
  if (typeof b.subscribed !== 'boolean') return ok({ error: 'subscribed must be a boolean' }, 400);
  // Verify the profile is in this workspace BEFORE writing (404 fast).
  const owner = await pool.query<{ exists: boolean }>(
    'SELECT 1 AS exists FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, profileId],
  );
  if (owner.rowCount === 0) return ok({ error: 'profile not found' }, 404);
  if (b.subscribed) {
    await pool.query(
      `DELETE FROM channel_optouts WHERE workspace_id = $1 AND profile_id = $2 AND medium_group = $3`,
      [ctx.workspaceId, profileId, group],
    );
  } else {
    await pool.query(
      `INSERT INTO channel_optouts (workspace_id, profile_id, medium_group, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (workspace_id, profile_id, medium_group) DO UPDATE SET updated_at = now()`,
      [ctx.workspaceId, profileId, group],
    );
  }
  return ok({ updated: 1 });
};

/**
 * PUT /profiles/:id/subscriptions — set the FULL subscription state atomically and
 * enforce the cross-field invariants (the admin Subscriptions tab uses this so the
 * rules can't be violated):
 *   - a topic needs a channel: if any topic is ON but both channels are off, BOTH
 *     channels are enabled (rule A);
 *   - everything off (both channels off AND no topic on) is a GLOBAL unsubscribe —
 *     sets the suppression + attributes.unsubscribed; otherwise both are cleared
 *     (the profile is reachable again).
 * Body: { channels: { email: bool, sms_whatsapp: bool }, topics: [{ id, subscribed }] }.
 * Workspace-scoped (a cross-workspace profile 404s); one tx.
 */
export const setProfileSubscriptions: Handler = async (ctx, pool, req) => {
  const profileId = req.params.id!;
  const b = asObject(req.body);
  const chIn = asObject(b.channels);
  const topicsIn = Array.isArray(b.topics) ? (b.topics as unknown[]) : [];

  const prof = await pool.query<{ email: string }>(
    'SELECT email FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, profileId],
  );
  if (prof.rowCount === 0) return ok({ error: 'profile not found' }, 404);
  const email = prof.rows[0]!.email;

  // This endpoint takes the FULL desired state and applies it faithfully. SUBSCRIBED
  // requires BOTH a channel AND a topic — otherwise nothing can ever be delivered, so
  // it's a global unsubscribe. Emptying EITHER dimension (both channels off, OR all
  // topics off) unsubscribes, and the unsubscribed state is uniformly everything-off.
  //
  // NOTE: the "topic on with no channel → enable both channels" affordance is a CLIENT
  // transition applied at a single toggle (where the user's intent is known). The
  // server must NOT re-enable channels here: {both channels off, topics on} is
  // ambiguous (it could equally mean "the user just turned off the last channel"), and
  // re-enabling would bounce the channels back on — so we treat no-channel as
  // undeliverable → unsubscribe, consistent with the client.
  const anyTopicOn = topicsIn.some((t) => asObject(t).subscribed === true);
  let emailOn = chIn.email === true;
  let smsOn = chIn.sms_whatsapp === true;
  const unsubscribed = (!emailOn && !smsOn) || !anyTopicOn;
  if (unsubscribed) {
    emailOn = false;
    smsOn = false;
  }

  const statements: { text: string; values: unknown[] }[] = [];
  for (const [group, on] of [['email', emailOn], ['sms_whatsapp', smsOn]] as const) {
    statements.push(
      on
        ? {
            text: 'DELETE FROM channel_optouts WHERE workspace_id = $1 AND profile_id = $2 AND medium_group = $3',
            values: [ctx.workspaceId, profileId, group],
          }
        : {
            text: `INSERT INTO channel_optouts (workspace_id, profile_id, medium_group, updated_at)
                   VALUES ($1, $2, $3, now())
                   ON CONFLICT (workspace_id, profile_id, medium_group) DO UPDATE SET updated_at = now()`,
            values: [ctx.workspaceId, profileId, group],
          },
    );
  }
  for (const t of topicsIn) {
    const to = asObject(t);
    const tid = typeof to.id === 'string' ? to.id : '';
    if (!tid) continue;
    // A globally-unsubscribed profile has every topic off; otherwise honor the input.
    const sub = !unsubscribed && to.subscribed === true;
    statements.push({
      text: `INSERT INTO topic_subscriptions (workspace_id, profile_id, topic_id, subscribed, updated_at)
             SELECT $1, $2, $3, $4, now()
             WHERE EXISTS (SELECT 1 FROM topics WHERE id = $3 AND workspace_id = $1)
             ON CONFLICT (workspace_id, profile_id, topic_id)
             DO UPDATE SET subscribed = EXCLUDED.subscribed, updated_at = now()`,
      values: [ctx.workspaceId, profileId, tid, sub],
    });
  }
  if (unsubscribed) {
    statements.push(
      {
        text: `INSERT INTO suppressions (workspace_id, email, reason, source)
               VALUES ($1, $2, 'unsubscribe', 'admin') ON CONFLICT (workspace_id, email) DO NOTHING`,
        values: [ctx.workspaceId, email],
      },
      {
        text: `UPDATE profiles SET attributes = attributes || '{"unsubscribed": true}'::jsonb, updated_at = now()
               WHERE workspace_id = $1 AND id = $2`,
        values: [ctx.workspaceId, profileId],
      },
    );
  } else {
    statements.push(
      {
        // Lift ONLY the unsubscribe suppression — never a bounce/complaint.
        text: `DELETE FROM suppressions WHERE workspace_id = $1 AND email = $2 AND reason = 'unsubscribe'`,
        values: [ctx.workspaceId, email],
      },
      {
        text: `UPDATE profiles SET attributes = attributes || '{"unsubscribed": false}'::jsonb, updated_at = now()
               WHERE workspace_id = $1 AND id = $2`,
        values: [ctx.workspaceId, profileId],
      },
    );
  }
  await automationRunnerTx(pool, ctx.workspaceId, statements);
  return ok({ unsubscribed });
};

/**
 * PUT /profiles/:id/global-subscription  body: { unsubscribed: boolean }
 * The single GLOBAL (un)subscribe operation, used by the Attributes-tab toggle so it
 * stays consistent with the Subscriptions tab. `true` opts the profile out of EVERY
 * channel + EVERY active topic and writes the suppression + flag; `false` RESUMES it
 * to the default-on state (deletes the channel/topic opt-out rows + lifts only the
 * unsubscribe-reason suppression + clears the flag). Workspace-scoped; one tx.
 */
export const setProfileGlobalSubscription: Handler = async (ctx, pool, req) => {
  const profileId = req.params.id!;
  const b = asObject(req.body);
  if (typeof b.unsubscribed !== 'boolean') return ok({ error: 'unsubscribed must be a boolean' }, 400);
  const prof = await pool.query<{ email: string }>(
    'SELECT email FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, profileId],
  );
  if (prof.rowCount === 0) return ok({ error: 'profile not found' }, 404);
  const email = prof.rows[0]!.email;

  const statements: { text: string; values: unknown[] }[] = [];
  if (b.unsubscribed) {
    for (const group of ['email', 'sms_whatsapp'] as const) {
      statements.push({
        text: `INSERT INTO channel_optouts (workspace_id, profile_id, medium_group, updated_at)
               VALUES ($1, $2, $3, now())
               ON CONFLICT (workspace_id, profile_id, medium_group) DO UPDATE SET updated_at = now()`,
        values: [ctx.workspaceId, profileId, group],
      });
    }
    statements.push(
      {
        // Opt out of EVERY active topic (so the Subscriptions tab reads uniformly off).
        text: `INSERT INTO topic_subscriptions (workspace_id, profile_id, topic_id, subscribed, updated_at)
               SELECT $1, $2, t.id, false, now() FROM topics t
               WHERE t.workspace_id = $1 AND coalesce(t.archived, false) = false
               ON CONFLICT (workspace_id, profile_id, topic_id) DO UPDATE SET subscribed = false, updated_at = now()`,
        values: [ctx.workspaceId, profileId],
      },
      {
        text: `INSERT INTO suppressions (workspace_id, email, reason, source)
               VALUES ($1, $2, 'unsubscribe', 'admin') ON CONFLICT (workspace_id, email) DO NOTHING`,
        values: [ctx.workspaceId, email],
      },
      {
        text: `UPDATE profiles SET attributes = attributes || '{"unsubscribed": true}'::jsonb, updated_at = now()
               WHERE workspace_id = $1 AND id = $2`,
        values: [ctx.workspaceId, profileId],
      },
    );
  } else {
    // RESUME to default-on: drop every opt-out row + lift only the unsubscribe
    // suppression (never a bounce) + clear the flag.
    statements.push(
      { text: 'DELETE FROM channel_optouts WHERE workspace_id = $1 AND profile_id = $2', values: [ctx.workspaceId, profileId] },
      { text: 'DELETE FROM topic_subscriptions WHERE workspace_id = $1 AND profile_id = $2', values: [ctx.workspaceId, profileId] },
      { text: `DELETE FROM suppressions WHERE workspace_id = $1 AND email = $2 AND reason = 'unsubscribe'`, values: [ctx.workspaceId, email] },
      {
        text: `UPDATE profiles SET attributes = attributes || '{"unsubscribed": false}'::jsonb, updated_at = now()
               WHERE workspace_id = $1 AND id = $2`,
        values: [ctx.workspaceId, profileId],
      },
    );
  }
  await automationRunnerTx(pool, ctx.workspaceId, statements);
  return ok({ unsubscribed: b.unsubscribed });
};

/** DELETE /topics/:id — hard-delete a topic (its subscription rows cascade). Scoped. */
export const deleteTopic: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  // Defensively null out any broadcast reference so the FK doesn't block (an
  // attached topic just becomes untopiced — sends to everyone not opted out).
  // Automations no longer carry a top-level topic_id; per-send-node
  // topic_id references live inside `definition` jsonb and are caller-resolved.
  await pool.query('UPDATE broadcasts SET topic_id = NULL WHERE workspace_id = $1 AND topic_id = $2', [ctx.workspaceId, id]);
  const q = scopedQuery(ctx.workspaceId, 'DELETE FROM topics WHERE id = $1', [id]);
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ deleted: rowCount });
};

/**
 * PUT /text-templates/:id/transactional-key — make a text template sendable from
 * the transactional API, or take it back off.
 *
 * The email sibling of this lives on /templates/:id/transactional-key and shares
 * the same key namespace, so 'otp' can only ever mean one message.
 *
 * Body: `{ transactional_key, medium }`; a null/blank key clears both.
 */
export const setTextTemplateTransactionalKey: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const raw = b.transactional_key;
  const clearing = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '');

  let key: string | null = null;
  let medium: string | null = null;
  if (!clearing) {
    key = normalizeTransactionalKey(raw);
    const bad = validateTransactionalKey(key);
    if (bad) return ok({ error: bad }, 400);
    // Unlike a broadcast body, a transactional text has nothing downstream to pick
    // its channel, so it must commit to one.
    if (b.medium !== 'sms' && b.medium !== 'whatsapp') {
      return ok({ error: "medium must be 'sms' or 'whatsapp'" }, 400);
    }
    medium = b.medium;
    const clash = await findTransactionalKeyOwner(pool, ctx.workspaceId, key, id);
    if (clash) return ok({ error: `The key '${key}' is already used by “${clash}”.` }, 409);
  }

  const q = scopedQuery(
    ctx.workspaceId,
    'UPDATE text_templates SET transactional_key = $1, transactional_medium = $2, updated_at = now() WHERE id = $3',
    [key, medium, id],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ transactional_key: key, medium });
};

// ---------------------------------------------------------------------------
// text templates (a reusable plain-text SMS/WhatsApp body library) — workspace-
// scoped CRUD (manage_content). A text template is medium-AGNOSTIC: the same body
// works for SMS or WhatsApp. Picking one COPIES its body into a send's existing
// text_body (broadcasts.text_body / a automation send node) — copy-on-select, no
// live reference. A cross-workspace id 404s (inv.1/2).
// ---------------------------------------------------------------------------

/** GET /text-templates — the workspace's text templates (newest first). */
export const listTextTemplates: Handler = async (ctx, pool) => {
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, body, transactional_key, transactional_medium, created_at, updated_at FROM text_templates',
  );
  const { rows } = await pool.query(`${q.text} ORDER BY updated_at DESC`, q.values);
  return ok({ templates: rows });
};

/** GET /text-templates/:id — one text template. Scoped; a foreign id 404s. */
export const getTextTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, body, transactional_key, transactional_medium, created_at, updated_at FROM text_templates WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query(q.text, q.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  return ok({ template: rows[0] });
};

/** POST /text-templates — create. name + body required; scoped to the active workspace. */
export const createTextTemplate: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const name = String(b.name ?? '').trim();
  if (!name) return ok({ error: 'name required' }, 400);
  const body = String(b.body ?? '').trim();
  if (!body) return ok({ error: 'body required' }, 400);
  const { rows } = await pool.query(
    `INSERT INTO text_templates (workspace_id, name, body)
     VALUES ($1, $2, $3) RETURNING id, name, body, created_at, updated_at`,
    [ctx.workspaceId, name, body],
  );
  return ok({ template: rows[0] }, 201);
};

/** PUT /text-templates/:id — rename / edit body (partial). Scoped; a foreign id 404s. */
export const updateTextTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const name = b.name !== undefined ? String(b.name).trim() : null;
  if (b.name !== undefined && !name) return ok({ error: 'name required' }, 400);
  const body = b.body !== undefined ? String(b.body).trim() : null;
  if (b.body !== undefined && !body) return ok({ error: 'body required' }, 400);
  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE text_templates SET
       name = COALESCE($1, name),
       body = COALESCE($2, body),
       updated_at = now()
     WHERE id = $3`,
    [name, body, id],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  const sel = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, body, transactional_key, transactional_medium, created_at, updated_at FROM text_templates WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query(sel.text, sel.values);
  return ok({ template: rows[0] });
};

/** DELETE /text-templates/:id — hard-delete. Scoped; a foreign id 404s. (Sends keep their copied body.) */
export const deleteTextTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(ctx.workspaceId, 'DELETE FROM text_templates WHERE id = $1', [id]);
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ deleted: rowCount });
};

/** Max length of a segment/automation `description` (free text, optional). */
export const MAX_DESCRIPTION_LENGTH = 2000;

/**
 * Parse an optional `description` from a request body. `undefined` = not supplied
 * (leave the column as-is); `null` = clear it; a string is trimmed, and blank
 * clears it. Over MAX_DESCRIPTION_LENGTH (or a non-string) is an error string.
 */
export function parseDescription(raw: unknown): { value: string | null | undefined } | { error: string } {
  if (raw === undefined) return { value: undefined };
  if (raw === null) return { value: null };
  if (typeof raw !== 'string') return { error: 'description must be a string' };
  const v = raw.trim();
  if (v.length > MAX_DESCRIPTION_LENGTH) {
    return { error: `description must be at most ${MAX_DESCRIPTION_LENGTH} characters` };
  }
  return { value: v === '' ? null : v };
}

export const listSegments: Handler = async (ctx, pool, req) => {
  // Paging is OPT-IN (the Segments LIST screen passes ?limit&page&q). When `limit` is
  // absent the WHOLE list is returned — the segment dropdowns (broadcast audience,
  // profile filter, automation IF) depend on getting every segment. Search is server-side.
  const p = parsePageParams(req.query);
  const params: unknown[] = [ctx.workspaceId];
  let where = 'workspace_id = $1';
  if (p.q) {
    params.push(`%${p.q}%`);
    where += ` AND name ILIKE $${params.length}`;
  }
  const pc = pageClause(p, params.length + 1);
  const { rows } = await pool.query(
    `SELECT id, name, description, kind, status, definition FROM segments WHERE ${where} ORDER BY name${pc.text}`,
    [...params, ...pc.values],
  );
  // Total = a count when paged (so the UI can render "1–50 of N"); else just the row count.
  let total = rows.length;
  if (p.limit !== null) {
    const c = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM segments WHERE ${where}`, params);
    total = c.rows[0]?.n ?? 0;
  }
  return ok({ segments: rows, ...pageMeta(p, total) });
};

/** GET /segments/:id — one segment (with its definition) for the editor. Scoped. */
export const getSegment: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, description, kind, status, definition FROM segments WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query(q.text, q.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  return ok({ segment: rows[0] });
};

export const createSegment: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const name = String(b.name ?? '');
  const kind = String(b.kind ?? 'dynamic_realtime');
  const definition = (b.definition ?? null) as AstNode | null;
  if (!name) return ok({ error: 'name required' }, 400);
  const desc = parseDescription(b.description);
  if ('error' in desc) return ok({ error: desc.error }, 400);
  if (definition !== null) validateAst(definition); // reject garbage AST early
  // A dynamic segment with NO rules is an inactive DRAFT (never evaluated, so it
  // never accidentally matches everyone). Manual lists are always active.
  const status = kind === 'dynamic_realtime' && definition === null ? 'draft' : 'active';
  const { rows } = await pool.query<{ id: string; name: string; description: string | null; kind: string; status: string }>(
    `INSERT INTO segments (workspace_id, name, kind, status, definition, description)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id, name, description, kind, status`,
    [ctx.workspaceId, name, kind, status, definition === null ? null : JSON.stringify(definition), desc.value ?? null],
  );
  // Dynamic membership is NOT materialized on save (it doesn't scale and a
  // time-windowed rule drifts with the clock). Reads resolve the rule LIVE
  // (profile tab, members preview, broadcast at send time); the materialized cache
  // for automation enter/exit is maintained by the async sweep (later phase).
  return ok({ segment: rows[0] }, 201);
};

export const updateSegment: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const id = req.params.id!;
  const name = b.name !== undefined ? String(b.name) : null;
  const definition = b.definition !== undefined ? (b.definition as AstNode | null) : undefined;
  if (definition !== undefined && definition !== null) validateAst(definition);
  const desc = parseDescription(b.description);
  if ('error' in desc) return ok({ error: desc.error }, 400);
  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE segments SET
       name = COALESCE($1, name),
       description = CASE WHEN $5::boolean THEN $6 ELSE description END,
       definition = CASE WHEN $3::boolean THEN $2::jsonb ELSE definition END,
       -- When the rules are (re)set: empty → inactive draft, non-empty → active.
       -- A rename-only update ($3 false) leaves status untouched.
       status = CASE WHEN $3::boolean THEN (CASE WHEN $2 IS NULL THEN 'draft' ELSE 'active' END) ELSE status END,
       updated_at = now()
     WHERE id = $4`,
    [
      name,
      definition === undefined || definition === null ? null : JSON.stringify(definition),
      definition !== undefined,
      id,
      desc.value !== undefined,
      desc.value ?? null,
    ],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  return ok({ updated: rowCount ?? 0 });
};

/**
 * POST /segments/preview — LIVE size preview for a dynamic rule AST (§12). Reuses
 * the §8 compiler (workspace_id structurally $1) so the preview count is scoped
 * to the active workspace and can NEVER match another workspace's profiles.
 */
const PREVIEW_PAGE_SIZE = 50;
export const previewSegment: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const ast = (b.definition ?? null) as AstNode | null;
  const offset = Number.isFinite(Number(b.offset)) ? Math.max(0, Math.floor(Number(b.offset))) : 0;
  const where = compileWhere(ctx.workspaceId, ast);
  const countRes = await pool.query<{ size: number }>(
    `SELECT count(*)::int AS size
       FROM profiles p
       LEFT JOIN profile_features pf ON pf.profile_id = p.id
      WHERE ${where.text}`,
    where.values,
  );
  const size = countRes.rows[0]?.size ?? 0;
  // The page of matching profiles (id, email), 50 per page at the given offset.
  const pageRes = await pool.query<{ id: string; email: string | null }>(
    `SELECT p.id, p.email
       FROM profiles p
       LEFT JOIN profile_features pf ON pf.profile_id = p.id
      WHERE ${where.text}
      ORDER BY p.email
      LIMIT ${PREVIEW_PAGE_SIZE} OFFSET $${where.values.length + 1}`,
    [...where.values, offset],
  );
  return ok({ size, offset, page_size: PREVIEW_PAGE_SIZE, members: pageRes.rows });
};

/** GET /segments/:id/members?offset= — a segment's CURRENT members (50/page). Scoped. */
export const getSegmentMembers: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  if (!(await ownsResource(pool, ctx.workspaceId, 'segments', id))) return ok({ error: 'not found' }, 404);
  const offset = Number.isFinite(Number(req.query.offset)) ? Math.max(0, Math.floor(Number(req.query.offset))) : 0;
  const countRes = await pool.query<{ size: number }>(
    'SELECT count(*)::int AS size FROM segment_memberships WHERE workspace_id = $1 AND segment_id = $2',
    [ctx.workspaceId, id],
  );
  const pageRes = await pool.query<{ id: string; email: string | null }>(
    `SELECT p.id, p.email
       FROM segment_memberships sm
       JOIN profiles p ON p.id = sm.profile_id
      WHERE sm.workspace_id = $1 AND sm.segment_id = $2
      ORDER BY p.email
      LIMIT ${PREVIEW_PAGE_SIZE} OFFSET $3`,
    [ctx.workspaceId, id, offset],
  );
  return ok({ size: countRes.rows[0]?.size ?? 0, offset, page_size: PREVIEW_PAGE_SIZE, members: pageRes.rows });
};

export const addSegmentMembers: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const id = req.params.id!;
  const profileIds = Array.isArray(b.profile_ids) ? (b.profile_ids as string[]) : [];
  if (profileIds.length === 0) return ok({ added: 0 });
  // The manual-members builder binds segment_id structurally but does NOT verify
  // the segment row belongs to ctx.workspaceId — confirm ownership first so a
  // cross-workspace segment id (from another tenant) can't be mutated.
  if (!(await ownsResource(pool, ctx.workspaceId, 'segments', id)))
    return ok({ error: 'not found' }, 404);
  const stmt = addManualMembers(ctx.workspaceId, id, profileIds);
  await pool.query(stmt.text, stmt.values);
  return ok({ added: profileIds.length });
};

export const removeSegmentMembers: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const id = req.params.id!;
  const profileIds = Array.isArray(b.profile_ids) ? (b.profile_ids as string[]) : [];
  if (profileIds.length === 0) return ok({ removed: 0 });
  if (!(await ownsResource(pool, ctx.workspaceId, 'segments', id)))
    return ok({ error: 'not found' }, 404);
  const stmt = removeManualMembers(ctx.workspaceId, id, profileIds);
  const { rowCount } = await pool.query(stmt.text, stmt.values);
  return ok({ removed: rowCount ?? 0 });
};

/** POST /segments/:id/import-csv — hand-pick by CSV: resolve emails → profile ids → manual members. */
export const importCsvMembers: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const id = req.params.id!;
  const emails = Array.isArray(b.emails) ? (b.emails as string[]) : [];
  if (emails.length === 0) return ok({ added: 0, matched: 0 });
  if (!(await ownsResource(pool, ctx.workspaceId, 'segments', id)))
    return ok({ error: 'not found' }, 404);
  // Resolve emails to profile ids WITHIN the active workspace (scoped).
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT id FROM profiles WHERE email = ANY($1::citext[])',
    [emails],
  );
  const { rows } = await pool.query<{ id: string }>(q.text, q.values);
  const profileIds = rows.map((r) => r.id);
  if (profileIds.length > 0) {
    const stmt = addManualMembers(ctx.workspaceId, id, profileIds);
    await pool.query(stmt.text, stmt.values);
  }
  return ok({ added: profileIds.length, matched: profileIds.length });
};

// ---------------------------------------------------------------------------
// templates (manage_content)
// ---------------------------------------------------------------------------

/**
 * GET /templates — the LIBRARY templates only. kind='copy' rows (per-broadcast/
 * automation clones) are working copies, not library entries — they never list.
 */
export const listTemplates: Handler = async (ctx, pool) => {
  const q = scopedQuery(
    ctx.workspaceId,
    "SELECT id, name, transactional_key, updated_at FROM email_templates WHERE kind = 'library'",
  );
  const { rows } = await pool.query(`${q.text} ORDER BY updated_at DESC`, q.values);
  return ok({ templates: rows });
};

export const createTemplate: Handler = async (ctx, pool, req, deps) => {
  const b = asObject(req.body);
  const name = String(b.name ?? 'Untitled');
  // Linked components (a shared footer…) are refreshed to their CURRENT content
  // and the MJML re-derived here, so a stale editor can't save an old footer.
  const fresh = await withFreshComponents(pool, ctx.workspaceId, b.design);
  if (fresh) b.design = fresh.design;
  const mjml = fresh ? fresh.mjml : String(b.mjml ?? '');
  // Compile MJML→HTML server-side (reuse @cdp/email compileMjml via deps). The
  // designer's editable source (design JSON) is stored alongside the derived MJML.
  const compiled = deps.compileMjml(mjml);
  // kind: 'library' (default — shows in the Templates list) or 'copy' (a working
  // copy created from a broadcast/automation design flow; never listed).
  const kind = b.kind === 'copy' ? 'copy' : 'library';
  // Envelope (lives on the email instance): subject + optional named sender; the
  // To token defaults to {{customer.email}} when not supplied.
  const sender = await validateSenderId(ctx.workspaceId, pool, b.sender_id);
  if ('error' in sender) return ok({ error: sender.error }, 400);
  const { rows } = await pool.query(
    `INSERT INTO email_templates (workspace_id, name, mjml, compiled_html, design, kind, subject, sender_id, to_address, from_selected)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, COALESCE($9, '{{customer.email}}'), $10) RETURNING id, name, updated_at`,
    [
      ctx.workspaceId,
      name,
      mjml,
      compiled,
      b.design === undefined ? null : JSON.stringify(b.design),
      kind,
      b.subject !== undefined && b.subject !== null ? String(b.subject) : null,
      sender.senderId,
      b.to_address !== undefined && b.to_address !== null ? String(b.to_address) : null,
      b.from_selected === true,
    ],
  );
  await appendTemplateHistory(pool, ctx.workspaceId, rows[0].id, parseHistoryAppend(b.history_append));
  return ok({ template: rows[0] }, 201);
};

/** GET /templates/:id — one template (MJML + design) for the editor. Scoped. */
export const getTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, mjml, design, kind, source_template_id, subject, sender_id, to_address, from_selected, transactional_key, updated_at FROM email_templates WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query(q.text, q.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  return ok({ template: rows[0] });
};

/** PUT /templates/:id — update name/MJML/design (recompiles HTML server-side). Scoped. */
export const updateTemplate: Handler = async (ctx, pool, req, deps) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const name = b.name !== undefined ? String(b.name) : null;
  // Linked components are refreshed + the MJML re-derived (see createTemplate).
  const fresh = await withFreshComponents(pool, ctx.workspaceId, b.design);
  if (fresh) b.design = fresh.design;
  const mjml = fresh ? fresh.mjml : b.mjml !== undefined ? String(b.mjml) : null;
  const compiled = mjml !== null ? deps.compileMjml(mjml) : null;
  // Envelope fields use present-flags (like design) so the editor can set/clear
  // them — including unsetting the named sender back to the no-reply fallback.
  const sender = await validateSenderId(ctx.workspaceId, pool, b.sender_id);
  if ('error' in sender) return ok({ error: sender.error }, 400);
  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE email_templates SET
       name = COALESCE($1, name),
       mjml = COALESCE($2, mjml),
       compiled_html = COALESCE($3, compiled_html),
       design = CASE WHEN $4::boolean THEN $5::jsonb ELSE design END,
       subject = CASE WHEN $7::boolean THEN $8 ELSE subject END,
       sender_id = CASE WHEN $9::boolean THEN $10 ELSE sender_id END,
       to_address = CASE WHEN $11::boolean THEN COALESCE($12, '{{customer.email}}') ELSE to_address END,
       from_selected = CASE WHEN $13::boolean THEN $14 ELSE from_selected END,
       updated_at = now()
     WHERE id = $6`,
    [
      name,
      mjml,
      compiled,
      b.design !== undefined,
      b.design === undefined || b.design === null ? null : JSON.stringify(b.design),
      id,
      b.subject !== undefined,
      b.subject !== undefined && b.subject !== null ? String(b.subject) : null,
      b.sender_id !== undefined,
      sender.senderId,
      b.to_address !== undefined,
      b.to_address !== undefined && b.to_address !== null ? String(b.to_address) : null,
      b.from_selected !== undefined,
      b.from_selected === true,
    ],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  await appendTemplateHistory(pool, ctx.workspaceId, id, parseHistoryAppend(b.history_append));
  return ok({ updated: rowCount });
};

/**
 * Who already holds this transactional key in the workspace, if anyone.
 *
 * The key namespace spans BOTH email and text templates: the integrator writes
 * "template": "otp" without saying which medium it is, so two messages cannot
 * share a key. A unique index can't span two tables, so the check lives here —
 * and naming the offender turns a dead end into a next step.
 */
async function findTransactionalKeyOwner(
  pool: Pool,
  workspaceId: string,
  key: string,
  exceptId: string,
): Promise<string | null> {
  // Two scoped queries rather than one UNION: scopedQuery injects its workspace
  // predicate at the FIRST WHERE it finds, so a UNION would leave the second
  // branch unscoped — exactly the tenant leak the helper exists to prevent.
  for (const table of ['email_templates', 'text_templates'] as const) {
    const q = scopedQuery(
      workspaceId,
      `SELECT name FROM ${table} WHERE transactional_key = $1 AND id <> $2`,
      [key, exceptId],
    );
    const { rows } = await pool.query<{ name: string }>(q.text, q.values);
    if (rows[0]) return rows[0].name;
  }
  return null;
}

/**
 * PUT /templates/:id/transactional-key — make a library template reachable from
 * the transactional API, or take it back off.
 *
 * Deliberately NOT part of `updateTemplate`: that is the designer's autosave
 * target, firing on every keystroke, and a uniqueness conflict there would surface
 * as a mystery autosave failure. Here the caller asked for exactly this, so a 409
 * can name the template already using the key.
 *
 * Body: `{ transactional_key: 'otp' }` to set, `{ transactional_key: null }` to clear.
 */
export const setTemplateTransactionalKey: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const raw = b.transactional_key;
  const clearing = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '');

  let key: string | null = null;
  if (!clearing) {
    key = normalizeTransactionalKey(raw);
    const bad = validateTransactionalKey(key);
    if (bad) return ok({ error: bad }, 400);

    const clash = await findTransactionalKeyOwner(pool, ctx.workspaceId, key, id);
    if (clash) return ok({ error: `The key '${key}' is already used by “${clash}”.` }, 409);
  }

  const q = scopedQuery(
    ctx.workspaceId,
    "UPDATE email_templates SET transactional_key = $1, updated_at = now() WHERE id = $2 AND kind = 'library'",
    [key, id],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ transactional_key: key });
};

/**
 * POST /templates/:id/clone — copy a template into a per-broadcast/automation
 * WORKING COPY (kind='copy', source_template_id = the original). The copy is
 * independently editable with the same designer; the library original stays
 * pristine. Returns the new copy's id. Scoped.
 */
export const cloneTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const copy = await cloneEmailTemplate(pool, ctx.workspaceId, id, b.name !== undefined ? String(b.name) : null);
  if (!copy) return ok({ error: 'not found' }, 404);
  return ok({ template: copy }, 201);
};

/**
 * POST /templates/:id/duplicate — a new LIBRARY template with the same design and
 * envelope, named "<name> (copy)". Unlike /clone it is listed and independent.
 * Scoped: a foreign id duplicates nothing → 404.
 */
export const duplicateTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(ctx.workspaceId, 'SELECT name FROM email_templates WHERE id = $1', [id]);
  const { rows } = await pool.query<{ name: string }>(q.text, q.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  const copy = await cloneEmailTemplate(pool, ctx.workspaceId, id, `${rows[0].name} (copy)`, true);
  if (!copy) return ok({ error: 'not found' }, 404);
  return ok({ template: copy }, 201);
};

/**
 * DELETE /templates/:id — delete a LIBRARY template. Per-broadcast/automation
 * working copies (kind='copy') are NOT user-deletable here; they live and die
 * with their broadcast/automation. First detach any copies that point home (so the
 * self-FK source_template_id doesn't block the delete); if some other row still
 * references it directly (FK), report it as in-use rather than 500. Scoped.
 */
export const deleteTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const detach = scopedQuery(
    ctx.workspaceId,
    'UPDATE email_templates SET source_template_id = NULL WHERE source_template_id = $1',
    [id],
  );
  await pool.query(detach.text, detach.values);
  const del = scopedQuery(ctx.workspaceId, "DELETE FROM email_templates WHERE id = $1 AND kind = 'library'", [id]);
  try {
    const { rowCount } = await pool.query(del.text, del.values);
    if (!rowCount) return ok({ error: 'not found' }, 404);
    return ok({ deleted: rowCount });
  } catch (e) {
    if ((e as { code?: string }).code === '23503') {
      return ok({ error: 'This template is in use and cannot be deleted.' }, 409);
    }
    throw e;
  }
};

// ---------------------------------------------------------------------------
// assets (uploaded email images; §11)
// ---------------------------------------------------------------------------

/** Max upload ~2MB of raw bytes (base64 is ~4/3 of that). */
const MAX_ASSET_BASE64 = 3_000_000;
const ALLOWED_ASSET_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);

/**
 * POST /assets — upload an image (JSON {filename, mime, data_base64}); returns
 * {id, path} where path is /assets/:id (the client absolutizes against its API
 * base). Serving is public-by-uuid (GET /assets/:id in app.ts — the CloudFront
 * model); upload is capability-gated + workspace-scoped.
 */
/** Normalize a gallery folder: trim, collapse slashes, strip edges; '' = root. */
function normalizeFolder(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .join('/')
    .slice(0, 120);
}

export const uploadAsset: Handler = async (ctx, pool, req, deps) => {
  const b = asObject(req.body);
  const filename = String(b.filename ?? 'upload');
  const mime = String(b.mime ?? '');
  const data = String(b.data_base64 ?? '');
  const folder = normalizeFolder(b.folder);
  if (!ALLOWED_ASSET_MIME.has(mime)) return ok({ error: `unsupported image type '${mime}'` }, 400);
  if (!data) return ok({ error: 'data_base64 required' }, 400);
  if (data.length > MAX_ASSET_BASE64) return ok({ error: 'image too large (max ~2MB)' }, 413);
  // Per-company R2 when the company has a config: put the bytes in THAT company's
  // bucket and store only the key — the row carries NO base64 (bytes stream from
  // the bucket via GET /assets/:id, same domain). The returned `path` stays
  // `/assets/:id` (unchanged contract), so the web + URLs frozen into saved
  // templates are unaffected. Falls back to base64-in-Postgres when unconfigured.
  const storage = await r2StorageForWorkspace(pool, ctx.workspaceId, deps.makeR2Storage);
  if (storage) {
    const id = randomUUID();
    const key = assetObjectKey(ctx.workspaceId, id);
    const bytes = Buffer.from(data, 'base64');
    await storage.put(key, bytes, mime);
    await pool.query(
      `INSERT INTO assets (id, workspace_id, filename, mime, storage, r2_key, size_bytes, folder)
       VALUES ($1, $2, $3, $4, 'r2', $5, $6, $7)`,
      [id, ctx.workspaceId, filename, mime, key, bytes.length, folder],
    );
    return ok({ id, path: `/assets/${id}`, folder }, 201);
  }
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO assets (workspace_id, filename, mime, data, size_bytes, folder) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [ctx.workspaceId, filename, mime, data, Math.floor((data.length * 3) / 4), folder],
  );
  return ok({ id: rows[0]!.id, path: `/assets/${rows[0]!.id}`, folder }, 201);
};

/**
 * GET /assets — the workspace's image GALLERY (every upload lands here),
 * grouped client-side by folder. Metadata only (the binary serves by uuid).
 */
export const listAssets: Handler = async (ctx, pool) => {
  const q = scopedQuery(
    ctx.workspaceId,
    // Prefer the stored byte size (r2 assets); fall back to base64 length × 3/4
    // for legacy db-stored rows that predate the size_bytes column.
    "SELECT id, filename, mime, folder, created_at, COALESCE(size_bytes, (octet_length(data) * 3 / 4)::int) AS size_bytes FROM assets",
  );
  const { rows } = await pool.query(`${q.text} ORDER BY folder, created_at DESC`, q.values);
  // Folders = persisted rows (creatable while still empty) ∪ implicit (in use).
  const fq = scopedQuery(ctx.workspaceId, 'SELECT name FROM asset_folders');
  const { rows: folderRows } = await pool.query<{ name: string }>(fq.text, fq.values);
  const implicit = (rows as Array<{ folder: string }>).map((r) => r.folder).filter(Boolean);
  const folders = [...new Set([...folderRows.map((f) => f.name), ...implicit])].sort();
  return ok({
    assets: (rows as Array<{ id: string }>).map((r) => ({ ...r, path: `/assets/${r.id}` })),
    folders,
  });
};

/**
 * PATCH /assets/:id — rename and/or move an asset to another folder. Scoped.
 * (Serving stays public-by-uuid; the URL doesn't change on rename/move.)
 */
export const updateAsset: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const filename = b.filename !== undefined ? String(b.filename).trim() : null;
  if (filename !== null && !filename) return ok({ error: 'filename cannot be empty' }, 400);
  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE assets SET
       filename = COALESCE($1, filename),
       folder = CASE WHEN $2::boolean THEN $3 ELSE folder END
     WHERE id = $4`,
    [filename, b.folder !== undefined, normalizeFolder(b.folder), id],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ updated: rowCount });
};

/**
 * DELETE /assets/:id — remove an image from the gallery. DESTRUCTIVE: emails
 * already referencing its URL will lose the image (the UI warns before calling).
 */
export const deleteAsset: Handler = async (ctx, pool, req, deps) => {
  // Explicit workspace_id in the WHERE (NOT scopedQuery — it appends the filter
  // after RETURNING, which would be invalid SQL). inv.2: scoped in code.
  const { rows, rowCount } = await pool.query<{ storage: string; r2_key: string | null }>(
    'DELETE FROM assets WHERE id = $1 AND workspace_id = $2 RETURNING storage, r2_key',
    [req.params.id!, ctx.workspaceId],
  );
  if (!rowCount) return ok({ error: 'not found' }, 404);
  // Best-effort remove the object from the company's bucket (the row is already
  // gone; a leftover object is harmless — never fail the delete on a storage hiccup).
  const row = rows[0];
  if (row?.storage === 'r2' && row.r2_key) {
    const storage = await r2StorageForWorkspace(pool, ctx.workspaceId, deps.makeR2Storage);
    if (storage) {
      try {
        await storage.del(row.r2_key);
      } catch {
        /* ignore — object cleanup is best-effort */
      }
    }
  }
  return ok({ deleted: rowCount });
};

/**
 * POST /assets/backfill-r2 — move this workspace's remaining base64 (storage='db')
 * images INTO the company's R2 bucket. One-time after configuring R2; idempotent
 * (only touches 'db' rows). 400 when the company has no R2 config.
 */
export const backfillAssetsR2: Handler = async (ctx, pool, _req, deps) => {
  const storage = await r2StorageForWorkspace(pool, ctx.workspaceId, deps.makeR2Storage);
  if (!storage) return ok({ error: 'no R2 storage configured for this company' }, 400);
  const { rows } = await pool.query<{ id: string; mime: string; data: string }>(
    "SELECT id, mime, data FROM assets WHERE workspace_id = $1 AND storage = 'db' AND data IS NOT NULL",
    [ctx.workspaceId],
  );
  let migrated = 0;
  for (const a of rows) {
    const key = assetObjectKey(ctx.workspaceId, a.id);
    const bytes = Buffer.from(a.data, 'base64');
    await storage.put(key, bytes, a.mime);
    await pool.query("UPDATE assets SET storage = 'r2', r2_key = $2, size_bytes = $3, data = NULL WHERE id = $1 AND workspace_id = $4", [
      a.id,
      key,
      bytes.length,
      ctx.workspaceId,
    ]);
    migrated++;
  }
  return ok({ migrated });
};

/**
 * PATCH /asset-folders — rename a folder path. Cascades to nested subfolders and
 * to every contained asset's folder (prefix rewrite). Body-based (paths contain
 * slashes). Scoped.
 */
export const renameAssetFolder: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const from = normalizeFolder(b.from);
  const to = normalizeFolder(b.to);
  if (!from || !to) return ok({ error: 'from and to folder names required' }, 400);
  if (from === to) return ok({ renamed: 0 });
  // Rewrite the folder rows (the folder itself + descendants)…
  const f = scopedQuery(
    ctx.workspaceId,
    `UPDATE asset_folders SET name = $1 || substring(name FROM length($2) + 1)
     WHERE name = $2 OR name LIKE $2 || '/%'`,
    [to, from],
  );
  await pool.query(f.text, f.values);
  // …and every contained asset's folder path.
  const a = scopedQuery(
    ctx.workspaceId,
    `UPDATE assets SET folder = $1 || substring(folder FROM length($2) + 1)
     WHERE folder = $2 OR folder LIKE $2 || '/%'`,
    [to, from],
  );
  await pool.query(a.text, a.values);
  // The rename may have merged into an existing folder — dedupe rows (direct
  // query; scopedQuery's unqualified workspace_id would be ambiguous here).
  await pool.query(
    `DELETE FROM asset_folders a USING asset_folders b
     WHERE a.workspace_id = $1 AND b.workspace_id = $1
       AND a.name = b.name AND a.id > b.id`,
    [ctx.workspaceId],
  );
  return ok({ renamed: 1, name: to });
};

/**
 * DELETE /asset-folders — remove a folder. NON-DESTRUCTIVE for images: contained
 * assets (incl. nested) are re-parented to the folder's parent; only the folder
 * rows are removed. Body-based (paths contain slashes). Scoped.
 */
export const deleteAssetFolder: Handler = async (ctx, pool, req) => {
  const name = normalizeFolder(asObject(req.body).name);
  if (!name) return ok({ error: 'folder name required' }, 400);
  const parent = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
  // Re-parent contained assets: the deleted folder's own assets go to `parent`;
  // nested ones keep their sub-path under `parent` ('a/b/x' − 'a' → 'b/x').
  const a = scopedQuery(
    ctx.workspaceId,
    `UPDATE assets
     SET folder = CASE
       WHEN folder = $1 THEN $2
       WHEN $2 = '' THEN substring(folder FROM length($1) + 2)
       ELSE $2 || '/' || substring(folder FROM length($1) + 2)
     END
     WHERE folder = $1 OR folder LIKE $1 || '/%'`,
    [name, parent],
  );
  await pool.query(a.text, a.values);
  const f = scopedQuery(
    ctx.workspaceId,
    `DELETE FROM asset_folders WHERE name = $1 OR name LIKE $1 || '/%'`,
    [name],
  );
  await pool.query(f.text, f.values);
  return ok({ deleted: 1 });
};

/** POST /asset-folders — create a (possibly still empty) gallery folder. */
export const createAssetFolder: Handler = async (ctx, pool, req) => {
  const name = normalizeFolder(asObject(req.body).name);
  if (!name) return ok({ error: 'folder name required' }, 400);
  await pool.query(
    `INSERT INTO asset_folders (workspace_id, name) VALUES ($1, $2)
     ON CONFLICT (workspace_id, name) DO NOTHING`,
    [ctx.workspaceId, name],
  );
  return ok({ name }, 201);
};

// ---------------------------------------------------------------------------
// broadcasts (manage_content)
// ---------------------------------------------------------------------------

export const listBroadcasts: Handler = async (ctx, pool, req) => {
  // Opt-in numbered paging + server-side name search (the LIST screen passes ?limit&page&q).
  // Workspace scoping is explicit ($1) since the query carries ORDER BY/LIMIT/OFFSET that
  // scopedQuery's WHERE-rewriter can't wrap. The per-broadcast metric aggregates below stay
  // workspace-wide (cheap, independent of broadcast count) and are joined onto the page rows.
  const p = parsePageParams(req.query);
  const params: unknown[] = [ctx.workspaceId];
  let where = 'workspace_id = $1';
  if (p.q) {
    params.push(`%${p.q}%`);
    where += ` AND name ILIKE $${params.length}`;
  }
  const pc = pageClause(p, params.length + 1);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT id, name, status, medium, audience_kind, audience_ref, template_id, scheduled_at, scheduled_tz, sent_at, updated_at
       FROM broadcasts WHERE ${where} ORDER BY created_at DESC${pc.text}`,
    [...params, ...pc.values],
  );
  let total = rows.length;
  if (p.limit !== null) {
    const c = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM broadcasts WHERE ${where}`, params);
    total = c.rows[0]?.n ?? 0;
  }

  // Per-broadcast metrics. Delivered/Failed come from SES feedback (email_events
  // joined to messages_log by ses_message_id); Clicked sums our tracked-link hits.
  // count(distinct m.id) avoids over-counting when a message has several events.
  // (Workspace-scoped explicitly — scopedQuery can't wrap a GROUP BY/JOIN. At
  // scale these would be denormalized counters; a grouped query is fine for now.)
  const { rows: statRows } = await pool.query<{
    broadcast_id: string;
    sent: number;
    delivered: number;
    failed: number;
  }>(
    // Sent counts only TRUE sends (status='sent') — a skipped/failed recipient is NOT
    // "sent". Failed = email bounces/complaints (SES feedback) OR any messages_log row
    // that didn't go out (status failed/skipped) — so SMS/WhatsApp non-deliveries
    // (no phone, invalid phone, suppressed, provider error) show up too, not just email.
    `SELECT m.broadcast_id,
            count(DISTINCT m.id) FILTER (WHERE m.status = 'sent')::int AS sent,
            count(DISTINCT m.id) FILTER (WHERE ev.type = 'delivery')::int AS delivered,
            count(DISTINCT m.id) FILTER (WHERE ev.type IN ('bounce','complaint') OR m.status IN ('failed','skipped'))::int AS failed
       FROM messages_log m
       LEFT JOIN email_events ev
         ON ev.workspace_id = m.workspace_id AND ev.ses_message_id = m.ses_message_id
      WHERE m.workspace_id = $1 AND m.broadcast_id IS NOT NULL
      GROUP BY m.broadcast_id`,
    [ctx.workspaceId],
  );
  const { rows: clickRows } = await pool.query<{ broadcast_id: string; clicked: number }>(
    `SELECT broadcast_id, sum(clicks)::int AS clicked
       FROM tracked_links
      WHERE workspace_id = $1 AND broadcast_id IS NOT NULL
      GROUP BY broadcast_id`,
    [ctx.workspaceId],
  );
  // Opened = DISTINCT profiles that loaded the open pixel (opens > 0); the pixel
  // row is pre-created at send (opens=0) so an unopened send doesn't count. One
  // tracked_opens row per (broadcast, profile) ⇒ counting rows = distinct opens.
  const { rows: openRows } = await pool.query<{ broadcast_id: string; opened: number }>(
    `SELECT broadcast_id, count(*)::int AS opened
       FROM tracked_opens
      WHERE workspace_id = $1 AND broadcast_id IS NOT NULL AND opens > 0
      GROUP BY broadcast_id`,
    [ctx.workspaceId],
  );
  // Unsubscribed = email_events 'unsubscribe' rows attributed to the broadcast
  // (written by the unsubscribe POST when the link carried the broadcast id).
  const { rows: unsubRows } = await pool.query<{ broadcast_id: string; unsubscribed: number }>(
    `SELECT broadcast_id, count(*)::int AS unsubscribed
       FROM email_events
      WHERE workspace_id = $1 AND broadcast_id IS NOT NULL AND type = 'unsubscribe'
      GROUP BY broadcast_id`,
    [ctx.workspaceId],
  );
  // Queued = recipients whose message has not gone out yet (waiting, retrying or
  // mid-send). The broadcast row flips to 'sent' as soon as it is QUEUED, so without
  // this a broadcast that delivered nothing looks finished.
  const { rows: queuedRows } = await pool.query<{ broadcast_id: string; queued: number }>(
    `SELECT payload->>'broadcast_id' AS broadcast_id, count(*)::int AS queued
       FROM outbox
      WHERE workspace_id = $1 AND status IN ('pending','sending') AND payload->>'broadcast_id' IS NOT NULL
      GROUP BY 1`,
    [ctx.workspaceId],
  );
  const queuedBy = new Map(queuedRows.map((q) => [q.broadcast_id, q.queued]));
  const statBy = new Map(statRows.map((s) => [s.broadcast_id, s]));
  const clickBy = new Map(clickRows.map((c) => [c.broadcast_id, c.clicked]));
  const openBy = new Map(openRows.map((o) => [o.broadcast_id, o.opened]));
  const unsubBy = new Map(unsubRows.map((u) => [u.broadcast_id, u.unsubscribed]));

  const broadcasts = rows.map((b) => {
    const s = statBy.get(b.id as string);
    return {
      ...b,
      stats: {
        sent: s?.sent ?? 0,
        delivered: s?.delivered ?? 0,
        failed: s?.failed ?? 0,
        clicked: clickBy.get(b.id as string) ?? 0,
        opened: openBy.get(b.id as string) ?? 0,
        unsubscribed: unsubBy.get(b.id as string) ?? 0,
        queued: queuedBy.get(b.id as string) ?? 0,
      },
    };
  });
  return ok({ broadcasts, ...pageMeta(p, total) });
};

/** GET /broadcasts/:id — one broadcast for the editor (scoped). */
export const getBroadcast: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT id, name, status, medium, text_body, whatsapp_template, topic_id, audience_kind, audience_ref, audience, template_id, scheduled_at, scheduled_tz FROM broadcasts WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query(q.text, q.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  return ok({ broadcast: rows[0] });
};

/**
 * POST /broadcasts/audience-preview — a LIVE recipient count + sample for an INLINE
 * audience rule (§8 AST), used by the wizard before the broadcast is saved. Compiles
 * the rule with `compileWhere` (workspace_id = $1 always prepended) over
 * `profiles p LEFT JOIN profile_features pf`. Segment-membership leaves resolve via the
 * compiler's `EXISTS (segment_memberships …)`; the rule's segment refs are validated to
 * belong to the workspace (inv. 2). Mirrors `previewSegment`.
 */
export const previewBroadcastAudience: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const audience = b.audience === undefined ? null : (b.audience as AstNode | null);
  const audErr = await validateAudienceRule(pool, ctx.workspaceId, audience);
  if (audErr) return ok({ error: audErr }, 400);
  // Resolve dynamic segments LIVE (inlined) so the count matches what will actually send.
  const where = compileWhere(ctx.workspaceId, await liveAudienceAst(pool, ctx.workspaceId, audience));
  const countSql = `SELECT count(*)::int AS n FROM profiles p LEFT JOIN profile_features pf ON pf.profile_id = p.id WHERE ${where.text}`;
  const { rows: countRows } = await pool.query<{ n: number }>(countSql, where.values);
  const sampleSql = `SELECT p.id, p.email FROM profiles p LEFT JOIN profile_features pf ON pf.profile_id = p.id WHERE ${where.text} ORDER BY p.created_at DESC LIMIT 20`;
  const { rows: sample } = await pool.query<{ id: string; email: string | null }>(sampleSql, where.values);
  return ok({ count: countRows[0]?.n ?? 0, sample });
};

/**
 * GET /broadcasts/:id/preview — a READ-ONLY view of the email that was (or will
 * be) sent: the envelope (resolved From / To / Subject), the audience name, and
 * the compiled HTML body. The From is resolved exactly as the dispatcher does —
 * a named sender if the template has one, else `no-reply@<verified domain>`.
 */
export const previewBroadcast: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const bq = scopedQuery(
    ctx.workspaceId,
    'SELECT name, status, sent_at, scheduled_at, scheduled_tz, audience_kind, audience_ref, template_id, medium, text_body FROM broadcasts WHERE id = $1',
    [id],
  );
  const b = (await pool.query(bq.text, bq.values)).rows[0] as
    | {
        name: string;
        status: string;
        sent_at: string | null;
        scheduled_at: string | null;
        scheduled_tz: string | null;
        audience_kind: string | null;
        audience_ref: string | null;
        template_id: string | null;
        medium: string | null;
        text_body: string | null;
      }
    | undefined;
  if (!b) return ok({ error: 'not found' }, 404);

  let subject = '';
  let html = '';
  let toAddress = '';
  let senderId: string | null = null;
  if (b.template_id) {
    const tq = scopedQuery(
      ctx.workspaceId,
      'SELECT subject, compiled_html, to_address, sender_id FROM email_templates WHERE id = $1',
      [b.template_id],
    );
    const t = (await pool.query(tq.text, tq.values)).rows[0] as
      | { subject: string | null; compiled_html: string | null; to_address: string | null; sender_id: string | null }
      | undefined;
    if (t) {
      subject = t.subject ?? '';
      html = t.compiled_html ?? '';
      toAddress = t.to_address ?? '';
      senderId = t.sender_id ?? null;
    }
  }

  // Resolve From the way the dispatcher does: named sender → no-reply@<verified domain>.
  let from = '';
  if (senderId) {
    const sq = scopedQuery(ctx.workspaceId, 'SELECT name, email FROM domain_senders WHERE id = $1', [senderId]);
    const s = (await pool.query(sq.text, sq.values)).rows[0] as { name: string | null; email: string } | undefined;
    if (s) from = s.name ? `${s.name} <${s.email}>` : s.email;
  }
  if (!from) {
    // Explicit workspace scoping (scopedQuery wraps everything after WHERE in
    // parens, which would swallow ORDER BY/LIMIT into the condition).
    const d = (
      await pool.query<{ domain: string }>(
        'SELECT domain FROM sending_domains WHERE workspace_id = $1 AND verified = true ORDER BY domain LIMIT 1',
        [ctx.workspaceId],
      )
    ).rows[0];
    from = d ? `no-reply@${d.domain}` : 'no-reply (no verified domain)';
  }

  let audience = '—';
  if (b.audience_kind === 'rule') {
    audience = 'Custom audience rule';
  } else if (b.audience_kind === 'segment' && b.audience_ref) {
    const segq = scopedQuery(ctx.workspaceId, 'SELECT name FROM segments WHERE id = $1', [b.audience_ref]);
    const seg = (await pool.query(segq.text, segq.values)).rows[0] as { name: string } | undefined;
    audience = seg?.name ?? '—';
  }

  const medium = b.medium ?? 'email';
  // For an SMS/WhatsApp broadcast there is no email envelope/HTML — the To is the
  // recipient phone and the content is the plain text_body (merge-tag enabled).
  return ok({
    name: b.name,
    status: b.status,
    sent_at: b.sent_at,
    scheduled_at: b.scheduled_at,
    scheduled_tz: b.scheduled_tz,
    medium,
    text_body: b.text_body ?? '',
    subject,
    from,
    to_address: medium === 'email' ? toAddress : '{{customer.phone}}',
    audience,
    html,
  });
};

/** A scheduled_at present → status 'scheduled', else 'draft' (a not-yet-sent broadcast). */
function scheduleStatus(scheduledAt: string | null): 'draft' | 'scheduled' {
  return scheduledAt ? 'scheduled' : 'draft';
}

/** A scheduled send must be at least this far in the future (mirrors the wizard). */
const MIN_SCHEDULE_LEAD_MS = 5 * 60 * 1000;

/** Returns an error string when a scheduled_at is set but is invalid or sooner
 *  than the minimum lead time from now; null when absent or far enough out. */
function scheduleLeadError(scheduledAt: string | null): string | null {
  if (!scheduledAt) return null;
  const t = new Date(scheduledAt).getTime();
  if (Number.isNaN(t)) return 'scheduled_at is not a valid time';
  if (t < Date.now() + MIN_SCHEDULE_LEAD_MS) {
    return 'A broadcast must be scheduled at least 5 minutes from now.';
  }
  return null;
}

/**
 * Validate a client-supplied sender_id: it must be one of the WORKSPACE's named
 * senders (never trust a cross-workspace id — inv.2). Returns the id (or null
 * when absent/blank), or an error string when it isn't this workspace's sender.
 */
async function validateSenderId(
  workspaceId: string,
  pool: Pool,
  raw: unknown,
): Promise<{ senderId: string | null } | { error: string }> {
  if (raw === undefined || raw === null || raw === '') return { senderId: null };
  const senderId = String(raw);
  const q = scopedQuery(workspaceId, 'SELECT 1 FROM domain_senders WHERE id = $1', [senderId]);
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return { error: 'sender_id is not a sender in this workspace' };
  return { senderId };
}

/**
 * Validate a broadcast audience RULE (§8 AST): shape via `validateAst`, AND every
 * segment-membership leaf must reference a segment in the TOKEN's workspace (inv. 2 — a
 * foreign/garbage segment id in the body is rejected, never trusted). Returns an error
 * message, or null when the audience is absent or valid. The compiled rule itself is
 * always workspace-scoped at $1 by `compileWhere`; this guard additionally stops a
 * cross-workspace segment id from being persisted/leaked into the audience.
 */
async function validateAudienceRule(
  pool: Pool,
  workspaceId: string,
  audience: unknown,
): Promise<string | null> {
  if (audience === null || audience === undefined) return null;
  try {
    validateAst(audience as AstNode);
  } catch (e) {
    return `invalid audience: ${(e as Error).message}`;
  }
  const segIds = collectAudienceSegmentIds(audience as AstNode);
  if (segIds.length === 0) return null;
  const q = scopedQuery(workspaceId, 'SELECT id FROM segments WHERE id = ANY($1)', [segIds]);
  const { rows } = await pool.query<{ id: string }>(q.text, q.values);
  const found = new Set(rows.map((r) => r.id));
  const missing = segIds.filter((id) => !found.has(id));
  if (missing.length > 0) return `unknown segment(s) in audience: ${missing.join(', ')}`;
  return null;
}

/**
 * Rewrite an audience AST so DYNAMIC referenced segments resolve LIVE (their rule inlined),
 * MANUAL ones via membership — the SAME resolution the send path uses (so a preview count
 * matches what will actually send). Loads the referenced segments' {kind, definition}
 * workspace-scoped.
 */
async function liveAudienceAst(pool: Pool, workspaceId: string, audience: AstNode | null): Promise<AstNode | null> {
  if (!audience) return audience;
  const segIds = collectAudienceSegmentIds(audience);
  const defs = new Map<string, AudienceSegmentDef>();
  if (segIds.length > 0) {
    const q = scopedQuery(workspaceId, 'SELECT id, kind, definition FROM segments WHERE id = ANY($1)', [segIds]);
    const { rows } = await pool.query<{ id: string; kind: string; definition: AstNode | null }>(q.text, q.values);
    for (const r of rows) defs.set(r.id, { kind: r.kind, definition: r.definition });
  }
  return inlineDynamicSegments(audience, defs);
}

/**
 * Parse a WhatsApp template selection from a request body into the jsonb we store on
 * `broadcasts.whatsapp_template` (or a automation send node). Shape:
 *   { name, language, params: string[] }  (params = merge-tag expressions, in order).
 * Returns `{ value }` (the normalized object or null), or `{ error }` when a partial
 * template is given (a name without a language or vice versa).
 */
function parseWhatsAppTemplateBody(raw: unknown): { value: { name: string; language: string; params: string[] } | null } | { error: string } {
  if (raw === null || raw === undefined) return { value: null };
  if (typeof raw !== 'object') return { error: 'whatsapp_template must be an object' };
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : '';
  const language = typeof o.language === 'string' ? o.language.trim() : '';
  if (!name && !language) return { value: null }; // an empty selection → no template
  if (!name || !language) return { error: 'a WhatsApp template needs both a name and a language' };
  const params = Array.isArray(o.params) ? o.params.filter((p): p is string => typeof p === 'string') : [];
  return { value: { name, language, params } };
}

export const createBroadcast: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const scheduledAt = b.scheduled_at ? String(b.scheduled_at) : null;
  const leadErr = scheduleLeadError(scheduledAt);
  if (leadErr) return ok({ error: leadErr }, 400);
  // The zone is only meaningful alongside a scheduled time.
  const scheduledTz = scheduledAt && b.scheduled_tz ? String(b.scheduled_tz) : null;
  // The sending channel (email default). Email uses its template instance; the
  // text channels (sms/whatsapp) carry a plain-text body. An unknown medium falls
  // back to email (the check constraint also enforces it).
  const medium = b.medium === 'sms' || b.medium === 'whatsapp' ? String(b.medium) : 'email';
  const textBody = medium === 'email' ? null : b.text_body != null ? String(b.text_body) : null;
  // WhatsApp-only approved TEMPLATE selection (Meta requires it for business-initiated sends).
  const waParsed = medium === 'whatsapp' ? parseWhatsAppTemplateBody(b.whatsapp_template) : { value: null };
  if ('error' in waParsed) return ok({ error: waParsed.error }, 400);
  const waTemplate = waParsed.value;
  // An optional TOPIC tag (subscription gating). A cross-workspace topic id is
  // rejected — workspace from the token, never trusted from the body (inv.2).
  const topicId = b.topic_id != null ? String(b.topic_id) : null;
  if (topicId && !(await topicBelongsToWorkspace(pool, ctx.workspaceId, topicId)))
    return ok({ error: 'unknown topic' }, 400);
  // The comprehensive audience RULE (§8 AST). When present it supersedes the legacy
  // single-segment pointer; audience_kind becomes 'rule' and audience_ref stays null.
  const audience = b.audience === undefined ? null : (b.audience as AstNode | null);
  const audErr = await validateAudienceRule(pool, ctx.workspaceId, audience);
  if (audErr) return ok({ error: audErr }, 400);
  const audienceKind = audience ? 'rule' : String(b.audience_kind ?? 'segment');
  const audienceRef = audience ? null : (b.audience_ref ?? null);
  const { rows } = await pool.query(
    `INSERT INTO broadcasts (workspace_id, name, medium, text_body, whatsapp_template, template_id, topic_id, audience_kind, audience_ref, audience, scheduled_at, scheduled_tz, status, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14) RETURNING id, name, status, medium`,
    [
      ctx.workspaceId,
      String(b.name ?? 'Untitled'),
      medium,
      textBody,
      waTemplate ? JSON.stringify(waTemplate) : null,
      b.template_id ?? null,
      topicId,
      audienceKind,
      audienceRef,
      audience ? JSON.stringify(audience) : null,
      scheduledAt,
      scheduledTz,
      scheduleStatus(scheduledAt),
      ctx.userId ?? null,
    ],
  );
  return ok({ broadcast: rows[0] }, 201);
};

/**
 * PUT /broadcasts/:id — edit a broadcast, allowed ONLY while it is draft or
 * scheduled (a sending/sent/cancelled broadcast is immutable). Scoped to the
 * token's workspace; status is recomputed from scheduled_at.
 */
export const updateBroadcast: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const cur = scopedQuery(ctx.workspaceId, 'SELECT status FROM broadcasts WHERE id = $1', [id]);
  const { rows: curRows } = await pool.query<{ status: string }>(cur.text, cur.values);
  if (!curRows[0]) return ok({ error: 'not found' }, 404);
  if (curRows[0].status !== 'draft' && curRows[0].status !== 'scheduled') {
    return ok({ error: `a ${curRows[0].status} broadcast can no longer be edited` }, 409);
  }
  const scheduledAt = b.scheduled_at ? String(b.scheduled_at) : null;
  const leadErr = scheduleLeadError(scheduledAt);
  if (leadErr) return ok({ error: leadErr }, 400);
  const scheduledTz = scheduledAt && b.scheduled_tz ? String(b.scheduled_tz) : null;
  // medium/text_body are COALESCE-updated only when provided (so an email-only
  // edit can't accidentally null them); a provided medium of 'email' clears the body.
  const medium =
    b.medium === 'sms' || b.medium === 'whatsapp' || b.medium === 'email' ? String(b.medium) : null;
  const textBodyProvided = b.text_body !== undefined;
  const textBody =
    medium === 'email' ? null : textBodyProvided ? (b.text_body != null ? String(b.text_body) : null) : null;
  // topic_id is updated only when the key is present; a cross-workspace id is
  // rejected (inv.2). `topic_id: null` explicitly clears the tag.
  const topicProvided = b.topic_id !== undefined;
  const topicId = topicProvided && b.topic_id != null ? String(b.topic_id) : null;
  if (topicId && !(await topicBelongsToWorkspace(pool, ctx.workspaceId, topicId)))
    return ok({ error: 'unknown topic' }, 400);
  // WhatsApp template — updated only when the key is present; validated (name+language
  // both or neither). A provided email medium clears it (below via the medium CASE).
  const waTemplateProvided = b.whatsapp_template !== undefined;
  let waTemplateJson: string | null = null;
  if (waTemplateProvided) {
    const parsed = parseWhatsAppTemplateBody(b.whatsapp_template);
    if ('error' in parsed) return ok({ error: parsed.error }, 400);
    waTemplateJson = parsed.value ? JSON.stringify(parsed.value) : null;
  }
  // The comprehensive audience RULE. When the key is present (the new builder always
  // sends it), a non-null AST takes over: audience set, audience_kind='rule',
  // audience_ref cleared. Validated (shape + workspace-owned segment refs, inv. 2).
  const audienceProvided = b.audience !== undefined;
  const audience = audienceProvided ? (b.audience as AstNode | null) : null;
  if (audienceProvided) {
    const audErr = await validateAudienceRule(pool, ctx.workspaceId, audience);
    if (audErr) return ok({ error: audErr }, 400);
  }
  const audienceRule = audienceProvided && audience ? true : false;
  const upd = scopedQuery(
    ctx.workspaceId,
    `UPDATE broadcasts SET
       name = COALESCE($1, name),
       audience_kind = CASE WHEN $14 THEN 'rule' ELSE COALESCE($2, audience_kind) END,
       audience_ref = CASE WHEN $14 THEN NULL ELSE COALESCE($3, audience_ref) END,
       audience = CASE WHEN $15::boolean THEN $16::jsonb ELSE audience END,
       template_id = $4,
       scheduled_at = $5,
       scheduled_tz = $6,
       status = $7,
       medium = COALESCE($9, medium),
       text_body = CASE WHEN $9 = 'email' THEN NULL WHEN $10 THEN $11 ELSE text_body END,
       topic_id = CASE WHEN $12::boolean THEN $13 ELSE topic_id END,
       whatsapp_template = CASE WHEN $9 = 'email' THEN NULL WHEN $17::boolean THEN $18::jsonb ELSE whatsapp_template END,
       updated_at = now()
     WHERE id = $8`,
    [
      b.name !== undefined ? String(b.name) : null,
      b.audience_kind !== undefined ? String(b.audience_kind) : null,
      b.audience_ref ?? null,
      b.template_id ?? null,
      scheduledAt,
      scheduledTz,
      scheduleStatus(scheduledAt),
      id,
      medium,
      textBodyProvided,
      textBody,
      topicProvided,
      topicId,
      audienceRule,
      audienceProvided,
      audienceProvided && audience ? JSON.stringify(audience) : null,
      waTemplateProvided,
      waTemplateJson,
    ],
  );
  const { rowCount } = await pool.query(upd.text, upd.values);
  return ok({ updated: rowCount ?? 0 });
};

/**
 * POST /broadcasts/:id/duplicate — copy a broadcast into a fresh DRAFT so you can
 * tweak + resend without touching the source. Each broadcast owns its email, so
 * we clone the source's template into a new working copy (the duplicate's edits
 * never affect the original's email). Scoped.
 */
export const duplicateBroadcast: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const src = scopedQuery(
    ctx.workspaceId,
    'SELECT name, template_id, audience_kind, audience_ref, audience, medium, text_body, whatsapp_template, topic_id FROM broadcasts WHERE id = $1',
    [id],
  );
  const b = (await pool.query(src.text, src.values)).rows[0] as
    | {
        name: string;
        template_id: string | null;
        audience_kind: string | null;
        audience_ref: string | null;
        audience: unknown;
        medium: string;
        text_body: string | null;
        whatsapp_template: unknown;
        topic_id: string | null;
      }
    | undefined;
  if (!b) return ok({ error: 'not found' }, 404);

  let templateId: string | null = null;
  if (b.template_id) {
    const copy = await cloneEmailTemplate(pool, ctx.workspaceId, String(b.template_id));
    templateId = copy?.id ?? null;
  }
  const { rows } = await pool.query(
    `INSERT INTO broadcasts (workspace_id, name, template_id, audience_kind, audience_ref, audience, medium, text_body, whatsapp_template, topic_id, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, 'draft', $11) RETURNING id, name, status, medium`,
    [
      ctx.workspaceId,
      `${b.name} (copy)`,
      templateId,
      b.audience_kind,
      b.audience_ref,
      b.audience ? JSON.stringify(b.audience) : null,
      b.medium,
      b.text_body,
      b.whatsapp_template ? JSON.stringify(b.whatsapp_template) : null,
      b.topic_id,
      ctx.userId ?? null,
    ],
  );
  return ok({ broadcast: rows[0] }, 201);
};

/**
 * DELETE /broadcasts/:id — delete an UNSENT broadcast (draft or scheduled ONLY; a
 * sending/sent/cancelled broadcast is history and is never deletable). Also drops
 * the broadcast's private working-copy email when nothing else references it. Scoped.
 */
export const deleteBroadcast: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const cur = scopedQuery(ctx.workspaceId, 'SELECT status, template_id FROM broadcasts WHERE id = $1', [id]);
  const row = (await pool.query(cur.text, cur.values)).rows[0] as
    | { status: string; template_id: string | null }
    | undefined;
  if (!row) return ok({ error: 'not found' }, 404);
  if (row.status !== 'draft' && row.status !== 'scheduled') {
    return ok({ error: `a ${row.status} broadcast can’t be deleted` }, 409);
  }
  const del = scopedQuery(ctx.workspaceId, 'DELETE FROM broadcasts WHERE id = $1', [id]);
  await pool.query(del.text, del.values);
  // Clean up the now-orphaned working copy (only if no other broadcast uses it).
  if (row.template_id) {
    await pool.query(
      `DELETE FROM email_templates t
        WHERE t.workspace_id = $1 AND t.id = $2 AND t.kind = 'copy'
          AND NOT EXISTS (SELECT 1 FROM broadcasts b WHERE b.workspace_id = $1 AND b.template_id = $2)`,
      [ctx.workspaceId, row.template_id],
    );
  }
  return ok({ deleted: 1 });
};

/** POST /broadcasts/:id/send — runs the broadcast core (SQS mocked at the boundary). */
export const sendBroadcast: Handler = async (ctx, pool, req, deps) => {
  const id = req.params.id!;
  // CRITICAL (CLAUDE.md inv.2): runBroadcast loads workspace_id FROM the broadcast
  // row, so it would happily send ANY broadcast id regardless of the caller's
  // active workspace. We MUST first confirm the target broadcast belongs to the
  // token's workspace (NEVER the body). If not, return 404 without revealing that
  // the id exists in another workspace, and never invoke the broadcast core.
  // The subject lives on the email instance (template). Join it so we can both
  // confirm the broadcast is in this workspace AND that its email has a subject.
  // (Explicit b.workspace_id scope — scopedQuery's unqualified column would be
  // ambiguous across the JOIN.)
  const { rows: guardRows } = await pool.query<{
    medium: string;
    text_body: string | null;
    whatsapp_template: unknown;
    template_id: string | null;
    subject: string | null;
    sender_id: string | null;
    to_address: string | null;
  }>(
    `SELECT b.medium, b.text_body, b.whatsapp_template, b.template_id, t.subject, t.sender_id, t.to_address FROM broadcasts b
       LEFT JOIN email_templates t ON t.id = b.template_id AND t.workspace_id = b.workspace_id
      WHERE b.workspace_id = $1 AND b.id = $2`,
    [ctx.workspaceId, id],
  );
  if (!guardRows[0]) return ok({ error: 'not found' }, 404);
  const medium = guardRows[0].medium;
  if (medium === 'whatsapp') {
    // WhatsApp: a message body OR an approved TEMPLATE is required (a business-initiated
    // send to a cold contact NEEDS a template; a plain body is only for the 24h window /
    // mock). No envelope + NO verified-domain gate (email-only).
    const hasBody = !!guardRows[0].text_body && !!guardRows[0].text_body.trim();
    const waParsed = parseWhatsAppTemplateBody(guardRows[0].whatsapp_template);
    const hasTemplate = !('error' in waParsed) && waParsed.value !== null;
    if (!hasBody && !hasTemplate) {
      return ok({ error: 'Add a message body or choose an approved WhatsApp template before sending.' }, 409);
    }
  } else if (medium === 'sms') {
    // SMS: the ONLY gate is a non-blank message body. No envelope, no domain gate.
    if (!guardRows[0].text_body || !guardRows[0].text_body.trim()) {
      return ok({ error: 'Add a message body before sending.' }, 409);
    }
  } else {
    // EMAIL. The active provider decides the gate: RESEND provides the From
    // (trusted, verified in Resend's dashboard) — so no sender_id + no verified
    // sending-domain needed; SES requires a named sender + a verified domain.
    const rc = await pool.query(
      `SELECT 1 FROM company_connectors c JOIN workspaces w ON w.company_id = c.company_id
        WHERE w.id = $1 AND c.channel = 'email' AND c.provider = 'resend' AND c.enabled LIMIT 1`,
      [ctx.workspaceId],
    );
    const isResend = (rc.rowCount ?? 0) > 0;
    if (!isResend && !guardRows[0].sender_id) {
      return ok({ error: 'Choose who the email is from — open the email and pick a sender (add one under Sending domains).' }, 409);
    }
    if (!guardRows[0].to_address || !guardRows[0].to_address.trim()) {
      return ok({ error: 'Set the To field on the email before sending.' }, 409);
    }
    if (!guardRows[0].subject || !guardRows[0].subject.trim()) {
      return ok({ error: 'Add a subject line to the email before sending.' }, 409);
    }
    if (!isResend) {
      // SES pre-send gate (§10/inv.7): refuse unless this workspace has a VERIFIED
      // sending domain. (No LIMIT — scopedQuery wraps everything after WHERE.)
      const vq = scopedQuery(ctx.workspaceId, 'SELECT 1 FROM sending_domains WHERE verified = true');
      const verified = await pool.query(vq.text, vq.values);
      if (!verified.rowCount) {
        return ok(
          { error: 'No verified sending domain. Verify one in Workspace settings → Sending domains before sending.' },
          409,
        );
      }
    }
  }
  const result = await runBroadcast(deps.broadcast, id);
  // Production parity: actually deliver via SES now (when the workspace has SES
  // creds). With no creds this is a no-op and the rows stay queued.
  await dispatchBroadcastNow(ctx.workspaceId, pool, deps, id);
  return ok({ result });
};

// ---------------------------------------------------------------------------
// automations (manage_content)
// ---------------------------------------------------------------------------

interface DraftColumns {
  definition: unknown;
  draft_definition: unknown;
  trigger_segment_id: string | null;
  draft_trigger_segment_id: string | null;
  trigger_on: string | null;
  draft_trigger_on: string | null;
}

/** An automation has unpublished changes only when its draft differs MEANINGFULLY from
 *  live (graph or trigger) — one rule for the list and the builder. */
function draftDiffersFromLive(r: DraftColumns): boolean {
  if (r.draft_definition === null) return false;
  return (
    !sameAutomationDefinition(r.draft_definition, r.definition) ||
    (r.draft_trigger_segment_id ?? null) !== (r.trigger_segment_id ?? null) ||
    (r.draft_trigger_on ?? r.trigger_on ?? 'enter') !== (r.trigger_on ?? 'enter')
  );
}

export const listAutomations: Handler = async (ctx, pool, req) => {
  // Opt-in numbered paging + server-side name search (the LIST screen passes ?limit&page&q).
  // `published` (active_version_id IS NOT NULL) lets the UI choose Delete (a never-published
  // draft) vs Archive (a published automation). `hasDraft` mirrors getAutomation (an unsaved
  // draft differing from live) and drives the "Publish…" affordance. Explicit workspace
  // scoping ($1) since the query carries ORDER BY/LIMIT/OFFSET.
  const p = parsePageParams(req.query);
  // Archived automations drop from the default list (filtered SERVER-SIDE so paging totals
  // are consistent — a page is never silently shrunk by a client-side archived filter).
  const params: unknown[] = [ctx.workspaceId];
  let where = "workspace_id = $1 AND status <> 'archived'";
  if (p.q) {
    params.push(`%${p.q}%`);
    where += ` AND name ILIKE $${params.length}`;
  }
  const pc = pageClause(p, params.length + 1);
  const { rows } = await pool.query<{
    id: string;
    name: string;
    description: string | null;
    status: string;
    published: boolean;
    trigger_kind: string;
  } & DraftColumns>(
    `SELECT id, name, description, status, (active_version_id IS NOT NULL) AS published,
            COALESCE(definition->'nodes'->(definition->>'startNode')->>'kind', 'manual') AS trigger_kind,
            definition, draft_definition, trigger_segment_id, draft_trigger_segment_id, trigger_on, draft_trigger_on
       FROM automations WHERE ${where} ORDER BY created_at DESC${pc.text}`,
    [...params, ...pc.values],
  );
  let total = rows.length;
  if (p.limit !== null) {
    const c = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM automations WHERE ${where}`, params);
    total = c.rows[0]?.n ?? 0;
  }
  // Per-automation enrollment counts in ONE workspace-scoped round-trip: GROUP BY
  // (automation_id, status) over automation_enrollments, then fold into {active,
  // completed, exited, failed} (defaulting all-zero) via the pure shaper. Scoped
  // to ctx.workspaceId so a automation never sums another tenant's enrollments.
  // GROUP BY is appended AFTER scopedQuery anchors the workspace_id WHERE at the
  // tail (a fragment with no WHERE of its own).
  const cq = scopedQuery(ctx.workspaceId, 'SELECT automation_id, status, count(*)::int AS n FROM automation_enrollments');
  const { rows: countRows } = await pool.query<AutomationCountRow>(
    `${cq.text} GROUP BY automation_id, status`,
    cq.values,
  );
  const byAutomation = automationCountsShape(countRows);
  const zero = { active: 0, completed: 0, exited: 0, failed: 0 };
  const automations = rows.map(
    ({ definition, draft_definition, trigger_segment_id, draft_trigger_segment_id, trigger_on, draft_trigger_on, ...c }) => ({
      ...c,
      hasDraft: draftDiffersFromLive({ definition, draft_definition, trigger_segment_id, draft_trigger_segment_id, trigger_on, draft_trigger_on }),
      counts: byAutomation[c.id] ?? zero,
    }),
  );
  return ok({ automations, ...pageMeta(p, total) });
};

/**
 * POST /automations/:id/{pause,resume,archive} — automation LIFECYCLE transitions
 * (§9B phase 7). Each is workspace-scoped (the automation must resolve INSIDE
 * ctx.workspaceId — a foreign id 404s, inv.1/inv.2; workspace_id is NEVER taken
 * from the body) and capability-gated (manage_content, in routes.ts). The pure
 * `nextLifecycle` transition table decides: an illegal transition (e.g. resume a
 * non-paused automation) is a typed 409; an idempotent no-op (pause a paused one)
 * is a 200. The runner reads automations.status inside its locked tick, so pausing
 * halts advancement without touching in-flight enrollment rows.
 */
function makeLifecycleHandler(action: AutomationLifecycleAction): Handler {
  return async (ctx, pool, req) => {
    const id = req.params.id!;
    const sel = scopedQuery(ctx.workspaceId, 'SELECT status FROM automations WHERE id = $1', [id]);
    const { rows } = await pool.query<{ status: string }>(sel.text, sel.values);
    if (rows.length === 0) return ok({ error: 'not found' }, 404);
    const decision = nextLifecycle(rows[0]!.status, action);
    if (!decision.ok) return ok({ error: decision.reason }, 409);
    if (!decision.noop) {
      const upd = scopedQuery(ctx.workspaceId, 'UPDATE automations SET status = $1 WHERE id = $2', [decision.next, id]);
      await pool.query(upd.text, upd.values);
    }
    return ok({ status: decision.next });
  };
}

export const pauseAutomation: Handler = makeLifecycleHandler('pause');
export const resumeAutomation: Handler = makeLifecycleHandler('resume');
export const archiveAutomation: Handler = makeLifecycleHandler('archive');

/**
 * DELETE /automations/:id — HARD-delete a automation that was NEVER PUBLISHED
 * (active_version_id IS NULL: it was only ever a draft). A automation that HAS
 * been published is history — it is never hard-deleted; archive it instead
 * (409). Workspace-scoped: the automation must resolve INSIDE ctx.workspaceId (a
 * foreign/missing id 404s, inv.1/inv.2 — workspace_id is NEVER taken from the
 * body) and capability-gated (manage_content, routes.ts).
 *
 * The delete runs in ONE workspace-scoped tx: drop any automation_enrollments
 * (defensive — a never-published automation has none, and the FK is NOT NULL with
 * no cascade) then the automation row. automation_versions ON DELETE CASCADE handles
 * any draft-saved snapshots (there shouldn't be any since it was never published).
 */
export const deleteAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const sel = scopedQuery(
    ctx.workspaceId,
    'SELECT active_version_id FROM automations WHERE id = $1',
    [id],
  );
  const row = (await pool.query(sel.text, sel.values)).rows[0] as
    | { active_version_id: string | null }
    | undefined;
  if (!row) return ok({ error: 'not found' }, 404);
  if (row.active_version_id !== null) {
    return ok({ error: "A published automation can't be deleted — archive it instead." }, 409);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const delEnroll = scopedQuery(ctx.workspaceId, 'DELETE FROM automation_enrollments WHERE automation_id = $1', [id]);
    await client.query(delEnroll.text, delEnroll.values);
    const delCamp = scopedQuery(ctx.workspaceId, 'DELETE FROM automations WHERE id = $1', [id]);
    await client.query(delCamp.text, delCamp.values);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return ok({ deleted: 1 });
};

/**
 * GET /automations/:id — the full automation + its definition for the builder to
 * reload/round-trip (§9B phase 5). Scoped to the TOKEN's workspace
 * (ctx.workspaceId, NEVER a body/query workspace_id — inv.1/inv.2): a automation in
 * another workspace 404s. The `definition` jsonb is returned verbatim so the
 * canvas reconstructs the same DSL graph it saved.
 */
export const getAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  // A JOIN makes `workspace_id` ambiguous for scopedQuery's injected predicate, so
  // bind the workspace scope explicitly on the automation (c.workspace_id at $1).
  const { rows } = await pool.query<{
    id: string;
    name: string;
    description: string | null;
    status: string;
    definition: AutomationDefinition;
    draft_definition: AutomationDefinition | null;
    trigger_segment_id: string | null;
    draft_trigger_segment_id: string | null;
    trigger_on: string | null;
    draft_trigger_on: string | null;
    keep_while_in_segment: string | null;
    reentry: string;
    active_version_id: string | null;
    active_version: number | null;
    active_version_name: string | null;
  }>(
    `SELECT c.id, c.name, c.description, c.status, c.definition, c.draft_definition, c.trigger_segment_id,
            c.draft_trigger_segment_id, c.trigger_on, c.draft_trigger_on, c.keep_while_in_segment,
            c.reentry, c.active_version_id,
            av.version AS active_version, av.name AS active_version_name
     FROM automations c
     LEFT JOIN automation_versions av ON av.id = c.active_version_id AND av.workspace_id = c.workspace_id
     WHERE c.workspace_id = $1 AND c.id = $2`,
    [ctx.workspaceId, id],
  );
  if (rows.length === 0) return ok({ error: 'automation not found' }, 404);
  // The workspace timezone (§9B clock) is needed by the wait-until / hour-window
  // editors, which run under manage_content (GET /workspace/settings is gated on
  // manage_workspace_users a marketer lacks) — surface it here, workspace-scoped.
  const tzRow = await pool.query<{ settings: Record<string, unknown> | null }>(
    'SELECT settings FROM workspaces WHERE id = $1',
    [ctx.workspaceId],
  );
  const settings = tzRow.rows[0]?.settings ?? {};
  const timezone = typeof settings.timezone === 'string' && settings.timezone ? settings.timezone : 'UTC';

  // The builder edits the DRAFT (the in-progress working copy); when there's no
  // unsaved draft the draft IS the live definition. hasDraft is true only when a
  // draft exists AND differs from live (a no-op draft surfaces as "no draft").
  const r = rows[0]!;
  const hasDraft = draftDiffersFromLive(r);
  const definition = r.draft_definition ?? r.definition;
  const triggerSegmentId = r.draft_definition !== null ? r.draft_trigger_segment_id : r.trigger_segment_id;
  // The trigger DIRECTION (enter|exit) is draft-aware too — the draft override wins
  // when a draft exists, else the live trigger_on.
  const triggerOn = r.draft_definition !== null ? (r.draft_trigger_on ?? r.trigger_on) : r.trigger_on;
  const activeVersion =
    r.active_version_id !== null && r.active_version !== null
      ? { version: r.active_version, name: r.active_version_name }
      : null;

  const automation = {
    id: r.id,
    name: r.name,
    description: r.description,
    status: r.status,
    definition, // the draft to EDIT (draft ?? live)
    liveDefinition: r.definition, // the active definition the runner reads
    liveTriggerSegmentId: r.trigger_segment_id, // the badge's baseline
    liveTriggerOn: r.trigger_on === 'exit' ? 'exit' : 'enter',
    hasDraft,
    activeVersion,
    trigger_segment_id: triggerSegmentId, // draft trigger ?? live trigger
    trigger_on: triggerOn, // draft direction ?? live direction
    keep_while_in_segment: r.keep_while_in_segment,
    reentry: r.reentry, // once | after_exit | concurrent — applies immediately, not drafted
    // topic_id moved to per-send-node config — clients read it from
    // each `action.kind = 'send'` node's `topic_id`.
  };
  return ok({ automation, timezone });
};

/**
 * Map a validateAutomationDefinition throw to a TYPED 400 (the structural gate is
 * USER input, not a server fault — a malformed graph must never be a 500). Returns
 * the 400 HandlerResponse on a validation error, or null when the definition is
 * structurally valid (the caller proceeds). §9B phase-6 follow-up.
 */
async function validateDefinitionOr400(
  pool: Pool,
  workspaceId: string,
  definition: unknown,
): Promise<HandlerResponse | null> {
  try {
    validateAutomationDefinition(definition);
  } catch (e) {
    return ok({ error: e instanceof Error ? e.message : 'invalid automation definition' }, 400);
  }
  // Exit rules may name segments — each must belong to THIS workspace (inv.2: a
  // cross-workspace id in a body is a 400, never silently stored).
  const segIds = exitRuleSegmentIds(exitRulesOf(definition));
  if (segIds.length > 0) {
    const q = scopedQuery(workspaceId, 'SELECT id::text AS id FROM segments WHERE id::text = ANY($1::text[])', [segIds]);
    const found = new Set((await pool.query<{ id: string }>(q.text, q.values)).rows.map((r) => r.id));
    if (segIds.some((sid) => !found.has(sid))) {
      return ok({ error: 'exit rule segment not found in this workspace' }, 400);
    }
  }
  return null;
}

export const createAutomation: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const name = String(b.name ?? '');
  const definition = b.definition;
  if (!name) return ok({ error: 'name required' }, 400);
  const desc = parseDescription(b.description);
  if ('error' in desc) return ok({ error: desc.error }, 400);
  const invalid = await validateDefinitionOr400(pool, ctx.workspaceId, definition); // reject malformed graphs (§9B) as a TYPED 400
  if (invalid) return invalid;
  // A client-supplied trigger_segment_id must resolve INSIDE the token's workspace
  // (inv.2) — a foreign segment id is rejected, never silently stored.
  const triggerSegmentId = await resolveTriggerSegmentId(pool, ctx.workspaceId, b.trigger_segment_id);
  if (triggerSegmentId === REJECT) return ok({ error: 'trigger_segment_id not found in this workspace' }, 400);
  // trigger_on: fire on segment ENTER (default) or EXIT. keep_while_in_segment:
  // optional gate that exits the enrollment when the profile leaves that segment.
  const triggerOn = b.trigger_on === 'exit' ? 'exit' : 'enter';
  if (b.reentry !== undefined && !isReentryPolicy(b.reentry)) return ok({ error: REENTRY_ERROR }, 400);
  const { rows } = await pool.query(
    `INSERT INTO automations (workspace_id, name, definition, trigger_segment_id, trigger_on, keep_while_in_segment, description, reentry)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8) RETURNING id, name, description, status, trigger_on, keep_while_in_segment, reentry`,
    [
      ctx.workspaceId,
      name,
      JSON.stringify(definition),
      triggerSegmentId,
      triggerOn,
      b.keep_while_in_segment ?? null,
      desc.value ?? null,
      isReentryPolicy(b.reentry) ? b.reentry : 'once',
    ],
  );
  return ok({ automation: rows[0] }, 201);
};

const REENTRY_ERROR = "reentry must be 'once', 'after_exit' or 'concurrent'";

/** Sentinel: a supplied trigger_segment_id did not resolve in the workspace. */
const REJECT = Symbol('reject-trigger-segment');

/**
 * Resolve a client-supplied trigger_segment_id to a value safe to store. `undefined`
 * (not in the body) → null (no change intent on create / leave as-is downstream).
 * `null` → null (explicit clear). A non-empty id MUST belong to ctx.workspaceId
 * (inv.2) — a foreign/unknown id returns the REJECT sentinel so the caller 400s.
 */
async function resolveTriggerSegmentId(
  pool: Pool,
  workspaceId: string,
  raw: unknown,
): Promise<string | null | typeof REJECT> {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return REJECT;
  const q = scopedQuery(workspaceId, 'SELECT 1 FROM segments WHERE id = $1', [raw]);
  const { rowCount } = await pool.query(q.text, q.values);
  return (rowCount ?? 0) > 0 ? raw : REJECT;
}

export const updateAutomation: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const id = req.params.id!;
  if (b.definition !== undefined) {
    const invalid = await validateDefinitionOr400(pool, ctx.workspaceId, b.definition); // typed 400, never a 500
    if (invalid) return invalid;
  }
  const desc = parseDescription(b.description);
  if ('error' in desc) return ok({ error: desc.error }, 400);
  // Re-entry policy: a row field (not drafted) — it takes effect on the next entry.
  if (b.reentry !== undefined && !isReentryPolicy(b.reentry)) return ok({ error: REENTRY_ERROR }, 400);
  // The segment_entry trigger's segment is a AUTOMATION-ROW field. When the body
  // supplies trigger_segment_id it MUST resolve inside the token's workspace (inv.2)
  // — a foreign id is a 400, never silently stored. Absent → leave the column as-is.
  const setTriggerSegment = b.trigger_segment_id !== undefined;
  let triggerSegmentId: string | null = null;
  if (setTriggerSegment) {
    const resolved = await resolveTriggerSegmentId(pool, ctx.workspaceId, b.trigger_segment_id);
    if (resolved === REJECT) return ok({ error: 'trigger_segment_id not found in this workspace' }, 400);
    triggerSegmentId = resolved;
  }
  // topic_id moved to per-send-node config. The PATCH no longer
  // accepts or stores a automation-level topic_id; each send node's `topic_id`
  // travels inside `definition` and is validated by the publish gate.
  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE automations SET
       name = COALESCE($1, name),
       definition = CASE WHEN $3::boolean THEN $2::jsonb ELSE definition END,
       status = COALESCE($4, status),
       trigger_on = COALESCE($6, trigger_on),
       keep_while_in_segment = CASE WHEN $7::boolean THEN $8 ELSE keep_while_in_segment END,
       trigger_segment_id = CASE WHEN $9::boolean THEN $10 ELSE trigger_segment_id END,
       description = CASE WHEN $11::boolean THEN $12 ELSE description END,
       reentry = COALESCE($13, reentry)
     WHERE id = $5`,
    [
      b.name !== undefined ? String(b.name) : null,
      b.definition !== undefined ? JSON.stringify(b.definition) : null,
      b.definition !== undefined,
      b.status !== undefined ? String(b.status) : null,
      id,
      b.trigger_on === 'enter' || b.trigger_on === 'exit' ? b.trigger_on : null,
      b.keep_while_in_segment !== undefined,
      (b.keep_while_in_segment ?? null) as string | null,
      setTriggerSegment,
      triggerSegmentId,
      desc.value !== undefined,
      desc.value ?? null,
      isReentryPolicy(b.reentry) ? b.reentry : null,
    ],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  return ok({ updated: rowCount ?? 0 });
};

/**
 * POST /automations/:id/send-nodes/:nodeId/attach-template — attach an email to a
 * automation SEND node by CLONING a library template into the node's own working copy
 * (kind='copy', source_template_id), exactly like the broadcast instance flow. The
 * clone copies the design + envelope columns (subject/sender_id/to_address/
 * from_selected) so a configured library template yields a sendable copy, and the
 * send node's `template_id` is repointed at the copy. Everything is scoped to the
 * TOKEN's workspace (ctx.workspaceId, NEVER the body — inv.2): the automation, the
 * node, and the SOURCE template must each resolve inside the workspace or it's a
 * 404 — a foreign template can never be cloned into this workspace.
 */
export const attachAutomationSendTemplate: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const nodeId = req.params.nodeId!;
  const b = asObject(req.body);
  const templateId = typeof b.template_id === 'string' ? b.template_id.trim() : '';
  if (!templateId) return ok({ error: 'template_id required' }, 400);

  // The automation must belong to the token's workspace (else 404 — inv.2). Attach is
  // a DRAFT-TIME edit: it operates on the working-copy draft when one exists (the
  // builder persists a draft before opening a send node's editor), else on the live
  // definition (backward-compatible for never-drafted automations). Writing the
  // repointed node back into the DRAFT keeps the attached template in the copy the
  // publish gate reads (draft ?? live) — a stale template-less draft used to shadow
  // a live-only write and silently drop the attachment.
  const campRows = await pool.query<{ definition: AutomationDefinition; draft_definition: AutomationDefinition | null }>(
    'SELECT definition, draft_definition FROM automations WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, id],
  );
  if (!campRows.rows[0]) return ok({ error: 'not found' }, 404);
  const onDraft = campRows.rows[0].draft_definition !== null;
  const def = campRows.rows[0].draft_definition ?? campRows.rows[0].definition;
  const node = def.nodes?.[nodeId] as { type?: string; kind?: string } | undefined;
  if (!node || node.type !== 'action' || node.kind !== 'send') {
    return ok({ error: 'not found' }, 404);
  }

  // Clone the SOURCE template (scoped to this workspace → cross-workspace refusal)
  // into a working copy (kind='copy'), the shared cloneEmailTemplate helper.
  const copy = await cloneEmailTemplate(pool, ctx.workspaceId, templateId);
  if (!copy) return ok({ error: 'not found' }, 404); // source not in this workspace
  const copyId = copy.id;

  // Repoint the send node's template_id at the copy and persist the definition.
  const nextDef: AutomationDefinition = {
    ...def,
    nodes: { ...def.nodes, [nodeId]: { ...def.nodes[nodeId], template_id: copyId } as never },
  };
  const uq = scopedQuery(
    ctx.workspaceId,
    onDraft
      ? 'UPDATE automations SET draft_definition = $1::jsonb WHERE id = $2'
      : 'UPDATE automations SET definition = $1::jsonb WHERE id = $2',
    [JSON.stringify(nextDef), id],
  );
  await pool.query(uq.text, uq.values);
  return ok({ template: { id: copyId } }, 201);
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How many recent "would have triggered" customers a test send offers. */
const TEST_SEND_CANDIDATES = 10;
/** How far back an event trigger scans before applying its payload filter in memory. */
const TEST_SEND_EVENT_SCAN = 1000;

/**
 * GET /automations/:id/test-send/candidates — the last 10 customers the automation's
 * DRAFT trigger would have enrolled, so a test send uses a real one without searching
 * (the automation is usually still being built, so nobody is actually enrolled).
 *
 *   event          → latest distinct profiles that fired the event AND pass its payload
 *                    filter, each carrying that event (its payload feeds {{event.*}})
 *   segment_entry  → last to enter — or exit, per the trigger direction — the segment
 *   profile        → newest created / most recently updated (per profileChange)
 *   manual         → most recently updated customers: a manual trigger has no history
 */
export const listTestSendCandidates: Handler = async (ctx, pool, req) => {
  const ws = ctx.workspaceId;
  const a = await pool.query<{
    definition: AutomationDefinition;
    draft_definition: AutomationDefinition | null;
    trigger_segment_id: string | null;
    trigger_on: string | null;
    draft_trigger_segment_id: string | null;
    draft_trigger_on: string | null;
  }>(
    `SELECT definition, draft_definition, trigger_segment_id, trigger_on, draft_trigger_segment_id, draft_trigger_on
       FROM automations WHERE workspace_id = $1 AND id = $2`,
    [ws, req.params.id!],
  );
  const row = a.rows[0];
  if (!row) return ok({ error: 'not found' }, 404);
  const onDraft = row.draft_definition !== null;
  const def = row.draft_definition ?? row.definition;
  const trigger = (def.nodes?.[def.startNode] ?? {}) as {
    kind?: string;
    eventType?: string;
    filter?: unknown;
    profileChange?: string;
  };
  const kind = trigger.kind ?? 'manual';

  // (profile_id, at, event?) in order, newest first; profiles are joined afterwards.
  let picks: { profile_id: string; at: Date; event_id?: string; event_type?: string }[] = [];
  let segmentDirection: 'enter' | 'exit' | null = null;
  if (kind === 'event') {
    if (trigger.eventType) {
      const { rows } = await pool.query<{ event_id: string; profile_id: string; occurred_at: Date; payload: Record<string, unknown> }>(
        `SELECT event_id, profile_id, occurred_at, payload FROM events
          WHERE workspace_id = $1 AND type = $2 ORDER BY occurred_at DESC LIMIT ${TEST_SEND_EVENT_SCAN}`,
        [ws, trigger.eventType],
      );
      const seen = new Set<string>();
      for (const e of rows) {
        if (seen.has(e.profile_id)) continue;
        let matches = false;
        try {
          // The same in-memory filter enrollment applies, so the list is exactly who
          // WOULD have been enrolled.
          matches = evaluateEventPayloadFilter(trigger.filter as never, e.payload ?? {});
        } catch {
          matches = false;
        }
        if (!matches) continue;
        seen.add(e.profile_id);
        picks.push({ profile_id: e.profile_id, at: e.occurred_at, event_id: e.event_id, event_type: trigger.eventType });
        if (picks.length >= TEST_SEND_CANDIDATES) break;
      }
    }
  } else if (kind === 'segment_entry') {
    const segmentId = onDraft ? row.draft_trigger_segment_id : row.trigger_segment_id;
    const direction = (onDraft ? row.draft_trigger_on : row.trigger_on) ?? row.trigger_on;
    if (segmentId) {
      // Entry also counts a current membership's entered_at: a hand-picked or
      // imported member joins without a change-log row.
      const exit = direction === 'exit';
      segmentDirection = exit ? 'exit' : 'enter';
      const { rows } = await pool.query<{ profile_id: string; at: Date }>(
        `SELECT profile_id, max(at) AS at FROM (
           SELECT profile_id, occurred_at AS at FROM segment_change_log
            WHERE workspace_id = $1 AND segment_id = $2 AND action = $3
           ${exit ? '' : 'UNION ALL SELECT profile_id, entered_at FROM segment_memberships WHERE workspace_id = $1 AND segment_id = $2'}
         ) x GROUP BY profile_id ORDER BY at DESC LIMIT ${TEST_SEND_CANDIDATES}`,
        [ws, segmentId, exit ? 'exited' : 'entered'],
      );
      picks = rows;
    }
  } else {
    const created = kind === 'profile' && trigger.profileChange === 'created';
    const updatedOnly = kind === 'profile' && trigger.profileChange === 'updated';
    const { rows } = await pool.query<{ profile_id: string; at: Date }>(
      `SELECT id AS profile_id, ${created ? 'created_at' : 'updated_at'} AS at FROM profiles
        WHERE workspace_id = $1${updatedOnly ? ' AND updated_at > created_at' : ''}
        ORDER BY at DESC LIMIT ${TEST_SEND_CANDIDATES}`,
      [ws],
    );
    picks = rows;
  }

  const profiles = new Map<string, { email: string | null; phone: string | null }>();
  if (picks.length > 0) {
    const { rows } = await pool.query<{ id: string; email: string | null; phone: string | null }>(
      'SELECT id, email, phone FROM profiles WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
      [ws, picks.map((x) => x.profile_id)],
    );
    for (const r of rows) profiles.set(r.id, { email: r.email, phone: r.phone });
  }
  const candidates = picks
    .filter((x) => profiles.has(x.profile_id))
    .map((x) => ({ ...x, ...profiles.get(x.profile_id)! }));
  return ok({
    trigger: kind,
    ...(kind === 'profile' ? { profileChange: trigger.profileChange ?? 'any' } : {}),
    ...(segmentDirection ? { triggerOn: segmentDirection } : {}),
    candidates,
  });
};

/**
 * POST /automations/:id/send-nodes/:nodeId/test-send — QA a step's message with a
 * REAL customer's data, delivered to the person testing it.
 *
 * Body: `{ profile_id, event_id?, to? }`. `to` is an email for an email step
 * (default: the signed-in user's address) and a phone for an SMS/WhatsApp step
 * (required) — or up to MAX_TEST_RECIPIENTS of them, comma-separated. Every address
 * is validated before anything is sent; then each is sent and consent-checked on its
 * own, so one refusal never stops the rest. One recipient answers in the original
 * `{sent, to, …}` shape; several answer `{sent: <count>, requested, results[]}`.
 * The step is read from the DRAFT, since that is what is being edited.
 *
 * Writes NOTHING about the customer (no enrollment, outbox, messages_log or profile
 * change), so it never shows in their timeline or in any automation metric. The
 * only record is an `activity_log` row (source 'test_send', no profile_id). Consent
 * is judged on the TEST recipient; the email envelope + verified-domain gates still
 * apply, so a test proves the step can actually send.
 */
export const testSendAutomationStep: Handler = async (ctx, pool, req, deps) => {
  const id = req.params.id!;
  const nodeId = req.params.nodeId!;
  const ws = ctx.workspaceId;
  const b = asObject(req.body);
  const profileId = typeof b.profile_id === 'string' ? b.profile_id.trim() : '';
  if (!profileId) return ok({ error: 'Choose a customer to test with.' }, 400);
  const eventId = typeof b.event_id === 'string' && b.event_id.trim() ? b.event_id.trim() : null;
  const parsedTo = parseTestRecipients(b.to);
  if (!Array.isArray(parsedTo)) return ok({ error: parsedTo.error }, 400);

  const a = await pool.query<{ name: string; definition: unknown; draft_definition: unknown }>(
    'SELECT name, definition, draft_definition FROM automations WHERE workspace_id = $1 AND id = $2',
    [ws, id],
  );
  if (!a.rows[0]) return ok({ error: 'not found' }, 404);
  const step = findSendStep(a.rows[0].draft_definition ?? a.rows[0].definition, nodeId);
  if (step === 'missing') return ok({ error: 'not found' }, 404);
  if (step === 'not_send') return ok({ error: 'Only a send step can be test-sent.' }, 400);

  // The customer and their event, both scoped to this workspace (inv.2) — and the
  // event must be THIS customer's, or the render would mix two people's data.
  if (!UUID_RE.test(profileId) || (eventId && !UUID_RE.test(eventId))) return ok({ error: 'not found' }, 404);
  const p = await pool.query<{
    id: string;
    email: string | null;
    phone: string | null;
    external_id: string | null;
    email_status: string | null;
    created_at: Date;
    attributes: Record<string, unknown> | null;
  }>(
    'SELECT id, email, phone, external_id, email_status, created_at, attributes FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ws, profileId],
  );
  const profile = p.rows[0];
  if (!profile) return ok({ error: 'not found' }, 404);
  let eventPayload: unknown = null;
  let eventType: string | null = null;
  if (eventId) {
    const e = await pool.query<{ type: string; payload: unknown }>(
      'SELECT type, payload FROM events WHERE workspace_id = $1 AND profile_id = $2 AND event_id = $3',
      [ws, profileId, eventId],
    );
    if (!e.rows[0]) return ok({ error: 'not found' }, 404);
    eventPayload = e.rows[0].payload;
    eventType = e.rows[0].type;
  }
  const baseMerge = testSendMerge(profile, eventPayload);
  // `{{ return … }}` code sees the same customer + event; journey is empty (no enrollment).
  const testJs = makeTemplateJs({ customer: customerJsObject(profile), event: eventPayload ?? {}, journey: {} });
  const customerLabel = profile.email ?? profile.phone ?? profile.id;

  const logTestSend = async (medium: string, to: string, outcome: 'success' | 'skipped' | 'failed', note: string) => {
    const detail = `${a.rows[0]!.name} › ${nodeId}: test ${medium} to ${to} with ${customerLabel}'s data${
      eventType ? ` (event ${eventType})` : ''
    }${note ? ` — ${note}` : ''}`;
    await pool.query(
      `INSERT INTO activity_log (workspace_id, profile_id, source, type, outcome, detail)
       VALUES ($1, NULL, 'test_send', $2, $3, $4)`,
      [ws, medium, outcome, detail],
    );
  };

  type TestResult = { to: string; sent: boolean; reason?: string; error?: string } & Record<string, unknown>;
  // One recipient keeps the original response (502 on a provider failure); several
  // report each outcome, isolated, under `results`.
  const respond = (medium: string, results: TestResult[]) => {
    if (results.length === 1) return ok({ ...results[0]!, medium }, results[0]!.error ? 502 : 200);
    return ok({
      sent: results.filter((r) => r.sent).length,
      requested: results.length,
      medium,
      results,
      ...(results.some((r) => r.simulated) ? { simulated: true } : {}),
    });
  };

  // ── SMS / WhatsApp ───────────────────────────────────────────────────────────
  if (step.medium !== 'email') {
    if (!step.textBody.trim() && !step.waTemplate) return ok({ error: 'Add a message body to this step first.' }, 409);
    if (parsedTo.length === 0) return ok({ error: 'Enter the phone number to send the test to.' }, 400);
    const country = await defaultPhoneCountry(pool, ws);
    const phones: string[] = [];
    for (const raw of parsedTo) {
      const phone = normalizePhone(raw, country);
      if (!phone) return ok({ error: `'${raw}' is not a valid phone number.` }, 400);
      if (!phones.includes(phone)) phones.push(phone);
    }
    const st = await pool.query<{ status: string }>('SELECT status FROM workspaces WHERE id = $1', [ws]);
    if (st.rows[0]?.status !== 'active') return ok({ error: 'This workspace is not active, so it cannot send.' }, 409);
    const reader = {
      query: async <T = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
        const r = await pool.query(text, values ? [...values] : undefined);
        return { rows: r.rows as T[] };
      },
    };
    const cfg = await channelConfigForWorkspace(reader, ws, step.medium);
    const provider = resolveChannelProvider(step.medium, cfg ?? undefined, deps.channelHttp);
    const medium = step.medium;
    const waTemplate = step.waTemplate;
    const merge = baseMerge;
    const body = withTestPrefix(renderExpression(step.textBody, merge, testJs));

    const sendTextTest = async (phone: string): Promise<TestResult> => {
      // Consent is the TEST phone's: an opt-out on whoever owns that number blocks it.
      const o = await pool.query(
        `SELECT 1 FROM profiles pr JOIN channel_optouts co
            ON co.workspace_id = pr.workspace_id AND co.profile_id = pr.id AND co.medium_group = 'sms_whatsapp'
          WHERE pr.workspace_id = $1 AND pr.phone = $2`,
        [ws, phone],
      );
      const verdict = decideTransactionalText({ phone, optedOut: (o.rowCount ?? 0) > 0 });
      if (!verdict.send) {
        const reason = 'that number opted out of SMS/WhatsApp';
        await logTestSend(medium, phone, 'skipped', reason);
        return { sent: false, to: phone, reason };
      }
      try {
        await provider.send({
          to: phone,
          body,
          // An approved WhatsApp template has fixed wording, so the [TEST] prefix
          // cannot be added to it — only its parameters carry the customer's data.
          ...(waTemplate
            ? {
                template: {
                  name: waTemplate.name,
                  language: waTemplate.language,
                  bodyParams: waTemplate.params.map((x) => renderExpression(x, merge, testJs)),
                },
              }
            : {}),
        });
      } catch (e) {
        const error = e instanceof Error ? e.message : 'send failed';
        await logTestSend(medium, phone, 'failed', error);
        return { sent: false, to: phone, error };
      }
      await logTestSend(medium, phone, 'success', '');
      return { sent: true, to: phone, body, ...(waTemplate ? { template: waTemplate.name } : {}) };
    };

    const results: TestResult[] = [];
    for (const phone of phones) results.push(await sendTextTest(phone));
    return respond(medium, results);
  }

  // ── Email ────────────────────────────────────────────────────────────────────
  if (!step.templateId) return ok({ error: 'Design this step’s email first.' }, 409);
  const t = await pool.query<{ subject: string | null; compiled_html: string | null; sender_id: string | null }>(
    'SELECT subject, compiled_html, sender_id FROM email_templates WHERE workspace_id = $1 AND id = $2',
    [ws, step.templateId],
  );
  const tpl = t.rows[0];
  if (!tpl || !tpl.compiled_html) return ok({ error: 'Design this step’s email first.' }, 409);

  const { ses, mode, trusted } = await emailSenderForWorkspace(pool, ws, deps);
  // The same gates as a real send (sendBroadcast / the publish gate): Resend vouches
  // for its own From and domain; otherwise a named sender and a verified domain.
  let from = '';
  if (tpl.sender_id) {
    const s = await pool.query<{ name: string; email: string }>(
      'SELECT name, email FROM domain_senders WHERE workspace_id = $1 AND id = $2',
      [ws, tpl.sender_id],
    );
    if (s.rows[0]) from = `${s.rows[0].name} <${s.rows[0].email}>`;
  }
  if (!from && !trusted) {
    return ok({ error: 'Choose who the email is from — open the email and pick a sender (add one under Sending domains).' }, 409);
  }
  if (!tpl.subject || !tpl.subject.trim()) return ok({ error: 'Add a subject line to the email first.' }, 409);
  if (!trusted) {
    const vq = scopedQuery(ws, 'SELECT 1 FROM sending_domains WHERE verified = true');
    if (!(await pool.query(vq.text, vq.values)).rowCount) {
      return ok({ error: 'No verified sending domain. Verify one in Workspace settings → Sending domains first.' }, 409);
    }
  }

  const recipients = parsedTo.length ? parsedTo : [await resolveEmail(pool, ctx.userId)];
  for (const to of recipients) {
    if (!isEmailAddress(to)) return ok({ error: `'${to}' is not a valid email address.` }, 400);
  }

  // The unsubscribe link is the TESTED CUSTOMER's own preference-center link — what
  // they would really receive — so the tester can check where it leads. Opening it
  // changes nothing (GET only shows the page; a choice needs a POST), but SUBMITTING
  // it acts on that customer. No automation attribution, so it never counts in metrics.
  const base = process.env.LOCAL_APP_BASE_URL ?? `http://localhost:${process.env.LOCAL_API_PORT ?? '8787'}`;
  const unsubscribeUrl = profile.email
    ? buildUnsubscribeUrl({
        baseUrl: `${base}/manage-subscription`,
        workspaceId: ws,
        email: profile.email,
        secret: unsubscribeLinkSecret(),
      })
    : null;
  const merge = testSendMerge(profile, eventPayload, unsubscribeUrl);
  const rendered = renderTransactional({ subject: tpl.subject, html: tpl.compiled_html }, merge, undefined, testJs);
  const subject = withTestPrefix(rendered.subject);
  const simulated = mode !== 'real';

  const sendEmailTest = async (to: string): Promise<TestResult> => {
    // Suppression, bounce and consent state of the TEST address — never the
    // customer's, who is not receiving anything.
    const r = await pool.query<{ email_status: string | null; reason: string | null }>(
      `SELECT pr.email_status, s.reason
         FROM (SELECT $2::citext AS email) x
         LEFT JOIN profiles pr ON pr.workspace_id = $1 AND pr.email = x.email
         LEFT JOIN suppressions s ON s.workspace_id = $1 AND s.email = x.email`,
      [ws, to],
    );
    const verdict = decideTransactionalSend(
      { email: to, suppressionReason: r.rows[0]?.reason ?? null, emailStatus: r.rows[0]?.email_status ?? null },
    );
    if (!verdict.send) {
      // The shared decision speaks to API callers; say it in the app's words.
      const reason = r.rows[0]?.reason === 'unsubscribe' ? 'that address unsubscribed from this workspace’s email' : verdict.reason;
      await logTestSend('email', to, 'skipped', reason);
      return { sent: false, to, reason };
    }

    try {
      // No List-Unsubscribe header and no tracking: both would be the customer's.
      await ses.sendEmail({ from, to, subject, html: rendered.html, messageId: randomUUID() });
    } catch (e) {
      const error = e instanceof Error ? e.message : 'send failed';
      await logTestSend('email', to, 'failed', error);
      return { sent: false, to, error };
    }
    await logTestSend('email', to, 'success', simulated ? 'simulated, no email provider connected' : '');
    return { sent: true, to, subject, ...(simulated ? { simulated: true } : {}) };
  };

  const results: TestResult[] = [];
  for (const to of recipients) results.push(await sendEmailTest(to));
  return respond('email', results);
};

/**
 * The shared PUBLISH GATE (§9B/§10) over a automation DEFINITION: validate the graph
 * (typed 400), then mirror sendBroadcast's ORDERED per-send-node 409s (sender_id →
 * to_address → subject) naming the offending node, THEN the verified-domain gate.
 * A automation with no send node is ungated. Returns a HandlerResponse to short-
 * circuit on the FIRST failure, or null when the definition is publishable.
 * Workspace-scoped: each referenced copy must resolve inside ctx.workspaceId
 * (a foreign copy never satisfies the gate — inv.2). Reused by BOTH activate and
 * publish so the two flows gate identically.
 */
async function runAutomationPublishGate(
  workspaceId: string,
  pool: Pool,
  def: AutomationDefinition,
): Promise<HandlerResponse | null> {
  // The stored/draft definition must be structurally valid (and the trigger
  // complete — an event trigger missing eventType is rejected here) BEFORE the
  // envelope gate. A malformed graph is a TYPED 400 (never a 500).
  const invalid = await validateDefinitionOr400(pool, workspaceId, def);
  if (invalid) return invalid;

  // Load each send node's copy envelope (scoped) → compute the ordered gaps. A copy
  // from another workspace never resolves here, so it can never satisfy the gate.
  // Paused steps never send, so they need no envelope and no verified domain.
  const skipped = skippedSteps(def);
  const sendTemplateIds = Object.entries(def.nodes ?? {})
    .filter(([nodeId]) => !skipped.has(nodeId))
    .map(([, n]) => n as { type?: string; kind?: string; template_id?: string })
    .filter((n) => n.type === 'action' && n.kind === 'send')
    .map((n) => n.template_id)
    .filter((t): t is string => typeof t === 'string' && t.length > 0);

  const envelopes: Record<string, { sender_id: string | null; to_address: string | null; subject: string | null }> = {};
  if (sendTemplateIds.length > 0) {
    const eq = scopedQuery(
      workspaceId,
      'SELECT id, sender_id, to_address, subject FROM email_templates WHERE id = ANY($1::uuid[])',
      [sendTemplateIds],
    );
    const { rows } = await pool.query<{ id: string; sender_id: string | null; to_address: string | null; subject: string | null }>(eq.text, eq.values);
    for (const r of rows) envelopes[r.id] = { sender_id: r.sender_id, to_address: r.to_address, subject: r.subject };
  }

  const gaps = collectSendNodeEnvelopeGaps(def, envelopes);
  if (gaps.length > 0) {
    const g = gaps[0]!; // the FIRST incomplete send node (BFS order)
    const msg =
      g.missing === 'sender'
        ? `Choose who the email is from on the "${g.nodeId}" send step — open its email and pick a sender (add one under Sending domains).`
        : g.missing === 'to'
          ? `Set the To field on the "${g.nodeId}" send step's email before activating.`
          : `Add a subject line to the "${g.nodeId}" send step's email before activating.`;
    // Machine-usable shape so the SPA renders the reason against the offending node.
    return ok({ error: msg, node: g.nodeId, missing: g.missing }, 409);
  }

  // Verified-domain gate runs AFTER the per-node envelope checks (sendBroadcast
  // parity). Only required when the automation actually sends.
  if (sendTemplateIds.length > 0) {
    const vq = scopedQuery(workspaceId, 'SELECT 1 FROM sending_domains WHERE verified = true');
    const verified = await pool.query(vq.text, vq.values);
    if (!verified.rowCount) {
      return ok(
        { error: 'No verified sending domain. Verify one in Workspace settings → Sending domains before activating.', missing: 'verified_domain' },
        409,
      );
    }
  }
  return null;
}

/**
 * POST /automations/:id/activate — re-activate a automation IN PLACE (status →
 * 'active') with the shared SEND-NODE gate (§9B/§10), gating the automation's
 * current LIVE definition. Publishing (POST /automations/:id/publish) is the
 * draft→live flow; this remains a no-change re-activate (e.g. a paused automation
 * whose live definition is already complete). Everything is scoped to the token's
 * workspace (the automation + every referenced copy resolve inside ctx.workspaceId,
 * NEVER the body — inv.2).
 */
export const activateAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const campRows = await pool.query<{ definition: AutomationDefinition }>(
    'SELECT definition FROM automations WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, id],
  );
  if (!campRows.rows[0]) return ok({ error: 'not found' }, 404);

  const gate = await runAutomationPublishGate(ctx.workspaceId, pool, campRows.rows[0].definition);
  if (gate) return gate;

  const uq = scopedQuery(ctx.workspaceId, "UPDATE automations SET status = 'active' WHERE id = $1", [id]);
  const { rowCount } = await pool.query(uq.text, uq.values);
  return ok({ activated: rowCount ?? 0, status: 'active' });
};

/**
 * PUT /automations/:id/draft — the builder's AUTOSAVE target. Writes ONLY the
 * working-copy draft (draft_definition + draft_trigger_segment_id); it NEVER
 * touches the live definition / trigger_segment_id / status the runner reads.
 * Validates the draft graph (typed 400, no write). Workspace-scoped (the automation
 * must resolve inside ctx.workspaceId — a foreign id 404s; trigger_segment_id, if
 * supplied, must resolve inside the workspace too — inv.2).
 */
export const saveAutomationDraft: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const invalid = await validateDefinitionOr400(pool, ctx.workspaceId, b.definition); // a malformed draft is a TYPED 400
  if (invalid) return invalid;

  // A supplied draft trigger segment MUST resolve in the workspace (inv.2). Absent
  // → clear the draft trigger (the draft is a complete working copy of the trigger).
  const resolved = await resolveTriggerSegmentId(pool, ctx.workspaceId, b.trigger_segment_id);
  if (resolved === REJECT) return ok({ error: 'trigger_segment_id not found in this workspace' }, 400);

  // The trigger DIRECTION (enter|exit) is part of the draft working copy — default
  // 'enter' unless the builder explicitly stages 'exit' (fire on LEAVING the segment).
  const draftTriggerOn = b.trigger_on === 'exit' ? 'exit' : 'enter';

  // Each email step owns its OWN email copy. A duplicated step arrives pointing at
  // the original's copy, so editing one would silently edit both — split them here.
  const cur = await pool.query<{ definition: AutomationDefinition; draft_definition: AutomationDefinition | null }>(
    'SELECT definition, draft_definition FROM automations WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, id],
  );
  if (!cur.rows[0]) return ok({ error: 'not found' }, 404); // foreign / missing id (inv.2)
  const split = await separateSharedEmailCopies(
    pool,
    ctx.workspaceId,
    b.definition as AutomationDefinition,
    cur.rows[0].draft_definition ?? cur.rows[0].definition,
  );

  const q = scopedQuery(
    ctx.workspaceId,
    `UPDATE automations SET draft_definition = $1::jsonb, draft_trigger_segment_id = $2, draft_trigger_on = $3 WHERE id = $4`,
    [JSON.stringify(split.definition), resolved, draftTriggerOn, id],
  );
  const { rowCount } = await pool.query(q.text, q.values);
  if (!rowCount) return ok({ error: 'not found' }, 404); // foreign / missing id (inv.2)
  // `repointed` tells the builder to reload so its model carries the new copy ids.
  return ok({ updated: rowCount, ...(split.changed ? { repointed: true, definition: split.definition } : {}) });
};

/**
 * Give every email send step its OWN working copy. When several send nodes point
 * at the same copy (a duplicated step), the node that already held it in the
 * stored definition keeps it; each other node keeps the separate copy it held
 * before (if any), else gets a fresh clone of the shared one. Library templates
 * (kind 'library') are left alone — only working copies are split.
 */
async function separateSharedEmailCopies(
  pool: Pool,
  workspaceId: string,
  def: AutomationDefinition,
  stored: AutomationDefinition | null,
): Promise<{ definition: AutomationDefinition; changed: boolean }> {
  const tplOf = (d: AutomationDefinition | null, nodeId: string): string | undefined => {
    const n = d?.nodes?.[nodeId] as { type?: string; kind?: string; template_id?: unknown } | undefined;
    return n && n.type === 'action' && n.kind === 'send' && typeof n.template_id === 'string' ? n.template_id : undefined;
  };
  const groups = new Map<string, string[]>();
  for (const nodeId of Object.keys(def.nodes ?? {}).sort()) {
    const t = tplOf(def, nodeId);
    if (t) groups.set(t, [...(groups.get(t) ?? []), nodeId]);
  }
  const shared = [...groups.entries()].filter(([, ids]) => ids.length > 1);
  if (!shared.length) return { definition: def, changed: false };
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM email_templates WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND kind = 'copy'",
    [workspaceId, shared.map(([t]) => t)],
  );
  const copies = new Set(rows.map((r) => r.id));
  const nodes = { ...def.nodes };
  let changed = false;
  for (const [tpl, ids] of shared) {
    if (!copies.has(tpl)) continue;
    const owner = ids.find((n) => tplOf(stored, n) === tpl) ?? ids[0]!;
    for (const nodeId of ids) {
      if (nodeId === owner) continue;
      const own = tplOf(stored, nodeId);
      const target = own && own !== tpl ? own : (await cloneEmailTemplate(pool, workspaceId, tpl))?.id;
      if (!target) continue;
      nodes[nodeId] = { ...nodes[nodeId], template_id: target } as never;
      changed = true;
    }
  }
  return { definition: changed ? { ...def, nodes } : def, changed };
}

/**
 * POST /automations/:id/publish — promote the DRAFT to LIVE as an append-only
 * version snapshot (§9B builder). In ONE workspace-scoped tx: (a) take the draft
 * (draft_definition ?? definition) + draft trigger; (b) run the shared publish
 * gate on it (ordered per-node 409 / invalid-def 400); (c) compute the next
 * version number; INSERT a automation_versions snapshot (created_by=ctx.userId);
 * (d) set automations.definition/trigger_segment_id = the published values,
 * active_version_id = the new version, status = 'active', and CLEAR the draft;
 * (e) if scope==='backfill' AND the published trigger is segment_entry with a
 * trigger_segment_id, enroll the CURRENT segment members (reuse
 * enrollSegmentSnapshot, ON CONFLICT 'once', workspace-scoped) on the SAME client
 * so the freshly-set status='active' is visible. Returns { version, name, enrolled }.
 * Workspace-scoped: the automation must resolve inside ctx.workspaceId (inv.2).
 */
export const publishAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const scope = b.scope === 'backfill' ? 'backfill' : 'forward';

  // Read the automation + its draft (scoped → a foreign id 404s, inv.2).
  const sel = scopedQuery(
    ctx.workspaceId,
    `SELECT definition, draft_definition, trigger_segment_id, draft_trigger_segment_id,
            trigger_on, draft_trigger_on
     FROM automations WHERE id = $1`,
    [id],
  );
  const { rows } = await pool.query<{
    definition: AutomationDefinition;
    draft_definition: AutomationDefinition | null;
    trigger_segment_id: string | null;
    draft_trigger_segment_id: string | null;
    trigger_on: string | null;
    draft_trigger_on: string | null;
  }>(sel.text, sel.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);

  // The DRAFT is the source of truth to publish (falls back to live when there is
  // no unsaved draft → an idempotent re-publish of the current live definition).
  const hasDraft = rows[0].draft_definition !== null;
  const def = hasDraft ? (rows[0].draft_definition as AutomationDefinition) : rows[0].definition;
  const triggerSegmentId = hasDraft ? rows[0].draft_trigger_segment_id : rows[0].trigger_segment_id;
  // The trigger DIRECTION promotes with the draft (enter|exit); default 'enter'.
  const triggerOn =
    (hasDraft ? (rows[0].draft_trigger_on ?? rows[0].trigger_on) : rows[0].trigger_on) === 'exit'
      ? 'exit'
      : 'enter';

  // Gate BEFORE mutating anything (a failed gate leaves the draft + status intact).
  const gate = await runAutomationPublishGate(ctx.workspaceId, pool, def);
  if (gate) return gate;

  // Whether this publish backfills: scope=backfill AND a segment_entry trigger with
  // a segment. Forward / event / manual triggers never backfill.
  const startNode = (def.nodes ?? {})[def.startNode] as { type?: string; kind?: string } | undefined;
  const isSegmentEntry = startNode?.type === 'trigger' && startNode.kind === 'segment_entry';
  const shouldBackfill = scope === 'backfill' && isSegmentEntry && !!triggerSegmentId;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // (c) next version number for THIS automation (workspace-scoped).
    const verSel = await client.query<{ next: number }>(
      'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM automation_versions WHERE workspace_id = $1 AND automation_id = $2',
      [ctx.workspaceId, id],
    );
    const version = verSel.rows[0]!.next;
    const ins = await client.query<{ id: string }>(
      `INSERT INTO automation_versions (workspace_id, automation_id, version, name, definition, trigger_segment_id, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING id`,
      [ctx.workspaceId, id, version, name, JSON.stringify(def), triggerSegmentId, ctx.userId ?? null],
    );
    const versionId = ins.rows[0]!.id;

    // (d) promote draft→live, point active_version_id, activate, CLEAR the draft.
    await client.query(
      `UPDATE automations SET
         definition = $1::jsonb,
         trigger_segment_id = $2,
         trigger_on = $3,
         active_version_id = $4,
         status = 'active',
         draft_definition = NULL,
         draft_trigger_segment_id = NULL,
         draft_trigger_on = NULL,
         -- An automation still carrying the placeholder takes the version's name:
         -- the publish dialog is where people name it. A real name is never touched.
         name = CASE WHEN btrim(name) IN ('', $7) THEN $8 ELSE name END
       WHERE workspace_id = $5 AND id = $6`,
      [JSON.stringify(def), triggerSegmentId, triggerOn, versionId, ctx.workspaceId, id, UNTITLED_AUTOMATION_NAME, name],
    );

    // People waiting on a step that is now paused move on at the next sweep instead of
    // sitting out a wait that no longer exists.
    await client.query(
      `UPDATE automation_enrollments SET next_run_at = now()
        WHERE workspace_id = $1 AND automation_id = $2 AND status = 'active'
          AND next_run_at > now() AND current_node = ANY($3::text[])`,
      [ctx.workspaceId, id, [...skippedSteps(def).keys()]],
    );

    // (e) backfill on the SAME client so the just-set status='active' is visible to
    // enrollSegmentSnapshot's loadStartNode (which requires status='active').
    let enrolled = 0;
    if (shouldBackfill) {
      const res = await enrollSegmentSnapshot(enrollDepsOnClient(client), {
        workspaceId: ctx.workspaceId,
        automationId: id,
        segmentId: triggerSegmentId,
      });
      enrolled = res.enrolled;
    }

    await client.query('COMMIT');
    return ok({ version, name, enrolled });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
};

/**
 * GET /automations/:id/versions — the automation's append-only published-version
 * history, newest first, with is_active (== automations.active_version_id).
 * Workspace-scoped: a foreign automation id 404s (inv.2).
 */
export const listAutomationVersions: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const cSel = scopedQuery(ctx.workspaceId, 'SELECT active_version_id FROM automations WHERE id = $1', [id]);
  const camp = await pool.query<{ active_version_id: string | null }>(cSel.text, cSel.values);
  if (!camp.rows[0]) return ok({ error: 'not found' }, 404);
  const activeId = camp.rows[0].active_version_id;

  // ORDER BY is appended AFTER scopedQuery builds the WHERE (scopedQuery wraps the
  // fragment's WHERE in parens, so an inline ORDER BY would land inside them).
  const q = scopedQuery(
    ctx.workspaceId,
    `SELECT id, version, name, created_at, created_by
     FROM automation_versions WHERE automation_id = $1`,
    [id],
  );
  const { rows } = await pool.query<{ id: string; version: number; name: string; created_at: string; created_by: string | null }>(
    `${q.text} ORDER BY version DESC`,
    q.values,
  );
  const versions = rows.map((r) => ({ ...r, is_active: r.id === activeId }));
  return ok({ versions });
};

/**
 * POST /automations/:id/revert — load a prior version's snapshot INTO the draft
 * (append-only history: revert NEVER destroys; the user then Saves/publishes to
 * make it live). Sets draft_definition + draft_trigger_segment_id from the version;
 * the LIVE definition is UNTOUCHED. The version must belong to THIS automation in the
 * token's workspace (else 404 — inv.2; workspace_id never from the body). Returns
 * the loaded draft.
 */
export const revertAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const versionId = typeof b.version_id === 'string' ? b.version_id.trim() : '';
  if (!versionId) return ok({ error: 'version_id required' }, 400);

  // The version must belong to THIS automation AND this workspace (inv.2).
  const vSel = scopedQuery(
    ctx.workspaceId,
    'SELECT definition, trigger_segment_id FROM automation_versions WHERE id = $1 AND automation_id = $2',
    [versionId, id],
  );
  const v = await pool.query<{ definition: AutomationDefinition; trigger_segment_id: string | null }>(vSel.text, vSel.values);
  if (!v.rows[0]) return ok({ error: 'not found' }, 404);

  // Reverting to the version that is ALREADY live is a no-op (the UI hides Revert
  // on the active row; this is defense-in-depth). 409 rather than silently writing.
  const cSel = scopedQuery(ctx.workspaceId, 'SELECT active_version_id FROM automations WHERE id = $1', [id]);
  const camp = await pool.query<{ active_version_id: string | null }>(cSel.text, cSel.values);
  if (!camp.rows[0]) return ok({ error: 'not found' }, 404); // foreign automation id (inv.2)
  if (camp.rows[0].active_version_id === versionId) {
    return ok({ error: "That version is already live — there's nothing to revert to." }, 409);
  }

  const upd = scopedQuery(
    ctx.workspaceId,
    'UPDATE automations SET draft_definition = $1::jsonb, draft_trigger_segment_id = $2 WHERE id = $3',
    [JSON.stringify(v.rows[0].definition), v.rows[0].trigger_segment_id, id],
  );
  const { rowCount } = await pool.query(upd.text, upd.values);
  if (!rowCount) return ok({ error: 'not found' }, 404); // foreign automation id (inv.2)
  return ok({ definition: v.rows[0].definition, trigger_segment_id: v.rows[0].trigger_segment_id });
};

/** PATCH /automations/:id/versions/:versionId — rename a published version (fix a wrong
 *  name). Only the NAME changes: versions stay append-only snapshots. */
export const renameAutomationVersion: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const upd = scopedQuery(
    ctx.workspaceId,
    'UPDATE automation_versions SET name = $1 WHERE id = $2 AND automation_id = $3',
    [name, req.params.versionId!, req.params.id!],
  );
  const { rowCount } = await pool.query(upd.text, upd.values);
  if (!rowCount) return ok({ error: 'not found' }, 404); // foreign automation/version (inv.2)
  return ok({ name });
};

/**
 * POST /automations/:id/enroll — MANUAL/API enrollment (§9B). Enrolls EITHER a
 * single profile (`profile_id`) OR a point-in-time SEGMENT SNAPSHOT (`segment_id`)
 * at the automation's start node. Exactly one target is required. Everything is
 * scoped to the TOKEN's workspace (ctx.workspaceId, NEVER the body — inv.2): the
 * automation, the profile, and the segment must each resolve INSIDE ctx.workspaceId
 * or it's a 404 (a foreign id never enrolls another tenant). Idempotent — the
 * 'once' policy (ON CONFLICT (automation_id, profile_id) DO NOTHING) makes a re-run
 * insert no duplicates. Reuses the automation-runner enroll cores.
 */
export const enrollIntoAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const profileId = typeof b.profile_id === 'string' ? b.profile_id.trim() : '';
  const segmentId = typeof b.segment_id === 'string' ? b.segment_id.trim() : '';
  const hasProfile = b.profile_id !== undefined && b.profile_id !== null;
  const hasSegment = b.segment_id !== undefined && b.segment_id !== null;

  // Input contract: exactly ONE target, well-formed — rejected BEFORE any DB op.
  if (hasProfile === hasSegment) {
    return ok({ error: 'exactly one of profile_id or segment_id is required' }, 400);
  }
  if (hasProfile && !profileId) return ok({ error: 'profile_id must be a non-empty string' }, 400);
  if (hasSegment && !segmentId) return ok({ error: 'segment_id must be a non-empty string' }, 400);

  // The automation must belong to the token's workspace (else 404 — inv.2).
  const st = await pool.query<{ status: string }>('SELECT status FROM automations WHERE workspace_id = $1 AND id = $2', [
    ctx.workspaceId,
    id,
  ]);
  if (!st.rows[0]) return ok({ error: 'not found' }, 404);
  // Only a live automation enrolls (the runner refuses anything else). Say what to do
  // rather than letting the enroll core throw.
  const status = st.rows[0].status;
  if (status !== 'active') {
    return ok(
      {
        error:
          status === 'paused'
            ? 'This automation is paused — resume it before enrolling people.'
            : status === 'archived'
              ? 'This automation is archived, so it can’t take new people.'
              : 'Publish this automation before enrolling people.',
      },
      409,
    );
  }

  // The 'once' policy makes a repeat a silent no-op, so count real inserts: report
  // who is new and who was ALREADY in it, instead of claiming everyone was enrolled.
  const countEnrolled = async (): Promise<number> =>
    (
      await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM automation_enrollments WHERE workspace_id = $1 AND automation_id = $2',
        [ctx.workspaceId, id],
      )
    ).rows[0]!.n;

  const deps = enrollDepsOnPool(pool);
  let targeted: number;
  const before = await countEnrolled();
  if (hasProfile) {
    // The profile must exist in THIS workspace (mirrors sendProfileEvent).
    if (!UUID_RE.test(profileId)) return ok({ error: 'not found' }, 404);
    const present = await pool.query('SELECT 1 FROM profiles WHERE workspace_id = $1 AND id = $2', [ctx.workspaceId, profileId]);
    if (!present.rowCount) return ok({ error: 'not found' }, 404);
    targeted = (await enrollProfileManually(deps, { workspaceId: ctx.workspaceId, automationId: id, profileId })).enrolled;
  } else {
    // segment snapshot: the segment must exist in THIS workspace.
    if (!UUID_RE.test(segmentId)) return ok({ error: 'not found' }, 404);
    const seg = await pool.query('SELECT 1 FROM segments WHERE workspace_id = $1 AND id = $2', [ctx.workspaceId, segmentId]);
    if (!seg.rowCount) return ok({ error: 'not found' }, 404);
    targeted = (await enrollSegmentSnapshot(deps, { workspaceId: ctx.workspaceId, automationId: id, segmentId })).enrolled;
  }
  const enrolled = (await countEnrolled()) - before;
  return ok({ enrolled, already: Math.max(0, targeted - enrolled) });
};

/**
 * GET /automations/:id/enrollments — the profiles that have passed through THIS
 * automation (the Journeys tab). Joins automation_enrollments → profiles for the
 * email, newest-enrolled first, capped to 200. Everything is scoped to the
 * TOKEN's workspace (ctx.workspaceId, NEVER a body/query workspace_id — inv.1/
 * inv.2): a automation in another workspace 404s and the enrollment + profile rows
 * are both bound to ctx.workspaceId so a foreign id never surfaces another
 * tenant's people. Capability-gated (manage_content, routes.ts).
 */
export const listAutomationEnrollments: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  // The automation must belong to the token's workspace (else 404 — inv.2).
  if (!(await ownsResource(pool, ctx.workspaceId, 'automations', id))) {
    return ok({ error: 'not found' }, 404);
  }
  // Both the enrollment and the joined profile are pinned to ctx.workspaceId so a
  // cross-tenant profile can never appear (the FK is intra-workspace, but scope it
  // explicitly — RLS is bypassed by the service role, inv.1).
  const { rows } = await pool.query<{
    id: string;
    profile_id: string;
    email: string | null;
    phone: string | null;
    status: string;
    current_node: string;
    enrolled_at: string;
    updated_at: string;
    exit_reason: string | null;
    restarts: number;
    entry: number;
  }>(
    `SELECT e.id, e.profile_id, p.email, p.phone, e.status, e.current_node, e.enrolled_at, e.updated_at,
            e.exit_reason, e.restarts, e.entry
     FROM automation_enrollments e
     JOIN profiles p ON p.id = e.profile_id AND p.workspace_id = e.workspace_id
     WHERE e.workspace_id = $1 AND e.automation_id = $2
       AND ($3::text IS NULL OR (e.current_node = $3 AND e.status = 'active'))
     ORDER BY e.enrolled_at DESC
     LIMIT 200`,
    // ?node=<step id> → only the people still on that step (the canvas count's list).
    [ctx.workspaceId, id, typeof req.query.node === 'string' && req.query.node ? req.query.node : null],
  );
  // Counts over EVERYONE (not just the 200 listed): how many are still in the journey,
  // and on which step each of them is parked — the builder shows these on the cards.
  const c = await pool.query<{ current_node: string; n: number }>(
    `SELECT current_node, count(*)::int AS n FROM automation_enrollments
      WHERE workspace_id = $1 AND automation_id = $2 AND status = 'active'
      GROUP BY current_node`,
    [ctx.workspaceId, id],
  );
  const activeByNode: Record<string, number> = {};
  let active = 0;
  for (const r of c.rows) {
    activeByNode[r.current_node] = r.n;
    active += r.n;
  }
  return ok({ enrollments: rows, active, activeByNode });
};

/**
 * POST /automations/:id/enrollments/:profileId/remove — take ONE person out of a journey
 * they are still in. Same effect as an exit rule firing: pending sends are cancelled, the
 * enrollment is `exited` with a reason, and the activity feed records it — in one tx.
 * Their enrollment row stays, so a 'once' automation keeps them from re-entering.
 * A person may be in it several times at once (re-entry policy): the body's
 * `enrollment_id` names which entry; without it, their most recent active one.
 */
export const removeFromAutomation: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const profileId = req.params.profileId!;
  const b = asObject(req.body);
  const enrollmentId = typeof b.enrollment_id === 'string' && b.enrollment_id ? b.enrollment_id : null;
  const sel = await pool.query<{ id: string; status: string; entry: number; name: string }>(
    `SELECT e.id, e.status, e.entry, a.name FROM automation_enrollments e
       JOIN automations a ON a.id = e.automation_id AND a.workspace_id = e.workspace_id
      WHERE e.workspace_id = $1 AND e.automation_id = $2 AND e.profile_id = $3
        AND ($4::uuid IS NULL OR e.id = $4::uuid)
      ORDER BY (e.status = 'active') DESC, e.entry DESC
      LIMIT 1`,
    [ctx.workspaceId, id, profileId, enrollmentId],
  );
  const row = sel.rows[0];
  if (!row) return ok({ error: 'not found' }, 404); // foreign automation/profile (inv.2)
  // Only someone still IN the journey can be taken out; a finished run is history.
  if (row.status !== 'active') return ok({ error: 'This person is no longer in the journey.' }, 409);
  await automationRunnerTx(pool, ctx.workspaceId, [
    buildCancelPendingAutomationOutbox(ctx.workspaceId, id, profileId, 'removed from automation', row.entry),
    buildExitEnrollment(ctx.workspaceId, row.id, 'Removed manually'),
    buildExitActivityInsert(ctx.workspaceId, profileId, 'exit', `Removed from "${row.name}" by a user`),
  ]);
  return ok({ removed: true });
};

/** DELETE /automations/:id/draft — throw the draft away; the builder goes back to live. */
export const discardAutomationDraft: Handler = async (ctx, pool, req) => {
  const upd = scopedQuery(
    ctx.workspaceId,
    `UPDATE automations SET draft_definition = NULL, draft_trigger_segment_id = NULL, draft_trigger_on = NULL
      WHERE id = $1 AND active_version_id IS NOT NULL`,
    [req.params.id!],
  );
  const { rowCount } = await pool.query(upd.text, upd.values);
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ discarded: true });
};

// ---------------------------------------------------------------------------
// profiles (manage_content)
// ---------------------------------------------------------------------------

/** The profile row shape returned by every profiles list/query path (alias `p`). */
const PROFILE_COLS = `p.id, p.external_id, p.email, p.phone, p.email_status, p.created_at,
                floor(extract(epoch from p.created_at) * 1000)::double precision AS created_at_unix, p.attributes,
                (p.attributes ->> 'unsubscribed' = 'true') AS unsubscribed,
                -- The most recent event, as ONE object so the page costs one extra
                -- index lookup per row rather than two. Covered by
                -- events_workspace_id_profile_id_occurred_at_idx, so it is a
                -- backwards index scan stopping at the first row.
                (SELECT jsonb_build_object('type', e.type, 'at', e.occurred_at)
                   FROM events e
                  WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.id
                  ORDER BY e.occurred_at DESC
                  LIMIT 1) AS last_event`;

/** Append a server-side text-search predicate (email/external_id ILIKE) to a profile WHERE,
 *  binding `%q%` as the next param. Returns the new WHERE text (unchanged when q is blank). */
function appendProfileSearch(q: string, whereText: string, values: unknown[]): string {
  if (!q) return whereText;
  values.push(`%${q}%`);
  return `${whereText} AND (p.email ILIKE $${values.length} OR p.phone ILIKE $${values.length} OR p.external_id ILIKE $${values.length})`;
}

/** Run one PAGE of a profile query (count + page) over `FROM <fromJoin> WHERE <whereText>`.
 *  Shared by every profiles path so paging/total/ordering are identical. */
async function runProfilePage(
  pool: Pool,
  p: ReturnType<typeof parsePageParams>,
  fromJoin: string,
  whereText: string,
  whereValues: unknown[],
): Promise<{ profiles: unknown[]; total: number }> {
  const pc = pageClause(p, whereValues.length + 1);
  const { rows } = await pool.query(
    `SELECT ${PROFILE_COLS} FROM ${fromJoin} WHERE ${whereText} ORDER BY p.created_at DESC${pc.text}`,
    [...whereValues, ...pc.values],
  );
  let total = rows.length;
  if (p.limit !== null) {
    const c = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${fromJoin} WHERE ${whereText}`, whereValues);
    total = c.rows[0]?.n ?? 0;
  }
  return { profiles: rows, total };
}

export const listProfiles: Handler = async (ctx, pool, req) => {
  // Numbered paging (default 50/page — profiles are never a dropdown so always bounded) +
  // server-side text search (?q, email/external_id) + optional ?segment_id membership filter.
  // Every path is workspace-scoped ($1) — a cross-workspace segment id surfaces nothing.
  const p = parsePageParams(req.query, 50);
  const segmentId = req.query.segment_id;
  if (segmentId) {
    const segQ = scopedQuery(ctx.workspaceId, 'SELECT definition FROM segments WHERE id = $1', [segmentId]);
    const seg = await pool.query(segQ.text, segQ.values);
    if (!seg.rows[0]) return ok({ profiles: [], ...pageMeta(p, 0) });
    const definition = (seg.rows[0].definition ?? null) as AstNode | null;

    if (definition) {
      // Dynamic: profiles currently matching the rule (compiler binds workspace_id at $1).
      const where = compileWhere(ctx.workspaceId, definition);
      const values = [...where.values];
      const whereText = appendProfileSearch(p.q, where.text, values);
      const res = await runProfilePage(pool, p, 'profiles p LEFT JOIN profile_features pf ON pf.profile_id = p.id', whereText, values);
      return ok({ profiles: res.profiles, ...pageMeta(p, res.total) });
    }
    // Manual (no rule): the materialized membership rows.
    const values: unknown[] = [ctx.workspaceId, segmentId];
    const whereText = appendProfileSearch(p.q, 'p.workspace_id = $1 AND sm.segment_id = $2', values);
    const res = await runProfilePage(
      pool,
      p,
      'profiles p JOIN segment_memberships sm ON sm.profile_id = p.id AND sm.workspace_id = p.workspace_id',
      whereText,
      values,
    );
    return ok({ profiles: res.profiles, ...pageMeta(p, res.total) });
  }
  // The whole workspace.
  const values: unknown[] = [ctx.workspaceId];
  const whereText = appendProfileSearch(p.q, 'p.workspace_id = $1', values);
  const res = await runProfilePage(pool, p, 'profiles p', whereText, values);
  return ok({ profiles: res.profiles, ...pageMeta(p, res.total) });
};

/**
 * POST /profiles/query — list profiles matching an AD-HOC rule (§8 AST), for on-the-fly
 * filtering in the Profiles screen. The rule is the SAME shape segments + broadcast
 * audiences use (attribute + event conditions AND segment-membership leaves under AND/OR).
 * It is validated (shape + workspace-owned segment refs, inv. 2), DYNAMIC referenced
 * segments are inlined LIVE (so "is a member of a dynamic segment" reflects who matches
 * NOW), then compiled via `compileWhere` (workspace_id = $1, inv. 6). A null/empty rule →
 * the whole workspace, newest-first. Returns the SAME profile shape as GET /profiles plus
 * the page rows + a `total` (aliased `size` for the filter panel's live "N matching" count).
 * Numbered paging via `page`/`limit` in the BODY (default 50/page); optional `q` text search.
 */
export const queryProfiles: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const definition = b.definition === undefined ? null : (b.definition as AstNode | null);
  const audErr = await validateAudienceRule(pool, ctx.workspaceId, definition);
  if (audErr) return ok({ error: audErr }, 400);
  // Paging/search come from the body (POST), not the query string.
  const p = parsePageParams({ limit: b.limit != null ? String(b.limit) : '', page: b.page != null ? String(b.page) : '', q: typeof b.q === 'string' ? b.q : '' }, 50);
  const where = compileWhere(ctx.workspaceId, await liveAudienceAst(pool, ctx.workspaceId, definition));
  const values = [...where.values];
  const whereText = appendProfileSearch(p.q, where.text, values);
  const res = await runProfilePage(pool, p, 'profiles p LEFT JOIN profile_features pf ON pf.profile_id = p.id', whereText, values);
  return ok({ profiles: res.profiles, size: res.total, ...pageMeta(p, res.total) });
};

/**
 * POST /profiles — manually create (or upsert) a profile in the active workspace.
 * external_id is the per-workspace unique key (required); email + attributes are
 * optional. New profiles seed unsubscribed=false; a re-create merges. Scoped to
 * the token's workspace in code (workspace_id NEVER from the body).
 */
export const createProfile: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  // IDENTITY (§7, extended): email AND/OR phone — each optional, at least one required.
  // Email casing follows the workspace lowercase policy; phone is normalized to E.164 with
  // the workspace default country. A bad phone with a valid email is dropped; a phone-only
  // bad number is rejected.
  const lower = await lowercaseEmailsEnabled(pool, ctx.workspaceId);
  const country = await defaultPhoneCountry(pool, ctx.workspaceId);
  const idres = resolveIdentity(
    { email: b.email, phone: b.phone },
    { defaultCountry: country, emailPolicy: (e) => applyEmailPolicy(e, lower) },
  );
  if (!idres.ok) return ok({ error: idres.error }, idres.status);
  const { email, phone } = idres.identity;
  const externalId = typeof b.external_id === 'string' && b.external_id.trim() ? b.external_id.trim() : null;
  // email/phone are RESERVED core fields, never dynamic attributes — strip them if a caller
  // put them in attributes.
  const attrs = stripReservedAttributes(
    b.attributes && typeof b.attributes === 'object' && !Array.isArray(b.attributes)
      ? (b.attributes as Record<string, unknown>)
      : {},
  );

  // Manual creation is a CREATE, not a silent merge: a taken email OR a taken phone is a
  // conflict the user must know about (never steal another profile's phone). Surface a 409
  // with the existing id so the UI can offer to open it instead.
  if (email) {
    const owner = await emailOwner(pool, ctx.workspaceId, email);
    if (owner) return ok({ error: `A profile with email ${email} already exists.`, profile_id: owner }, 409);
  }
  if (phone) {
    const owner = await phoneOwner(pool, ctx.workspaceId, phone);
    if (owner) return ok({ error: `A profile with phone ${phone} already exists.`, profile_id: owner }, 409);
  }

  // ONE transaction: the profile row + its features row + the activity entry +
  // profile-trigger enrollment. ON CONFLICT DO NOTHING (any unique key) makes the insert
  // race-safe; a lost race rolls forward to the 409 below.
  const created = await withTx(pool, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO profiles (workspace_id, email, phone, external_id, attributes)
       VALUES ($1, $2, $3, $4, '{"unsubscribed": false}'::jsonb || $5::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id, external_id, email, phone, email_status`,
      [ctx.workspaceId, email, phone, externalId, JSON.stringify(attrs)],
    );
    if (!rows[0]) return null; // race lost — a concurrent insert took the email/phone
    const profileId = (rows[0] as { id: string }).id;
    await client.query(
      `INSERT INTO profile_features (profile_id, workspace_id) VALUES ($1, $2)
       ON CONFLICT (profile_id) DO NOTHING`,
      [profileId, ctx.workspaceId],
    );
    await client.query(
      `INSERT INTO activity_log (workspace_id, profile_id, source, type, outcome, detail)
       VALUES ($1, $2, 'profile', 'profile_created', 'info', 'created manually')`,
      [ctx.workspaceId, profileId],
    );
    await enrollFromProfileChange(enrollDepsOnClient(client), {
      workspace_id: ctx.workspaceId,
      profile_id: profileId,
      change: 'created',
    });
    return rows[0];
  });
  if (!created) {
    const col = email ? 'email' : 'phone';
    const val = email ?? phone;
    const existing = await pool.query(`SELECT id FROM profiles WHERE workspace_id = $1 AND ${col} = $2`, [
      ctx.workspaceId,
      val,
    ]);
    return ok({ error: `A profile with that ${col} already exists.`, profile_id: existing.rows[0]?.id ?? null }, 409);
  }
  return ok({ profile: created }, 201);
};

/**
 * POST /profiles/import-csv — bulk upsert profiles parsed from a CSV (the client
 * splits the file; we receive typed rows). Email is the identity key (§7), so we
 * UPSERT on (workspace_id, email): a new email is created (seeded
 * unsubscribed=false), an existing one has its attributes MERGED (the existing
 * `unsubscribed` flag is preserved unless the CSV supplies it). Casing follows
 * the workspace lowercase_emails policy. Returns per-outcome counts + row errors.
 */
const IMPORT_ROW_CAP = 10000;
export const importProfilesCsv: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const rows = Array.isArray(b.rows) ? (b.rows as unknown[]) : [];
  if (rows.length === 0) return ok({ error: 'no rows to import' }, 400);
  if (rows.length > IMPORT_ROW_CAP) return ok({ error: `too many rows (max ${IMPORT_ROW_CAP})` }, 400);
  const lowercase = await lowercaseEmailsEnabled(pool, ctx.workspaceId);

  let created = 0;
  let updated = 0;
  const createdIds: string[] = [];
  const errors: Array<{ row: number; email: string; error: string }> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = asObject(rows[i]);
    const email = applyEmailPolicy(typeof r.email === 'string' ? r.email.trim() : '', lowercase);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      errors.push({ row: i + 1, email, error: 'invalid or missing email' });
      continue;
    }
    const externalId = typeof r.external_id === 'string' && r.external_id.trim() ? r.external_id.trim() : '';
    const attrs =
      r.attributes && typeof r.attributes === 'object' && !Array.isArray(r.attributes)
        ? (r.attributes as Record<string, unknown>)
        : {};
    try {
      const res = await pool.query<{ inserted: boolean; id: string }>(
        `INSERT INTO profiles (workspace_id, email, external_id, attributes)
         VALUES ($1, $2, NULLIF($3,''), '{"unsubscribed": false}'::jsonb || $4::jsonb)
         ON CONFLICT (workspace_id, email) DO UPDATE SET
           attributes = profiles.attributes || $4::jsonb,
           external_id = COALESCE(NULLIF($3,''), profiles.external_id),
           updated_at = now()
         RETURNING (xmax = 0) AS inserted, id`,
        [ctx.workspaceId, email, externalId, JSON.stringify(attrs)],
      );
      const row = res.rows[0]!;
      if (row.inserted) {
        created++;
        createdIds.push(row.id);
        await pool.query(
          `INSERT INTO profile_features (profile_id, workspace_id) VALUES ($1, $2)
           ON CONFLICT (profile_id) DO NOTHING`,
          [row.id, ctx.workspaceId],
        );
      } else {
        updated++;
      }
    } catch (e) {
      errors.push({ row: i + 1, email, error: (e as { message?: string }).message ?? 'insert failed' });
    }
  }
  // One summary row in the Activity log (a per-profile row would flood it on a
  // bulk import). Only when something actually landed.
  if (created > 0 || updated > 0) {
    await pool.query(
      `INSERT INTO activity_log (workspace_id, profile_id, source, type, outcome, detail)
       VALUES ($1, NULL, 'import', 'profiles_imported', 'info', $2)`,
      [ctx.workspaceId, `CSV import — ${created} created, ${updated} updated`],
    );
  }
  // PROFILE-TRIGGER ENROLLMENT (§9B): each IMPORTED (created) profile enrolls into
  // active profile-trigger automations whose profileChange is created/any. Idempotent
  // (ON CONFLICT 'once'). Workspace-scoped; per-profile so a slow automation-set read
  // per row is bounded by the import cap. (Updates via CSV merge are NOT treated as
  // an 'updated' profile-trigger event here — only first-time creation enrolls.)
  if (createdIds.length > 0) {
    const enrollDeps = enrollDepsOnPool(pool);
    for (const pid of createdIds) {
      await enrollFromProfileChange(enrollDeps, {
        workspace_id: ctx.workspaceId,
        profile_id: pid,
        change: 'created',
      });
    }
  }
  return ok({ created, updated, skipped: errors.length, total: rows.length, errors: errors.slice(0, 50) });
};

/**
 * GET /profiles/attribute-values?key=&q= — DISTINCT values for one attribute key
 * across the workspace's profiles, optionally filtered by a substring (q). Powers
 * the segment editor's value autosuggest. Workspace-scoped; capped at 30.
 */
export const listAttributeValues: Handler = async (ctx, pool, req) => {
  const key = String(req.query.key ?? '').trim();
  const q = String(req.query.q ?? '').trim();
  if (!key) return ok({ values: [] });
  const { rows } = await pool.query<{ v: string | null }>(
    `SELECT DISTINCT attributes ->> $2 AS v
       FROM profiles
      WHERE workspace_id = $1 AND attributes ->> $2 ILIKE $3
      ORDER BY v
      LIMIT 30`,
    [ctx.workspaceId, key, `%${q}%`],
  );
  return ok({ values: rows.map((r) => r.v).filter((v): v is string => v != null) });
};

/** GET /events/types?q= — DISTINCT event type names (workspace-scoped, cap 30). */
export const listEventTypes: Handler = async (ctx, pool, req) => {
  const q = String(req.query.q ?? '').trim();
  const { rows } = await pool.query<{ type: string }>(
    `SELECT DISTINCT type FROM events WHERE workspace_id = $1 AND type ILIKE $2 ORDER BY type LIMIT 30`,
    [ctx.workspaceId, `%${q}%`],
  );
  return ok({ values: rows.map((r) => r.type) });
};

/** GET /events/payload-keys?type=&q= — DISTINCT payload keys (optionally for one event type). */
export const listEventPayloadKeys: Handler = async (ctx, pool, req) => {
  const type = String(req.query.type ?? '').trim();
  const q = String(req.query.q ?? '').trim();
  const params: unknown[] = [ctx.workspaceId, `%${q}%`];
  let typeClause = '';
  if (type) {
    params.push(type);
    typeClause = `AND e.type = $${params.length}`;
  }
  const { rows } = await pool.query<{ k: string }>(
    `SELECT DISTINCT k FROM events e, jsonb_object_keys(e.payload) AS k
       WHERE e.workspace_id = $1 AND k ILIKE $2 ${typeClause}
       ORDER BY k LIMIT 30`,
    params,
  );
  return ok({ values: rows.map((r) => r.k) });
};

/** GET /events/payload-values?type=&key=&q= — DISTINCT values of one payload key. */
export const listEventPayloadValues: Handler = async (ctx, pool, req) => {
  const type = String(req.query.type ?? '').trim();
  const key = String(req.query.key ?? '').trim();
  const q = String(req.query.q ?? '').trim();
  if (!key) return ok({ values: [] });
  const params: unknown[] = [ctx.workspaceId, key, `%${q}%`];
  let typeClause = '';
  if (type) {
    params.push(type);
    typeClause = `AND type = $${params.length}`;
  }
  const { rows } = await pool.query<{ v: string | null }>(
    `SELECT DISTINCT payload ->> $2 AS v FROM events
       WHERE workspace_id = $1 AND payload ->> $2 ILIKE $3 ${typeClause}
       ORDER BY v LIMIT 30`,
    params,
  );
  return ok({ values: rows.map((r) => r.v).filter((v): v is string => v != null) });
};

/**
 * GET /profiles/attribute-keys — the DISTINCT attribute keys across the
 * workspace's profiles (powers the column picker exhaustively, not limited to a
 * loaded page). Scoped to the token's workspace; excludes the internal
 * `unsubscribed` flag.
 */
export const listAttributeKeys: Handler = async (ctx, pool) => {
  const { rows } = await pool.query<{ key: string }>(
    `SELECT DISTINCT key
       FROM profiles p, jsonb_object_keys(p.attributes) AS key
      WHERE p.workspace_id = $1
      ORDER BY key`,
    [ctx.workspaceId],
  );
  return ok({ keys: rows.map((r) => r.key).filter((k) => k !== 'unsubscribed') });
};

export const getProfile: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const q = scopedQuery(
    ctx.workspaceId,
    `SELECT id, external_id, email, phone, email_status, attributes, created_at, updated_at,
            floor(extract(epoch from created_at) * 1000)::double precision AS created_at_unix,
            floor(extract(epoch from updated_at) * 1000)::double precision AS updated_at_unix
       FROM profiles WHERE id = $1`,
    [id],
  );
  const { rows } = await pool.query(q.text, q.values);
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  // Rolling aggregates for the detail header (workspace-scoped). Absent until the
  // processor has computed features for this profile — return nulls/zeros then.
  const f = await pool.query(
    `SELECT total_events, last_event_at, last_email_open_at, monetary_total
       FROM profile_features WHERE profile_id = $1 AND workspace_id = $2`,
    [id, ctx.workspaceId],
  );
  return ok({ profile: rows[0], features: f.rows[0] ?? null });
};

// email_status is the address DELIVERABILITY state (what the provider told us):
// active (good), bounced (hard bounce — address invalid), complained (marked
// spam). It is NOT consent — unsubscribe is the separate boolean attribute
// `unsubscribed`, which can be true in parallel with any deliverability state.
const EDITABLE_EMAIL_STATUS = new Set(['active', 'bounced', 'complained']);

/**
 * PATCH /profiles/:id — edit core fields + REPLACE the attributes object (§6).
 * Scoped to the token's workspace in code (workspace_id in the WHERE, NEVER the
 * body — CLAUDE.md inv.2); a cross-workspace id simply matches nothing → 404.
 */
export const updateProfile: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  // Email edits follow the workspace's lowercase_emails policy.
  // EMAIL edit: undefined = no change; '' (blank) = clear it; else validate + apply the
  // lowercase policy. Clearing is symmetric with phone so clearing BOTH trips the DB CHECK.
  let email: string | null = null;
  let clearEmail = false;
  if (b.email !== undefined) {
    const raw = String(b.email).trim();
    if (!raw) {
      clearEmail = true;
    } else {
      email = applyEmailPolicy(raw, await lowercaseEmailsEnabled(pool, ctx.workspaceId));
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return ok({ error: 'a valid email address is required' }, 400);
    }
  }
  // PHONE edit: undefined = no change; '' (blank) = clear it; else normalize to E.164 with
  // the workspace default country (a non-blank, un-normalizable phone → 400). The
  // "at least one identifier" invariant is enforced by the DB CHECK (surfaced as a 400).
  let phone: string | null = null;
  let phoneProvided = false;
  let clearPhone = false;
  if (b.phone !== undefined) {
    phoneProvided = true;
    const raw = String(b.phone).trim();
    if (!raw) {
      clearPhone = true;
    } else {
      const norm = normalizePhone(raw, await defaultPhoneCountry(pool, ctx.workspaceId));
      if (!norm) return ok({ error: 'a valid phone number is required' }, 400);
      phone = norm;
    }
  }
  const externalId = b.external_id !== undefined ? String(b.external_id) : null;
  const emailStatus = b.email_status !== undefined ? String(b.email_status) : null;
  if (emailStatus !== null && !EDITABLE_EMAIL_STATUS.has(emailStatus))
    return ok({ error: `invalid email_status: ${emailStatus}` }, 400);
  // attributes: full replacement when provided; must be a plain JSON object.
  const hasAttrs = b.attributes !== undefined;
  let attributes: string | null = null;
  if (hasAttrs) {
    const a = b.attributes;
    if (a === null || typeof a !== 'object' || Array.isArray(a))
      return ok({ error: 'attributes must be an object' }, 400);
    // email/phone are core fields, never dynamic attributes.
    attributes = JSON.stringify(stripReservedAttributes(a as Record<string, unknown>));
  }
  // ONE transaction: the UPDATE + suppression reconcile + activity entry +
  // profile-trigger enrollment, so a failure never leaves the suppression list or
  // enrollment out of sync with the edited profile. Email is unique per workspace —
  // changing it to one already in use raises 23505, which rolls the tx back and
  // surfaces a friendly 409. A cross-workspace id matches nothing → 404.
  const changed: string[] = [];
  if (b.email !== undefined) changed.push('email');
  if (phoneProvided) changed.push('phone');
  if (b.external_id !== undefined) changed.push('external_id');
  if (emailStatus !== null) changed.push('email_status');
  if (hasAttrs) changed.push('attributes');
  let outcome: { profile: Record<string, unknown> } | { notFound: true };
  try {
    outcome = await withTx(pool, async (client) => {
      const { rows } = await client.query(
        `UPDATE profiles SET
           email = CASE WHEN $10::boolean THEN NULL WHEN $1::text IS NOT NULL THEN $1::text ELSE email END,
           external_id = COALESCE($2, external_id),
           -- Changing the ADDRESS clears deliverability state earned by the OLD one.
           -- A bounce is a property of the address; a refusal is a property of the
           -- person. So 'bounced' resets to 'active' (the new address is unproven,
           -- not bad), while 'complained' deliberately persists — someone who
           -- reported spam has not consented just because their address changed.
           -- An explicit email_status in the request still wins.
           email_status = CASE
             WHEN $3::text IS NOT NULL THEN $3::text
             WHEN $1::text IS NOT NULL AND $1::text IS DISTINCT FROM email AND email_status = 'bounced' THEN 'active'
             ELSE email_status
           END,
           attributes = CASE WHEN $5::boolean THEN $4::jsonb ELSE attributes END,
           phone = CASE WHEN $8::boolean THEN NULL WHEN $9::text IS NOT NULL THEN $9::text ELSE phone END,
           updated_at = now()
         WHERE id = $6 AND workspace_id = $7
         RETURNING id, external_id, email, phone, email_status, attributes`,
        [email, externalId, emailStatus, attributes, hasAttrs, id, ctx.workspaceId, clearPhone, phone, clearEmail],
      );
      if (!rows[0]) return { notFound: true };
      // Reconcile the suppression list to the profile's new state (like the real
      // pipelines). A manual edit marking the address bounced/complained or
      // unsubscribed adds a source='manual' suppression; clearing those states
      // removes the consent/manual suppression (never a pipeline-written bounce).
      const updated = rows[0] as {
        email: string | null;
        email_status: string;
        attributes: Record<string, unknown> | null;
      };
      if (updated.email) {
        const unsub = updated.attributes?.unsubscribed === true || updated.attributes?.unsubscribed === 'true';
        const reason =
          unsub ? 'unsubscribe' : updated.email_status === 'bounced' ? 'hard_bounce' : updated.email_status === 'complained' ? 'complaint' : null;
        if (reason) {
          await client.query(
            `INSERT INTO suppressions (workspace_id, email, reason, source)
             VALUES ($1, $2, $3, 'manual') ON CONFLICT (workspace_id, email) DO NOTHING`,
            [ctx.workspaceId, updated.email, reason],
          );
        } else {
          await client.query(
            `DELETE FROM suppressions WHERE workspace_id = $1 AND email = $2 AND (reason = 'unsubscribe' OR source = 'manual')`,
            [ctx.workspaceId, updated.email],
          );
        }
      }
      // Record the edit in the workspace Activity log (NOT the behavioral `events`
      // table — that's producer-ingested + feeds segments). Names changed fields.
      await client.query(
        `INSERT INTO activity_log (workspace_id, profile_id, source, type, outcome, detail)
         VALUES ($1, $2, 'profile', 'profile_updated', 'info', $3)`,
        [ctx.workspaceId, id, changed.length ? `edited ${changed.join(', ')}` : 'edited'],
      );
      // PROFILE-TRIGGER ENROLLMENT (§9B): enroll into active profile-trigger
      // automations whose profileChange is updated/any (ON CONFLICT 'once'), on the
      // SAME tx client. Scoped; never trusts a body workspace_id.
      await enrollFromProfileChange(enrollDepsOnClient(client), {
        workspace_id: ctx.workspaceId,
        profile_id: id,
        change: 'updated',
      });
      return { profile: rows[0] };
    });
  } catch (e) {
    const code = (e as { code?: string; constraint?: string }).code;
    if (code === '23505') {
      const onPhone = (e as { constraint?: string }).constraint === 'profiles_workspace_phone_key';
      return ok(
        { error: onPhone ? `A profile with phone ${phone} already exists.` : `A profile with email ${email} already exists.` },
        409,
      );
    }
    if (code === '23514') {
      // the profiles_identity_present CHECK — clearing the last identifier.
      return ok({ error: 'A profile must keep at least an email or a phone.' }, 400);
    }
    throw e;
  }
  if ('notFound' in outcome) return ok({ error: 'not found' }, 404);
  return ok({ profile: outcome.profile });
};

/**
 * POST /profiles/:id/merge — merge `secondary_id` INTO `:id` (the lead/survivor),
 * then delete the secondary. In ONE workspace-scoped transaction:
 *   - reassign every row that references the secondary (events, email_events,
 *     messages_log, outbox, automation_enrollments, segment_change_log) to the lead,
 *   - move segment memberships to the lead (manual memberships now point at the
 *     survivor; conflicts dropped),
 *   - set the lead's attributes to the caller-resolved merged object,
 *   - set the lead's email and phone from the side the caller PICKED per field
 *     (`identity: {email, phone}`, each 'lead'|'secondary', default 'lead'). The
 *     values are read from the two rows, never taken from the body; the email
 *     carries its own email_status (a bounce belongs to the address),
 *   - RECOMPUTE the lead's rolling features from the merged events,
 *   - RE-EVALUATE the lead's dynamic_realtime segments (enter/exit + change_log),
 *   - delete the secondary profile.
 * Both ids must belong to the token's workspace (scoped in code).
 */
export const mergeProfiles: Handler = async (ctx, pool, req) => {
  const lead = req.params.id!;
  const b = asObject(req.body);
  const secondary = typeof b.secondary_id === 'string' ? b.secondary_id : '';
  if (!secondary || secondary === lead) return ok({ error: 'a different secondary_id is required' }, 400);
  const attrs =
    b.attributes && typeof b.attributes === 'object' && !Array.isArray(b.attributes)
      ? (b.attributes as Record<string, unknown>)
      : null;
  const identity = asObject(b.identity);
  const pickOf = (field: 'email' | 'phone'): 'lead' | 'secondary' | null => {
    const v = identity[field];
    if (v === undefined) return 'lead';
    return v === 'lead' || v === 'secondary' ? v : null;
  };
  const emailFrom = pickOf('email');
  const phoneFrom = pickOf('phone');
  if (!emailFrom || !phoneFrom) return ok({ error: "identity.email/phone must be 'lead' or 'secondary'" }, 400);

  const ws = ctx.workspaceId;
  const client = await pool.connect();
  try {
    // Both profiles must exist in THIS workspace.
    const { rows: present } = await client.query(
      'SELECT id, email, phone, email_status FROM profiles WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
      [ws, [lead, secondary]],
    );
    if (present.length !== 2) {
      client.release();
      return ok({ error: 'not found' }, 404);
    }
    type IdRow = { id: string; email: string | null; phone: string | null; email_status: string };
    const rowOf = (id: string) => (present as IdRow[]).find((r) => r.id === id)!;
    const emailRow = rowOf(emailFrom === 'lead' ? lead : secondary);
    const phoneRow = rowOf(phoneFrom === 'lead' ? lead : secondary);
    if (!emailRow.email && !phoneRow.phone) {
      client.release();
      return ok({ error: 'the merged profile needs an email or a phone' }, 400);
    }

    await client.query('BEGIN');
    const reassign = (table: string) =>
      client.query(`UPDATE ${table} SET profile_id = $2 WHERE workspace_id = $1 AND profile_id = $3`, [
        ws,
        lead,
        secondary,
      ]);
    // Plain reassigns (no per-profile uniqueness on these).
    await reassign('events');
    await reassign('email_events');
    await reassign('messages_log');
    await reassign('outbox');
    await reassign('segment_change_log');
    await reassign('activity_log'); // the merged-away profile's activity follows the survivor
    await reassign('whatsapp_conversations'); // unique by phone, not profile — a plain move
    await reassign('whatsapp_messages');
    // Memberships: UNIQUE(segment_id, profile_id) — move missing, drop the rest.
    await client.query(
      `INSERT INTO segment_memberships (segment_id, profile_id, workspace_id, source, entered_at)
       SELECT segment_id, $2, workspace_id, source, entered_at
         FROM segment_memberships WHERE workspace_id = $1 AND profile_id = $3
       ON CONFLICT (segment_id, profile_id) DO NOTHING`,
      [ws, lead, secondary],
    );
    await client.query('DELETE FROM segment_memberships WHERE workspace_id = $1 AND profile_id = $2', [
      ws,
      secondary,
    ]);
    // Automation enrollments: move the secondary's entries into automations the lead
    // was never in (keeping their entry numbers); drop the rest.
    await client.query(
      `INSERT INTO automation_enrollments
         (workspace_id, automation_id, profile_id, current_node, status, next_run_at, state, enrolled_at, updated_at,
          entry, restarts)
       SELECT s.workspace_id, s.automation_id, $2, s.current_node, s.status, s.next_run_at, s.state, s.enrolled_at, now(),
              s.entry, s.restarts
         FROM automation_enrollments s
        WHERE s.workspace_id = $1 AND s.profile_id = $3
          AND NOT EXISTS (SELECT 1 FROM automation_enrollments l
                           WHERE l.automation_id = s.automation_id AND l.profile_id = $2)
       ON CONFLICT (automation_id, profile_id, entry) DO NOTHING`,
      [ws, lead, secondary],
    );
    await client.query('DELETE FROM automation_enrollments WHERE workspace_id = $1 AND profile_id = $2', [
      ws,
      secondary,
    ]);

    // Lead attributes = caller-resolved merged set (else keep the lead's).
    if (attrs !== null) {
      await client.query(
        'UPDATE profiles SET attributes = $3::jsonb, updated_at = now() WHERE workspace_id = $1 AND id = $2',
        [ws, lead, JSON.stringify(attrs)],
      );
    }

    // Remove the secondary (features first — FK) BEFORE recompute/re-eval.
    await client.query('DELETE FROM profile_features WHERE workspace_id = $1 AND profile_id = $2', [ws, secondary]);
    await client.query('DELETE FROM profiles WHERE workspace_id = $1 AND id = $2', [ws, secondary]);

    // Identity AFTER the secondary is gone: email and phone are unique per
    // workspace, so taking the secondary's value would collide while it existed.
    await client.query(
      'UPDATE profiles SET email = $3, email_status = $4, phone = $5, updated_at = now() WHERE workspace_id = $1 AND id = $2',
      [ws, lead, emailRow.email, emailRow.email ? emailRow.email_status : 'active', phoneRow.phone],
    );

    // Recompute the lead's rolling features from ALL its (now-merged) events and
    // re-evaluate its realtime segments, in the SAME tx.
    await recomputeFeaturesAndSegments(client, ws, lead);

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    throw e;
  }
  client.release();

  const { rows } = await pool.query(
    'SELECT id, external_id, email, phone, email_status, attributes FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ws, lead],
  );
  return ok({ profile: rows[0] });
};

// Every table that carries a profile_id FK (§6). All are ON DELETE NO ACTION, so
// on a profile delete their rows MUST go first or Postgres blocks the delete.
// Keep this list in sync when a new profile-referencing table is added.
const PROFILE_CHILD_TABLES = [
  'events',
  'email_events',
  'messages_log',
  'outbox',
  'segment_change_log',
  'segment_memberships',
  'automation_enrollments',
  'topic_subscriptions',
  'channel_optouts',
  'tracked_opens',
  'activity_log',
  'profile_features',
  // Messages before conversations (a message references its conversation). A
  // message's stored media cascades with it; R2 copies are removed separately.
  'whatsapp_messages',
  'whatsapp_conversations',
] as const;

/**
 * DELETE /profiles/:id — HARD delete + FULL erasure (§6, GDPR right-to-be-forgotten).
 * Removes the profile AND every row that references it, PLUS the workspace
 * suppression keyed by its email (suppressions has no profile_id — it's
 * (workspace_id, email)). Because every child FK is ON DELETE NO ACTION, the
 * children are deleted first, all in ONE workspace-scoped transaction. Scoped to
 * the token's workspace in code (workspace_id in EVERY WHERE, NEVER the body,
 * inv.2); a cross-workspace / missing id matches nothing → 404.
 */
export const deleteProfile: Handler = async (ctx, pool, req, deps) => {
  const id = req.params.id!;
  const ws = ctx.workspaceId;
  // Confirm the profile is in THIS workspace and capture its email (for the
  // suppression erasure) BEFORE deleting anything.
  const found = await pool.query('SELECT email FROM profiles WHERE workspace_id = $1 AND id = $2', [ws, id]);
  if (!found.rows[0]) return ok({ error: 'not found' }, 404);
  const email = (found.rows[0] as { email: string | null }).email;
  // WhatsApp media held in the company's bucket must go too (full erasure). The keys
  // are read BEFORE the rows that name them are deleted.
  const mediaKeys = await pool.query<{ r2_key: string }>(
    `SELECT wm.r2_key FROM whatsapp_media wm JOIN whatsapp_messages m ON m.id = wm.message_id
      WHERE wm.workspace_id = $1 AND m.profile_id = $2 AND wm.storage = 'r2' AND wm.r2_key IS NOT NULL`,
    [ws, id],
  );

  await withTx(pool, async (client) => {
    for (const table of PROFILE_CHILD_TABLES) {
      await client.query(`DELETE FROM ${table} WHERE workspace_id = $1 AND profile_id = $2`, [ws, id]);
    }
    // Full erasure: drop the suppression for this email so the person is entirely
    // gone (their address isn't retained). Only when the profile had an email.
    if (email) {
      await client.query('DELETE FROM suppressions WHERE workspace_id = $1 AND email = $2', [ws, email]);
    }
    await client.query('DELETE FROM profiles WHERE workspace_id = $1 AND id = $2', [ws, id]);
  });
  if (mediaKeys.rows.length) {
    const storage = await r2StorageForWorkspace(pool, ws, deps.makeR2Storage);
    for (const { r2_key } of mediaKeys.rows) await storage?.del(r2_key).catch(() => {});
  }

  return ok({ deleted: 1 });
};

/**
 * Recompute a profile's rolling features from its events (mirrors the processor's
 * aggregates, §6) and re-evaluate its dynamic_realtime segments — both on the
 * given client so callers compose it into their OWN transaction. Shared by the
 * merge and the manual "send event" paths.
 */
export async function recomputeFeaturesAndSegments(client: PoolClient, ws: string, profileId: string): Promise<void> {
  await client.query(
    `WITH agg AS (
       SELECT count(*)::int AS total_events,
              max(occurred_at) AS last_event_at,
              max(occurred_at) FILTER (WHERE type = ANY($3::text[])) AS last_email_open_at,
              COALESCE(sum((payload->>'amount')::numeric) FILTER (WHERE type = ANY($4::text[])), 0) AS monetary_total
         FROM events WHERE workspace_id = $1 AND profile_id = $2
     ),
     cnt AS (
       SELECT COALESCE(jsonb_object_agg(type, c), '{}'::jsonb) AS counters
         FROM (SELECT type, count(*)::int c FROM events WHERE workspace_id = $1 AND profile_id = $2 GROUP BY type) t
     )
     INSERT INTO profile_features
       (profile_id, workspace_id, total_events, last_event_at, last_email_open_at, counters, monetary_total, updated_at)
     SELECT $2, $1, agg.total_events, agg.last_event_at, agg.last_email_open_at, cnt.counters, agg.monetary_total, now()
       FROM agg, cnt
     ON CONFLICT (profile_id) DO UPDATE SET
       total_events = EXCLUDED.total_events,
       last_event_at = EXCLUDED.last_event_at,
       last_email_open_at = EXCLUDED.last_email_open_at,
       counters = EXCLUDED.counters,
       monetary_total = EXCLUDED.monetary_total,
       updated_at = now()`,
    [ws, profileId, OPEN_EVENT_TYPES as readonly string[], PURCHASE_EVENT_TYPES as readonly string[]],
  );
  const evalRes = await evaluateRealtimeSegmentsForProfile(
    {
      reader: { query: (text, values) => client.query(text, values) },
      runInWorkspaceTx: async (_w, statements) => {
        for (const s of statements) await client.query(s.text, s.values);
      },
    },
    ws,
    profileId,
  );
  // SEGMENT-ENTRY ENROLLMENT (§9B): the membership change_log rows just written
  // above drive automation enrollment — fire enrollFromSegmentChange for each
  // entered/exited delta on the SAME tx client (no nested BEGIN/COMMIT). This is
  // the live hook: entering a automation's trigger segment really enrolls the
  // profile. Workspace-scoped; idempotent (ON CONFLICT 'once').
  const enrollDeps = enrollDepsOnClient(client);
  for (const delta of evalRes.deltas) {
    if (delta.action !== 'entered' && delta.action !== 'exited') continue;
    await enrollFromSegmentChange(enrollDeps, {
      workspace_id: ws,
      segment_id: delta.segmentId,
      profile_id: profileId,
      action: delta.action,
    });
  }
}

/**
 * Build EnrollDeps bound to a single tx client — so an enrollment write composes
 * into the CALLER's open transaction (no nested BEGIN/COMMIT) and every read/write
 * runs on the same connection. workspace_id scoping is in-code (every statement
 * binds workspace_id at $1; the asserted-scope tx runner lives in the automation-
 * runner — here we run on the open client directly).
 */
export function enrollDepsOnClient(client: PoolClient): EnrollDeps {
  return {
    reader: { query: (text, values) => client.query(text, values as unknown[]) as never },
    runInWorkspaceTx: async (_w, statements) => {
      for (const s of statements) await client.query(s.text, s.values);
    },
  };
}

/** Build EnrollDeps bound to the request POOL (own tx per statement-list). */
function enrollDepsOnPool(pool: Pool): EnrollDeps {
  return {
    reader: { query: (text, values) => pool.query(text, values as unknown[]) as never },
    runInWorkspaceTx: async (workspaceId, statements) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const s of statements) {
          // Defensive in-code scoping guard (service role bypasses RLS): every
          // statement must bind workspace_id at $1 (CLAUDE.md inv.1/2).
          if (s.values[0] !== workspaceId) throw new Error('enroll: statement not scoped to workspace');
          await client.query(s.text, s.values);
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

/**
 * POST /profiles/:id/events — manually record a SINGLE behavioral event "on the
 * profile's behalf": a caller-supplied `type` + JSON `payload`. It lands in the
 * same `events` table as ingested events, so it feeds segment rules, the profile
 * timeline, and the rolling features (recomputed + segments re-evaluated in one
 * workspace-scoped tx — exactly like ingestion). Scoped to the token's workspace.
 */
/**
 * GET /profiles/:id/subscription-link — the TOKENIZED "manage subscription" link
 * for this profile's email, built with the SAME secret + base the dispatcher uses
 * so it is byte-identical to what the recipient is emailed (and the
 * /manage-subscription handler will ACCEPT it). Workspace-scoped: a foreign/missing
 * id 404s; the email + workspace come from the DB row (never the client). A profile
 * with no email can't be linked (400).
 */
export const getSubscriptionLink: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const sel = scopedQuery(ctx.workspaceId, 'SELECT email FROM profiles WHERE id = $1', [id]);
  const { rows } = await pool.query<{ email: string | null }>(sel.text, sel.values);
  if (rows.length === 0) return ok({ error: 'not found' }, 404);
  const email = rows[0]!.email;
  if (!email) return ok({ error: 'this profile has no email' }, 400);

  const base = process.env.LOCAL_APP_BASE_URL ?? `http://localhost:${process.env.LOCAL_API_PORT ?? '8787'}`;
  // The compact self-contained `?t=` link — byte-identical to what the recipient
  // is emailed (so the /manage-subscription handler will ACCEPT it).
  const url = buildUnsubscribeUrl({
    baseUrl: `${base}/manage-subscription`,
    workspaceId: ctx.workspaceId,
    email,
    secret: unsubscribeLinkSecret(),
  });
  return ok({ url });
};

export const sendProfileEvent: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const type = typeof b.type === 'string' ? b.type.trim() : '';
  if (!type) return ok({ error: 'an event type is required' }, 400);
  // payload defaults to {}; reject a non-object (arrays included) so it stays a
  // JSON document we can index/merge on.
  let payload: Record<string, unknown> = {};
  if (b.payload !== undefined && b.payload !== null) {
    if (typeof b.payload !== 'object' || Array.isArray(b.payload)) {
      return ok({ error: 'payload must be a JSON object' }, 400);
    }
    payload = b.payload as Record<string, unknown>;
  }

  const ws = ctx.workspaceId;
  const client = await pool.connect();
  let eventId = '';
  try {
    // The profile must exist in THIS workspace (never another tenant's id).
    const present = await client.query('SELECT 1 FROM profiles WHERE workspace_id = $1 AND id = $2', [ws, id]);
    if (!present.rowCount) {
      client.release();
      return ok({ error: 'not found' }, 404);
    }
    await client.query('BEGIN');
    const ins = await client.query<{ event_id: string }>(
      `INSERT INTO events (event_id, workspace_id, profile_id, type, occurred_at, payload)
       VALUES (gen_random_uuid(), $1, $2, $3, now(), $4::jsonb) RETURNING event_id`,
      [ws, id, type, JSON.stringify(payload)],
    );
    eventId = ins.rows[0]!.event_id;
    await recomputeFeaturesAndSegments(client, ws, id);
    // EVENT-TRIGGER ENROLLMENT (§9B): the dev mirror of the processor hook — fires
    // at the SAME point segment re-eval does, on the SAME tx client (no nested
    // BEGIN/COMMIT). Enrolls the profile into active event-trigger automations whose
    // eventType (+ optional payload filter) matches this event; idempotent (ON
    // CONFLICT 'once'). Workspace-scoped; never trusts a body workspace_id.
    await enrollFromEvent(enrollDepsOnClient(client), {
      workspace_id: ws,
      profile_id: id,
      type,
      payload,
      event_id: eventId,
    });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    throw e;
  }
  client.release();
  return ok({ event: { event_id: eventId, type, payload } }, 201);
};

/** GET /profiles/:id/events — this profile's event history, newest first (scoped). */
export const listProfileEvents: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  // workspace_id + profile_id both scope the read; a cross-tenant profile id can
  // never surface another workspace's events (the workspace_id predicate fails).
  const { rows } = await pool.query(
    `SELECT event_id, type, occurred_at, received_at, payload
       FROM events
      WHERE workspace_id = $1 AND profile_id = $2
      ORDER BY occurred_at DESC
      LIMIT 200`,
    [ctx.workspaceId, id],
  );
  return ok({ events: rows });
};

/**
 * GET /profiles/:id/delivery — deliverability health for a profile (scoped):
 * email_status, current suppression (if any), the distinct-day soft-bounce count
 * since the last delivery, and recent delivery events (delivery/bounce/complaint).
 */
export const getProfileDelivery: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const p = await pool.query<{ email: string | null; email_status: string }>(
    'SELECT email, email_status FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ctx.workspaceId, id],
  );
  if (!p.rows[0]) return ok({ error: 'not found' }, 404);
  const email = p.rows[0].email;

  const supp = email
    ? await pool.query<{ reason: string; source: string | null; created_at: string }>(
        'SELECT reason, source, created_at FROM suppressions WHERE workspace_id = $1 AND email = $2',
        [ctx.workspaceId, email],
      )
    : { rows: [] as Array<{ reason: string; source: string | null; created_at: string }> };

  // Distinct UTC days with a soft bounce since the last successful delivery.
  const days = email
    ? await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM (
           SELECT DISTINCT (occurred_at AT TIME ZONE 'UTC')::date
             FROM email_events
            WHERE workspace_id = $1 AND type = 'bounce' AND sub_type = 'Transient'
              AND raw->>'recipient' = $2
              AND occurred_at > COALESCE(
                (SELECT max(occurred_at) FROM email_events
                  WHERE workspace_id = $1 AND type = 'delivery' AND raw->>'recipient' = $2),
                '-infinity'::timestamptz)
         ) t`,
        [ctx.workspaceId, email],
      )
    : { rows: [{ n: 0 }] };

  const events = await pool.query<{ type: string; sub_type: string | null; occurred_at: string }>(
    `SELECT type, sub_type, occurred_at
       FROM email_events
      WHERE workspace_id = $1 AND (profile_id = $2 OR raw->>'recipient' = $3)
      ORDER BY occurred_at DESC
      LIMIT 20`,
    [ctx.workspaceId, id, email],
  );

  // How many messages we actually HANDED to a provider. `email_events` is what the
  // provider told us AFTERWARDS, and the two are routinely different: a send shows
  // in the activity log while this list stays empty. Returning the count lets the
  // screen say which of the two is missing instead of implying something is wrong.
  const sends = await pool.query<{ n: number; last_at: string | null }>(
    `SELECT count(*)::int AS n, max(sent_at) AS last_at
       FROM messages_log
      WHERE workspace_id = $1 AND profile_id = $2 AND medium = 'email' AND status = 'sent'`,
    [ctx.workspaceId, id],
  );

  // EVERY message this person was sent, of any medium — the question "what have we
  // actually sent them?" is the one people come to this tab with, and the report
  // list above cannot answer it: a successful send reports nothing. Skips and
  // failures are included WITH their reason, since "why didn't they get it?" is the
  // same question from the other side.
  const messages = await pool.query<{
    id: string;
    sent_at: string;
    medium: string;
    status: string;
    reason: string | null;
    ses_message_id: string | null;
    cc_addresses: string[] | null;
    bcc_addresses: string[] | null;
    subject: string | null;
    template_key: string | null;
    link_hosts: string[] | null;
    broadcast_name: string | null;
    automation_name: string | null;
  }>(
    `SELECT m.id, m.sent_at, m.medium, m.status, m.reason, m.ses_message_id,
            m.cc_addresses, m.bcc_addresses, m.subject, m.template_key, m.link_hosts,
            b.name AS broadcast_name, a.name AS automation_name
       FROM messages_log m
       LEFT JOIN broadcasts b ON b.id = m.broadcast_id AND b.workspace_id = m.workspace_id
       LEFT JOIN automations a ON a.id = m.automation_id AND a.workspace_id = m.workspace_id
      WHERE m.workspace_id = $1 AND m.profile_id = $2
      ORDER BY m.sent_at DESC
      LIMIT 50`,
    [ctx.workspaceId, id],
  );

  // What the world said about each of those messages, so a row can show its own
  // outcome rather than leaving the reports in a separate list to correlate by eye.
  const ids = messages.rows.map((m) => m.ses_message_id).filter((x): x is string => !!x);
  const perMessage = ids.length
    ? await pool.query<{ ses_message_id: string; type: string; sub_type: string | null; occurred_at: string }>(
        `SELECT raw->>'ses_message_id' AS ses_message_id, type, sub_type, occurred_at
           FROM email_events
          WHERE workspace_id = $1 AND raw->>'ses_message_id' = ANY($2)
          ORDER BY occurred_at`,
        [ctx.workspaceId, ids],
      )
    : { rows: [] as Array<{ ses_message_id: string; type: string; sub_type: string | null; occurred_at: string }> };
  const eventsByMessage = new Map<string, Array<{ type: string; sub_type: string | null; occurred_at: string }>>();
  for (const e of perMessage.rows) {
    const arr = eventsByMessage.get(e.ses_message_id) ?? [];
    arr.push({ type: e.type, sub_type: e.sub_type, occurred_at: e.occurred_at });
    eventsByMessage.set(e.ses_message_id, arr);
  }

  return ok({
    email_status: p.rows[0].email_status,
    suppressed: supp.rows[0] ?? null,
    soft_bounce_days: days.rows[0]?.n ?? 0,
    events: events.rows,
    messages: messages.rows.map((m) => ({
      id: m.id,
      sent_at: m.sent_at,
      medium: m.medium,
      status: m.status,
      reason: m.reason,
      message_id: m.ses_message_id,
      // Where it came from, in the words the screen shows elsewhere.
      source: m.broadcast_name
        ? { kind: 'broadcast', name: m.broadcast_name }
        : m.automation_name
          ? { kind: 'automation', name: m.automation_name }
          : { kind: 'transactional', name: m.template_key ? `Transactional / API · ${m.template_key}` : 'Transactional / API' },
      subject: m.subject,
      link_hosts: m.link_hosts ?? [],
      cc: m.cc_addresses ?? [],
      // Counted, never listed — a blind copy stays blind wherever it is displayed.
      bcc_count: (m.bcc_addresses ?? []).length,
      events: m.ses_message_id ? (eventsByMessage.get(m.ses_message_id) ?? []) : [],
    })),
    sent_count: sends.rows[0]?.n ?? 0,
    last_sent_at: sends.rows[0]?.last_at ?? null,
    // Which provider decides whether SILENCE here is meaningful: our own mail server
    // reports only failures, so no news really is good news.
    provider: await emailProviderForWorkspace(pool, ctx.workspaceId),
  });
};

/**
 * GET /profiles/:id/segments — segments this profile belongs to (scoped).
 *
 * Manual segments come from the `segment_memberships` rows (the source of truth
 * for hand-curated lists). Dynamic segments are evaluated LIVE — the rule run
 * against this one profile at now() — so time-windowed membership is always
 * current and never depends on a possibly-stale materialized cache (which the
 * scheduled sweep maintains for sends/enrollment, not for this read).
 */
export const listProfileSegments: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;

  // Manual memberships (truth for kind='manual').
  const manual = await pool.query<{
    id: string;
    name: string;
    kind: string;
    source: string;
    entered_at: string | null;
  }>(
    `SELECT s.id, s.name, s.kind, sm.source, sm.entered_at
       FROM segment_memberships sm
       JOIN segments s ON s.id = sm.segment_id
      WHERE sm.workspace_id = $1 AND sm.profile_id = $2 AND s.kind = 'manual'
      ORDER BY sm.entered_at DESC`,
    [ctx.workspaceId, id],
  );

  // Active dynamic segments → does this profile match the rule RIGHT NOW?
  const active = await pool.query<{ id: string; name: string; kind: string; definition: AstNode | null }>(
    `SELECT id, name, kind, definition
       FROM segments
      WHERE workspace_id = $1 AND status = 'active' AND kind = 'dynamic_realtime'
      ORDER BY name`,
    [ctx.workspaceId],
  );
  const live: Array<{ id: string; name: string; kind: string; source: string; entered_at: null }> = [];
  for (const s of active.rows) {
    const m = buildSegmentMatch(ctx.workspaceId, s.definition ?? null, id);
    const r = await pool.query(m.text, m.values);
    if ((r.rowCount ?? 0) > 0) {
      live.push({ id: s.id, name: s.name, kind: s.kind, source: 'live', entered_at: null });
    }
  }

  return ok({ segments: [...manual.rows, ...live] });
};

// ---------------------------------------------------------------------------
// activity log (manage_content) — unified, filterable feed
// ---------------------------------------------------------------------------

/**
 * GET /activity — a unified activity feed across the workspace: behavioural
 * events, email/delivery events, and sends, time-ordered newest-first. Filters:
 * from/to (datetime), type, outcome (success|failure|info), source. Each source
 * subquery is scoped to the token's workspace (workspace_id = $1) IN CODE, so the
 * feed can never include another tenant's activity. Outcome is DERIVED:
 * delivery/open/click + sent = success; bounce/complaint + non-sent = failure;
 * behavioural events = info. `profile_id` narrows it to one person (the profile
 * page's Activity tab).
 */
export const listActivity: Handler = async (ctx, pool, req) => {
  const q = req.query;
  const from = q.from || null;
  const to = q.to || null;
  const type = q.type || null;
  const outcome = q.outcome || null;
  const source = q.source || null;
  // The profile page's Activity tab: one person's rows.
  const profileId = q.profile_id || null;
  if (profileId && !UUID_RE.test(profileId)) return ok({ error: 'profile_id must be a uuid' }, 400);
  const { rows } = await pool.query<ActivityQueryRow>(
    `SELECT a.at, a.source, a.type, a.outcome,
            -- A bounce report knows only the message id; the message knows the person.
            coalesce(a.profile_id, m.profile_id) AS profile_id,
            a.detail, a.ref_id, a.retryable, a.raw, p.email,
            m.sent_at AS message_sent_at, m.status AS message_status,
            coalesce(m.subject, bt.subject) AS message_subject,
            b.id AS broadcast_id, b.name AS broadcast_name,
            au.id AS automation_id, au.name AS automation_name
       FROM (
        SELECT * FROM (
         SELECT occurred_at AS at, 'event'::text AS source, type,
                'info'::text AS outcome, profile_id, payload::text AS detail,
                NULL::uuid AS ref_id, false AS retryable,
                NULL::text AS message_ref, NULL::jsonb AS raw
           FROM events WHERE workspace_id = $1
         UNION ALL
         SELECT occurred_at, 'email', type,
                CASE WHEN type IN ('delivery','open','click') THEN 'success'
                     WHEN type IN ('bounce','complaint') THEN 'failure'
                     ELSE 'info' END,
                profile_id, coalesce(sub_type, ''), NULL::uuid, false,
                ses_message_id, raw
           FROM email_events WHERE workspace_id = $1
         UNION ALL
         SELECT sent_at, 'send', medium,
                CASE WHEN status = 'sent' THEN 'success' ELSE 'failure' END,
                profile_id, coalesce(reason, status),
                id,
                -- Retryable only while it's a FAILED send the recipient has NOT since
                -- received: once a retry lands a 'sent' row for the same broadcast/
                -- automation, this failed row stops offering a (no-op) re-send.
                (status = 'failed' AND NOT EXISTS (
                   SELECT 1 FROM messages_log s
                    WHERE s.workspace_id = messages_log.workspace_id
                      AND s.profile_id = messages_log.profile_id
                      AND s.status = 'sent'
                      AND ( (messages_log.automation_id IS NOT NULL AND s.automation_id = messages_log.automation_id)
                         OR (messages_log.broadcast_id IS NOT NULL AND s.broadcast_id = messages_log.broadcast_id) )
                )) AS retryable,
                NULL::text, NULL::jsonb
           FROM messages_log WHERE workspace_id = $1
         UNION ALL
         -- Messages still in the outbox that have NOT gone out: retrying after a
         -- transient failure, parked for quiet hours, or refused by the sending gate.
         -- None of them writes a messages_log row, so without this a broadcast reads
         -- "sent" with zero sends and nothing says why. A pending row that has never
         -- failed (last_error NULL) is merely queued, not news.
         SELECT created_at, 'send', coalesce(payload->>'medium', 'email'),
                CASE WHEN status = 'refused' THEN 'failure' ELSE 'info' END,
                profile_id,
                CASE WHEN status = 'refused'
                     THEN 'refused: ' || coalesce(last_error, 'this workspace cannot send yet')
                     ELSE 'not sent yet — ' || last_error || ' (attempt ' || attempts ||
                          coalesce(', next try ' || to_char(next_attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC', '') || ')'
                END,
                NULL::uuid, false, NULL::text, NULL::jsonb
           FROM outbox
          WHERE workspace_id = $1
            AND ((status IN ('pending', 'sending') AND last_error IS NOT NULL) OR status = 'refused')
         UNION ALL
         SELECT at, source, type, outcome, profile_id, detail, NULL::uuid, false, NULL::text, NULL::jsonb
           FROM activity_log WHERE workspace_id = $1
        ) u
        WHERE ($2::timestamptz IS NULL OR u.at >= $2::timestamptz)
          AND ($3::timestamptz IS NULL OR u.at <= $3::timestamptz)
          AND ($4::text IS NULL OR u.type = $4)
          AND ($5::text IS NULL OR u.outcome = $5)
          AND ($6::text IS NULL OR u.source = $6)
          -- A bounce report may name only the message; it reaches the person through it.
          AND ($7::uuid IS NULL OR u.profile_id = $7 OR (u.profile_id IS NULL AND u.message_ref IS NOT NULL AND EXISTS (
                SELECT 1 FROM messages_log r
                 WHERE r.workspace_id = $1 AND r.ses_message_id = u.message_ref AND r.profile_id = $7)))
        ORDER BY u.at DESC
        LIMIT 200
       ) a
       -- The message a row is about: the send itself, or the one a report names.
       LEFT JOIN LATERAL (
         SELECT ml.profile_id, ml.sent_at, ml.status, ml.broadcast_id, ml.automation_id, ml.subject
           FROM messages_log ml
          WHERE ml.workspace_id = $1
            AND ( (a.ref_id IS NOT NULL AND ml.id = a.ref_id)
               OR (a.message_ref IS NOT NULL AND ml.ses_message_id = a.message_ref) )
          ORDER BY ml.sent_at DESC
          LIMIT 1
       ) m ON true
       LEFT JOIN broadcasts b ON b.id = m.broadcast_id AND b.workspace_id = $1
       -- Sends from before the subject was recorded: the broadcast's own subject line
       -- (merge tags unrendered) is still better than nothing.
       LEFT JOIN email_templates bt ON bt.id = b.template_id AND bt.workspace_id = $1
       LEFT JOIN automations au ON au.id = m.automation_id AND au.workspace_id = $1
       LEFT JOIN profiles p ON p.id = coalesce(a.profile_id, m.profile_id) AND p.workspace_id = $1
      ORDER BY a.at DESC`,
    [ctx.workspaceId, from, to, type, outcome, source, profileId],
  );
  return ok({ activity: rows.map(toActivityRow) });
};

interface ActivityQueryRow {
  at: string;
  source: string;
  type: string;
  outcome: string;
  profile_id: string | null;
  detail: string | null;
  ref_id: string | null;
  retryable: boolean;
  raw: Record<string, unknown> | null;
  email: string | null;
  message_sent_at: string | null;
  message_status: string | null;
  message_subject: string | null;
  broadcast_id: string | null;
  broadcast_name: string | null;
  automation_id: string | null;
  automation_name: string | null;
}

/**
 * Shape one feed row. Send rows and delivery reports gain a `context`: which
 * broadcast/automation the message came from and — for a bounce or complaint —
 * which address failed and what the remote server's code means in plain words.
 */
export function toActivityRow(r: ActivityQueryRow) {
  const { raw, message_sent_at, message_status, message_subject, broadcast_id, broadcast_name, automation_id, automation_name, ...row } = r;
  const message =
    broadcast_id || automation_id || message_sent_at
      ? {
          kind: broadcast_id ? 'broadcast' : automation_id ? 'automation' : 'transactional',
          id: broadcast_id ?? automation_id ?? null,
          name: broadcast_name ?? automation_name ?? 'Transactional / API',
          sent_at: message_sent_at,
          status: message_status,
          subject: message_subject?.trim() || null,
        }
      : null;
  let failure: Record<string, unknown> | null = null;
  if (r.source === 'email' && (r.type === 'bounce' || r.type === 'complaint')) {
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const status = describeDeliveryStatus(r.detail);
    const serverSaid = str(raw?.diagnostic);
    const policyBlock = isPolicyBlock(status?.code ?? null, serverSaid);
    const outcome = policyBlock
      ? 'The sender was refused, which says nothing about this address, so it is not suppressed.'
      : status?.permanent
        ? 'Permanent — this address will not be emailed again.'
        : 'Temporary — the mail server keeps retrying.';
    failure =
      r.type === 'complaint'
        ? { meaning: 'The recipient reported this message as spam. They are suppressed from all email.' }
        : {
            code: status?.code ?? str(r.detail),
            permanent: policyBlock ? false : (status?.permanent ?? null),
            meaning: status ? `${status.meaning} ${outcome}` : null,
            server_said: serverSaid,
          };
    const failed = str(raw?.recipient);
    if (failed) failure.address = failed;
  }
  return { ...row, context: message || failure ? { message, failure } : null };
}


/** Re-dispatch ONE outbox row NOW (the manual retry path). Builds the same
 *  DispatchDeps as dispatchBroadcastNow. Returns the dispatch outcome string. */
async function dispatchOneOutboxNow(
  workspaceId: string,
  pool: Pool,
  deps: LocalApiDeps,
  outboxId: string,
  medium: string,
): Promise<string> {
  const isText = medium === 'sms' || medium === 'whatsapp';
  const { ses, mode } = await sesForWorkspace(pool, workspaceId, deps);
  // Email only delivers with REAL SES creds; text always delivers (mock/019/Meta).
  if (!isText && mode !== 'real') return 'not-delivered';
  const base = process.env.LOCAL_APP_BASE_URL ?? `http://localhost:${process.env.LOCAL_API_PORT ?? '8787'}`;
  const reader = {
    query: async <T = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      const r = await pool.query(text, values ? [...values] : undefined);
      return { rows: r.rows as T[] };
    },
  };
  const dispatchDeps: DispatchDeps = {
    reader,
    ses,
    resolveChannelConfig: (ws, m) => channelConfigForWorkspace(reader, ws, m),
    channelHttp: deps.channelHttp,
    runInWorkspaceTx: deps.broadcast.runInWorkspaceTx,
    now: () => new Date(),
    unsubscribeBaseUrl: `${base}/unsubscribe`,
    linkTrackingBaseUrl: base,
  };
  const outcome = await dispatchOutbox(dispatchDeps, outboxId);
  return outcome.result;
}

/**
 * POST /messages/:id/retry — re-queue a FAILED send. A failed send left its outbox
 * row terminal (email→'failed', text→'sent') with the ORIGINAL payload (template /
 * medium / text / topic) intact, so we reset that dedupe row to 'pending' and
 * re-dispatch — reusing the exact content and the CURRENT (now-fixed) credentials.
 * Only a status='failed' messages_log entry is retryable (a skip is deliberate).
 * Guarded against double-sending: refuses if this recipient already has a 'sent'
 * row for the same broadcast/automation. Scoped to the token's workspace.
 */
export const retryMessage: Handler = async (ctx, pool, req, deps) => {
  const id = req.params.id!;
  const q = scopedQuery(
    ctx.workspaceId,
    'SELECT profile_id, broadcast_id, automation_id, medium, status FROM messages_log WHERE id = $1',
    [id],
  );
  const { rows } = await pool.query<{
    profile_id: string;
    broadcast_id: string | null;
    automation_id: string | null;
    medium: string;
    status: string;
  }>(q.text, q.values);
  const m = rows[0];
  if (!m) return ok({ error: 'not found' }, 404);
  if (m.status !== 'failed') return ok({ error: 'only a failed send can be retried' }, 400);
  const bid = m.broadcast_id;
  const cid = m.automation_id;

  // Double-send guard: don't re-send if this recipient already GOT it.
  const already = await pool.query(
    `SELECT 1 FROM messages_log
      WHERE workspace_id = $1 AND profile_id = $2 AND status = 'sent'
        AND ( ($3::uuid IS NOT NULL AND automation_id = $3) OR ($4::uuid IS NOT NULL AND broadcast_id = $4) )
      LIMIT 1`,
    [ctx.workspaceId, m.profile_id, cid, bid],
  );
  if ((already.rowCount ?? 0) > 0) {
    return ok({ error: 'this recipient already received this message' }, 409);
  }

  // The single outbox dedupe row for this recipient + broadcast/automation.
  const ob = await pool.query<{ id: string }>(
    `SELECT id FROM outbox
      WHERE workspace_id = $1 AND profile_id = $2
        AND ( ($3::uuid IS NOT NULL AND automation_id = $3)
           OR ($4::uuid IS NOT NULL AND payload->>'broadcast_id' = $4::text) )
      ORDER BY created_at DESC LIMIT 1`,
    [ctx.workspaceId, m.profile_id, cid, bid],
  );
  const outboxId = ob.rows[0]?.id;
  if (!outboxId) return ok({ error: 'the original send is no longer available to retry' }, 400);

  // Re-queue (reset the terminal row to pending) + re-dispatch.
  await pool.query("UPDATE outbox SET status = 'pending' WHERE workspace_id = $1 AND id = $2", [ctx.workspaceId, outboxId]);
  const result = await dispatchOneOutboxNow(ctx.workspaceId, pool, deps, outboxId, m.medium);
  return ok({ retried: true, result });
};

// ---------------------------------------------------------------------------
// dashboards (manage_content)
// ---------------------------------------------------------------------------

export const dashboardSummary: Handler = async (ctx, pool) => {
  const counts = await Promise.all([
    pool.query(`SELECT count(*)::int AS c FROM profiles WHERE workspace_id = $1`, [ctx.workspaceId]),
    pool.query(`SELECT count(*)::int AS c FROM segments WHERE workspace_id = $1`, [ctx.workspaceId]),
    pool.query(`SELECT count(*)::int AS c FROM broadcasts WHERE workspace_id = $1`, [ctx.workspaceId]),
    // Only ACTUAL sends — since v0.63.0 every skip/failure also writes a
    // messages_log row, so an unfiltered count over-reports "sent".
    pool.query(`SELECT count(*)::int AS c FROM messages_log WHERE workspace_id = $1 AND status = 'sent'`, [ctx.workspaceId]),
  ]);
  return ok({
    profiles: counts[0].rows[0]?.c ?? 0,
    segments: counts[1].rows[0]?.c ?? 0,
    broadcasts: counts[2].rows[0]?.c ?? 0,
    messages_sent: counts[3].rows[0]?.c ?? 0,
  });
};

/**
 * GET /dashboards/delivery-health?days=N — workspace-level deliverability over a
 * rolling window (default 30d, clamped 1..365): send/delivery/bounce/complaint
 * counts + rates (for SES reputation), the current suppression-list size by
 * reason, and a per-day sends/deliveries trend for a sparkline. All scoped to
 * the token's workspace. Counts are 0 in local dev (the SES feedback pipeline
 * that writes email_events doesn't run) — they populate in a deployed pipeline.
 */
export const dashboardDeliveryHealth: Handler = async (ctx, pool, req) => {
  const ws = ctx.workspaceId;
  const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days ?? '30')) || 30));
  const since = `now() - ($2::numeric * interval '1 day')`;

  // Outcomes over the window: sends from messages_log, delivery/bounce/complaint
  // from email_events (each message has at most one of these terminal events).
  const [sentRes, evRes, suppRes, trendRes] = await Promise.all([
    pool.query<{ c: number }>(
      // EMAIL-only: this dashboard is about SES deliverability/reputation (bounce +
      // complaint rates from email_events). SMS/WhatsApp are a separate channel and
      // don't have an email feedback pipeline, so they're excluded from the count.
      `SELECT count(*)::int AS c FROM messages_log WHERE workspace_id = $1 AND medium = 'email' AND sent_at >= ${since}`,
      [ws, days],
    ),
    pool.query<{ type: string; c: number }>(
      `SELECT type, count(*)::int AS c FROM email_events
        WHERE workspace_id = $1 AND occurred_at >= ${since} AND type IN ('delivery','bounce','complaint')
        GROUP BY type`,
      [ws, days],
    ),
    pool.query<{ reason: string; c: number }>(
      `SELECT reason, count(*)::int AS c FROM suppressions WHERE workspace_id = $1 GROUP BY reason`,
      [ws],
    ),
    pool.query<{ day: string; sent: number; delivered: number }>(
      // One row per day in the window (gap-filled via generate_series) so the
      // sparkline has a continuous series even on days with no activity.
      `WITH days AS (
         SELECT generate_series(
           date_trunc('day', now()) - (($2::int - 1) * interval '1 day'),
           date_trunc('day', now()),
           interval '1 day'
         ) AS day
       )
       SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
              coalesce(m.sent, 0)::int AS sent,
              coalesce(e.delivered, 0)::int AS delivered
         FROM days d
         LEFT JOIN (
           SELECT date_trunc('day', sent_at) AS day, count(*) AS sent
             FROM messages_log WHERE workspace_id = $1 AND medium = 'email' AND sent_at >= ${since}
            GROUP BY 1
         ) m ON m.day = d.day
         LEFT JOIN (
           SELECT date_trunc('day', occurred_at) AS day, count(*) AS delivered
             FROM email_events
            WHERE workspace_id = $1 AND occurred_at >= ${since} AND type = 'delivery'
            GROUP BY 1
         ) e ON e.day = d.day
        ORDER BY d.day`,
      [ws, days],
    ),
  ]);

  const evBy = new Map(evRes.rows.map((r) => [r.type, r.c]));
  const delivered = evBy.get('delivery') ?? 0;
  const bounced = evBy.get('bounce') ?? 0;
  const complained = evBy.get('complaint') ?? 0;
  const sent = sentRes.rows[0]?.c ?? 0;
  const rates = deliveryRates({ sent, delivered, bounced, complained });

  const suppBy = new Map(suppRes.rows.map((r) => [r.reason, r.c]));
  const suppression = {
    total: suppRes.rows.reduce((n, r) => n + r.c, 0),
    hard_bounce: suppBy.get('hard_bounce') ?? 0,
    complaint: suppBy.get('complaint') ?? 0,
    unsubscribe: suppBy.get('unsubscribe') ?? 0,
    manual: suppBy.get('manual') ?? 0,
  };

  return ok({
    window_days: days,
    outcomes: { sent, delivered, bounced, complained },
    rates,
    suppression,
    trend: trendRes.rows,
  });
};

// ---------------------------------------------------------------------------
// suppressions (manage_content)
// ---------------------------------------------------------------------------

export const listSuppressions: Handler = async (ctx, pool) => {
  const { rows } = await pool.query(
    'SELECT email, reason, source, created_at FROM suppressions WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 500',
    [ctx.workspaceId],
  );
  return ok({ suppressions: rows });
};

// ---------------------------------------------------------------------------
// billing / usage (view_billing)
// ---------------------------------------------------------------------------

/** The fixed-cost pool split evenly across active workspaces (§20, ≈$40/mo). */
const FIXED_COST_TOTAL = Number(process.env.METERING_FIXED_TOTAL ?? '40');

export const billingUsage: Handler = async (ctx, pool) => {
  // Billing is COMPANY-level. Report on the ACTIVE workspace (an owner/marketer
  // viewing a workspace) OR, for a company-level context with no active workspace
  // (an accounting user), every workspace in the company.
  let reportIds: string[];
  if (ctx.workspaceId) {
    reportIds = [ctx.workspaceId];
  } else if (ctx.companyId) {
    const cw = await pool.query<{ id: string }>(
      'SELECT id FROM workspaces WHERE company_id = $1',
      [ctx.companyId],
    );
    reportIds = cw.rows.map((r) => r.id);
  } else {
    reportIds = [];
  }

  // Raw counters aggregated across the reported workspaces.
  const { rows } = await pool.query(
    `SELECT period, metric, SUM(value)::bigint AS value
       FROM usage_counters
      WHERE workspace_id = ANY($1::uuid[])
      GROUP BY period, metric
      ORDER BY period DESC`,
    [reportIds],
  );

  // Computed §20 cost view. The even-split denominator AND iterated rows are the
  // SAME active set (status='active'); per-workspace figures sum to the true
  // total. The reported workspaces' lines are summed; the platform totals reconcile.
  const period = monthBucket(new Date());
  const active = await pool.query("SELECT id FROM workspaces WHERE status = 'active' ORDER BY id");
  const activeIds = active.rows.map((r) => r.id as string);
  const meteringDeps: MeteringDeps = {
    reader: { query: (text, values) => pool.query(text, values) },
    // The billing view is READ-ONLY; no tx writer is needed (and never called).
    runInWorkspaceTx: async () => {
      throw new Error('billingUsage is read-only');
    },
  };
  const view = await computeCostViewForWorkspaces(
    meteringDeps,
    activeIds,
    period,
    FIXED_COST_TOTAL,
    DEFAULT_PRICES,
  );
  // Sum the reported workspaces' cost lines (one line for an owner/marketer's
  // active workspace; the whole company for an accounting user).
  const mineLines = view.workspaces.filter((w) => reportIds.includes(w.workspaceId));
  const mine = mineLines.length
    ? mineLines.reduce(
        (a, w) => ({
          directCost: a.directCost + w.directCost,
          fixedShare: a.fixedShare + w.fixedShare,
          total: a.total + w.total,
        }),
        { directCost: 0, fixedShare: 0, total: 0 },
      )
    : null;

  // ip_recommendation badge (read-only) — only meaningful for a single active workspace.
  let ipMode = 'shared';
  let ipRecommendation: unknown = null;
  if (ctx.workspaceId) {
    const wsRow = await pool.query(
      "SELECT sending_identity ->> 'ip_mode' AS ip_mode, sending_identity -> 'ip_recommendation' AS ip_recommendation FROM workspaces WHERE id = $1",
      [ctx.workspaceId],
    );
    ipMode = (wsRow.rows[0]?.ip_mode as string | null) ?? 'shared';
    ipRecommendation = wsRow.rows[0]?.ip_recommendation ?? null;
  }

  return ok({
    usage: rows,
    period,
    cost: mine
      ? { directCost: mine.directCost, fixedShare: mine.fixedShare, total: mine.total }
      : null,
    totals: {
      directTotal: view.directTotal,
      fixedTotal: view.fixedTotal,
      activeWorkspaceCount: view.activeWorkspaceCount,
    },
    ip_mode: ipMode,
    ip_recommendation: ipRecommendation,
  });
};

// ---------------------------------------------------------------------------
// system-admin cross-tenant console (view_all_workspaces, AUDITED)
// ---------------------------------------------------------------------------

/** GET /admin/workspaces — cross-company list (system-admin only). Audited. */
/**
 * GET /admin/companies — every company with its workspaces (cross-tenant; only a
 * platform admin reaches this, gated by view_all_workspaces). Powers the
 * super-admin company → workspace picker. Always audited.
 */
export const adminListCompanies: Handler = async (ctx, pool) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.status,
            c.self_hosted_mail_enabled,
            COALESCE(
              json_agg(json_build_object('id', w.id, 'name', w.name, 'status', w.status)
                       ORDER BY w.name) FILTER (WHERE w.id IS NOT NULL),
              '[]'
            ) AS workspaces
       FROM companies c
       LEFT JOIN workspaces w ON w.company_id = c.id
      GROUP BY c.id, c.name, c.status, c.self_hosted_mail_enabled
      ORDER BY c.name`,
  );
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.list_companies', { count: rows.length }),
  );
  return ok({ companies: rows });
};

/** POST /admin/companies — create a company (platform admin; audited). */
export const adminCreateCompany: Handler = async (ctx, pool, req) => {
  const name = typeof asObject(req.body).name === 'string' ? String(asObject(req.body).name).trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const { rows } = await pool.query('INSERT INTO companies (name) VALUES ($1) RETURNING id, name, status', [name]);
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.create_company', { company_id: rows[0].id, name }),
  );
  return ok({ company: rows[0] }, 201);
};

/**
 * POST /admin/companies/:id/workspaces — create a workspace in a NAMED company
 * (platform admin; audited).
 *
 * The ordinary `POST /workspaces` derives the company from the caller's ACTIVE
 * workspace, which makes a company with zero workspaces unreachable: there is no
 * active workspace to derive from, and a platform admin sitting in another
 * company's workspace would silently create it in THAT company. The only other
 * path, `POST /workspace/bootstrap`, is for the registered owner while they hold no
 * workspace at all — so a company whose workspaces were all deleted, or whose owner
 * has since joined one elsewhere, had no way back.
 *
 * The company's OWNER is added as a member, because a workspace no one can open is
 * the same dead end one step further along. The platform admin is deliberately NOT
 * added: system-admin is cross-tenant by claim and reaches it without membership,
 * and a membership row would make them look like a tenant user.
 */
export const adminCreateCompanyWorkspace: Handler = async (ctx, pool, req) => {
  const companyId = req.params.id!;
  const name = typeof asObject(req.body).name === 'string' ? String(asObject(req.body).name).trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);

  const c = await pool.query<{ owner_user_id: string | null }>(
    'SELECT owner_user_id FROM companies WHERE id = $1',
    [companyId],
  );
  if (!c.rows[0]) return ok({ error: 'not found' }, 404);

  const { rows } = await pool.query<{ id: string; name: string; status: string }>(
    "INSERT INTO workspaces (name, status, company_id) VALUES ($1, 'active', $2) RETURNING id, name, status",
    [name, companyId],
  );
  const workspace = rows[0]!;
  const ownerUserId = c.rows[0].owner_user_id;
  if (ownerUserId) {
    await pool.query(
      "INSERT INTO workspace_users (workspace_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING",
      [workspace.id, ownerUserId],
    );
  }
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', workspace.id, 'admin.create_workspace', {
      company_id: companyId,
      name,
      owner_added: ownerUserId !== null,
    }),
  );
  return ok({ workspace, owner_added: ownerUserId !== null }, 201);
};

/**
 * GET /admin/companies/:id/users — the company's members (platform admin; audited).
 * POST adds one. Both name the company, so they reach a company that has NO
 * workspace — which the ctx-derived `/company/users` cannot, since it resolves the
 * company from the caller's active workspace.
 */
export const adminListCompanyUsers: Handler = async (ctx, pool, req) => {
  const companyId = req.params.id!;
  const c = await pool.query('SELECT 1 FROM companies WHERE id = $1', [companyId]);
  if ((c.rowCount ?? 0) === 0) return ok({ error: 'not found' }, 404);
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.list_company_users', { company_id: companyId }),
  );
  return listUsersOfCompany(pool, companyId);
};

/**
 * POST /admin/companies/:id/users — add a user to a NAMED company (audited).
 *
 * A marketer with no workspace grants cannot sign in at all (production `authorize`
 * denies a non-admin token with no active workspace), so when the caller names no
 * workspaces this grants ALL of the company's — the admin console's job is to get
 * someone IN, and narrowing access afterwards is what Company settings is for.
 */
export const adminAddCompanyUser: Handler = async (ctx, pool, req, deps) => {
  const companyId = req.params.id!;
  const c = await pool.query('SELECT 1 FROM companies WHERE id = $1', [companyId]);
  if ((c.rowCount ?? 0) === 0) return ok({ error: 'not found' }, 404);

  const b = asObject(req.body);
  let body = b;
  if (String(b.role ?? 'marketer') === 'marketer' && !Array.isArray(b.workspace_ids)) {
    const ws = await pool.query<{ id: string }>('SELECT id FROM workspaces WHERE company_id = $1', [companyId]);
    body = { ...b, workspace_ids: ws.rows.map((r) => r.id) };
  }
  const res = await addUserToCompany({ pool, deps, companyId, actorUserId: ctx.userId ?? '', body });
  if (res.status === 201) {
    await writeAuditEntry(
      recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.add_company_user', {
        company_id: companyId,
        email: typeof b.email === 'string' ? b.email : null,
        role: String(b.role ?? 'marketer'),
      }),
    );
  }
  return res;
};

/**
 * DELETE /admin/companies/:id — delete a company (platform admin; audited).
 *
 * By DEFAULT only an EMPTY company can be deleted: a company with workspaces 409s,
 * so no tenant data is ever destroyed by a request that looks like tidying up an
 * unused row. Deleting everything is possible, but it has to be asked for:
 * `delete_workspaces: true` purges every workspace first, using the SAME purge the
 * workspace delete uses so the two paths cannot drift.
 *
 * The company's own config (connectors, R2, SES, channel, WhatsApp, members) is ON
 * DELETE CASCADE, so it goes with the row. `admin_audit_log` deliberately survives —
 * it records that this happened, and an audit trail that vanishes with the thing it
 * audits is not an audit trail.
 */
export const adminDeleteCompany: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const body = asObject(req.body);
  const confirm = typeof body.confirm_name === 'string' ? String(body.confirm_name) : '';
  const cascade = body.delete_workspaces === true;
  const c = await pool.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [id]);
  if (!c.rows[0]) return ok({ error: 'not found' }, 404);
  if (confirm.trim() !== c.rows[0].name) {
    return ok({ error: 'company name confirmation does not match' }, 400);
  }

  const w = await pool.query<{ id: string; name: string }>(
    'SELECT id, name FROM workspaces WHERE company_id = $1',
    [id],
  );
  const workspaces = w.rows;

  if (workspaces.length > 0 && !cascade) {
    return ok(
      {
        error: 'company still has workspaces',
        workspaces: workspaces.map((x) => x.name),
        hint: 'delete them first, or pass delete_workspaces: true to remove the company and all of its data',
      },
      409,
    );
  }

  // Refuse to delete the company the caller is acting from: it would revoke their
  // own session mid-request and leave the result ambiguous.
  if (cascade && workspaces.some((x) => x.id === ctx.workspaceId)) {
    return ok({ error: 'switch to a workspace in another company before deleting this one' }, 400);
  }

  for (const ws of workspaces) {
    await purgeWorkspace(pool, ws.id);
  }
  await pool.query('DELETE FROM companies WHERE id = $1', [id]);
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.delete_company', {
      company_id: id,
      name: c.rows[0].name,
      workspaces_deleted: workspaces.length,
    }),
  );
  return ok({ deleted: true, workspaces_deleted: workspaces.length });
};

/**
 * PATCH /admin/companies/:id — update a company (platform admin; audited).
 *
 * Two independent fields, each optional, so the caller patches only what it names:
 *   `name`                     — rename.
 *   `self_hosted_mail_enabled` — the SELF-HOSTED MAIL GRANT. Sending through our own
 *      mail server spends OUR IP reputation, so a company can never switch it on
 *      itself (`PUT /company/connectors` 403s an `smtp` connector without it); this
 *      endpoint is the only way it is ever granted or revoked, and every flip is
 *      written to admin_audit_log.
 *
 * Revoking does NOT delete the connector — the partial unique index is on `enabled`,
 * so the credentials survive a revoke exactly as they survive a provider switch. It
 * only stops the company connecting `smtp` again.
 */
export const adminUpdateCompany: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const b = asObject(req.body);
  const hasName = b.name !== undefined;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  const hasGrant = b.self_hosted_mail_enabled !== undefined;
  if (hasName && !name) return ok({ error: 'name required' }, 400);
  if (hasGrant && typeof b.self_hosted_mail_enabled !== 'boolean') {
    return ok({ error: 'self_hosted_mail_enabled must be a boolean' }, 400);
  }
  if (!hasName && !hasGrant) return ok({ error: 'nothing to update' }, 400);
  const grant = b.self_hosted_mail_enabled === true;

  const sets: string[] = [];
  const values: unknown[] = [id];
  if (hasName) {
    values.push(name);
    sets.push(`name = $${values.length}`);
  }
  if (hasGrant) {
    values.push(grant);
    sets.push(`self_hosted_mail_enabled = $${values.length}`);
  }
  const { rows } = await pool.query(
    `UPDATE companies SET ${sets.join(', ')} WHERE id = $1
      RETURNING id, name, status, self_hosted_mail_enabled`,
    values,
  );
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, hasGrant ? 'admin.update_company' : 'admin.rename_company', {
      company_id: id,
      ...(hasName ? { name } : {}),
      ...(hasGrant ? { self_hosted_mail_enabled: grant } : {}),
    }),
  );
  return ok({ company: rows[0] });
};


/**
 * PATCH /admin/workspaces/:id — platform admin renames a workspace (audited). A
 * workspace's company is fixed once created (no moving between companies).
 */
export const adminUpdateWorkspace: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const name = typeof asObject(req.body).name === 'string' ? String(asObject(req.body).name).trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const { rows } = await pool.query('UPDATE workspaces SET name = $2 WHERE id = $1 RETURNING id, name, company_id', [
    id,
    name,
  ]);
  if (!rows[0]) return ok({ error: 'workspace not found' }, 404);
  await handleAdminAccess(ctx, id, 'admin.update_workspace', { workspace_id: id, name }, writeAuditEntry);
  return ok({ workspace: rows[0] });
};

// Tenant tables to purge when deleting a workspace, ordered children → parents so
// foreign keys are satisfied. admin_audit_log is intentionally NOT here (keep the
// audit trail; its workspace_id has no FK).
/**
 * Every workspace-scoped table, in FK-safe delete order.
 *
 * Only tables whose `workspace_id` FK is ON DELETE NO ACTION need to appear —
 * CASCADE ones (activity_log, ingest_keys, domain_dkim_keys) clear themselves. The
 * order matters where these tables reference EACH OTHER:
 *   tracked_* -> broadcasts/automations/profiles      automation_versions -> automations
 *   topic_subscriptions -> topics/profiles            channel_optouts -> profiles
 *   email_templates -> domain_senders -> (sending_domains)
 *
 * `workspace-purge-covers-schema.integration.test.ts` asserts this list against the
 * live catalog. It is asserted rather than trusted because it had silently rotted:
 * eleven tables were missing, so deleting any workspace with a sending domain, a
 * topic, an asset or a tracked link failed on a foreign-key violation.
 */
export const WORKSPACE_CHILD_TABLES = [
  // Reference broadcasts / automations / profiles — must go first.
  'tracked_links',
  'tracked_opens',
  'segment_change_log',
  'segment_memberships',
  'automation_enrollments',
  'messages_log',
  'email_events',
  'outbox',
  'events',
  'profile_features',
  'topic_subscriptions',
  'channel_optouts',
  'usage_counters',
  // Now the things those pointed at.
  'broadcasts',
  'automations',
  // AFTER automations, not before: automation_versions.automation_id CASCADEs, so
  // the rows are already gone by now — but automations.active_version_id is NO
  // ACTION, so deleting the versions FIRST would violate it. The delete below is a
  // harmless no-op that keeps the table explicitly accounted for.
  'automation_versions',
  'topics',
  'segments',
  // email_templates references domain_senders, which references sending_domains.
  'email_templates',
  'domain_senders',
  'sending_domains',
  'text_templates',
  'assets',
  'asset_folders',
  'suppressions',
  'profiles',
  'workspace_users',
  'workspace_api_keys',
] as const;

/** Purge a workspace and ALL its tenant data in FK order, in one transaction. */
async function purgeWorkspace(pool: Pool, id: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const t of WORKSPACE_CHILD_TABLES) {
      await client.query(`DELETE FROM ${t} WHERE workspace_id = $1`, [id]);
    }
    await client.query('DELETE FROM workspaces WHERE id = $1', [id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    throw e;
  }
  client.release();
}

/**
 * DELETE /company — an OWNER closes their OWN company account.
 *
 * This deletes everything: every workspace and all of its data, the company's
 * provider configuration, and the company itself. It necessarily ends the caller's
 * own access — that is the point of closing an account, not a reason to forbid it.
 * Requiring a platform admin to do it would make account closure a support ticket,
 * which is the wrong answer for data a customer owns.
 *
 * The company is resolved SERVER-SIDE from the caller's active workspace, never
 * from the body (inv. 2), so an owner can only ever close their own.
 *
 * Reuses the same purge as the workspace delete, so the two cannot drift.
 * `admin_audit_log` deliberately survives: it records that this happened.
 */
export const closeOwnCompany: Handler = async (ctx, pool, req) => {
  const c = await pool.query<{ company_id: string | null }>(
    'SELECT company_id FROM workspaces WHERE id = $1',
    [ctx.workspaceId],
  );
  const companyId = c.rows[0]?.company_id;
  if (!companyId) return ok({ error: 'no active company' }, 400);

  const co = await pool.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyId]);
  if (!co.rows[0]) return ok({ error: 'not found' }, 404);
  const name = co.rows[0].name;

  // Typing the company name is the whole safety mechanism here: there is no undo,
  // and no sibling context to recover from afterwards.
  const confirm = typeof asObject(req.body).confirm_name === 'string' ? String(asObject(req.body).confirm_name) : '';
  if (confirm.trim() !== name) {
    return ok({ error: 'company name confirmation does not match' }, 400);
  }

  const ws = await pool.query<{ id: string }>('SELECT id FROM workspaces WHERE company_id = $1', [companyId]);
  for (const row of ws.rows) {
    await purgeWorkspace(pool, row.id);
  }
  await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);

  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'company.closed_by_owner', {
      company_id: companyId,
      name,
      workspaces_deleted: ws.rowCount ?? 0,
    }),
  );
  // `signed_out` tells the SPA to drop the session rather than retry requests that
  // can only 401 from here on.
  return ok({ deleted: true, workspaces_deleted: ws.rowCount ?? 0, signed_out: true });
};

/** PATCH /company — an OWNER renames their OWN company (derived from the active workspace). */
export const renameCompany: Handler = async (ctx, pool, req) => {
  const name = typeof asObject(req.body).name === 'string' ? String(asObject(req.body).name).trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const c = await pool.query<{ company_id: string }>('SELECT company_id FROM workspaces WHERE id = $1', [
    ctx.workspaceId,
  ]);
  const companyId = c.rows[0]?.company_id;
  if (!companyId) return ok({ error: 'no active company' }, 400);
  const { rows } = await pool.query('UPDATE companies SET name = $2 WHERE id = $1 RETURNING id, name, status', [
    companyId,
    name,
  ]);
  return ok({ company: rows[0] });
};

/**
 * PATCH /workspaces/:id — an OWNER renames a workspace IN THEIR OWN company.
 */
export const renameWorkspace: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const name = typeof asObject(req.body).name === 'string' ? String(asObject(req.body).name).trim() : '';
  if (!name) return ok({ error: 'name required' }, 400);
  const w = await pool.query<{ same_company: boolean }>(
    `SELECT (company_id = (SELECT company_id FROM workspaces WHERE id = $2)) AS same_company
       FROM workspaces WHERE id = $1`,
    [id, ctx.workspaceId],
  );
  if (!w.rows[0] || !w.rows[0].same_company) return ok({ error: 'not found' }, 404);
  const { rows } = await pool.query('UPDATE workspaces SET name = $2 WHERE id = $1 RETURNING id, name, status', [
    id,
    name,
  ]);
  return ok({ workspace: rows[0] });
};

/**
 * DELETE /workspaces/:id — an OWNER (company admin) permanently deletes a
 * workspace IN THEIR OWN company and ALL its data. Destructive + irreversible, so
 * the body must carry `confirm_name` matching the workspace's exact name. You
 * cannot delete the workspace you're currently in (switch away first).
 */
export const deleteWorkspace: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const confirm = typeof asObject(req.body).confirm_name === 'string' ? String(asObject(req.body).confirm_name) : '';
  // Target must belong to the SAME company as the caller's active workspace.
  const w = await pool.query<{ name: string; same_company: boolean }>(
    `SELECT w.name,
            (w.company_id = (SELECT company_id FROM workspaces WHERE id = $2)) AS same_company
       FROM workspaces w WHERE w.id = $1`,
    [id, ctx.workspaceId],
  );
  if (!w.rows[0] || !w.rows[0].same_company) return ok({ error: 'not found' }, 404);
  if (id === ctx.workspaceId) {
    return ok({ error: 'switch to another workspace before deleting this one' }, 400);
  }
  if (confirm.trim() !== w.rows[0].name) {
    return ok({ error: 'workspace name confirmation does not match' }, 400);
  }
  await purgeWorkspace(pool, id);
  return ok({ deleted: true });
};

/**
 * DELETE /admin/workspaces/:id — a PLATFORM admin deletes ANY workspace and ALL
 * its data (audited). Same name-confirmation guard; cross-tenant, so no company
 * scoping.
 */
export const adminDeleteWorkspace: Handler = async (ctx, pool, req) => {
  const id = req.params.id!;
  const confirm = typeof asObject(req.body).confirm_name === 'string' ? String(asObject(req.body).confirm_name) : '';
  const w = await pool.query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [id]);
  if (!w.rows[0]) return ok({ error: 'not found' }, 404);
  const name = w.rows[0].name;
  if (confirm.trim() !== name) {
    return ok({ error: 'workspace name confirmation does not match' }, 400);
  }
  await purgeWorkspace(pool, id);
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', id, 'admin.delete_workspace', { workspace_id: id, name }),
  );
  return ok({ deleted: true });
};

export const adminListWorkspaces: Handler = async (ctx, pool) => {
  const { rows } = await pool.query(
    'SELECT id, name, status, created_at FROM workspaces ORDER BY created_at',
  );
  // Listing ALL workspaces is inherently a cross-tenant action (only a platform
  // admin reaches this route, gated by view_all_workspaces) — always audit it.
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.list_workspaces', {
      count: rows.length,
    }),
  );
  return ok({ workspaces: rows });
};

/** GET /admin/mail-health — platform-wide deliverability. Aggregate, and audited. */
export const adminMailHealth: Handler = async (ctx, pool) => {
  const now = new Date();
  const health = withMicrosoftHealth(await loadMailHealth(pool, now), await loadMicrosoftHealth(pool, now));
  await writeAuditEntry(
    recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.mail_health', { status: health.status }),
  );
  return ok({ health });
};

/**
 * PUT /admin/mail-health/snds — connect Microsoft SNDS with its automated-access key.
 * The key is tried against Microsoft first; one that does not work writes nothing.
 */
export const adminConnectSnds: Handler = async (ctx, pool, req, deps) => {
  const key = extractSndsKey(asObject(req.body).access_key);
  if (!key) return ok({ error: 'Paste the "Daily data export" link from the SNDS Automated Data Access page' }, 400);
  const r = await connectSnds(pool, key, deps?.sndsHttp ?? fetchSndsHttp);
  if (!r.ok) return ok({ error: r.error }, 400);
  await writeAuditEntry(recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.snds_connect', {}));
  return ok({ connected: true });
};

/** DELETE /admin/mail-health/snds — forget the key and the data it fetched. */
export const adminDisconnectSnds: Handler = async (ctx, pool) => {
  await disconnectSnds(pool);
  await writeAuditEntry(recordCrossTenantAccess(ctx.userId ?? '', null, 'admin.snds_disconnect', {}));
  return ok({ connected: false });
};

/** POST /admin/mail-health/snds/refresh — read SNDS now instead of waiting for the timer. */
export const adminRefreshSnds: Handler = async (_ctx, pool, _req, deps) => {
  const connected = await refreshSnds(pool, deps?.sndsHttp ?? fetchSndsHttp);
  if (!connected) return ok({ error: 'SNDS is not connected' }, 409);
  return ok({ refreshed: true });
};

/** GET /admin/workspaces/:id — read ANOTHER workspace (cross-tenant). Audited. */
export const adminGetWorkspace: Handler = async (ctx, pool, req) => {
  const targetId = req.params.id!;
  const { rows } = await pool.query(
    'SELECT id, name, status, sending_identity, created_at FROM workspaces WHERE id = $1',
    [targetId],
  );
  if (!rows[0]) return ok({ error: 'not found' }, 404);
  // Reading a workspace OTHER than the active claim is the audited cross-tenant case.
  await handleAdminAccess(
    ctx,
    targetId,
    'admin.read_workspace',
    { workspace_id: targetId },
    writeAuditEntry,
  );
  return ok({ workspace: rows[0] });
};

// ---------------------------------------------------------------------------
// Ingest API (§7) — PUBLIC client-side "write keys" (identify + track), the way
// Segment/Mixpanel work. The key is public (embedded in front-end JS) and
// WRITE-ONLY: it can ONLY upsert a profile + record an event for ITS workspace,
// never read/update/delete. The workspace is derived from the key, NEVER a body
// field (inv.2). Management (create/list/revoke) is session-authed + workspace-
// scoped; the ingest lookup uses the request pool and is safe because the key
// hash maps uniquely to one workspace.
// ---------------------------------------------------------------------------

const INGEST_KEY_PREFIX = 'pk_live_';
/**
 * Secret keys carry a DIFFERENT prefix so a leaked one is recognisable on sight —
 * in a git diff, a log line, or a paste — rather than looking like the public key
 * it is safe to embed.
 */
const SECRET_KEY_PREFIX = 'sk_live_';

export type IngestKeyKind = 'public' | 'secret';

/** sha256 hex — the ingest key's stored + lookup form (the raw key is never stored). */
function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Mint a new key: the raw value, its hash (stored), a display prefix. */
function newIngestKey(kind: IngestKeyKind = 'public'): { raw: string; hash: string; prefix: string } {
  const raw = (kind === 'secret' ? SECRET_KEY_PREFIX : INGEST_KEY_PREFIX) + randomBytes(24).toString('base64url');
  return { raw, hash: sha256Hex(raw), prefix: raw.slice(0, 16) };
}

/**
 * Resolve the workspace for a raw ingest key, or null if unknown/revoked. Bumps
 * last_used_at. Cross-workspace lookup by hash — the key IS the credential; there
 * is no session workspace context at ingest.
 */
async function resolveIngestKey(
  pool: Pool,
  rawKey: string,
): Promise<{ workspaceId: string; kind: IngestKeyKind } | null> {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key.startsWith(INGEST_KEY_PREFIX) && !key.startsWith(SECRET_KEY_PREFIX)) return null;
  const { rows } = await pool.query<{ workspace_id: string; kind: IngestKeyKind }>(
    `UPDATE ingest_keys SET last_used_at = now()
      WHERE key_hash = $1 AND revoked_at IS NULL
      RETURNING workspace_id, kind`,
    [sha256Hex(key)],
  );
  const row = rows[0];
  return row ? { workspaceId: row.workspace_id, kind: row.kind } : null;
}

/** Ingest (identify/track) accepts either kind — a secret key is strictly more privileged. */
async function resolveIngestWorkspace(pool: Pool, rawKey: string): Promise<string | null> {
  return (await resolveIngestKey(pool, rawKey))?.workspaceId ?? null;
}

/**
 * Record a `profile_created` row in the workspace Activity log — parity with the
 * manual `createProfile` path so a profile created via the ingest API (/v1/track,
 * /v1/identify) shows up in Activity exactly like a UI/CSV creation. Call on the
 * SAME tx client ONLY when the upsert actually CREATED the profile (never on an
 * update — activity must not be flooded per event).
 */
export async function logProfileCreated(client: PoolClient, ws: string, profileId: string, detail: string): Promise<void> {
  await client.query(
    `INSERT INTO activity_log (workspace_id, profile_id, source, type, outcome, detail)
     VALUES ($1, $2, 'profile', 'profile_created', 'info', $3)`,
    [ws, profileId, detail],
  );
}

/**
 * Upsert a profile by IDENTITY (email and/or phone), merging traits. "Prefer email, don't
 * steal the phone": when an email is present it is the primary key; a phone is attached
 * only if the profile has none yet AND the phone isn't already owned by another profile.
 * A phone-only identity upserts on (workspace, phone). Reserved keys are stripped from
 * traits (email/phone are core, never dynamic attributes).
 */
export async function upsertProfileByIdentity(
  client: PoolClient,
  ws: string,
  identity: { email: string | null; phone: string | null },
  traits: Record<string, unknown>,
): Promise<{ id: string; created: boolean }> {
  const { email, phone } = identity;
  const merged = JSON.stringify(stripReservedAttributes(traits));
  let id: string;
  let created: boolean;
  if (email) {
    const { rows } = await client.query<{ id: string; created: boolean; phone: string | null }>(
      `INSERT INTO profiles (workspace_id, email, attributes)
         VALUES ($1, $2, '{"unsubscribed": false}'::jsonb || $3::jsonb)
       ON CONFLICT (workspace_id, email)
         DO UPDATE SET attributes = profiles.attributes || $3::jsonb
       RETURNING id, (xmax = 0) AS created, phone`,
      [ws, email, merged],
    );
    const row = rows[0]!;
    id = row.id;
    created = row.created;
    // Attach the phone only if free (don't steal it from another profile). A unique race
    // → the UPDATE affects 0 rows / throws on the partial index → leave as-is.
    if (phone && !row.phone) {
      const owner = await phoneOwner(client, ws, phone);
      if (!owner || owner === id) {
        await client
          .query('UPDATE profiles SET phone = $3 WHERE workspace_id = $1 AND id = $2 AND phone IS NULL', [ws, id, phone])
          .catch(() => undefined);
      }
    }
  } else {
    const { rows } = await client.query<{ id: string; created: boolean }>(
      `INSERT INTO profiles (workspace_id, phone, attributes)
         VALUES ($1, $2, '{"unsubscribed": false}'::jsonb || $3::jsonb)
       ON CONFLICT (workspace_id, phone) WHERE phone IS NOT NULL
         DO UPDATE SET attributes = profiles.attributes || $3::jsonb
       RETURNING id, (xmax = 0) AS created`,
      [ws, phone, merged],
    );
    id = rows[0]!.id;
    created = rows[0]!.created;
  }
  await client.query(
    `INSERT INTO profile_features (profile_id, workspace_id) VALUES ($1, $2) ON CONFLICT (profile_id) DO NOTHING`,
    [id, ws],
  );
  return { id, created };
}

/** Resolve + normalize an ingest identity (email and/or phone) per the workspace policy. */
async function ingestIdentityFrom(pool: Pool, ws: string, b: Record<string, unknown>): Promise<IdentityResult> {
  const lower = await lowercaseEmailsEnabled(pool, ws);
  const country = await defaultPhoneCountry(pool, ws);
  return resolveIdentity(
    { email: b.email, phone: b.phone },
    { defaultCountry: country, emailPolicy: (e) => applyEmailPolicy(e, lower) },
  );
}

function objOrEmpty(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * POST /v1/track (public, key-authed) — record an event, upserting the profile by
 * email first. Body: { email, event, properties?, traits? }. Mirrors the ingested-
 * event path (features recompute + segment re-eval + event/profile enrollment).
 */
/**
 * POST /v1/send — send a designed transactional template, with parameters.
 *
 * Authenticated by the same ingest API key as /v1/track: the key IS the credential
 * and it resolves the workspace, so a caller can never name a workspace it does not
 * hold a key for (inv. 2).
 *
 * The recipient is upserted as a profile. `messages_log.profile_id` is NOT NULL, and
 * having the person on file is what gives bounce handling, the send in their
 * timeline, and delivery stats — a transactional send that vanished from the record
 * would be the one you most wanted to trace when a customer says "I never got my
 * code".
 */
/**
 * Send a transactional SMS / WhatsApp message.
 *
 * The text sibling of the email path above: same key, same `data.*` merge, same
 * consent-by-default rule. What differs is that text has no deliverability signal —
 * no bounce, no complaint feedback loop — so the only gate is the channel opt-out,
 * and the recipient is identified by phone rather than email.
 */
async function sendTransactionalText(
  pool: Pool,
  ws: string,
  parsed: TransactionalRequest,
  tpl: { id: string; body: string; transactional_medium: string | null },
  deps: LocalApiDeps,
): Promise<HandlerResponse> {
  const medium: Medium = tpl.transactional_medium === 'whatsapp' ? 'whatsapp' : 'sms';
  if (!tpl.body.trim()) return ok({ error: `template '${parsed.template}' has no content yet` }, 409);
  // The key alone decides the medium, so a caller can address a text message
  // without realising it. Silently dropping the files would look like a send that
  // worked; say what happened instead.
  if (parsed.attachments.length > 0) {
    return ok(
      { error: `'${parsed.template}' is an ${medium.toUpperCase()} message, and text messages can't carry attachments` },
      400,
    );
  }
  if (parsed.calendar) {
    return ok(
      { error: `'${parsed.template}' is an ${medium.toUpperCase()} message, and a meeting invite can only be emailed` },
      400,
    );
  }
  if (parsed.cc.length > 0 || parsed.bcc.length > 0) {
    return ok(
      { error: `'${parsed.template}' is an ${medium.toUpperCase()} message, and text messages have no cc or bcc` },
      400,
    );
  }

  // One text per recipient, each rendered for that person — the same fan-out the
  // email path does, for the same reason: a list of recipients means everyone gets
  // a message written for them, and one person's opt-out must not touch the rest.
  const defaultCountry = await defaultPhoneCountry(pool, ws);
  const reader = {
    query: async <T = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      const r = await pool.query(text, values ? [...values] : undefined);
      return { rows: r.rows as T[] };
    },
  };
  // A real '019'/Meta gateway when the company configured one, else the
  // deterministic MOCK — so dev and e2e send text for real, offline.
  const cfg = await channelConfigForWorkspace(reader, ws, medium);
  const provider = resolveChannelProvider(medium, cfg ?? undefined, deps.channelHttp);

  const results: TransactionalSendResult[] = [];
  for (const rawTo of parsed.to) {
    results.push(
      await sendOneTransactionalText({ pool, ws, to: rawTo, parsed, tpl, medium, defaultCountry, provider }),
    );
  }

  if (!parsed.toIsList) {
    const only = results[0]!;
    if (only.sent) return ok({ sent: true, message_id: only.message_id, medium }, 200);
    // A bad number is the caller's mistake to fix, not a decision about the
    // recipient — so it is a 400, while a consent skip is a deliberate 200.
    if (only.invalid) return ok({ error: `'to' is not a valid phone number: ${only.to}` }, 400);
    return only.error !== undefined
      ? ok({ sent: false, error: only.error }, 502)
      : ok({ sent: false, reason: only.reason }, 200);
  }
  return ok(
    { sent: results.filter((r) => r.sent).length, requested: results.length, results, medium },
    200,
  );
}

/**
 * Send the text template to ONE recipient. Never throws — a failure comes back as
 * that recipient's result so the rest of the list still goes.
 */
async function sendOneTransactionalText(args: {
  pool: Pool;
  ws: string;
  to: string;
  parsed: TransactionalRequest;
  tpl: { id: string; body: string; transactional_medium: string | null };
  medium: Medium;
  defaultCountry: string | null;
  provider: ChannelProvider;
}): Promise<TransactionalSendResult> {
  const { pool, ws, to, parsed, tpl, medium, defaultCountry, provider } = args;
  // The workspace's default country turns a national number into E.164; without
  // one, only fully international numbers resolve.
  const phone = normalizePhone(to, defaultCountry);

  // Consent is profile-keyed, so an opt-out survives a change of phone number.
  const r = await pool.query<{ profile_id: string | null; opted_out: boolean }>(
    `SELECT p.id AS profile_id, (o.profile_id IS NOT NULL) AS opted_out
       FROM (SELECT $2::text AS phone) x
       LEFT JOIN profiles p ON p.workspace_id = $1 AND p.phone = x.phone
       LEFT JOIN channel_optouts o
              ON o.workspace_id = $1 AND o.profile_id = p.id AND o.medium_group = 'sms_whatsapp'`,
    [ws, phone ?? ''],
  );
  const state = r.rows[0];
  const verdict = decideTransactionalText(
    { phone, optedOut: state?.opted_out === true },
    { ignoreMarketingConsent: parsed.ignoreUnsubscribe },
  );
  if (!verdict.send) {
    return phone
      ? { to, sent: false, reason: verdict.reason }
      : { to, sent: false, reason: verdict.reason, invalid: true };
  }

  const idres = await ingestIdentityFrom(pool, ws, { phone: phone! });
  if (!idres.ok) return { to, sent: false, error: idres.error };

  let profileId: string;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const up = await upsertProfileByIdentity(client, ws, idres.identity, {});
    profileId = up.id;
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    return { to, sent: false, error: e instanceof Error ? e.message : 'could not record the recipient' };
  } finally {
    client.release();
  }

  const profile = await pool.query<{ email: string | null; phone: string | null; attributes: Record<string, unknown> | null }>(
    'SELECT id, email, phone, external_id, email_status, created_at, attributes FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ws, profileId],
  );
  const merge = { ...customerMerge(profile.rows[0] ?? {}), ...dataMerge(parsed.data) };
  const js = makeTemplateJs({ customer: customerJsObject(profile.rows[0] ?? {}), data: parsed.data });
  const body = renderTemplateBody(tpl.body, merge, js);

  let providerMessageId: string;
  try {
    ({ providerMessageId } = await provider.send({ to: phone!, body }));
  } catch (e) {
    return { to, sent: false, error: e instanceof Error ? e.message : 'send failed' };
  }

  await withTx(pool, async (c) => {
    await c.query(
      `INSERT INTO messages_log (workspace_id, profile_id, ses_message_id, status, medium, template_key)
       VALUES ($1, $2, $3, 'sent', $4, $5)`,
      [ws, profileId, providerMessageId, medium, parsed.template],
    );
    // WhatsApp is two-way: an API send also lands in the person's conversation.
    if (medium === 'whatsapp') {
      const rec = buildWhatsAppOutboundRecord({ workspaceId: ws, profileId, phone: phone!, wamid: providerMessageId, message: { body } });
      await c.query(rec.text, rec.values as unknown[]);
    }
  });
  return { to, sent: true, message_id: providerMessageId };
}

export async function sendTransactional(
  pool: Pool,
  rawKey: string,
  body: unknown,
  deps: LocalApiDeps,
): Promise<HandlerResponse> {
  // Sending demands a SECRET key. The public write key is documented as safe to
  // embed in front-end code; honouring it here would let anyone who reads a
  // customer's page source send mail from their verified domain to any address —
  // a spam relay running on our sending reputation.
  const auth = await resolveIngestKey(pool, rawKey);
  if (!auth) return ok({ error: 'invalid or revoked API key' }, 401);
  if (auth.kind !== 'secret') {
    return ok(
      {
        error:
          'this endpoint needs a SECRET key (sk_live_…), not the public write key — mint one in Workspace settings → API keys and keep it server-side',
      },
      401,
    );
  }
  const ws = auth.workspaceId;

  const parsed = parseTransactionalRequest(body);
  if ('error' in parsed) return ok({ error: parsed.error }, 400);

  // The message is addressed by its STABLE KEY, so what sits behind it can change
  // without the caller's code changing. One key namespace spans email and text, so
  // the integrator never has to say which medium 'otp' is — the message knows.
  const t = await pool.query<{
    id: string;
    subject: string | null;
    compiled_html: string | null;
    sender_id: string | null;
  }>(
    `SELECT id, subject, compiled_html, sender_id
       FROM email_templates
      WHERE workspace_id = $1 AND transactional_key = $2
      LIMIT 1`,
    [ws, parsed.template],
  );
  const tpl = t.rows[0];

  if (!tpl) {
    const txt = await pool.query<{ id: string; body: string; transactional_medium: string | null }>(
      `SELECT id, body, transactional_medium
         FROM text_templates
        WHERE workspace_id = $1 AND transactional_key = $2
        LIMIT 1`,
      [ws, parsed.template],
    );
    if (txt.rows[0]) {
      return sendTransactionalText(pool, ws, parsed, txt.rows[0], deps);
    }
    return ok(
      { error: `no transactional template with key '${parsed.template}' in this workspace` },
      404,
    );
  }

  if (!tpl.compiled_html) return ok({ error: `template '${parsed.template}' has no content yet` }, 409);
  if (!tpl.sender_id) return ok({ error: `template '${parsed.template}' has no From address set` }, 409);
  const bad = parsed.to.find((a) => !isEmailAddress(a));
  if (bad) return ok({ error: `'to' is not a valid email address: ${bad}` }, 400);

  const sender = await pool.query<{ name: string; email: string }>(
    'SELECT name, email FROM domain_senders WHERE workspace_id = $1 AND id = $2',
    [ws, tpl.sender_id],
  );
  const from = sender.rows[0] ? `${sender.rows[0].name} <${sender.rows[0].email}>` : null;
  if (!from) return ok({ error: `template '${parsed.template}' has an invalid From address` }, 409);

  // Screen the COPIES once — they are the same on every message. Deliverability and
  // complaints apply to any address we put on the wire; consent does not: a cc'd
  // accountant never subscribed, so their unsubscribe from a newsletter says nothing
  // about an invoice copy. A blocked copy is dropped and the rest still go, because
  // a stale archive address must never cost a recipient their receipt.
  const copies = [...parsed.cc, ...parsed.bcc];
  const blocked = new Set<string>();
  if (copies.length > 0) {
    const { rows: supp } = await pool.query<{ email: string; reason: string }>(
      'SELECT email::text AS email, reason FROM suppressions WHERE workspace_id = $1 AND email = ANY($2::citext[])',
      [ws, copies],
    );
    for (const r of supp) if (blocksCopy(r.reason)) blocked.add(r.email.toLowerCase());
  }
  const cc = parsed.cc.filter((a) => !blocked.has(a.toLowerCase()));
  const bcc = parsed.bcc.filter((a) => !blocked.has(a.toLowerCase()));
  const droppedCc = parsed.cc.filter((a) => blocked.has(a.toLowerCase()));
  const droppedBcc = parsed.bcc.length - bcc.length;

  const { ses } = await emailSenderForWorkspace(pool, ws, deps);
  const attachments = parsed.attachments.map((a) => ({
    filename: a.filename,
    contentType: a.contentType,
    content: a.content,
  }));
  const attachedBytes = parsed.attachments.reduce((n, a) => n + a.bytes, 0);

  const results: TransactionalSendResult[] = [];
  for (const addr of parsed.to) {
    results.push(
      await sendOneTransactionalEmail({
        pool,
        ws,
        to: addr,
        parsed,
        tpl: { subject: tpl.subject, compiled_html: tpl.compiled_html },
        from,
        cc,
        bcc,
        ses,
        attachments,
        attachedBytes,
      }),
    );
  }

  const droppedBlock =
    droppedCc.length > 0 || droppedBcc > 0
      ? { dropped: { cc: droppedCc, bcc: droppedBcc, reason: 'suppressed — hard bounce or spam complaint' } }
      : {};

  // The response mirrors the request. A caller that passed a single string keeps the
  // exact shape it integrated against; only a caller that asked for several
  // recipients gets a list back, where a partial result is meaningful.
  if (!parsed.toIsList) {
    const only = results[0]!;
    if (only.sent) {
      return ok(
        {
          sent: true,
          message_id: only.message_id,
          ...(parsed.attachments.length > 0 ? { attachments: parsed.attachments.length } : {}),
          recipients: { to: 1, cc: cc.length, bcc: bcc.length },
          ...droppedBlock,
        },
        200,
      );
    }
    // A refusal is a decision (200); a transport failure is not (502).
    return only.error !== undefined
      ? ok({ sent: false, error: only.error }, 502)
      : ok({ sent: false, reason: only.reason }, 200);
  }

  const sentCount = results.filter((r) => r.sent).length;
  return ok(
    {
      sent: sentCount,
      requested: results.length,
      results,
      ...(parsed.attachments.length > 0 ? { attachments: parsed.attachments.length } : {}),
      recipients: { to: sentCount, cc: cc.length, bcc: bcc.length },
      ...droppedBlock,
    },
    200,
  );
}

/** One recipient's outcome. A skip is a decision; an error is a transport failure. */
interface TransactionalSendResult {
  readonly to: string;
  readonly sent: boolean;
  readonly message_id?: string;
  readonly reason?: string;
  readonly error?: string;
  /** Text only: the number could not be parsed — the caller's mistake, not a decision. */
  readonly invalid?: boolean;
}

/**
 * Send the template to ONE recipient: their consent, their profile, their render,
 * their message id.
 *
 * Each recipient is independent by design — the whole point of a list of `to`
 * addresses is that everyone gets a message written for them, so one person's
 * unsubscribe or dead mailbox must not touch anyone else's copy. Never throws: a
 * failure is returned as this recipient's result so the loop continues.
 */
/**
 * The From header as a calendar ORGANIZER. Gmail and Outlook only offer RSVP when
 * the organizer matches the address the mail actually came from.
 */
function organizerFromHeader(from: string): { email: string; name?: string } {
  const display = /^(.*)<\s*([^<>\s]+)\s*>$/.exec(from.trim())?.[1]?.trim().replace(/^"|"$/g, '');
  const email = parseFromAddress(from) ?? from.trim();
  return display ? { email, name: display } : { email };
}

/**
 * The invite for ONE recipient, rendered and encoded.
 *
 * Built per recipient rather than once: the ATTENDEE is this person, and the title,
 * description and location carry merge tags like everything else. Plain-text
 * rendering — an ICS is not HTML, so escaping would put a literal `&amp;` in the
 * meeting title.
 */
function buildRecipientInvite(
  cal: ParsedCalendar,
  args: { to: string; cc: readonly string[]; from: string; subject: string; merge: Record<string, string>; js?: TemplateJs },
): { ics: string; method: 'REQUEST' | 'CANCEL' } {
  const r = (v: string | undefined): string | undefined => (v === undefined ? undefined : renderExpression(v, args.merge, args.js));
  const organizer = cal.organizer ?? organizerFromHeader(args.from);
  return {
    method: cal.method,
    ics: buildIcs({
      uid: cal.uid,
      method: cal.method,
      sequence: cal.sequence,
      // The subject is nearly always the right title, and it is already rendered.
      summary: r(cal.summary) || args.subject,
      start: cal.start,
      end: cal.end,
      description: r(cal.description),
      location: r(cal.location),
      url: cal.url,
      organizer,
      // The visible recipients only. A bcc named as an ATTENDEE would be printed in
      // the guest list every invitee can read, which is the opposite of blind.
      attendees: [{ email: args.to }, ...args.cc.map((email) => ({ email }))],
    }),
  };
}

async function sendOneTransactionalEmail(args: {
  pool: Pool;
  ws: string;
  to: string;
  parsed: TransactionalRequest;
  tpl: { subject: string | null; compiled_html: string };
  from: string;
  cc: readonly string[];
  bcc: readonly string[];
  ses: SesEmailClient;
  attachments: ReadonlyArray<{ filename: string; contentType: string; content: string }>;
  attachedBytes: number;
}): Promise<TransactionalSendResult> {
  const { pool, ws, to, parsed, tpl, from, cc, bcc, ses, attachments, attachedBytes } = args;

  // Recipient state BEFORE deciding: suppression reason and the profile's own
  // deliverability status are separate signals and either can block.
  const r = await pool.query<{ profile_id: string | null; email_status: string | null; reason: string | null }>(
    `SELECT p.id AS profile_id, p.email_status, s.reason
       FROM (SELECT $2::citext AS email) x
       LEFT JOIN profiles p ON p.workspace_id = $1 AND p.email = x.email
       LEFT JOIN suppressions s ON s.workspace_id = $1 AND s.email = x.email`,
    [ws, to],
  );
  const state = r.rows[0];
  const verdict = decideTransactionalSend(
    { email: to, suppressionReason: state?.reason ?? null, emailStatus: state?.email_status ?? null },
    { ignoreMarketingConsent: parsed.ignoreUnsubscribe },
  );
  if (!verdict.send) return { to, sent: false, reason: verdict.reason };

  const idres = await ingestIdentityFrom(pool, ws, { email: to });
  if (!idres.ok) return { to, sent: false, error: idres.error };

  let profileId: string;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const up = await upsertProfileByIdentity(client, ws, idres.identity, {});
    profileId = up.id;
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    return { to, sent: false, error: e instanceof Error ? e.message : 'could not record the recipient' };
  } finally {
    client.release();
  }

  const profile = await pool.query<{ email: string | null; attributes: Record<string, unknown> | null }>(
    'SELECT id, email, phone, external_id, email_status, created_at, attributes FROM profiles WHERE workspace_id = $1 AND id = $2',
    [ws, profileId],
  );
  // Rendered per recipient: this is what makes several `to` addresses different
  // from cc, where everyone reads the primary's name.
  const merge = { ...customerMerge(profile.rows[0] ?? {}), ...dataMerge(parsed.data) };
  const js = makeTemplateJs({ customer: customerJsObject(profile.rows[0] ?? {}), data: parsed.data });
  const rendered = renderTransactional({ subject: tpl.subject ?? '', html: tpl.compiled_html }, merge, undefined, js);

  const messageId = randomUUID();
  try {
    await ses.sendEmail({
      from,
      to,
      ...(cc.length > 0 ? { cc: [...cc] } : {}),
      ...(bcc.length > 0 ? { bcc: [...bcc] } : {}),
      subject: rendered.subject,
      html: rendered.html,
      messageId,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(parsed.calendar
        ? {
            calendar: buildRecipientInvite(parsed.calendar, {
              to,
              cc,
              from,
              subject: rendered.subject,
              merge,
              js,
            }),
          }
        : {}),
    });
  } catch (e) {
    return { to, sent: false, error: e instanceof Error ? e.message : 'send failed' };
  }

  // The copies are recorded ON the message. A bounce report names the address that
  // failed, and without this there is no way to tell whether that address was even
  // on this message — so a report naming anyone at all would suppress them. The
  // template key and link hosts are what a refusal can be traced back to: the body
  // is not kept, and a caller may supply all of it.
  await pool.query(
    `INSERT INTO messages_log (workspace_id, profile_id, ses_message_id, status, medium, cc_addresses, bcc_addresses, subject, template_key, link_hosts)
     VALUES ($1, $2, $3, 'sent', 'email', $4, $5, $6, $7, $8)`,
    [ws, profileId, messageId, [...cc], [...bcc], rendered.subject, parsed.template, linkHosts(rendered.html)],
  );
  // Attachment bytes are metered per MESSAGE: with several recipients the same file
  // crosses the wire once per message, so that is what it costs.
  if (attachedBytes > 0) {
    const inc = buildUsageCounterIncrement(ws, new Date(), 'attachment_bytes', attachedBytes);
    await pool.query(inc.text, [...inc.values]);
  }
  // SES bills per RECIPIENT, so a message with copies costs more than one send.
  // Counted separately from `emails_sent`, which the monthly rollup derives from
  // messages_log (one row per message) and would overwrite.
  const recipientCount = 1 + cc.length + bcc.length;
  if (recipientCount > 1) {
    const inc = buildUsageCounterIncrement(ws, new Date(), 'email_recipients', recipientCount);
    await pool.query(inc.text, [...inc.values]);
  }
  return { to, sent: true, message_id: messageId };
}

export async function ingestTrack(pool: Pool, rawKey: string, body: unknown): Promise<HandlerResponse> {
  const ws = await resolveIngestWorkspace(pool, rawKey);
  if (!ws) return ok({ error: 'invalid or revoked API key' }, 401);
  const b = asObject(body);
  const idres = await ingestIdentityFrom(pool, ws, b);
  if (!idres.ok) return ok({ error: idres.error }, idres.status);
  const type = typeof b.event === 'string' ? b.event.trim() : '';
  if (!type) return ok({ error: 'an event name is required' }, 400);
  const properties = objOrEmpty(b.properties);
  const traits = objOrEmpty(b.traits);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id, created } = await upsertProfileByIdentity(client, ws, idres.identity, traits);
    const ins = await client.query<{ event_id: string }>(
      `INSERT INTO events (event_id, workspace_id, profile_id, type, occurred_at, payload)
         VALUES (gen_random_uuid(), $1, $2, $3, now(), $4::jsonb) RETURNING event_id`,
      [ws, id, type, JSON.stringify(properties)],
    );
    const eventId = ins.rows[0]!.event_id;
    await recomputeFeaturesAndSegments(client, ws, id);
    if (created) {
      await logProfileCreated(client, ws, id, 'created via API (track)');
      await enrollFromProfileChange(enrollDepsOnClient(client), { workspace_id: ws, profile_id: id, change: 'created' });
    }
    await enrollFromEvent(enrollDepsOnClient(client), {
      workspace_id: ws,
      profile_id: id,
      type,
      payload: properties,
      event_id: eventId,
    });
    await client.query('COMMIT');
    return ok({ ok: true, profile_id: id, event_id: eventId }, 202);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * POST /v1/identify (public, key-authed) — upsert a profile + its traits by email.
 * Body: { email, traits? }.
 */
export async function ingestIdentify(pool: Pool, rawKey: string, body: unknown): Promise<HandlerResponse> {
  const ws = await resolveIngestWorkspace(pool, rawKey);
  if (!ws) return ok({ error: 'invalid or revoked API key' }, 401);
  const b = asObject(body);
  const idres = await ingestIdentityFrom(pool, ws, b);
  if (!idres.ok) return ok({ error: idres.error }, idres.status);
  const traits = objOrEmpty(b.traits);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id, created } = await upsertProfileByIdentity(client, ws, idres.identity, traits);
    await recomputeFeaturesAndSegments(client, ws, id);
    if (created) await logProfileCreated(client, ws, id, 'created via API (identify)');
    await enrollFromProfileChange(enrollDepsOnClient(client), {
      workspace_id: ws,
      profile_id: id,
      change: created ? 'created' : 'updated',
    });
    await client.query('COMMIT');
    return ok({ ok: true, profile_id: id, created }, 202);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** POST /ingest-keys — mint a key. `kind: 'secret'` for a server-side sending key. */
export const createIngestKey: Handler = async (ctx, pool, req) => {
  const b = asObject(req.body);
  const label = typeof b.label === 'string' ? b.label.trim() : '';
  const kind: IngestKeyKind = b.kind === 'secret' ? 'secret' : 'public';
  const { raw, hash, prefix } = newIngestKey(kind);
  const { rows } = await pool.query<{ id: string; created_at: string }>(
    // A PUBLIC key is embedded in front-end code anyway, so storing the full value
    // costs nothing and lets the UI offer it again. A SECRET key is stored as a
    // hash only: shown once, and unrecoverable afterwards by design.
    `INSERT INTO ingest_keys (workspace_id, key_hash, key_prefix, key_full, label, kind)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
    [ctx.workspaceId, hash, prefix, kind === 'secret' ? null : raw, label || null, kind],
  );
  return ok(
    { id: rows[0]!.id, key: raw, key_prefix: prefix, kind, label: label || null, created_at: rows[0]!.created_at },
    201,
  );
};

/** GET /ingest-keys — list keys. key_full is the copyable public value (null for
 *  keys minted before it was stored — those show by prefix only). */
export const listIngestKeys: Handler = async (ctx, pool) => {
  const { rows } = await pool.query(
    `SELECT id, key_prefix, key_full, kind, label, created_at, revoked_at, last_used_at
       FROM ingest_keys WHERE workspace_id = $1 ORDER BY created_at DESC`,
    [ctx.workspaceId],
  );
  return ok({ keys: rows });
};

/** DELETE /ingest-keys/:id — revoke a key (ingest refuses it immediately). */
export const revokeIngestKey: Handler = async (ctx, pool, req) => {
  const { rowCount } = await pool.query(
    `UPDATE ingest_keys SET revoked_at = now()
       WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL`,
    [req.params.id, ctx.workspaceId],
  );
  if (!rowCount) return ok({ error: 'not found' }, 404);
  return ok({ revoked: 1 });
};

/** Map a route key → its handler. */
export const HANDLERS: Readonly<Record<string, Handler>> = {
  'GET /workspace/mcp-tokens': listMcpTokens,
  'POST /workspace/mcp-tokens': createMcpToken,
  'DELETE /workspace/mcp-tokens/:id': revokeMcpToken,
  'GET /me': getMe,
  'GET /ingest-keys': listIngestKeys,
  'POST /ingest-keys': createIngestKey,
  'DELETE /ingest-keys/:id': revokeIngestKey,
  'PATCH /me': updateMe,
  'GET /workspace/members': listMembers,
  'GET /company/workspaces': getCompanyWorkspaces,
  'POST /workspaces': createWorkspace,
  'PATCH /company': renameCompany,
  'DELETE /company': closeOwnCompany,
  'PATCH /workspaces/:id': renameWorkspace,
  'DELETE /workspaces/:id': deleteWorkspace,
  'POST /workspace/members': addMember,
  'PATCH /workspace/members': updateMember,
  'GET /company/users': listCompanyUsers,
  'POST /company/users': addCompanyUser,
  'PATCH /company/users': updateCompanyUser,
  'DELETE /company/users/:userId': removeCompanyUser,
  'PUT /company/users/:userId/password': setCompanyUserPassword,
  'GET /workspace/settings': getWorkspaceSettings,
  'GET /workspace/theme-colors': getThemeColors,
  'PUT /workspace/settings': updateWorkspaceSettings,
  'GET /company/ses-config': getCompanySesConfig,
  'PUT /company/ses-config': putCompanySesConfig,
  'DELETE /company/ses-config': deleteCompanySesConfig,
  'GET /company/r2-config': getCompanyR2Config,
  'PUT /company/r2-config': putCompanyR2Config,
  'DELETE /company/r2-config': deleteCompanyR2Config,
  'POST /company/r2-config/test': testCompanyR2Config,
  'GET /company/connectors': listCompanyConnectors,
  'PUT /company/connectors': putCompanyConnector,
  'DELETE /company/connectors/:id': deleteCompanyConnector,
  'GET /company/channels': getCompanyChannels,
  'GET /company/readiness': getWorkspaceReadiness,
  'GET /company/channel-config': getCompanyChannelConfig,
  'PUT /company/channel-config': putCompanyChannelConfig,
  'DELETE /company/channel-config': deleteCompanyChannelConfig,
  'GET /workspace/whatsapp': getWorkspaceWhatsapp,
  'GET /whatsapp/conversations': listWhatsappConversations,
  'GET /whatsapp/conversations/:id': getWhatsappConversation,
  'GET /whatsapp/conversations/:id/messages': listWhatsappMessages,
  'POST /whatsapp/conversations/:id/messages': sendWhatsappConversationMessage,
  'POST /whatsapp/conversations/:id/read': markWhatsappConversationRead,
  'POST /whatsapp/messages/:id/retry': retryWhatsappMessage,
  'GET /whatsapp/unread': getWhatsappUnread,
  'GET /profiles/:id/whatsapp': getProfileWhatsapp,
  'POST /profiles/:id/whatsapp/messages': sendProfileWhatsappMessage,
  'PUT /workspace/whatsapp': putWorkspaceWhatsapp,
  'POST /workspace/whatsapp/embedded-signup': postWorkspaceWhatsappEmbeddedSignup,
  'DELETE /workspace/whatsapp': deleteWorkspaceWhatsapp,
  'GET /whatsapp/templates': listWhatsappTemplates,
  'POST /whatsapp/templates': createWhatsappTemplate,
  'DELETE /whatsapp/templates/:name': deleteWhatsappTemplate,
  'GET /company/logo': getCompanyLogo,
  'PUT /company/logo': putCompanyLogo,
  'DELETE /company/logo': deleteCompanyLogo,
  'GET /sending-domains': listSendingDomains,
  'POST /sending-domains': createSendingDomain,
  'GET /sending-domains/:id': getSendingDomain,
  'POST /sending-domains/:id/check': checkSendingDomain,
  'DELETE /sending-domains/:id': deleteSendingDomain,
  'GET /domain-senders': listDomainSenders,
  'POST /domain-senders': createDomainSender,
  'PATCH /domain-senders/:id': updateDomainSender,
  'DELETE /domain-senders/:id': deleteDomainSender,
  'GET /topics': listTopics,
  'POST /topics': createTopic,
  'PATCH /topics/:id': updateTopic,
  'DELETE /topics/:id': deleteTopic,
  'GET /profiles/:id/subscriptions': listProfileSubscriptions,
  'PUT /profiles/:id/subscriptions': setProfileSubscriptions,
  'PUT /profiles/:id/global-subscription': setProfileGlobalSubscription,
  'PUT /profiles/:id/topic-subscriptions/:topicId': setProfileTopicSubscription,
  'PUT /profiles/:id/channel-subscriptions/:group': setProfileChannelSubscription,
  'GET /text-templates': listTextTemplates,
  'GET /text-templates/:id': getTextTemplate,
  'POST /text-templates': createTextTemplate,
  'PUT /text-templates/:id': updateTextTemplate,
  'PUT /text-templates/:id/transactional-key': setTextTemplateTransactionalKey,
  'DELETE /text-templates/:id': deleteTextTemplate,
  'GET /segments': listSegments,
  'GET /segments/:id': getSegment,
  'POST /segments': createSegment,
  'PUT /segments/:id': updateSegment,
  'POST /segments/preview': previewSegment,
  'GET /segments/:id/members': getSegmentMembers,
  'POST /segments/:id/members': addSegmentMembers,
  'DELETE /segments/:id/members': removeSegmentMembers,
  'POST /segments/:id/import-csv': importCsvMembers,
  'GET /email-components': listEmailComponents,
  'GET /email-components/:id': getEmailComponent,
  'POST /email-components': createEmailComponent,
  'PUT /email-components/:id': updateEmailComponent,
  'DELETE /email-components/:id': deleteEmailComponent,
  'GET /templates': listTemplates,
  'GET /templates/:id/history': getTemplateHistory,
  'POST /templates': createTemplate,
  'GET /templates/:id': getTemplate,
  'PUT /templates/:id': updateTemplate,
  'DELETE /templates/:id': deleteTemplate,
  'POST /templates/:id/clone': cloneTemplate,
  'POST /templates/:id/duplicate': duplicateTemplate,
  'PUT /templates/:id/transactional-key': setTemplateTransactionalKey,
  'POST /assets': uploadAsset,
  'POST /assets/backfill-r2': backfillAssetsR2,
  'GET /assets': listAssets,
  'POST /asset-folders': createAssetFolder,
  'PATCH /assets/:id': updateAsset,
  'DELETE /assets/:id': deleteAsset,
  'PATCH /asset-folders': renameAssetFolder,
  'DELETE /asset-folders': deleteAssetFolder,
  'GET /broadcasts': listBroadcasts,
  'POST /broadcasts': createBroadcast,
  'POST /broadcasts/audience-preview': previewBroadcastAudience,
  'GET /broadcasts/:id': getBroadcast,
  'GET /broadcasts/:id/preview': previewBroadcast,
  'PUT /broadcasts/:id': updateBroadcast,
  'DELETE /broadcasts/:id': deleteBroadcast,
  'POST /broadcasts/:id/duplicate': duplicateBroadcast,
  'POST /broadcasts/:id/send': sendBroadcast,
  'GET /automations': listAutomations,
  'GET /automations/:id': getAutomation,
  'GET /automations/:id/versions': listAutomationVersions,
  'GET /automations/:id/enrollments': listAutomationEnrollments,
  'POST /automations/:id/enrollments/:profileId/remove': removeFromAutomation,
  'DELETE /automations/:id/draft': discardAutomationDraft,
  'PATCH /automations/:id/versions/:versionId': renameAutomationVersion,
  'POST /automations': createAutomation,
  'DELETE /automations/:id': deleteAutomation,
  'PUT /automations/:id': updateAutomation,
  'PUT /automations/:id/draft': saveAutomationDraft,
  'POST /automations/:id/publish': publishAutomation,
  'POST /automations/:id/revert': revertAutomation,
  'POST /automations/:id/activate': activateAutomation,
  'POST /automations/:id/pause': pauseAutomation,
  'POST /automations/:id/resume': resumeAutomation,
  'POST /automations/:id/archive': archiveAutomation,
  'POST /automations/:id/send-nodes/:nodeId/attach-template': attachAutomationSendTemplate,
  'POST /automations/:id/send-nodes/:nodeId/test-send': testSendAutomationStep,
  'GET /automations/:id/test-send/candidates': listTestSendCandidates,
  'POST /automations/:id/enroll': enrollIntoAutomation,
  'GET /profiles': listProfiles,
  'POST /profiles/query': queryProfiles,
  'POST /profiles': createProfile,
  'POST /profiles/import-csv': importProfilesCsv,
  'GET /profiles/attribute-keys': listAttributeKeys,
  'GET /profiles/attribute-values': listAttributeValues,
  'GET /events/types': listEventTypes,
  'GET /events/payload-keys': listEventPayloadKeys,
  'GET /events/payload-values': listEventPayloadValues,
  'GET /profiles/:id': getProfile,
  'PATCH /profiles/:id': updateProfile,
  'DELETE /profiles/:id': deleteProfile,
  'POST /profiles/:id/merge': mergeProfiles,
  'GET /profiles/:id/events': listProfileEvents,
  'GET /profiles/:id/subscription-link': getSubscriptionLink,
  'POST /profiles/:id/events': sendProfileEvent,
  'GET /profiles/:id/delivery': getProfileDelivery,
  'GET /profiles/:id/segments': listProfileSegments,
  'GET /activity': listActivity,
  'POST /messages/:id/retry': retryMessage,
  'GET /dashboards/summary': dashboardSummary,
  'GET /dashboards/delivery-health': dashboardDeliveryHealth,
  'GET /suppressions': listSuppressions,
  'GET /billing/usage': billingUsage,
  'GET /admin/companies': adminListCompanies,
  'POST /admin/companies': adminCreateCompany,
  'PATCH /admin/companies/:id': adminUpdateCompany,
  'POST /admin/companies/:id/workspaces': adminCreateCompanyWorkspace,
  'GET /admin/companies/:id/users': adminListCompanyUsers,
  'POST /admin/companies/:id/users': adminAddCompanyUser,
  'DELETE /admin/companies/:id': adminDeleteCompany,
  'PATCH /admin/workspaces/:id': adminUpdateWorkspace,
  'DELETE /admin/workspaces/:id': adminDeleteWorkspace,
  'GET /admin/workspaces': adminListWorkspaces,
  'GET /admin/workspaces/:id': adminGetWorkspace,
  'GET /admin/mail-health': adminMailHealth,
  'PUT /admin/mail-health/snds': adminConnectSnds,
  'DELETE /admin/mail-health/snds': adminDisconnectSnds,
  'POST /admin/mail-health/snds/refresh': adminRefreshSnds,
};
