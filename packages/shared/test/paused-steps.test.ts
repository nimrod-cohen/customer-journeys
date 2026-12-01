import { describe, it, expect } from 'vitest';
import { skippedSteps, type GraphNode } from '../src/paused-steps.js';

const a = (next: string, paused?: boolean): GraphNode => ({ type: 'action', next, ...(paused ? { paused } : {}) });
const iff = (onTrue: string, onFalse: string, paused?: boolean): GraphNode => ({ type: 'condition', onTrue, onFalse, ...(paused ? { paused } : {}) });
const x: GraphNode = { type: 'exit' };
const run = (nodes: Record<string, GraphNode>) =>
  Object.fromEntries(skippedSteps({ startNode: 't', nodes: { t: { type: 'trigger', next: 'a' }, ...nodes } }));

describe('skippedSteps', () => {
  it('skips nothing when nothing is paused', () => {
    expect(run({ a: a('x'), x })).toEqual({});
  });
  it('carries on at the next step, through several paused in a row', () => {
    expect(run({ a: a('b', true), b: a('c', true), c: a('x'), x })).toEqual({ a: 'c', b: 'c' });
  });
  it('a paused If skips everything in its arms and carries on at the join', () => {
    expect(run({ a: iff('b', 'c', true), b: a('j'), c: a('d'), d: a('j'), j: a('x'), x })).toEqual({ a: 'j', b: 'j', c: 'j', d: 'j' });
  });
  it('an empty If carries on at the join', () => {
    expect(run({ a: iff('j', 'j', true), j: a('x'), x })).toEqual({ a: 'j' });
  });
  it('pausing an outer If covers nested Ifs; pausing the inner one leaves the rest running', () => {
    const g = (o: boolean, i: boolean) => ({ a: iff('b', 'j', o), b: iff('c', 'd', i), c: a('e'), d: a('e'), e: a('j'), j: a('x'), x });
    expect(run(g(true, false))).toEqual({ a: 'j', b: 'j', c: 'j', d: 'j', e: 'j' });
    expect(run(g(false, true))).toEqual({ b: 'e', c: 'e', d: 'e' });
    expect(run(g(true, true))).toEqual({ a: 'j', b: 'j', c: 'j', d: 'j', e: 'j' });
  });
  it('an arm that exits early inside a rejoining If is skipped too', () => {
    expect(run({ a: iff('b', 'j', true), b: iff('x2', 'j'), x2: x, j: a('x'), x })).toEqual({ a: 'j', b: 'j', x2: 'j' });
  });
  it('an "if X, exit" guard carries on along its other arm, at any depth', () => {
    expect(run({ a: iff('x2', 'b', true), x2: x, b: a('x'), x })).toEqual({ a: 'b', x2: 'b' });
    expect(run({ a: iff('g', 'j'), g: iff('x2', 'b', true), x2: x, b: a('j'), j: a('x'), x })).toEqual({ g: 'b', x2: 'b' });
  });
  it('a branch with nothing after it ends the journey', () => {
    expect(run({ a: iff('b', 'c', true), b: a('x1'), c: a('x2'), x1: x, x2: x })).toEqual({ a: null, b: null, c: null, x1: null, x2: null });
  });
  it('a paused ending branch inside a paused If carries on at the outer join', () => {
    expect(run({ a: iff('k', 'j', true), k: iff('g', 'j'), g: iff('b', 'c', true), b: a('x1'), c: a('x2'), x1: x, x2: x, j: a('x'), x }).g).toBe('j');
  });
});
