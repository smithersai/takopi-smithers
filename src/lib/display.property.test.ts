import { describe, expect, spyOn, test } from 'bun:test';
import { maintenanceState } from '../../workflow-phase';
import { parseArgs } from './args';
import { formatHeartbeatAge, isHeartbeatStale } from './db';
import { getWorktreeDbPath, getWorktreeLogsPath, getWorktreeWorkflowPath, parseWorktreeListOutput } from './worktree';

const seed = Number(process.env.FUZZ_SEED ?? 0x71a09) >>> 0;
const runs = Math.max(1, Number(process.env.FUZZ_RUNS ?? 200));

function samples(offset: number, check: (int: (max: number) => number) => void) {
  let state = (seed + offset) >>> 0;
  const int = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * max);
  };
  for (let run = 0; run < runs; run++) check(int);
}

describe('seeded command and display properties', () => {
  test('round-trips independent option values and positional labels', () => {
    samples(1, int => {
      const args = ['logs'];
      const flags: Record<string, string> = {};
      const positionals: string[] = [];
      const count = 1 + int(20);
      for (let i = 0; i < count; i++) {
        const value = 'entry ' + int(1000);
        if (int(2)) {
          const key = 'field-' + i;
          flags[key] = value;
          args.push('--' + key, value);
        } else {
          positionals.push(value);
          args.push(value);
        }
      }
      expect(parseArgs(args)).toEqual({ command: 'logs', flags, positionals });
    });
  });

  test('keeps only the last occurrence of each repeated log option', () => {
    samples(2, int => {
      const args = ['logs'];
      const flags: Record<string, string> = {};
      for (let i = 0; i < 12; i++) {
        const key = ['level', 'n', 'lines'][int(3)]!;
        const value = key === 'level' ? ['info', 'warn', 'error'][int(3)]! : String(1 + int(500));
        args.push((key.length === 1 ? '-' : '--') + key, value);
        flags[key] = value;
      }
      expect(parseArgs(args).flags).toEqual(flags);
    });
  });

  test('maps a linked branch to the same directory stem for each artifact', () => {
    samples(3, int => {
      const alphabet = 'aB9-_/+.';
      const branch = Array.from({ length: 1 + int(18) }, () => alphabet[int(alphabet.length)]!).join('');
      const worktree = { path: '/repo', commitHash: 'abcd', isMain: false, branch };
      const stem = Array.from(branch, c => 'aB9-_'.includes(c) ? c : '_').join('');
      expect(getWorktreeDbPath(worktree)).toBe('.smithers/worktrees/' + stem + '/workflow.db');
      expect(getWorktreeWorkflowPath(worktree)).toBe('.smithers/worktrees/' + stem + '/workflow.tsx');
      expect(getWorktreeLogsPath(worktree)).toBe('.takopi-smithers/worktrees/' + stem + '/logs');
    });
  });

  test('retains the full revision while abbreviating detached labels', () => {
    samples(4, int => {
      const hex = '0123456789abcdef';
      const revision = Array.from({ length: 40 }, () => hex[int(16)]!).join('');
      const [row] = parseWorktreeListOutput('worktree /repo\nHEAD ' + revision + '\ndetached\n');
      expect(row?.commitHash).toBe(revision);
      expect(row?.branch).toBe('detached@' + revision.slice(0, 7));
    });
  });

  test('keeps age and timeout units consistent across varying update periods', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      samples(5, int => {
        const threshold = 1 + int(3600);
        const ms = threshold * 1000 + int(41) - 20;
        expect(isHeartbeatStale(new Date(now - ms).toISOString(), threshold)).toBe(ms > threshold * 1000);
      });
    } finally {
      clock.mockRestore();
    }
  });

  test('reports the largest complete time unit and discards smaller fractions', () => {
    samples(6, int => {
      const unit = [1, 60, 3600, 86400][int(4)]!;
      const limit = unit === 3600 ? 24 : 60;
      const count = 2 + int(limit - 2);
      const seconds = count * unit + int(unit * 1000) / 1000;
      const label = new Map([[1, 'seconds'], [60, 'minutes'], [3600, 'hours'], [86400, 'days']]).get(unit);
      expect(formatHeartbeatAge(seconds)).toBe(count + ' ' + label + ' ago');
    });
  });

  test('replaying a generated task history agrees with the incremental phase', () => {
    samples(7, int => {
      const reviews: { lgtm: boolean }[] = [];
      let plans = 0;
      let implementations = 0;
      let completedTasks = 0;
      let phase = 'plan';
      for (let step = 0; step < 20; step++) {
        if (phase === 'plan') {
          plans++;
          phase = 'implement';
        } else if (phase === 'implement') {
          implementations++;
          phase = 'review';
        } else {
          const lgtm = int(3) > 0;
          reviews.push({ lgtm });
          if (lgtm) completedTasks++;
          phase = lgtm ? 'plan' : 'implement';
        }
        expect(maintenanceState(plans, implementations, reviews)).toEqual({ phase, completedTasks });
      }
    });
  });

  test('reordering settled reviews preserves the outstanding task count', () => {
    samples(8, int => {
      const reviews = Array.from({ length: int(50) }, () => ({ lgtm: int(2) === 1 }));
      const plans = int(40);
      const implementations = reviews.length + int(2);
      const result = maintenanceState(plans, implementations, reviews);
      expect(maintenanceState(plans, implementations, reviews.reverse())).toEqual(result);
    });
  });
});
