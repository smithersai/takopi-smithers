// Offline Bun benchmarks. Run with bun scripts/display.bench.ts [--quick].
import { parseArgs } from '../src/lib/args';
import { formatHeartbeatAge } from '../src/lib/db';
import { parseWorktreeListOutput } from '../src/lib/worktree';
import { maintenanceState } from '../workflow-phase';

const quick = Bun.argv.includes('--quick');
const samples = quick ? 5 : 25;

function measure<T>(name: string, batch: number, operation: () => T, correct: (value: T) => boolean) {
  const times: number[] = [];
  const results = new Array<T>(batch);
  for (let round = -3; round < samples; round++) {
    const start = Bun.nanoseconds();
    for (let i = 0; i < batch; i++) results[i] = operation();
    const elapsed = Bun.nanoseconds() - start;
    for (const result of results) {
      if (!correct(result)) throw new Error(name + ' returned an unexpected result');
    }
    if (round >= 0) times.push(elapsed / batch);
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number) => Math.round(times[Math.ceil(p * samples) - 1]!);
  return { name, samples, medianNs: percentile(0.5), p95Ns: percentile(0.95) };
}

const args = ['logs', '--level', 'warn', '-n', '100', '--worktree', 'topic/ui', '-f'];
const worktrees = Array.from({ length: 128 }, (_, i) =>
  'worktree /project ' + i + '\nHEAD abcdef0' + i + '\nbranch refs/heads/topic/' + i + '\n'
).join('\n');
const reviews = Array.from({ length: 1200 }, (_, i) => ({ lgtm: i % 3 !== 0 }));
const ages = [0.9, 59.9, 60, 121, 3600, 86400, 259200];

const results = [
  measure('parse scoped log options', 128, () => parseArgs(args), result =>
    result.command === 'logs' && result.flags.level === 'warn' && result.flags.n === '100'
    && result.flags.worktree === 'topic/ui' && result.flags.f === true && result.positionals.length === 0),
  measure('read 128 worktree records', 8, () => parseWorktreeListOutput(worktrees), rows =>
    rows.length === 128 && rows[0]?.isMain === true && rows[127]?.branch === 'topic/127'),
  measure('replay 1200 review outcomes', 32, () => maintenanceState(801, 1201, reviews), result =>
    result.completedTasks === 800 && result.phase === 'review'),
  measure('format a mixed heartbeat table', 128, () => ages.map(formatHeartbeatAge), cells =>
    cells.join('|') === '0 seconds ago|59 seconds ago|1 minute ago|2 minutes ago|1 hour ago|1 day ago|3 days ago'),
];
console.table(results);
