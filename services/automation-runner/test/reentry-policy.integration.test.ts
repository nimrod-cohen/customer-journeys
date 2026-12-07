// Real Postgres: the per-automation re-entry policy (automations.reentry).
//   once       — a person enters once, ever
//   after_exit — again, but only once their previous entry has finished
//   concurrent — again, even while already in it
// Each entry gets the next `entry` number; the same event never enrolls twice.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { adminPool, hasDatabaseUrl } from '@cdp/db';
import { enrollFromEvent, type EnrollDeps, type Reader } from '../src/enroll.js';
import { runStatementsInWorkspaceTx } from '../src/deps.js';
import type { EventRow } from '../src/core.js';

const RUN = hasDatabaseUrl();
const WS = 'ca110001-0000-0000-0000-0000000000e7';

const DEF = {
  startNode: 'trig',
  nodes: {
    trig: { type: 'trigger', kind: 'event', eventType: 'meeting_booked', next: 'x' },
    x: { type: 'exit' },
  },
};

describe.skipIf(!RUN)('re-entry policy (real Postgres)', () => {
  let admin: Pool;

  beforeAll(async () => {
    admin = adminPool();
    await cleanup();
    await admin.query("INSERT INTO workspaces (id, name, status) VALUES ($1,'W','active')", [WS]);
  });

  afterAll(async () => {
    if (admin) {
      await cleanup();
      await admin.end();
    }
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM automation_enrollments WHERE workspace_id = $1', [WS]);
    await admin.query('DELETE FROM automations WHERE workspace_id = $1', [WS]);
    await admin.query('DELETE FROM profiles WHERE workspace_id = $1', [WS]);
    await admin.query('DELETE FROM workspaces WHERE id = $1', [WS]);
  }

  function deps(): EnrollDeps {
    const reader: Reader = { query: (t, v) => admin.query(t, v as unknown[]) as never };
    return { reader, runInWorkspaceTx: (w, s) => runStatementsInWorkspaceTx(admin, w, s) };
  }

  async function setup(reentry: string, ext: string): Promise<{ automation: string; profile: string }> {
    const a = await admin.query(
      "INSERT INTO automations (workspace_id, name, definition, status, reentry) VALUES ($1,$2,$3::jsonb,'active',$4) RETURNING id",
      [WS, ext, JSON.stringify(DEF), reentry],
    );
    const p = await admin.query(
      'INSERT INTO profiles (workspace_id, external_id, email) VALUES ($1,$2,$2::text) RETURNING id',
      [WS, ext],
    );
    return { automation: a.rows[0].id as string, profile: p.rows[0].id as string };
  }

  let n = 0;
  async function book(profile: string, eventId = `evt-${++n}`): Promise<void> {
    const row: EventRow = {
      workspace_id: WS,
      profile_id: profile,
      type: 'meeting_booked',
      payload: { n },
      event_id: eventId,
    } as EventRow;
    await enrollFromEvent(deps(), row);
  }

  async function entries(automation: string, profile: string): Promise<number[]> {
    const r = await admin.query(
      'SELECT entry FROM automation_enrollments WHERE automation_id = $1 AND profile_id = $2 ORDER BY entry',
      [automation, profile],
    );
    return r.rows.map((x) => x.entry as number);
  }

  async function finish(automation: string, profile: string): Promise<void> {
    await admin.query(
      "UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = $1 AND profile_id = $2",
      [automation, profile],
    );
  }

  it("'once': a second booking — even after finishing — does not re-enter", async () => {
    const { automation, profile } = await setup('once', 'once@x.com');
    await book(profile);
    await finish(automation, profile);
    await book(profile);
    expect(await entries(automation, profile)).toEqual([0]);
  });

  it("'after_exit': no second entry while in it; a new one once the first finished", async () => {
    const { automation, profile } = await setup('after_exit', 'after@x.com');
    await book(profile);
    await book(profile); // still in it
    expect(await entries(automation, profile)).toEqual([0]);
    await finish(automation, profile);
    await book(profile);
    expect(await entries(automation, profile)).toEqual([0, 1]);
  });

  it("'concurrent': every booking enters, even while already in it", async () => {
    const { automation, profile } = await setup('concurrent', 'conc@x.com');
    await book(profile);
    await book(profile);
    await book(profile);
    expect(await entries(automation, profile)).toEqual([0, 1, 2]);
  });

  it('the SAME event replayed never enrolls twice, whatever the policy', async () => {
    const { automation, profile } = await setup('concurrent', 'replay@x.com');
    await book(profile, 'evt-same');
    await book(profile, 'evt-same');
    expect(await entries(automation, profile)).toEqual([0]);
  });
});
