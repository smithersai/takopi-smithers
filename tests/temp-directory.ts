import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Commands use paths relative to the checkout. Only delete directories we created.
export function enterTestDirectory(): () => void {
  const previous = process.cwd();
  const directory = mkdtempSync(join(tmpdir(), 'takopi-smithers-'));
  try {
    process.chdir(directory);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return () => {
    process.chdir(previous);
    rmSync(directory, { recursive: true, force: true });
  };
}
