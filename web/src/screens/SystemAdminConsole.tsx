// SystemAdminConsole (§12, system-admin only): manage the company → workspace
// hierarchy and drill into any workspace. EVERY read/write here is a cross-tenant
// action the server writes to admin_audit_log (§3A). The nav only shows this to
// system-admin; the server independently 403s non-admins. data-testid preserved.
import { useEffect, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { api } from '../store/session.js';
import { ActionMenu, Badge, Button, Card, Field, Input, PageHeader, Select, Switch, toneFor } from '../ui/kit.js';
import { showToast } from '../ui/toast.js';

interface AdminWorkspace {
  id: string;
  name: string;
  status: string;
}
interface AdminCompany {
  id: string;
  name: string;
  status: string;
  /** The self-hosted mail grant — only a platform admin can flip it (see below). */
  self_hosted_mail_enabled: boolean;
  workspaces: AdminWorkspace[];
}

export function SystemAdminConsole() {
  const [companies, setCompanies] = useState<AdminCompany[]>([]);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  // Destructive delete needs an explicit type-the-name confirmation.
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState('');
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const saveRename = async (id: string) => {
    const name = renameText.trim();
    if (!name) return;
    setErr('');
    try {
      await api.patch(`/admin/workspaces/${id}`, { body: { name } });
      setRenameId(null);
      await load();
    } catch (e) {
      setErr((e as { error?: string })?.error ?? 'could not rename workspace');
    }
  };
  const [coRenameId, setCoRenameId] = useState<string | null>(null);
  const [coRenameText, setCoRenameText] = useState('');
  // Type-the-name confirmation for deleting a company.
  const [coDelTarget, setCoDelTarget] = useState<{ id: string; name: string } | null>(null);
  const [coDelConfirm, setCoDelConfirm] = useState('');
  const [coDelBusy, setCoDelBusy] = useState(false);
  const [coDelErr, setCoDelErr] = useState('');
  const deleteCompany = async () => {
    if (!coDelTarget) return;
    setCoDelBusy(true);
    setCoDelErr('');
    try {
      await api.del(`/admin/companies/${coDelTarget.id}`, { body: { confirm_name: coDelConfirm.trim() } });
      setCoDelTarget(null);
      setCoDelConfirm('');
      await load();
    } catch (e) {
      setCoDelErr((e as { error?: string })?.error ?? 'could not delete company');
    } finally {
      setCoDelBusy(false);
    }
  };
  /**
   * Grant or revoke self-hosted mail for a company. Sending through our own mail
   * server spends OUR IP reputation, so a company cannot switch it on itself —
   * `PUT /company/connectors` 403s an `smtp` connector without this grant, and this
   * toggle is the only place it is ever given. The row is updated optimistically and
   * rolled back on failure so the switch never lies about server state.
   */
  const setSelfHostedMail = async (id: string, enabled: boolean) => {
    setErr('');
    setCompanies((prev) => prev.map((c) => (c.id === id ? { ...c, self_hosted_mail_enabled: enabled } : c)));
    try {
      await api.patch(`/admin/companies/${id}`, { body: { self_hosted_mail_enabled: enabled } });
      showToast(enabled ? 'Self-hosted mail enabled' : 'Self-hosted mail disabled');
    } catch (e) {
      setCompanies((prev) => prev.map((c) => (c.id === id ? { ...c, self_hosted_mail_enabled: !enabled } : c)));
      setErr((e as { error?: string })?.error ?? 'could not change the self-hosted mail grant');
    }
  };

  // Add a workspace to a NAMED company. Without this a company with none is
  // unreachable: the ordinary create derives the company from the caller's active
  // workspace, so there is nothing to derive from — and a platform admin would
  // silently create it in whichever company they happen to be viewing.
  const [wsAddFor, setWsAddFor] = useState<string | null>(null);
  const [wsAddName, setWsAddName] = useState('');
  const addWorkspace = async (companyId: string) => {
    const name = wsAddName.trim();
    if (!name) return;
    setErr('');
    try {
      const r = await api.post<{ owner_added: boolean }>(`/admin/companies/${companyId}/workspaces`, { body: { name } });
      setWsAddFor(null);
      setWsAddName('');
      await load();
      showToast(
        r.owner_added ? `Created “${name}” and gave the company owner access.` : `Created “${name}”.`,
        { tone: 'success' },
      );
    } catch (e) {
      setErr((e as { error?: string })?.error ?? 'could not create the workspace');
    }
  };

  // Company users, reachable WITHOUT a workspace in that company. The ordinary
  // Company settings → Users derives the company from the active workspace, so a
  // company with none had no way to get its first person in.
  interface CompanyUser {
    user_id: string;
    email: string;
    name: string | null;
    role: string;
  }
  const [usersFor, setUsersFor] = useState<string | null>(null);
  const [users, setUsers] = useState<CompanyUser[]>([]);
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserRole, setNewUserRole] = useState('owner');
  const [usersErr, setUsersErr] = useState('');

  const openUsers = async (companyId: string) => {
    if (usersFor === companyId) {
      setUsersFor(null);
      return;
    }
    setUsersFor(companyId);
    setUsers([]);
    setUsersErr('');
    setNewUserEmail('');
    try {
      const r = await api.get<{ users: CompanyUser[] }>(`/admin/companies/${companyId}/users`);
      setUsers(r.users);
    } catch (e) {
      setUsersErr((e as { error?: string })?.error ?? 'could not load the company’s users');
    }
  };

  const addUser = async (companyId: string) => {
    const email = newUserEmail.trim();
    if (!email) return;
    setUsersErr('');
    try {
      const r = await api.post<{ invited: boolean }>(`/admin/companies/${companyId}/users`, {
        body: { email, role: newUserRole },
      });
      setNewUserEmail('');
      const list = await api.get<{ users: CompanyUser[] }>(`/admin/companies/${companyId}/users`);
      setUsers(list.users);
      showToast(r.invited ? `Invited ${email}.` : `Added ${email}.`, { tone: 'success' });
    } catch (e) {
      setUsersErr((e as { error?: string })?.error ?? 'could not add the user');
    }
  };

  // Set a user's password directly — for an account whose mailbox can't receive
  // the invite/reset email (e.g. a demo login for Meta's App Review). Audited.
  const [pwTarget, setPwTarget] = useState<{ companyId: string; user: CompanyUser } | null>(null);
  const [pwValue, setPwValue] = useState('');
  const [pwErr, setPwErr] = useState('');

  const openSetPassword = (companyId: string, user: CompanyUser) => {
    setPwTarget({ companyId, user });
    setPwValue('');
    setPwErr('');
  };

  const savePassword = async () => {
    if (!pwTarget) return;
    setPwErr('');
    try {
      await api.put(`/admin/companies/${pwTarget.companyId}/users/${pwTarget.user.user_id}/password`, {
        body: { password: pwValue },
      });
      showToast(`Password set for ${pwTarget.user.email}.`, { tone: 'success' });
      setPwTarget(null);
      setPwValue('');
    } catch (e) {
      setPwErr((e as { error?: string })?.error ?? 'could not set the password');
    }
  };

  const saveCompanyRename = async (id: string) => {
    const name = coRenameText.trim();
    if (!name) return;
    setErr('');
    try {
      await api.patch(`/admin/companies/${id}`, { body: { name } });
      setCoRenameId(null);
      await load();
    } catch (e) {
      setErr((e as { error?: string })?.error ?? 'could not rename company');
    }
  };

  const load = () => api.get<{ companies: AdminCompany[] }>('/admin/companies').then((r) => setCompanies(r.companies));
  useEffect(() => {
    void load();
  }, []);

  const create = async () => {
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    setErr('');
    try {
      await api.post('/admin/companies', { body: { name } });
      setNewName('');
      await load();
    } catch (e) {
      setErr((e as { error?: string })?.error ?? 'could not create company');
    } finally {
      setBusy(false);
    }
  };

  const open = async (id: string) => {
    const r = await api.get<{ workspace: Record<string, unknown> }>(`/admin/workspaces/${id}`);
    setSelected(r.workspace);
  };

  const doDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteErr('');
    try {
      await api.del(`/admin/workspaces/${deleteTarget.id}`, { body: { confirm_name: confirmText.trim() } });
      setDeleteTarget(null);
      setConfirmText('');
      await load();
    } catch (e) {
      setDeleteErr((e as { error?: string })?.error ?? 'could not delete workspace');
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <section data-testid="system-admin-console">
      <PageHeader
        title="System admin"
        subtitle="Manage companies and their workspaces — every access here is written to the audit log."
        actions={<Badge tone="warn">platform-admin</Badge>}
      />

      {/* Create a company */}
      <Card class="mb-5 p-4">
        <div class="flex items-end gap-3">
          <Field label="New company" class="flex-1">
            <Input
              data-testid="company-name"
              placeholder="e.g. Acme"
              value={newName}
              onInput={(e: Event) => setNewName((e.target as HTMLInputElement).value)}
            />
          </Field>
          <Button data-testid="create-company" onClick={create} disabled={busy || !newName.trim()}>
            {busy ? 'Creating…' : 'Create company'}
          </Button>
        </div>
        {err ? <p data-testid="admin-company-error" class="mt-2 text-sm text-rose-600">{err}</p> : null}
      </Card>

      {/* Companies and their workspaces */}
      <div class="space-y-4">
        {companies.map((c) => (
          <Card data-testid="admin-company" data-id={c.id} key={c.id} class="overflow-hidden">
            <div class="flex items-center justify-between border-b border-stone-200 bg-stone-50 px-4 py-2.5">
              {coRenameId === c.id ? (
                <span class="flex items-center gap-2">
                  <Input
                    data-testid="company-rename-input"
                    class="max-w-[14rem]"
                    value={coRenameText}
                    onInput={(e: Event) => setCoRenameText((e.target as HTMLInputElement).value)}
                  />
                  <Button data-testid="company-rename-save" size="sm" onClick={() => saveCompanyRename(c.id)}>
                    Save
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setCoRenameId(null)}>
                    Cancel
                  </Button>
                </span>
              ) : (
                <span class="flex items-center gap-2">
                  <span data-testid="admin-company-name" class="font-semibold text-ink-900">
                    {c.name}
                  </span>
                  <Button
                    data-testid="rename-company"
                    data-id={c.id}
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setCoRenameId(c.id);
                      setCoRenameText(c.name);
                    }}
                  >
                    Rename
                  </Button>
                </span>
              )}
              <span class="flex items-center gap-3">
                <span
                  class="flex items-center gap-2 text-xs text-stone-500"
                  title="Allow this company to send email through our own mail server. It spends our IP reputation, so it is never self-served."
                >
                  <span>Self-hosted mail</span>
                  <Switch
                    data-testid="self-hosted-mail-toggle"
                    data-id={c.id}
                    size="sm"
                    checked={c.self_hosted_mail_enabled}
                    onChange={(v) => void setSelfHostedMail(c.id, v)}
                  />
                </span>
                <span class="text-xs text-stone-500">
                  {c.workspaces.length} {c.workspaces.length === 1 ? 'workspace' : 'workspaces'}
                </span>
                {wsAddFor === c.id ? (
                  <span class="flex items-center gap-2">
                    <Input
                      data-testid="admin-workspace-name"
                      class="max-w-[12rem]"
                      placeholder="Workspace name"
                      value={wsAddName}
                      onInput={(e: Event) => setWsAddName((e.target as HTMLInputElement).value)}
                    />
                    <Button data-testid="admin-workspace-create" size="sm" onClick={() => addWorkspace(c.id)}>
                      Create
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setWsAddFor(null)}>
                      Cancel
                    </Button>
                  </span>
                ) : (
                  <Button
                    data-testid="admin-add-workspace"
                    data-id={c.id}
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setWsAddFor(c.id);
                      setWsAddName('');
                    }}
                  >
                    Add workspace
                  </Button>
                )}
                <Button
                  data-testid="admin-company-users"
                  data-id={c.id}
                  variant="ghost"
                  size="sm"
                  onClick={() => openUsers(c.id)}
                >
                  Users
                </Button>
                {usersFor === c.id ? (
              <div data-testid="admin-company-users-panel" class="border-b border-stone-200 bg-stone-50/60 px-4 py-3">
                {users.length === 0 ? (
                  <p class="text-sm text-stone-400">Nobody belongs to this company yet.</p>
                ) : (
                  <ul class="mb-3 space-y-1 text-sm">
                    {users.map((u) => (
                      <li data-testid="admin-company-user" key={u.user_id} class="flex items-center gap-2">
                        <span class="text-ink-900">{u.email}</span>
                        <Badge tone={u.role === 'owner' ? 'success' : 'neutral'}>{u.role}</Badge>
                        <span class="ml-auto">
                          <ActionMenu
                            data-testid="admin-user-actions"
                            items={[
                              {
                                label: 'Set password…',
                                'data-testid': 'admin-user-set-password',
                                onSelect: () => openSetPassword(c.id, u),
                              },
                            ]}
                          />
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <div class="flex flex-wrap items-end gap-2">
                  <Field label="Add by email" class="min-w-[16rem] flex-1">
                    <Input
                      data-testid="admin-user-email"
                      type="email"
                      placeholder="person@company.com"
                      value={newUserEmail}
                      onInput={(e: Event) => setNewUserEmail((e.target as HTMLInputElement).value)}
                    />
                  </Field>
                  <Field label="Role">
                    <Select
                      data-testid="admin-user-role"
                      value={newUserRole}
                      onChange={(e: Event) => setNewUserRole((e.target as HTMLSelectElement).value)}
                    >
                      <option value="owner">Owner</option>
                      <option value="marketer">Marketer</option>
                      <option value="accounting">Accounting</option>
                    </Select>
                  </Field>
                  <Button data-testid="admin-user-add" size="sm" onClick={() => addUser(c.id)} disabled={!newUserEmail.trim()}>
                    Add
                  </Button>
                </div>
                <p class="mt-2 text-xs text-stone-500">
                  An account that doesn’t exist yet is created and invited by email. A marketer is
                  granted every workspace in the company — narrow it later in Company settings.
                </p>
                {usersErr ? <p data-testid="admin-users-error" class="mt-2 text-sm text-rose-600">{usersErr}</p> : null}
              </div>
            ) : null}
            {c.workspaces.length === 0 ? (
                  <Button
                    data-testid="delete-company"
                    data-id={c.id}
                    variant="ghost"
                    size="sm"
                    class="text-rose-600 hover:bg-rose-50"
                    onClick={() => {
                      setCoDelTarget({ id: c.id, name: c.name });
                      setCoDelConfirm('');
                      setCoDelErr('');
                    }}
                  >
                    Delete company
                  </Button>
                ) : null}
              </span>
            </div>
            {c.workspaces.length === 0 ? (
              <p class="px-4 py-3 text-sm text-stone-400">
                No workspaces in this company — nobody can sign in to it until one exists. Use{' '}
                <b>Add workspace</b> above.
              </p>
            ) : (
              <table class="w-full text-sm">
                <tbody class="divide-y divide-stone-100">
                  {c.workspaces.map((w) => (
                    <tr data-testid="admin-workspace-row" key={w.id} class="hover:bg-stone-50/70">
                      <td class="px-4 py-2.5 font-medium text-ink-900">
                        {renameId === w.id ? (
                          <span class="flex items-center gap-2">
                            <Input
                              data-testid="rename-input"
                              class="max-w-[12rem]"
                              value={renameText}
                              onInput={(e: Event) => setRenameText((e.target as HTMLInputElement).value)}
                            />
                            <Button data-testid="rename-save" size="sm" onClick={() => saveRename(w.id)}>
                              Save
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => setRenameId(null)}>
                              Cancel
                            </Button>
                          </span>
                        ) : (
                          w.name
                        )}
                      </td>
                      <td class="px-4 py-2.5">
                        <Badge tone={toneFor(w.status)}>{w.status}</Badge>
                      </td>
                      <td class="px-4 py-2.5 text-right">
                        <Button
                          data-testid="rename-workspace"
                          data-ws={w.id}
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setRenameId(w.id);
                            setRenameText(w.name);
                          }}
                        >
                          Rename
                        </Button>
                        <Button
                          data-testid="admin-open-workspace"
                          variant="ghost"
                          size="sm"
                          onClick={() => open(w.id)}
                        >
                          Open
                        </Button>
                        <Button
                          data-testid="delete-workspace"
                          data-ws={w.id}
                          variant="ghost"
                          size="sm"
                          class="text-rose-600 hover:bg-rose-50"
                          onClick={() => {
                            setDeleteTarget({ id: w.id, name: w.name });
                            setConfirmText('');
                            setDeleteErr('');
                          }}
                        >
                          Delete
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        ))}
      </div>

      {selected ? (
        <Card class="mt-5 overflow-auto p-4">
          <pre data-testid="admin-workspace-detail" class="font-mono text-xs text-stone-700">
            {JSON.stringify(selected, null, 2)}
          </pre>
        </Card>
      ) : null}

      {/* Destructive delete: type the exact name to confirm. */}
      {deleteTarget
        ? createPortal(
            <div
              data-testid="delete-workspace-modal"
              class="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
              onClick={() => setDeleteTarget(null)}
            >
              <div
                class="w-full max-w-md rounded-xl bg-surface p-5 shadow-soft"
                onClick={(e: Event) => e.stopPropagation()}
              >
                <h3 class="text-lg font-bold text-ink-950">Delete workspace</h3>
                <p class="mt-2 text-sm text-stone-600">
                  This permanently deletes <b>{deleteTarget.name}</b> and <b>all of its data</b> —
                  profiles, events, segments, automations, broadcasts, suppressions and members. This
                  cannot be undone.
                </p>
                <p class="mt-3 text-sm text-stone-600">
                  Type <span class="font-mono font-semibold text-ink-900">{deleteTarget.name}</span> to
                  confirm:
                </p>
                <Input
                  data-testid="delete-confirm-input"
                  class="mt-1"
                  value={confirmText}
                  onInput={(e: Event) => setConfirmText((e.target as HTMLInputElement).value)}
                />
                {deleteErr ? (
                  <p data-testid="delete-workspace-error" class="mt-2 text-sm text-rose-600">
                    {deleteErr}
                  </p>
                ) : null}
                <div class="mt-4 flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
                    Cancel
                  </Button>
                  <Button
                    data-testid="confirm-delete-workspace"
                    variant="danger"
                    disabled={confirmText.trim() !== deleteTarget.name || deleteBusy}
                    onClick={doDelete}
                  >
                    {deleteBusy ? 'Deleting…' : 'Delete workspace'}
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

      {pwTarget
        ? createPortal(
            <div
              data-testid="set-password-modal"
              class="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
              onClick={() => setPwTarget(null)}
            >
              <div
                class="w-full max-w-md rounded-xl bg-surface p-5 shadow-soft"
                onClick={(e: Event) => e.stopPropagation()}
              >
                <h3 class="text-lg font-bold text-ink-950">Set password</h3>
                <p class="mt-2 text-sm text-stone-600">
                  Sets a new sign-in password for <b>{pwTarget.user.email}</b>. Nothing is emailed, so pass it on
                  yourself. Any pending invite or reset link stops working.
                </p>
                <Field label="New password (at least 8 characters)" class="mt-3">
                  <Input
                    data-testid="set-password-input"
                    type="password"
                    autocomplete="new-password"
                    value={pwValue}
                    onInput={(e: Event) => setPwValue((e.target as HTMLInputElement).value)}
                  />
                </Field>
                {pwErr ? (
                  <p data-testid="set-password-error" class="mt-2 text-sm text-rose-600">
                    {pwErr}
                  </p>
                ) : null}
                <div class="mt-4 flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setPwTarget(null)}>
                    Cancel
                  </Button>
                  <Button data-testid="confirm-set-password" disabled={pwValue.length < 8} onClick={savePassword}>
                    Set password
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

      {coDelTarget
        ? createPortal(
            <div
              data-testid="delete-company-modal"
              class="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
              onClick={() => setCoDelTarget(null)}
            >
              <div
                class="w-full max-w-md rounded-xl bg-surface p-5 shadow-soft"
                onClick={(e: Event) => e.stopPropagation()}
              >
                <h3 class="text-lg font-bold text-ink-950">Delete company</h3>
                <p class="mt-2 text-sm text-stone-600">
                  This deletes the company <b>{coDelTarget.name}</b>. It must have no workspaces.
                </p>
                <p class="mt-3 text-sm text-stone-600">
                  Type <span class="font-mono font-semibold text-ink-900">{coDelTarget.name}</span> to
                  confirm:
                </p>
                <Input
                  data-testid="company-delete-confirm-input"
                  class="mt-1"
                  value={coDelConfirm}
                  onInput={(e: Event) => setCoDelConfirm((e.target as HTMLInputElement).value)}
                />
                {coDelErr ? (
                  <p data-testid="delete-company-error" class="mt-2 text-sm text-rose-600">
                    {coDelErr}
                  </p>
                ) : null}
                <div class="mt-4 flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setCoDelTarget(null)}>
                    Cancel
                  </Button>
                  <Button
                    data-testid="confirm-delete-company"
                    variant="danger"
                    disabled={coDelConfirm.trim() !== coDelTarget.name || coDelBusy}
                    onClick={deleteCompany}
                  >
                    {coDelBusy ? 'Deleting…' : 'Delete company'}
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </section>
  );
}
