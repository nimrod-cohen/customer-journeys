// Which company a request acts in, and what the user may do there (§3A).
//
// A user may belong to SEVERAL companies, with a role per company (`company_users`).
// Every request acts in exactly ONE of them, and the role + reachable workspaces come
// from THAT company's row only. Being an owner of company A must never make anyone
// more than a marketer in company B. Shared by the production authorizer and the
// local API so the two cannot drift.
import type { CompanyMembership, Membership, WorkspaceRole } from '@cdp/shared';

/** The minimum of a pg Pool / Client this module needs. */
export interface Queryable {
  query<R extends Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

/** What the session says it is working in. Both are hints, never trusted alone. */
export interface CompanyHint {
  /** The active workspace: its company wins when the user belongs to it. */
  readonly workspaceId?: string | null;
  /** The chosen company (a company-level session with no workspace). */
  readonly companyId?: string | null;
}

const VALID_ROLES: ReadonlySet<WorkspaceRole> = new Set<WorkspaceRole>(['owner', 'marketer', 'accounting']);

function asMembership(row: { company_id: string; role: string } | undefined): CompanyMembership | null {
  return row && VALID_ROLES.has(row.role as WorkspaceRole)
    ? { companyId: row.company_id, role: row.role as WorkspaceRole }
    : null;
}

/**
 * Resolve the company the user is acting in: the active workspace's company, else the
 * chosen company, else their first company by name. Each step only counts when the
 * user really has a `company_users` row there, so a hint can narrow but never grant.
 */
export async function resolveCompanyMembership(
  db: Queryable,
  userId: string,
  hint: CompanyHint = {},
): Promise<CompanyMembership | null> {
  if (hint.workspaceId) {
    const r = await db.query<{ company_id: string; role: string }>(
      `SELECT cu.company_id, cu.role
         FROM workspaces w JOIN company_users cu ON cu.company_id = w.company_id AND cu.user_id = $1
        WHERE w.id = $2`,
      [userId, hint.workspaceId],
    );
    const m = asMembership(r.rows[0]);
    if (m) return m;
  }
  if (hint.companyId) {
    const r = await db.query<{ company_id: string; role: string }>(
      'SELECT company_id, role FROM company_users WHERE user_id = $1 AND company_id = $2',
      [userId, hint.companyId],
    );
    const m = asMembership(r.rows[0]);
    if (m) return m;
  }
  const first = await db.query<{ company_id: string; role: string }>(
    `SELECT cu.company_id, cu.role
       FROM company_users cu JOIN companies c ON c.id = cu.company_id
      WHERE cu.user_id = $1
      ORDER BY c.name, c.id
      LIMIT 1`,
    [userId],
  );
  const m = asMembership(first.rows[0]);
  if (m) return m;
  // Un-migrated data (no company_users row): highest workspace_users role + its company.
  const wu = await db.query<{ company_id: string; role: string }>(
    `SELECT w.company_id, wu.role
       FROM workspace_users wu JOIN workspaces w ON w.id = wu.workspace_id
      WHERE wu.user_id = $1
      ORDER BY (CASE wu.role WHEN 'owner' THEN 1 WHEN 'marketer' THEN 2 ELSE 3 END)
      LIMIT 1`,
    [userId],
  );
  return asMembership(wu.rows[0]);
}

/**
 * The workspaces the user may act in WITHIN that company: owner → all of them,
 * marketer → only those granted there, accounting → none.
 */
export async function membershipsInCompany(
  db: Queryable,
  userId: string,
  company: CompanyMembership | null,
): Promise<readonly Membership[]> {
  if (!company || company.role === 'accounting') return [];
  if (company.role === 'owner') {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM workspaces WHERE company_id = $1 ORDER BY name',
      [company.companyId],
    );
    return rows.map((r) => ({ workspaceId: r.id, role: 'owner' as WorkspaceRole }));
  }
  const { rows } = await db.query<{ workspace_id: string }>(
    `SELECT wu.workspace_id
       FROM workspace_users wu JOIN workspaces w ON w.id = wu.workspace_id
      WHERE wu.user_id = $1 AND w.company_id = $2
      ORDER BY w.name`,
    [userId, company.companyId],
  );
  return rows.map((r) => ({ workspaceId: r.workspace_id, role: 'marketer' as WorkspaceRole }));
}
