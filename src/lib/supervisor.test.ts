import { test, expect, beforeEach, afterEach, describe, spyOn, vi } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { Subprocess } from 'bun';
import { Supervisor } from './supervisor';
import type { Config } from './config';
import * as fs from 'node:fs';
import * as autoheal from './autoheal';
import { getWorkflowProgress } from './db';
import { enterTestDirectory } from '../../tests/temp-directory';

// The supervisor writes logs relative to the working directory.
let cleanup: () => void;
beforeEach(() => { cleanup = enterTestDirectory(); });
afterEach(() => cleanup());

// Helper to create a test config
function createTestConfig(overrides?: Partial<Config>): Config {
  return {
    version: 1,
    workflow: {
      script: 'workflow.tsx',
      db: 'workflow.db',
    },
    updates: {
      enabled: false,
      interval_seconds: 600,
    },
    health: {
      heartbeat_key: 'supervisor.heartbeat',
      heartbeat_write_interval_seconds: 30,
      hang_threshold_seconds: 300,
      restart_backoff_seconds: [5, 30, 120, 600],
      max_restart_attempts: 20,
    },
    telegram: {
      bot_token: '',
      chat_id: 0,
    },
    autoheal: {
      enabled: false,
      engine: 'claude',
      max_attempts: 3,
    },
    ...overrides,
  };
}

describe('supervisor heartbeat decisions', () => {
  let db: Database;
  let supervisor: Supervisor;
  let kills: number;
  let notifications: number;

  beforeEach(() => {
    const config = createTestConfig();
    config.health.heartbeat_key = "worker's pulse";
    db = new Database(config.workflow.db);
    db.run('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)');
    db.run("INSERT INTO state VALUES ('supervisor.heartbeat', '2000-01-01')");
    supervisor = new Supervisor(config, true);
    kills = notifications = 0;
    supervisor['smithersProc'] = { exitCode: null, kill() { kills++; } } as Subprocess;
    supervisor['sendHangNotification'] = async () => { notifications++; };
  });

  afterEach(() => {
    db.close();
  });

  test('uses the configured key even if the default heartbeat is stale', async () => {
    db.run('INSERT INTO state VALUES (?, ?)', ["worker's pulse", new Date().toISOString()]);
    await supervisor['performHealthCheck']();
    expect([kills, notifications]).toEqual([0, 0]);
  });

  test('allows a new child time to publish its first heartbeat', async () => {
    supervisor['smithersStartedAt'] = Date.now();
    await supervisor['performHealthCheck']();
    expect([kills, notifications]).toEqual([0, 0]);
  });

  test('suspends hang handling while paused and acts once after resume', async () => {
    db.run("INSERT INTO state VALUES ('supervisor.paused', 'true')");
    await supervisor['performHealthCheck']();
    expect([kills, notifications]).toEqual([0, 0]);
    db.run("UPDATE state SET value = 'false' WHERE key = 'supervisor.paused'");
    await supervisor['performHealthCheck']();
    await supervisor['performHealthCheck']();
    expect([kills, notifications]).toEqual([1, 1]);
  });

  test('a restart during notification cannot kill the replacement', async () => {
    let replacementKills = 0;
    supervisor['sendHangNotification'] = async () => {
      supervisor['smithersProc'] = { exitCode: null, kill() { replacementKills++; } } as Subprocess;
    };
    await supervisor['performHealthCheck']();
    expect([kills, replacementKills]).toEqual([1, 0]);
  });
});

