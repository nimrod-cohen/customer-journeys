import { describe, expect, it } from 'vitest';
import { sameAutomationDefinition } from '../src/automation-compare.js';

const live = {
  startNode: 't',
  nodes: {
    t: { type: 'trigger', kind: 'event', eventType: 'booked', next: 's' },
    s: { type: 'action', action: 'send', medium: 'email', template_id: 'tpl', next: 'x' },
    x: { type: 'exit' },
  },
};

describe('sameAutomationDefinition', () => {
  it('ignores key order', () => {
    const reordered = { nodes: { x: { type: 'exit' }, s: { next: 'x', template_id: 'tpl', medium: 'email', action: 'send', type: 'action' }, t: live.nodes.t }, startNode: 't' };
    expect(sameAutomationDefinition(reordered, live)).toBe(true);
  });

  it('treats an empty exit-rule list as no exit rules', () => {
    expect(sameAutomationDefinition({ ...live, exitRules: [] }, live)).toBe(true);
  });

  it('treats paused:false and null/undefined keys as absent', () => {
    const noisy = { ...live, nodes: { ...live.nodes, s: { ...live.nodes.s, paused: false, topic_id: null, text_body: undefined } } };
    expect(sameAutomationDefinition(noisy, live)).toBe(true);
  });

  it('sees a real change', () => {
    expect(sameAutomationDefinition({ ...live, nodes: { ...live.nodes, s: { ...live.nodes.s, paused: true } } }, live)).toBe(false);
    expect(sameAutomationDefinition({ ...live, exitRules: [{ id: 'r' }] }, live)).toBe(false);
    expect(sameAutomationDefinition({ ...live, nodes: { ...live.nodes, s: { ...live.nodes.s, template_id: 'other' } } }, live)).toBe(false);
  });

  it('ignores whitespace around a text body (the step editor trims it on save)', () => {
    const a = { startNode: 't', nodes: { s: { type: 'action', kind: 'send', medium: 'sms', text_body: 'Hi\n' } } };
    const b = { startNode: 't', nodes: { s: { type: 'action', kind: 'send', medium: 'sms', text_body: 'Hi' } } };
    expect(sameAutomationDefinition(a, b)).toBe(true);
    const c = { startNode: 't', nodes: { s: { type: 'action', kind: 'send', medium: 'sms', text_body: 'Hey' } } };
    expect(sameAutomationDefinition(a, c)).toBe(false);
  });
});
