// The sidebar header's company name, with a small round ▾ beside it that opens a
// company selector. Shown as a switcher only when there is somewhere to switch to:
// a person who belongs to several companies, or a platform admin (every company).
//
// Switching re-mints the session for that company, so the role and the workspaces
// on offer are that company's — the server decides, never this component.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { useStore } from '../store/store.js';
import { api, sessionStore, switchCompany, switchWorkspace } from '../store/session.js';
import { routeStore, navigate } from '../router.js';
import { showToast } from '../ui/toast.js';

interface AdminCompany {
  id: string;
  name: string;
  workspaces: Array<{ id: string; name: string }>;
}

interface Option {
  id: string;
  name: string;
  /** Right-hand hint: the person's role there, or (admin) its workspace count. */
  hint: string;
}

const ROLE_LABEL: Record<string, string> = { owner: 'Owner', marketer: 'Marketer', accounting: 'Accounting' };

/** Platform admins: every company and its workspaces (refetched on navigation, so
 *  companies created in System admin show up without a reload). */
function useAdminCompanies(enabled: boolean): AdminCompany[] {
  const [companies, setCompanies] = useState<AdminCompany[]>([]);
  const route = useStore(routeStore);
  useEffect(() => {
    if (!enabled) return;
    void api
      .get<{ companies: AdminCompany[] }>('/admin/companies')
      .then((r) => setCompanies(r.companies))
      .catch(() => setCompanies([]));
  }, [enabled, route]);
  return companies;
}

export function CompanySwitcher(): JSX.Element | null {
  const session = useStore(sessionStore);
  const isAdmin = session.isPlatformAdmin;
  const adminCompanies = useAdminCompanies(isAdmin);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const options: Option[] = isAdmin
    ? adminCompanies.map((c) => ({
        id: c.id,
        name: c.name,
        hint: `${c.workspaces.length} ${c.workspaces.length === 1 ? 'workspace' : 'workspaces'}`,
      }))
    : session.companies.map((c) => ({ id: c.id, name: c.name, hint: ROLE_LABEL[c.role] ?? c.role }));
  const canSwitch = isAdmin || options.length > 1;
  const name = session.companyName ?? (isAdmin ? 'Choose a company' : null);
  if (!name) return null;

  const needle = q.trim().toLowerCase();
  const filtered = needle ? options.filter((o) => o.name.toLowerCase().includes(needle)) : options;
  const searchable = isAdmin || options.length > 6;

  const pick = async (id: string) => {
    setOpen(false);
    setQ('');
    if (id === session.companyId) return;
    setBusy(true);
    try {
      if (isAdmin) {
        // An admin enters the company's first workspace; one with none can only be
        // given one in System admin.
        const c = adminCompanies.find((x) => x.id === id);
        const first = c?.workspaces[0];
        if (!first) {
          showToast(`${c?.name ?? 'That company'} has no workspace yet — create one in System admin.`, { tone: 'error' });
          navigate('/admin');
          return;
        }
        await switchWorkspace(first.id);
      } else {
        await switchCompany(id);
      }
      navigate('/dashboards');
    } catch (e) {
      showToast((e as { error?: string }).error ?? 'Could not switch company', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const label = (
    <span
      data-testid="sidebar-company"
      class="truncate text-[11px] font-semibold uppercase tracking-wide text-brand-300/90"
      title={name}
    >
      {name}
    </span>
  );

  return (
    <div ref={ref} data-testid="company-picker" class="relative px-2 pb-1.5">
      {canSwitch ? (
        <button
          type="button"
          data-testid="company-current"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={`Company: ${name}. Switch company`}
          disabled={busy}
          onClick={() => setOpen((v) => !v)}
          class="group flex max-w-full items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40 disabled:opacity-60"
        >
          {label}
          <span class="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-white/10 text-stone-300 ring-1 ring-white/10 transition group-hover:bg-white/20 group-hover:text-white">
            <svg viewBox="0 0 12 12" class="h-2.5 w-2.5" fill="currentColor" aria-hidden="true">
              <path d="M2.5 4.25h7L6 8.25z" />
            </svg>
          </span>
        </button>
      ) : (
        <div class="flex">{label}</div>
      )}

      {open ? (
        <div
          data-testid="company-menu"
          role="listbox"
          class="absolute left-2 right-2 z-40 mt-1.5 rounded-lg border border-stone-200 bg-surface p-1.5 shadow-soft"
        >
          {searchable ? (
            <input
              data-testid="company-search"
              type="search"
              autofocus
              value={q}
              onInput={(e: Event) => setQ((e.target as HTMLInputElement).value)}
              placeholder="Search companies…"
              class="mb-1 w-full rounded-md border border-stone-200 px-2.5 py-1.5 text-sm text-ink-900 outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-400/30"
            />
          ) : null}
          <div class="max-h-64 overflow-y-auto">
            {filtered.map((o) => {
              const current = o.id === session.companyId;
              return (
                <button
                  key={o.id}
                  type="button"
                  role="option"
                  aria-selected={current}
                  data-testid="company-option"
                  data-id={o.id}
                  onClick={() => pick(o.id)}
                  class={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-stone-100 ${
                    current ? 'font-semibold text-ink-900' : 'text-ink-800'
                  }`}
                >
                  <span class="truncate">{o.name}</span>
                  <span class="shrink-0 text-[11px] text-stone-400">{current ? '✓' : o.hint}</span>
                </button>
              );
            })}
            {filtered.length === 0 ? <p class="px-2 py-2 text-xs text-stone-400">No companies match.</p> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A platform admin's workspace selector: the workspaces of the company being viewed
 * (they hold no memberships, so the regular switcher would be empty).
 */
export function AdminWorkspaceSelect(): JSX.Element | null {
  const session = useStore(sessionStore);
  const companies = useAdminCompanies(true);
  const company = companies.find((c) => c.id === session.companyId);
  if (!company) return null;
  return (
    <div class="relative px-2 pb-2">
      <label class="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-stone-500">Workspace</label>
      <select
        data-testid="admin-workspace-select"
        value={company.workspaces.some((w) => w.id === session.workspaceId) ? session.workspaceId ?? '' : ''}
        onChange={(e) => {
          const id = (e.target as HTMLSelectElement).value;
          if (id && id !== session.workspaceId) void switchWorkspace(id).then(() => navigate('/dashboards'));
        }}
        class="w-full appearance-none rounded-lg border border-white/10 bg-surface/5 px-3 py-2 pr-8 text-sm font-medium text-white outline-none transition focus:border-brand-400 focus:ring-2 focus:ring-brand-400/30"
      >
        {company.workspaces.some((w) => w.id === session.workspaceId) ? null : (
          <option value="" class="text-ink-900">
            Choose a workspace…
          </option>
        )}
        {company.workspaces.map((w) => (
          <option key={w.id} value={w.id} class="text-ink-900">
            {w.name}
          </option>
        ))}
      </select>
      <svg
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        stroke-width="1.6"
        class="pointer-events-none absolute right-4 top-[34px] h-4 w-4 text-stone-400"
      >
        <path d="M6 8l4 4 4-4" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </div>
  );
}
