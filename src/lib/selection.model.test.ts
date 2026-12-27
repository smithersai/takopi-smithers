import { expect, test } from 'bun:test';
import { parseArgs } from './args';
import { parseWorktreeListOutput, type Worktree } from './worktree';

// Enumerate the entire bounded language, including the empty trace and every prefix.
function* traces<T>(alphabet: readonly T[], depth: number): Generator<T[]> {
  yield [];
  if (depth === 0) return;
  for (const suffix of traces(alphabet, depth - 1)) {
    for (const item of alphabet) yield [item, ...suffix];
  }
}

const selectors = [
  ['--worktree', 'main'],
  ['--worktree', 'topic/ui'],
  ['--all-worktrees'],
  ['--json'],
  ['--follow'],
  ['-n', '24'],
] as const;

test('selector combinations accept exactly the nonconflicting CLI traces through depth four', () => {
  let visited = 0;
  for (const actions of traces(selectors, 4)) {
    const flags = actions.map(([flag]) => flag);
    const conflict = flags.includes('--worktree') && flags.includes('--all-worktrees');
    const invoke = () => parseArgs(['logs', ...actions.flat()]);
    if (conflict) {
      expect(invoke).toThrow('Cannot use both --worktree and --all-worktrees flags together');
    } else {
      const result = invoke();
      expect(result.command).toBe('logs');
      expect(result.positionals).toEqual([]);
      const selected = actions.findLast(([flag]) => flag === '--worktree');
      expect(result.flags.worktree).toBe(selected?.[1]);
      expect(result.flags['all-worktrees']).toBe(flags.includes('--all-worktrees') ? true : undefined);
    }
    visited++;
  }
  expect(visited).toBe(1555);
});

const kinds = ['branch', 'detached', 'bare', 'missingHead', 'missingBranch', 'empty'] as const;
type Kind = typeof kinds[number];

// The oracle operates on abstract records. Only the serialization below knows Git's line format.
function record(kind: Kind, index: number) {
  const path = '/project ' + index;
  const hash = String(index + 1).repeat(40);
  const branch = 'topic/' + index;
  const lines = ['worktree ' + path];
  if (kind === 'bare') lines.push('bare');
  if (kind === 'branch' || kind === 'detached' || kind === 'missingBranch') lines.push('HEAD ' + hash);
  if (kind === 'branch' || kind === 'missingHead') lines.push('branch refs/heads/' + branch);
  if (kind === 'detached') lines.push('detached');
  return lines.join('\n');
}

function model(actions: Kind[]): Worktree[] {
  const complete: Worktree[] = [];
  actions.forEach((kind, index) => {
    if (kind !== 'branch' && kind !== 'detached') return;
    const hash = String(index + 1).repeat(40);
    complete.push({
      path: '/project ' + index,
      branch: kind === 'branch' ? 'topic/' + index : 'detached@' + hash.slice(0, 7),
      commitHash: hash,
      isMain: complete.length === 0,
    });
  });
  return complete;
}

test('complete records retain their own fields and elect the first surviving worktree through depth four', () => {
  let visited = 0;
  for (const actions of traces(kinds, 4)) {
    const text = actions.map(record).join('\n\n');
    expect(parseWorktreeListOutput(text)).toEqual(model(actions));
    visited++;
  }
  expect(visited).toBe(1555);
});

test('lock annotations preserve every selection in streams of up to three records', () => {
  for (const actions of traces(kinds, 3)) {
    const text = actions.map(record).join('\n');
    const annotated = actions.map((kind, i) => record(kind, i) + '\nlocked maintenance\n').join('\n');
    expect(parseWorktreeListOutput(annotated)).toEqual(parseWorktreeListOutput(text));
  }
});
