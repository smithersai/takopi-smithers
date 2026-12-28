import type { AutoHealAdapter } from './base';
import type { AutoHealContext, AutoHealResult } from '../autoheal';
import { log } from '../logger';

/**
 * OpenCode adapter
 *
 * Uses OpenCode's non-interactive mode: `opencode -p "prompt" -q`
 * The -q flag disables the spinner (important for scripts/automation)
 */
export class OpenCodeAdapter implements AutoHealAdapter {
  name = 'opencode';

  constructor(
    private readonly command: string = process.env.TAKOPI_SMITHERS_OPENCODE_COMMAND ?? 'opencode',
    private readonly timeoutMs: number = 60_000
  ) {}

  async invoke(
    prompt: string,
    workflowScript: string,
    _context: AutoHealContext
  ): Promise<AutoHealResult> {
    await log('Invoking OpenCode for auto-heal...');

    try {
      // Write prompt to temp file for debugging
      const promptFile = '.takopi-smithers/autoheal-prompt-opencode.txt';
      await Bun.write(promptFile, prompt);

      // Invoke OpenCode in non-interactive mode with quiet flag
      // OpenCode's -p flag accepts the prompt, -q disables spinner
      const proc = Bun.spawn(
        [this.command, '-p', prompt, '-q'],
        {
          cwd: process.cwd(),
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env },
        }
      );

      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, this.timeoutMs);

      const exitCode = await proc.exited;
      clearTimeout(timeout);

      const stdout = await new Response(proc.stdout).text();
      const stderr = await new Response(proc.stderr).text();

      await log(`event=autoheal.process_exit engine=${this.name} exit_code=${exitCode} stdout_chars=${stdout.length} stderr_chars=${stderr.length}`);

      if (timedOut) {
        return {
          success: false,
          failureReason: 'timeout',
          error: `OpenCode timed out after ${this.timeoutMs}ms`,
          agentOutput: stdout + '\n' + stderr,
        };
      }

      if (exitCode !== 0) {
        return {
          success: false,
          failureReason: 'nonzero_exit',
          error: `OpenCode failed with exit code ${exitCode}`,
          agentOutput: stdout + '\n' + stderr,
        };
      }

      // Read the patched workflow file
      const patchedWorkflow = await Bun.file(workflowScript).text();

      return {
        success: true,
        patchedWorkflow,
        agentOutput: stdout,
      };
    } catch (err) {
      return {
        success: false,
        failureReason: 'invocation',
        error: `OpenCode invocation failed: ${err}`,
      };
    }
  }
}
