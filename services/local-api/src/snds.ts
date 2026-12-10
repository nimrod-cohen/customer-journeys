// Microsoft's view of our sending IPs: SNDS (Smart Network Data Services) and the
// spam complaints JMRP (Junk Mail Reporting Program) sends us.
//
// SNDS publishes, per registered IP and per day, how Outlook.com filtered our mail
// (GREEN / YELLOW / RED), the share of recipients who pressed "Junk", and spam-trap
// hits. Its "automated access" gives one key for two CSV feeds, which the app reads
// on a timer so nobody has to log in to check. The key is platform-level (it covers
// our IPs, not a tenant's), stored encrypted, and only a platform admin can set it.
//
// JMRP complaints arrive by mail as ARF reports and go through the ordinary
// complaint path (`mail-events.ts`); here we only count them against what we sent.
//
// Everything that decides something is pure and tested. Microsoft documents these
// feeds loosely, so the parsers accept small variations and never throw.
import type { Pool } from 'pg';
import { decryptSecret, encryptSecret } from '@cdp/db';
import { HETZNER_IP, LINODE_IP, type HealthIssue, type HealthStatus } from './mail-health.js';

// Microsoft moved SNDS here in June 2026; the old sendersupport.olc links stopped working.
const SNDS_BASE = 'https://substrate.office.com/ip-domain-management-snds/SNDS';
export const SNDS_HELP = `${SNDS_BASE}`;
export const JMRP_HELP = `${SNDS_BASE}`;
/** Automated-access links expire 30 days after they are created, then answer 404. */
export const KEY_LIFETIME_DAYS = 30;
const KEY_WARN_DAYS = 5;
const SERVER_NAMES: Record<string, string> = { [HETZNER_IP]: 'Hetzner', [LINODE_IP]: 'Linode' };
/** Our servers first, in the order Mail health lists them, then any other IP on the account. */
const serverOrder = (ip: string) => {
  const i = Object.keys(SERVER_NAMES).indexOf(ip);
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
};

/** Microsoft's own guidance: above 0.3% of recipients complaining, mail is filtered. */
const COMPLAINT_WARN_PERCENT = 0.3;
const KEEP_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMPLAINT_WINDOW_DAYS = 7;
const MAX_TEXT = 300;

export type FilterResult = 'GREEN' | 'YELLOW' | 'RED';

export interface SndsDay {
  readonly ip: string;
  readonly activity_start: string;
  readonly activity_end: string | null;
  readonly rcpt_commands: number | null;
  readonly data_commands: number | null;
  readonly recipients: number | null;
  readonly filter_result: FilterResult | null;
  readonly complaint_rate: string | null;
  readonly trap_hits: number | null;
  readonly sample_helo: string | null;
}
export interface SndsBlock {
  readonly first_ip: string;
  readonly last_ip: string;
  readonly blocked: boolean;
  readonly reason: string | null;
}
export interface SndsState {
  readonly connected: boolean;
  /** When the current link was saved; it stops working KEY_LIFETIME_DAYS later. */
  readonly key_saved_at?: string | null;
  readonly last_fetched_at: string | null;
  readonly last_error: string | null;
  readonly ip_status: readonly SndsBlock[];
  readonly days: readonly SndsDay[];
}
export interface ProviderComplaints {
  readonly provider: 'google' | 'microsoft' | 'apple' | 'yahoo';
  readonly count: number;
  /** Email messages we sent to this provider's addresses in the same window. */
  readonly sent: number;
  readonly last_at: string | null;
}

export type SndsHttp = (url: string) => Promise<{ status: number; text: string }>;

export const fetchSndsHttp: SndsHttp = async (url) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return { status: res.status, text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
};

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const clip = (s: string | undefined): string | null => {
  const v = (s ?? '').trim();
  return v ? v.slice(0, MAX_TEXT) : null;
};
const int = (s: string | undefined): number | null => {
  const n = Number((s ?? '').trim());
  return (s ?? '').trim() !== '' && Number.isInteger(n) && n >= 0 ? n : null;
};

