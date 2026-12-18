// The route table: maps a logical route key to the §3A Capability it requires
// (§12, §13). The HTTP server resolves a request to a route key and then calls
// enforceRoute(ctx, capability) — role enforcement is SERVER-SIDE and identical
// to what API Gateway + the API Lambdas do in production, independent of any UI
// hiding. Routes with `null` require only a valid authenticated context (any
// workspace member) — e.g. GET /me, POST /workspace/switch.
import type { Capability } from '@cdp/shared';

/** A route key: `${METHOD} ${pattern}` with `:param` placeholders. */
export type RouteKey = string;

/**
 * The required capability per route. `null` = authenticated-only (no specific
 * capability beyond a valid context). Patterns use `:id` for path params and are
 * matched by the resolver in ./match.ts.
 */
export const ROUTE_TABLE: Readonly<Record<RouteKey, Capability | null>> = {
  // --- session / identity (authenticated-only) ---
  'POST /auth/dev-login': null, // pre-auth; handled before enforcement
  'GET /me': null,
  'PATCH /me': null,
  'POST /workspace/switch': null,

  // --- workspace users + roles (manage_workspace_users) ---
  'GET /company/workspaces': 'manage_workspace_users',
  'POST /workspaces': 'manage_workspace_users',
  'PATCH /company': 'manage_workspace_users',
  'DELETE /company': 'manage_workspace_users',
  'PATCH /workspaces/:id': 'manage_workspace_users',
  'DELETE /workspaces/:id': 'manage_workspace_users',
  'GET /workspace/members': 'manage_workspace_users',
  'POST /workspace/members': 'manage_workspace_users',
  'PATCH /workspace/members': 'manage_workspace_users',
  // --- company users + roles (company-centric RBAC, manage_workspace_users) ---
  'GET /company/users': 'manage_workspace_users',
  'POST /company/users': 'manage_workspace_users',
  'PATCH /company/users': 'manage_workspace_users',
  'DELETE /company/users/:userId': 'manage_workspace_users',
  'PUT /company/users/:userId/password': 'manage_workspace_users',
  'GET /workspace/settings': 'manage_workspace_users',
  'PUT /workspace/settings': 'manage_workspace_users',
  // Marketers design the emails, so they read the theme; only owners edit it (settings).
  'GET /workspace/theme-colors': 'manage_content',

  // --- sending domain (manage_sending_domain) ---
  'GET /company/ses-config': 'manage_sending_domain',
  'PUT /company/ses-config': 'manage_sending_domain',
  'DELETE /company/ses-config': 'manage_sending_domain',
  'GET /company/r2-config': 'manage_sending_domain',
  'PUT /company/r2-config': 'manage_sending_domain',
  'DELETE /company/r2-config': 'manage_sending_domain',
  'POST /company/r2-config/test': 'manage_sending_domain',
  'GET /company/connectors': 'manage_sending_domain',
  'PUT /company/connectors': 'manage_sending_domain',
  'DELETE /company/connectors/:id': 'manage_sending_domain',
  'GET /company/channels': 'manage_content',
  'GET /company/readiness': 'manage_content',
  'GET /company/channel-config': 'manage_sending_domain',
  'PUT /company/channel-config': 'manage_sending_domain',
  'DELETE /company/channel-config': 'manage_sending_domain',
  'GET /workspace/whatsapp': 'manage_sending_domain',
  'PUT /workspace/whatsapp': 'manage_sending_domain',
  'POST /workspace/whatsapp/embedded-signup': 'manage_sending_domain',
  'DELETE /workspace/whatsapp': 'manage_sending_domain',
  // WhatsApp message templates (managed in Asset management by marketers).
  'GET /whatsapp/templates': 'manage_content',
  // WhatsApp inbox (conversations + replying). The media bytes and the live stream
  // are raw routes in app.ts, enforcing the same capability through authenticate().
  'GET /whatsapp/conversations': 'manage_content',
  'GET /whatsapp/conversations/:id': 'manage_content',
  'GET /whatsapp/conversations/:id/messages': 'manage_content',
  'POST /whatsapp/conversations/:id/messages': 'manage_content',
  'POST /whatsapp/conversations/:id/read': 'manage_content',
  'POST /whatsapp/messages/:id/retry': 'manage_content',
  'GET /whatsapp/unread': 'manage_content',
  'GET /profiles/:id/whatsapp': 'manage_content',
  'POST /profiles/:id/whatsapp/messages': 'manage_content',
  'POST /whatsapp/templates': 'manage_content',
  'DELETE /whatsapp/templates/:name': 'manage_content',
  'GET /company/logo': 'manage_sending_domain',
  'PUT /company/logo': 'manage_sending_domain',
  'DELETE /company/logo': 'manage_sending_domain',
  'GET /sending-domains': 'manage_sending_domain',
  'POST /sending-domains': 'manage_sending_domain',
  'GET /sending-domains/:id': 'manage_sending_domain',
  'POST /sending-domains/:id/check': 'manage_sending_domain',
  'DELETE /sending-domains/:id': 'manage_sending_domain',
  // Listing senders is a READ needed when composing a broadcast/automation (the
  // From dropdown), so it's allowed with manage_content; creating/deleting a
  // sender stays an owner-level manage_sending_domain action.
  'GET /domain-senders': 'manage_content',
  'POST /domain-senders': 'manage_sending_domain',
  'PATCH /domain-senders/:id': 'manage_sending_domain',
  'DELETE /domain-senders/:id': 'manage_sending_domain',

  // --- topics (subscription management — manage_content) ---
  'GET /topics': 'manage_content',
  'POST /topics': 'manage_content',
  'PATCH /topics/:id': 'manage_content',
  'DELETE /topics/:id': 'manage_content',
  // --- per-profile subscription preferences (admin override) ---
  // Consolidated read returns the global unsubscribed flag + every topic +
  // every channel group; per-resource PUTs toggle one at a time.
  'GET /profiles/:id/subscriptions': 'manage_content',
  'PUT /profiles/:id/subscriptions': 'manage_content',
  'PUT /profiles/:id/global-subscription': 'manage_content',
  'PUT /profiles/:id/topic-subscriptions/:topicId': 'manage_content',
  'PUT /profiles/:id/channel-subscriptions/:group': 'manage_content',

  // --- text templates (reusable SMS/WhatsApp body library — manage_content) ---
  'GET /text-templates': 'manage_content',
  'GET /text-templates/:id': 'manage_content',
  'POST /text-templates': 'manage_content',
  'PUT /text-templates/:id': 'manage_content',
  'PUT /text-templates/:id/transactional-key': 'manage_content',
  'DELETE /text-templates/:id': 'manage_content',

  // Ingest (tracking) write keys — session-authed management, owner-gated (they
  // live under Workspace settings → API keys). The keys themselves drive the
  // PUBLIC /v1/track + /v1/identify endpoints (no session, key-authed).
  // MCP tokens (AI assistant access) — owner-only, like ingest keys.
  'GET /workspace/mcp-tokens': 'manage_workspace_users',
  'POST /workspace/mcp-tokens': 'manage_workspace_users',
  'DELETE /workspace/mcp-tokens/:id': 'manage_workspace_users',
  'GET /ingest-keys': 'manage_workspace_users',
  'POST /ingest-keys': 'manage_workspace_users',
  'DELETE /ingest-keys/:id': 'manage_workspace_users',

  // --- segments + audiences (manage_content) ---
  'GET /segments': 'manage_content',
  'GET /segments/:id': 'manage_content',
  'POST /segments': 'manage_content',
  'PUT /segments/:id': 'manage_content',
  'POST /segments/preview': 'manage_content',
  'GET /segments/:id/members': 'manage_content',
  'POST /segments/:id/members': 'manage_content',
  'DELETE /segments/:id/members': 'manage_content',
  'POST /segments/:id/import-csv': 'manage_content',

  // --- templates (manage_content) ---
  'GET /email-components': 'manage_content',
  'GET /email-components/:id': 'manage_content',
  'POST /email-components': 'manage_content',
  'PUT /email-components/:id': 'manage_content',
  'DELETE /email-components/:id': 'manage_content',
  'GET /templates': 'manage_content',
  'GET /templates/:id/history': 'manage_content',
  'POST /templates': 'manage_content',
  'GET /templates/:id': 'manage_content',
  'PUT /templates/:id': 'manage_content',
  'DELETE /templates/:id': 'manage_content',
  'POST /templates/:id/clone': 'manage_content',
  'POST /templates/:id/duplicate': 'manage_content',
  'PUT /templates/:id/transactional-key': 'manage_content',

  // --- assets (uploaded email images; GET /assets/:id is public-by-uuid in app.ts) ---
  'POST /assets': 'manage_content',
  'POST /assets/backfill-r2': 'manage_sending_domain',
  'GET /assets': 'manage_content',
  'POST /asset-folders': 'manage_content',
  'PATCH /assets/:id': 'manage_content',
  'DELETE /assets/:id': 'manage_content',
  'PATCH /asset-folders': 'manage_content',
  'DELETE /asset-folders': 'manage_content',

  // --- broadcasts (manage_content) ---
  'GET /broadcasts': 'manage_content',
  'POST /broadcasts': 'manage_content',
  'POST /broadcasts/audience-preview': 'manage_content',
  'GET /broadcasts/:id': 'manage_content',
  'GET /broadcasts/:id/preview': 'manage_content',
  'PUT /broadcasts/:id': 'manage_content',
  'DELETE /broadcasts/:id': 'manage_content',
  'POST /broadcasts/:id/duplicate': 'manage_content',
  'POST /broadcasts/:id/send': 'manage_content',

  // --- automations (manage_content) ---
  'GET /automations': 'manage_content',
  'GET /automations/:id': 'manage_content',
  'GET /automations/:id/versions': 'manage_content',
  'GET /automations/:id/enrollments': 'manage_content',
  'POST /automations/:id/enrollments/:profileId/remove': 'manage_content',
  'DELETE /automations/:id/draft': 'manage_content',
  'PATCH /automations/:id/versions/:versionId': 'manage_content',
  'POST /automations': 'manage_content',
  'DELETE /automations/:id': 'manage_content',
  'PUT /automations/:id': 'manage_content',
  'PUT /automations/:id/draft': 'manage_content',
  'POST /automations/:id/publish': 'manage_content',
  'POST /automations/:id/revert': 'manage_content',
  'POST /automations/:id/activate': 'manage_content',
  'POST /automations/:id/pause': 'manage_content',
  'POST /automations/:id/resume': 'manage_content',
  'POST /automations/:id/archive': 'manage_content',
  'POST /automations/:id/send-nodes/:nodeId/attach-template': 'manage_content',
  'POST /automations/:id/send-nodes/:nodeId/test-send': 'manage_content',
  'GET /automations/:id/test-send/candidates': 'manage_content',
  'POST /automations/:id/enroll': 'manage_content',

  // --- profiles (manage_content) ---
  'GET /profiles': 'manage_content',
  'POST /profiles/query': 'manage_content',
  'POST /profiles': 'manage_content',
  'POST /profiles/import-csv': 'manage_content',
  'GET /profiles/attribute-keys': 'manage_content',
  'GET /profiles/attribute-values': 'manage_content',
  'GET /events/types': 'manage_content',
  'GET /events/payload-keys': 'manage_content',
  'GET /events/payload-values': 'manage_content',
  'GET /profiles/:id': 'manage_content',
  'PATCH /profiles/:id': 'manage_content',
  'DELETE /profiles/:id': 'manage_content',
  'POST /profiles/:id/merge': 'manage_content',
  'GET /profiles/:id/events': 'manage_content',
  'GET /profiles/:id/subscription-link': 'manage_content',
  'POST /profiles/:id/events': 'manage_content',
  'GET /profiles/:id/delivery': 'manage_content',
  'GET /profiles/:id/segments': 'manage_content',

  // --- activity log (manage_content) ---
  'GET /activity': 'manage_content',
  'POST /messages/:id/retry': 'manage_content',

  // --- dashboards (manage_content — marketer+ view) ---
  'GET /dashboards/summary': 'manage_content',
  'GET /dashboards/delivery-health': 'manage_content',

  // --- suppressions (manage_content) ---
  'GET /suppressions': 'manage_content',

  // --- billing / usage (view_billing) ---
  'GET /billing/usage': 'view_billing',

  // --- system-admin cross-tenant console (view_all_workspaces, audited) ---
  'GET /admin/companies': 'view_all_workspaces',
  'POST /admin/companies': 'view_all_workspaces',
  'PATCH /admin/companies/:id': 'view_all_workspaces',
  'POST /admin/companies/:id/workspaces': 'view_all_workspaces',
  'GET /admin/companies/:id/users': 'view_all_workspaces',
  'POST /admin/companies/:id/users': 'view_all_workspaces',
  'DELETE /admin/companies/:id': 'view_all_workspaces',
  'PATCH /admin/workspaces/:id': 'view_all_workspaces',
  'DELETE /admin/workspaces/:id': 'view_all_workspaces',
  'GET /admin/workspaces': 'view_all_workspaces',
  'GET /admin/workspaces/:id': 'view_all_workspaces',
  'GET /admin/mail-health': 'view_all_workspaces',
  'PUT /admin/mail-health/snds': 'view_all_workspaces',
  'DELETE /admin/mail-health/snds': 'view_all_workspaces',
  'POST /admin/mail-health/snds/refresh': 'view_all_workspaces',
};

/** Look up the capability for a route key. Throws if the route is unknown. */
export function capabilityForRoute(key: RouteKey): Capability | null {
  if (!Object.prototype.hasOwnProperty.call(ROUTE_TABLE, key)) {
    throw new Error(`unknown route: ${key}`);
  }
  return ROUTE_TABLE[key] ?? null;
}
