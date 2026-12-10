// Local API HTTP server entry (`pnpm dev:api`). Boots the Hono app on a fixed
// port (LOCAL_API_PORT, default 8787) over a real pg pool, applying migrations
// if the DB is fresh so a cold `pnpm dev:api` works against a blank Postgres.
// The Vite SPA points its apiClient at this origin (or proxies /api to it).
import { fetchSndsHttp, refreshSnds } from './snds.js';
import { serve } from '@hono/node-server';
import { getPool, runPendingMigrations } from '@cdp/db';
import { createApp } from './app.js';
import { makeLocalDeps } from './deps.js';
import { sweepDueScheduledBroadcasts, sweepDueAutomationEnrollments, sweepDueOutbox } from './handlers.js';
import { sweepWhatsAppInbox, sweepWhatsAppMedia } from './whatsapp-inbound.js';
import { recompileStaleEmailDesigns } from './email-recompile.js';

const PORT = Number(process.env.PORT ?? process.env.LOCAL_API_PORT ?? 8787);
// Process role (production runs a `web` service — HTTP, no sweeps — plus ONE
// `worker` service — HTTP for health + the background sweeps/drain). `all` (the
// dev default) does both in one process. Splitting keeps the sweeps single-runner
// while the web tier scales horizontally (the DB claims make it safe either way).
const MODE = (process.env.APP_MODE ?? 'all') as 'web' | 'worker' | 'all';
// EVERY role sweeps. On Fly these in-process sweeps ARE the production scheduler —
// there is no EventBridge cron here — so if they don't run, scheduled broadcasts
// never fire and automation enrollments never advance.
//
// They used to run only in the `worker` role, and that role turned out not to be
// dependable: `fly deploy` recreates a machine with no service in whatever state it
// was in, so a worker that stopped once stayed stopped through every later deploy,
// silently, while the app looked healthy.
//
// Running them on the always-on web tier is safe because concurrency was already
// designed for: automation ticks take a single-winner FOR UPDATE claim, and a
// broadcast cannot double-send because the outbox is unique on
// (broadcast_id, profile_id) (CLAUDE.md inv.5). Two sweepers racing therefore costs
// a wasted query, not a duplicate message.
const RUN_SWEEPS = true;
// EVERY role applies migrations on boot. This was once gated to the single-runner
// role to avoid a multi-web-instance race, but `runPendingMigrations` already takes
// an advisory lock, so the gate bought nothing and cost a great deal: when the
// worker machine was not running, a deploy shipped web code whose queries referenced
// columns that had never been created, and the only symptom was 500s on the routes
// that used them. Worse, the failure is silent at deploy time — the web health check
// passes, because the schema gap only shows up on the specific query.
//
// Letting the web role migrate ties the schema guarantee to the machine whose health
// check actually gates the deploy: a failing migration throws here → boot fails →
// Fly keeps the previous version, which is the property the gate was meant to protect
// in the first place. Concurrent boots serialise on the advisory lock; the loser
// simply finds the schema up to date.
// Absolute path to the built SPA (web/dist). When set, this service also serves
// the admin SPA (single-container production). Unset in dev (Vite serves it).
const WEB_DIST_DIR = process.env.WEB_DIST_DIR;
// How often the dev server sweeps for scheduled broadcasts whose time arrived
// (the local stand-in for the production EventBridge cron). 0 disables it.
const SWEEP_MS = Number(process.env.LOCAL_SCHEDULE_SWEEP_MS ?? 30_000);
// How often the dev server advances due automation enrollments (the local stand-in
// for the production EventBridge automation sweep / scheduledSweepHandler — without
// it enrollments are created but never advance). 0 disables it.
const AUTOMATION_SWEEP_MS = Number(process.env.LOCAL_AUTOMATION_SWEEP_MS ?? 30_000);
// How often due outbox rows are re-driven — a send that failed transiently (our mail
// server restarting) waits out its backoff and is picked up here. 0 disables it.
const OUTBOX_SWEEP_MS = Number(process.env.LOCAL_OUTBOX_SWEEP_MS ?? 60_000);
const WHATSAPP_SWEEP_MS = Number(process.env.LOCAL_WHATSAPP_SWEEP_MS ?? 30_000);
/** Microsoft updates SNDS about once a day; reading it every 6 hours is plenty. */
const SNDS_SWEEP_MS = Number(process.env.LOCAL_SNDS_SWEEP_MS ?? 6 * 60 * 60 * 1000);