/** The key goes into a URL we build, so it may only be URL-safe token characters. */
export function isValidSndsKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9._~-]{8,200}$/.test(key);
}

/**
 * The key from what a person pastes: either the key itself or one of the two links
 * SNDS shows (`…/DataKey?Key=…`, `…/IpStatusKey?Key=…`). Only the key is kept; the
 * app always builds its own URLs, so a pasted link can never point it elsewhere.
 */
export function extractSndsKey(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  let key = s;
  if (/^https?:\/\//i.test(s)) {
    try {
      const params = new URL(s).searchParams;
      key = params.get('Key') ?? params.get('key') ?? '';
    } catch {
      return null;
    }
  }
  return isValidSndsKey(key) ? key : null;
}

/** `12/8/2026 6:00 PM` (SNDS's US format, UTC) or an ISO time → ISO, else null. */
export function parseSndsTime(raw: string | undefined): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?$/i.exec(s);
  if (us) {
    let hour = Number(us[4] ?? 0);
    const pm = us[7]?.toUpperCase() === 'PM';
    if (us[7]) hour = (hour % 12) + (pm ? 12 : 0);
    const t = Date.UTC(Number(us[3]), Number(us[1]) - 1, Number(us[2]), hour, Number(us[5] ?? 0), Number(us[6] ?? 0));
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

type DataColumn = 'ip' | 'start' | 'end' | 'rcpt' | 'data' | 'recipients' | 'filter' | 'complaint' | 'traps' | 'helo';

/** The classic column order: IP, activity start, activity end, RCPT, DATA, recipients,
 *  filter result, complaint rate, trap start, trap end, trap hits, sample HELO, … */
const DEFAULT_COLUMNS: Record<DataColumn, number> = {
  ip: 0, start: 1, end: 2, rcpt: 3, data: 4, recipients: 5, filter: 6, complaint: 7, traps: 10, helo: 11,
};

/** Map a header row's names to columns. Microsoft's 2026 portal may add one; order is not assumed. */
function columnsFromHeader(cells: readonly string[]): Record<DataColumn, number> | null {
  const find = (re: RegExp) => cells.findIndex((c) => re.test(c.trim().toLowerCase()));
  const cols = {
    ip: find(/^ip/),
    start: find(/(activity|period).*start|^start/),
    end: find(/(activity|period).*end|^end/),
    rcpt: find(/rcpt/),
    data: find(/data command/),
    recipients: find(/recipient/),
    filter: find(/filter/),
    complaint: find(/complaint/),
    traps: find(/trap hit|trap count|spam trap/),
    helo: find(/helo/),
  };
  return cols.ip >= 0 && cols.start >= 0 && cols.filter >= 0 ? cols : null;
}

/**
 * The daily data feed: one comma-separated row per IP. A header row, if present,
 * decides the columns; without one the classic order is used.
 */
export function parseSndsData(csv: string): SndsDay[] {
  const out: SndsDay[] = [];
  let cols = DEFAULT_COLUMNS;
  for (const line of (csv ?? '').split(/\r?\n/)) {
    const c = line.split(',');
    if (!IPV4.test((c[cols.ip] ?? '').trim())) {
      cols = columnsFromHeader(c) ?? cols;
      continue;
    }
    const at = (k: DataColumn) => (cols[k] >= 0 ? c[cols[k]] : undefined);
    const start = parseSndsTime(at('start'));
    if (!start) continue;
    const filter = (at('filter') ?? '').trim().toUpperCase();
    out.push({
      ip: at('ip')!.trim(),
      activity_start: start,
      activity_end: parseSndsTime(at('end')),
      rcpt_commands: int(at('rcpt')),
      data_commands: int(at('data')),
      recipients: int(at('recipients')),
      filter_result: filter === 'GREEN' || filter === 'YELLOW' || filter === 'RED' ? filter : null,
      complaint_rate: clip(at('complaint')),
      trap_hits: int(at('traps')),
      sample_helo: clip(at('helo')),
    });
  }
  return out;
}

/** The IP status feed: `first IP,last IP,Yes,reason` for each blocked range. Empty = none. */
export function parseSndsIpStatus(csv: string): SndsBlock[] {
  const out: SndsBlock[] = [];
  for (const line of (csv ?? '').split(/\r?\n/)) {
    const c = line.split(',');
    const first = (c[0] ?? '').trim();
    const last = (c[1] ?? '').trim();
    if (!IPV4.test(first) || !IPV4.test(last)) continue;
    out.push({
      first_ip: first,
      last_ip: last,
      blocked: /^yes$/i.test((c[2] ?? '').trim()),
      reason: clip(c.slice(3).join(',')),
    });
  }
  return out;
}

/** `1.2%` → 1.2, `< 0.1%` → 0 (below SNDS's smallest step), blank → null. */
export function parseComplaintRate(raw: string | null | undefined): number | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  if (s.startsWith('<')) return 0;
  const n = Number.parseFloat(s.replace('%', ''));
  return Number.isFinite(n) ? n : null;
}

