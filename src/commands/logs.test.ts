import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { logs as logsCommand } from './logs';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { enterTestDirectory } from '../../tests/temp-directory';

describe('logs command', () => {
  const testLogDir = '.takopi-smithers/logs';
  const testLogPath = `${testLogDir}/supervisor.log`;

  // Exercise the real per-test hooks inside a disposable stand-in checkout.
  let restore: () => void;
  let checkout: string;
  beforeAll(() => {
    restore = enterTestDirectory();
    checkout = process.cwd();
    mkdirSync(testLogDir, { recursive: true });
    writeFileSync('.takopi-smithers/sentinel', 'keep');
    writeFileSync(testLogPath, 'existing log');
  });
  afterAll(() => restore());

  let cleanup: () => void;
  beforeEach(() => {
    cleanup = enterTestDirectory();
    mkdirSync(testLogDir, { recursive: true });
  });
  afterEach(() => {
    cleanup();
    expect(process.cwd()).toBe(checkout);
    expect(readFileSync('.takopi-smithers/sentinel', 'utf8')).toBe('keep');
    expect(readFileSync(testLogPath, 'utf8')).toBe('existing log');
  });

  test('should error if log file does not exist', async () => {
    const originalExit = process.exit;
    process.exit = (code) => { throw new Error(`exit ${code}`); };
    try {
      await expect(logsCommand()).rejects.toThrow('exit 1');
    } finally {
      process.exit = originalExit;
    }
  });

  test('should print last N lines by default', async () => {
    const logContent = Array.from({ length: 100 }, (_, i) =>
      `[2026-02-12T00:00:${i.toString().padStart(2, '0')}Z] [info] Log line ${i}`
    ).join('\n');

    writeFileSync(testLogPath, logContent);

    // Capture console output
    const capturedLogs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: string) => capturedLogs.push(msg);

    try {
      await logsCommand({ lines: 10 });
    } finally {
      console.log = originalLog;
    }

    expect(capturedLogs.length).toBe(10);
    expect(capturedLogs[0]).toContain('Log line 90');
    expect(capturedLogs[9]).toContain('Log line 99');
  });

  test('should filter by log level', async () => {
    const logContent = [
      '[2026-02-12T00:00:00Z] [info] Info message',
      '[2026-02-12T00:00:01Z] [warn] Warning message',
      '[2026-02-12T00:00:02Z] [error] Error message',
      '[2026-02-12T00:00:03Z] [info] Another info',
    ].join('\n');

    writeFileSync(testLogPath, logContent);

    const capturedLogs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: string) => capturedLogs.push(msg);

    try {
      await logsCommand({ level: 'error' });
    } finally {
      console.log = originalLog;
    }

    expect(capturedLogs.length).toBe(1);
    expect(capturedLogs[0]).toContain('Error message');
  });
});
