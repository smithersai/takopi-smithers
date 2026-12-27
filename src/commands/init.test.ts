import { test, expect, beforeEach, afterEach } from "bun:test";
import { createWorkflowTemplate, init } from "./init";
import { enterTestDirectory } from "../../tests/temp-directory";

let cleanup: () => void;
beforeEach(async () => {
  cleanup = enterTestDirectory();
  await Bun.write('.git/config', '[core]\n\trepositoryformatversion = 0\n');
});
afterEach(() => cleanup());

test("init creates all required files", async () => {
  await init();

  expect(await Bun.file(".takopi-smithers/config.toml").exists()).toBe(true);
  expect(await Bun.file(".smithers/workflow.tsx").exists()).toBe(true);
  expect(await Bun.file("TAKOPI_SMITHERS.md").exists()).toBe(true);
  expect(await Bun.file("CLAUDE.md").exists()).toBe(true);
  expect(await Bun.file("AGENTS.md").exists()).toBe(true);
});

test("init is idempotent - doesn't overwrite existing files", async () => {
  // First init
  await init();

  // Modify a file
  const customContent = "# CUSTOM CONTENT";
  await Bun.write("TAKOPI_SMITHERS.md", customContent);

  // Second init
  await init();

  // Should still have custom content
  const content = await Bun.file("TAKOPI_SMITHERS.md").text();
  expect(content).toBe(customContent);
});

test("init with force flag creates backups", async () => {
  // First init
  await init();

  // Second init with force
  await init({ force: true });

  // Should have backup files
  const files = await Array.fromAsync(
    new Bun.Glob("**/*.bak.*").scan({ cwd: "." })
  );
  expect(files.length).toBeGreaterThan(0);
});

test("init fails if not in git repo", async () => {
  const restore = enterTestDirectory();
  const originalExit = process.exit;
  process.exit = (code) => { throw new Error(`exit ${code}`); };
  try {
    await expect(init()).rejects.toThrow('exit 1');
  } finally {
    process.exit = originalExit;
    restore();
  }
});

test("config.toml has correct structure", async () => {
  await init();

  const configContent = await Bun.file(".takopi-smithers/config.toml").text();

  // Check for key sections
  expect(configContent).toContain("version = 1");
  expect(configContent).toContain("[workflow]");
  expect(configContent).toContain("[updates]");
  expect(configContent).toContain("[health]");
  expect(configContent).toContain("[telegram]");
  expect(configContent).toContain("[autoheal]");

  // Check specific values
  expect(configContent).toContain('script = ".smithers/workflow.tsx"');
  expect(configContent).toContain('heartbeat_key = "supervisor.heartbeat"');
});

test("workflow.tsx includes supervisor state keys", async () => {
  await init();

  const workflowContent = await Bun.file(".smithers/workflow.tsx").text();

  // Check for supervisor state keys
  expect(workflowContent).toContain("supervisor.heartbeat");
  expect(workflowContent).toContain("supervisor.status");
  expect(workflowContent).toContain("supervisor.summary");

  // Check for heartbeat updater
  expect(workflowContent).toContain("setInterval");
  expect(workflowContent).toContain("30000"); // 30 seconds
});

test("workflow.tsx uses multi-phase smithers workflow pattern", async () => {
  await init();

  const workflowContent = await Bun.file(".smithers/workflow.tsx").text();

  // Check for smithers-orchestrator imports
  expect(workflowContent).toContain('from "smithers-orchestrator"');
  expect(workflowContent).toContain("ClaudeCodeAgent");
  expect(workflowContent).toContain("createSmithers");
  expect(workflowContent).toContain('from "zod"');

  // Check for multi-phase output schemas
  expect(workflowContent).toContain("planOutputSchema");
  expect(workflowContent).toContain("implementOutputSchema");
  expect(workflowContent).toContain("reviewOutputSchema");
  expect(workflowContent).toContain("fixOutputSchema");

  // Check for state table creation
  expect(workflowContent).toContain("CREATE TABLE IF NOT EXISTS state");

  // Check for updateState helper
  expect(workflowContent).toContain("function updateState");

  // Check for schema-driven task outputs and workflow export
  expect(workflowContent).toContain("output={outputs.plan}");
  expect(workflowContent).toContain("export default smithers((ctx) =>");

  // Check for phase state machine
  expect(workflowContent).toContain("computePhase");

  // Check for process.on('beforeExit')
  expect(workflowContent).toContain('process.on("beforeExit"');
});

test("CLAUDE.md appends to existing file", async () => {
  // Create existing CLAUDE.md
  const existingContent = "# Existing content\n\nSome notes";
  await Bun.write("CLAUDE.md", existingContent);

  // Run init
  await init();

  const content = await Bun.file("CLAUDE.md").text();

  // Should contain both existing and new content
  expect(content).toContain("Existing content");
  expect(content).toContain("@TAKOPI_SMITHERS.md");
});

test("AGENTS.md appends to existing file", async () => {
  // Create existing AGENTS.md
  const existingContent = "# Existing agents\n\nSome instructions";
  await Bun.write("AGENTS.md", existingContent);

  // Run init
  await init();

  const content = await Bun.file("AGENTS.md").text();

  // Should contain both existing and new content
  expect(content).toContain("Existing agents");
  expect(content).toContain("TAKOPI_SMITHERS.md");
});

for (const [choice, filename] of [
  ['api-builder', 'api-builder.tsx'],
  ['refactor', 'refactor-codebase.tsx'],
  ['feature', 'feature-implementation.tsx'],
] as const) {
  test(`selects the shipped ${choice} workflow outside the package`, async () => {
    const results = { created: [] as string[], skipped: [], backed_up: [] };
    await createWorkflowTemplate(false, choice, results);
    const expected = await Bun.file(`${import.meta.dir}/../../examples/workflows/${filename}`).text();
    expect(await Bun.file('.smithers/workflow.tsx').text()).toBe(expected);
    expect(expected).toContain('dbPath: process.env.TAKOPI_SMITHERS_DB ??');
    expect(results.created[0]).not.toContain('Default');
  });
}

test('a local template still overrides the installed and shipped copies', async () => {
  const file = 'examples/workflows/api-builder.tsx';
  await Bun.write(file, 'project override');
  await Bun.write('node_modules/takopi-smithers/' + file, 'installed override');
  await createWorkflowTemplate(false, 'api-builder', { created: [], skipped: [], backed_up: [] });
  expect(await Bun.file('.smithers/workflow.tsx').text()).toBe('project override');
});

test('minimal and default worktree copies honor the supervisor database', async () => {
  for (const choice of ['minimal', 'default'] as const) {
    await createWorkflowTemplate(true, choice, { created: [], skipped: [], backed_up: [] });
    const source = await Bun.file('.smithers/workflow.tsx').text();
    expect(source).toContain('dbPath: process.env.TAKOPI_SMITHERS_DB ?? ".smithers/workflow.db"');
  }
});
