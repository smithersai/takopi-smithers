import { describe, expect, test } from 'bun:test';
import { getWorktreeDbPath, getWorktreeLogsPath, getWorktreeWorkflowPath, parseWorktreeListOutput } from './worktree';

const parse = (...lines: string[]) => parseWorktreeListOutput(lines.join('\n'));
const main = ['worktree /project', 'HEAD abc1234', 'branch refs/heads/trunk'];
const topic = ['worktree /feature', 'HEAD def2345', 'branch refs/heads/feature/docs'];

describe('worktree record boundaries', () => {
  test('ignores empty and whitespace-only input', () => {
    expect(parse('', '  ', '\t')).toEqual([]);
  });

  test('does not emit orphan metadata without a worktree path', () => {
    expect(parse('HEAD a0', 'branch refs/heads/main')).toEqual([]);
  });

  test('discards a truncated final entry without a branch or detached marker', () => {
    expect(parse(...main, 'worktree /partial', 'HEAD deadbeef')).toEqual(parse(...main));
  });

  test('does not reuse a previous HEAD for a later record missing its own', () => {
    expect(parse(...main, 'worktree /partial', 'branch refs/heads/new')).toEqual(parse(...main));
  });

  test('assigns main to the first complete record after an incomplete one', () => {
    expect(parse('worktree /pending', 'HEAD bbb', ...topic)).toEqual(parse(...topic));
  });

  test('skips a bare repository without losing its attached checkout', () => {
    expect(parse('worktree /bare', 'bare', '', ...topic)).toEqual(parse(...topic));
  });

  test('keeps both complete neighbors around a bare record', () => {
    expect(parse(...main, 'worktree /bare', 'bare', ...topic)).toEqual(parse(...main, ...topic));
  });

  test('does not require blank separators or a trailing newline', () => {
    expect(parse(...main, ...topic)).toEqual(parse(...main, '', ...topic, ''));
  });

  test('keeps a checkout whose lock reason contains spaces', () => {
    expect(parse(...main, 'locked work in progress')).toEqual(parse(...main));
  });

  test('ignores metadata it does not recognize inside a record', () => {
    expect(parse('worktree /project', 'attribute extra', 'HEAD abc1234', 'branch refs/heads/trunk'))
      .toEqual(parse(...main));
  });

  test('preserves path spaces without tokenizing the checkout name', () => {
    expect(parse('worktree /repo with spaces', 'HEAD a', 'branch refs/heads/trunk')[0]?.path)
      .toBe('/repo with spaces');
  });

  test('preserves nested branch names while stripping only the local ref prefix', () => {
    expect(parse('worktree /repo', 'HEAD a', 'branch refs/heads/topic/refs/heads/part')[0]?.branch)
      .toBe('topic/refs/heads/part');
  });

  test('uses the first listed checkout as main even when a later branch is named main', () => {
    const rows = parse(...main, 'worktree /other', 'HEAD def', 'branch refs/heads/main');
    expect(rows.map(({ branch, isMain }) => [branch, isMain])).toEqual([['trunk', true], ['main', false]]);
  });

  test('retains the full detached commit while abbreviating the display branch', () => {
    const commitHash = '1234567890abcdef';
    expect(parse('worktree /repo', 'HEAD ' + commitHash, 'detached')[0]).toEqual({
      path: '/repo', branch: 'detached@1234567', commitHash, isMain: true,
    });
  });

  test('does not leak detached status to the next named checkout', () => {
    const rows = parse('worktree /detached', 'HEAD abc', 'detached', ...topic);
    expect(rows.map(row => row.branch)).toEqual(['detached@abc', 'feature/docs']);
  });

  test('retains separate checkouts at the same commit', () => {
    const rows = parse(...main, 'worktree /second', 'HEAD abc1234', 'branch refs/heads/develop');
    expect(rows.map(row => row.path)).toEqual(['/project', '/second']);
  });
});

describe('worktree display paths', () => {
  test('places a linked workflow beside its state database', () => {
    const linked = parse(...main, ...topic)[1]!;
    expect(getWorktreeWorkflowPath(linked)).toBe('.smithers/worktrees/feature_docs/workflow.tsx');
    expect(getWorktreeDbPath(linked)).toBe('.smithers/worktrees/feature_docs/workflow.db');
  });

  test('uses the detached display name for linked logs', () => {
    const linked = parse(...main, 'worktree /review', 'HEAD 0123456789', 'detached')[1]!;
    expect(getWorktreeLogsPath(linked)).toBe('.takopi-smithers/worktrees/detached_0123456/logs');
  });
});
