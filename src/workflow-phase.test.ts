import { test, expect } from 'bun:test';
import { maintenanceState } from '../workflow-phase';

test('accepted reviews advance to the next plan and then its implementation', () => {
  const accepted = [{ lgtm: true }];
  expect(maintenanceState(0, 0, []).phase).toBe('plan');
  expect(maintenanceState(1, 0, []).phase).toBe('implement');
  expect(maintenanceState(1, 1, []).phase).toBe('review');
  expect(maintenanceState(1, 1, accepted)).toEqual({ phase: 'plan', completedTasks: 1 });
  expect(maintenanceState(2, 1, accepted)).toEqual({ phase: 'implement', completedTasks: 1 });
  expect(maintenanceState(2, 2, accepted).phase).toBe('review');
});

test('repeated rejections keep the task open until its implementation passes', () => {
  const rejected = { lgtm: false };
  expect(maintenanceState(1, 1, [rejected]).phase).toBe('implement');
  expect(maintenanceState(1, 2, [rejected]).phase).toBe('review');
  expect(maintenanceState(1, 2, [rejected, rejected]).phase).toBe('implement');
  const reviews = [rejected, rejected, { lgtm: true }];
  expect(maintenanceState(1, 3, reviews)).toEqual({ phase: 'plan', completedTasks: 1 });
  expect(maintenanceState(2, 3, reviews)).toEqual({ phase: 'implement', completedTasks: 1 });
});