/** A sign-in page or an error page means the key was not accepted. */
const looksLikeHtml = (text: string) => /^\s*</.test(text);

export async function fetchSnds(
  key: string,
  http: SndsHttp,
): Promise<{ ok: true; days: SndsDay[]; ipStatus: SndsBlock[] } | { ok: false; error: string }> {
  if (!isValidSndsKey(key)) return { ok: false, error: 'That does not look like an SNDS link or key' };
  const k = encodeURIComponent(key);
  try {
    const [data, status] = await Promise.all([
      http(`${SNDS_BASE}/DataKey?Key=${k}`),
      http(`${SNDS_BASE}/IpStatusKey?Key=${k}`),
    ]);
    for (const r of [data, status]) {
      if (r.status === 404) {
        return {
          ok: false,
          error: `Microsoft no longer accepts this link (they expire after ${KEY_LIFETIME_DAYS} days). Create a new one on the SNDS Automated Data Access page and paste it here.`,
        };
      }
      if (r.status !== 200) return { ok: false, error: `Microsoft answered HTTP ${r.status}` };
      if (looksLikeHtml(r.text)) return { ok: false, error: 'Microsoft did not accept this key' };
    }
    return { ok: true, days: parseSndsData(data.text), ipStatus: parseSndsIpStatus(status.text) };
  } catch (e) {
    return { ok: false, error: `Could not reach Microsoft: ${(e as Error)?.message ?? 'network error'}`.slice(0, MAX_TEXT) };
  }
}

const ipToNumber = (ip: string) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const blockFor = (ip: string, blocks: readonly SndsBlock[]) =>
  blocks.find((b) => b.blocked && ipToNumber(b.first_ip) <= ipToNumber(ip) && ipToNumber(ip) <= ipToNumber(b.last_ip)) ?? null;

const PROVIDER_LABEL: Record<ProviderComplaints['provider'], string> = {
  google: 'Google',
  microsoft: 'Microsoft',
  apple: 'Apple',
  yahoo: 'Yahoo',
};

