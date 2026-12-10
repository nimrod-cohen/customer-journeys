// Mail health (system-admin only): is each of our sending IPs getting through to
// Google, Microsoft and Apple, and is it on a blocklist? Every verdict is computed by
// the server (`services/local-api/src/mail-health.ts`); this screen only shows it.
import { useEffect, useState } from 'preact/hooks';
import { api } from '../store/session.js';
import { Badge, Button, Card, Input, PageHeader } from '../ui/kit.js';
import { askConfirm } from '../ui/dialog.js';
import { showToast } from '../ui/toast.js';

type Tone = 'neutral' | 'success' | 'warn' | 'danger';

interface ProviderRow {
  provider: string;
  label: string;
  status: 'ok' | 'blocked' | 'throttled' | 'unreachable' | 'unknown';
  code: number | null;
  block_code: string | null;
  reply: string | null;
  delivering?: boolean;
}
interface RouteRow {
  provider: string;
  label: string;
  via_ip: string | null;
  planned_ip: string | null;
  reason: string | null;
}
interface ListRow {
  zone: string;
  name: string;
  status: 'clean' | 'listed' | 'unknown';
  detail: string | null;
}
interface ServerRow {
  ip: string;
  name: string;
  role: string;
  delivering: boolean;
  checked_at: string | null;
  stale: boolean;
  providers: ProviderRow[];
  blocklists: ListRow[];
}
interface Issue {
  severity: 'warning' | 'critical';
  title: string;
  detail: string | null;
  help: string | null;
}
interface Rejection {
  provider: string;
  label: string;
  count: number;
  workspaces: number;
  last_at: string;
  sample: string | null;
}
interface SndsIpRow {
  ip: string;
  name: string;
  day: string | null;
  recipients: number | null;
  filter_result: 'GREEN' | 'YELLOW' | 'RED' | null;
  complaint_rate: string | null;
  trap_hits: number | null;
  blocked: boolean;
  block_reason: string | null;
}
interface ComplaintRow {
  provider: string;
  label: string;
  count: number;
  sent: number;
  rate: number | null;
  last_at: string | null;
}
interface MicrosoftData {
  snds: { connected: boolean; last_fetched_at: string | null; last_error: string | null; expires_at?: string | null; ips: SndsIpRow[] };
  complaints: ComplaintRow[];
}
export interface MailHealthData {
  status: 'ok' | 'warning' | 'critical';
  issues: Issue[];
  routes?: RouteRow[];
  servers: ServerRow[];
  rejections: Rejection[];
  microsoft?: MicrosoftData;
  generated_at: string;
}

const OVERALL: Record<MailHealthData['status'], { tone: Tone; label: string }> = {
  ok: { tone: 'success', label: 'All clear' },
  warning: { tone: 'warn', label: 'Needs attention' },
  critical: { tone: 'danger', label: 'Mail is being blocked' },
};
const PROVIDER_STATUS: Record<ProviderRow['status'], { tone: Tone; label: string }> = {
  ok: { tone: 'success', label: 'Accepted' },
  blocked: { tone: 'danger', label: 'Blocked' },
  throttled: { tone: 'warn', label: 'Temporarily refused' },
  unreachable: { tone: 'warn', label: 'Unreachable' },
  unknown: { tone: 'neutral', label: 'Not checked' },
};
const LIST_STATUS: Record<ListRow['status'], { tone: Tone; label: string }> = {
  clean: { tone: 'success', label: 'Not listed' },
  listed: { tone: 'danger', label: 'Listed' },
  unknown: { tone: 'neutral', label: 'Could not check' },
};

const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : 'Never');

const SNDS_URL = 'https://substrate.office.com/ip-domain-management-snds/SNDS';
const JMRP_URL = SNDS_URL;
const FILTER: Record<string, { tone: Tone; label: string }> = {
  GREEN: { tone: 'success', label: 'Green' },
  YELLOW: { tone: 'warn', label: 'Yellow' },
  RED: { tone: 'danger', label: 'Red' },
};
const errorText = (e: unknown, fallback: string): string => (e as { error?: string })?.error ?? fallback;

