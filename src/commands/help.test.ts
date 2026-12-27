import { expect, test } from 'bun:test';
import { showHelp } from './help';

test('help links to the maintained repository', () => {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    showHelp();
  } finally {
    console.log = originalLog;
  }
  expect(lines.join('\n')).toContain('https://github.com/smithersai/takopi-smithers\n');
});
