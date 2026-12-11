// The Hono app (§12). A thin HTTP shell over the pure dispatch() pipeline. It:
//   - adds permissive CORS so the Vite SPA (browser) can call it in e2e,
//   - handles the two pre-auth/session routes (dev-login, switch) directly,
//   - routes everything else through dispatch() (auth → enforce → handle).
// The app is given its DispatchEnv (pool + lookups + deps) so tests can inject a
// test pool + local deps and drive the SAME server the SPA talks to.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize, sep } from 'node:path';
import type { Pool } from 'pg';
import { dispatch, type ApiRequest, type DispatchEnv } from './dispatch.js';
import {
  devLogin,
  registerOwner,
  switchWorkspace,
  createFirstWorkspace,
  acceptInvite,
  forgotPassword,
  resetPassword,
} from './session.js';
import { makePgLookups } from './lookups.js';
import { makeLocalDeps, type LocalApiDeps } from './deps.js';
import type { AuthorizerLookups } from './auth.js';
import { buildHealth, type HealthDeps } from './health.js';
import { ingestTrack, ingestIdentify, sendTransactional, r2StorageForWorkspace } from './handlers.js';
import { decideMailEvent, buildMessageLookup, type MessageRef } from './mail-events.js';
import { HETZNER_IP, loadDirectDomains, parseProbeReport, recordMailHealthReport } from './mail-health.js';
import { parseDeliveryLog, attributeDeliveries } from './mail-deliveries.js';
import { storeWebhook, processInboxRow } from './whatsapp-inbound.js';
import { sharedWhatsAppHub, type WhatsAppEventHub } from './whatsapp-stream.js';
import { streamSSE } from 'hono/streaming';
import { authenticate } from './dispatch.js';
import { verifyMetaSignature } from '@cdp/channels';
import { handleMcpHttp, PARSE_ERROR } from './mcp/http.js';
import {
  buildEmailEventInsert,
  buildSuppressionUpsert,
  buildGlobalHardBounceUpsert,
  buildProfileEmailStatusUpdate,
  runFeedbackStatementsInTx,
} from '@cdp/service-feedback';
import { unsubscribeLinkSecret } from '@cdp/email';
import {
  makeUnsubscribeHandler,
  makePreferenceCenterHandler,
  runUnsubscribeInWorkspaceTx,
} from '@cdp/service-unsubscribe';

/** A 1x1 fully-transparent GIF (the canonical 43-byte tracking pixel). */
const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

export interface CreateAppOptions {
  readonly pool: Pool;
  readonly lookups?: AuthorizerLookups;
  readonly deps?: LocalApiDeps;
  /** Optional health deps (DB ping + DLQ probe). Defaults to a pool `SELECT 1`. */
  readonly health?: HealthDeps;
  /** The WhatsApp live-update hub. Defaults to the process-wide one (LISTEN on demand). */
  readonly whatsappHub?: WhatsAppEventHub;
  /**
   * Absolute path to the built SPA (`web/dist`). When set, this ONE service also
   * serves the admin SPA — `/` → index.html, `/static/*` → the hashed bundles — so
   * production can run a single container for the SPA + API + public endpoints.
   * Unset in dev/tests (Vite serves the SPA).
   */
  readonly webDistDir?: string;
}

