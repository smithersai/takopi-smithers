import { test, expect, beforeEach, afterEach } from "bun:test";
import { loadConfig, getTelegramCredentials } from "./config";
import { enterTestDirectory } from "../../tests/temp-directory";

let cleanup: () => void;
beforeEach(() => {
  cleanup = enterTestDirectory();
});
afterEach(() => cleanup());

async function loadFixture(input = "") {
  const configToml = `
version = 1

[workflow]
script = ".smithers/workflow.tsx"
db = ".smithers/workflow.db"
${input}

[updates]
enabled = true
interval_seconds = 600

[health]
heartbeat_key = "supervisor.heartbeat"
heartbeat_write_interval_seconds = 30
hang_threshold_seconds = 300
restart_backoff_seconds = [5, 30, 120, 600]
max_restart_attempts = 20

[telegram]
bot_token = "test_token"
chat_id = 123456

[autoheal]
enabled = true
engine = "claude"
max_attempts = 3
`;

  await Bun.write("fixture.toml", configToml);
  return loadConfig("fixture.toml");
}

test("loadConfig parses TOML correctly", async () => {
  const config = await loadFixture();
  expect(config.workflow.input).toBeUndefined();

  expect(config.version).toBe(1);
  expect(config.workflow.script).toBe(".smithers/workflow.tsx");
  expect(config.updates.interval_seconds).toBe(600);
  expect(config.health.restart_backoff_seconds).toEqual([5, 30, 120, 600]);
  expect(config.telegram.bot_token).toBe("test_token");
});

test("loadConfig accepts an inline workflow input table", async () => {
  const config = await loadFixture('input = { specPath = "SPEC.md" }');
  expect(config.workflow.input).toEqual({ specPath: "SPEC.md" });
});

test("loadConfig preserves nested workflow input tables", async () => {
  const config = await loadFixture(`
[workflow.input]
specPath = "SPEC.md"
options = { dryRun = true, targets = ["api", "web"] }
`);
  expect(config.workflow.input).toEqual({
    specPath: "SPEC.md",
    options: { dryRun: true, targets: ["api", "web"] },
  });
});

test.each(['"SPEC.md"', '["api", "web"]', "2024-01-03"])("loadConfig rejects workflow input %s", async (input) => {
  await expect(loadFixture(`input = ${input}`)).rejects.toMatchObject({
    issues: [{ path: ["workflow", "input"] }],
  });
});

test("getTelegramCredentials returns config values", async () => {
  const config = {
    version: 1,
    workflow: { script: "", db: "" },
    updates: { enabled: true, interval_seconds: 600 },
    health: {
      heartbeat_key: "",
      heartbeat_write_interval_seconds: 30,
      hang_threshold_seconds: 300,
      restart_backoff_seconds: [5],
      max_restart_attempts: 10,
    },
    telegram: { bot_token: "test_token", chat_id: 123 },
    autoheal: { enabled: false, engine: "claude" as const, max_attempts: 3 },
  };

  const credentials = await getTelegramCredentials(config);
  expect(credentials).toEqual({ botToken: "test_token", chatId: 123 });
});
