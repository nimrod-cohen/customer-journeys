// WorkspaceSettings (§12, owner): TABS for the ACTIVE workspace — "Workspace"
// (members + roles + lowercase-emails policy) and "Sending domains" (per-workspace
// domains, §10). Company-level workspace management lives on the Company settings
// page. Scoped to the token.
import { ThemeColors } from './ThemeColors.js';
import { McpTokens } from './McpTokens.js';
import { useEffect, useState } from 'preact/hooks';
import { api } from '../store/session.js';
import { navigate } from '../router.js';
import { Button, Card, Field, Input, PageHeader, Select, Switch } from '../ui/kit.js';
import { showToast } from '../ui/toast.tsx';
import { refreshReadiness } from '../store/readiness.js';
import { timeZoneList } from '@cdp/shared';
import { saveWorkspaceTimezone, saveWorkspaceLanguage, type FrontFacingLanguage } from './workspaceSettingsLogic.js';
import { SendingDomainsPanel } from './SendingDomainsList.tsx';
import { TopicsPanel } from './Topics.tsx';
import { IngestKeys } from './IngestKeys.tsx';
import { WhatsAppSettingsPanel } from './WhatsAppSettings.tsx';

type SettingsTab = 'workspace' | 'domains' | 'whatsapp' | 'topics' | 'theme' | 'api-keys' | 'ai-access';

