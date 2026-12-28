import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('log appends complete UTF-8 records across shorter and concurrent writes', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'takopi-logger-'));
  const first = '🍎'.repeat(128);
  const batch = Array.from({ length: 16 }, (_, i) => `event ${i} ✓`);
  try {
    // The logger uses relative paths. Give only the child a temporary working directory.
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { log } from ${JSON.stringify(join(import.meta.dir, 'logger.ts'))};
      await log(${JSON.stringify(first)});
      await log('ok', 'warn');
      await Promise.all(${JSON.stringify(batch)}.map(message => log(message, 'error')));
    `], { cwd });
    if (!child.success) throw new Error(child.stderr.toString());

    const text = await Bun.file(join(cwd, '.takopi-smithers/logs/supervisor.log')).text();
    const lines = text.replace(/^\[\d{4}-\d\d-\d\dT[\d:.]+Z\] /gm, '').split('\n');
    expect(lines.pop()).toBe('');
    expect(lines.slice(0, 2)).toEqual([`[INFO] ${first}`, '[WARN] ok']);
    expect(lines.slice(2).sort()).toEqual(batch.map(message => `[ERROR] ${message}`).sort());
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a disk failure warns once, preserves console events and retries after recovery', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'takopi-logger-'));
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { log } from ${JSON.stringify(join(import.meta.dir, 'logger.ts'))};
      import { writeFileSync, unlinkSync, rmSync, mkdirSync } from 'node:fs';
      const dir = '.takopi-smithers/logs';
      writeFileSync('.takopi-smithers', 'block mkdir');
      await log('first');
      await log('second', 'error');
      unlinkSync('.takopi-smithers');
      await log('recovered');
      const file = dir + '/supervisor.log';
      if (!(await Bun.file(file).text()).includes('recovered')) throw Error('write never recovered');
      rmSync(file);
      mkdirSync(file);
      await log('third', 'warn');
      console.log = console.error = () => { throw Error('broken console'); };
      await log('both sinks unavailable');
      rmSync(file, { recursive: true });
      await log('console alone unavailable', 'error');
      if (!(await Bun.file(file).text()).includes('console alone unavailable')) throw Error('disk lost');
    `], { cwd });
    if (!child.success) throw new Error(child.stderr.toString());
    const stderr = child.stderr.toString();
    expect(stderr.match(/event=log.write_failed/g)).toHaveLength(2);
    expect(stderr).toContain('[ERROR] second');
    expect(stderr).not.toContain(cwd);
    expect(child.stdout.toString()).toContain('[INFO] first');
    expect(child.stdout.toString()).toContain('[WARN] third');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
