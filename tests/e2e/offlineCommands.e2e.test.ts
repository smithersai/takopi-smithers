import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../../package.json';

const cli = join(import.meta.dir, '../../src/cli.ts');

async function invoke(args: string[], rows?: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'takopi-command-'));
  try {
    if (rows) await Bun.write(join(root, '.takopi-smithers/logs/supervisor.log'), rows.join('\n'));
    const child = Bun.spawn([process.execPath, cli, ...args], {
      cwd: root,
      env: { HOME: root, NO_COLOR: '1' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('offline CLI dispatch', () => {
  test('shows usage without a project or arguments', async () => {
    const result = await invoke([]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('USAGE:');
    expect(result.stderr).toBe('');
  });

  test('uses identical output for the two help spellings', async () => {
    const full = await invoke(['--help']);
    expect(full.stdout).toContain('COMMANDS:');
    expect(await invoke(['-h'])).toEqual(full);
  });

  test('writes a single release line with a successful exit', async () => {
    expect(await invoke(['--version'])).toEqual({
      code: 0, stdout: manifest.name + ' v' + manifest.version + '\n', stderr: '',
    });
  });

  test('gives version priority over help', async () => {
    expect(await invoke(['--help', '-v'])).toEqual(await invoke(['--version']));
  });

  test('honors help before attempting to open a log file', async () => {
    expect(await invoke(['logs', '-h'])).toEqual(await invoke(['--help']));
  });

  test('returns a usage hint on stderr for an unknown command', async () => {
    const result = await invoke(['not-a-command']);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Unknown command: not-a-command');
    expect(result.stderr).toContain(manifest.name + ' --help');
  });

  test('reports conflicting scopes before dispatching a log reader', async () => {
    const result = await invoke(['logs', '--worktree', 'x', '--all-worktrees']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Cannot use both --worktree and --all-worktrees');
    expect(result.stdout).toBe('');
  });

  test('distinguishes a missing log file from a successful empty read', async () => {
    const missing = await invoke(['logs']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('Log file not found');
    expect(await invoke(['logs'], [])).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  test('uses short line-count syntax and sends only the tail to stdout', async () => {
    expect(await invoke(['logs', '-n', '2'], ['one', 'two', '三'])).toEqual({
      code: 0, stdout: 'two\n三\n', stderr: '',
    });
  });

  test('prefers the long line count when both spellings are present', async () => {
    const result = await invoke(['logs', '--lines', '1', '-n', '2'], ['first', 'last']);
    expect(result.stdout).toBe('last\n');
    expect(result.code).toBe(0);
  });

  test('applies level selection before the line count across the CLI boundary', async () => {
    const rows = ['[info] old', '[info] current', '[warn] other'];
    expect(await invoke(['logs', '--lines', '1', '--level', 'info'], rows)).toEqual({
      code: 0, stdout: '[info] current\n', stderr: '',
    });
  });

  test('returns success with no matching records', async () => {
    expect(await invoke(['logs', '--level', 'error'], ['[info] all clear'])).toEqual({
      code: 0, stdout: '', stderr: '',
    });
  });
});
