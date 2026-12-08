// Help (§12): reference material for the data model marketers most often
// conflate — email deliverability vs. consent vs. the suppression send-gate.
// Always visible (capability: null). Static content; no API calls.
import type { ComponentChildren } from 'preact';
import { Badge, Card, PageHeader } from '../ui/kit.js';
import { ApiDocs } from './ApiDocs.js';

function Code({ children }: { children: ComponentChildren }) {
  return <code class="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[0.85em] text-ink-900">{children}</code>;
}

export function Help() {
  return (
    <section data-testid="help">
      <PageHeader
        title="Help"
        subtitle="How automations, the email designer, personalization and email consent work."
      />

      <Card class="mb-6 p-6">
        <h2 class="text-lg font-bold text-ink-950">Email status, consent &amp; suppression</h2>
        <p class="mt-1 text-sm text-stone-600">
          Three <em>different</em> concepts — they’re easy to conflate, so here’s exactly what each
          one means and who sets it.
        </p>

        {/* 1. email_status */}
        <div class="mt-6 border-l-2 border-brand-300 pl-4">
          <h3 class="font-bold text-ink-900">
            1. <Code>email_status</Code> — deliverability <span class="text-stone-400">(what the mail provider tells us)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">A single state of the mailbox:</p>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>
              <Badge tone="success">active</Badge> — address is good, mail delivers.
            </li>
            <li>
              <Badge tone="danger">bounced</Badge> — a <b>hard bounce</b>: the address is
              invalid/doesn’t exist. SES reports a <i>Permanent</i> bounce → the feedback service
              sets this. The address is effectively dead.
            </li>
            <li>
              <Badge tone="danger">complained</Badge> — the recipient hit <b>“mark as spam.”</b> An
              SES complaint → feedback sets this. The mailbox works, but sending more damages your
              sender reputation.
            </li>
          </ul>
          <p class="mt-2 text-sm text-stone-600">
            These are mutually exclusive delivery states, so a single column is right — but
            “unsubscribed” never belonged here.
          </p>
        </div>

        {/* 2. unsubscribed */}
        <div class="mt-6 border-l-2 border-brand-300 pl-4">
          <h3 class="font-bold text-ink-900">
            2. <Code>attributes.unsubscribed</Code> — consent <span class="text-stone-400">(the person’s choice)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            A boolean, <b>orthogonal</b> to deliverability. Someone can be{' '}
            <Code>unsubscribed = true</Code> <i>and</i> bounced, or unsubscribed and complained — all
            at once. That’s exactly why it can’t be a value of <Code>email_status</Code> (which can
            only hold one).
          </p>
        </div>

        {/* 3. suppressions */}
        <div class="mt-6 border-l-2 border-brand-300 pl-4">
          <h3 class="font-bold text-ink-900">
            3. <Code>suppressions</Code> table — the enforced “do-not-send” list{' '}
            <span class="text-stone-400">(the outcome)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            This is why “suppressed” isn’t a status option: it isn’t a property of the mailbox, it’s a
            separate per-workspace table that the <b>Dispatcher checks before every send</b>. A
            profile lands on it for a <b>reason</b>:{' '}
            <Code>unsubscribe</Code>, <Code>hard_bounce</Code>, <Code>complaint</Code>, repeated{' '}
            <Code>soft_bounce</Code>, or <Code>manual</Code>.
          </p>
          <p class="mt-2 text-sm text-stone-600">
            So <b>bounced/complained are signals; suppressed is the effect.</b> A hard bounce sets{' '}
            <Code>email_status=bounced</Code> and adds a suppression(<Code>hard_bounce</Code>); a
            complaint sets <Code>complained</Code> and suppression(<Code>complaint</Code>); an
            unsubscribe sets <Code>attributes.unsubscribed=true</Code> and suppression(
            <Code>unsubscribe</Code>) — but leaves <Code>email_status=active</Code> (the mailbox is
            fine, they just opted out). The Dispatcher refuses to send if a suppression exists, for{' '}
            <i>any</i> reason — that’s the single gate.
          </p>
        </div>
      </Card>

      {/* Summary table */}
      <Card class="mb-6 overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="border-b border-stone-200 bg-stone-50 text-left text-xs uppercase tracking-wide text-stone-500">
            <tr>
              <th class="px-4 py-2.5 font-semibold" />
              <th class="px-4 py-2.5 font-semibold">What it is</th>
              <th class="px-4 py-2.5 font-semibold">Who sets it</th>
              <th class="px-4 py-2.5 font-semibold">Example values</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-stone-100 align-top">
            <tr>
              <td class="px-4 py-3"><Code>email_status</Code></td>
              <td class="px-4 py-3 text-stone-700">mailbox deliverability</td>
              <td class="px-4 py-3 text-stone-700">feedback (SES) / manual</td>
              <td class="px-4 py-3 text-stone-700">active, bounced, complained</td>
            </tr>
            <tr>
              <td class="px-4 py-3"><Code>attributes.unsubscribed</Code></td>
              <td class="px-4 py-3 text-stone-700">consent (opt-out)</td>
              <td class="px-4 py-3 text-stone-700">unsubscribe flow / manual</td>
              <td class="px-4 py-3 text-stone-700">true / false</td>
            </tr>
            <tr>
              <td class="px-4 py-3">suppression row</td>
              <td class="px-4 py-3 text-stone-700">enforced do-not-send</td>
              <td class="px-4 py-3 text-stone-700">unsubscribe, feedback, manual</td>
              <td class="px-4 py-3 text-stone-700">
                reason: unsubscribe / hard_bounce / complaint / soft_bounce / manual
              </td>
            </tr>
          </tbody>
        </table>
      </Card>

      {/* Soft bounce */}
      <Card class="p-6">
        <h2 class="text-lg font-bold text-ink-950">How do I know a mailbox soft-bounced?</h2>
        <p class="mt-2 text-sm text-stone-600">
          A <b>soft bounce</b> is a <i>temporary</i> delivery failure (mailbox full, server busy,
          greylisting). A single one does <b>not</b> change <Code>email_status</Code> — the address
          may recover — so it’s tracked as activity. But repeated soft bounces escalate:
        </p>
        <ul class="mt-3 space-y-1.5 text-sm text-stone-700">
          <li>
            • Each one is recorded in <Code>email_events</Code> as <Code>type=bounce</Code>,{' '}
            <Code>sub_type=Transient</Code> (deduplicated by SES message id).
          </li>
          <li>
            • The system counts the <b>distinct days</b> an address soft-bounces on with{' '}
            <b>no successful delivery in between</b> (a delivery resets the count; the days need not
            be consecutive). After <b>3 distinct days</b> the address becomes{' '}
            <Code>permanent_soft_bounce</Code>: its <Code>email_status</Code> flips from{' '}
            <Code>active</Code> to <Code>permanent_soft_bounce</Code> <b>and</b> a suppression with
            reason <Code>permanent_soft_bounce</Code> is added, so it stops receiving mail.
          </li>
          <li>
            • A profile’s <b>Delivery</b> tab shows its deliverability state, suppression, recent
            delivery events and the soft-bounce day count.
          </li>
          <li>
            • Its <b>Activity</b> tab is the Activity log for that one person: their events, every
            message sent or skipped (with the reason), and each delivery report or bounce, newest
            first and from all time.
          </li>
        </ul>
      </Card>

      {/* CSV import: existing profiles */}
      <Card data-testid="help-import" class="mt-6 p-6">
        <h2 class="text-lg font-bold text-ink-950">What happens if I import an existing profile?</h2>
        <p class="mt-2 text-sm text-stone-600">
          Bulk CSV import (<b>Profiles → Import CSV</b>) is an <b>upsert</b> keyed on{' '}
          <Code>email</Code>: a row whose email already exists is <b>not</b> rejected and does{' '}
          <b>not</b> create a duplicate — it’s counted as <b>updated</b> (not “created”) in the
          result summary. This is deliberately different from the single <b>New profile</b> form,
          which treats a duplicate email as a conflict; bulk import assumes you’re{' '}
          <i>refreshing / enriching</i>, so it merges. For an existing email:
        </p>
        <ul class="mt-3 space-y-1.5 text-sm text-stone-700">
          <li>
            • <b>Attributes are shallow-merged</b> (<Code>existing || csv</Code>): a column in the
            CSV overwrites the same-named attribute; attributes <b>not</b> in the CSV are left
            untouched. Importing <Code>email,tier</Code> changes only <Code>tier</Code>.
          </li>
          <li>
            • <Code>unsubscribed</Code> is <b>preserved</b> unless your CSV has an explicit{' '}
            <Code>unsubscribed</Code> column — a re-import won’t silently re-subscribe someone who
            opted out.
          </li>
          <li>
            • <Code>external_id</Code> is set only if the CSV supplies a non-empty one; it won’t wipe
            an existing value.
          </li>
          <li>
            • <Code>email_status</Code>, suppressions, events, segment memberships and rolling
            features are <b>not</b> touched — only <Code>attributes</Code> / <Code>external_id</Code>{' '}
            / <Code>updated_at</Code>.
          </li>
        </ul>
        <p class="mt-3 text-sm text-stone-500">
          Two caveats: the merge is <b>shallow</b> — a JSON-object attribute value is replaced
          wholesale, not deep-merged; and “existing” is per-workspace and{' '}
          <b>case-normalised</b> by the workspace’s lowercase-emails policy, so{' '}
          <Code>Jane@Acme.com</Code> and <Code>jane@acme.com</Code> are the same profile when that
          policy is on. The mental model: bulk import = <b>“create or enrich”</b>, never
          overwrite-the-whole-record and never duplicate.
        </p>
      </Card>

      {/* Setting up sending — provider-first, because the provider decides the flow */}
      <Card data-testid="help-ses" class="mt-6 p-6">
        <h2 class="text-lg font-bold text-ink-950">Setting up sending</h2>
        <p class="mt-2 text-sm text-stone-600">
          A <b>company</b> sends through exactly <b>one</b> email provider, chosen under{' '}
          <b>Company settings → Connectors</b>. Which one you pick decides everything below — who
          verifies your domain, and what you publish in DNS.
        </p>

        <h3 class="mt-5 font-bold text-ink-900">Internal mail server</h3>
        <p class="mt-1 text-sm text-stone-600">
          We send it for you, from our own mail server. There is no third-party account and nothing
          to pay for: connect it under <b>Connectors</b> (a platform admin has to authorise your
          company first), then <b>Workspace settings → Sending domains → Add domain</b>.
        </p>
        <p class="mt-2 text-sm text-stone-600">
          The domain page shows two <b>TXT</b> records. The <b>DKIM</b> one publishes our signing
          key under your domain — that is what lets us sign as you, and what makes DMARC pass. The{' '}
          <b>DMARC</b> one is required too: Gmail and Yahoo refuse bulk mail from a domain without
          it. Publish both, then <b>Verify domain</b>. That check is a plain DNS lookup, so it is
          immediate once your records propagate — there is no provider queue to wait in.
        </p>

        <h3 class="mt-4 font-bold text-ink-900">Resend</h3>
        <p class="mt-1 text-sm text-stone-600">
          You bring a Resend account and verify your domain in <b>their</b> dashboard, then paste the
          API key under <b>Connectors</b>. Nothing is published here and the Sending domains page has
          nothing to check — set the address you send as under{' '}
          <b>Workspace settings → Default From</b>.
        </p>

        <h3 class="mt-4 font-bold text-ink-900">Amazon SES <span class="text-stone-400">(existing companies only)</span></h3>
        <p class="mt-1 text-sm text-stone-600">
          SES is no longer offered when connecting a provider, but companies already on it keep
          working unchanged. Its credentials live under <b>Company settings</b>, its domains verify
          on <b>DKIM CNAME</b> records that SES itself confirms on its own schedule (minutes to a few
          hours), and its region matters: an identity verified in one region does not exist in
          another.
        </p>

        <p class="mt-4 rounded-lg bg-stone-50 px-3 py-2 text-sm text-stone-600 ring-1 ring-inset ring-stone-200">
          Whichever provider you use, <b>only a verified domain can have senders</b>, and a message
          needs a <b>From</b>, a <b>To</b> and a <b>Subject</b> before it will send. If Email shows
          as <b>disabled</b> on the Connectors page, the line underneath names the exact thing that
          is missing.
        </p>
      </Card>

      {/* ── Automations ───────────────────────────────────────────────── */}
      <Card class="mb-6 p-6" data-testid="help-automations">
        <h2 class="text-lg font-bold text-ink-950">Automations</h2>
        <p class="mt-1 text-sm text-stone-600">
          An automation is a journey: a trigger, then steps (waits, If/else, messages, profile updates, webhooks)
          until an Exit. You edit a <b>draft</b>; people only ever follow the <b>published</b> version.
        </p>

        <div class="mt-6 border-l-2 border-brand-300 pl-4" data-testid="help-automations-reentry">
          <h3 class="font-bold text-ink-900">Who can enter again</h3>
          <p class="mt-1 text-sm text-stone-600">
            On the automation&apos;s <b>Settings</b> tab, choose what happens when someone triggers it a second time:
          </p>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>• <b>Only once, ever</b> (default) — someone who has been through it never enters again.</li>
            <li>• <b>Again, once they have left it</b> — e.g. a person who cancels and rebooks gets reminders for the new meeting, but is never in it twice at the same time.</li>
            <li>• <b>Every time, even while already in it</b> — each trigger starts its own run, e.g. one set of reminders per booked meeting.</li>
          </ul>
          <p class="mt-2 text-xs text-stone-500">
            It saves as soon as you pick it and applies from the next entry — no publishing needed. The same event never
            enters someone twice. Exit rules apply to every run the person is in.
          </p>
        </div>

        <div class="mt-6 border-l-2 border-brand-300 pl-4" data-testid="help-automations-publish">
          <h3 class="font-bold text-ink-900">Drafts, publishing and versions</h3>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>• Every change saves to the draft. While it differs from the published version, a banner says so — click it to see exactly which steps differ, <b>Publish now</b>, or discard the draft.</li>
            <li>• <b>Save &amp; publish</b> makes the draft live as a new version. You can include people already in the trigger segment, or only new ones.</li>
            <li>• The <b>History</b> tab lists every published version. Load an old one back into the draft, or rename a version (⋮ → Rename).</li>
            <li>• A never-published automation can be deleted; a published one can only be archived.</li>
          </ul>
        </div>

        <div class="mt-6 border-l-2 border-brand-300 pl-4" data-testid="help-automations-pause">
          <h3 class="font-bold text-ink-900">Pausing a step</h3>
          <p class="mt-1 text-sm text-stone-600">
            A step&apos;s ⋮ menu → <b>Pause</b>: people skip it and carry on to the next step. Pausing an If skips everything
            inside its branches. Like any edit it takes effect when you publish; to stop the whole automation, pause the
            automation itself from the list instead.
          </p>
        </div>

        <div class="mt-6 border-l-2 border-brand-300 pl-4" data-testid="help-automations-exit">
          <h3 class="font-bold text-ink-900">Exit rules</h3>
          <p class="mt-1 text-sm text-stone-600">
            On the <b>Settings</b> tab, rules take people out of the journey — or back to its start — when something
            happens: an event (one rule can watch several event types), leaving or entering a segment, or their profile
            matching a condition. Their pending messages are cancelled. Someone who unsubscribes from everything leaves
            every automation automatically.
          </p>
        </div>

        <div class="mt-6 border-l-2 border-brand-300 pl-4" data-testid="help-automations-people">
          <h3 class="font-bold text-ink-900">People in a journey</h3>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>• A published automation shows how many people are in it, and each step how many are waiting there. Click a step&apos;s count to see who.</li>
            <li>• The <b>Journeys</b> tab lists everyone who entered, where they are and why they left early. Click a person to open their profile; ⋮ → <b>Remove from automation</b> takes them out.</li>
            <li>• An automation with a <b>manual</b> trigger has an <b>Enroll…</b> button for one customer or everyone in a segment; you can also enroll from a profile (⋮ → Enroll in automation…).</li>
          </ul>
        </div>

        <div class="mt-6 border-l-2 border-brand-300 pl-4" data-testid="help-automations-test">
          <h3 class="font-bold text-ink-900">Testing a message step</h3>
          <p class="mt-1 text-sm text-stone-600">
            <b>Send test</b> on an email, SMS or WhatsApp step fills the message with a real customer&apos;s details — pick one
            of the last 10 people the automation would have enrolled — and sends it to the address or phone number you type. Type a comma after each address
            or phone number to send to several people (up to 10). The unsubscribe link in a test leads to that
            customer&apos;s page; opening it changes nothing.
          </p>
        </div>
      </Card>

      {/* ── Email designer ────────────────────────────────────────────── */}
      <Card class="mb-6 p-6" data-testid="help-designer">
        <h2 class="text-lg font-bold text-ink-950">Email designer</h2>
        <ul class="mt-3 space-y-1.5 text-sm text-stone-700">
          <li>• <b>No Save button</b> — every change saves on its own. Undo and the History panel still work after you close and reopen the email.</li>
          <li>• <b>Template</b> settings set the look of the whole email: font size, <b>line height</b> (e.g. 1.5) and <b>paragraph spacing</b> (px). A text block follows them unless you give it its own.</li>
          <li>• <b>Theme colors</b> — name your brand colors in Workspace settings → Theme colors; every color picker, including text and highlight, offers them. Picking one copies the color, so changing the theme later never alters sent or saved emails.</li>
          <li>• <b>Pasting</b> from Word, Google Docs or a web page keeps the words, bold, italics, links and lists, but not the source&apos;s fonts, sizes and spacing.</li>
          <li>• <b>Reset text styling</b> removes sizes, fonts and colors set inside a text block, so it follows the block and template settings again.</li>
          <li>• <b>Email components</b> (a tab under Templates) are shared rows such as a footer. Edit one and every email using it — including scheduled broadcasts and automations — gets the change. Unlink it in one email to edit just that copy.</li>
          <li>• On a colored page background the email itself stays white; the color shows around it, as in the inbox.</li>
        </ul>
      </Card>

      {/* ── Merge tags reference ───────────────────────────────────────── */}
      <Card class="mb-6 p-6" data-testid="help-merge-tags">
        <h2 class="text-lg font-bold text-ink-950">Personalization tokens <Code>{'{{…}}'}</Code></h2>
        <p class="mt-1 text-sm text-stone-600">
          Anywhere inside an automation message (email subject, email body, SMS / WhatsApp body,
          even a webhook body) you can drop a <Code>{'{{token}}'}</Code> placeholder. At send time
          it's substituted with the recipient's value. Unknown / missing tokens render as the
          empty string — they never leak the literal braces.
        </p>

        {/* 1. customer.* */}
        <div class="mt-6 border-l-2 border-brand-300 pl-4">
          <h3 class="font-bold text-ink-900">
            1. <Code>customer.*</Code> — the recipient's profile <span class="text-stone-400">(static identity + saved attributes)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            Built-ins come from the <b>profile row</b>; everything else reads a <b>custom
            attribute</b> (<Code>customer.tier</Code> is shorthand for <Code>customer.attributes.tier</Code>
            — both resolve to the same value).
          </p>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>• <Code>{'{{customer.email}}'}</Code> — the recipient's email address</li>
            <li>• <Code>{'{{customer.external_id}}'}</Code> — your system's id for this profile</li>
            <li>• <Code>{'{{customer.first_name}}'}</Code>, <Code>{'{{customer.last_name}}'}</Code></li>
            <li>• <Code>{'{{customer.&lt;any_attribute&gt;}}'}</Code> — any key set via the Update profile node, the importer, or your ingest events</li>
          </ul>
        </div>

        {/* 2. event.* */}
        <div class="mt-6 border-l-2 border-violet-300 pl-4">
          <h3 class="font-bold text-ink-900">
            2. <Code>event.*</Code> — the <em>triggering</em> event's payload <span class="text-stone-400">(only for event-triggered automations)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            When a automation is triggered by an event (e.g. <Code>lead</Code>, <Code>webinar_completed</Code>),
            the <b>whole event payload</b> is frozen on this enrollment. Reach into it with deep
            dotted paths — the same one the event ingested with.
          </p>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>• <Code>{'{{event.type}}'}</Code> — the event name</li>
            <li>• <Code>{'{{event.amount}}'}</Code> — a top-level field on the payload</li>
            <li>• <Code>{'{{event.webinar_data.link}}'}</Code> — deep paths walk into nested objects</li>
            <li>• <Code>{'{{event.items.0.sku}}'}</Code> — numeric segments index into arrays</li>
          </ul>
          <p class="mt-2 text-xs text-stone-500">
            For manual / segment-entry triggers there's no event payload, so any{' '}
            <Code>{'{{event.*}}'}</Code> resolves to empty.
          </p>
        </div>

        {/* 3. journey.* */}
        <div class="mt-6 border-l-2 border-emerald-300 pl-4">
          <h3 class="font-bold text-ink-900">
            3. <Code>journey.*</Code> — per-enrollment variables <span class="text-stone-400">(this profile's run, this automation)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            Use an <b>Update journey</b> node to set a variable that lives <em>only</em> on this
            profile's journey through <em>this</em> automation — it never touches the global profile.
            Read it back later in the same automation with <Code>{'{{journey.&lt;key&gt;}}'}</Code>.
            Keys are <b>freeform</b> — type whatever you want; unset keys read as empty.
          </p>
          <p class="mt-2 text-sm text-stone-700">
            Example: an Update journey node sets <Code>cohort = "launch"</Code> at the start of the
            flow; a later email body says <em>"Welcome to the <Code>{'{{journey.cohort}}'}</Code> cohort"</em>.
          </p>
        </div>

        {/* 4. unsubscribe links */}
        <div class="mt-6 border-l-2 border-stone-300 pl-4">
          <h3 class="font-bold text-ink-900">
            4. Unsubscribe tokens <span class="text-stone-400">(built-ins, email only)</span>
          </h3>
          <ul class="mt-2 space-y-1.5 text-sm text-stone-700">
            <li>• <Code>{'{{unsubscribe_url}}'}</Code> — the raw preference-center URL for this recipient</li>
            <li>• <Code>{'{{unsubscribe}}'}</Code> — a ready-made anchor (use when you don't want to style your own link)</li>
          </ul>
          <p class="mt-2 text-xs text-stone-500">
            Both carry a tamper-proof token that identifies the recipient — never hand-build the
            link.
          </p>
        </div>

        {/* 5. escaping */}
        <div class="mt-6 border-l-2 border-rose-300 pl-4">
          <h3 class="font-bold text-ink-900">
            5. Values are inserted as <em>text</em> <span class="text-stone-400">(email body only)</span>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            In an email <b>body</b>, whatever a token resolves to is inserted as text: a value
            containing <Code>&lt;b&gt;</Code> or <Code>&amp;</Code> shows up exactly as written
            rather than changing the design. That is deliberate — profile attributes can be written
            by your website through the public tracking key, and mail that reshapes itself around a
            saved value is how a stranger gets a link of their own into your newsletter.
          </p>
          <p class="mt-2 text-sm text-stone-600">
            When a value really is a designed block of HTML you meant to render, ask for it with{' '}
            <b>three</b> braces: <Code>{'{{{data.body_html}}}'}</Code>. Use it only for content you
            generate yourself.
          </p>
          <p class="mt-2 text-xs text-stone-500">
            Subjects, SMS and WhatsApp bodies are plain text and are never escaped. Links are also
            checked: an <Code>href</Code> that isn't <Code>http</Code>, <Code>https</Code>,{' '}
            <Code>mailto</Code> or <Code>tel</Code> is dropped.
          </p>
        </div>

        {/* 6. code */}
        <div class="mt-6 border-l-2 border-violet-300 pl-4">
          <h3 class="font-bold text-ink-900">
            6. Code in braces: <Code>{'{{ return … }}'}</Code>
          </h3>
          <p class="mt-1 text-sm text-stone-600">
            When a tag starts with <Code>return</Code>, it runs as JavaScript and the result is inserted. It works in
            every message: email subject, body and To, SMS and WhatsApp. The code can read{' '}
            <Code>customer</Code>, <Code>event</Code>, <Code>journey</Code> and, for API sends, <Code>data</Code>,
            with their real types (numbers, lists, true/false).
          </p>
          <ul class="mt-2 space-y-1 text-sm text-stone-600">
            <li>
              • <Code>{'{{ return customer.first_name ? customer.first_name + ", " : "" }}'}</Code> — a name and a
              comma, or nothing
            </li>
            <li>
              • <Code>{'{{ return event.items.length }}'}</Code> — how many items the order had
            </li>
            <li>
              • <Code>{'{{ return event.total > 100 ? "Free shipping!" : "" }}'}</Code>
            </li>
          </ul>
          <p class="mt-2 text-xs text-stone-500">
            Join text with <Code>+</Code>. The code can&apos;t contain <Code>{'}}'}</Code>. If it fails or runs longer
            than a tenth of a second, it inserts nothing. In an email body the result is inserted as text like any
            other value; use three braces, <Code>{'{{{ return … }}}'}</Code>, to insert HTML you build yourself.
          </p>
        </div>

        <p class="mt-5 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-600 ring-1 ring-inset ring-stone-200">
          Whitespace around tokens is tolerated (<Code>{'{{ customer.email }}'}</Code> works the same).
          The same tokens are also valid in an <b>Update profile</b> / <b>Update journey</b>{' '}
          <em>expression</em> value — e.g. setting <Code>attributes.last_event_type =
          {' {{event.type}}'}</Code>.
        </p>

        <p class="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-600 ring-1 ring-inset ring-stone-200">
          <b>Order matters in Update profile / Update journey nodes.</b> The rows apply{' '}
          <b>top-to-bottom</b>, and a later row can reference a value set by an earlier row in the{' '}
          <em>same</em> node: set <Code>stage</Code> in the first row, then a second row can use{' '}
          <Code>{'{{customer.stage}}'}</Code> (or <Code>{'{{journey.<key>}}'}</Code> for a journey
          variable) and it already sees it. Use the <Code>▲</Code>/<Code>▼</Code> buttons to reorder.
        </p>

        <p class="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-600 ring-1 ring-inset ring-stone-200">
          <b>JavaScript values.</b> An Update profile / Update journey value can also be a short JavaScript snippet that
          returns the value, e.g. <Code>return (journey.reminders || 0) + 1</Code>. It reads <Code>customer</Code>,{' '}
          <Code>event</Code> and <Code>journey</Code> as objects, or as <Code>{'{{…}}'}</Code> tags (inserted as quoted
          text). If it fails or runs too long, the value is left empty.
        </p>
      </Card>

      {/* Developer API — also served publicly (no login) at /docs. */}
      <div class="mt-10">
        <h2 class="text-xl font-bold text-ink-950">Developer API</h2>
        <p class="mb-4 mt-1 text-sm text-stone-600">
          Push customers and their behaviour into the CDP over HTTP. This reference is also public at{' '}
          <a
            href="/docs"
            target="_blank"
            rel="noreferrer"
            data-testid="docs-link"
            class="font-semibold text-brand-700 hover:underline"
          >
            /docs
          </a>{' '}
          — no login required, so you can share it with your developers. Create and
          manage your <b>write keys</b> under{' '}
          <a href="#/settings/api-keys" class="font-semibold text-brand-700 hover:underline">
            Workspace settings → API keys
          </a>
          .
        </p>
        <ApiDocs />
      </div>
    </section>
  );
}
