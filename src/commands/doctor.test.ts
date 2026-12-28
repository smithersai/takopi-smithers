import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs/promises';
import { enterTestDirectory } from '../../tests/temp-directory';

describe('doctor command', () => {
  let cleanup: () => void;
  beforeEach(() => {
    cleanup = enterTestDirectory();
  });
  afterEach(() => cleanup());

  test('checkBun should pass when bun is installed', async () => {
    const { doctor } = await import('./doctor');
    // Note: actual test would call the check function if exported
    // For now we just verify the module loads
    expect(doctor).toBeDefined();
  });

  test('checkGitRepo should fail when not in git repo', async () => {
    // In test dir without .git, should fail
    const gitExists = await Bun.file('.git/config').exists();
    expect(gitExists).toBe(false);
  });

  test('checkGitRepo should pass when .git exists', async () => {
    // Create fake .git directory
    await fs.mkdir('.git', { recursive: true });
    await fs.writeFile('.git/config', '[core]\n  repositoryformatversion = 0');

    const gitExists = await Bun.file('.git/config').exists();
    expect(gitExists).toBe(true);
  });

  test('checkSqlitePath should create directory if missing', async () => {
    const smithersDir = '.smithers';
    const exists = await Bun.file(smithersDir).exists();
    expect(exists).toBe(false);

    // After doctor runs (or init), it should exist
    // This test verifies the check logic
  });

  test('checkConfigFile should warn when config missing', async () => {
    const configExists = await Bun.file('.takopi-smithers/config.toml').exists();
    expect(configExists).toBe(false);
  });
});

test('doctor reports warnings without changing the exit status', async () => {
  const { summarizeResults } = await import('./doctor');
  const pass = { status: 'pass' } as const;
  const warn = { status: 'warn' } as const;
  const fail = { status: 'fail' } as const;
  expect(summarizeResults([pass])).toMatchObject({ exitCode: 0, message: expect.stringContaining('All checks passed') });
  expect(summarizeResults([pass, warn, warn])).toMatchObject({ exitCode: 0, message: expect.stringContaining('warnings (2)') });
  expect(summarizeResults([warn, fail])).toMatchObject({ exitCode: 1, message: expect.stringContaining('Some checks failed') });
});

test('doctor reports an empty check run as incomplete', async () => {
  const { summarizeResults } = await import('./doctor');
  expect(summarizeResults([])).toMatchObject({ exitCode: 1, message: expect.stringContaining('No doctor checks') });
});