/** A quiet-hours window (UI shape): from (startDay, startMin) to (endDay, endMin). */
type QuietWin = { startDay: number; startMin: number; endDay: number; endMin: number };
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HALF_HOURS = Array.from({ length: 48 }, (_, i) => i * 30); // 0, 30, … 1410 minutes
const hhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function WorkspaceSettings({ tab = 'workspace' }: { tab?: SettingsTab }) {
  const [lowercaseEmails, setLowercaseEmails] = useState(true);
  const [linkTracking, setLinkTracking] = useState(false);
  const [timezone, setTimezone] = useState('UTC');
  const [language, setLanguage] = useState<FrontFacingLanguage>('auto');
  const [phoneCountry, setPhoneCountry] = useState('');
  // The GET below OVERWRITES these fields when it resolves, so anything typed
  // before it lands is silently wiped. Inputs stay disabled until it arrives —
  // a real user typing quickly on a slow connection hit the same clobber.
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [phoneCountrySaving, setPhoneCountrySaving] = useState(false);
  // Lock the toggles while a settings PUT is in flight (no racing re-toggles).
  const [savingSettings, setSavingSettings] = useState(false);
  // Sending guardrails (CLAUDE.md inv.7). Frequency cap: at most `freqMax` messages
  // per `freqDays` days (a switch). Quiet hours: a per-weekday schedule (each day
  // on/off + start/end), evaluated in the workspace timezone (a switch).
  const [freqEnabled, setFreqEnabled] = useState(false);
  const [freqMax, setFreqMax] = useState(3);
  const [freqDays, setFreqDays] = useState(7);
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietWindows, setQuietWindows] = useState<QuietWin[]>([]);
  // The default From. Workspace-level, because sending domains and named senders
  // are per workspace — a company-wide value would make every workspace send as
  // one address regardless of the domain it verified.
  const [defaultFrom, setDefaultFrom] = useState('');
  const [defaultFromSaving, setDefaultFromSaving] = useState(false);

  useEffect(() => {
    void api
      .get<{
        settings: {
          lowercase_emails?: boolean;
          link_tracking?: boolean;
          timezone?: string;
          front_facing_language?: FrontFacingLanguage;
          default_phone_country?: string | null;
          default_from?: string | null;
          frequency_cap?: { max?: number; days?: number } | null;
          quiet_hours?: Array<{ startDay?: number; startMinute?: number; endDay?: number; endMinute?: number }> | null;
        };
      }>('/workspace/settings')
      .then((r) => {
        setLowercaseEmails(r.settings.lowercase_emails !== false);
        setLinkTracking(r.settings.link_tracking === true);
        setTimezone(r.settings.timezone || 'UTC');
        setLanguage(r.settings.front_facing_language ?? 'auto');
        setPhoneCountry(r.settings.default_phone_country ?? '');
        setDefaultFrom(r.settings.default_from ?? '');
        const fc = r.settings.frequency_cap;
        if (fc && typeof fc === 'object') {
          setFreqEnabled(true);
          if (typeof fc.max === 'number') setFreqMax(fc.max);
          if (typeof fc.days === 'number') setFreqDays(fc.days);
        }
        const qh = r.settings.quiet_hours;
        if (Array.isArray(qh) && qh.length) {
          setQuietEnabled(true);
          setQuietWindows(
            qh.map((w) => ({
              startDay: typeof w.startDay === 'number' ? w.startDay : 0,
              startMin: typeof w.startMinute === 'number' ? w.startMinute : 0,
              endDay: typeof w.endDay === 'number' ? w.endDay : 0,
              endMin: typeof w.endMinute === 'number' ? w.endMinute : 0,
            })),
          );
        }
      })
      .finally(() => setSettingsLoaded(true));
  }, []);

  // The workspace clock for all automation time math (§9B). The kit Button below
  // auto-locks while this promise is in flight (we RETURN it). Optimistic + rollback.
  const saveTimezone = (next: string) => {
    const previous = timezone;
    setTimezone(next); // optimistic
    return saveWorkspaceTimezone(next, { previous, setTimezone, put: api.put, toast: showToast });
  };
  // The picker list always includes the currently-persisted value (some engines
  // omit a literal 'UTC' from supportedValuesOf — timeZoneList prepends it).
  const zones = (() => {
    const list = timeZoneList();
    return list.includes(timezone) ? list : [timezone, ...list];
  })();

  // The PUBLIC unsubscribe/preference-center page language. Optimistic + rollback;
  // RETURN the promise so the kit Button auto-locks (standing button rule).
  const saveLanguage = (next: FrontFacingLanguage) => {
    const previous = language;
    setLanguage(next); // optimistic
    return saveWorkspaceLanguage(next, { previous, setLanguage, put: api.put, toast: showToast });
  };

  const toggleLinkTracking = async () => {
    if (savingSettings) return;
    const next = !linkTracking;
    setLinkTracking(next); // optimistic
    setSavingSettings(true);
    try {
      await api.put('/workspace/settings', { body: { link_tracking: next } });
    } catch {
      setLinkTracking(!next);
    } finally {
      setSavingSettings(false);
    }
  };

  const toggleLowercase = async () => {
    if (savingSettings) return;
    const next = !lowercaseEmails;
    setLowercaseEmails(next); // optimistic
    setSavingSettings(true);
    try {
      await api.put('/workspace/settings', { body: { lowercase_emails: next } });
    } catch {
      setLowercaseEmails(!next); // revert on failure
    } finally {
      setSavingSettings(false);
    }
  };

  // Sending guardrails: persist the cap + quiet-hours window together. RETURN the
  // promise so the kit Save button auto-locks (standing button rule).
  const saveGuardrails = () => {
    const frequency_cap = freqEnabled ? { max: freqMax, days: freqDays } : null;
    const quiet_hours =
      quietEnabled && quietWindows.length
        ? quietWindows.map((w) => ({
            startDay: w.startDay,
            startMinute: w.startMin,
            endDay: w.endDay,
            endMinute: w.endMin,
          }))
        : null;
    return api
      .put('/workspace/settings', { body: { frequency_cap, quiet_hours } })
      .then(() => showToast('Sending guardrails saved.', { tone: 'success' }))
      .catch((e) => showToast((e as { error?: string })?.error ?? 'Could not save guardrails.', { tone: 'error' }));
  };

  return (
    <section data-testid="workspace-settings">
      <PageHeader title="Workspace settings" subtitle="Sending domains, WhatsApp, subscription topics, and delivery settings for this workspace." />

      {/* Tabs */}
      <div class="mb-5 flex gap-1 border-b border-stone-200">
        <button
          type="button"
          data-testid="settings-tab-workspace"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'workspace' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings')}
        >
          Workspace
        </button>
        <button
          type="button"
          data-testid="settings-tab-domains"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'domains' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings/domains')}
        >
          Sending domains
        </button>
        <button
          type="button"
          data-testid="settings-tab-whatsapp"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'whatsapp' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings/whatsapp')}
        >
          WhatsApp
        </button>
        <button
          type="button"
          data-testid="settings-tab-topics"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'topics' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings/topics')}
        >
          Topics
        </button>
        <button
          type="button"
          data-testid="settings-tab-theme"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'theme' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings/theme')}
        >
          Theme colors
        </button>
        <button
          type="button"
          data-testid="settings-tab-api-keys"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'api-keys' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings/api-keys')}
        >
          API keys
        </button>
        <button
          type="button"
          data-testid="settings-tab-ai-access"
          class={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${
            tab === 'ai-access' ? 'border-brand-500 text-ink-900' : 'border-transparent text-stone-500 hover:text-ink-800'
          }`}
          onClick={() => navigate('/settings/ai-access')}
        >
          AI access
        </button>
      </div>

      {tab === 'domains' ? (
        <SendingDomainsPanel />
      ) : tab === 'whatsapp' ? (
        <WhatsAppSettingsPanel />
      ) : tab === 'topics' ? (
        <TopicsPanel />
      ) : tab === 'theme' ? (
        <ThemeColors />
      ) : tab === 'api-keys' ? (
        <IngestKeys />
      ) : tab === 'ai-access' ? (
        <McpTokens />
      ) : (
      <>
      {/* Users + roles moved to COMPANY level (company-centric RBAC). */}
      <Card data-testid="members-moved" class="flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <h2 class="text-base font-bold text-ink-900">Users &amp; roles</h2>
          <p class="mt-1 text-sm text-stone-500">
            People and roles are managed for the whole company now — owners, marketers (per
            workspace), and accounting.
          </p>
        </div>
        <Button data-testid="go-company-users" variant="secondary" size="sm" onClick={() => navigate('/company/users')}>
          Manage users
        </Button>
      </Card>

      <Card class="mt-6 flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <h2 class="text-base font-bold text-ink-900">Lowercase emails</h2>
          <p class="mt-1 text-sm text-stone-500">
            Store every customer email in lowercase (applied on ingestion and manual edits).
          </p>
        </div>
        <button
          data-testid="toggle-lowercase-emails"
          type="button"
          role="switch"
          aria-checked={lowercaseEmails}
          disabled={savingSettings}
          onClick={toggleLowercase}
          class={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition disabled:opacity-50 ${
            lowercaseEmails ? 'bg-brand-500' : 'bg-stone-300'
          }`}
        >
          <span
            class={`inline-block h-5 w-5 transform rounded-full bg-surface shadow transition ${
              lowercaseEmails ? 'translate-x-5' : 'translate-x-0.5'
            }`}
          />
        </button>
      </Card>

      <Card class="mt-6 flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <h2 class="text-base font-bold text-ink-900">Link tracking</h2>
          <p class="mt-1 text-sm text-stone-500">
            Rewrite links in outgoing emails through <code class="font-mono">/t/…</code> on your app domain to count
            clicks (the Clicked metric on broadcasts). Off by default.
          </p>
        </div>
        <button
          data-testid="toggle-link-tracking"
          type="button"
          role="switch"
          aria-checked={linkTracking}
          disabled={savingSettings}
          onClick={toggleLinkTracking}
          class={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition disabled:opacity-50 ${
            linkTracking ? 'bg-brand-500' : 'bg-stone-300'
          }`}
        >
          <span
            class={`inline-block h-5 w-5 transform rounded-full bg-surface shadow transition ${
              linkTracking ? 'translate-x-5' : 'translate-x-0.5'
            }`}
          />
        </button>
      </Card>

      <Card class="mt-6 flex flex-wrap items-end justify-between gap-3 p-5">
        <div class="min-w-[16rem] flex-1">
          <h2 class="text-base font-bold text-ink-900">Timezone</h2>
          <p class="mt-1 text-sm text-stone-500">
            The clock for automation waits, wait-until and hour-of-day windows. Sends are scheduled against this zone
            (DST-correct). Default UTC.
          </p>
        </div>
        <div class="flex items-end gap-2">
          <Field label="Workspace timezone">
            <Select
              data-testid="workspace-timezone-select"
              class="w-64"
              value={timezone}
              onChange={(e: Event) => {
                void saveTimezone((e.target as HTMLSelectElement).value);
              }}
            >
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z.replace(/_/g, ' ')}
                </option>
              ))}
            </Select>
          </Field>
          <Button data-testid="workspace-timezone-save" onClick={() => saveTimezone(timezone)}>
            Save
          </Button>
        </div>
      </Card>

      <Card class="mt-6 flex flex-wrap items-end justify-between gap-3 p-5">
        <div class="min-w-[16rem] flex-1">
          <h2 class="text-base font-bold text-ink-900">Front-facing language</h2>
          <p class="mt-1 text-sm text-stone-500">
            The language of the public unsubscribe and subscription-preference pages your recipients see. Choose the
            visitor&rsquo;s browser language, or force English or Hebrew (Hebrew renders right-to-left).
          </p>
        </div>
        <div class="flex items-end gap-2">
          <Field label="Page language">
            <Select
              data-testid="workspace-language-select"
              class="w-64"
              value={language}
              onChange={(e: Event) => {
                void saveLanguage((e.target as HTMLSelectElement).value as FrontFacingLanguage);
              }}
            >
              <option value="auto">Visitor&rsquo;s browser language (auto)</option>
              <option value="en">English</option>
              <option value="he">עברית (Hebrew)</option>
            </Select>
          </Field>
          <Button data-testid="workspace-language-save" onClick={() => saveLanguage(language)}>
            Save
          </Button>
        </div>
      </Card>

      <Card class="mt-6 flex flex-wrap items-end justify-between gap-3 p-5">
        <div class="min-w-[16rem] flex-1">
          <h2 class="text-base font-bold text-ink-900">Default phone country</h2>
          <p class="mt-1 text-sm text-stone-500">
            Used to normalize national phone numbers into international E.164 format when identifying or creating
            profiles by phone (e.g. with <b>IL</b>, <span class="font-mono">054-1111111</span> becomes{' '}
            <span class="font-mono">+972541111111</span>). A 2-letter ISO country code; leave blank to require full
            international numbers.
          </p>
        </div>
        <div class="flex items-end gap-2">
          <Field label="Country (ISO-2)">
            <Input
              data-testid="workspace-phone-country"
              class="w-28 uppercase"
              maxLength={2}
              placeholder="IL"
              disabled={!settingsLoaded}
              value={phoneCountry}
              onInput={(e: Event) => setPhoneCountry((e.target as HTMLInputElement).value.toUpperCase())}
            />
          </Field>
          <Button
            data-testid="workspace-phone-country-save"
            loading={phoneCountrySaving}
            onClick={async () => {
              setPhoneCountrySaving(true);
              try {
                await api.put('/workspace/settings', { body: { default_phone_country: phoneCountry.trim() || null } });
                showToast('Default phone country saved.', { tone: 'success' });
              } catch (e) {
                showToast((e as { error?: string })?.error ?? 'Could not save the default phone country.', { tone: 'error' });
              } finally {
                setPhoneCountrySaving(false);
              }
            }}
          >
            Save
          </Button>
        </div>
      </Card>

      <Card class="mt-6 p-5" data-testid="settings-default-from">
        <div class="mb-3">
          <h2 class="text-base font-bold text-ink-900">Default “From”</h2>
          <p class="mt-1 text-sm text-stone-500">
            The address this workspace sends as when a message doesn't name its own sender — transactional email, and
            providers that send from one fixed address. Use a mailbox on a domain you've verified under{' '}
            <b>Sending domains</b>. Broadcasts and automations still pick their own named sender.
          </p>
        </div>
        <div class="flex flex-wrap items-end gap-2">
          <Field label="From">
            <Input
              data-testid="workspace-default-from"
              class="w-80"
              placeholder="Acme <hello@acme.com>"
              disabled={!settingsLoaded}
              value={defaultFrom}
              onInput={(e: Event) => setDefaultFrom((e.target as HTMLInputElement).value)}
            />
          </Field>
          <Button
            data-testid="workspace-default-from-save"
            loading={defaultFromSaving}
            onClick={async () => {
              setDefaultFromSaving(true);
              try {
                await api.put('/workspace/settings', { body: { default_from: defaultFrom.trim() || null } });
                showToast('Default From saved.', { tone: 'success' });
                // Email readiness depends on this, and we stay on this route.
                void refreshReadiness();
              } catch (e) {
                showToast((e as { error?: string })?.error ?? 'Could not save the default From.', { tone: 'error' });
              } finally {
                setDefaultFromSaving(false);
              }
            }}
          >
            Save
          </Button>
        </div>
      </Card>

      <Card class="mt-6 p-5" data-testid="settings-guardrails">
        <div class="mb-4">
          <h2 class="text-base font-bold text-ink-900">Sending guardrails</h2>
          <p class="mt-1 text-sm text-stone-500">
            Optional safety limits on every send (broadcasts and automations). All hours are in your workspace timezone
            (<span class="font-mono">{timezone}</span>).
          </p>
        </div>

        {/* Frequency cap */}
        <div class="border-t border-stone-100 pt-4">
          <label class="flex items-center gap-3">
            <Switch data-testid="settings-frequency-enabled" checked={freqEnabled} onChange={setFreqEnabled} />
            <span class="text-sm font-semibold text-ink-900">Frequency cap</span>
          </label>
          {freqEnabled ? (
            <div class="mt-2 flex flex-wrap items-center gap-2 pl-14 text-sm text-stone-700">
              At most
              <Input
                data-testid="settings-frequency-max"
                type="number"
                min={1}
                class="w-20"
                value={String(freqMax)}
                onInput={(e: Event) => setFreqMax(Math.max(1, Math.floor(Number((e.target as HTMLInputElement).value) || 1)))}
              />
              message(s) per
              <Input
                data-testid="settings-frequency-days"
                type="number"
                min={1}
                class="w-20"
                value={String(freqDays)}
                onInput={(e: Event) => setFreqDays(Math.max(1, Math.floor(Number((e.target as HTMLInputElement).value) || 1)))}
              />
              day(s) per recipient.
            </div>
          ) : null}
        </div>

        {/* Quiet hours — a list of windows (start day/time → end day/time) */}
        <div class="mt-5 border-t border-stone-100 pt-4">
          <label class="flex flex-wrap items-center gap-3">
            <Switch data-testid="settings-quiet-enabled" checked={quietEnabled} onChange={setQuietEnabled} />
            <span class="text-sm font-semibold text-ink-900">Quiet hours</span>
            <span class="text-xs text-stone-400">held sends resume when the window closes</span>
          </label>
          {quietEnabled ? (
            <div class="mt-3 pl-14" data-testid="settings-quiet-windows">
              <div class="space-y-2">
                {quietWindows.map((w, i) => {
                  const patch = (p: Partial<QuietWin>) =>
                    setQuietWindows((prev) => prev.map((x, j) => (j === i ? { ...x, ...p } : x)));
                  const num = (e: Event) => Number((e.target as HTMLSelectElement).value);
                  return (
                    <div key={i} class="flex flex-wrap items-center gap-2 text-sm" data-testid="quiet-window">
                      <Select class="w-32" data-testid="quiet-start-day" value={String(w.startDay)} onChange={(e: Event) => patch({ startDay: num(e) })}>
                        {DAY_NAMES.map((n, d) => (
                          <option key={d} value={d}>{n}</option>
                        ))}
                      </Select>
                      <Select class="w-24" data-testid="quiet-start-time" value={String(w.startMin)} onChange={(e: Event) => patch({ startMin: num(e) })}>
                        {HALF_HOURS.map((m) => (
                          <option key={m} value={m}>{hhmm(m)}</option>
                        ))}
                      </Select>
                      <span class="text-stone-400">→</span>
                      <Select class="w-32" data-testid="quiet-end-day" value={String(w.endDay)} onChange={(e: Event) => patch({ endDay: num(e) })}>
                        {DAY_NAMES.map((n, d) => (
                          <option key={d} value={d}>{n}</option>
                        ))}
                      </Select>
                      <Select class="w-24" data-testid="quiet-end-time" value={String(w.endMin)} onChange={(e: Event) => patch({ endMin: num(e) })}>
                        {HALF_HOURS.map((m) => (
                          <option key={m} value={m}>{hhmm(m)}</option>
                        ))}
                      </Select>
                      <button
                        type="button"
                        data-testid="quiet-window-remove"
                        title="Remove window"
                        class="ml-1 text-stone-400 hover:text-rose-600"
                        onClick={() => setQuietWindows((prev) => prev.filter((_, j) => j !== i))}
                      >
                        ✕
                      </button>
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                data-testid="quiet-add-window"
                class="mt-2 text-sm font-semibold text-brand-700 hover:underline"
                onClick={() => setQuietWindows((prev) => [...prev, { startDay: 0, startMin: 1320, endDay: 1, endMin: 360 }])}
              >
                + Add quiet hours window
              </button>
              <div
                class="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-600 ring-1 ring-inset ring-stone-200"
                data-testid="quiet-summary"
              >
                {quietWindows.length ? (
                  <span>
                    No emails will send during ({timezone}):{' '}
                    {quietWindows.map((w, i) => (
                      <span key={i} class="font-medium text-ink-800">
                        {i > 0 ? '; ' : ''}
                        {DAY_ABBR[w.startDay]} {hhmm(w.startMin)} → {DAY_ABBR[w.endDay]} {hhmm(w.endMin)}
                      </span>
                    ))}
                    .
                  </span>
                ) : (
                  'No windows yet — add one, or messages can send at any time.'
                )}
              </div>
            </div>
          ) : null}
        </div>

        <div class="mt-5 border-t border-stone-100 pt-4">
          <Button data-testid="settings-guardrails-save" onClick={saveGuardrails}>
            Save guardrails
          </Button>
        </div>
      </Card>

      </>
      )}
    </section>
  );
}
