import { describe, expect, test } from 'bun:test';
import { maintenanceState } from '../workflow-phase';

const yes = Object.freeze({ lgtm: true });
const no = Object.freeze({ lgtm: false });

describe('maintenance review history', () => {
  test('prioritizes an unreviewed implementation over a backlog of new plans', () => {
    expect(maintenanceState(4, 2, [yes])).toEqual({ phase: 'review', completedTasks: 1 });
  });

  test('keeps prior completions when a different task is rejected', () => {
    expect(maintenanceState(2, 2, [yes, no])).toEqual({ phase: 'implement', completedTasks: 1 });
  });

  test('counts each approved plan after retries across several tasks', () => {
    expect(maintenanceState(3, 6, [no, yes, yes, no, no, yes])).toEqual({ phase: 'plan', completedTasks: 3 });
  });

  test('continues to another queued plan after accepting a retry', () => {
    expect(maintenanceState(3, 3, [yes, no, yes])).toEqual({ phase: 'implement', completedTasks: 2 });
  });

  test('waits for every outstanding review before implementing more work', () => {
    expect(maintenanceState(4, 3, [yes]).phase).toBe('review');
    expect(maintenanceState(4, 3, [yes, no]).phase).toBe('review');
    expect(maintenanceState(4, 3, [yes, no, yes]).phase).toBe('implement');
  });

  test('honors a pending review when the plan count has already caught up', () => {
    expect(maintenanceState(1, 2, [yes])).toEqual({ phase: 'review', completedTasks: 1 });
  });

  test('does not cap the recorded approvals at an older plan count', () => {
    expect(maintenanceState(1, 2, [yes, yes])).toEqual({ phase: 'plan', completedTasks: 2 });
  });

  test('can replay immutable history without sharing mutable output', () => {
    const history = Object.freeze([no, yes, no]);
    const first = maintenanceState(2, 3, history);
    first.completedTasks = 0;
    expect(maintenanceState(2, 3, history)).toEqual({ phase: 'implement', completedTasks: 1 });
  });
});
