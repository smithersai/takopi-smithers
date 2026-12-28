import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { $ } from "bun";
import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { status } from "./status";
import { enterTestDirectory } from "../../tests/temp-directory";

const now = Date.parse("2025-01-01T00:00:00Z");
let originalConfig: string | undefined;
let cleanup: () => void;

beforeEach(async () => {
  originalConfig = process.env.TAKOPI_SMITHERS_CONFIG;
  cleanup = enterTestDirectory();

  // Config discovery checks Git worktrees before consulting the config path.
  await $`git init -q`;
  process.env.TAKOPI_SMITHERS_CONFIG = "status-test.toml";
  const configToml = `
version = 1
[workflow]
script = ".smithers/workflow.tsx"
db = ".smithers/workflow.db"
[updates]
enabled = true
interval_seconds = 600
[health]
heartbeat_key = "supervisor.heartbeat"
heartbeat_write_interval_seconds = 30
hang_threshold_seconds = 300
restart_backoff_seconds = [5]
max_restart_attempts = 20
[telegram]
bot_token = ""
chat_id = 0
[autoheal]
enabled = false
engine = "claude"
max_attempts = 3
`;
  await Bun.write("status-test.toml", configToml);
});

afterEach(() => {
  if (originalConfig === undefined) delete process.env.TAKOPI_SMITHERS_CONFIG;
  else process.env.TAKOPI_SMITHERS_CONFIG = originalConfig;
  cleanup();
});

async function runStatus(heartbeat: string | null, json: boolean) {
  await mkdir(".smithers");
  const db = new Database(".smithers/workflow.db");
  try {
    db.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)");
    const insert = db.prepare("INSERT INTO state (key, value) VALUES (?, ?)");
    insert.run("supervisor.status", "running");
    insert.run("supervisor.summary", "Building docs");
    if (heartbeat !== null) insert.run("supervisor.heartbeat", heartbeat);
  } finally {
    db.close();
  }

  const clock = spyOn(Date, "now").mockReturnValue(now);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await status({ json });
    return log.mock.calls.map(args => args.join(" ")).join("\n");
  } finally {
    log.mockRestore();
    clock.mockRestore();
  }
}

test("status distinguishes the workflow state from a stopped supervisor", async () => {
  const output = await runStatus(new Date(now).toISOString(), false);
  expect(output).toMatch(/Status:\s+running ✅/);
  expect(output).toMatch(/Summary:\s+Building docs/);
  expect(output).toMatch(/Supervisor:\s+not running/);
});

const secondsAgo = (seconds: number) => new Date(now - seconds * 1000).toISOString();

test.each([
  { label: "at the threshold", heartbeat: secondsAgo(300), age: 300, healthy: true },
  { label: "past the threshold", heartbeat: secondsAgo(301), age: 301, healthy: false },
  { label: "missing", heartbeat: null, age: null, healthy: false },
  { label: "malformed", heartbeat: "not a date", age: null, healthy: false },
])("JSON reports health when the heartbeat is $label", async ({ heartbeat, age, healthy }) => {
  const output = await runStatus(heartbeat, true);
  expect(JSON.parse(output)).toMatchObject({
    status: "running",
    summary: "Building docs",
    heartbeat,
    heartbeatOk: healthy,
    heartbeatAgeSeconds: age,
    supervisorRunning: false,
    pid: null,
  });
});