/** Microsoft's own reports: SNDS (daily filtering per IP) and JMRP (spam complaints). */
function MicrosoftCard({ data, onChange }: { data: MicrosoftData; onChange: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const { snds } = data;

  const connect = async (): Promise<void> => {
    try {
      await api.put('/admin/mail-health/snds', { body: { access_key: key.trim() } });
      setKey('');
      showToast(snds.connected ? 'SNDS link replaced' : 'SNDS connected', { tone: 'success' });
      await onChange();
    } catch (e) {
      showToast(errorText(e, 'Could not connect SNDS'), { tone: 'error' });
    }
  };
  const refresh = async (): Promise<void> => {
    try {
      await api.post('/admin/mail-health/snds/refresh', {});
      await onChange();
    } catch (e) {
      showToast(errorText(e, 'Could not read SNDS'), { tone: 'error' });
    }
  };
  const disconnect = async (): Promise<void> => {
    const sure = await askConfirm({
      title: 'Disconnect SNDS?',
      message: 'The key and the data read with it are deleted. You can connect again with the same key.',
      confirmLabel: 'Disconnect',
      danger: true,
    });
    if (!sure) return;
    try {
      await api.del('/admin/mail-health/snds');
      await onChange();
    } catch (e) {
      showToast(errorText(e, 'Could not disconnect SNDS'), { tone: 'error' });
    }
  };

  return (
    <Card data-testid="mail-health-microsoft" class="p-5">
      <h2 class="text-lg font-semibold text-ink-900">Microsoft (Outlook, Hotmail)</h2>

      <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-sm font-semibold text-ink-900">Daily filtering (SNDS)</h3>
        {snds.connected ? (
          <span class="flex gap-2">
            <Button data-testid="snds-refresh" variant="secondary" size="sm" onClick={refresh}>
              Read now
            </Button>
            <Button data-testid="snds-disconnect" variant="secondary" size="sm" onClick={disconnect}>
              Disconnect
            </Button>
          </span>
        ) : null}
      </div>
      {snds.connected ? (
        <>
          <p class="mt-1 text-sm text-stone-500">
            Read every 6 hours. Last read: {when(snds.last_fetched_at)}
            {snds.expires_at ? ` · Link expires ${new Date(snds.expires_at).toLocaleDateString()}` : null}
            {snds.last_error ? <span class="text-rose-600"> · {snds.last_error}</span> : null}
          </p>
          {snds.ips.length === 0 ? (
            <p data-testid="snds-no-data" class="mt-2 text-sm text-stone-500">
              No data yet. Microsoft only reports a day on which an IP sent mail to Outlook.
            </p>
          ) : (
            <ul class="mt-2 divide-y divide-stone-200">
              {snds.ips.map((r) => (
                <li data-testid="snds-ip" data-ip={r.ip} key={r.ip} class="py-2">
                  <div class="flex items-center justify-between gap-3">
                    <span class="text-sm text-ink-900">
                      {r.name}
                      {r.name !== r.ip ? <span class="ml-2 text-xs text-stone-500">{r.ip}</span> : null}
                    </span>
                    <span class="flex items-center gap-2">
                      {r.blocked ? <Badge tone="danger">Blocked</Badge> : null}
                      <Badge tone={r.filter_result ? FILTER[r.filter_result]!.tone : 'neutral'}>
                        {r.filter_result ? FILTER[r.filter_result]!.label : 'No data'}
                      </Badge>
                    </span>
                  </div>
                  {r.day ? (
                    <p class="mt-1 text-xs text-stone-500">
                      Day of {r.day.slice(0, 10)}: {r.recipients ?? 0} recipients · complaint rate {r.complaint_rate ?? 'n/a'} ·{' '}
                      {r.trap_hits ?? 0} spam trap hits
                    </p>
                  ) : null}
                  {r.block_reason ? <p class="mt-1 text-xs text-stone-500">{r.block_reason}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p data-testid="snds-connect" class="mt-1 text-sm text-stone-500">
          Shows each day whether Outlook let our mail through (green), filtered some (yellow) or most (red). Register our
          server IPs at{' '}
          <a class="text-brand-600 hover:underline" href={SNDS_URL} target="_blank" rel="noopener noreferrer">
            Microsoft SNDS
          </a>
          , open Automated Data Access, and paste the "Daily data export" link here.
        </p>
      )}
      <div class="mt-2 flex gap-2">
        <Input
          data-testid="snds-key"
          placeholder={snds.connected ? 'Paste a new link when the current one expires' : 'SNDS "Daily data export" link'}
          value={key}
          onInput={(e) => setKey((e.target as HTMLInputElement).value)}
        />
        <Button data-testid="snds-connect-button" disabled={!key.trim()} onClick={connect}>
          {snds.connected ? 'Replace' : 'Connect'}
        </Button>
      </div>
      {snds.connected ? (
        <p class="mt-1 text-xs text-stone-500">Microsoft's links stop working after 30 days. You'll get a warning here 5 days before.</p>
      ) : null}

      <h3 class="mt-5 text-sm font-semibold text-ink-900">Spam complaints, last 7 days</h3>
      <p class="mt-1 text-sm text-stone-500">
        When an Outlook user presses "Junk", Microsoft's{' '}
        <a class="text-brand-600 hover:underline" href={JMRP_URL} target="_blank" rel="noopener noreferrer">
          JMRP
        </a>{' '}
        reports it to us and that person is unsubscribed automatically.
      </p>
      <ul class="mt-2 divide-y divide-stone-200">
        {data.complaints.map((c) => (
          <li data-testid="complaints-provider" data-provider={c.provider} key={c.provider} class="py-2">
            <p class="text-sm text-ink-900">
              {c.label}: {c.count} complaint{c.count === 1 ? '' : 's'} from {c.sent} email{c.sent === 1 ? '' : 's'} sent
              {c.rate !== null ? ` (${c.rate}%)` : ''}
            </p>
            <p class="mt-1 text-xs text-stone-500">
              {c.last_at ? `Latest ${when(c.last_at)}` : 'None this week.'}
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function ServerCard({ server }: { server: ServerRow }) {
  return (
    <Card data-testid="mail-health-server" data-ip={server.ip} class="p-5">
      <div class="flex flex-wrap items-center gap-2">
        <h2 class="text-lg font-semibold text-ink-900">{server.name}</h2>
        <span class="text-sm text-stone-500">
          {server.ip} · {server.role}
        </span>
        {server.delivering ? <Badge tone="success">Delivering mail now</Badge> : null}
        {server.stale ? <Badge tone="warn">Checks stopped</Badge> : null}
      </div>
      <p class="mt-1 text-sm text-stone-500">Last checked: {when(server.checked_at)}</p>

      <h3 class="mt-4 text-sm font-semibold text-ink-900">Mail providers</h3>
      <ul class="mt-2 divide-y divide-stone-200">
        {server.providers.map((p) => (
          <li data-testid="mail-health-provider" data-provider={p.provider} key={p.provider} class="py-2">
            <div class="flex items-center justify-between gap-3">
              <span class="text-sm text-ink-900">{p.label}</span>
              <span class="flex items-center gap-2">
                {p.delivering ? <span class="text-xs text-stone-500">Sends this mail</span> : null}
                {p.block_code ? <code class="text-xs text-stone-500">{p.block_code}</code> : null}
                <Badge tone={PROVIDER_STATUS[p.status].tone}>{PROVIDER_STATUS[p.status].label}</Badge>
              </span>
            </div>
            {p.reply ? <p class="mt-1 break-words text-xs text-stone-500">{p.reply}</p> : null}
          </li>
        ))}
      </ul>

      <h3 class="mt-4 text-sm font-semibold text-ink-900">Blocklists</h3>
      <ul class="mt-2 divide-y divide-stone-200">
        {server.blocklists.map((l) => (
          <li data-testid="mail-health-blocklist" data-zone={l.zone} key={l.zone} class="flex items-center justify-between gap-3 py-2">
            <span class="text-sm text-ink-900">
              {l.name}
              {l.detail ? <span class="ml-2 text-xs text-stone-500">{l.detail}</span> : null}
            </span>
            <Badge tone={LIST_STATUS[l.status].tone}>{LIST_STATUS[l.status].label}</Badge>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function MailHealth() {
  const [health, setHealth] = useState<MailHealthData | null>(null);
  const [error, setError] = useState('');

  const load = async (): Promise<void> => {
    setError('');
    try {
      const r = await api.get<{ health: MailHealthData }>('/admin/mail-health');
      setHealth(r.health);
    } catch (e) {
      setError((e as { error?: string })?.error ?? 'Could not load mail health');
    }
  };
  useEffect(() => {
    void load();
  }, []);

  return (
    <section data-testid="mail-health-screen">
      <PageHeader
        title="Mail health"
        subtitle="Whether Google, Microsoft and Apple accept mail from our servers, checked hourly from each server."
        actions={
          <Button data-testid="mail-health-refresh" variant="secondary" onClick={load}>
            Refresh
          </Button>
        }
      />
      {error ? <p data-testid="mail-health-error" class="mb-4 text-sm text-rose-600">{error}</p> : null}
      {!health && !error ? <p class="text-sm text-stone-500">Loading…</p> : null}
      {health ? (
        <div class="space-y-4">
          <Card class="p-5">
            <div class="flex items-center gap-3">
              <span data-testid="mail-health-status" data-status={health.status}>
                <Badge tone={OVERALL[health.status].tone}>{OVERALL[health.status].label}</Badge>
              </span>
              <span class="text-sm text-stone-500">
                {health.issues.length === 0
                  ? 'No problems found.'
                  : `${health.issues.length} issue${health.issues.length === 1 ? '' : 's'}`}
              </span>
            </div>
            {health.issues.length > 0 ? (
              <ul class="mt-3 space-y-3">
                {health.issues.map((i) => (
                  <li data-testid="mail-health-issue" data-severity={i.severity} key={i.title}>
                    <div class="flex items-center gap-2">
                      <Badge tone={i.severity === 'critical' ? 'danger' : 'warn'}>
                        {i.severity === 'critical' ? 'Critical' : 'Warning'}
                      </Badge>
                      <span class="text-sm font-medium text-ink-900">{i.title}</span>
                      {i.help ? (
                        <a class="text-sm text-brand-600 hover:underline" href={i.help} target="_blank" rel="noopener noreferrer">
                          How to fix
                        </a>
                      ) : null}
                    </div>
                    {i.detail ? <p class="mt-1 break-words text-xs text-stone-500">{i.detail}</p> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </Card>

          {health.routes?.length ? (
            <Card class="p-5">
              <h2 class="text-lg font-semibold text-ink-900">Current routes</h2>
              <p class="mt-1 text-sm text-stone-500">
                If a provider blocks its server, its mail moves automatically to a healthy one at the next hourly check.
              </p>
              <ul class="mt-2 divide-y divide-stone-200">
                {health.routes.map((r) => {
                  const name = (ip: string | null) => health.servers.find((s) => s.ip === ip)?.name ?? 'Unknown';
                  return (
                    <li data-testid="mail-health-route" data-provider={r.provider} key={r.provider} class="py-2">
                      <div class="flex items-center justify-between gap-3">
                        <span class="text-sm text-ink-900">{r.label}</span>
                        <span class="text-sm text-stone-500">
                          {r.planned_ip !== r.via_ip ? `${name(r.via_ip)} → ${name(r.planned_ip)}` : name(r.via_ip)}
                        </span>
                      </div>
                      {r.reason ? <p class="mt-1 text-xs text-stone-500">{r.reason}</p> : null}
                    </li>
                  );
                })}
              </ul>
            </Card>
          ) : null}

          <div class="grid gap-4 lg:grid-cols-2">
            {health.servers.map((s) => (
              <ServerCard key={s.ip} server={s} />
            ))}
          </div>

          {health.microsoft ? <MicrosoftCard data={health.microsoft} onChange={load} /> : null}

          <Card class="p-5">
            <h2 class="text-lg font-semibold text-ink-900">Real rejections, last 7 days</h2>
            <p class="mt-1 text-sm text-stone-500">
              Some blocks only appear after a message is sent, so a passing check above does not guarantee delivery.
            </p>
            {health.rejections.length === 0 ? (
              <p data-testid="mail-health-no-rejections" class="mt-3 text-sm text-stone-500">No policy rejections.</p>
            ) : (
              <ul class="mt-3 divide-y divide-stone-200">
                {health.rejections.map((r) => (
                  <li data-testid="mail-health-rejection" key={r.provider} class="py-2">
                    <p class="text-sm text-ink-900">
                      {r.label}: {r.count} message{r.count === 1 ? '' : 's'} across {r.workspaces} workspace
                      {r.workspaces === 1 ? '' : 's'}, latest {when(r.last_at)}
                    </p>
                    {r.sample ? <p class="mt-1 break-words text-xs text-stone-500">{r.sample}</p> : null}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      ) : null}
    </section>
  );
}
