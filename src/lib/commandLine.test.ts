import { describe, expect, test } from 'bun:test';
import { parseArgs } from './args';

describe('command-line token ownership', () => {
  test('keeps a leading option value separate from the command', () => {
    expect(parseArgs(['--worktree', 'feature/ui', 'status'])).toEqual({
      command: 'status', flags: { worktree: 'feature/ui' }, positionals: [],
    });
  });

  test('returns no command when all bare words belong to flags', () => {
    expect(parseArgs(['-n', '10', '--level', 'warn']).command).toBeNull();
  });

  test('does not consume a following long option as a short flag value', () => {
    expect(parseArgs(['logs', '-f', '--level', 'error']).flags).toEqual({ f: true, level: 'error' });
  });

  test('does not consume a following short option as a long flag value', () => {
    expect(parseArgs(['logs', '--follow', '-n', '2']).flags).toEqual({ follow: true, n: '2' });
  });

  test('retains a missing final value as a switch', () => {
    expect(parseArgs(['logs', '--lines']).flags.lines).toBe(true);
  });

  test('preserves zero as text for the command to interpret', () => {
    expect(parseArgs(['logs', '-n', '0']).flags.n).toBe('0');
  });

  test('uses the last assigned option value', () => {
    expect(parseArgs(['logs', '--level', 'info', '--level', 'warn']).flags).toEqual({ level: 'warn' });
  });

  test('keeps short and long spellings separate for command-level precedence', () => {
    expect(parseArgs(['logs', '-n', '12', '--lines', '3']).flags).toEqual({ n: '12', lines: '3' });
  });

  test('preserves positional order across interleaved options', () => {
    expect(parseArgs(['logs', 'first', '--level', 'warn', 'second', '-n', '2', 'third']).positionals)
      .toEqual(['first', 'second', 'third']);
  });

  test('recognizes commands after empty shell arguments', () => {
    expect(parseArgs(['', '', 'logs', '', 'tail']).positionals).toEqual(['tail']);
  });

  test('treats an empty argument as a boundary after a flag', () => {
    expect(parseArgs(['logs', '--follow', '', 'topic'])).toEqual({
      command: 'logs', flags: { follow: true }, positionals: ['topic'],
    });
  });

  test('preserves a branch name containing slashes, hyphens and Unicode', () => {
    const name = 'topic/説明-v2';
    expect(parseArgs(['status', '--worktree', name, '--json']).flags).toEqual({ worktree: name, json: true });
  });

  test('does not split a shell-quoted positional a second time', () => {
    expect(parseArgs(['logs', 'one two', 'three']).positionals).toEqual(['one two', 'three']);
  });

  test('leaves a single dash as a positional token', () => {
    expect(parseArgs(['logs', '-']).positionals).toEqual(['-']);
  });

  test('keeps an unknown command intact for the CLI diagnostic', () => {
    expect(parseArgs(['list-jobs', '--json']).command).toBe('list-jobs');
  });

  test('rejects the conflicting scope flags even when all-worktrees is first', () => {
    expect(() => parseArgs(['status', '--all-worktrees', '--json', '--worktree', 'feature']))
      .toThrow('Cannot use both --worktree and --all-worktrees flags together');
  });

  test('applies scope validation before returning global switches', () => {
    expect(() => parseArgs(['--help', '--worktree', 'topic', '--all-worktrees'])).toThrow(/--worktree/);
  });

  test('does not share flag or positional accumulators across parses', () => {
    const argv = ['logs', 'entry', '--level', 'info'];
    const first = parseArgs(argv);
    first.flags.level = 'warn';
    first.positionals.length = 0;
    expect(parseArgs(argv)).toEqual({ command: 'logs', flags: { level: 'info' }, positionals: ['entry'] });
  });
});
