// Sending-domain SETUP screen (§10). Reached from the domains list. Two modes:
//   • new  (/settings/domains/new): name the domain and save it (pending) → its setup.
//   • edit (/settings/domains/:id): publish the DNS records, run a DNS CHECK (the only
//     way to verify — the system looks the records up), and ONLY once verified,
//     manage the domain's named "From" senders here. "← Back to domains" returns
//     to the list; the domain is saved whether or not it's verified.
import { useEffect, useState } from 'preact/hooks';
import { api } from '../store/session.js';
import { navigate } from '../router.js';
import { askConfirm } from '../ui/dialog.tsx';
import { refreshReadiness } from '../store/readiness.js';
import { showToast } from '../ui/toast.tsx';

/** Copy `text` to the clipboard and toast a confirmation (labelled by the column). */
async function copyValue(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copied to clipboard`, { tone: 'success' });
  } catch {
    showToast('Could not copy — copy it manually', { tone: 'error' });
  }
}
import { ActionMenu, Badge, Button, Card, Input, PageHeader } from '../ui/kit.js';

interface DnsRecord {
  role: string;
  type: string;
  name: string;
  value: string;
  status?: 'found' | 'missing' | 'mismatch';
  required?: boolean;
  note?: string;
}
type RecordStatus = 'found' | 'missing' | 'mismatch' | undefined;
const recordStatusMark = (s: RecordStatus): string => (s === 'found' ? '✓' : s === 'mismatch' ? '!' : '○');
const recordStatusLabel = (s: RecordStatus): string =>
  s === 'found'
    ? 'Found in DNS'
    : s === 'mismatch'
      ? 'A record exists but its value doesn’t match — fix it'
      : 'Not visible yet — publish this record';
const recordStatusClass = (s: RecordStatus): string =>
  `inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold ${
    s === 'found'
      ? 'bg-emerald-100 text-emerald-700'
      : s === 'mismatch'
        ? 'bg-amber-100 text-amber-700'
        : 'bg-stone-100 text-stone-400'
  }`;

interface DomainDetail {
  id: string;
  domain: string;
  verified: boolean;
}
interface Sender {
  id: string;
  domain: string;
  name: string;
  email: string;
}

export function SendingDomainDetail({ id }: { id?: string }) {
  const isNew = !id;

  // ── new-domain create form ────────────────────────────────────────────────
  const [name, setName] = useState('');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);

  const create = async (): Promise<void> => {
    setCreateError('');
    setCreating(true);
    try {
      const r = await api.post<{ domain: { id: string } }>('/sending-domains', { body: { domain: name.trim() } });
      navigate(`/settings/domains/${r.domain.id}`); // continue setup on the saved domain
    } catch (e) {
      setCreateError((e as { error?: string })?.error ?? 'Could not add the domain.');
      setCreating(false);
    }
  };

  if (isNew) {
    return (
      <section data-testid="domain-detail">
        <PageHeader title="Add a sending domain" subtitle="Save the domain, then verify it and add senders." back={<BackLink />} />
        <Card class="max-w-xl p-5">
          <label class="block text-sm font-semibold text-stone-600">Domain</label>
          <div class="mt-2 flex gap-2">
            <Input
              data-testid="domain-name-input"
              class="flex-1 font-mono text-sm"
              placeholder="yourcompany.com"
              value={name}
              onInput={(e: Event) => setName((e.target as HTMLInputElement).value)}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === 'Enter' && name.trim()) void create();
              }}
            />
            <Button data-testid="save-domain" onClick={() => create()} disabled={creating || !name.trim()}>
              Save domain
            </Button>
          </div>
          {createError ? <p data-testid="domain-error" class="mt-2 text-sm text-rose-600">{createError}</p> : null}
        </Card>
      </section>
    );
  }

  return <DomainEditor id={id} />;
}

function BackLink() {
  return (
    <button data-testid="domain-back" class="btn-ghost btn-sm whitespace-nowrap" onClick={() => navigate('/settings/domains')}>
      ← Back to domains
    </button>
  );
}

function DomainEditor({ id }: { id: string }) {
  const [domain, setDomain] = useState<DomainDetail | null>(null);
  const [records, setRecords] = useState<DnsRecord[]>([]);
  const [senders, setSenders] = useState<Sender[]>([]);
  const [checking, setChecking] = useState(false);
  const [checkMsg, setCheckMsg] = useState('');
  const [error, setError] = useState('');
  // Why setup can't proceed: no SES credentials, SES unreachable, or (self-hosted)
  // no signing key configured on the deployment. We BLOCK rather than simulate.
  const [sesError, setSesError] = useState('');
  // Which provider this company sends through. The DNS story is completely
  // different per provider, so nothing on this screen may assume SES.
  const [provider, setProvider] = useState<'smtp' | 'resend' | 'ses' | null>(null);
  // sender inputs
  const [sName, setSName] = useState('');
  const [sLocal, setSLocal] = useState('');
  const [editing, setEditing] = useState<Sender | null>(null);
  const [sBusy, setSBusy] = useState(false);
  const [sError, setSError] = useState('');

  const load = async (): Promise<void> => {
    const d = await api.get<{
      domain: DomainDetail;
      records: DnsRecord[];
      sesError?: string;
      setupError?: string;
      provider?: 'smtp' | 'resend' | 'ses' | null;
    }>(`/sending-domains/${id}`);
    setDomain(d.domain);
    setRecords(d.records);
    setProvider(d.provider ?? null);
    setSesError(d.sesError ?? d.setupError ?? '');
    if (d.domain.verified) {
      const s = await api.get<{ senders: Sender[] }>('/domain-senders');
      setSenders(s.senders.filter((x) => x.domain === d.domain.domain));
    } else {
      setSenders([]);
    }
  };
  useEffect(() => {
    void load().catch(() => navigate('/settings/domains'));
  }, [id]);

  const selfHosted = provider === 'smtp';

  const check = async (): Promise<void> => {
    setChecking(true);
    setCheckMsg('');
    try {
      const r = await api.post<{
        verified: boolean;
        dkimStatus?: string;
        records?: DnsRecord[];
        error?: string;
        checks?: { label: string; ok: boolean; detail?: string }[];
      }>(
        `/sending-domains/${id}/check`,
        {},
      );
      if (r.error) {
        setSesError(r.error);
      } else if (r.verified) {
        setSesError('');
        setCheckMsg(
          selfHosted
            ? 'Verified — your domain publishes our signing key, so we can send as it.'
            : 'Verified — Amazon SES confirmed DKIM for this domain.',
        );
      } else if (selfHosted) {
        // Our own check is a DNS lookup, so it can say exactly which record is
        // missing rather than waiting on a provider's polling schedule.
        const failed = (r.checks ?? []).filter((c) => !c.ok);
        setCheckMsg(
          failed.length
            ? `Not verified yet — ${failed.map((c) => c.detail ?? c.label).join('; ')}.`
            : 'Not verified yet. Publish the records above, then check again (DNS can take a while to propagate).',
        );
      } else {
        // SES only (a self-hosted domain took the branch above): if the required
        // records are already visible to us, SES simply hasn't polled them yet —
        // say so rather than "publish the records".
        const dkim = (r.records ?? []).filter((x) => x.required);
        const allDkimVisible = dkim.length > 0 && dkim.every((x) => x.status === 'found');
        const status = r.dkimStatus ?? 'pending';
        setCheckMsg(
          allDkimVisible
            ? `Your DKIM records are visible in DNS. Amazon SES (status: ${status}) verifies on its own schedule — usually minutes to a few hours after the records go live (up to 72h). Leave them in place and check again shortly.`
            : `Amazon SES DKIM status: ${status}. Publish the required DKIM (CNAME) records above, then check again (DNS can take a while to propagate).`,
        );
      }
      await load();
      refreshReadiness(); // a newly-verified domain clears the Workspace settings badge
    } catch (e) {
      setCheckMsg((e as { error?: string })?.error ?? 'Could not check the domain.');
    } finally {
      setChecking(false);
    }
  };

  const removeDomain = async (): Promise<void> => {
    if (!domain) return;
    const ok = await askConfirm({
      title: 'Remove sending domain',
      message: `Remove “${domain.domain}” and stop using it for sending?`,
      danger: true,
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    try {
      await api.del(`/sending-domains/${id}`);
      navigate('/settings/domains');
    } catch (e) {
      setError((e as { error?: string })?.error ?? 'Could not remove the domain.');
    }
  };

  const addSender = async (): Promise<void> => {
    if (!domain) return;
    setSError('');
    setSBusy(true);
    try {
      await api.post('/domain-senders', { body: { name: sName.trim(), email: `${sLocal.trim()}@${domain.domain}` } });
      setSName('');
      setSLocal('');
      await load();
      refreshReadiness(); // adding a sender can clear the Workspace settings badge
    } catch (e) {
      setSError((e as { error?: string })?.error ?? 'Could not add the sender.');
    } finally {
      setSBusy(false);
    }
  };

  const removeSender = async (s: Sender): Promise<void> => {
    const ok = await askConfirm({
      title: 'Remove sender',
      message: `Remove “${s.name}” <${s.email}>?`,
      danger: true,
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    setSError('');
    try {
      await api.del(`/domain-senders/${s.id}`);
      await load();
      refreshReadiness(); // removing the last sender can raise the Workspace settings badge
    } catch (e) {
      setSError((e as { error?: string })?.error ?? 'Could not remove the sender.');
    }
  };

  if (!domain) return <p class="text-sm text-stone-500">Loading…</p>;

  // The LABEL says what happens next, and WHO confirms it differs by provider: SES
  // verifies on its own schedule after seeing the records, while for the internal
  // mail server the DNS lookup IS the verification — there is no third party to
  // wait for, so naming one would be a lie about how long this takes.
  const requiredRecords = records.filter((r) => r.required);
  const allRequiredFound = requiredRecords.length > 0 && requiredRecords.every((r) => r.status === 'found');
  const checkLabel = checking
    ? 'Checking…'
    : domain.verified
      ? selfHosted
        ? 'Re-check DNS'
        : 'Re-check with SES'
      : allRequiredFound
        ? selfHosted
          ? 'Verify domain'
          : 'Verify with SES'
        : 'Recheck DNS';

  return (
    <section data-testid="domain-detail">
      <PageHeader
        title={domain.domain}
        subtitle="Publish the DNS records, then check to verify. Senders can be added once the domain is verified."
        back={<BackLink />}
        actions={
          <span class="flex items-center gap-3">
            <Badge data-testid="domain-status" tone={domain.verified ? 'success' : 'warn'}>
              {domain.verified ? 'verified' : 'pending'}
            </Badge>
            <Button data-testid="domain-remove" variant="danger" size="sm" onClick={() => removeDomain()}>
              Remove
            </Button>
          </span>
        }
      />
      {error ? <p class="mb-3 text-sm text-rose-600">{error}</p> : null}

      <div class="space-y-5">
        {/* SES DKIM records + verification */}
        <Card data-testid="dns-section" class="p-5">
          <h2 class="text-base font-bold text-ink-900">DNS records</h2>
          <p class="mt-1 text-sm text-stone-500">
            {selfHosted ? (
              <>
                Add these records at your DNS provider, then check. The <b>DKIM (TXT)</b> record publishes our mail
                server's signing key under your domain, which is what lets us send as you and makes DMARC pass;{' '}
                <b>DMARC</b> is required too, because Gmail and Yahoo refuse bulk mail from a domain without it.
                Propagation can take from minutes to a few hours.
              </>
            ) : (
              <>
                Add these records at your DNS provider, then check. The <b>DKIM (CNAME)</b> records are <b>required</b> —
                Amazon SES verifies the domain on them, and DKIM alignment makes DMARC pass. <b>SPF</b> and <b>DMARC</b>{' '}
                are recommended for deliverability but not needed to verify. Propagation can take from minutes to a few
                hours.
              </>
            )}
          </p>
          {sesError ? (
            // No SES credentials (or SES unreachable) → block setup; do NOT
            // simulate. The owner must configure SES first.
            <div
              data-testid="ses-error"
              class="mt-3 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-800 ring-1 ring-inset ring-rose-200"
            >
              <p>{sesError}</p>
              {/* Where the fix actually is. With NO provider chosen that is the
                  Connectors tab — the choice itself; with SES it is the credentials
                  page. Sending a self-hosted or Resend company anywhere here would
                  be sending them to look for an account they do not have. */}
              {provider === null ? (
                <Button
                  data-testid="go-to-connectors"
                  variant="secondary"
                  size="sm"
                  class="mt-3"
                  onClick={() => navigate('/company/connectors')}
                >
                  Choose an email provider →
                </Button>
              ) : provider === 'ses' ? (
                <Button
                  data-testid="go-to-ses-config"
                  variant="secondary"
                  size="sm"
                  class="mt-3"
                  onClick={() => navigate('/company')}
                >
                  Open Company settings →
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              <div class="mt-3 overflow-hidden rounded-lg border border-stone-200">
                <table class="w-full text-sm">
                  <thead class="bg-stone-50 text-left text-xs uppercase tracking-wide text-stone-500">
                    <tr>
                      <th class="px-3 py-2 font-semibold">Seen</th>
                      <th class="px-3 py-2 font-semibold">Type</th>
                      <th class="px-3 py-2 font-semibold">Name</th>
                      <th class="px-3 py-2 font-semibold">Value</th>
                      <th class="px-3 py-2 font-semibold">Required</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-stone-100 text-xs">
                    {records.map((rec, i) => (
                      <tr data-testid="dns-record" key={i}>
                        <td class="px-3 py-2" title={recordStatusLabel(rec.status)}>
                          <span data-testid="dns-record-status" data-status={rec.status ?? 'unknown'} class={recordStatusClass(rec.status)}>
                            {recordStatusMark(rec.status)}
                          </span>
                        </td>
                        <td class="px-3 py-2 font-mono text-stone-500">{rec.type}</td>
                        <td class="px-0 py-0 font-mono text-ink-900">
                          <button
                            type="button"
                            data-testid="dns-record-name"
                            title="Click to copy the full name"
                            onClick={() => void copyValue(rec.name, 'Name')}
                            class="block w-full max-w-[16rem] cursor-pointer truncate px-3 py-2 text-left hover:bg-brand-50 focus:bg-brand-50 focus:outline-none"
                          >
                            {rec.name}
                          </button>
                        </td>
                        <td class="px-0 py-0 font-mono text-stone-600">
                          <button
                            type="button"
                            data-testid="dns-record-value"
                            title="Click to copy the full value"
                            onClick={() => void copyValue(rec.value, 'Value')}
                            class="block w-full cursor-pointer px-3 py-2 text-left hover:bg-brand-50 focus:bg-brand-50 focus:outline-none"
                          >
                            <span class="block max-w-[18rem] truncate">{rec.value}</span>
                            {rec.note ? (
                              <span class="mt-0.5 block font-sans text-[11px] text-stone-400">{rec.note}</span>
                            ) : null}
                          </button>
                        </td>
                        <td class="px-3 py-2">
                          <Badge tone={rec.required ? 'warn' : 'neutral'}>
                            {rec.required ? 'required' : 'recommended'}
                          </Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p class="mt-2 text-xs text-stone-400">
                <span class={recordStatusClass('found')}>✓</span> found in DNS &nbsp;·&nbsp;
                <span class={recordStatusClass('missing')}>○</span> not visible yet &nbsp;·&nbsp;
                <span class={recordStatusClass('mismatch')}>!</span> value doesn’t match
              </p>
              <div class="mt-3 flex items-center gap-3">
                <Button data-testid="check-dns" variant="secondary" onClick={() => check()} disabled={checking}>
                  {checkLabel}
                </Button>
                {checkMsg ? <span class="text-sm text-stone-600">{checkMsg}</span> : null}
              </div>
            </>
          )}
        </Card>

        {/* Senders — ONLY for a verified domain */}
        <Card data-testid="senders-section" class="p-5">
          <h2 class="text-base font-bold text-ink-900">Senders</h2>
          {!domain.verified ? (
            <p data-testid="senders-locked" class="mt-1 text-sm text-stone-400">
              Verify this domain to add senders.
            </p>
          ) : (
            <>
              <p class="mt-1 text-sm text-stone-500">The named “From” identities broadcasts and automations can send as.</p>
              <div class="mt-3 flex flex-wrap items-center gap-2">
                <Input
                  data-testid="sender-name-input"
                  class="min-w-[9rem] flex-1"
                  placeholder="Name (e.g. Support)"
                  value={sName}
                  onInput={(e: Event) => setSName((e.target as HTMLInputElement).value)}
                />
                <span class="flex min-w-[12rem] flex-1 items-center rounded-lg border border-stone-300 bg-surface pr-2 focus-within:border-brand-400 focus-within:ring-2 focus-within:ring-brand-400/30">
                  <input
                    data-testid="sender-local-input"
                    class="w-full bg-transparent px-3 py-2 font-mono text-sm outline-none"
                    placeholder="support"
                    value={sLocal}
                    onInput={(e: Event) => setSLocal((e.target as HTMLInputElement).value)}
                    onKeyDown={(e: KeyboardEvent) => {
                      if (e.key === 'Enter' && sName.trim() && sLocal.trim()) void addSender();
                    }}
                  />
                  <span class="whitespace-nowrap font-mono text-sm text-stone-400">@{domain.domain}</span>
                </span>
                <Button
                  data-testid="add-sender"
                  onClick={() => addSender()}
                  disabled={sBusy || !sName.trim() || !sLocal.trim()}
                >
                  Add sender
                </Button>
              </div>
              {sError ? <p data-testid="senders-error" class="mt-2 text-sm text-rose-600">{sError}</p> : null}
              <ul class="mt-3 space-y-1">
                {senders.length === 0 ? (
                  <li class="text-sm text-stone-400">No senders for this domain yet.</li>
                ) : (
                  senders.map((s) =>
                    editing?.id === s.id ? (
                      <SenderEditRow
                        key={s.id}
                        sender={s}
                        onCancel={() => setEditing(null)}
                        onSaved={async () => {
                          setEditing(null);
                          await load();
                        }}
                      />
                    ) : (
                    <li
                      data-testid="sender-row"
                      key={s.id}
                      class="flex items-center justify-between gap-3 rounded-lg bg-stone-50 px-3 py-1.5"
                    >
                      <span class="min-w-0 truncate text-sm">
                        <span class="font-medium text-ink-900">{s.name}</span>{' '}
                        <span class="text-stone-500">&lt;{s.email}&gt;</span>
                      </span>
                      <ActionMenu
                        data-testid={`sender-actions-${s.id}`}
                        label="Sender actions"
                        items={[
                          { label: 'Edit sender', 'data-testid': 'sender-edit', onSelect: () => setEditing(s) },
                          { label: 'Remove sender', danger: true, 'data-testid': 'sender-delete', onSelect: () => removeSender(s) },
                        ]}
                      />
                    </li>
                    ),
                  )
                )}
              </ul>
            </>
          )}
        </Card>
      </div>
    </section>
  );
}

/** A sender row being edited. The domain part is fixed: it is the verified one. */
function SenderEditRow({ sender, onCancel, onSaved }: { sender: Sender; onCancel: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(sender.name);
  const [local, setLocal] = useState(sender.email.slice(0, sender.email.lastIndexOf('@')));
  const [error, setError] = useState('');
  const valid = !!name.trim() && !!local.trim();

  const save = async (): Promise<void> => {
    setError('');
    try {
      await api.patch(`/domain-senders/${sender.id}`, { body: { name: name.trim(), email: `${local.trim()}@${sender.domain}` } });
      await onSaved();
      showToast('Sender saved', { tone: 'success' });
    } catch (e) {
      setError((e as { error?: string })?.error ?? 'Could not save the sender.');
    }
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') onCancel();
  };

  return (
    <li data-testid="sender-edit-row" class="rounded-lg bg-stone-50 px-3 py-2">
      <div class="flex flex-wrap items-center gap-2">
        <Input
          data-testid="sender-edit-name"
          aria-label="Sender name"
          dir="auto"
          class="min-w-[9rem] flex-1"
          value={name}
          onInput={(e: Event) => setName((e.target as HTMLInputElement).value)}
          onKeyDown={onKeyDown}
        />
        <span class="flex min-w-[12rem] flex-1 items-center rounded-lg border border-stone-300 bg-surface pr-2 focus-within:border-brand-400 focus-within:ring-2 focus-within:ring-brand-400/30">
          <input
            data-testid="sender-edit-local"
            aria-label="Address before the @"
            class="w-full bg-transparent px-3 py-2 font-mono text-sm outline-none"
            value={local}
            onInput={(e: Event) => setLocal((e.target as HTMLInputElement).value)}
            onKeyDown={onKeyDown}
          />
          <span class="whitespace-nowrap font-mono text-sm text-stone-400">@{sender.domain}</span>
        </span>
        <Button data-testid="sender-edit-save" disabled={!valid} onClick={() => save()}>
          Save
        </Button>
        <Button data-testid="sender-edit-cancel" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error ? <p class="mt-2 text-sm text-rose-600">{error}</p> : null}
    </li>
  );
}
