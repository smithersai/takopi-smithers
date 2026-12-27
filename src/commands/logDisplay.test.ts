import { describe, expect, spyOn, test } from 'bun:test';
import { enterTestDirectory } from '../../tests/temp-directory';
import { logs } from './logs';

const now = Date.parse('2026-02-01T00:00:00.000Z');
const atAge = (ms: number) => '[' + new Date(now - ms).toISOString() + '] [info] age=' + ms;
type Options = Pick<NonNullable<Parameters<typeof logs>[0]>, 'level' | 'lines' | 'since'>;

async function display(rows: string[], options: Options = {}) {
  const cleanup = enterTestDirectory();
  const output: string[] = [];
  const print = spyOn(console, 'log').mockImplementation((text: string) => { output.push(text); });
  const clock = spyOn(Date, 'now').mockReturnValue(now);
  try {
    await Bun.write('.takopi-smithers/logs/supervisor.log', rows.join('\n'));
    await logs(options);
    return output;
  } finally {
    clock.mockRestore();
    print.mockRestore();
    cleanup();
  }
}

describe('offline log rendering', () => {
  test('prints no placeholder for an empty log', async () => {
    expect(await display([])).toEqual([]);
  });

  test('skips whitespace-only lines before counting the tail', async () => {
    expect(await display(['first', '', 'second', '\t', ' ', 'last', ''], { lines: 2 })).toEqual(['second', 'last']);
  });

  test('preserves indentation in multiline diagnostics', async () => {
    expect(await display(['failed', '    at step 2'])).toEqual(['failed', '    at step 2']);
  });

  test('limits an unspecified tail to the latest fifty entries', async () => {
    const rows = Array.from({ length: 57 }, (_, i) => 'row ' + i);
    expect(await display(rows)).toEqual(rows.slice(7));
  });

  test('prints a short file only once even with an oversized tail', async () => {
    expect(await display(['one', 'two'], { lines: 1000 })).toEqual(['one', 'two']);
  });

  test('does not lose a final line without a terminating newline', async () => {
    expect(await display(['line', '最後 🌙'], { lines: 1 })).toEqual(['最後 🌙']);
  });

  test('retains repeated events in arrival order', async () => {
    expect(await display(['same', 'other', 'same'])).toEqual(['same', 'other', 'same']);
  });

  test('wraps warning output in yellow and resets before the next line', async () => {
    expect(await display(['[warn] slow', '[info] ready'])).toEqual(['\x1b[33m[warn] slow\x1b[0m', '[info] ready']);
  });

  test('uses red for errors even if a warning marker appears first', async () => {
    expect(await display(['[warn] now [error]'])).toEqual(['\x1b[31m[warn] now [error]\x1b[0m']);
  });

  test('matches uppercase log levels produced by the file logger', async () => {
    const rows = await display(['[INFO] ok', '[WARN] slow', '[ERROR] failed'], { level: 'warn' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('[WARN] slow');
  });

  test('requires a complete bracketed level marker', async () => {
    expect(await display(['info text', '[information] x', '[info] yes'], { level: 'info' })).toEqual(['[info] yes']);
  });

  test('takes the requested tail from matching records only', async () => {
    const rows = ['[info] a', '[info] b', '[warn] c', '[info] d', '[error] e'];
    expect(await display(rows, { level: 'info', lines: 2 })).toEqual(['[info] b', '[info] d']);
  });

  test('emits nothing when every entry is filtered out', async () => {
    expect(await display(['[info] hello'], { level: 'error' })).toEqual([]);
  });
});

describe('log age filtering', () => {
  test('includes the exact second boundary with millisecond precision', async () => {
    expect(await display([atAge(5001), atAge(5000)], { since: '5s' })).toEqual([atAge(5000)]);
  });

  test('converts multi-digit minute windows before filtering', async () => {
    expect(await display([atAge(660000), atAge(599999)], { since: '10m' })).toEqual([atAge(599999)]);
  });

  test('recognizes whole-second timestamps across midnight', async () => {
    const rows = ['[2026-01-31T22:59:59Z] old', '[2026-01-31T23:00:00Z] current'];
    expect(await display(rows, { since: '1h' })).toEqual(rows.slice(1));
  });

  test('uses elapsed days rather than calendar dates', async () => {
    expect(await display([atAge(86400001), atAge(86400000)], { since: '1d' })).toEqual([atAge(86400000)]);
  });

  test('retains untimestamped continuation lines', async () => {
    expect(await display([atAge(9000), '   details', atAge(500)], { since: '1s' })).toEqual(['   details', atAge(500)]);
  });

  test('keeps recent entries even when the file order is not chronological', async () => {
    expect(await display([atAge(0), atAge(3000), atAge(100)], { since: '2s' })).toEqual([atAge(0), atAge(100)]);
  });

  test('combines time, severity and tail constraints before rendering', async () => {
    const rows = [atAge(100), atAge(200), atAge(4000), '[WARN] recent'];
    expect(await display(rows, { since: '1s', level: 'info', lines: 1 })).toEqual([atAge(200)]);
  });

  test('reports the allowed units for an incomplete time window', async () => {
    await expect(display(['record'], { since: '10' })).rejects.toThrow('5s, 10m, 2h, 1d');
  });

  test('rejects fractional windows instead of truncating them', async () => {
    await expect(display(['record'], { since: '1.5h' })).rejects.toThrow('Invalid --since format');
  });
});
