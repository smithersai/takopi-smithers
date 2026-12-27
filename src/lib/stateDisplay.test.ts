import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatHeartbeatAge, getHeartbeatAge, getWorkflowProgress, isHeartbeatStale, queryWorkflowState } from './db';

const now = Date.parse('2026-01-01T00:00:00.000Z');
const earlier = (ms: number) => new Date(now - ms).toISOString();

describe('heartbeat freshness', () => {
  let restore: () => void;
  beforeEach(() => {
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    restore = () => clock.mockRestore();
  });
  afterEach(() => restore());

  test('accepts a heartbeat exactly at the inclusive freshness threshold', () => {
    expect(isHeartbeatStale(earlier(30_000), 30)).toBe(false);
  });

  test('detects a one-millisecond overrun without rounding down', () => {
    expect(isHeartbeatStale(earlier(30_001), 30)).toBe(true);
  });

  test('compares subsecond thresholds in seconds', () => {
    expect(isHeartbeatStale(earlier(250), 0.3)).toBe(false);
    expect(isHeartbeatStale(earlier(250), 0.2)).toBe(true);
  });

  test('treats an absent heartbeat as stale regardless of the timeout', () => {
    expect(isHeartbeatStale(null, 86_400)).toBe(true);
  });

  test('does not treat an unparseable date as fresh', () => {
    expect(isHeartbeatStale('pending', 30)).toBe(true);
  });

  test('normalizes timezone offsets before calculating age', () => {
    expect(isHeartbeatStale('2025-12-31T19:00:00-05:00', 0)).toBe(false);
  });

  test('tolerates a clock slightly ahead of the reader', () => {
    expect(isHeartbeatStale(earlier(-200), 0)).toBe(false);
  });
});

describe('human-readable duration boundaries', () => {
  test('displays a just-recorded heartbeat as zero seconds', () => {
    expect(formatHeartbeatAge(0)).toBe('0 seconds ago');
  });

  test('switches to minutes only after a complete minute', () => {
    expect(formatHeartbeatAge(59.999)).toBe('59 seconds ago');
    expect(formatHeartbeatAge(60)).toBe('1 minute ago');
  });

  test('does not round a partial hour up', () => {
    expect(formatHeartbeatAge(3599.999)).toBe('59 minutes ago');
    expect(formatHeartbeatAge(3600)).toBe('1 hour ago');
  });

  test('switches from hours to days at 24 hours', () => {
    expect(formatHeartbeatAge(86399.999)).toBe('23 hours ago');
    expect(formatHeartbeatAge(86400)).toBe('1 day ago');
  });

  test('retains whole-day precision across multiple weeks', () => {
    expect(formatHeartbeatAge(15 * 86400 + 3600)).toBe('15 days ago');
  });
});

describe('state display from isolated SQLite rows', () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takopi-display-'));
    file = join(root, 'example.sqlite');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function save(entries: Record<string, string>) {
    const db = new Database(file);
    try {
      db.run('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT)');
      for (const [key, value] of Object.entries(entries)) {
        db.run('INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)', [key, value]);
      }
    } finally {
      db.close();
    }
  }

  test('returns an unknown state without creating a missing database', async () => {
    expect(queryWorkflowState(file)).toEqual({ status: null, heartbeat: null, summary: null, last_error: null });
    expect(await Bun.file(file).exists()).toBe(false);
  });

  test('displays a recorded failure even without a heartbeat or summary', () => {
    save({ 'supervisor.status': 'failed', 'supervisor.last_error': 'step 2\nmissing input' });
    expect(queryWorkflowState(file)).toEqual({
      status: 'failed', last_error: 'step 2\nmissing input', summary: null, heartbeat: null,
    });
  });

  test('keeps an intentionally cleared summary distinct from an absent summary', () => {
    save({ 'supervisor.summary': '' });
    expect(queryWorkflowState(file).summary).toBe('');
  });

  test('ignores similarly named keys belonging to other components', () => {
    save({ 'worker.status': 'running', 'supervisor.status.old': 'failed', 'supervisor.summary': 'Done' });
    expect(queryWorkflowState(file)).toEqual({ status: null, heartbeat: null, summary: 'Done', last_error: null });
  });

  test('refreshes changed rows without mutating previous state snapshots', () => {
    save({ 'supervisor.status': 'running' });
    const first = queryWorkflowState(file);
    save({ 'supervisor.status': 'completed' });
    expect(first.status).toBe('running');
    expect(queryWorkflowState(file).status).toBe('completed');
  });

  test('returns no age for a malformed timestamp', () => {
    save({ 'supervisor.heartbeat': 'waiting' });
    expect(getHeartbeatAge(file)).toBeNull();
  });

  test('preserves fractional seconds while converting a saved timestamp to age', () => {
    save({ 'supervisor.heartbeat': earlier(1250) });
    const clock = spyOn(Date, 'now').mockReturnValue(now);
    try {
      expect(getHeartbeatAge(file)).toBe(1.25);
    } finally {
      clock.mockRestore();
    }
  });

  test('returns zero progress for a nonexistent database', () => {
    expect(getWorkflowProgress(file)).toEqual({ restarts: 0, autoheals: 0 });
  });

  test('keeps a valid restart count when no repair count is stored', () => {
    save({ 'supervisor.restart_count': '12' });
    expect(getWorkflowProgress(file)).toEqual({ restarts: 12, autoheals: 0 });
  });

  test('keeps a valid repair count when a restart count is unreadable', () => {
    save({ 'supervisor.restart_count': 'pending', 'supervisor.autoheal_count': '3' });
    expect(getWorkflowProgress(file)).toEqual({ restarts: 0, autoheals: 3 });
  });

  test('parses zero-padded counters as decimal', () => {
    save({ 'supervisor.restart_count': '008', 'supervisor.autoheal_count': '010' });
    expect(getWorkflowProgress(file)).toEqual({ restarts: 8, autoheals: 10 });
  });

  test('reports a missing state table separately from missing rows', () => {
    const db = new Database(file);
    try {
      db.run('CREATE TABLE jobs (id INTEGER PRIMARY KEY)');
    } finally {
      db.close();
    }
    expect(() => queryWorkflowState(file)).toThrow(/no such table/);
  });
});