async function main(): Promise<void> {
  const pool = getPool();
  // Apply any OUTSTANDING migrations on boot (tracked in schema_migrations) — so a
  // deploy carries its own DB changes and no migration is ever hand-run. A fresh DB
  // gets everything; an existing untracked DB is baselined then caught up; an
  // up-to-date DB is a no-op. Gated to the single migrator role + advisory-locked.
  // A failing migration throws here → boot fails → the deploy's health check fails
  // and Fly keeps the previous version (never a half-applied schema).
  const { applied, baselined } = await runPendingMigrations(pool);
  // eslint-disable-next-line no-console
  if (baselined.length) console.log(`[local-api] baselined ${baselined.length} pre-existing migration(s)`);
  // eslint-disable-next-line no-console
  console.log(
    applied.length
      ? `[local-api] applied ${applied.length} pending migration(s): ${applied.join(', ')}`
      : '[local-api] database schema up to date',
  );

  const deps = makeLocalDeps(pool);
  // Bring saved emails in line with the current renderer (e.g. a new default font).
  // Best-effort: a failure here must never block boot.
  try {
    const n = await recompileStaleEmailDesigns(pool, deps.compileMjml);
    // eslint-disable-next-line no-console
    if (n) console.log(`[local-api] re-rendered ${n} saved email(s) with the current renderer`);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[local-api] email re-render on boot failed', e);
  }
  const app = createApp({ pool, deps, ...(WEB_DIST_DIR ? { webDistDir: WEB_DIST_DIR } : {}) });
  serve({ fetch: app.fetch, port: PORT });
  // eslint-disable-next-line no-console
  console.log(`[local-api] listening on http://localhost:${PORT} (mode=${MODE}${WEB_DIST_DIR ? ', serving SPA' : ''})`);

  // Scheduled-broadcast sweep: send any broadcast whose scheduled time has passed
  // (production runs this on an EventBridge cron; the dev server has no scheduler).
  if (RUN_SWEEPS && SWEEP_MS > 0) {
    const sweep = async (): Promise<void> => {
      try {
        const n = await sweepDueScheduledBroadcasts(pool, deps);
        // eslint-disable-next-line no-console
        if (n > 0) console.log(`[local-api] sent ${n} due scheduled broadcast(s)`);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[local-api] scheduled sweep failed', e);
      }
    };
    void sweep(); // catch any already-overdue broadcast on boot
    setInterval(() => void sweep(), SWEEP_MS);
  }

  // Outbox drain: re-drive every send whose retry time has arrived. This is what
  // makes an unreachable mail server a WAIT rather than a loss — a submission that
  // failed while the box was restarting comes back a minute later, then two, then
  // four. Without it a broadcast's rows were drained exactly once, at send time.
  if (RUN_SWEEPS && OUTBOX_SWEEP_MS > 0) {
    const drain = async (): Promise<void> => {
      try {
        const n = await sweepDueOutbox(pool, deps);
        // eslint-disable-next-line no-console
        if (n > 0) console.log(`[local-api] re-drove ${n} due outbox row(s)`);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[local-api] outbox drain failed', e);
      }
    };
    void drain(); // anything left due from before a restart
    setInterval(() => void drain(), OUTBOX_SWEEP_MS);
  }

  // Automation-enrollment sweep: advance any enrollment whose next_run_at has passed
  // (production runs this on an EventBridge cron via scheduledSweepHandler; the dev
  // server has no scheduler). Runs ONLY in this long-lived server, never createApp.
  if (RUN_SWEEPS && AUTOMATION_SWEEP_MS > 0) {
    const sweepAutomations = async (): Promise<void> => {
      try {
        const n = await sweepDueAutomationEnrollments(pool, deps);
        // eslint-disable-next-line no-console
        if (n > 0) console.log(`[local-api] advanced ${n} due automation enrollment(s)`);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[local-api] automation sweep failed', e);
      }
    };
    void sweepAutomations(); // catch any already-due enrollment on boot
    setInterval(() => void sweepAutomations(), AUTOMATION_SWEEP_MS);
  }

  // WhatsApp: re-drive webhook bodies whose processing failed, and copy inbound
  // media from Meta before its short-lived URLs (and, after ~30 days, the media
  // itself) are gone. Both claim rows with SKIP LOCKED, so every role may run them.
  if (RUN_SWEEPS && WHATSAPP_SWEEP_MS > 0) {
    const sweepWhatsApp = async (): Promise<void> => {
      try {
        const redriven = await sweepWhatsAppInbox(pool);
        const media = await sweepWhatsAppMedia(pool, deps);
        // eslint-disable-next-line no-console
        if (redriven + media > 0) console.log(`[local-api] whatsapp: re-drove ${redriven} webhook(s), stored ${media} media file(s)`);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[local-api] whatsapp sweep failed', e);
      }
    };
    void sweepWhatsApp();
    setInterval(() => void sweepWhatsApp(), WHATSAPP_SWEEP_MS);
  }

  // Microsoft SNDS: re-read the saved key's feeds. A no-op until a platform admin
  // connects it; a failure is stored for Mail health to show, never thrown.
  // Every role may run it: it only upserts the same days.
  if (RUN_SWEEPS && SNDS_SWEEP_MS > 0) {
    const sweepSnds = async (): Promise<void> => {
      try {
        await refreshSnds(pool, deps.sndsHttp ?? fetchSndsHttp);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[local-api] snds refresh failed', e);
      }
    };
    void sweepSnds();
    setInterval(() => void sweepSnds(), SNDS_SWEEP_MS);
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[local-api] failed to start', err);
  process.exit(1);
});
