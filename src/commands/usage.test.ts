import { describe, expect, spyOn, test } from 'bun:test';
import manifest from '../../package.json';
import { parseArgs } from '../lib/args';
import { getVersion } from '../version';
import { showHelp } from './help';
import { showVersion } from './version';

function output(render: () => void) {
  const lines: string[] = [];
  const print = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
  try {
    render();
    return lines.join('\n');
  } finally {
    print.mockRestore();
  }
}

function section(heading: string) {
  const help = output(showHelp);
  const body = help.split(heading + ':\n')[1];
  if (!body) throw new Error('Missing help section: ' + heading);
  return body.split('\n\n')[0] ?? '';
}

describe('command discovery in help text', () => {
  test('uses the installed executable name in the usage synopsis', () => {
    expect(section('USAGE').trim()).toBe(Object.keys(manifest.bin)[0] + ' [command] [options]');
  });

  test('distinguishes the single-worktree log reader from the status table', () => {
    const commands = section('COMMANDS').split('\n');
    expect(commands.find(line => line.trimStart().startsWith('logs '))).toContain('--worktree <name>');
    expect(commands.find(line => line.trimStart().startsWith('logs '))).not.toContain('--all-worktrees');
    expect(commands.find(line => line.trimStart().startsWith('status '))).toContain('--all-worktrees');
  });

  test('lists diagnostic commands separately from scoped workflow commands', () => {
    expect(section('COMMANDS')).toMatch(/^\s+doctor\s+Run diagnostics$/m);
  });

  test('gives both spellings of the global shortcuts', () => {
    expect(section('OPTIONS')).toMatch(/--help, -h\s+Show this help/);
    expect(section('OPTIONS')).toMatch(/--version, -v\s+Show version/);
  });

  test('distinguishes following logs from setting a numeric line count', () => {
    expect(section('OPTIONS')).toMatch(/--follow, -f\s+Follow logs/);
    expect(section('OPTIONS')).toContain('--lines, -n <num>');
  });

  test('documents the complete set of log severity choices', () => {
    expect(section('OPTIONS')).toMatch(/--level <level>.*info\|warn\|error/);
  });

  test('makes the scope of JSON output explicit', () => {
    expect(section('OPTIONS')).toMatch(/--json\s+.*\(status only\)/);
  });

  test('provides a log example whose branch and follow options parse together', () => {
    const line = output(showHelp).split('\n').find(row => row.trimStart().startsWith(manifest.name + ' logs '));
    if (!line) throw new Error('Missing logs example');
    expect(parseArgs(line.trim().split(/\s+/).slice(1))).toEqual({
      command: 'logs', flags: { worktree: 'feature-branch', follow: true }, positionals: [],
    });
  });

  test('points to the worktree guide from the scope instructions', () => {
    expect(section('WORKTREE SUPPORT')).toContain('docs/worktrees.md');
  });

  test('keeps the CLI release label synchronized with the asynchronous version reader', async () => {
    expect(output(showVersion)).toBe(manifest.name + ' v' + await getVersion());
  });
});
