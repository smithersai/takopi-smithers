import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { logs } from './logs';

type Options = Pick<NonNullable<Parameters<typeof logs>[0]>, 'level' | 'lines'>;
const levels = ['info', 'warn', 'error'] as const;
const seeds = [1, 0x5eed, 20260212];
const all = 1000;
const separator = '<<next display>>';
const fragments = [
  'plain', '\ttabbed', 'line\u2028separator', 'next\u0085line', 'nul\0byte', 'in\rplace',
  'e\u0301 is not \u00e9', '\u{1f469}\u200d\u{1f4bb}', '\u202e\u05e9\u05dc\u05d5\u05dd\u202c',
  'literal \\n', '$& $1', '[x](y)*+?', 'error: info or warn', '{"level":"error"}',
];

function randomSource(seed: number): (limit: number) => number {
  let state = seed >>> 0;
  return limit => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

function generate(seed: number, multiline: boolean) {
  const random = randomSource(seed);
  const text = () => Array.from({ length: 1 + random(3) }, () => fragments[random(fragments.length)]!).join(' ');
  const rows: string[] = [];
  const entries = Array.from({ length: 24 }, (_, i) => {
    // Every level occurs, while case, content and continuations vary by seed.
    const level = levels[(i + random(2)) % levels.length]!;
    const marker = random(2) ? level : level.toUpperCase();
    const lines = [`[${marker}] #${i} ${text()}`];
    if (multiline) {
      for (let n = random(3); n > 0; n--) lines.push(`    ${text()} (from #${i})`);
    }
    rows.push(...lines);
    if (random(3) === 0) rows.push(random(2) ? '' : ' \t');
    return { level, lines };
  });
  return { rows, entries };
}

// A child process gives logs() a temporary cwd and a real stdout to print to.
async function display(rows: string[], runs: Options[]): Promise<string[][]> {
  const cwd = mkdtempSync(join(tmpdir(), 'takopi-log-history-'));
  const path = join(cwd, '.takopi-smithers/logs/supervisor.log');
  const content = rows.join('\n') + '\n';
  try {
    await Bun.write(path, content);
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { logs } from ${JSON.stringify(join(import.meta.dir, 'logs.ts'))};
      for (const options of ${JSON.stringify(runs)}) {
        await logs(options);
        console.log(${JSON.stringify(separator)});
      }
    `], { cwd });
    if (!child.success) throw new Error(child.stderr.toString());
    expect(await Bun.file(path).text()).toBe(content);

    const outputs = child.stdout.toString().split(separator + '\n');
    expect(outputs.pop()).toBe('');
    expect(outputs).toHaveLength(runs.length);
    return outputs.map(output => output.split('\n').slice(0, -1));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function withoutColor(line: string): string {
  return ['\x1b[31m', '\x1b[33m', '\x1b[0m'].reduce((text, code) => text.replaceAll(code, ''), line);
}

test.each(seeds)('preserves multiline text and order apart from color (seed %d)', async seed => {
  const { rows, entries } = generate(seed, true);
  const [output] = await display(rows, [{ lines: all }]);
  expect(output!.map(withoutColor)).toEqual(entries.flatMap(entry => entry.lines));
});

test.each(seeds)('every tail is an exact suffix of the full display (seed %d)', async seed => {
  const { rows, entries } = generate(seed, true);
  const count = entries.flatMap(entry => entry.lines).length;
  const sizes = Array.from({ length: count + 1 }, (_, i) => i + 1);
  const [full, ...tails] = await display(rows, [{ lines: all }, ...sizes.map(lines => ({ lines }))]);
  expect(full).toHaveLength(count);
  // Compare raw output so each line must also carry its own color and reset.
  tails.forEach((tail, i) => expect(tail).toEqual(full!.slice(-sizes[i]!)));
});

test.each(seeds)('level filters partition entries without reordering them (seed %d)', async seed => {
  const { rows, entries } = generate(seed, false);
  const runs = levels.flatMap(level => [all, 3, 1].map(lines => ({ level, lines })));
  const outputs = await display(rows, runs);
  runs.forEach(({ level, lines }, i) => {
    const matching = entries.filter(entry => entry.level === level).flatMap(entry => entry.lines);
    expect(matching.length).toBeGreaterThan(0);
    expect(outputs[i]!.map(withoutColor)).toEqual(matching.slice(-lines));
  });
});
