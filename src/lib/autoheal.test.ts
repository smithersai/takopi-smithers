import { test, expect, describe } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildRepairPrompt,
  type AutoHealContext,
} from './autoheal';
import { getAdapter } from './adapters';

describe('autoheal', () => {
  test('buildRepairPrompt includes all context', () => {
    const context: AutoHealContext = {
      exitCode: 1,
      signalCode: null,
      workflowScript: '.smithers/workflow.tsx',
      workflowContent: 'export default <Workflow>...</Workflow>',
      dbPath: '.smithers/workflow.db',
      dbState: {
        status: 'error',
        summary: 'Task failed',
        last_error: 'ReferenceError: foo is not defined',
        heartbeat: '2026-01-01T00:00:00Z',
      },
      recentLogs: '[2026-01-01T00:00:00Z] [error] Process crashed',
      restartAttempts: 2,
    };

    const prompt = buildRepairPrompt(context);

    // Check that prompt includes key context
    expect(prompt).toContain('Exit code: 1');
    expect(prompt).toContain('Restart attempts: 2');
    expect(prompt).toContain('Status: error');
    expect(prompt).toContain('Last error: ReferenceError: foo is not defined');
    expect(prompt).toContain('Process crashed');
    expect(prompt).toContain('export default <Workflow>');
    expect(prompt).toContain('.smithers/workflow.tsx');
  });

  test('buildRepairPrompt handles missing context gracefully', () => {
    const context: AutoHealContext = {
      exitCode: null,
      signalCode: 9,
      workflowScript: '.smithers/workflow.tsx',
      workflowContent: '',
      dbPath: '.smithers/workflow.db',
      dbState: {
        status: null,
        summary: null,
        last_error: null,
        heartbeat: null,
      },
      recentLogs: '',
      restartAttempts: 0,
    };

    const prompt = buildRepairPrompt(context);

    expect(prompt).toContain('Exit code: null');
    expect(prompt).toContain('Signal: 9');
    expect(prompt).toContain('Status: unknown');
    expect(prompt).toContain('N/A');
  });
});

describe('adapter selection', () => {
  test('getAdapter returns ClaudeCodeAdapter for "claude"', () => {
    const adapter = getAdapter('claude');
    expect(adapter).not.toBeNull();
    expect(adapter?.name).toBe('claude');
  });

  test('getAdapter returns CodexAdapter for "codex"', () => {
    const adapter = getAdapter('codex');
    expect(adapter).not.toBeNull();
    expect(adapter?.name).toBe('codex');
  });

  test('getAdapter returns null for unknown engine', () => {
    const adapter = getAdapter('unknown');
    expect(adapter).toBeNull();
  });
});

test('auto-heal reports outcomes without logging agent output', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'takopi-autoheal-'));
  try {
    // Keep the process stub and synthetic workflow outside the test runner's cwd.
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { attemptAutoHeal } from ${JSON.stringify(join(import.meta.dir, 'autoheal.ts'))};
      const stub = () => ({
        exited: Promise.resolve(23),
        stdout: 'private stdout\\n' + JSON.stringify({
          type: 'turn.failed', turn: { error: { message: 'private turn message' } },
        }),
        stderr: 'private stderr',
      });
      Bun.spawn = stub;
      if (Bun.spawn !== stub) throw Error('spawn was not stubbed');
      await Bun.write('test.tsx', 'private workflow');
      const run = engine => attemptAutoHeal({
        workflow: { script: 'test.tsx', db: 'missing.db' },
        health: { heartbeat_key: 'pulse' }, autoheal: { engine },
      }, 1, null, 0);
      if (await run('private-unknown')) throw Error('unexpected engine');
      for (const engine of ['codex', 'pi', 'claude', 'opencode']) {
        if (await run(engine)) throw Error('unexpected auto-heal success');
      }
      Bun.spawn = () => ({ ...stub(), exited: Promise.resolve(0) });
      if (!await run('pi')) throw Error('unexpected auto-heal failure');
      Bun.spawn = () => { throw Error('private exception'); };
      if (await run('pi')) throw Error('unexpected auto-heal success');
    `], { cwd, env: { PATH: '', HOME: cwd } });
    if (!child.success) throw new Error(child.stderr.toString());
    const disk = await Bun.file(join(cwd, '.takopi-smithers/logs/supervisor.log')).text();
    expect([disk, child.stdout, child.stderr].join('\n')).not.toContain('private');
    expect(disk).toContain('outcome=skipped reason=unknown_engine');
    expect(disk).toContain('engine=codex reason=turn_failed');
    for (const engine of ['pi', 'claude', 'opencode']) {
      expect(disk).toContain(`engine=${engine} reason=nonzero_exit`);
    }
    expect(disk).toMatch(/outcome=succeeded engine=pi elapsed_ms=\d+/);
    expect(disk).toContain('engine=pi reason=invocation');
    expect(disk).toContain('exit_code=23');
    expect(disk).toContain('invalid_lines=1');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
