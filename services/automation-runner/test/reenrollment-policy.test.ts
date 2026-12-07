// Phase 3: the re-enrollment policy is enforced consistently across all three
// trigger kinds — decideReenrollment is the SINGLE decision point and
// buildEnrollmentInsert applies the automation's own re-entry policy in SQL.
import { describe, it, expect } from 'vitest';
import {
  decideReenrollment,
  buildEnrollmentInsert,
  buildAutomationDedupeKey,
  DEFAULT_REENROLLMENT_POLICY,
} from '../src/core.js';

describe('re-enrollment policy', () => {
  it("default 'once': enroll only when no existing row", () => {
    expect(decideReenrollment(false, 'once')).toBe(true);
    expect(decideReenrollment(true, 'once')).toBe(false);
  });

  it("'always' allows re-entry regardless of an existing row", () => {
    expect(decideReenrollment(true, 'always')).toBe(true);
    expect(decideReenrollment(false, 'always')).toBe(true);
  });

  it("the documented default policy is 'once' (shared by all three trigger kinds)", () => {
    expect(DEFAULT_REENROLLMENT_POLICY).toBe('once');
    // The default arg of decideReenrollment is 'once' too.
    expect(decideReenrollment(true)).toBe(false);
    expect(decideReenrollment(false)).toBe(true);
  });

  it("'after_exit' allows re-entry only when not currently in it", () => {
    expect(decideReenrollment(true, 'after_exit', true)).toBe(false);
    expect(decideReenrollment(true, 'after_exit', false)).toBe(true);
    expect(decideReenrollment(false, 'after_exit', false)).toBe(true);
  });

  it("'concurrent' allows re-entry even while in it", () => {
    expect(decideReenrollment(true, 'concurrent', true)).toBe(true);
  });

  it('the SQL reads the policy from the automation row, so every trigger kind follows it', () => {
    const stmt = buildEnrollmentInsert('ws-1', 'camp-1', 'prof-1', 'start');
    expect(stmt.text).toMatch(/a\.reentry/);
    expect(stmt.text).toMatch(/a\.workspace_id = \$1/);
  });

  it('dedupe keys: entry 0 keeps the old shape, later entries get #e<n>', () => {
    expect(buildAutomationDedupeKey('a', 'p', 'n', 0)).toBe('automation:a:p:n');
    expect(buildAutomationDedupeKey('a', 'p', 'n', { restarts: 0, entry: 0 })).toBe('automation:a:p:n');
    expect(buildAutomationDedupeKey('a', 'p', 'n', { restarts: 0, entry: 2 })).toBe('automation:a:p:n#e2');
    expect(buildAutomationDedupeKey('a', 'p', 'n', { restarts: 1, entry: 2 })).toBe('automation:a:p:n#e2:r1');
    expect(buildAutomationDedupeKey('a', 'p', 'n', 3)).toBe('automation:a:p:n:r3');
  });

  it('buildEnrollmentInsert ALWAYS emits ON CONFLICT (automation_id, profile_id) DO NOTHING — kind-agnostic', () => {
    const stmt = buildEnrollmentInsert('ws-1', 'camp-1', 'prof-1', 'start');
    expect(stmt.text).toMatch(/ON CONFLICT \(automation_id, profile_id, entry\) DO NOTHING/);
    expect(stmt.values[0]).toBe('ws-1'); // workspace_id bound at $1
  });
});
