// Unit: the pure automation-versioning helpers (§9B builder). Pure — no I/O.
import { describe, it, expect } from 'vitest';
import { backfillAllowed, draftChanges, draftDiffersFrom, stableStringify } from './versioning.js';
import type { AutomationDefinition } from './model.js';

const segmentEntry: AutomationDefinition = {
  startNode: 'trigger',
  nodes: {
    trigger: { type: 'trigger', kind: 'segment_entry', next: 'exit1' },
    exit1: { type: 'exit' },
  },
};

const eventTrigger: AutomationDefinition = {
  startNode: 'trigger',
  nodes: {
    trigger: { type: 'trigger', kind: 'event', event: 'signup', next: 'exit1' },
    exit1: { type: 'exit' },
  },
};

describe('backfillAllowed', () => {
  it('is true only for a segment_entry trigger WITH a segment selected', () => {
    expect(backfillAllowed(segmentEntry, 'seg-1')).toBe(true);
  });

  it('is false for a segment_entry trigger with no segment selected', () => {
    expect(backfillAllowed(segmentEntry, null)).toBe(false);
  });

  it('is false for a non-segment_entry trigger even with a segment id', () => {
    expect(backfillAllowed(eventTrigger, 'seg-1')).toBe(false);
  });
});

describe('draftDiffersFrom', () => {
  it('is true when there is no published baseline yet', () => {
    expect(draftDiffersFrom(segmentEntry, null, 'seg-1', null)).toBe(true);
  });

  it('is false when local equals live (same graph + same trigger segment)', () => {
    expect(draftDiffersFrom(segmentEntry, segmentEntry, 'seg-1', 'seg-1')).toBe(false);
  });

  it('ignores key/node ordering (canonical compare)', () => {
    const reordered: AutomationDefinition = {
      nodes: {
        exit1: { type: 'exit' },
        trigger: { next: 'exit1', kind: 'segment_entry', type: 'trigger' },
      },
      startNode: 'trigger',
    } as unknown as AutomationDefinition;
    expect(draftDiffersFrom(reordered, segmentEntry, null, null)).toBe(false);
  });

  it('is true when the graph differs', () => {
    expect(draftDiffersFrom(eventTrigger, segmentEntry, null, null)).toBe(true);
  });

  it('is true when only the trigger segment differs', () => {
    expect(draftDiffersFrom(segmentEntry, segmentEntry, 'seg-2', 'seg-1')).toBe(true);
  });

  it('treats undefined and null trigger segments as equal', () => {
    expect(draftDiffersFrom(segmentEntry, segmentEntry, null, null)).toBe(false);
  });
});

describe('stableStringify', () => {
  it('sorts object keys recursively', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });
});

describe('draftDiffersFrom — no phantom changes', () => {
  it('an untouched automation whose live copy stores an empty exit-rule list is not dirty', () => {
    const liveWithEmpty = { ...segmentEntry, exitRules: [] } as unknown as AutomationDefinition;
    expect(draftDiffersFrom(segmentEntry, liveWithEmpty, 'seg-1', 'seg-1')).toBe(false);
  });
});

describe('draftChanges', () => {
  const live = {
    startNode: 't',
    nodes: {
      t: { type: 'trigger', kind: 'manual', next: 'w' },
      w: { type: 'wait', delay: 'PT1H', next: 'x' },
      x: { type: 'exit' },
    },
  } as unknown as AutomationDefinition;

  it('reports nothing for an identical draft (key order and noise ignored)', () => {
    const same = {
      nodes: { x: { type: 'exit' }, w: { next: 'x', delay: 'PT1H', type: 'wait', paused: false }, t: live.nodes.t },
      startNode: 't',
      exitRules: [],
    } as unknown as AutomationDefinition;
    expect(draftChanges(same, live)).toEqual({ added: [], removed: [], changed: [], fields: {}, exitRules: false, trigger: false });
  });

  it('names changed, added and removed steps', () => {
    const draft = {
      startNode: 't',
      nodes: {
        t: { type: 'trigger', kind: 'manual', next: 'w' },
        w: { type: 'wait', delay: 'PT2H', next: 'x2' },
        x2: { type: 'exit' },
      },
      exitRules: [{ id: 'r', when: { kind: 'segment_exit', segmentId: 's' }, action: 'exit' }],
    } as unknown as AutomationDefinition;
    const c = draftChanges(draft, live);
    expect(c.changed).toEqual(['w']);
    expect(c.fields).toEqual({ w: ['delay', 'next'] });
    expect(c.added).toEqual(['x2']);
    expect(c.removed).toEqual(['x']);
    expect(c.exitRules).toBe(true);
  });
});
