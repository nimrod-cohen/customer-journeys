// PG-backed authorizer lookups (§12), company-centric RBAC. The same queries the
// production authorizer runs (`@cdp/service-authorizer` company.ts), bound to an
// explicit pool so integration tests can pass adminPool() directly.
//
// A user may belong to SEVERAL companies. Every lookup takes the session's hint
// (active workspace / chosen company) and answers for THAT company only:
//   - owner      → every workspace in the company
//   - marketer   → only the workspaces granted in workspace_users, in that company
//   - accounting → none (company-level billing only)
import type { Pool } from 'pg';
import type { CompanyMembership, Membership } from '@cdp/shared';
import { resolveCompanyMembership, membershipsInCompany, type CompanyHint } from '@cdp/service-authorizer';
import type { AuthorizerLookups } from './auth.js';

/** Build PG-backed authorizer lookups over a given pool. */
export function makePgLookups(pool: Pool): AuthorizerLookups {
  return {
    async loadCompany(userId: string, hint?: CompanyHint): Promise<CompanyMembership | null> {
      return resolveCompanyMembership(pool, userId, hint);
    },
    async loadMemberships(userId: string, hint?: CompanyHint): Promise<readonly Membership[]> {
      return membershipsInCompany(pool, userId, await resolveCompanyMembership(pool, userId, hint));
    },
    async loadIsPlatformAdmin(userId: string): Promise<boolean> {
      const { rowCount } = await pool.query(
        'SELECT 1 FROM platform_admins WHERE user_id = $1',
        [userId],
      );
      return (rowCount ?? 0) > 0;
    },
  };
}