/** The Microsoft panel of Mail health, and the issues it adds. */
export function computeMicrosoftHealth(input: {
  snds: SndsState;
  complaints: readonly ProviderComplaints[];
  now: Date;
}) {
  const { snds, complaints } = input;
  const issues: HealthIssue[] = [];

  // Newest day per IP; our servers first, then any other IP on the account.
  const latest = new Map<string, SndsDay>();
  for (const d of snds.days) {
    const cur = latest.get(d.ip);
    if (!cur || d.activity_start > cur.activity_start) latest.set(d.ip, d);
  }
  const ips = new Set<string>([...latest.keys(), ...snds.ip_status.filter((b) => b.blocked).map((b) => b.first_ip)]);
  const rows = [...ips]
    .sort((a, b) => serverOrder(a) - serverOrder(b) || a.localeCompare(b))
    .map((ip) => {
      const d = latest.get(ip) ?? null;
      const block = blockFor(ip, snds.ip_status);
      const name = SERVER_NAMES[ip] ?? ip;
      if (block) {
        issues.push({ severity: 'critical', title: `Microsoft has blocked ${name} (${ip})`, detail: block.reason, help: SNDS_HELP });
      }
      if (d?.filter_result === 'RED') {
        issues.push({
          severity: 'critical',
          title: `Microsoft filtered most mail from ${name} as spam`,
          detail: `SNDS result RED for the day starting ${d.activity_start.slice(0, 10)}`,
          help: SNDS_HELP,
        });
      } else if (d?.filter_result === 'YELLOW') {
        issues.push({
          severity: 'warning',
          title: `Microsoft filtered some mail from ${name} as spam`,
          detail: `SNDS result YELLOW for the day starting ${d.activity_start.slice(0, 10)}`,
          help: SNDS_HELP,
        });
      }
      const rate = parseComplaintRate(d?.complaint_rate);
      if (rate !== null && rate >= COMPLAINT_WARN_PERCENT) {
        issues.push({
          severity: 'warning',
          title: `High complaint rate from Outlook users for ${name}: ${d!.complaint_rate}`,
          detail: `Microsoft starts filtering above ${COMPLAINT_WARN_PERCENT}%.`,
          help: SNDS_HELP,
        });
      }
      if (d?.trap_hits) {
        issues.push({
          severity: 'warning',
          title: `${name} sent to ${d.trap_hits} Microsoft spam trap${d.trap_hits === 1 ? '' : 's'}`,
          detail: 'Spam traps are addresses nobody uses. Hitting them usually means an old or bought list.',
          help: SNDS_HELP,
        });
      }
      return {
        ip,
        name,
        day: d?.activity_start ?? null,
        recipients: d?.recipients ?? null,
        filter_result: d?.filter_result ?? null,
        complaint_rate: d?.complaint_rate ?? null,
        trap_hits: d?.trap_hits ?? null,
        blocked: !!block,
        block_reason: block?.reason ?? null,
      };
    });

  const expiresAt = snds.connected && snds.key_saved_at
    ? new Date(Date.parse(snds.key_saved_at) + KEY_LIFETIME_DAYS * DAY_MS).toISOString()
    : null;
  if (expiresAt) {
    const daysLeft = Math.ceil((Date.parse(expiresAt) - input.now.getTime()) / DAY_MS);
    if (daysLeft <= 0) {
      issues.push({
        severity: 'warning',
        title: 'The Microsoft SNDS link has expired',
        detail: 'Create a new link on the SNDS Automated Data Access page and paste it in Mail health.',
        help: SNDS_HELP,
      });
    } else if (daysLeft <= KEY_WARN_DAYS) {
      issues.push({
        severity: 'warning',
        title: `The Microsoft SNDS link expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
        detail: 'Create a new link on the SNDS Automated Data Access page and paste it in Mail health.',
        help: SNDS_HELP,
      });
    }
  }
  if (snds.connected && snds.last_error && !(expiresAt && Date.parse(expiresAt) <= input.now.getTime())) {
    issues.push({ severity: 'warning', title: 'Could not read Microsoft SNDS data', detail: snds.last_error, help: SNDS_HELP });
  }

  const complaintRows = complaints.map((c) => {
    const rate = c.sent > 0 ? Math.round((c.count / c.sent) * 10000) / 100 : null;
    if (c.count > 0 && (rate === null || rate >= COMPLAINT_WARN_PERCENT)) {
      issues.push({
        severity: 'warning',
        title: `${c.count} ${PROVIDER_LABEL[c.provider]} user${c.count === 1 ? '' : 's'} reported our mail as spam in the last ${COMPLAINT_WINDOW_DAYS} days`,
        detail: rate === null ? null : `${rate}% of ${c.sent} messages sent to ${PROVIDER_LABEL[c.provider]} addresses.`,
        help: c.provider === 'microsoft' ? JMRP_HELP : null,
      });
    }
    return { ...c, label: PROVIDER_LABEL[c.provider], rate };
  });

  return {
    snds: { connected: snds.connected, last_fetched_at: snds.last_fetched_at, last_error: snds.last_error, expires_at: expiresAt, ips: rows },
    complaints: complaintRows,
    issues,
  };
}

// ── Storage ────────────────────────────────────────────────────────────────

/** Save the fetched feeds. Idempotent: a day already stored is overwritten with Microsoft's latest numbers. */
async function storeSnds(pool: Pool, days: readonly SndsDay[], ipStatus: readonly SndsBlock[]): Promise<void> {
  for (const d of days) {
    await pool.query(
      `INSERT INTO snds_daily (ip, activity_start, activity_end, rcpt_commands, data_commands, recipients,
                               filter_result, complaint_rate, trap_hits, sample_helo, fetched_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       ON CONFLICT (ip, activity_start) DO UPDATE SET
         activity_end = EXCLUDED.activity_end, rcpt_commands = EXCLUDED.rcpt_commands,
         data_commands = EXCLUDED.data_commands, recipients = EXCLUDED.recipients,
         filter_result = EXCLUDED.filter_result, complaint_rate = EXCLUDED.complaint_rate,
         trap_hits = EXCLUDED.trap_hits, sample_helo = EXCLUDED.sample_helo, fetched_at = now()`,
      [d.ip, d.activity_start, d.activity_end, d.rcpt_commands, d.data_commands, d.recipients, d.filter_result, d.complaint_rate, d.trap_hits, d.sample_helo],
    );
  }
  await pool.query(
    `UPDATE snds_config SET ip_status = $1::jsonb, last_fetched_at = now(), last_error = NULL WHERE id = 1`,
    [JSON.stringify(ipStatus)],
  );
  await pool.query(`DELETE FROM snds_daily WHERE activity_start < now() - make_interval(days => $1)`, [KEEP_DAYS]);
}

/**
 * Check a key against Microsoft and, only if it works, save it (encrypted) with the
 * data it returned. A key that fails writes nothing.
 */
export async function connectSnds(pool: Pool, key: string, http: SndsHttp): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await fetchSnds(key, http);
  if (!r.ok) return r;
  await pool.query(
    `INSERT INTO snds_config (id, access_key, updated_at) VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET access_key = EXCLUDED.access_key, updated_at = now()`,
    [encryptSecret(key)],
  );
  await storeSnds(pool, r.days, r.ipStatus);
  return { ok: true };
}

export async function disconnectSnds(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM snds_config WHERE id = 1`);
  await pool.query(`DELETE FROM snds_daily`);
}

/** Re-read both feeds with the saved key. Returns false when no key is saved. A failure is recorded, not thrown. */
export async function refreshSnds(pool: Pool, http: SndsHttp): Promise<boolean> {
  const { rows } = await pool.query<{ access_key: string }>(`SELECT access_key FROM snds_config WHERE id = 1`);
  if (!rows[0]) return false;
  const r = await fetchSnds(decryptSecret(rows[0].access_key), http);
  if (r.ok) await storeSnds(pool, r.days, r.ipStatus);
  else await pool.query(`UPDATE snds_config SET last_error = $1 WHERE id = 1`, [r.error]);
  return true;
}

async function loadSndsState(pool: Pool): Promise<SndsState> {
  const cfg = await pool.query<{ last_fetched_at: Date | null; last_error: string | null; ip_status: SndsBlock[]; updated_at: Date }>(
    `SELECT last_fetched_at, last_error, ip_status, updated_at FROM snds_config WHERE id = 1`,
  );
  const c = cfg.rows[0];
  if (!c) return { connected: false, last_fetched_at: null, last_error: null, ip_status: [], days: [] };
  const { rows } = await pool.query<SndsDay & { activity_start: Date; activity_end: Date | null }>(
    `SELECT DISTINCT ON (ip) ip, activity_start, activity_end, rcpt_commands, data_commands, recipients,
            filter_result, complaint_rate, trap_hits, sample_helo
       FROM snds_daily ORDER BY ip, activity_start DESC`,
  );
  return {
    connected: true,
    key_saved_at: c.updated_at.toISOString(),
    last_fetched_at: c.last_fetched_at?.toISOString() ?? null,
    last_error: c.last_error,
    ip_status: c.ip_status ?? [],
    days: rows.map((r) => ({
      ...r,
      activity_start: new Date(r.activity_start).toISOString(),
      activity_end: r.activity_end ? new Date(r.activity_end).toISOString() : null,
    })),
  };
}

const PROVIDER_SQL = `CASE
  WHEN d ~ '^(gmail|googlemail)\\.com$' THEN 'google'
  WHEN d ~ '^(outlook|hotmail|live|msn)\\.[a-z.]+$' THEN 'microsoft'
  WHEN d ~ '^(icloud|me|mac)\\.com$' THEN 'apple'
  WHEN d ~ '^(yahoo|ymail|aol)\\.[a-z.]+$' THEN 'yahoo'
END`;

/**
 * Spam complaints per mailbox provider over the last week, beside how many emails we
 * sent there. Platform-wide and aggregate (counts only), like the rejection list.
 */
async function loadProviderComplaints(pool: Pool, now: Date): Promise<ProviderComplaints[]> {
  const since = new Date(now.getTime() - COMPLAINT_WINDOW_DAYS * DAY_MS).toISOString();
  const { rows } = await pool.query<{ provider: ProviderComplaints['provider']; complaints: string; sent: string; last_at: Date | null }>(
    `WITH c AS (
       SELECT ${PROVIDER_SQL} AS provider, e.occurred_at
         FROM email_events e
         LEFT JOIN profiles p ON p.id = e.profile_id AND p.workspace_id = e.workspace_id,
         LATERAL (SELECT lower(split_part(COALESCE(e.raw->>'recipient', p.email::text), '@', 2)) AS d) x
        WHERE e.type = 'complaint' AND e.occurred_at >= $1
     ), s AS (
       SELECT ${PROVIDER_SQL} AS provider
         FROM messages_log m
         JOIN profiles p ON p.id = m.profile_id AND p.workspace_id = m.workspace_id,
         LATERAL (SELECT lower(split_part(p.email::text, '@', 2)) AS d) x
        WHERE m.medium = 'email' AND m.status = 'sent' AND m.sent_at >= $1
     )
     SELECT provider,
            (SELECT count(*) FROM c WHERE c.provider = v.provider) AS complaints,
            (SELECT count(*) FROM s WHERE s.provider = v.provider) AS sent,
            (SELECT max(occurred_at) FROM c WHERE c.provider = v.provider) AS last_at
       FROM (VALUES ('microsoft'), ('google'), ('apple'), ('yahoo')) AS v(provider)`,
    [since],
  );
  // Microsoft is always listed so the panel can say "none yet"; others only when they complained.
  return rows
    .map((r) => ({ provider: r.provider, count: Number(r.complaints), sent: Number(r.sent), last_at: r.last_at?.toISOString() ?? null }))
    .filter((r) => r.provider === 'microsoft' || r.count > 0);
}

export async function loadMicrosoftHealth(pool: Pool, now: Date) {
  const [snds, complaints] = await Promise.all([loadSndsState(pool), loadProviderComplaints(pool, now)]);
  return computeMicrosoftHealth({ snds, complaints, now });
}

/** Fold the Microsoft panel into the overall Mail health answer: one issue list, one status. */
export function withMicrosoftHealth<H extends { status: HealthStatus; issues: readonly HealthIssue[] }>(
  health: H,
  microsoft: ReturnType<typeof computeMicrosoftHealth>,
) {
  const issues = [...health.issues, ...microsoft.issues].sort(
    (a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical'),
  );
  const status: HealthStatus = issues.some((i) => i.severity === 'critical') ? 'critical' : issues.length ? 'warning' : 'ok';
  return { ...health, status, issues, microsoft: { snds: microsoft.snds, complaints: microsoft.complaints } };
}