/** Content types for the small set of static file extensions the SPA emits. */
const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** Build the Hono app bound to a pool + (optional) injected lookups/deps. */
export function createApp(opts: CreateAppOptions): Hono {
  const lookups = opts.lookups ?? makePgLookups(opts.pool);
  const deps = opts.deps ?? makeLocalDeps(opts.pool);
  const env: DispatchEnv = { pool: opts.pool, lookups, deps };

  const app = new Hono();
  app.use('*', cors());

  // Health check (no auth) — real DB ping (§16). Returns 200 healthy / 503
  // degraded so the e2e readiness probe + ops monitoring reflect real state.
  const healthDeps: HealthDeps = opts.health ?? {
    async pingDb() {
      await opts.pool.query('SELECT 1');
    },
  };
  app.get('/health', async (c) => {
    const r = await buildHealth(healthDeps);
    return c.json(r.body, r.status);
  });

  // --- pre-auth / session routes (outside the capability route table) ---
  app.post('/auth/dev-login', async (c) => {
    const body = await safeJson(c);
    const r = await devLogin(lookups, env.pool, body);
    return c.json(r.body as object, r.status as 200 | 400 | 401 | 403);
  });

  app.post('/auth/register', async (c) => {
    const body = await safeJson(c);
    const r = await registerOwner(env.pool, body);
    return c.json(r.body as object, r.status as 200 | 201 | 400 | 409);
  });

  app.post('/workspace/switch', async (c) => {
    const body = await safeJson(c);
    const r = await switchWorkspace(lookups, env.pool, c.req.header('authorization') ?? null, body);
    return c.json(r.body as object, r.status as 200 | 400 | 401 | 403 | 404);
  });

  // A company owner creates their FIRST workspace (the workspace-less token can't
  // reach the capability-gated POST /workspaces) and is logged into it. Session
  // route: authenticates the token directly and re-mints it, like /workspace/switch.
  app.post('/workspace/bootstrap', async (c) => {
    const body = await safeJson(c);
    const r = await createFirstWorkspace(env.pool, c.req.header('authorization') ?? null, body);
    return c.json(r.body as object, r.status as 201 | 400 | 401 | 403);
  });

  // System-auth flows (pre-auth): accept an invite (set password → logged in),
  // request a password reset (always 200), and complete a reset (→ logged in).
  app.post('/auth/accept-invite', async (c) => {
    const body = await safeJson(c);
    const r = await acceptInvite(lookups, env.pool, body);
    return c.json(r.body as object, r.status as 200 | 400 | 401 | 403);
  });
  app.post('/auth/forgot-password', async (c) => {
    const body = await safeJson(c);
    const r = await forgotPassword({ mailer: deps.mailer, appBaseUrl: deps.appBaseUrl, pool: env.pool }, body);
    return c.json(r.body as object, r.status as 200 | 400);
  });
  app.post('/auth/reset-password', async (c) => {
    const body = await safeJson(c);
    const r = await resetPassword(lookups, env.pool, body);
    return c.json(r.body as object, r.status as 200 | 400 | 401 | 403);
  });

  // Serve an uploaded asset (email image) as BINARY — public-by-uuid, no auth:
  // the CloudFront model (possession of the unguessable URL grants read, exactly
  // like a CDN image link inside a delivered email). Uploads are capability-gated
  // (POST /assets via dispatch); only serving is public.
  app.get('/assets/:id', async (c) => {
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return c.notFound();
    const { rows } = await opts.pool.query('SELECT workspace_id, mime, data, storage, r2_key FROM assets WHERE id = $1', [id]);
    const row = rows[0] as
      | { workspace_id: string; mime: string; data: string | null; storage: string; r2_key: string | null }
      | undefined;
    if (!row) return c.notFound();
    // R2-backed: STREAM the bytes from the company's bucket back through this same
    // domain (no separate assets.* domain). Keeps the /assets/:id URL working for
    // links frozen into already-saved templates; email image proxies cache it.
    if (row.storage === 'r2' && row.r2_key) {
      const storage = await r2StorageForWorkspace(opts.pool, row.workspace_id, deps.makeR2Storage);
      const obj = storage ? await storage.get(row.r2_key) : null;
      if (!obj) return c.notFound();
      return c.body(new Uint8Array(obj.body), 200, {
        'content-type': obj.contentType ?? row.mime,
        'cache-control': 'public, max-age=31536000, immutable',
      });
    }
    if (row.data == null) return c.notFound();
    const bytes = Buffer.from(row.data, 'base64');
    return c.body(bytes, 200, {
      'content-type': row.mime,
      'cache-control': 'public, max-age=31536000, immutable',
    });
  });

  // Click tracking (§10): a tracked link is `/t/<token>` — look it up, count the
  // click, and 302 to the real destination. Public (the token is in delivered
  // mail); unknown tokens 404.
  app.get('/t/:token', async (c) => {
    const token = c.req.param('token');
    if (!/^[a-z0-9]{6,64}$/i.test(token)) return c.notFound();
    const { rows } = await opts.pool.query<{ url: string }>(
      'UPDATE tracked_links SET clicks = clicks + 1 WHERE token = $1 RETURNING url',
      [token],
    );
    const url = rows[0]?.url;
    if (!url) return c.notFound();
    return c.redirect(url, 302);
  });

  // Open tracking (§10): a 1x1 pixel `/o/<token>` embedded in delivered mail.
  // ALWAYS returns the transparent gif (a pixel must never error to the client —
  // mail clients would show a broken image), and best-effort records the open
  // (bump opens + first/last_open_at). Public; an unknown/foreign token still
  // returns the gif but records nothing. The token already encodes the
  // workspace/broadcast/profile, so the UPDATE is scoped by the token PK.
  app.get('/o/:token', async (c) => {
    const token = c.req.param('token');
    if (/^[a-z0-9]{6,64}$/i.test(token)) {
      try {
        await opts.pool.query(
          `UPDATE tracked_opens
              SET opens = opens + 1,
                  first_open_at = COALESCE(first_open_at, now()),
                  last_open_at = now()
            WHERE token = $1`,
          [token],
        );
      } catch {
        /* never let a pixel error reach the client */
      }
    }
    return c.body(TRANSPARENT_GIF, 200, {
      'content-type': 'image/gif',
      'cache-control': 'no-store, no-cache, must-revalidate, private',
      pragma: 'no-cache',
    });
  });

  // Ingest API (§7): PUBLIC, key-authed (no session) — safe to call from front-end
  // JS. The write key resolves the workspace; it can ONLY upsert a profile + record
  // an event for that workspace. CORS is already permissive (app.use('*', cors())),
  // so browsers can call these cross-origin. The key comes from an Authorization:
  // Bearer header, an X-API-Key header, or a body field (for sendBeacon).
  const ingestKeyFrom = (c: { req: { header: (n: string) => string | undefined } }, body: unknown): string => {
    const auth = c.req.header('authorization') ?? '';
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
    const xkey = c.req.header('x-api-key');
    if (xkey) return xkey.trim();
    const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const v = b.writeKey ?? b.write_key ?? b.api_key;
    return typeof v === 'string' ? v.trim() : '';
  };

  // ── WhatsApp webhooks (Meta Cloud API) ─────────────────────────────────────
  // ONE platform Meta app serves every workspace, so there is one URL. GET is
  // Meta's subscription handshake; POST carries messages and delivery statuses.
  //
  // The POST is authenticated by `X-Hub-Signature-256` over the RAW body with
  // META_APP_SECRET — which is why the body is read as text before parsing. The
  // workspace is resolved later, per change, from our own phone-number table.
  // The body is stored BEFORE it is processed, and a processing failure is still a
  // 200: Meta's redelivery is not our durability, the inbox sweep is.
  app.get('/webhooks/whatsapp', (c) => {
    const expected = process.env.META_WEBHOOK_VERIFY_TOKEN;
    if (!expected) return c.text('webhook not configured', 503);
    const mode = c.req.query('hub.mode');
    const token = c.req.query('hub.verify_token');
    const challenge = c.req.query('hub.challenge') ?? '';
    if (mode !== 'subscribe' || token !== expected) return c.text('forbidden', 403);
    return c.text(challenge, 200);
  });

  app.post('/webhooks/whatsapp', async (c) => {
    const secret = process.env.META_APP_SECRET;
    if (!secret) return c.json({ error: 'webhook not configured' }, 503);
    const raw = await c.req.text();
    if (!verifyMetaSignature(raw, c.req.header('x-hub-signature-256'), secret)) {
      return c.json({ error: 'invalid signature' }, 401);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    const id = await storeWebhook(opts.pool, payload);
    await processInboxRow(opts.pool, id, payload);
    return c.json({ ok: true }, 200);
  });

  // ── WhatsApp inbox: media bytes + the live stream ──────────────────────────
  // Not JSON handlers, so they live here — but they run the SAME authenticate() +
  // capability check as every routed request, and scope by the token's workspace.

  // Customer media, ONLY to a signed-in member of the workspace. Never public by
  // id (unlike /assets/:id): this is what a customer sent, e.g. an ID card.
  app.get('/whatsapp/media/:id', async (c) => {
    const authed = await authenticate(c.req.header('authorization') ?? null, env, 'manage_content');
    if (!authed.ok) return c.json({ error: authed.error }, authed.status as 401);
    const ws = authed.ctx.workspaceId;
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'not found' }, 404);
    const { rows } = await opts.pool.query<{ mime_type: string; storage: string; r2_key: string | null; data: Buffer | null; filename: string | null }>(
      `SELECT wm.mime_type, wm.storage, wm.r2_key, wm.data, m.media->>'filename' AS filename
         FROM whatsapp_media wm JOIN whatsapp_messages m ON m.id = wm.message_id AND m.workspace_id = wm.workspace_id
        WHERE wm.workspace_id = $1 AND wm.message_id = $2`,
      [ws, id],
    );
    const r = rows[0];
    if (!r) return c.json({ error: 'not found' }, 404);
    let bytes: Buffer | null = r.data;
    if (r.storage === 'r2' && r.r2_key) {
      const storage = await r2StorageForWorkspace(opts.pool, ws, deps.makeR2Storage);
      bytes = (await storage?.get(r.r2_key))?.body ?? null;
    }
    if (!bytes) return c.json({ error: 'not found' }, 404);
    const headers: Record<string, string> = {
      'content-type': r.mime_type,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    };
    if (r.filename) headers['content-disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(r.filename)}`;
    return c.body(new Uint8Array(bytes), 200, headers);
  });

  // Server-sent events: one line per conversation change in THIS workspace. The SPA
  // reads it with an authenticated fetch (EventSource cannot send the bearer) and
  // refetches what changed — no message content travels on the stream.
  app.get('/whatsapp/stream', async (c) => {
    const authed = await authenticate(c.req.header('authorization') ?? null, env, 'manage_content');
    if (!authed.ok) return c.json({ error: authed.error }, authed.status as 401);
    const hub: WhatsAppEventHub = opts.whatsappHub ?? sharedWhatsAppHub();
    const ws = authed.ctx.workspaceId;
    return streamSSE(c, async (stream) => {
      let closed = false;
      const unsubscribe = hub.subscribe(ws, (e) => {
        void stream.writeSSE({ event: e.kind, data: JSON.stringify(e) });
      });
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      await stream.writeSSE({ event: 'ready', data: '{}' });
      // A comment line every 25s keeps proxies (Fly's included) from closing an
      // idle stream.
      while (!closed) {
        await stream.sleep(25_000);
        if (!closed) await stream.write(': keep-alive\n\n');
      }
    });
  });

  // ── Inbound bounce / spam-report ingestion from our own mail server ─────────
  // The mail-agent on the MTA reads raw messages out of the bounce mailbox and
  // posts them here; all parsing and decisioning lives in this repo, tested.
  //
  // Auth is a shared bearer secret (MAIL_AGENT_SECRET) — machine-to-machine, no
  // user context. That secret only gets a caller *through the door*: the
  // workspace is still resolved from `messages_log` via a VERIFIED VERP token,
  // never from the request body, so even a leaked bearer cannot be used to
  // suppress an arbitrary address in an arbitrary workspace (invariant 2).
  /** The mail-agent's shared bearer — a door, never a source of tenancy. */
  const mailAgentRefusal = (authorization: string | undefined): { error: string; status: 401 | 503 } | null => {
    const expected = process.env.MAIL_AGENT_SECRET;
    if (!expected) return { error: 'ingestion not configured', status: 503 };
    if ((authorization ?? '') !== `Bearer ${expected}`) return { error: 'unauthorized', status: 401 };
    return null;
  };

  /** Workspace, profile and recipients of a message, by the id a VERIFIED VERP token names. */
  const lookupSentMessage = async (messageId: string): Promise<MessageRef | null> => {
    const q = buildMessageLookup(messageId);
    const { rows } = await opts.pool.query<{
      workspace_id: string;
      profile_id: string;
      recipient_email: string | null;
      cc_addresses: string[] | null;
      bcc_addresses: string[] | null;
    }>(q.text, q.values as unknown[]);
    const r = rows[0];
    return r
      ? {
          workspaceId: r.workspace_id,
          profileId: r.profile_id,
          recipient: r.recipient_email,
          // The copies come along so a report's named address can be checked
          // against the addresses this message actually reached.
          cc: r.cc_addresses ?? [],
          bcc: r.bcc_addresses ?? [],
        }
      : null;
  };

  app.post('/internal/mail-events', async (c) => {
    const refused = mailAgentRefusal(c.req.header('authorization'));
    if (refused) return c.json({ error: refused.error }, refused.status);

    let body: { raw?: string; originalTo?: string | null };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    if (typeof body?.raw !== 'string' || body.raw.length === 0) {
      return c.json({ error: 'raw message is required' }, 400);
    }

    const decision = await decideMailEvent(
      { raw: body.raw, originalTo: body.originalTo ?? null },
      unsubscribeLinkSecret(),
      lookupSentMessage,
    );

    // Unattributable reports are acknowledged with 200 so the agent deletes them
    // rather than retrying forever — they are noise, not failures.
    if (decision.action === 'ignored' || !decision.workspaceId || !decision.classified) {
      return c.json({ ok: true, action: 'ignored', reason: decision.reason }, 200);
    }

    const ws = decision.workspaceId;
    const email = decision.recipient;
    const cls = decision.classified;
    const statements = [
      buildEmailEventInsert(ws, {
        sesMessageId: cls.sesMessageId,
        profileId: decision.profileId,
        type: cls.type,
        subType: cls.subType,
        // Enough for the activity log to say WHO failed and WHY without re-parsing.
        raw: {
          reason: decision.reason,
          source: 'self-hosted-mta',
          recipient: email,
          diagnostic: decision.diagnostic,
        },
      }),
    ];

    if (email && decision.action === 'suppress') {
      const reason = cls.category === 'complaint' ? 'complaint' : 'hard_bounce';
      statements.push(buildSuppressionUpsert(ws, email, reason, 'mta'));
      statements.push(
        buildProfileEmailStatusUpdate(ws, email, cls.category === 'complaint' ? 'complained' : 'bounced'),
      );
      // An invalid mailbox is invalid for everyone, so a hard bounce also joins
      // the cross-workspace list — the one deliberate cross-tenant exception.
      if (cls.category === 'hard_bounce') statements.push(buildGlobalHardBounceUpsert(email));
    }

    // The FEEDBACK runner, not the unsubscribe one: the global hard-bounce list is
    // the deliberate cross-workspace exception and binds `email` at $1, which the
    // strict workspace guard rejects. runFeedbackStatementsInTx carries exactly
    // that narrow exemption and enforces workspace scoping on everything else.
    await runFeedbackStatementsInTx(opts.pool, ws, statements);
    return c.json({ ok: true, action: decision.action, reason: decision.reason }, 200);
  });

  // ── Deliverability checks from each mail server ─────────────────────────────
  // Platform data about our own IPs, so it touches no tenant. A report for an IP
  // that is not one of ours is refused.
  app.post('/internal/mail-health', async (c) => {
    const refused = mailAgentRefusal(c.req.header('authorization'));
    if (refused) return c.json({ error: refused.error }, refused.status);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    const parsed = parseProbeReport(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    await recordMailHealthReport(opts.pool, parsed.report);
    // Only Hetzner routes mail. A null plan means "keep what you have".
    if (parsed.report.ip !== HETZNER_IP) return c.json({ ok: true }, 200);
    const directDomains = await loadDirectDomains(opts.pool, new Date());
    return c.json({ ok: true, ...(directDomains ? { direct_domains: directDomains } : {}) }, 200);
  });

  // ── Successful deliveries from our own mail server ──────────────────────────
  // Postfix reports only failures by mail, but logs every handoff. The agent posts
  // those log lines; each delivery is attributed through the same signed VERP token
  // as a bounce, so a leaked bearer can at worst mark one of OUR messages delivered.
  // Idempotent (one delivery per message), so the agent may overlap its windows.
  /** One agent request; the agent batches well under this. */
  const MAX_DELIVERY_LOG_LINES = 20_000;
  app.post('/internal/mail-deliveries', async (c) => {
    const refused = mailAgentRefusal(c.req.header('authorization'));
    if (refused) return c.json({ error: refused.error }, refused.status);

    let body: { lines?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: 'invalid json' }, 400);
    }
    const lines = body?.lines;
    if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) {
      return c.json({ error: 'lines must be an array of strings' }, 400);
    }
    if (lines.length > MAX_DELIVERY_LOG_LINES) {
      return c.json({ error: `at most ${MAX_DELIVERY_LOG_LINES} lines per request` }, 400);
    }

    const { attributed, ignored } = await attributeDeliveries(
      parseDeliveryLog(lines as string[]),
      unsubscribeLinkSecret(),
      lookupSentMessage,
    );
    const byWorkspace = new Map<string, typeof attributed>();
    for (const d of attributed) byWorkspace.set(d.workspaceId, [...(byWorkspace.get(d.workspaceId) ?? []), d]);
    for (const [ws, ds] of byWorkspace) {
      await runFeedbackStatementsInTx(
        opts.pool,
        ws,
        ds.map((d) =>
          buildEmailEventInsert(ws, {
            sesMessageId: d.messageId,
            profileId: d.profileId,
            type: 'delivery',
            subType: null,
            raw: { source: 'self-hosted-mta', relay: d.relay, dsn: d.dsn },
            occurredAt: d.at,
          }),
        ),
      );
    }
    return c.json({ ok: true, delivered: attributed.length, ignored }, 200);
  });

  app.post('/v1/track', async (c) => {
    const body = await safeJson(c);
    const r = await ingestTrack(opts.pool, ingestKeyFrom(c, body), body);
    return c.json(r.body as object, r.status as 200 | 202 | 400 | 401);
  });
  // Transactional send: a designed template triggered with parameters.
  //
  // Unlike the two endpoints around it this one requires a SECRET key (enforced in
  // sendTransactional): it makes us deliver mail from a verified domain to an
  // address the caller names, which is not something a page-source-visible key may
  // do. The key still resolves the workspace, so a caller can never send on behalf
  // of a workspace it holds no key for (inv. 2).
  app.post('/v1/send', async (c) => {
    const body = await safeJson(c);
    const r = await sendTransactional(opts.pool, ingestKeyFrom(c, body), body, env.deps);
    return c.json(r.body as object, r.status as 200 | 400 | 401 | 404 | 409 | 502);
  });

  app.post('/v1/identify', async (c) => {
    const body = await safeJson(c);
    const r = await ingestIdentify(opts.pool, ingestKeyFrom(c, body), body);
    return c.json(r.body as object, r.status as 200 | 202 | 400 | 401);
  });

  // Unsubscribe (§10): public, no auth — the link lands here from a delivered
  // email. GET shows a re-affirm CONFIRMATION page (changes nothing — GET is
  // prefetchable); POST (the page's Confirm button, or an RFC 8058 one-click)
  // writes the per-workspace suppression + sets the profile `unsubscribed=true`.
  // Reuses the SAME handler the production Lambda runs, bound to the local pool.
  // The public asset ORIGIN for the optional company logo atop the page is the
  // SAME origin the request arrived on (which is the origin of the unsubscribe
  // link). The logo URL is `<origin>/assets/<id>` — exactly the public binary
  // route below. Resolved per request so it matches whatever host served the
  // link; the handler is rebuilt per request to carry that origin into the logo.
  const runUnsubscribe = async (
    method: 'GET' | 'POST',
    c: { req: { url: string; text: () => Promise<string>; header: (n: string) => string | undefined } },
  ) => {
    const unsubscribe = makeUnsubscribeHandler({
      runInWorkspaceTx: (workspaceId, statements) => runUnsubscribeInWorkspaceTx(opts.pool, workspaceId, statements),
      reader: opts.pool,
      assetsBaseUrl: new URL(c.req.url).origin,
    });
    const qs = new URL(c.req.url).search.replace(/^\?/, '');
    // Thread the recipient's browser language through (front_facing_language='auto').
    const acceptLanguage = c.req.header('accept-language') ?? null;
    const base = { httpMethod: method, path: '/unsubscribe', rawQueryString: qs, acceptLanguage };
    if (method === 'POST') return unsubscribe({ ...base, body: await c.req.text().catch(() => '') });
    return unsubscribe(base);
  };
  app.get('/unsubscribe', async (c) => {
    const r = await runUnsubscribe('GET', c);
    return c.body(r.body, r.statusCode as 200, r.headers ?? {});
  });
  app.post('/unsubscribe', async (c) => {
    const r = await runUnsubscribe('POST', c);
    return c.body(r.body, r.statusCode as 200, r.headers ?? {});
  });

  // Preference center (CLAUDE.md topic-subscriptions): public, no auth — the
  // "manage your subscription" page the `{{unsubscribe}}` body link points to.
  // GET renders the topics + channel checkboxes; POST writes the granular prefs
  // (a partial opt-out keeps the person reachable on still-subscribed channels;
  // "unsubscribe from everything" sets the full suppression). workspace_id + email
  // come ONLY from the scoped link. Reuses the SAME handler the Lambda runs.
  const runPrefCenter = async (
    method: 'GET' | 'POST',
    c: { req: { url: string; text: () => Promise<string>; header: (n: string) => string | undefined } },
  ) => {
    const preferenceCenter = makePreferenceCenterHandler({
      reader: opts.pool,
      runInWorkspaceTx: (workspaceId, statements) => runUnsubscribeInWorkspaceTx(opts.pool, workspaceId, statements),
      assetsBaseUrl: new URL(c.req.url).origin,
    });
    const qs = new URL(c.req.url).search.replace(/^\?/, '');
    // Thread the recipient's browser language through (front_facing_language='auto').
    const acceptLanguage = c.req.header('accept-language') ?? null;
    const base = { httpMethod: method, path: '/manage-subscription', rawQueryString: qs, acceptLanguage };
    if (method === 'POST') return preferenceCenter({ ...base, body: await c.req.text().catch(() => '') });
    return preferenceCenter(base);
  };
  app.get('/manage-subscription', async (c) => {
    const r = await runPrefCenter('GET', c);
    return c.body(r.body, r.statusCode as 200, r.headers ?? {});
  });
  app.post('/manage-subscription', async (c) => {
    const r = await runPrefCenter('POST', c);
    return c.body(r.body, r.statusCode as 200, r.headers ?? {});
  });

  // --- static SPA (production single-container) ---
  // Served BEFORE the dispatch catch-all so `/` + `/static/*` resolve to files.
  // The SPA is HASH-routed (#/…), so the server only ever serves `/` (index.html)
  // and the hashed bundles under `/static/*`; every API path falls through to
  // dispatch below. Skipped entirely when webDistDir is unset (dev/tests).
  const webDistDir = opts.webDistDir;
  if (webDistDir) {
    const indexPath = join(webDistDir, 'index.html');
    const indexHtml = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : null;
    // Hashed, immutable bundles.
    app.get('/static/*', (c) => {
      const file = normalize(join(webDistDir, c.req.path.replace(/^\/+/, '')));
      // Path-traversal guard: the resolved file must stay under webDistDir.
      if (!file.startsWith(webDistDir + sep) || !existsSync(file)) return c.notFound();
      const type = STATIC_CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
      return new Response(new Uint8Array(readFileSync(file)), {
        status: 200,
        headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' },
      });
    });
    // A few well-known root files (favicon, manifest, robots) if the SPA emits them.
    for (const name of ['favicon.svg', 'favicon.ico', 'robots.txt', 'site.webmanifest', 'manifest.json']) {
      app.get(`/${name}`, (c) => {
        const file = join(webDistDir, name);
        if (!existsSync(file)) return c.notFound();
        const type = STATIC_CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
        return new Response(new Uint8Array(readFileSync(file)), { status: 200, headers: { 'content-type': type } });
      });
    }
    // The SPA entry (index.html) — never cached, so a new deploy is picked up.
    // '/docs', '/privacy' and '/terms' also serve the shell so the PUBLIC pages (rendered by
    // the SPA before its auth gate) loads on a clean URL without a 401.
    if (indexHtml !== null) {
      app.get('/', (c) => c.html(indexHtml, 200, { 'cache-control': 'no-store' }));
      app.get('/docs', (c) => c.html(indexHtml, 200, { 'cache-control': 'no-store' }));
      app.get('/privacy', (c) => c.html(indexHtml, 200, { 'cache-control': 'no-store' }));
      app.get('/terms', (c) => c.html(indexHtml, 200, { 'cache-control': 'no-store' }));
    }
  }

  // ── MCP server (Claude and other assistants) ────────────────────────────────
  // Stateless Streamable-HTTP endpoint answered with JSON; authenticated by a
  // workspace MCP token (Workspace settings → AI access). Drafts only.
  app.post('/mcp', async (c) => {
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      body = PARSE_ERROR;
    }
    const r = await handleMcpHttp(env.pool, env.deps, c.req.header('authorization') ?? null, body, appVersion());
    if (r.status === 202) return c.body(null, 202);
    return c.json(r.body as object, r.status as 200, r.headers);
  });
  // No server-initiated stream and no sessions: GET (SSE) and DELETE are not offered.
  app.get('/mcp', (c) => c.json({ error: 'method not allowed' }, 405, { allow: 'POST' }));
  app.delete('/mcp', (c) => c.json({ error: 'method not allowed' }, 405, { allow: 'POST' }));

  // --- everything else flows through the dispatch pipeline ---
  app.all('*', async (c) => {
    const url = new URL(c.req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const body = await safeJson(c);
    const apiReq: ApiRequest = {
      method: c.req.method,
      path: url.pathname,
      authorization: c.req.header('authorization') ?? null,
      query,
      body,
    };
    const res = await dispatch(apiReq, env);
    return c.json(res.body as object, res.status as 200);
  });

  return app;
}

/** Parse a JSON body, tolerating empty/non-JSON bodies (GET/DELETE). */
async function safeJson(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

let cachedVersion: string | null = null;
/** The product version (root package.json), for the MCP serverInfo. */
function appVersion(): string {
  if (cachedVersion) return cachedVersion;
  cachedVersion = '0.0.0';
  for (const p of [join(process.cwd(), 'package.json'), join(process.cwd(), '..', '..', 'package.json')]) {
    try {
      const v = (JSON.parse(readFileSync(p, 'utf8')) as { name?: string; version?: string });
      if (v.version && (v.name === undefined || !v.name.startsWith('@cdp/service'))) {
        cachedVersion = v.version;
        break;
      }
    } catch {
      /* try the next */
    }
  }
  return cachedVersion;
}