describe('Supervisor file watcher', () => {
  let supervisor: Supervisor;
  let listener: fs.WatchListener<string>;
  let actions: string[];
  let pending: Promise<void>[];

  beforeEach(async () => {
    const config = createTestConfig();
    await Bun.write(config.workflow.script, '// watched file');
    actions = [];
    pending = [];
    supervisor = new Supervisor(config, true);
    supervisor['smithersProc'] = {
      exitCode: null,
      kill() { actions.push('kill'); },
      exited: Promise.resolve(0),
    } as Subprocess;
    // Even in dry-run mode, start() would launch an actual workflow.
    supervisor['startSmithers'] = async () => { actions.push('start'); };
    supervisor['sendFileChangeNotification'] = async () => { actions.push('notify'); };

    vi.useFakeTimers();
    using watch = spyOn(fs, 'watch').mockImplementation((...args: unknown[]) => {
      listener = args.at(-1) as fs.WatchListener<string>;
      return { close() { actions.push('close'); } } as fs.FSWatcher;
    });
    await supervisor['startWorkflowWatcher']();
    expect(watch).toHaveBeenCalledWith(config.workflow.script, { persistent: true }, expect.any(Function));
  });

  afterEach(() => { vi.useRealTimers(); });

  async function emit(event: fs.WatchEventType = 'change') {
    // Bun advances the clock synchronously. Collect the async handlers so each
    // tick can also wait for file checks, logging and restart effects to finish.
    const timers: { setTimeout(callback: () => Promise<void>, ms: number): Timer } = globalThis;
    const schedule = globalThis.setTimeout;
    using _timer = spyOn(timers, 'setTimeout').mockImplementation((callback, ms) =>
      schedule(() => pending.push(callback()), ms)
    );
    await listener(event, 'workflow.tsx');
  }

  async function advance(ms: number) {
    vi.advanceTimersByTime(ms);
    await Promise.all(pending.splice(0));
  }

  test('restarts and notifies once after a full second of quiet', async () => {
    await emit();
    await advance(999);
    expect(actions).toEqual([]);
    await advance(1);
    expect(actions).toEqual(['kill', 'start', 'notify']);
  });

  test('each edit postpones the single restart until the last deadline', async () => {
    await emit();
    await advance(200);
    await emit();
    await advance(200);
    await emit();
    await advance(999);
    expect(actions).toEqual([]);
    await advance(1);
    expect(actions).toEqual(['kill', 'start', 'notify']);
    await advance(1000);
    expect(actions).toEqual(['kill', 'start', 'notify']);
  });

  test('stopping closes the watcher and cancels a pending restart', async () => {
    await emit();
    await advance(500);
    await supervisor.stop();
    await advance(1000);
    expect(actions).toEqual(['close', 'kill']);
  });

  test('deleting the script leaves the running process alone', async () => {
    await fs.promises.unlink('workflow.tsx');
    await emit('rename');
    await advance(1000);
    expect(actions).toEqual([]);
  });

  test('a file-triggered restart resets both attempt counters', async () => {
    supervisor['restartAttempts'] = 5;
    supervisor['autoHealAttempts'] = 2;
    await emit();
    await advance(1000);
    expect(actions).toEqual(['kill', 'start', 'notify']);
    expect(supervisor['restartAttempts']).toBe(0);
    expect(supervisor['autoHealAttempts']).toBe(0);
  });
});

test('failed auto-heals are recorded and stop at the configured limit', async () => {
  const config = createTestConfig({
    autoheal: { enabled: true, engine: 'claude', max_attempts: 2 },
  });
  config.health.max_restart_attempts = 0;
  const db = new Database(config.workflow.db);
  db.run('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)');
  db.close();

  const supervisor = new Supervisor(config, true);
  const notifications: boolean[] = [];
  supervisor['sendAutoHealNotification'] = async success => { notifications.push(success); };
  using heal = spyOn(autoheal, 'attemptAutoHeal').mockResolvedValue(false);
  using spawn = spyOn(Bun, 'spawn').mockImplementation(() => {
    throw new Error('unexpected subprocess');
  });

  for (const count of [1, 2, 2]) {
    await supervisor['handleSmithersExit'](1, null, 0);
    expect(heal).toHaveBeenCalledTimes(count);
    expect(getWorkflowProgress(config.workflow.db).autoheals).toBe(count);
  }
  expect(notifications).toEqual([false, false]);
  expect(spawn).not.toHaveBeenCalled();
});
